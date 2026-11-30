// F-0015, F-0020, F-0021, P-0025, D-0016, D-0069
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { hasCommitFast, isAncestorFast } from "./dag.mjs";
import { run } from "./git-plumbing.mjs";
import { HANDOFFS } from "./handoff.mjs";

export const PRUNE_FILE_RE = /^prune\/(PR-\d{4})\.md$/;
export const MANIFEST_COMPACT_BYTES = 100 * 1024;
const PRUNABLE_TREE_DIR_RE = /^(?:evidence\/\d{4}(?:\/(?!time-binding(?:\/|$)).+)?|sealed\/judge\/\d{4}(?:\/[^/]+\/out(?:\/.+)?)?|rounds|plans|design|reviews|delegations)$/;
const TOP_ARCHIVE_DIR_RE = /^(?:rounds|plans|design|reviews|delegations)$/;
const FILE_ACTIONS = new Set(["pruned", "compacted", "archive-design", "archive-history"]);
const SHA256_RE = /^[0-9a-f]{64}$/;
const SHA40_RE = /^[0-9a-f]{40}$/;
const sha256Of = buf => createHash("sha256").update(buf).digest("hex");
const cleanCell = cell => cell.trim().replace(/^`([^`]*)`$/, "$1").replace(/\\\|/g, "|");
const escCell = value => String(value).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
const gitEnv = () => ({ GIT_TERMINAL_PROMPT: "0", ...process.env });
const safeRelPath = p => typeof p === "string" && p.length > 0 && !p.startsWith("/") && !p.split("/").some(s => !s || s === "." || s === "..");
const isPrunableTreeDir = dirPath => safeRelPath(dirPath) && PRUNABLE_TREE_DIR_RE.test(dirPath);

function parseManifestDocument(text, prId = "PR-0000") {
  const meta = { prId, title: `${prId} Records evidence prune and compaction`, dateIso: "", baseCommit: "", retainRounds: 5 };
  const rows = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (line.startsWith("# ")) meta.title = line.slice(2).trim();
    else if (line.startsWith("date: ")) meta.dateIso = line.slice(6).trim();
    else if (line.startsWith("baseCommit: ")) meta.baseCommit = line.slice(12).trim();
    else if (line.startsWith("retainRounds: ")) { const n = Number(line.slice(14).trim()); if (Number.isInteger(n)) meta.retainRounds = n; }
    if (!line.startsWith("|")) continue;
    const cells = line.split(/(?<!\\)\|/).slice(1, -1).map(cleanCell);
    if (cells.length < 5 || /^-+$/.test(cells[0]) || /^path$/i.test(cells[0])) continue;
    if (cells[1] === "prune-tree") {
      const dirPath = cells[0].replace(/\/+$/, ""), [, , treeSha, bytesStr, originCommit, countStr, , reason = ""] = cells;
      if (safeRelPath(dirPath) && /^\d+$/.test(bytesStr))
        rows.push({ prId, action: "prune-tree", dirPath, treeSha, bytes: Number(bytesStr), originCommit, fileCount: /^\d+$/.test(countStr ?? "") ? Number(countStr) : 0, reason });
      continue;
    }
    const typed = cells.length >= 7 && FILE_ACTIONS.has(cells[1]);
    const [entryPath, action, sha256, bytesStr, originCommit, newSha, newBytesStr, reason = ""] = typed
      ? cells : [cells[0], "pruned", cells[1], cells[2], cells[3], "", "", cells[4] ?? ""];
    if (!safeRelPath(entryPath) || !SHA256_RE.test(sha256) || !/^\d+$/.test(bytesStr) || !SHA40_RE.test(originCommit)) continue;
    rows.push({ prId, path: entryPath, action, sha256, bytes: Number(bytesStr), originCommit, reason, ...(SHA256_RE.test(newSha) ? { newSha256: newSha } : {}), ...(/^\d+$/.test(newBytesStr) ? { newBytes: Number(newBytesStr) } : {}) });
  }
  return { meta, rows };
}

export function parsePruneManifests(files, read) {
  const map = new Map();
  for (const path of [...files].filter(p => PRUNE_FILE_RE.test(p)).sort()) {
    const prId = PRUNE_FILE_RE.exec(path)[1];
    for (const row of parseManifestDocument(read(path) ?? "", prId).rows) {
      if (row.action === "prune-tree") {
        const prev = map.get(row.dirPath);
        const allTrees = prev?.action === "prune-tree" ? [...(prev.allTrees ?? [prev]), row] : [row];
        map.set(row.dirPath, { ...row, allTrees });
      } else map.set(row.path, row);
    }
  }
  return map;
}

export function resolvePrunedEntry(prunedMap, relPath) {
  if (!prunedMap || !safeRelPath(relPath)) return null;
  const exact = prunedMap.get(relPath);
  if (exact && exact.action !== "compacted") return exact;
  for (let idx = relPath.lastIndexOf("/"); idx > 0; idx = relPath.lastIndexOf("/", idx - 1)) {
    const hit = prunedMap.get(relPath.slice(0, idx));
    if (hit?.action === "prune-tree") return hit;
  }
  return exact ?? null;
}

export function renderPruneManifest({
  prId, title, dateIso, baseCommit, retainRounds,
  prunedTrees = [], prunedFiles = [], archivedDesigns = [], archivedHistory = [], compactedAudits = [], bytesSaved,
}) {
  const treeFiles = prunedTrees.reduce((n, t) => n + (t.fileCount || 0), 0);
  const fileRow = (action, r) => `| \`${escCell(r.path)}\` | ${action} | \`${r.sha256}\` | \`${r.bytes}\` | \`${r.originCommit}\` | — | — | ${escCell(r.reason)} |`;
  return [
    `# ${title || `${prId} Records evidence prune and compaction`}`, "",
    `id: ${prId}`, `date: ${dateIso}`, `baseCommit: ${baseCommit}`, `retainRounds: ${retainRounds}`,
    `prunedTrees: ${prunedTrees.length}`, `prunedFiles: ${prunedFiles.length + treeFiles}`,
    `archivedDesigns: ${archivedDesigns.length}`, `archivedHistory: ${archivedHistory.length}`,
    `compactedAudits: ${compactedAudits.length}`, `bytesSaved: ${bytesSaved}`, "", "## Manifest", "",
    "| Path | Action | SHA-256 | Bytes | Origin commit | New SHA-256 | New bytes | Reason |",
    "|---|---|---|---:|---|---|---:|---|",
    ...prunedTrees.map(t => `| \`${escCell(t.dirPath)}\` | prune-tree | \`${t.treeSha}\` | \`${t.bytes}\` | \`${t.originCommit}\` | \`${t.fileCount}\` | — | ${escCell(t.reason || "whole folder pruned")} |`),
    ...prunedFiles.map(p => fileRow("pruned", p)),
    ...archivedDesigns.map(d => fileRow("archive-design", d)),
    ...archivedHistory.map(h => fileRow("archive-history", h)),
    ...compactedAudits.map(c => `| \`${escCell(c.path)}\` | compacted | \`${c.preSha256 ?? c.sha256}\` | \`${c.preBytes ?? c.bytes}\` | \`${c.originCommit}\` | \`${c.postSha256 ?? c.newSha256}\` | \`${c.postBytes ?? c.newBytes}\` | ${escCell(c.reason)} |`),
  ].join("\n") + "\n";
}

