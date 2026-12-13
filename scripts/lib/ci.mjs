// D-0014, D-0052, D-0060, design/codecommit-forge-ci.md#forges-registry-contract, design/mandatory-control-plane.md#1
import "./unbind-git.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { parseRows, TRAJECTORY } from "../trajectory.mjs";
import { pendingActorAppeals, topFields } from "./blockers.mjs";
import { ciWord, parseRequired, requiredChecks } from "./check-runs.mjs";
import { fetchCodeBuildRuns, resolveAwsRegion } from "./ci-codebuild.mjs";
import {
  checkAppProblem, CODEBUILD_APP, codecommitHost, DestinationError, grcEndpointProblem, isGrcUrl,
  parseDestination, redactDestinationOutput, shownUrl, validateCodeBuildSpec,
} from "./ci-destination.mjs";
import { hasCommitFast, isAncestorFast } from "./dag.mjs";
import { gitOk } from "./git-plumbing.mjs";
import { HANDOFFS, parseHandoffs } from "./handoff.mjs";
import { deliveryAuthority } from "./patch-coverage.mjs";
import { evaluateCertifiedWaveCoverage, verifyProvenance } from "./provenance.mjs";
import { parsePruneManifests, PRUNE_FILE_RE, verifyPruneTombstones } from "./prune-tombstones.mjs";
import { recordsSnapshot } from "./records-commit.mjs";
import { checkSsot, formatSsotRefusal, ssotDriftWarnings } from "./ssot.mjs";
import { tipCovers, tipProblem } from "./tip.mjs";
import { validateJudgeIndependence, validateModelVendors } from "./vendor.mjs";

export { DestinationError, parseDestination, shownUrl };

// design/codecommit-forge-ci.md#forges-registry-contract
function fetchGitHubRuns(destination, sha) {
  try {
    const out = execFileSync("gh", ["api", "--hostname", destination.host, "--paginate",
      `repos/${destination.repository}/commits/${sha}/check-runs?per_page=100&filter=all`,
      "--jq", ".check_runs[] | {id, app: .app.slug, name, status, conclusion, started_at}"],
    { encoding: "utf8", env: { ...process.env, GH_HOST: destination.host }, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 26 });
    return { runs: out.split("\n").filter(Boolean).map(line => JSON.parse(line)) };
  } catch { return { runs: null }; }
}

// design/codecommit-forge-ci.md#forges-registry-contract
export const FORGES = Object.freeze({
  github: Object.freeze({
    id: "github",
    label: "GitHub (github.com)",
    apps: null,
    fetchRuns: fetchGitHubRuns,
  }),
  codecommit: Object.freeze({
    id: "codecommit",
    label: "AWS CodeCommit",
    apps: Object.freeze([CODEBUILD_APP]),
    validateSpec: validateCodeBuildSpec,
    fetchRuns: fetchCodeBuildRuns,
  }),
});

// design/version-tip.md#git-names-the-remote
const gitEnv = () => ({ GIT_TERMINAL_PROMPT: "0", ...process.env });
function pushUrls(repo, remote) {
  let out;
  try { out = execFileSync("git", ["-C", repo, "remote", "get-url", "--push", "--all", "--", String(remote)], { encoding: "utf8", env: gitEnv(), stdio: ["ignore", "pipe", "pipe"] }); }
  catch (e) { throw new DestinationError(`${repo} has no push remote ${remote}: Git knows no remote of that name (${String(e.stderr ?? e.message).trim()})`); }
  return out.split("\n").map(url => url.trim()).filter(Boolean);
}

export function pushDestination(repo, remote = "origin") {
  const urls = pushUrls(repo, remote);
  if (urls.length === 1) {
    const epProblem = grcEndpointProblem(urls[0], process.env);
    if (epProblem) throw new DestinationError(epProblem);
    return urls[0];
  }
  if (!urls.length) throw new DestinationError(`${remote} of ${repo} has no push URL`);
  throw new DestinationError(`${remote} of ${repo} has ${urls.length} push URLs: ${urls.map(shownUrl).join(", ")}. A gate reads CI in one destination and publishes to that one only, so none of them is read. `
    + `Give each destination its own remote and promote through each one separately (git remote add <name> <url>; gates.remote names the remote a loop promotes through), `
    + `or remove the extra push URL (git remote set-url --delete --push ${remote} <url>).`);
}

