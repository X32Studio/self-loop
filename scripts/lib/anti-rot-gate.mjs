// F-0019, F-0020, F-0021, P-0022, P-0023, P-0025, D-0016, D-0069
import { collectArchFacts } from "./arch-facts.mjs";
import { git, gitOk, run } from "./git-plumbing.mjs";
import { evaluateVolumeRatchet, normalizeVolumeConfig } from "./hygiene-audit.mjs";

export const DEFAULT_LIB_CEILING = 500;
export const DEFAULT_MAX_DEBT_LINES = 45;
const DEFAULT_LIB_PREFIX = "scripts/lib/";
const MONO_DOC_PATH = "docs/MONO.md";
const DEBT_DOC_PATH = "DEBT.md";
const BANNED_DOC_DIRS = Object.freeze(["design", "decisions"]);
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const CLI_SCRIPT_RE = /^scripts\/[^/]+\.mjs$/;

const cleanPath = p => String(p).trim().replace(/^\.\//, "");

function countLines(text) {
  if (!text) return 0;
  let n = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return text.charCodeAt(text.length - 1) === 10 ? n : n + 1;
}

function hasBlobAt(productRepo, sha, rel) {
  if (!productRepo || !sha) return false;
  if (!gitOk(productRepo, "--no-replace-objects", "cat-file", "-e", `${sha}:${rel}`)) return false;
  return git(productRepo, "--no-replace-objects", "cat-file", "-t", `${sha}:${rel}`) === "blob";
}

function collectDocSprawl(productRepo, sha, maxDebtLines) {
  if (!hasBlobAt(productRepo, sha, MONO_DOC_PATH)) return [];
  const found = [];
  const raw = run(
    "git",
    ["-C", productRepo, "--no-replace-objects", "ls-tree", "-r", "-z", "--full-tree", "--name-only", sha, "--", ...BANNED_DOC_DIRS],
    { encoding: "utf8" },
  );
  const banned = raw.split("\0").filter(p => BANNED_DOC_DIRS.some(d => p.startsWith(`${d}/`))).sort();
  for (const path of banned) {
    found.push({
      kind: "doc-sprawl:banned-dir",
      path,
      detail: `tracked file under banned product dir ${path.split("/")[0]}/ while ${MONO_DOC_PATH} exists`,
    });
  }
  if (hasBlobAt(productRepo, sha, DEBT_DOC_PATH)) {
    const body = run("git", ["-C", productRepo, "--no-replace-objects", "cat-file", "-p", `${sha}:${DEBT_DOC_PATH}`], { encoding: "utf8" });
    const lines = countLines(body);
    if (lines > maxDebtLines) {
      found.push({
        kind: "doc-sprawl:debt-bloat",
        path: DEBT_DOC_PATH,
        detail: `${lines}L > ${maxDebtLines}L ceiling`,
      });
    }
  }
  return found;
}

export function normalizeRatchetConfig(raw) {
  const base = { enabled: false, maxLibLines: DEFAULT_LIB_CEILING, libPrefix: DEFAULT_LIB_PREFIX, waivedLibs: [] };
  if (raw === true) return { ...base, enabled: true };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const enabled = raw.enabled !== false;
  const maxLibLines = typeof raw.maxLibLines === "number" && Number.isFinite(raw.maxLibLines) && raw.maxLibLines > 0
    ? Math.floor(raw.maxLibLines)
    : DEFAULT_LIB_CEILING;
  const libPrefix = typeof raw.libPrefix === "string" && raw.libPrefix.length > 0
    ? raw.libPrefix
    : DEFAULT_LIB_PREFIX;
  const waivedLibs = Array.isArray(raw.waivedLibs)
    ? raw.waivedLibs.filter(item => typeof item === "string" && item.trim().length > 0).map(cleanPath)
    : [];
  const maxDebtLines = typeof raw.maxDebtLines === "number" && Number.isFinite(raw.maxDebtLines) && raw.maxDebtLines > 0
    ? Math.floor(raw.maxDebtLines)
    : undefined;
  const volume = normalizeVolumeConfig(raw.volume);
  return { enabled, maxLibLines, libPrefix, waivedLibs, ...(maxDebtLines !== undefined ? { maxDebtLines } : {}), ...(volume ? { volume } : {}) };
}

function fileEntriesOf(facts) {
  if (facts?.fileLines && typeof facts.fileLines === "object") {
    return Object.entries(facts.fileLines)
      .filter(([, lines]) => typeof lines === "number")
      .map(([path, lines]) => ({ path, lines }))
      .sort((a, b) => a.path.localeCompare(b.path));
  }
  const list = Array.isArray(facts?.files) ? facts.files : Array.isArray(facts?.largestFiles) ? facts.largestFiles : [];
  return list
    .filter(f => f && typeof f.path === "string" && typeof f.lines === "number")
    .map(({ path, lines }) => ({ path, lines }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

export function evaluateAntiRotRatchet(
  productRepo,
  sha,
  { maxLibLines = DEFAULT_LIB_CEILING, libPrefix = DEFAULT_LIB_PREFIX, waivedLibs = [], maxDebtLines = DEFAULT_MAX_DEBT_LINES, volume = null, cache = true, facts = null } = {},
) {
  const ceiling = typeof maxLibLines === "number" && Number.isFinite(maxLibLines) && maxLibLines > 0 ? Math.floor(maxLibLines) : DEFAULT_LIB_CEILING;
  const debtCeiling = typeof maxDebtLines === "number" && Number.isFinite(maxDebtLines) && maxDebtLines > 0 ? Math.floor(maxDebtLines) : DEFAULT_MAX_DEBT_LINES;
  const prefix = typeof libPrefix === "string" && libPrefix.length > 0 ? libPrefix : DEFAULT_LIB_PREFIX;
  const waived = new Set((Array.isArray(waivedLibs) ? waivedLibs : []).map(cleanPath));
  const resolvedSha = facts?.sha
    ?? (productRepo && sha && !FULL_SHA_RE.test(sha)
      ? git(productRepo, "--no-replace-objects", "rev-parse", `${sha}^{commit}`)
      : sha);
  const arch = facts ?? collectArchFacts(productRepo, resolvedSha, { cache });
  const antiRot = arch?.antiRot ?? {};
  const violations = [];
  let commentBloat = 0, libSoftBreach = 0, hardcodedLiterals = 0, testRot = 0;

  for (const item of antiRot.commentBloat ?? []) {
    commentBloat++;
    violations.push({ kind: "comment-bloat", path: item.path, detail: `${item.proseLines} prose lines (${Math.round((item.ratio ?? 0) * 100)}%)` });
  }
  for (const { path, lines } of fileEntriesOf(arch)) {
    if (!path.startsWith(prefix) || !path.endsWith(".mjs") || lines < ceiling || waived.has(path)) continue;
    libSoftBreach++;
    violations.push({ kind: "lib-soft-breach", path, detail: `${lines}L >= ${ceiling}L ceiling` });
  }
  for (const item of antiRot.hardcodedLiterals ?? []) {
    hardcodedLiterals++;
    violations.push({ kind: "hardcoded-literal", path: item.path, detail: `${item.kind} "${item.match}" at line ${item.line}` });
  }
  for (const item of antiRot.testRot ?? []) {
    testRot++;
    violations.push({ kind: "test-rot", path: item.path, detail: `${item.kind} test at line ${item.line}` });
  }
  const docSprawlItems = collectDocSprawl(productRepo, arch?.sha ?? resolvedSha, debtCeiling);
  violations.push(...docSprawlItems);
  const docSprawl = docSprawlItems.length;
  const volumeItems = volume && productRepo ? evaluateVolumeRatchet(productRepo, arch?.sha ?? resolvedSha, volume) : [];
  if (volume && typeof volume.maxCliLines === "number" && Number.isFinite(volume.maxCliLines) && volume.maxCliLines > 0) {
    const cliCeiling = Math.floor(volume.maxCliLines);
    for (const { path, lines } of fileEntriesOf(arch)) {
      if (CLI_SCRIPT_RE.test(path) && lines > cliCeiling && !waived.has(path))
        volumeItems.push({ kind: "volume:cli-lines", path, detail: `${lines}L > ${cliCeiling}L ceiling` });
    }
  }
  violations.push(...volumeItems);
  const volumeBreaches = volumeItems.length;

  return {
    ok: violations.length === 0,
    sha: arch?.sha ?? resolvedSha,
    violations,
    counts: {
      commentBloat,
      libSoftBreach,
      hardcodedLiterals,
      testRot,
      ...(docSprawl > 0 ? { docSprawl } : {}),
      ...(volumeBreaches > 0 ? { volume: volumeBreaches } : {}),
    },
  };
}

export function formatAntiRotFindings(result, limit = 6) {
  const items = Array.isArray(result?.violations) ? result.violations : [];
  if (!items.length) return "clean";
  const max = Number.isInteger(limit) && limit > 0 ? limit : 6;
  const shown = items.slice(0, max).map(v => `${v.kind} ${v.path} (${v.detail})`);
  if (items.length > max) shown.push(`+${items.length - max} more`);
  return shown.join("; ");
}