function batchCheckObjects(repo, specs) {
  const result = new Map();
  if (!specs.length) return result;
  const lines = run("git", ["-C", repo, "--no-replace-objects", "cat-file", "--batch-check"], { input: `${specs.join("\n")}\n`, encoding: "utf8" }).split("\n");
  for (let i = 0; i < specs.length; i++) {
    const [sha, type, sizeStr] = (lines[i] ?? "").split(" ");
    result.set(specs[i], SHA40_RE.test(sha) && type && type !== "missing" && type !== "ambiguous" ? { sha, type, size: Number(sizeStr) } : null);
  }
  return result;
}

export function collapsePrunedToTrees(repo, originCommit, prunedRows, originPaths, reason = "folder pruned") {
  if (!prunedRows.length || !originPaths.length) return { prunedTrees: [], remainingFiles: prunedRows };
  const totalCount = new Map(), prunedCount = new Map(), prunedBytes = new Map();
  const ancestorsOf = p => { const out = []; for (let i = p.lastIndexOf("/"); i > 0; i = p.lastIndexOf("/", i - 1)) { const d = p.slice(0, i); if (isPrunableTreeDir(d)) out.push(d); } return out; };
  for (const p of originPaths) for (const d of ancestorsOf(p)) totalCount.set(d, (totalCount.get(d) ?? 0) + 1);
  for (const row of prunedRows) for (const d of ancestorsOf(row.path)) { prunedCount.set(d, (prunedCount.get(d) ?? 0) + 1); prunedBytes.set(d, (prunedBytes.get(d) ?? 0) + row.bytes); }
  const eligible = new Set([...prunedCount].filter(([d, c]) => c >= 2 || (c > 0 && c === totalCount.get(d) && !TOP_ARCHIVE_DIR_RE.test(d))).map(([d]) => d));
  const maximal = [...eligible].filter(d => !ancestorsOf(d).some(a => eligible.has(a))).sort();
  if (!maximal.length) return { prunedTrees: [], remainingFiles: prunedRows };
  const objs = batchCheckObjects(repo, maximal.map(d => `${originCommit}:${d}`)), prunedTrees = [], coveredDirs = [];
  for (const d of maximal) {
    const info = objs.get(`${originCommit}:${d}`);
    if (info?.type !== "tree") continue;
    prunedTrees.push({ dirPath: d, treeSha: info.sha, bytes: prunedBytes.get(d), originCommit, fileCount: prunedCount.get(d), reason });
    coveredDirs.push(`${d}/`);
  }
  return { prunedTrees, remainingFiles: coveredDirs.length ? prunedRows.filter(r => !coveredDirs.some(pre => r.path.startsWith(pre))) : prunedRows };
}