function parsePushDestination(repo, remote = "origin") {
  const url = pushDestination(repo, remote);
  const parsed = parseDestination(url);
  if (!parsed || !parsed.forge) {
    throw new DestinationError(`a push to ${remote} of ${repo} goes to ${shownUrl(url)}, not a supported CI forge repository (github.com or AWS CodeCommit)${parsed?.host ? ` (its host is ${parsed.host})` : ""}: `
      + `check runs are read only from the destination's own forge, so no checks can be read for it`);
  }
  return { url, parsed };
}

function finalizeDestination(url, parsed) {
  let { host, region } = parsed;
  if (parsed.forge === "codecommit" && !region) {
    region = resolveAwsRegion(parsed.profile, url);
    host = codecommitHost(region);
  }
  return {
    url,
    forge: parsed.forge,
    host,
    ...(region ? { region } : {}),
    repository: parsed.repository,
    ...(parsed.profile ? { profile: parsed.profile } : {}),
  };
}

export function ciDestination(repo, remote = "origin") {
  const { url, parsed } = parsePushDestination(repo, remote);
  return finalizeDestination(url, parsed);
}

// design/version-tip.md#the-tree-git-publishes
export const ORIGINAL_OBJECTS = "--no-replace-objects";
const local = (repo, ...argv) => execFileSync("git", ["-C", repo, ...argv], { encoding: "utf8", env: gitEnv(), stdio: ["ignore", "pipe", "pipe"] }).trim();
const git = (repo, ...argv) => local(repo, ORIGINAL_OBJECTS, ...argv);

function originalObjects(read) {
  const before = process.env.GIT_NO_REPLACE_OBJECTS;
  process.env.GIT_NO_REPLACE_OBJECTS = "1";
  try { return read(); }
  finally {
    if (before === undefined) delete process.env.GIT_NO_REPLACE_OBJECTS;
    else process.env.GIT_NO_REPLACE_OBJECTS = before;
  }
}

export function fullSha(repo, rev) {
  try { return git(repo, "rev-parse", "--verify", "--quiet", `${rev}^{commit}`); }
  catch { throw new Error(`${rev} does not name one commit in ${repo}`); }
}

const RUN_FIELDS = ["id", "build_id", "status", "conclusion", "started_at"];
const kept = run => Object.fromEntries(RUN_FIELDS.filter(key => run[key] !== undefined).map(key => [key, run[key]]));
const allUnknown = require => Object.fromEntries(require.map(spec => [spec, "unknown"]));

// design/codecommit-forge-ci.md#unified-cigreen-and-pushcommit-execution-flow
export function ciGreen({ repo, remote = "origin", sha, require, fetchRuns }) {
  if (!require?.length) throw new Error("no required checks: with no app/name list there is no verdict");
  const parsed = require.map(parseRequired);
  const full = fullSha(repo, sha);
  const source = fetchRuns ? "injected" : "live";
  let url, parsedDest;
  try { ({ url, parsed: parsedDest } = parsePushDestination(repo, remote)); }
  catch (e) {
    if (!(e instanceof DestinationError)) throw e;
    return { forge: null, host: null, repository: null, sha: full, ci: "unknown", ok: false, missing: [e.message], conclusions: allUnknown(require), runs: null, error: e.message, source };
  }
  const problem = checkAppProblem(parsedDest, parsed, FORGES);
  if (problem) {
    return {
      forge: parsedDest.forge,
      host: parsedDest.host,
      ...(parsedDest.region ? { region: parsedDest.region } : {}),
      ...(parsedDest.forge === "codecommit" ? { account: null } : {}),
      repository: parsedDest.repository,
      sha: full,
      ci: "unknown",
      ok: false,
      missing: [problem],
      conclusions: allUnknown(require),
      runs: null,
      error: problem,
      source,
    };
  }
  let destination;
  try { destination = finalizeDestination(url, parsedDest); }
  catch (e) {
    if (!(e instanceof DestinationError)) throw e;
    return { forge: null, host: null, repository: null, sha: full, ci: "unknown", ok: false, missing: [e.message], conclusions: allUnknown(require), runs: null, error: e.message, source };
  }
  const reader = fetchRuns ?? FORGES[destination.forge].fetchRuns;
  const raw = reader(destination, full, parsed);
  const { runs: rawRuns, error: readError = null, account = null } = (raw === null || Array.isArray(raw)) ? { runs: raw } : raw;
  const verdict = requiredChecks(rawRuns, require, full);
  if (rawRuns === null && readError) {
    verdict.missing = require.map(spec => `${spec}: check runs could not be read (${readError})`);
  }
  const runs = verdict.runs && Object.fromEntries(Object.entries(verdict.runs).map(([spec, run]) => [spec, kept(run)]));
  return {
    forge: destination.forge,
    host: destination.host,
    ...(destination.region ? { region: destination.region } : {}),
    ...(destination.forge === "codecommit" ? { account } : {}),
    repository: destination.repository,
    sha: full,
    ci: ciWord(verdict),
    ...verdict,
    ...(readError ? { error: readError } : {}),
    runs,
    source,
  };
}

