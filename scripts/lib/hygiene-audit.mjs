// F-0021, P-0025, L-0002, L-0003, L-0004, D-0016, D-0069
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { blobs, git, gitOk, run } from "./git-plumbing.mjs";

export const HYGIENE_BUDGET_DEFAULTS = Object.freeze({
  maxTestLines: 500,
  maxFixtureLines: 300,
  maxFixtureBytes: 64 * 1024,
  maxTestToProdRatio: 1.8,
  maxRecordsBytes: 5 * 1024 * 1024,
  maxPruneManifestBytes: 100 * 1024,
  maxIndexBytes: 16 * 1024,
});

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const IGNORE_DIR_RE = /(?:^|\/)node_modules\//;
const BINARY_EXT_RE = /\.(?:png|jpe?g|gif|webp|ico|bmp|tiff?|pdf|zip|gz|tgz|tar|bz2|xz|7z|wasm|sqlite3?|db|bin|exe|dll|so|dylib|woff2?|ttf|otf|eot|mp[34]|mov|avi|wav|ogg|pyc|class|jar|o|a)$/i;
const FIXTURE_DIR_RE = /(?:^|\/)fixtures?\//i;
const FIXTURE_NAME_RE = /\.fixture\./i;
const TEST_DIR_RE = /(?:^|\/)(?:test|tests|acceptance|__tests__|test-support)\//i;
const FIXTURE_DATA_EXT_RE = /\.(?:json|txt|log)$/i;
const TEST_CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|py)$/i;
const TEST_SUFFIX_RE = /\.(?:test|spec)\.[a-z]+$/i;
const PROD_EXT_RE = /\.(?:mjs|js|cjs|ts|tsx|jsx|py|go|rs|swift|sh)$/i;
const PRUNE_MANIFEST_RE = /^prune\/PR-[^/]+\.md$/;
const ASSERT_REGEX_RE = /\bassert\.(?:match|doesNotMatch)\s*\([^;\n]{1,180}?,\s*\/((?:\\.|[^/\\\n])+)\/[a-z]*/g;
const ASSERT_NEW_RE = /\bassert\.(?:match|doesNotMatch|ok|equal)\s*\([^;\n]{1,180}?new\s+RegExp\s*\(\s*(?:"((?:\\.|[^"\\\n])+)"|'((?:\\.|[^'\\\n])+)'|`((?:\\.|[^"'`\\\n])+)`)/g;
const INCLUDES_STR_RE = /\.includes\s*\(\s*(?:"((?:\\.|[^"\\\n])+)"|'((?:\\.|[^'\\\n])+)'|`((?:\\.|[^`\\\n])+)`)\s*\)/g;
const PROSE_WORDS_RE = /(?:^|[^\\A-Za-z0-9_-])([A-Za-z]+(?:['-][A-Za-z]+)*(?:(?: +|\\s[+*]?)[A-Za-z]+(?:['-][A-Za-z]+)*){3,})(?=$|[^A-Za-z0-9_-])/;
const DUP_HARNESS_RE = /\bfunction\s+(?:makeRepo|initRepo|initGit|git|commitAll|cleanEnv)\b/;
const MAX_SUMMARY_LINES = 35;

function countLines(text) {
  if (!text) return 0;
  let n = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return text.charCodeAt(text.length - 1) === 10 ? n : n + 1;
}

function isBinaryBuffer(buf) {
  for (let i = 0, len = Math.min(buf.length, 8192); i < len; i++) if (buf[i] === 0) return true;
  return false;
}

function resolveSha(repo, sha) {
  if (FULL_SHA_RE.test(sha)) return sha;
  try { return git(repo, "--no-replace-objects", "rev-parse", "--verify", `${sha}^{commit}`); }
  catch { return git(repo, "--no-replace-objects", "rev-parse", "--verify", `${sha}^{tree}`); }
}

function lsTreeLong(repo, rev) {
  const out = run("git", ["-C", repo, "--no-replace-objects", "ls-tree", "-r", "--long", "-z", "--full-tree", rev], { encoding: "utf8" });
  const entries = [];
  for (const raw of out.split("\0")) {
    const tab = raw.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, sha, sizeStr] = raw.slice(0, tab).trim().split(/\s+/);
    if (type === "blob" && (mode === "100644" || mode === "100755")) {
      entries.push({ path: raw.slice(tab + 1), sha, bytes: Number(sizeStr) || 0 });
    }
  }
  return entries;
}

