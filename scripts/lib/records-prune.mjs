// F-0015, F-0020, F-0021, F-0023, P-0025, P-0027, D-0016, D-0069, R-0055-judge-frame-hygiene, R-0055-judge-frame-alphax, R-0060-judge-frame-doc-system
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { MAX_AUDIT_JSON_BYTES, serializeBoundedAudit } from "../audit-access.mjs";
import { indexOfTree } from "../records-check.mjs";
import { parseRows, TRAJECTORY } from "../trajectory.mjs";
import { FEATURE_EVENTS } from "./blueprint.mjs";
import { blobs, git, run } from "./git-plumbing.mjs";
import { HANDOFFS, parseHandoffs } from "./handoff.mjs";
import { installRecordsPreCommitHook } from "./init.mjs";
import { collapsePrunedToTrees, MANIFEST_COMPACT_BYTES, parsePruneManifests, planOversizedManifestCompactions, PRUNE_FILE_RE, renderPruneManifest, resolvePrunedEntry } from "./prune-tombstones.mjs";
import { commitRecords } from "./records-commit.mjs";
import { parseWindows, WINDOWS } from "./window-state.mjs";

export { parsePruneManifests, resolvePrunedEntry };

const PRUNABLE_EVIDENCE_RE = /^evidence\/\d{4}\/(?!time-binding\/).+/;
const PRUNABLE_SEALED_LOG_RE = /^sealed\/judge\/\d{4}\/[^/]+(?:\.log\.gz|-log\.jsonl)$/;
const PRUNABLE_SEALED_OUT_RE = /^sealed\/judge\/\d{4}\/[^/]+\/out\/.+/;
const PRUNABLE_SEALED_AUDIT_RE = /^sealed\/judge\/\d{4}\/[^/]+-audit\.json$/;
const RAW_TRANSCRIPT_LOG_RE = /^(?:evidence|sealed\/judge)\/\d{4}\/.+(?:\.log\.gz|-log\.jsonl)$/;
const PRUNABLE_DESIGN_RE = /^design\/[A-Za-z0-9][A-Za-z0-9._-]*\.md$/;
const PRUNABLE_HISTORY_RE = /^(?:rounds\/\d{4}-.+\.md|reviews\/.+\.md|delegations\/T-\d{4}\.md|plans\/PL-\d{4}\.md)$/;
const AUDIT_JSON_RE = /^(?:evidence|sealed\/judge)\/\d{4}\/[^/]+-audit\.json$/;
const P2_PROTECTED_RE = /^(?:evidence\/\d{4}\/time-binding\/|evidence\/normal-entry\/|evidence\/blueprint\/)/;
const P4_PROTECTED_RE = /^sealed\/(?:judge\/\d{4}\/[^/]+\.md|critic\/\d{4}\/[^/]+\.md)$/;
const ACTIVE_CITE_RECORD_RE = /^(?:(?:purpose|decisions|blueprint|forecasts|reviews|interventions|lessons)\/.+|evidence\/\d{4}\/time-binding\/TB-[0-9a-f]{64}\.json)$/;
const ROUND_FILE_RE = /^rounds\/(\d{4})-.+\.md$/;
const PLAN_FILE_RE = /^plans\/(PL-\d{4})\.md$/;
const REVIEW_FILE_RE = /^reviews\/.+\.md$/;
const DELEGATION_FILE_RE = /^delegations\/(T-\d{4})\.md$/;
const PURPOSE_FILE_RE = /^purpose\/(P-\d{4})\.md$/;
const FEATURE_FILE_RE = /^blueprint\/(F-\d{4})\.md$/;
const EVIDENCE_CITE_RE = /\bevidence\/(\d{4})\/([A-Za-z0-9_-][A-Za-z0-9._/-]*[A-Za-z0-9_-]|[A-Za-z0-9_-])(?![*<])/g;
const DESIGN_CITE_RE = /\b(design\/[A-Za-z0-9][A-Za-z0-9._-]*\.md)(?!@[0-9a-f]{7,40}\b)/g;
const HISTORY_CITE_RE = /\b(reviews\/[A-Za-z0-9][A-Za-z0-9._-]*\.md|delegations\/T-\d{4}\.md|T-\d{4})\b/g;
const PENDING_STATUS_RE = /^status:\s*(?:pending|proposed)\b/mi;
const RAISED_FIRST_RE = /^raised-first:[ \t]*(.+)$/gm;
const isUnfrozenOldArtifact = relPath => RAW_TRANSCRIPT_LOG_RE.test(relPath) || PRUNABLE_SEALED_AUDIT_RE.test(relPath) || PRUNABLE_SEALED_OUT_RE.test(relPath);
const pad4 = n => String(n).padStart(4, "0");
const sha256Of = buf => createHash("sha256").update(buf).digest("hex");
const cleanCell = cell => cell.trim().replace(/^`([^`]*)`$/, "$1").replace(/\\\|/g, "|");
const gitEnv = () => ({ GIT_TERMINAL_PROMPT: "0", ...process.env });

export const isPrunableDesignPath = relPath => typeof relPath === "string" && PRUNABLE_DESIGN_RE.test(relPath);
export const isPrunableHistoryPath = relPath => typeof relPath === "string" && PRUNABLE_HISTORY_RE.test(relPath);
export const isPrunablePath = relPath => typeof relPath === "string"
  && (PRUNABLE_EVIDENCE_RE.test(relPath) || PRUNABLE_SEALED_LOG_RE.test(relPath)
    || PRUNABLE_SEALED_OUT_RE.test(relPath) || PRUNABLE_SEALED_AUDIT_RE.test(relPath) || PRUNABLE_DESIGN_RE.test(relPath));

function treeEntriesWithSize(repo, treeish) {
  const entries = [];
  for (const raw of run("git", ["-C", repo, "--no-replace-objects", "ls-tree", "-r", "-l", "-z", "--full-tree", treeish], { encoding: "utf8" }).split("\0")) {
    const tab = raw.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, sha, sizeStr] = raw.slice(0, tab).trim().split(/\s+/);
    if (type === "blob" && (mode === "100644" || mode === "100755")) entries.push({ path: raw.slice(tab + 1), sha, size: Number(sizeStr) });
  }
  return entries;
}

export function liveEvidenceStats(state, { maxAuditBytes = MAX_AUDIT_JSON_BYTES } = {}) {
  const paths = state?.files instanceof Map ? [...state.files.keys()] : Array.isArray(state?.files) ? state.files : [];
  const sizesFromGit = new Map();
  if (state?.repo && existsSync(join(state.repo, ".git"))) try { for (const e of treeEntriesWithSize(state.repo, state.head ?? "HEAD")) sizesFromGit.set(e.path, e.size); } catch {}
  let fileCount = 0, totalBytes = 0;
  const oversizedAudits = [];
  for (const p of paths) {
    const isEv = p.startsWith("evidence/"), isAudit = AUDIT_JSON_RE.test(p);
    if (!isEv && !isAudit) continue;
    let size = sizesFromGit.get(p) ?? 0;
    if (state?.repo && existsSync(join(state.repo, p))) try { size = statSync(join(state.repo, p)).size; } catch {}
    else if (!sizesFromGit.has(p) && typeof state?.read === "function") size = Buffer.byteLength(state.read(p) ?? "", "utf8");
    if (isEv) { fileCount++; totalBytes += size; }
    if (isAudit && size > maxAuditBytes) oversizedAudits.push({ path: p, bytes: size });
  }
  oversizedAudits.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
  return { fileCount, totalBytes, oversizedAudits };
}

const readBlobsByPath = (repo, entries) => !entries.length ? new Map()
  : new Map(blobs(repo, entries.map(e => e.sha)).map((b, i) => [entries[i].path, b]));

function readMonoDoc(targetDir, docPath, branch) {
  if (!targetDir || !existsSync(targetDir)) return null;
  if (!existsSync(join(targetDir, ".git"))) return existsSync(join(targetDir, docPath)) ? readFileSync(join(targetDir, docPath), "utf8") : null;
  for (const ref of [...(branch ? [branch] : []), "HEAD"]) {
    try { return execFileSync("git", ["-C", targetDir, "--no-replace-objects", "show", `${ref}:${docPath}`], { encoding: "utf8", env: gitEnv(), stdio: ["ignore", "pipe", "ignore"] }); } catch {}
  }
  return null;
}

function extractRetainedRecordDesigns(monoText) {
  const out = [];
  let inSec3 = false;
  for (const line of String(monoText ?? "").split(/\r?\n/)) {
    if (/^##\s+3\.\s+/.test(line)) { inSec3 = true; continue; }
    if (inSec3 && /^##\s+/.test(line)) break;
    if (!inSec3 || !line.trim().startsWith("|")) continue;
    const cells = line.trim().split(/(?<!\\)\|/).slice(1, -1).map(cleanCell);
    if (cells.length < 2 || /^[-:]+$/.test(cells[0]) || /^document\s*path$|^path$/i.test(cells[0])) continue;
    const docPath = (/^\[[^\]]*\]\(([^)]+)\)$/.exec(cells[0])?.[1] ?? cells[0]).replace(/^`([^`]*)`$/, "$1").trim();
    if (cells[1].toLowerCase() === "records" && PRUNABLE_DESIGN_RE.test(docPath)) out.push(docPath);
  }
  return out;
}