const real = p => { try { return realpathSync(p); } catch { return null; } };

const trees = new Map();
function treeOf(repo, sha) {
  const key = `${repo}\0${sha}`;
  if (!trees.has(key)) {
    try { trees.set(key, git(repo, "rev-parse", "--verify", "--quiet", `${sha}^{tree}`)); } catch { return null; }
  }
  return trees.get(key);
}

export function shownTree(repo, sha) {
  const tree = treeOf(repo, sha);
  let view = null;
  try { view = local(repo, "rev-parse", "--verify", "--quiet", `${sha}^{tree}`); } catch { }
  return view && view !== tree ? `tree ${tree}, the tree Git publishes (a local replacement shows tree ${view} for it)` : `tree ${tree}`;
}

const isVaried = receipt => receipt.versionVaried !== undefined && receipt.versionVaried !== null;

// design/version-tip.md#suite-evidence-at-the-point-of-use
export function receiptMatches(receipt, repo, full) {
  if (!receipt || typeof receipt !== "object" || receipt.green !== true || !receipt.tree || !receipt.repository) return false;
  if (real(receipt.repository) !== real(repo)) return false;
  const ofSha = typeof receipt.sha === "string" && SHA.test(receipt.sha) ? receipt.sha : null;
  if (receipt.sha !== full && !(isVaried(receipt) && ofSha && originalObjects(() => tipProblem(repo, ofSha, full)) === null)) return false;
  return receipt.tree === treeOf(repo, full);
}

export function receiptProblem(receipt, repo, full) {
  if (!receipt || typeof receipt !== "object") return "no suite receipt; run suite-green.mjs on this commit first";
  const varied = isVaried(receipt);
  const named = typeof receipt.tree === "string" ? receipt.tree : null;
  const how = named ? ` (tree ${named}${varied ? `, VERSION varied to ${receipt.versionVaried}` : ""})` : "";
  const ofSha = typeof receipt.sha === "string" && /^[0-9a-f]{40}$/.test(receipt.sha) ? receipt.sha : null;
  if (receipt.sha !== full && !(varied && ofSha && originalObjects(() => tipProblem(repo, ofSha, full)) === null))
    return `the suite receipt is for ${String(receipt.sha).slice(0, 7)}${how}, not ${full.slice(0, 7)} (${shownTree(repo, full)}); run suite-green.mjs --sha ${full.slice(0, 7)}`;
  if (!receipt.repository || real(receipt.repository) !== real(repo)) return `the suite receipt is for ${receipt.repository}, not ${repo}`;
  if (receipt.green !== true) return `the suite is not green on ${full.slice(0, 7)}: ${(receipt.reasons ?? []).join("; ") || "no verdict"}`;
  const tree = treeOf(repo, full);
  const measured = named;
  if (!measured || !tree || measured !== tree)
    return `the suite receipt measured tree ${measured ?? "(none named)"}${varied ? ` (${String(receipt.sha).slice(0, 7)} with VERSION ${receipt.versionVaried})` : ""}, `
      + `but ${full.slice(0, 7)}, the commit published, has ${shownTree(repo, full)}: the suite never ran on what this publishes; run suite-green.mjs --sha ${full.slice(0, 7)}`;
  return null;
}