function classifyProductFile(path) {
  if (FIXTURE_DIR_RE.test(path) || FIXTURE_NAME_RE.test(path) || (TEST_DIR_RE.test(path) && FIXTURE_DATA_EXT_RE.test(path))) return "fixture";
  if ((TEST_DIR_RE.test(path) && TEST_CODE_EXT_RE.test(path)) || TEST_SUFFIX_RE.test(path)) return "test";
  return PROD_EXT_RE.test(path) ? "prod" : "other";
}

function scanBrittleProseAsserts(path, text, sample, sampleLimit) {
  const lines = text.split("\n");
  let count = 0;
  const hit = (line, snippet) => { count++; if (sample.length < sampleLimit) sample.push({ path, line, snippet: snippet.trim().slice(0, 120) }); };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (/\bassert\.(?:match|doesNotMatch|ok|equal)\b/.test(raw)) {
      const chunk = !raw.includes(");") && i + 1 < lines.length ? `${raw} ${lines[i + 1]}${i + 2 < lines.length ? ` ${lines[i + 2]}` : ""}` : raw;
      if (/\bassert\.(?:match|doesNotMatch)\b/.test(raw)) {
        ASSERT_REGEX_RE.lastIndex = 0;
        for (let m; (m = ASSERT_REGEX_RE.exec(chunk)) !== null;) if (PROSE_WORDS_RE.test(m[1])) hit(i + 1, m[0]);
      }
      if (chunk.includes("new RegExp")) {
        ASSERT_NEW_RE.lastIndex = 0;
        for (let m; (m = ASSERT_NEW_RE.exec(chunk)) !== null;) if (PROSE_WORDS_RE.test(m[1] ?? m[2] ?? m[3] ?? "")) hit(i + 1, m[0]);
      }
      if (/\bassert\.(?:ok|equal)\s*\(/.test(raw) && raw.includes(".includes(")) {
        INCLUDES_STR_RE.lastIndex = 0;
        for (let m; (m = INCLUDES_STR_RE.exec(raw)) !== null;) if (PROSE_WORDS_RE.test(m[1] ?? m[2] ?? m[3] ?? "")) hit(i + 1, m[0]);
      }
    }
  }
  return count;
}

export function auditProductHygiene(productRepo, sha = "HEAD", opts = {}) {
  const budgets = { ...HYGIENE_BUDGET_DEFAULTS, ...(opts.budgets ?? opts) };
  const sampleLimit = Number.isInteger(opts.sampleLimit) && opts.sampleLimit > 0 ? opts.sampleLimit : 10;
  const resolvedSha = resolveSha(productRepo, sha);
  const entries = lsTreeLong(productRepo, resolvedSha).filter(e => !IGNORE_DIR_RE.test(e.path) && !BINARY_EXT_RE.test(e.path));
  const uniqueShas = [...new Set(entries.map(e => e.sha))];
  const rawBlobs = uniqueShas.length ? blobs(productRepo, uniqueShas) : [];
  const blobBySha = new Map(uniqueShas.map((s, i) => [s, rawBlobs[i]]));

  let prodFiles = 0, prodLines = 0, testFiles = 0, testLines = 0, fixtureFiles = 0, fixtureLines = 0, totalTextLines = 0, brittleCount = 0, duplicatedHarnessFiles = 0;
  const brittleSample = [], oversizedTests = [], oversizedFixtures = [], allText = [];

  for (const entry of entries) {
    const buf = blobBySha.get(entry.sha);
    if (!buf || isBinaryBuffer(buf)) continue;
    const text = buf.toString("utf8");
    const lines = countLines(text);
    const kind = classifyProductFile(entry.path);
    totalTextLines += lines;
    allText.push({ path: entry.path, lines, bytes: entry.bytes, kind });
    if (kind === "prod") { prodFiles++; prodLines += lines; }
    else if (kind === "test") {
      testFiles++;
      testLines += lines;
      if (lines >= budgets.maxTestLines) oversizedTests.push({ path: entry.path, lines });
      brittleCount += scanBrittleProseAsserts(entry.path, text, brittleSample, sampleLimit);
      if (TEST_SUFFIX_RE.test(entry.path) && DUP_HARNESS_RE.test(text)) duplicatedHarnessFiles++;
    } else if (kind === "fixture") {
      fixtureFiles++;
      fixtureLines += lines;
      if (lines >= budgets.maxFixtureLines || entry.bytes >= budgets.maxFixtureBytes) {
        oversizedFixtures.push({ path: entry.path, lines, bytes: entry.bytes });
      }
    }
  }

  const byLines = (a, b) => b.lines - a.lines || (b.bytes ?? 0) - (a.bytes ?? 0) || a.path.localeCompare(b.path);
  oversizedTests.sort(byLines);
  oversizedFixtures.sort(byLines);
  allText.sort(byLines);
  const testToProdRatio = prodLines > 0 ? Math.round((testLines / prodLines) * 100) / 100 : 0;

  return {
    sha: resolvedSha, prodFiles, prodLines, testFiles, testLines, fixtureFiles, fixtureLines,
    totalTextLines, testToProdRatio, oversizedTests, oversizedFixtures,
    brittleProseAsserts: brittleSample,
    brittleProseCount: brittleCount,
    duplicatedHarnessFiles,
    topBloatedFiles: allText.slice(0, 10),
  };
}