function resolveMonoDesignPolicy(repo, readText, byPath, opts = {}) {
  let diskCfg = null, monoConfigured = false, monoDocLabel = null;
  const configDir = opts.configFile ? dirname(resolve(opts.configFile)) : repo, retainedDesigns = new Set();
  if (byPath.has("loop.json")) try { diskCfg = JSON.parse(readText("loop.json")); } catch {}
  else if (existsSync(join(repo, "loop.json"))) try { diskCfg = JSON.parse(readFileSync(join(repo, "loop.json"), "utf8")); } catch {}
  const loopCfg = opts.config ?? diskCfg;
  const rawPhase = opts.config?.phase ?? loopCfg?.phase ?? diskCfg?.phase ?? null;
  const activePhase = typeof rawPhase === "string" && rawPhase.trim() ? rawPhase.trim() : null;
  const addRetained = list => { for (const p of list) if (typeof p === "string" && PRUNABLE_DESIGN_RE.test(p.trim())) retainedDesigns.add(p.trim()); };
  if (Array.isArray(opts.retainedDesigns)) { monoConfigured = true; addRetained(opts.retainedDesigns); }
  const ssot = loopCfg?.ssot;
  if (Array.isArray(ssot?.retainedDesigns)) { monoConfigured = true; addRetained(ssot.retainedDesigns); }
  for (const entry of Array.isArray(ssot?.entries) ? ssot.entries : []) {
    if (!entry?.monoContract || typeof entry?.doc !== "string") continue;
    const rawRepo = entry.repo && entry.repo !== "product" ? ssot.repos?.[entry.repo] : null;
    const targetDir = entry.repo && entry.repo !== "product" ? (typeof rawRepo === "string" ? resolve(configDir, rawRepo) : null)
      : (opts.product ? resolve(opts.product) : (typeof loopCfg?.product === "string" ? resolve(configDir, loopCfg.product) : null));
    const docText = typeof opts.monoDocText === "string" ? opts.monoDocText : readMonoDoc(targetDir, entry.doc, loopCfg?.branch);
    if (docText !== null) { monoConfigured = true; monoDocLabel ??= entry.doc; addRetained(extractRetainedRecordDesigns(docText)); }
  }
  const nonNeg = v => Number.isInteger(v) && v >= 0 ? v : undefined;
  return {
    activePhase, monoConfigured, retainedDesigns, monoDocLabel,
    configArchiveHistory: typeof loopCfg?.archiveHistory === "boolean" ? loopCfg.archiveHistory : undefined,
    configRetainLogRounds: nonNeg(loopCfg?.retainLogRounds), configRetainHistory: nonNeg(loopCfg?.retainHistory),
  };
}