const CLEAR_FIELD = /^(?:-|none)$/i;
const PASSING_SUITE = /^[1-9]\d*\/0$/;
const SHA = /^[0-9a-f]{40}$/;

// D-0021, design/version-tip.md#the-protected-push
export function judgeAccepted(handoff, { read, has }) {
  const round = String(handoff.round).padStart(4, "0");
  const file = `sealed/judge/${round}/${handoff.step}-${handoff.attempt}.md`;
  if (!has(handoff.record) || !handoff.files.includes(file) || !has(file)) return false;
  const { VERDICT: verdict, ACCEPTANCE: acceptance } = topFields(read(file), ["VERDICT", "ACCEPTANCE"]);
  return verdict.length === 1 && verdict[0] === "CONVERGED" && acceptance.length === 1 && acceptance[0] === "pass";
}

// D-0064
export function criticConvergedAccepted(handoff, { read, has }) {
  if (!handoff || handoff.role !== "critic") return false;
  if (handoff.audit !== undefined && handoff.audit?.violations !== 0) return false;
  if (!Array.isArray(handoff.files) || typeof handoff.record !== "string" || !has(handoff.record)) return false;
  const round = String(handoff.round).padStart(4, "0");
  const sealed = `sealed/critic/${round}/${handoff.step}-${handoff.attempt}.md`;
  const file = handoff.files.includes(sealed) ? sealed : handoff.record;
  if (!handoff.files.includes(file) || !has(file)) return false;
  const full = read(file);
  if (typeof full !== "string" || !full) return false;
  const { VERDICT: verdict, ACCEPTANCE: acceptance, DISPUTES: disputes, OPENED: opened } = topFields(full, ["VERDICT", "ACCEPTANCE", "DISPUTES", "OPENED"]);
  return verdict.length === 1 && (verdict[0] === "CONVERGED" || verdict[0] === "PASS")
    && acceptance.length === 1 && acceptance[0] === "pass"
    && disputes.length <= 1 && disputes.every(v => CLEAR_FIELD.test(v))
    && opened.length <= 1 && opened.every(v => CLEAR_FIELD.test(v));
}

// D-0064
export function criticContradictedByTrajectory(rows, handoff, shas) {
  const targets = new Set(shas.filter(Boolean));
  const latest = rows.findLast(r => (!handoff.phase || r.phase === handoff.phase)
    && (targets.has(r.commit) || targets.has(r.tip)));
  if (!latest) return false;
  if (latest.verdict !== "CONVERGED" && latest.verdict !== "PASS") return true;
  return latest.suite !== undefined && !PASSING_SUITE.test(latest.suite ?? "");
}

function convergenceLoopConfig(read, cfg) {
  let fromRecords = null;
  const raw = read("loop.json");
  if (raw) {
    try { fromRecords = JSON.parse(raw); } catch { return { invalid: true }; }
    if (!fromRecords || typeof fromRecords !== "object" || Array.isArray(fromRecords)) return { invalid: true };
  }
  const merged = fromRecords?.authorityCut ? fromRecords : { ...(fromRecords ?? {}), ...(cfg ?? {}) };
  const pol = validateJudgeIndependence(merged.judgeIndependence);
  if (!pol.ok) return { invalid: true };
  if (!validateModelVendors(merged.modelVendors).ok) return { invalid: true };
  return { invalid: false, cfg: merged, phase: merged.phase ?? null };
}

function criticCertifiedCommit(handoff) {
  const sha = handoff?.product?.commit || handoff?.product?.base || null;
  return typeof sha === "string" && SHA.test(sha) ? sha : null;
}

const ARCHIVED_HISTORY_CACHE = new WeakMap();
const ARCHIVED_HISTORY_RE = /^(?:rounds\/\d{4}-.+\.md|plans\/PL-\d{4}\.md)$/;
const ARCHIVED_TREE_DIR_RE = /^(?:rounds|plans)$/;