export function planOversizedManifestCompactions(repo, head, entries, readText, { compactManifestBytes = MANIFEST_COMPACT_BYTES } = {}) {
  const compacted = [], treePathsCache = new Map();
  const pathsAt = commit => {
    if (!treePathsCache.has(commit))
      treePathsCache.set(commit, hasCommitFast(repo, commit) && isAncestorFast(repo, commit, head)
        ? run("git", ["-C", repo, "--no-replace-objects", "ls-tree", "-r", "-z", "--full-tree", "--name-only", commit], { encoding: "utf8" }).split("\0").filter(Boolean) : null);
    return treePathsCache.get(commit);
  };
  for (const e of entries) {
    const m = PRUNE_FILE_RE.exec(e.path);
    if (!m || e.size <= compactManifestBytes) continue;
    const { meta, rows } = parseManifestDocument(readText(e.path), m[1]);
    const collapsible = rows.filter(r => r.action === "pruned" || r.action === "archive-design" || r.action === "archive-history");
    if (!collapsible.length) continue;
    const byCommit = new Map();
    for (const r of collapsible) (byCommit.get(r.originCommit) ?? byCommit.set(r.originCommit, []).get(r.originCommit)).push(r);
    const nextTrees = rows.filter(r => r.action === "prune-tree"), nextRemaining = [];
    let collapsedAny = false;
    for (const [originCommit, group] of byCommit) {
      const originPaths = pathsAt(originCommit);
      if (!originPaths) { nextRemaining.push(...group); continue; }
      const res = collapsePrunedToTrees(repo, originCommit, group, originPaths, `compacted from ${meta.prId}`);
      if (res.prunedTrees.length) collapsedAny = true;
      nextTrees.push(...res.prunedTrees);
      nextRemaining.push(...res.remainingFiles);
    }
    if (!collapsedAny) continue;
    const nextFiles = nextRemaining.filter(r => r.action === "pruned");
    const archivedDesigns = nextRemaining.filter(r => r.action === "archive-design");
    const archivedHistory = nextRemaining.filter(r => r.action === "archive-history");
    const compactedAudits = rows.filter(r => r.action === "compacted");
    const bytesSaved = [...nextTrees, ...nextFiles, ...archivedDesigns, ...archivedHistory].reduce((n, r) => n + r.bytes, 0) + compactedAudits.reduce((n, c) => n + Math.max(0, c.bytes - (c.newBytes ?? c.bytes)), 0);
    const nextBuf = Buffer.from(renderPruneManifest({ ...meta, baseCommit: meta.baseCommit || head, prunedTrees: nextTrees, prunedFiles: nextFiles, archivedDesigns, archivedHistory, compactedAudits, bytesSaved }), "utf8");
    if (nextBuf.length < e.size) compacted.push({ path: e.path, prId: meta.prId, preBytes: e.size, postBytes: nextBuf.length, treeCount: nextTrees.length, remainingFiles: nextRemaining.length, compactedBytes: nextBuf });
  }
  return compacted;
}