const isGitRepoDir = dir => Boolean(dir && existsSync(dir))
  && (existsSync(join(dir, ".git")) || (existsSync(join(dir, "HEAD")) && existsSync(join(dir, "objects")) && gitOk(dir, "rev-parse", "--is-bare-repository")));

function walkPlainDir(root) {
  const entries = [];
  const walk = rel => {
    for (const d of readdirSync(rel ? join(root, rel) : root, { withFileTypes: true })) {
      if (d.name === ".git" || d.name === "node_modules") continue;
      const next = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) walk(next);
      else if (d.isFile()) entries.push({ path: next, bytes: statSync(join(root, next)).size });
    }
  };
  walk("");
  return entries;
}

export function auditRecordsHygiene(recordsRepo, opts = {}) {
  const rev = opts.sha ?? "HEAD";
  const m = {
    liveFiles: 0, liveBytes: 0, evidenceFiles: 0, evidenceBytes: 0,
    sealedFiles: 0, sealedBytes: 0, designFiles: 0, designBytes: 0,
    pruneManifestFiles: 0, pruneManifestBytes: 0, maxPruneManifestBytes: 0,
    indexBytes: 0, roundsFiles: 0, roundsBytes: 0,
  };
  if (!recordsRepo || !existsSync(recordsRepo) || !statSync(recordsRepo).isDirectory()) return m;
  const gitRepo = isGitRepoDir(recordsRepo);
  if (gitRepo && rev === "HEAD" && !gitOk(recordsRepo, "--no-replace-objects", "rev-parse", "--verify", "--quiet", "HEAD^{commit}")) return m;
  for (const { path, bytes } of gitRepo ? lsTreeLong(recordsRepo, rev) : walkPlainDir(recordsRepo)) {
    m.liveFiles++;
    m.liveBytes += bytes;
    if (path.startsWith("evidence/")) { m.evidenceFiles++; m.evidenceBytes += bytes; }
    else if (path.startsWith("sealed/")) { m.sealedFiles++; m.sealedBytes += bytes; }
    else if (path.startsWith("design/")) { m.designFiles++; m.designBytes += bytes; }
    else if (path.startsWith("rounds/")) { m.roundsFiles++; m.roundsBytes += bytes; }
    else if (path === "INDEX.md") m.indexBytes = bytes;
    else if (PRUNE_MANIFEST_RE.test(path)) {
      m.pruneManifestFiles++;
      m.pruneManifestBytes += bytes;
      if (bytes > m.maxPruneManifestBytes) m.maxPruneManifestBytes = bytes;
    }
  }
  return m;
}