// F-0021, D-0060
export function withVerifiedArchivedHistory(records, snap) {
  if (!records || !snap?.files || snap._withArchivedHistory) return snap;
  const cached = ARCHIVED_HISTORY_CACHE.get(snap);
  if (cached && cached.records === records) return cached.view;
  const baseFiles = snap.files instanceof Map || snap.files instanceof Set ? snap.files : new Set(snap.files);
  const head = snap.head ?? snap.revision ?? "HEAD";
  const finish = view => { ARCHIVED_HISTORY_CACHE.set(snap, { records, view }); return view; };
  const passthrough = () => finish({ ...snap, records, head, revision: snap.revision ?? head, files: baseFiles, _withArchivedHistory: true });
  const manifestPaths = [...baseFiles.keys()].filter(p => PRUNE_FILE_RE.test(p));
  if (!manifestPaths.length) return passthrough();
  const prunedByPath = parsePruneManifests(manifestPaths, snap.read), checks = [], failures = [], screening = [];
  for (const [p, entry] of prunedByPath) {
    if (entry.action === "archive-history" && ARCHIVED_HISTORY_RE.test(p))
      checks.push({ h: { id: entry.prId }, f: p, entry, rule: "prune", path: `prune/${entry.prId}.md` });
  }
  verifyPruneTombstones(records, checks, failures, screening, { prunedByPath });
  const snapHead = hasCommitFast(records, head);
  if (failures.length || screening.length || !snapHead) return passthrough();
  const archivedSpecs = new Map();
  for (const [p, entry] of prunedByPath) {
    if (entry.action === "archive-history" && ARCHIVED_HISTORY_RE.test(p) && entry.bytes > 0) {
      if (!isAncestorFast(records, entry.originCommit, snapHead)) return passthrough();
      if (!baseFiles.has(p)) archivedSpecs.set(p, `${entry.originCommit}:${p}`);
    } else if (entry.action === "prune-tree" && ARCHIVED_TREE_DIR_RE.test(entry.dirPath)) {
      for (const t of entry.allTrees ?? [entry]) {
        if (!isAncestorFast(records, t.originCommit, snapHead)) return passthrough();
        const ls = spawnSync("git", ["-C", records, ORIGINAL_OBJECTS, "ls-tree", "-l", "-z", `${t.originCommit}:${t.dirPath}`],
          { encoding: "utf8", env: gitEnv(), maxBuffer: 1 << 26 });
        if (ls.status !== 0) return passthrough();
        for (const raw of ls.stdout.split("\0")) {
          const tab = raw.indexOf("\t");
          if (tab < 0) continue;
          const [mode, type, , sizeStr] = raw.slice(0, tab).trim().split(/\s+/);
          const rel = `${t.dirPath}/${raw.slice(tab + 1)}`;
          if (type === "blob" && (mode === "100644" || mode === "100755") && Number(sizeStr) > 0 && ARCHIVED_HISTORY_RE.test(rel) && !baseFiles.has(rel))
            archivedSpecs.set(rel, `${t.originCommit}:${rel}`);
        }
      }
    }
  }
  if (!archivedSpecs.size) return passthrough();
  const files = baseFiles instanceof Map ? new Map(baseFiles) : new Set(baseFiles);
  for (const [p, spec] of archivedSpecs) files instanceof Map ? files.set(p, spec) : files.add(p);
  const bufCache = new Map();
  const archivedBytes = path => {
    const spec = archivedSpecs.get(path);
    if (!spec) return null;
    if (!bufCache.has(path)) {
      const r = spawnSync("git", ["-C", records, ORIGINAL_OBJECTS, "cat-file", "blob", spec], { env: gitEnv(), maxBuffer: 1 << 26 });
      bufCache.set(path, r.status === 0 && Buffer.isBuffer(r.stdout) ? r.stdout : null);
    }
    return bufCache.get(path);
  };
  const read = path => baseFiles.has(path) ? snap.read(path) : (archivedBytes(path)?.toString("utf8") ?? "");
  const bytes = typeof snap.bytes === "function" ? (path => baseFiles.has(path) ? snap.bytes(path) : archivedBytes(path)) : undefined;
  return finish({ ...snap, records, head: snapHead, revision: snap.revision ?? snapHead, files, read, ...(bytes ? { bytes } : {}), _withArchivedHistory: true });
}