const treeKey = t => `${t.prId}:${t.originCommit}:${t.dirPath}`;

export function verifyPruneTombstones(repo, checks, failures, screening, { prunedByPath = null, compactedChecks = [] } = {}) {
  const allRows = prunedByPath ? [...prunedByPath.values()].flatMap(e => e.action === "prune-tree" ? (e.allTrees ?? [e]) : [e]) : [];
  const treeEntries = allRows.filter(e => e.action === "prune-tree");
  const rowsByPr = new Map();
  if (compactedChecks.length) for (const r of allRows) (rowsByPr.get(r.prId) ?? rowsByPr.set(r.prId, []).get(r.prId)).push(r);
  const failHandoff = detail => failures.push({ rule: "handoff", path: HANDOFFS, detail });
  const validCompactedPrIds = new Set();
  for (const { h, prId } of compactedChecks) {
    if (!rowsByPr.get(prId)?.length) failHandoff(`${h.id} filesCompacted tombstone ${prId} has no verifiable entries`);
    else validCompactedPrIds.add(prId);
  }
  const totalCount = checks.length + treeEntries.length + validCompactedPrIds.size;
  if (!totalCount) return;
  if (!existsSync(join(repo, ".git"))) { screening.push({ rule: "prune-shallow", path: HANDOFFS, detail: `no Git history to verify ${totalCount} pruned tombstone(s)` }); return; }
  let shallow = true;
  try { shallow = execFileSync("git", ["-C", repo, "rev-parse", "--is-shallow-repository"], { encoding: "utf8", env: gitEnv(), stdio: ["ignore", "pipe", "ignore"] }).trim() === "true"; } catch {}
  if (shallow) { screening.push({ rule: "prune-shallow", path: HANDOFFS, detail: `shallow checkout: skipped Git verification for ${totalCount} pruned tombstone(s)` }); return; }
  const headSha = hasCommitFast(repo, "HEAD"), allTrees = new Map(treeEntries.map(t => [treeKey(t), t]));
  for (const c of checks) if (c.entry.action === "prune-tree") for (const t of c.entry.allTrees ?? [c.entry]) allTrees.set(treeKey(t), t);
  const treeValid = new Map(), reportedTrees = new Set(), checkableTrees = [];
  for (const [key, t] of allTrees) {
    if (!isPrunableTreeDir(t.dirPath)) treeValid.set(key, "disallowed");
    else if (!SHA40_RE.test(t.originCommit) || !headSha || !isAncestorFast(repo, t.originCommit, headSha)) treeValid.set(key, "non-ancestor");
    else if (!SHA40_RE.test(t.treeSha)) treeValid.set(key, "mismatch");
    else checkableTrees.push([key, t]);
  }
  if (checkableTrees.length) {
    const objs = batchCheckObjects(repo, [...new Set(checkableTrees.map(([, t]) => `${t.originCommit}:${t.dirPath}`))]);
    for (const [key, t] of checkableTrees) treeValid.set(key, objs.get(`${t.originCommit}:${t.dirPath}`)?.type === "tree" && objs.get(`${t.originCommit}:${t.dirPath}`).sha === t.treeSha ? "ok" : "mismatch");
  }
  const blobChecks = [], treeFileChecks = [];
  for (const item of checks) {
    if (item.entry.action === "prune-tree") {
      const trees = item.entry.allTrees ?? [item.entry], bad = trees.find(t => treeValid.get(treeKey(t)) !== "ok");
      if (!bad) { treeFileChecks.push({ ...item, trees }); continue; }
      const key = treeKey(bad), st = treeValid.get(key);
      reportedTrees.add(key);
      failHandoff(st === "non-ancestor" ? `${item.h.id} names ${item.f}, whose prune tombstone ${bad.prId} originCommit ${bad.originCommit} is not an ancestor of HEAD` : `${item.h.id} names ${item.f}, whose prune tombstone ${bad.prId} treeSha does not match ${bad.originCommit}:${bad.dirPath}`);
    } else if (!headSha || !isAncestorFast(repo, item.entry.originCommit, headSha)) failHandoff(`${item.h.id} names ${item.f}, whose prune tombstone ${item.entry.prId} originCommit ${item.entry.originCommit} is not an ancestor of HEAD`);
    else blobChecks.push(item);
  }
  for (const prId of validCompactedPrIds) for (const row of rowsByPr.get(prId) ?? []) {
    if (row.action === "prune-tree") continue;
    if (!headSha || !isAncestorFast(repo, row.originCommit, headSha)) failures.push({ rule: "prune", path: `prune/${prId}.md`, detail: `${row.path} in ${prId}: originCommit ${row.originCommit} is not an ancestor of HEAD` });
    else blobChecks.push({ h: { id: prId }, f: row.path, entry: row, rule: "prune", path: `prune/${prId}.md` });
  }
  if (treeFileChecks.length) {
    const fileObjs = batchCheckObjects(repo, [...new Set(treeFileChecks.flatMap(c => c.trees.map(t => `${t.originCommit}:${c.f}`)))]);
    for (const { h, f, entry, trees } of treeFileChecks) if (!trees.some(t => fileObjs.get(`${t.originCommit}:${f}`)?.type === "blob")) failHandoff(`${h.id} names ${f}, missing from prune tombstone ${entry.prId} at ${entry.originCommit}`);
  }
  for (const [key, t] of allTrees) if (treeValid.get(key) !== "ok" && !reportedTrees.has(key))
    failures.push({ rule: "prune", path: `prune/${t.prId}.md`, detail: `prune-tree ${t.dirPath} in ${t.prId}: ${treeValid.get(key) === "non-ancestor" ? `originCommit ${t.originCommit} is not an ancestor of HEAD` : treeValid.get(key) === "disallowed" ? `dirPath ${t.dirPath} is not a prunable tree directory` : `treeSha ${t.treeSha} does not match ${t.originCommit}:${t.dirPath}`}` });
  if (!blobChecks.length) return;
  const specs = [...new Set(blobChecks.map(c => `${c.entry.originCommit}:${c.f}`))], out = run("git", ["-C", repo, "--no-replace-objects", "cat-file", "--batch"], { input: `${specs.join("\n")}\n` }), verified = new Map();
  for (let at = 0, i = 0; i < specs.length; i++) {
    const nl = out.indexOf(10, at), header = out.subarray(at, nl).toString("utf8");
    at = nl + 1;
    if (header.endsWith(" missing")) { verified.set(specs[i], null); continue; }
    const [, type, sizeStr] = header.split(" "), size = Number(sizeStr), buf = out.subarray(at, at + size);
    at += size + 1;
    verified.set(specs[i], type === "blob" ? { bytes: size, sha256: sha256Of(buf) } : null);
  }
  for (const { h, f, entry, rule, path } of blobChecks) {
    const actual = verified.get(`${entry.originCommit}:${f}`);
    if (!actual || actual.bytes !== entry.bytes || actual.sha256 !== entry.sha256)
      failures.push({ rule: rule ?? "handoff", path: path ?? HANDOFFS, detail: `${h.id} names ${f}, whose prune tombstone ${entry.prId} does not match ${entry.originCommit}:${f}` });
  }
}