export function runHygieneAudit({ productRepo, recordsRepo = null, sha = "HEAD", budgets = {} } = {}) {
  const b = { ...HYGIENE_BUDGET_DEFAULTS, ...budgets };
  const product = productRepo ? auditProductHygiene(productRepo, sha, { budgets: b }) : null;
  const records = recordsRepo ? auditRecordsHygiene(recordsRepo) : null;
  const findings = [];
  if (product) {
    if (product.prodLines > 0 && product.testToProdRatio > b.maxTestToProdRatio)
      findings.push({ kind: "test-ratio-breach", scope: "product", ratio: product.testToProdRatio, limit: b.maxTestToProdRatio, detail: `test/prod ${product.testToProdRatio}x > ${b.maxTestToProdRatio}x (${product.testLines}L/${product.prodLines}L)` });
    const brittleCount = product.brittleProseCount ?? product.brittleProseAsserts.length;
    if (brittleCount > 0)
      findings.push({ kind: "brittle-prose-assert", scope: "product", count: brittleCount, sample: product.brittleProseAsserts, detail: `${brittleCount} brittle prose assertion(s) (L-0004)` });
    for (const item of product.oversizedTests)
      findings.push({ kind: "oversized-test", scope: "product", path: item.path, lines: item.lines, limit: b.maxTestLines, detail: `${item.lines}L >= ${b.maxTestLines}L` });
    for (const item of product.oversizedFixtures) {
      const detail = item.lines >= b.maxFixtureLines ? `${item.lines}L >= ${b.maxFixtureLines}L (${item.bytes}B)` : `${item.bytes}B >= ${b.maxFixtureBytes}B (${item.lines}L)`;
      findings.push({ kind: "oversized-fixture", scope: "product", path: item.path, lines: item.lines, bytes: item.bytes, limit: b.maxFixtureLines, maxBytes: b.maxFixtureBytes, detail });
    }
  }
  if (records) {
    if (records.liveBytes > b.maxRecordsBytes)
      findings.push({ kind: "records-live-bytes", scope: "records", bytes: records.liveBytes, limit: b.maxRecordsBytes, detail: `live records ${records.liveBytes}B > ${b.maxRecordsBytes}B` });
    if (records.pruneManifestBytes > b.maxPruneManifestBytes)
      findings.push({ kind: "prune-manifest-bloat", scope: "records", bytes: records.pruneManifestBytes, limit: b.maxPruneManifestBytes, detail: `prune manifests ${records.pruneManifestBytes}B > ${b.maxPruneManifestBytes}B` });
    if (records.indexBytes > b.maxIndexBytes)
      findings.push({ kind: "index-bloat", scope: "records", path: "INDEX.md", bytes: records.indexBytes, limit: b.maxIndexBytes, detail: `INDEX.md ${records.indexBytes}B > ${b.maxIndexBytes}B` });
  }
  return { healthy: findings.length === 0, sha: product?.sha ?? sha, budgets: b, product, records, findings };
}

const fmtBytes = b => b >= 1024 * 1024 ? `${(b / (1024 * 1024)).toFixed(2)} MiB` : b >= 1024 ? `${(b / 1024).toFixed(1)} KiB` : `${b} B`;