// D-0009, D-0021, D-0064, P-0030, design/version-tip.md#the-protected-push
export function hasConvergence(repo, records, full, cfg = null) {
  const snap = withVerifiedArchivedHistory(records, recordsSnapshot(records));
  const { files, read } = snap;
  if (!verifyProvenance({ repo, records, sha: full, cfg, mode: "certify" }).ok) return false;
  const handoffs = parseHandoffs(read(HANDOFFS));
  const rows = parseRows(read(TRAJECTORY));
  const loopInfo = convergenceLoopConfig(read, cfg);
  const strict = loopInfo.cfg?.authorityCut || handoffs.some(h => h.role === "lead-patch");
  const judged = sha => {
    const row = rows.findLast(r => r.role === "judge" && r.commit === sha);
    return row?.verdict === "CONVERGED" && handoffs.some(h => h.role === "judge" && h.product?.base === sha
      && h.round === row.round && h.phase === row.phase && judgeAccepted(h, { has: path => files.has(path), read })
      && (!strict || evaluateCertifiedWaveCoverage({ repo, records, snap, cfg, phase: row.phase, targetCommit: sha,
        targetRuling: row, judge: h, requireActor: false }).ok));
  };
  const appeals = loopInfo.invalid ? [] : pendingActorAppeals({ handoffs, read, has: path => files.has(path), phase: loopInfo.phase });
  const criticJudged = sha => {
    if (loopInfo.invalid || appeals.some(a => a.commit && (a.commit === sha || isAncestorFast(repo, a.commit, sha)))) return false;
    const phase = loopInfo.phase;
    const candidates = handoffs.filter(h => h.role === "critic"
      && (!phase || h.phase === phase)
      && criticCertifiedCommit(h) === sha
      && criticConvergedAccepted(h, { has: path => files.has(path), read }));
    for (const ch of candidates) {
      if (ch.product?.base && ch.product?.commit && ch.product.base !== ch.product.commit
        && !isAncestorFast(repo, ch.product.base, ch.product.commit)) continue;
      if (criticContradictedByTrajectory(rows, ch, [sha])) continue;
      const cov = evaluateCertifiedWaveCoverage({
        repo, records, snap, cfg: loopInfo.cfg, phase: phase ?? ch.phase ?? null,
        targetCommit: sha, judge: ch, allHandoffs: handoffs, allRows: rows, requireActor: false,
      });
      if (!cov.ok) continue;
      if (cov.actors.some(a => !ch.product?.base || !isAncestorFast(repo, a.product.commit, ch.product.base))) continue;
      return true;
    }
    return false;
  };
  const judgeRuled = rows.filter(r => r.role === "judge" && r.verdict === "CONVERGED" && r.commit !== "-").map(r => r.commit);
  const criticRuled = loopInfo.invalid ? [] : handoffs
    .filter(h => h.role === "critic" && (!loopInfo.phase || h.phase === loopInfo.phase)
      && criticConvergedAccepted(h, { has: path => files.has(path), read }))
    .map(criticCertifiedCommit)
    .filter(Boolean);
  const ruled = [...new Set([...judgeRuled, ...criticRuled])];
  const accepted = sha => judged(sha) || criticJudged(sha) || ruled.some(r => r !== sha && tipCovers(repo, r, sha) && (judged(r) || criticJudged(r)));
  if (accepted(full)) return true;
  if (!gitOk(repo, "rev-parse", "--verify", "--quiet", `${full}^2`)) return false;
  const second = git(repo, "rev-parse", `${full}^2`);
  return accepted(second) && git(repo, "rev-parse", `${full}^{tree}`) === git(repo, "rev-parse", `${second}^{tree}`);
}