const addEvidenceCitations = (text, addTarget) => {
  for (const m of text.matchAll(EVIDENCE_CITE_RE)) if (!/[*<>]|\.\.\.|NNNN/.test(text.slice(m.index).match(/^[^\s`'")\]}>,;]+/)?.[0] ?? m[0])) addTarget(m[0]);
};
const addHistoryCitations = (text, exactSet) => {
  for (const m of text.matchAll(HISTORY_CITE_RE)) exactSet.add(m[1].startsWith("T-") ? `delegations/${m[1]}.md` : m[1]);
};

function buildProtectionSet(repo, entries, retainRounds, opts = {}) {
  const byPath = new Map(entries.map(e => [e.path, e]));
  const metaPaths = new Set([TRAJECTORY, FEATURE_EVENTS, WINDOWS, HANDOFFS, "records.json", "loop.json"]);
  const planEntries = [], activeCiteEntries = [], roundEntries = [], designEntries = [], reviewEntries = [], delegationEntries = [];
  for (const e of entries) {
    if (metaPaths.has(e.path) || ACTIVE_CITE_RECORD_RE.test(e.path)) activeCiteEntries.push(e);
    else if (PLAN_FILE_RE.test(e.path)) planEntries.push(e);
    else if (ROUND_FILE_RE.test(e.path)) roundEntries.push(e);
    else if (PRUNABLE_DESIGN_RE.test(e.path)) designEntries.push(e);
    else if (DELEGATION_FILE_RE.test(e.path)) delegationEntries.push(e);
    if (REVIEW_FILE_RE.test(e.path)) reviewEntries.push(e);
  }
  const textMap = new Map([...readBlobsByPath(repo, [...activeCiteEntries, ...planEntries])].map(([p, b]) => [p, b.toString("utf8")]));
  const readText = p => textMap.get(p) ?? "";
  const protectedExact = new Set(), protectedPrefixes = [], histExact = new Set(), histPrefixes = [];
  const addTargetTo = (exactSet, preList) => raw => {
    const cleaned = typeof raw === "string" ? raw.replace(/[.,:;!?]+$/, "") : "";
    if (!cleaned) return;
    if (cleaned === "evidence" || cleaned.startsWith("evidence/")) {
      if (cleaned.split("/").filter(Boolean).length < 3 || /[*<>]|\.\.\.|NNNN/.test(cleaned)) return;
    }
    if (cleaned.endsWith("/")) preList.push(cleaned);
    else { exactSet.add(cleaned); preList.push(`${cleaned}/`); }
  };
  const protectPathOrDir = addTargetTo(protectedExact, protectedPrefixes);
  const protectHistorical = addTargetTo(histExact, histPrefixes);

  let handoffs = [], trajRows = [];
  if (byPath.has(HANDOFFS)) try { handoffs = parseHandoffs(readText(HANDOFFS)); } catch {}
  if (byPath.has(TRAJECTORY)) try { trajRows = parseRows(readText(TRAJECTORY)); } catch {}

  let maxRound = 0;
  for (const e of entries) { const m = /^(?:rounds|evidence|sealed\/judge)\/(\d{4})/.exec(e.path); if (m) maxRound = Math.max(maxRound, Number(m[1])); }
  for (const h of handoffs) if (Number.isInteger(h.round)) maxRound = Math.max(maxRound, h.round);
  for (const r of trajRows) {
    if (Number.isInteger(r.round)) maxRound = Math.max(maxRound, r.round);
    if (r.ciReceipt) protectedExact.add(r.ciReceipt);
    if (r.suiteReceipt) protectedExact.add(r.suiteReceipt);
  }
  const featureStatus = new Map();
  if (byPath.has(FEATURE_EVENTS)) {
    for (const line of readText(FEATURE_EVENTS).split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        if (ev?.feature && ev?.status) featureStatus.set(ev.feature, ev.status);
        if (ev?.evidence?.ci) protectedExact.add(ev.evidence.ci);
        if (ev?.evidence?.suiteReceipt) protectedExact.add(ev.evidence.suiteReceipt);
        const rm = /^R-(\d{4})-([a-z0-9-]+)$/.exec(ev?.evidence?.round ?? "");
        if (rm) protectedExact.add(`rounds/${rm[1]}-${rm[2]}.md`);
        if (typeof ev?.evidence?.acceptance === "string") protectedExact.add(ev.evidence.acceptance.split("#")[0]);
      } catch {}
    }
  }
  const monoPolicy = resolveMonoDesignPolicy(repo, readText, byPath, opts);
  let activeWindowStart = null;
  if (byPath.has(WINDOWS)) {
    try {
      const openById = new Map();
      for (const w of parseWindows(readText(WINDOWS), WINDOWS)) {
        if (w.ciReceipt) protectedExact.add(w.ciReceipt);
        if (w.suiteReceipt) protectedExact.add(w.suiteReceipt);
        if (w.type === "open") openById.set(w.id, w); else if (w.type === "close") openById.delete(w.id);
      }
      for (const open of openById.values()) {
        if (!monoPolicy.activePhase || open.phase === monoPolicy.activePhase)
          activeWindowStart = activeWindowStart === null ? open.startRound : Math.min(activeWindowStart, open.startRound);
      }
    } catch {}
  }

  const isOpenFeature = f => (featureStatus.has(f) ? !["done", "retired"].includes(featureStatus.get(f)) : byPath.has(`blueprint/${f}.md`));
  const latestArch = handoffs.findLast(h => h.role === "reviewer" && /^reviewer-architecture(?:-[a-z-]+)*$/.test(h.step));
  for (const f of latestArch?.files ?? []) if (f.endsWith("-arch-facts.json")) protectedExact.add(f);
  const latestOpenActor = new Map(), latestOpenRuling = new Map(), latestPhaseFrame = new Map(), openFeatureCommits = new Set();
  for (const h of handoffs) {
    if (h.role === "reviewer" && h.step === "reviewer-frame" && h.record && byPath.has(h.record)) latestPhaseFrame.set(h.phase ?? "", h.record);
    if (h.record && (h.role === "critic" || h.role === "judge" || h.role === "actor"))
      for (const f of h.features ?? []) if (isOpenFeature(f)) (h.role === "actor" ? latestOpenActor : latestOpenRuling).set(f, h);
    if (h.role !== "judge" || !(h.files ?? []).some(f => f.endsWith("/out/comment-resolutions.json") && byPath.has(f))) continue;
    for (const f of h.files ?? []) if (f.endsWith("/out/comment-resolutions.json") || f.endsWith("-audit.json")) protectedExact.add(f);
    if (h.audit?.file) protectedExact.add(h.audit.file);
  }
  for (const rec of latestPhaseFrame.values()) protectedExact.add(rec);
  for (const h of latestOpenActor.values()) protectedExact.add(h.record);
  for (const h of latestOpenRuling.values()) {
    protectedExact.add(h.record);
    if (h.product?.commit) openFeatureCommits.add(h.product.commit);
    if (h.product?.base) openFeatureCommits.add(h.product.base);
  }
  if (openFeatureCommits.size) {
    const latestBySha = new Map();
    for (const h of handoffs) {
      if (h.role !== "actor" || !h.record) continue;
      if (openFeatureCommits.has(h.product?.commit)) latestBySha.set(h.product.commit, h.record);
      if (openFeatureCommits.has(h.product?.base)) latestBySha.set(h.product.base, h.record);
    }
    for (const rec of latestBySha.values()) protectedExact.add(rec);
  }
  for (const e of activeCiteEntries.filter(x => x.path.startsWith("interventions/"))) {
    for (const m of readText(e.path).matchAll(RAISED_FIRST_RE)) {
      for (const [s] of m[1].matchAll(/\b(?:R-\d{4}-[a-z0-9-]+|PL-\d{4}|T-\d{4})\b/g))
        protectedExact.add(s.startsWith("R-") ? `rounds/${s.slice(2)}.md` : s.startsWith("PL-") ? `plans/${s}.md` : `delegations/${s}.md`);
    }
  }

  const supersededPlans = new Set(), supersededPurpose = new Set();
  for (const e of activeCiteEntries.filter(x => PURPOSE_FILE_RE.test(x.path)))
    for (const s of [...readText(e.path).matchAll(/^supersedes:\s*(.+)$/gmi)].flatMap(m => m[1].split(/[,\s]+/).filter(Boolean))) supersededPurpose.add(s);
  const parsedPlans = planEntries.map(e => {
    const text = readText(e.path);
    for (const s of [...text.matchAll(/^supersedes:\s*(.+)$/gmi)].flatMap(m => m[1].split(/[,\s]+/).filter(Boolean))) supersededPlans.add(s);
    return { id: PLAN_FILE_RE.exec(e.path)[1], path: e.path, handoffs: [...text.matchAll(/^handoff:\s*(R-\d{4}-[a-z-]+)\s*$/gmi)].map(m => m[1]) };
  });
  const retainLogRounds = Number.isInteger(opts.retainLogRounds) && opts.retainLogRounds >= 0 ? opts.retainLogRounds : (monoPolicy.configRetainLogRounds ?? 1);
  const inWin = (round, keep) => Number.isInteger(round) && (round > maxRound - keep || (activeWindowStart !== null && round >= activeWindowStart));
  const isInLiveWindow = round => inWin(round, retainRounds);
  const isInLogWindow = round => inWin(round, retainLogRounds);
  const currentPlans = parsedPlans.filter(p => !supersededPlans.has(p.id));
  const handoffIds = new Set(handoffs.map(h => h.id));
  const convergedRounds = new Set(trajRows.filter(r => r.verdict === "CONVERGED" || r.verdict === "PASS").map(r => r.round));
  const maxConvergedRound = convergedRounds.size ? Math.max(...convergedRounds) : 0;
  const protectedRounds = new Set(), unconvergedPlans = [], planMaxRound = new Map();
  for (const plan of currentPlans) {
    const planHandoffs = handoffs.filter(h => h.dispatch?.plan === plan.id || plan.handoffs.includes(h.id));
    const maxPlanRound = Math.max(0, ...planHandoffs.map(h => h.round ?? 0), ...plan.handoffs.map(id => Number(/^R-(\d{4})-/.exec(id)?.[1] ?? 0)));
    planMaxRound.set(plan.id, maxPlanRound);
    const openRounds = plan.handoffs.filter(id => !handoffIds.has(id)).map(id => Number(/^R-(\d{4})-/.exec(id)?.[1] ?? 0));
    if (maxPlanRound > 0 && !isInLiveWindow(maxPlanRound) && !openRounds.some(isInLiveWindow)) continue;
    if (openRounds.length > 0 || maxPlanRound === 0 || ![...convergedRounds].some(r => r >= maxPlanRound)) {
      unconvergedPlans.push(plan);
      for (const h of planHandoffs) {
        if (Number.isInteger(h.round)) protectedRounds.add(h.round);
        for (const f of h.files ?? []) if (!isUnfrozenOldArtifact(f)) protectedExact.add(f);
      }
      for (const id of plan.handoffs) { const rm = /^R-(\d{4})-/.exec(id); if (rm) protectedRounds.add(Number(rm[1])); }
    }
  }
  const isProtectedRound = round => isInLiveWindow(round) || (Number.isInteger(round) && protectedRounds.has(round));
  const protectedDesigns = new Set(monoPolicy.retainedDesigns);
  for (const h of handoffs) if (isProtectedRound(h.round)) for (const f of h.files ?? []) if (PRUNABLE_DESIGN_RE.test(f)) protectedDesigns.add(f);
  const decisionText = activeCiteEntries.filter(e => e.path.startsWith("decisions/")).map(e => readText(e.path)).join("\n");
  const latestActorWrite = new Map();
  for (const [i, h] of handoffs.entries()) if (h.role === "actor") for (const f of h.files ?? []) latestActorWrite.set(f, i);
  for (const [i, h] of handoffs.entries()) {
    if (h.id && new RegExp(`(?<![\\w-])${h.id}(?![\\w-])`).test(decisionText)) continue;
    for (const c of h.designConflicts ?? []) {
      if (latestActorWrite.get(c.path) > i) continue;
      if (c.proposal) protectedExact.add(c.proposal);
      if (c.path && PRUNABLE_DESIGN_RE.test(c.path)) protectedDesigns.add(c.path);
    }
  }
  for (const plan of unconvergedPlans) for (const m of readText(plan.path).matchAll(DESIGN_CITE_RE)) protectedDesigns.add(m[1]);
  for (const e of activeCiteEntries) {
    const fm = FEATURE_FILE_RE.exec(e.path), txt = readText(e.path);
    if ((fm && isOpenFeature(fm[1])) || (e.path.startsWith("decisions/") && PENDING_STATUS_RE.test(txt)))
      for (const m of txt.matchAll(DESIGN_CITE_RE)) protectedDesigns.add(m[1]);
  }
  const isDesignProtected = relPath => !monoPolicy.monoConfigured || protectedDesigns.has(relPath) || protectedExact.has(relPath);
  const publicImports = new Set(), publicImportPrefixes = [];
  if (byPath.has("records.json")) try { for (const p of JSON.parse(readText("records.json"))?.publicImports ?? []) addTargetTo(publicImports, publicImportPrefixes)(p); } catch {}
  const isPublicImport = relPath => publicImports.has(relPath) || publicImportPrefixes.some(pre => relPath.startsWith(pre));
  const scopedRounds = roundEntries.filter(e => { const r = Number(ROUND_FILE_RE.exec(e.path)[1]); return r > maxRound - retainRounds || protectedRounds.has(r); });
  const retainedDesignEntries = designEntries.filter(e => isDesignProtected(e.path));
  for (const [p, b] of readBlobsByPath(repo, [...scopedRounds, ...retainedDesignEntries])) textMap.set(p, b.toString("utf8"));
  const explicitArchiveCited = opts.deep === true || opts.archiveClosedCited === true;
  const autoArchiveCited = !explicitArchiveCited && opts.archiveClosedCited !== false && monoPolicy.monoConfigured;
  const isLiveMeta = x => x.path.startsWith("evidence/") || (PURPOSE_FILE_RE.test(x.path) && !supersededPurpose.has(PURPOSE_FILE_RE.exec(x.path)[1])) || (FEATURE_FILE_RE.test(x.path) && isOpenFeature(FEATURE_FILE_RE.exec(x.path)[1]));
  const alwaysLiveSources = [...activeCiteEntries.filter(isLiveMeta),
    ...(explicitArchiveCited || autoArchiveCited ? unconvergedPlans : currentPlans).map(p => byPath.get(p.path)).filter(Boolean), ...retainedDesignEntries, ...scopedRounds];
  const liveSet = new Set(alwaysLiveSources.map(e => e.path));
  for (const e of alwaysLiveSources) {
    const txt = readText(e.path), isRound = ROUND_FILE_RE.test(e.path);
    addEvidenceCitations(txt, isRound ? p => { if (!AUDIT_JSON_RE.test(p) && !RAW_TRANSCRIPT_LOG_RE.test(p)) protectPathOrDir(p); } : protectPathOrDir);
    addHistoryCitations(txt, protectedExact);
  }
  for (const e of activeCiteEntries.filter(x => ACTIVE_CITE_RECORD_RE.test(x.path) && !liveSet.has(x.path))) addEvidenceCitations(readText(e.path), protectHistorical);
  const explicitRetainHistory = Number.isInteger(opts.retainHistory) && opts.retainHistory >= 0 ? opts.retainHistory : (monoPolicy.configRetainHistory ?? null);
  const keepReviews = explicitRetainHistory ? new Set(reviewEntries.map(e => e.path).sort().slice(-explicitRetainHistory)) : new Set();
  const keepDelegations = explicitRetainHistory ? new Set(delegationEntries.map(e => e.path).sort().slice(-explicitRetainHistory)) : new Set();
  const isHistoryProtected = relPath => {
    if (protectedExact.has(relPath) || isPublicImport(relPath) || protectedPrefixes.some(pre => relPath.startsWith(pre))) return true;
    const rm = ROUND_FILE_RE.exec(relPath), pm = PLAN_FILE_RE.exec(relPath);
    if (rm) return isProtectedRound(Number(rm[1]));
    if (pm) return !supersededPlans.has(pm[1]) && ((planMaxRound.get(pm[1]) ?? 0) === 0 || isProtectedRound(planMaxRound.get(pm[1])));
    if (REVIEW_FILE_RE.test(relPath)) return keepReviews.has(relPath) || Boolean(/^reviews\/(\d{4})-/.exec(relPath) && isProtectedRound(Number(/^reviews\/(\d{4})-/.exec(relPath)[1]))) || maxRound <= retainRounds;
    return DELEGATION_FILE_RE.test(relPath) ? (keepDelegations.has(relPath) || maxRound <= retainRounds) : true;
  };
  const isHistCitedProtected = (relPath, round) => (histExact.has(relPath) || histPrefixes.some(pre => relPath.startsWith(pre)))
    && !explicitArchiveCited && !(autoArchiveCited && Number.isInteger(round) && round <= maxConvergedRound);
  const isProtected = (relPath, round) => PRUNABLE_DESIGN_RE.test(relPath) ? isDesignProtected(relPath)
    : PRUNABLE_HISTORY_RE.test(relPath) ? isHistoryProtected(relPath)
    : RAW_TRANSCRIPT_LOG_RE.test(relPath) ? (isInLogWindow(round) || isPublicImport(relPath))
    : P2_PROTECTED_RE.test(relPath) || P4_PROTECTED_RE.test(relPath) || protectedExact.has(relPath) || isPublicImport(relPath)
      || protectedPrefixes.some(pre => relPath.startsWith(pre)) || isHistCitedProtected(relPath, round)
      || (isUnfrozenOldArtifact(relPath) ? isInLiveWindow(round) : isProtectedRound(round));
  const archiveHistory = opts.archiveHistory ?? monoPolicy.configArchiveHistory ?? (opts.deep === true || monoPolicy.monoConfigured);
  return { isProtected, isProtectedRound, rawHandoffs: byPath.has(HANDOFFS) ? readText(HANDOFFS) : "", monoConfigured: monoPolicy.monoConfigured, retainedDesigns: [...monoPolicy.retainedDesigns].sort(), monoDocLabel: monoPolicy.monoDocLabel, archiveHistory, retainLogRounds };
}

function compactHistoricalHandoffs(repo, entries, plan, rawHandoffs, isProtectedRound) {
  const empty = { compactedHandoffs: 0, handoffBytesSaved: 0, compactedHandoffsBytes: null };
  if (!rawHandoffs) return empty;
  const removed = new Set([...plan.prunedFiles, ...plan.archivedDesigns, ...plan.archivedHistory].map(x => x.path));
  const postLive = new Set(entries.map(e => e.path).filter(p => !removed.has(p)));
  const existingPrunes = entries.filter(e => PRUNE_FILE_RE.test(e.path));
  const compByPath = new Map(plan.compactedManifests.map(m => [m.path, m.compactedBytes.toString("utf8")]));
  const existingBlobs = readBlobsByPath(repo, existingPrunes.filter(e => !compByPath.has(e.path)));
  const postPruneMap = parsePruneManifests(existingPrunes.map(e => e.path), p => compByPath.get(p) ?? existingBlobs.get(p)?.toString("utf8") ?? "");
  if (plan.tombstonePath) {
    for (const t of plan.prunedTrees) {
      const row = { prId: plan.prId, action: "prune-tree", ...t }, prev = postPruneMap.get(t.dirPath);
      postPruneMap.set(t.dirPath, { ...row, allTrees: prev?.action === "prune-tree" ? [...(prev.allTrees ?? [prev]), row] : [row] });
    }
    for (const [action, list] of [["pruned", plan.manifestPrunedFiles], ["archive-design", plan.manifestArchivedDesigns], ["archive-history", plan.manifestArchivedHistory]])
      for (const r of list) postPruneMap.set(r.path, { prId: plan.prId, action, ...r });
  }
  const okTomb = (f, e) => e && (isPrunableDesignPath(f) ? (e.action === "archive-design" || e.action === "prune-tree")
    : isPrunableHistoryPath(f) ? (e.action === "archive-history" || e.action === "prune-tree")
    : isPrunablePath(f) && (e.action === "pruned" || e.action === "prune-tree"));
  let compactedHandoffs = 0;
  const nextLines = rawHandoffs.split("\n").filter(Boolean).map(line => {
    let h;
    try { h = JSON.parse(line); } catch { return line; }
    if (!h || h.role === "lead-patch" || h.filesCompacted || !Number.isInteger(h.round) || isProtectedRound(h.round) || !Array.isArray(h.files) || !h.files.length) return line;
    if (h.role === "judge" && h.files.some(f => f.endsWith("/out/comment-resolutions.json") && postLive.has(f))) return line;
    const req = new Set([h.record, ...(h.designConflicts ?? []).map(c => c.proposal).filter(Boolean)]);
    const kept = h.files.filter(f => postLive.has(f) || req.has(f));
    if (kept.length >= h.files.length) return line;
    const prIds = [];
    for (const f of h.files) {
      if (postLive.has(f)) continue;
      const entry = resolvePrunedEntry(postPruneMap, f);
      if (!okTomb(f, entry)) return line;
      prIds.push(entry.prId);
    }
    if (!prIds.length) return line;
    compactedHandoffs++;
    return JSON.stringify({ ...h, files: kept, filesCompacted: { count: h.files.length, sha256: sha256Of(JSON.stringify([...h.files].sort())), tombstone: [...new Set(prIds)].sort().at(-1) } });
  });
  if (!compactedHandoffs) return empty;
  const compactedHandoffsBytes = Buffer.from(`${nextLines.join("\n")}\n`, "utf8");
  return { compactedHandoffs, handoffBytesSaved: Math.max(0, Buffer.byteLength(rawHandoffs, "utf8") - compactedHandoffsBytes.length), compactedHandoffsBytes };
}

function planOnHead(repo, head, { retainRounds, maxAuditBytes, maxSealedLogBytes, onlyDesigns = false, compactManifestBytes = MANIFEST_COMPACT_BYTES, ...monoOpts }) {
  const entries = treeEntriesWithSize(repo, head);
  const { isProtected, isProtectedRound, rawHandoffs, monoConfigured, retainedDesigns, monoDocLabel, archiveHistory, retainLogRounds } = buildProtectionSet(repo, entries, retainRounds, monoOpts);
  const pruneEntries = [], designArchiveEntries = [], historyArchiveEntries = [], compactEntries = [], oversizedManifestEntries = [];
  for (const e of entries) {
    if (PRUNE_FILE_RE.test(e.path) && e.size > compactManifestBytes) { if (!onlyDesigns) oversizedManifestEntries.push(e); continue; }
    if (PRUNABLE_DESIGN_RE.test(e.path)) { if (monoConfigured && !isProtected(e.path, null)) designArchiveEntries.push(e); continue; }
    if (onlyDesigns) continue;
    if (PRUNABLE_HISTORY_RE.test(e.path)) { if (archiveHistory && !isProtected(e.path, null)) historyArchiveEntries.push(e); continue; }
    const rm = /^(?:evidence|sealed\/judge)\/(\d{4})\//.exec(e.path), round = rm ? Number(rm[1]) : null;
    if (!isProtected(e.path, round) && isPrunablePath(e.path)) {
      if (PRUNABLE_SEALED_LOG_RE.test(e.path) && maxSealedLogBytes > 0 && e.size <= maxSealedLogBytes) continue;
      pruneEntries.push(e);
    } else if (AUDIT_JSON_RE.test(e.path) && e.size > maxAuditBytes) compactEntries.push(e);
  }
  const reasonOf = p => PRUNABLE_SEALED_LOG_RE.test(p)
    ? (maxSealedLogBytes > 0 ? `sealed log exceeded ${maxSealedLogBytes} bytes` : `sealed log outside retainLogRounds=${retainLogRounds}`)
    : RAW_TRANSCRIPT_LOG_RE.test(p) ? `raw transcript log outside retainLogRounds=${retainLogRounds}`
    : PRUNABLE_SEALED_OUT_RE.test(p) ? `sealed out outside retainRounds=${retainRounds}`
    : PRUNABLE_SEALED_AUDIT_RE.test(p) ? `sealed audit outside retainRounds=${retainRounds}`
    : `evidence outside retainRounds=${retainRounds}`;
  const rawPruneItems = pruneEntries.map(e => ({ kind: "pruned", path: e.path, sha: e.sha, bytes: e.size, originCommit: head, reason: reasonOf(e.path) }));
  const rawDesignItems = designArchiveEntries.map(e => ({ kind: "design", path: e.path, sha: e.sha, bytes: e.size, originCommit: head, reason: `superseded design draft archived to git history${monoDocLabel ? ` (indexed SSOT: ${monoDocLabel})` : ""}` }));
  const rawHistoryItems = historyArchiveEntries.map(e => ({ kind: "history", path: e.path, sha: e.sha, bytes: e.size, originCommit: head, reason: PLAN_FILE_RE.test(e.path) ? "superseded plan archived to git history" : `historical record archived outside retainWindow=${retainRounds}` }));
  const { prunedTrees, remainingFiles: remainingItems } = collapsePrunedToTrees(
    repo, head, [...rawPruneItems, ...rawDesignItems, ...rawHistoryItems], entries.map(e => e.path), `folder pruned (retainRounds=${retainRounds}, retainLogRounds=${retainLogRounds})`,
  );
  const remainingPaths = new Set(remainingItems.map(r => r.path));
  const hashedBlobs = readBlobsByPath(repo, [...pruneEntries, ...designArchiveEntries, ...historyArchiveEntries].filter(e => remainingPaths.has(e.path)));
  const treeByPrefix = prunedTrees.map(t => [`${t.dirPath}/`, t]);
  const materialize = list => list.map(({ sha: _, kind: __, ...r }) => {
    const hashBuf = hashedBlobs.get(r.path);
    if (hashBuf) return { ...r, sha256: sha256Of(hashBuf) };
    const hit = treeByPrefix.find(([pre]) => r.path.startsWith(pre));
    return hit ? { ...r, treeDir: hit[1].dirPath, treeSha: hit[1].treeSha } : r;
  });
  const toManifest = kind => remainingItems.filter(r => r.kind === kind).map(({ sha: _, kind: __, ...r }) => ({ ...r, sha256: sha256Of(hashedBlobs.get(r.path)) }));
  const prunedFiles = materialize(rawPruneItems), archivedDesigns = materialize(rawDesignItems), archivedHistory = materialize(rawHistoryItems);
  const manifestPrunedFiles = toManifest("pruned"), manifestArchivedDesigns = toManifest("design"), manifestArchivedHistory = toManifest("history");
  const compactBlobs = readBlobsByPath(repo, compactEntries), compactedAudits = [];
  for (const e of compactEntries) {
    const raw = compactBlobs.get(e.path);
    let parsed;
    try { parsed = JSON.parse(raw.toString("utf8")); } catch { continue; }
    const nextBuf = Buffer.from(serializeBoundedAudit(parsed, maxAuditBytes), "utf8");
    if (nextBuf.length >= e.size) continue;
    compactedAudits.push({ path: e.path, preSha256: sha256Of(raw), preBytes: e.size, postSha256: sha256Of(nextBuf), postBytes: nextBuf.length, originCommit: head, reason: `audit exceeded ${maxAuditBytes} bytes`, compactedBytes: nextBuf });
  }
  const manifestBlobs = readBlobsByPath(repo, oversizedManifestEntries);
  const compactedManifests = planOversizedManifestCompactions(repo, head, oversizedManifestEntries, p => manifestBlobs.get(p)?.toString("utf8") ?? "", { compactManifestBytes });
  let maxPr = 0;
  for (const e of entries) { const m = PRUNE_FILE_RE.exec(e.path); if (m) maxPr = Math.max(maxPr, Number(m[1].slice(3))); }
  const prId = `PR-${pad4(maxPr + 1)}`;
  const hasNewManifest = Boolean(prunedFiles.length || archivedDesigns.length || archivedHistory.length || compactedAudits.length);
  const tombstonePath = hasNewManifest ? `prune/${prId}.md` : null;
  const hc = onlyDesigns ? { compactedHandoffs: 0, handoffBytesSaved: 0, compactedHandoffsBytes: null } : compactHistoricalHandoffs(
    repo, entries, { prId, tombstonePath, prunedFiles, prunedTrees, manifestPrunedFiles, manifestArchivedDesigns, manifestArchivedHistory, archivedDesigns, archivedHistory, compactedManifests }, rawHandoffs, isProtectedRound,
  );
  const hasChanges = hasNewManifest || compactedManifests.length > 0 || hc.compactedHandoffs > 0;
  const bytesSaved = [...prunedFiles, ...archivedDesigns, ...archivedHistory].reduce((n, x) => n + x.bytes, 0)
    + [...compactedAudits, ...compactedManifests].reduce((n, x) => n + (x.preBytes - x.postBytes), 0) + hc.handoffBytesSaved;
  return { prId, tombstonePath, hasChanges, prunedFiles, prunedTrees, manifestPrunedFiles, manifestArchivedDesigns, manifestArchivedHistory, archivedDesigns, archivedHistory, compactedAudits, compactedManifests, ...hc, bytesSaved, monoConfigured, retainedDesigns };
}

const stripInternal = list => list.map(({ compactedBytes: _, ...rest }) => rest);

function executePrune(recordsDir, opts) {
  const { retainRounds = 5, maxAuditBytes = MAX_AUDIT_JSON_BYTES, maxSealedLogBytes = 0,
    apply = false, installHooks = false, now = () => new Date(), onlyDesigns = false, ...monoOpts } = opts ?? {};
  const repo = resolve(recordsDir), planOpts = { retainRounds, maxAuditBytes, maxSealedLogBytes, onlyDesigns, ...monoOpts };
  const format = (plan, commit) => ({
    apply, tombstonePath: plan?.tombstonePath ?? null, prunedFiles: plan?.prunedFiles ?? [], prunedTrees: plan?.prunedTrees ?? [],
    archivedDesigns: plan?.archivedDesigns ?? [], archivedHistory: plan?.archivedHistory ?? [],
    compactedAudits: stripInternal(plan?.compactedAudits ?? []), compactedManifests: stripInternal(plan?.compactedManifests ?? []),
    compactedHandoffs: plan?.compactedHandoffs ?? 0, handoffBytesSaved: plan?.handoffBytesSaved ?? 0,
    bytesSaved: plan?.bytesSaved ?? 0, commit: plan?.hasChanges ? commit : null,
    monoConfigured: plan?.monoConfigured ?? false, retainedDesigns: plan?.retainedDesigns ?? [],
  });
  if (!apply) return format(planOnHead(repo, git(repo, "rev-parse", "HEAD"), planOpts), null);
  let resultPlan = null;
  const { commit } = commitRecords(repo, ctx => {
    const plan = (resultPlan = planOnHead(repo, ctx.head, planOpts));
    if (!plan.hasChanges) return { message: "", value: null };
    for (const x of [...plan.prunedFiles, ...plan.archivedDesigns, ...plan.archivedHistory]) ctx.remove(x.path);
    for (const x of [...plan.compactedAudits, ...plan.compactedManifests]) ctx.add(x.path, x.compactedBytes);
    if (plan.compactedHandoffs > 0 && plan.compactedHandoffsBytes) ctx.add(HANDOFFS, plan.compactedHandoffsBytes);
    if (plan.tombstonePath) {
      const dateIso = (now() instanceof Date ? now() : new Date(now())).toISOString().slice(0, 19) + "Z";
      ctx.add(plan.tombstonePath, renderPruneManifest({ ...plan, prunedFiles: plan.manifestPrunedFiles, archivedDesigns: plan.manifestArchivedDesigns, archivedHistory: plan.manifestArchivedHistory, dateIso, baseCommit: ctx.head, retainRounds }));
    }
    if (ctx.files.has("INDEX.md")) { const idx = indexOfTree(repo, ctx.tree()); if (idx !== ctx.read("INDEX.md")) ctx.add("INDEX.md", idx); }
    const label = plan.tombstonePath ? plan.prId : plan.compactedManifests.length ? plan.compactedManifests.map(m => m.prId).join(",") : "handoffs";
    const stats = `${plan.prunedFiles.length} pruned, ${plan.prunedTrees.length} tree, ${plan.archivedDesigns.length} archived-design, ${plan.archivedHistory.length} archived-history, ${plan.compactedAudits.length} compacted, ${plan.compactedHandoffs} handoffs`;
    return { message: `prune: ${label} (${stats})`, value: label };
  });
  if (installHooks) installRecordsPreCommitHook(repo);
  return format(resultPlan, commit);
}

export const pruneAndCompactRecords = (recordsDir, options = {}) => { const { monoConfigured: _, retainedDesigns: __, ...res } = executePrune(recordsDir, { ...options, onlyDesigns: false }); return res; };
export const archiveSupersededDesigns = (recordsDir, options = {}) => {
  const { prunedFiles: _, prunedTrees: __, archivedHistory: ___, compactedAudits: ____, compactedManifests: _____, compactedHandoffs: ______, handoffBytesSaved: _______, ...res } = executePrune(recordsDir, { ...options, onlyDesigns: true });
  return res;
};