export function formatHygieneAudit(report) {
  const b = report?.budgets ?? HYGIENE_BUDGET_DEFAULTS;
  const findings = Array.isArray(report?.findings) ? report.findings : [];
  const lines = [`Hygiene audit: ${report?.healthy ? "HEALTHY" : `UNHEALTHY (${findings.length} finding(s))`} · sha ${String(report?.sha ?? "HEAD").slice(0, 12)}`];
  if (report?.product) {
    const p = report.product;
    lines.push(`Product: prod ${p.prodFiles}f/${p.prodLines}L · test ${p.testFiles}f/${p.testLines}L · fixture ${p.fixtureFiles}f/${p.fixtureLines}L · total ${p.totalTextLines}L · ratio ${p.testToProdRatio}x (<=${b.maxTestToProdRatio}x)`);
    const brittle = p.brittleProseCount ?? p.brittleProseAsserts.length;
    lines.push(
      `Hot spots: oversizedTests ${p.oversizedTests.length} (>=${b.maxTestLines}L) · `
      + `oversizedFixtures ${p.oversizedFixtures.length} (>=${b.maxFixtureLines}L|${fmtBytes(b.maxFixtureBytes)}) · `
      + `brittleProseAsserts ${brittle} · dupHarness ${p.duplicatedHarnessFiles ?? 0}`,
    );
    if (p.topBloatedFiles.length) {
      lines.push("Top bloated files:", ...p.topBloatedFiles.slice(0, 5).map(f => `  ${f.path} (${f.lines}L, ${f.kind})`));
    }
  }
  if (report?.records) {
    const r = report.records;
    lines.push(`Records: live ${r.liveFiles}f/${fmtBytes(r.liveBytes)} (<=${fmtBytes(b.maxRecordsBytes)}) · evidence ${r.evidenceFiles}f/${fmtBytes(r.evidenceBytes)} · sealed ${r.sealedFiles}f/${fmtBytes(r.sealedBytes)} · design ${r.designFiles}f/${fmtBytes(r.designBytes)} · rounds ${r.roundsFiles}f`);
    lines.push(`Records meta: INDEX.md ${fmtBytes(r.indexBytes)} (<=${fmtBytes(b.maxIndexBytes)}) · prune ${fmtBytes(r.pruneManifestBytes)} (<=${fmtBytes(b.maxPruneManifestBytes)})`);
  }
  if (findings.length) {
    lines.push(`Findings (${findings.length}):`, ...findings.slice(0, 10).map(f => `  - [${f.kind}] ${f.path ? `${f.path}: ` : ""}${f.detail}`));
    if (findings.length > 10) lines.push(`  ... +${findings.length - 10} more finding(s) (use --json)`);
  }
  if (lines.length > MAX_SUMMARY_LINES) {
    return [...lines.slice(0, MAX_SUMMARY_LINES - 1), `  ... +${lines.length - (MAX_SUMMARY_LINES - 1)} more lines (use --json)`].join("\n");
  }
  return lines.join("\n");
}

const posNum = v => typeof v === "number" && Number.isFinite(v) && v > 0;
const nonNegInt = v => typeof v === "number" && Number.isFinite(v) && v >= 0;

export function normalizeVolumeConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out = {};
  if (posNum(raw.maxTestToProdRatio)) out.maxTestToProdRatio = raw.maxTestToProdRatio;
  if (nonNegInt(raw.maxOversizedTests)) out.maxOversizedTests = Math.floor(raw.maxOversizedTests);
  if (nonNegInt(raw.maxOversizedFixtures)) out.maxOversizedFixtures = Math.floor(raw.maxOversizedFixtures);
  if (posNum(raw.maxCliLines)) out.maxCliLines = Math.floor(raw.maxCliLines);
  if (posNum(raw.maxTestLines)) out.maxTestLines = Math.floor(raw.maxTestLines);
  if (posNum(raw.maxFixtureLines)) out.maxFixtureLines = Math.floor(raw.maxFixtureLines);
  if (posNum(raw.maxFixtureBytes)) out.maxFixtureBytes = Math.floor(raw.maxFixtureBytes);
  return Object.keys(out).length ? out : undefined;
}

export function evaluateVolumeRatchet(productRepo, sha, volume) {
  const cfg = normalizeVolumeConfig(volume);
  if (!cfg || !productRepo || !sha) return [];
  const audit = auditProductHygiene(productRepo, sha, { budgets: cfg });
  const violations = [];
  if (cfg.maxTestToProdRatio !== undefined && audit.prodLines > 0 && audit.testToProdRatio > cfg.maxTestToProdRatio) {
    violations.push({ kind: "volume:test-ratio", path: ".", detail: `${audit.testToProdRatio}x > ${cfg.maxTestToProdRatio}x (${audit.testLines}L/${audit.prodLines}L)` });
  }
  if (cfg.maxOversizedTests !== undefined && audit.oversizedTests.length > cfg.maxOversizedTests) {
    violations.push({ kind: "volume:oversized-tests", path: audit.oversizedTests[0].path, detail: `${audit.oversizedTests.length} oversized test(s) > ${cfg.maxOversizedTests} max` });
  }
  if (cfg.maxOversizedFixtures !== undefined && audit.oversizedFixtures.length > cfg.maxOversizedFixtures) {
    violations.push({ kind: "volume:oversized-fixtures", path: audit.oversizedFixtures[0].path, detail: `${audit.oversizedFixtures.length} oversized fixture(s) > ${cfg.maxOversizedFixtures} max` });
  }
  return violations;
}