// design/version-tip.md#the-protected-push, D-0060, design/mandatory-control-plane.md#1
export function pushCommit({ repo, records, remote = "origin", sha, branch, suite, protectedBranches = [], require = null, fetchRuns, dry = false, ssot, configFile, cfg = null }) {
  const full = fullSha(repo, sha);
  const problem = receiptProblem(suite, repo, full);
  if (problem) return { pushed: false, refused: problem };
  let destination;
  try { destination = pushDestination(repo, remote); }
  catch (e) {
    if (e instanceof DestinationError) return { pushed: false, refused: e.message };
    throw e;
  }
  if (records) {
    try {
      const { cut, cfg: committed } = deliveryAuthority(repo, recordsSnapshot(records), cfg);
      if (cut) {
        protectedBranches = committed.protected ?? [];
        const checks = committed.gates?.require;
        require = typeof checks === "string" ? checks.split(",").map(s => s.trim()).filter(Boolean) : checks;
        if (remote !== (committed.gates?.remote ?? "origin")) return { pushed: false, refused: "push remote differs from committed loop.json" };
        ssot = committed.ssot;
      }
    } catch (e) { return { pushed: false, refused: e.message }; }
  }
  const isProtected = protectedBranches.includes(branch);
  const provCfg = cfg ? { protected: protectedBranches, ...cfg } : (protectedBranches.length ? { protected: protectedBranches } : null);
  if (records || cfg?.provenanceBaseline !== undefined) {
    const provenance = verifyProvenance({ repo, records, sha: full, branch, cfg: provCfg, mode: "push" });
    if (!provenance.ok) return { pushed: false, provenance, refused: provenance.reasons.join("; ") };
  }
  let ssotResult, warnings;
  if (ssot !== undefined) {
    ssotResult = checkSsot({ product: repo, records, configFile, ssot, sha: full, strict: isProtected, runChecks: true });
    if (!ssotResult.ok) return { pushed: false, ssot: ssotResult, refused: formatSsotRefusal(ssotResult) };
    if (!isProtected && ssotResult.drift.length) warnings = ssotDriftWarnings(ssotResult);
  }
  let verdict;
  if (isProtected) {
    if (!Array.isArray(require)) return { pushed: false, refused: `${branch} is protected and the loop does not configure gates.require (a list of app/name checks; [] requires none)` };
    if (!records) return { pushed: false, refused: `${branch} is protected and no records repository holds the judge's ruling` };
    try {
      if (!originalObjects(() => hasConvergence(repo, records, full, provCfg)))
        return { pushed: false, refused: `${branch} is protected: no judge CONVERGED ruling or independent no-dispute critic PASS/CONVERGED ruling and acceptance in ${records} HEAD for ${full} or its same-tree second parent` };
      if (require.length) verdict = ciGreen({ repo, remote, sha: full, require, ...(fetchRuns ? { fetchRuns } : {}) });
    }
    catch (e) { return { pushed: false, refused: `${branch} is protected: ${e.message}` }; }
    if (verdict?.error) return { pushed: false, verdict, refused: `${branch} is protected and the CI of ${full.slice(0, 7)} cannot be read: ${verdict.error}` };
    if (verdict && !verdict.ok) return { pushed: false, verdict, refused: `${branch} is protected and ${full.slice(0, 7)} has not passed every required check in ${verdict.host}/${verdict.repository}:\n  ${verdict.missing.join("\n  ")}` };
  }
  if (dry) return { pushed: false, sha: full, destination, verdict, ...(ssotResult ? { ssot: ssotResult } : {}), ...(warnings ? { warnings } : {}) };
  const pushEnv = gitEnv();
  if (isGrcUrl(destination)) delete pushEnv.CODE_COMMIT_ENDPOINT;
  const pushed = spawnSync("git", ["-C", repo, "push", "-q", "--", remote, `${full}:refs/heads/${branch}`], {
    encoding: "utf8",
    env: pushEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const out = redactDestinationOutput(pushed.stdout ?? "", destination);
  const err = redactDestinationOutput(pushed.stderr ?? "", destination);
  if (out) process.stdout.write(out);
  if (pushed.error || pushed.status !== 0) {
    const detail = err.trim() || redactDestinationOutput(pushed.error?.message ?? "", destination);
    throw new Error(`git push to ${shownUrl(destination)} failed${pushed.status !== null ? ` (exit ${pushed.status})` : ""}${detail ? `: ${detail}` : ""}`);
  }
  if (err) process.stderr.write(err);
  return { pushed: true, sha: full, destination, verdict, ...(ssotResult ? { ssot: ssotResult } : {}), ...(warnings ? { warnings } : {}) };
}
