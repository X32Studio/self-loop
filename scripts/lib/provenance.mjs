// F-0015, F-0016, F-0017, D-0060, D-0062, D-0064, D-0068, design/mandatory-control-plane.md#1, design/paseo-and-judge-policy.md#1
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isDeepStrictEqual as same } from "node:util";
import { makeHistoricalPolicyResolver, deliveryAuthority, deliveryProof, DEFAULT_LEAD_PATHS } from "./patch-coverage.mjs";
import { join, resolve } from "node:path";
import { parseRows, TRAJECTORY } from "../trajectory.mjs";
import { JUDGE_FRAME_STEP, pendingActorAppeals, unsettledAppealFor } from "./blockers.mjs";
import { criticContradictedByTrajectory, criticConvergedAccepted, judgeAccepted, withVerifiedArchivedHistory } from "./ci.mjs";
import { rowReceiptProblem } from "./ci-receipt.mjs";
import { hasCommitFast, isAncestorFast, parentsOfFast } from "./dag.mjs";
import { recordsCut } from "./records-stage.mjs";
import { HANDOFFS, parseHandoffs, parseUniqueJSON } from "./handoff.mjs";
import { recordsSnapshot } from "./records-commit.mjs";
import { priorConvergedCommits, unjudgedCoveringActors, validateJudgeIndependence, validateModelVendors, waveIndependenceProblem } from "./vendor.mjs";
import { parseWindows, WINDOWS, windowState } from "./window-state.mjs";

export { isAncestorFast };
export { parseHandoffs as parseProvenanceHandoffs, validateLeadPatchHandoff } from "./handoff.mjs";

export { DEFAULT_LEAD_PATHS };

const ORIGINAL = "--no-replace-objects";
const SHA = /^[0-9a-f]{40}$/;
const SHA_IN_TEXT = /\b[0-9a-f]{40}\b/g;
const PLAN_ID = /^PL-\d{4}$/;
const CI_BRANCH = /^ci\/(R-\d{4}-[a-z0-9-]+)$/;
const PASSING_SUITE = /^[1-9]\d*\/0$/;

const gitRun = (repo, ...argv) => spawnSync("git", ["-C", repo, ORIGINAL, ...argv], { encoding: "utf8", maxBuffer: 1 << 26 });
const gitOut = (repo, ...argv) => { const r = gitRun(repo, ...argv); return r.status === 0 ? r.stdout.trim() : null; };
const gitLines = (repo, ...argv) => { const r = gitRun(repo, ...argv); return r.status === 0 ? r.stdout.split("\n").filter(Boolean) : null; };
const treeOf = (repo, rev) => gitOut(repo, "rev-parse", "--verify", "--quiet", `${rev}^{tree}`);
const commitOf = hasCommitFast;
const parentsOf = parentsOfFast;
const isAncestor = isAncestorFast;
const matchesLeadPath = (path, leadPaths) => leadPaths.some(rule => (rule.endsWith("/") ? path.startsWith(rule) : path === rule));
const toSet = items => (items instanceof Set ? items : new Set(items ?? []));
const hasValidPlan = (h, files, proof) => proof?.active.has(h.id) ? proof.active.get(h.id) === h && Boolean(h.dispatch)
  : Boolean(h.dispatch?.plan && PLAN_ID.test(h.dispatch.plan) && files.has(`plans/${h.dispatch.plan}.md`));

const isAttestedLeadPatch = h => h?.role === "lead-patch"
  && h.audit?.violations === 0
  && h.verify?.exit === 0
  && SHA.test(h.product?.base ?? "")
  && SHA.test(h.product?.commit ?? "")
  && h.product.commit !== h.product.base;

const sharedSessionActor = (reviewer, actors) => (
  reviewer?.agent?.session
    ? (actors ?? []).find(a => a?.agent?.session && a.agent.session === reviewer.agent.session) ?? null
    : null
);
const attestedRoleCommits = (handoffs, files, proof) => new Set(handoffs.filter(h => (
  ((h.role === "actor" || h.role === "critic") && h.product?.commit && h.product.commit !== h.product.base && files.has(h.record) && h.audit?.violations === 0 && hasValidPlan(h, files, proof))
  || isAttestedLeadPatch(h)
)).map(h => h.product.commit));

function readLoopConfig({ cfg = null, records = null, snap = null } = {}) {
  let fromRecords = null;
  if (records) {
    try {
      const committed = (snap ?? recordsSnapshot(records)).read("loop.json");
      if (committed) fromRecords = JSON.parse(committed);
      else if (existsSync(join(records, "loop.json"))) fromRecords = JSON.parse(readFileSync(join(records, "loop.json"), "utf8"));
    } catch { fromRecords = null; }
  }
  return fromRecords || cfg ? { ...(fromRecords ?? {}), ...(cfg ?? {}) } : {};
}

export function readProvenanceBaseline({ cfg = null, records = null } = {}) {
  const snap = records && recordsSnapshot(records);
  const { cfg: merged } = deliveryAuthority(null, snap, readLoopConfig({ cfg, records, snap }));
  return SHA.test(merged.provenanceBaseline ?? "") ? merged.provenanceBaseline : null;
}

export function isLeadOnlyCommit(repo, sha, leadPaths = DEFAULT_LEAD_PATHS) {
  const full = commitOf(repo, sha);
  if (!full || !Array.isArray(leadPaths) || !leadPaths.length) return false;
  const parents = parentsOf(repo, full);
  if (!parents || parents.length > 1) return false;
  const r = gitRun(repo, "diff-tree", "--no-commit-id", "--no-renames", "--name-only", "-r", "--root", "-z", full);
  if (r.status !== 0) return false;
  const changed = r.stdout.split("\0").filter(Boolean);
  return changed.length > 0 && changed.every(path => matchesLeadPath(path, leadPaths));
}

export function isCleanWaveMerge(repo, sha, attestedShas) {
  const full = commitOf(repo, sha);
  const parents = full ? parentsOf(repo, full) : null;
  const allowed = toSet(attestedShas);
  const actualTree = full ? treeOf(repo, full) : null;
  if (!parents || parents.length < 2 || !actualTree || !parents.every(p => allowed.has(p))) return false;
  let acc = parents[0];
  for (let i = 1; i < parents.length; i++) {
    const merged = gitRun(repo, "merge-tree", "--write-tree", acc, parents[i]);
    if (merged.status !== 0) return false;
    const tree = merged.stdout.split("\n")[0].trim();
    if (i + 1 === parents.length) return tree === actualTree;
    const fold = gitRun(repo, "commit-tree", tree, "-p", acc, "-p", parents[i], "-m", "self-loop: provenance merge-tree fold");
    if (fold.status !== 0) return false;
    acc = fold.stdout.trim();
  }
  return false;
}

export function isExactRevertOfAttested(repo, sha, attestedShas) {
  const full = commitOf(repo, sha);
  const parents = full ? parentsOf(repo, full) : null;
  if (!parents || parents.length !== 1) return false;
  const [parent] = parents;
  const actualTree = treeOf(repo, full), parentTree = treeOf(repo, parent);
  const allowed = toSet(attestedShas);
  if (!actualTree || !parentTree || actualTree === parentTree || !allowed.size) return false;
  const body = gitOut(repo, "show", "-s", "--format=%B", full) ?? "";
  const hinted = [...new Set(body.match(SHA_IN_TEXT) ?? [])].filter(id => id !== full && allowed.has(id));
  const candidates = [...hinted, ...[...allowed].filter(id => id !== full && !hinted.includes(id))];
  for (const target of candidates) {
    if (!isAncestor(repo, target, parent)) continue;
    for (const tp of parentsOf(repo, target) ?? []) {
      if (target === parent) {
        if (treeOf(repo, tp) === actualTree) return true;
      } else {
        const rev = gitRun(repo, "merge-tree", "--write-tree", `--merge-base=${target}`, parent, tp);
        if (rev.status === 0 && rev.stdout.split("\n")[0].trim() === actualTree) return true;
      }
    }
  }
  return false;
}

function effectiveJudgedCommit(repo, sha, baseline, leadPaths, stopCommits = null) {
  let cur = commitOf(repo, sha) ?? sha;
  while (cur && cur !== baseline && !stopCommits?.has(cur) && isLeadOnlyCommit(repo, cur, leadPaths(cur))) {
    const parents = parentsOf(repo, cur);
    if (!parents || parents.length !== 1) break;
    cur = parents[0];
  }
  return cur;
}

function failedCoverage(target, problem) {
  return { ok: false, policy: null, baseline: null, judgedCommit: target, priorConverged: [], actors: [], problem };
}

export function evaluateCertifiedWaveCoverage(input) {
  const { repo, targetCommit, judge, cfg } = input, records = input.records ?? input.snap?.records ?? cfg?.records;
  try {
    if (!records && cfg?.authorityCut) return failedCoverage(targetCommit, "authorityCut requires committed records");
    if (!records) return coverage(input);
    const snap = withVerifiedArchivedHistory(records, recordsSnapshot(records));
    const authority = deliveryAuthority(repo, snap, readLoopConfig({ cfg, records, snap }));
    const handoffs = parseHandoffs(snap.read(HANDOFFS));
    if (!authority.cut && !handoffs.some(isAttestedLeadPatch)) return coverage(input);
    const allRows = parseRows(snap.read(TRAJECTORY));
    const original = judge && handoffs.find(h => h.id === judge.id);
    if (judge && (!same(original, judge) || !["judge", "critic"].includes(judge.role) || JUDGE_FRAME_STEP.test(judge.step)
      || judge.phase !== (input.phase ?? authority.cfg.phase ?? judge.phase))) throw new Error("missing or mismatched committed certifier");
    let proof;
    const result = verify({ repo, records, sha: targetCommit, cfg, mode: "coverage" }, { snap, authority, handoffs, capture: p => { proof = p; } });
    if (!result.ok) return failedCoverage(targetCommit, result.reasons.join(", "));
    return coverage({ repo, records, snap, cfg: authority.cfg, phase: input.phase, targetCommit, judge: original, targetRuling: input.targetRuling,
      allHandoffs: handoffs, allRows, requireActor: input.requireActor, evaluateJudge: input.evaluateJudge, leadPaths: authority.paths, proof });
  } catch (e) { return failedCoverage(targetCommit, e.message); }
}

function coverage({
  repo, records = null, revision = "HEAD", snap = null, files = null, read = null, cfg = null, phase = null,
  targetCommit, targetRuling = null, judge = null, judges = null, critics = null, actors = null, rows = null, allHandoffs = null,
  allRows = null, isAncestor: ancFn = null, requireActor = true, leadPaths = null, allowPreTrajectoryPriors = false,
  criticAllows = null, evaluateJudge = true, proof = null,
}) {
  const baseSnap = snap ?? (records ? (files ? { head: revision, files, read: read ?? recordsSnapshot(records, revision).read } : recordsSnapshot(records, revision)) : null);
  const resolvedSnap = baseSnap && records ? withVerifiedArchivedHistory(records, baseSnap) : baseSnap;
  const fileSet = resolvedSnap?.files ?? files ?? new Set(), readFile = resolvedSnap?.read ?? read ?? (() => "");
  const merged = readLoopConfig({ cfg, records, snap: { read: readFile } }), pol = validateJudgeIndependence(merged.judgeIndependence);
  if (!pol.ok) return failedCoverage(targetCommit, pol.error);
  const mv = validateModelVendors(merged.modelVendors);
  if (!mv.ok) return failedCoverage(targetCommit, mv.error);
  const modelVendors = mv.vendors;
  const baseline = SHA.test(merged.provenanceBaseline ?? "") && commitOf(repo, merged.provenanceBaseline) ? merged.provenanceBaseline : null;
  const effLeadPaths = typeof leadPaths === "function" ? leadPaths : deliveryAuthority(repo, null, { leadPaths: leadPaths ?? merged.leadPaths }).paths;
  const isAnc = typeof ancFn === "function" ? ancFn : ((a, b) => isAncestor(repo, a, b)), effPhase = phase ?? merged.phase ?? null;
  const fullHandoffs = allHandoffs ?? (fileSet.has(HANDOFFS) ? parseHandoffs(readFile(HANDOFFS)) : []);
  const fullRows = allRows ?? (fileSet.has(TRAJECTORY) ? parseRows(readFile(TRAJECTORY)) : []);
  const scopedJudges = judges ?? fullHandoffs.filter(h => (!effPhase || h.phase === effPhase) && h.role === "judge" && !JUDGE_FRAME_STEP.test(h.step) && fileSet.has(h.record));
  const patchCritics = fullHandoffs.filter(h => h.role === "critic" && fileSet.has(h.record) && (!baseline || hasValidPlan(h, fileSet, proof)));
  const scopedCritics = critics ?? patchCritics.filter(h => !effPhase || h.phase === effPhase);
  const scopedActors = actors ?? fullHandoffs.filter(h => (!effPhase || h.phase === effPhase) && h.role === "actor" && h.product?.commit && fileSet.has(h.record));
  const scopedRows = rows ?? (effPhase ? fullRows.filter(r => r.phase === effPhase) : fullRows);
  const accept = j => judgeAccepted(j, { has: p => fileSet.has(p), read: readFile });
  const acceptCritic = c => criticConvergedAccepted(c, { has: p => fileSet.has(p), read: readFile });
  let appeals = null;
  const convergedCritic = c => acceptCritic(c) && !unsettledAppealFor({ commit: c.product?.commit ?? c.product?.base, isAncestor: isAnc,
    appeals: appeals ??= pendingActorAppeals({ handoffs: fullHandoffs, read: readFile, has: p => fileSet.has(p), phase: effPhase }) });
  const stopCommits = new Set([
    ...fullHandoffs.filter(h => (!effPhase || h.phase === effPhase) && (h.role === "actor" || h.role === "critic") && h.product?.commit && h.product.commit !== h.product.base && (!fileSet.size || fileSet.has(h.record))).map(h => h.product.commit),
    ...fullHandoffs.filter(isAttestedLeadPatch).map(h => h.product.commit),
    ...scopedActors.filter(a => a.product?.commit && a.product.commit !== a.product.base).map(a => a.product.commit),
    ...scopedJudges.filter(accept).map(j => j.product?.commit ?? j.product?.base).filter(Boolean),
    ...scopedCritics.filter(acceptCritic).map(c => c.product?.commit ?? c.product?.base).filter(Boolean),
    ...scopedRows.filter(r => ((r.role === "judge" && r.verdict === "CONVERGED") || (r.role === "critic" && (r.verdict === "CONVERGED" || r.verdict === "PASS"))) && SHA.test(r.commit ?? "")).map(r => r.commit),
  ]);
  const judgedCommit = effectiveJudgedCommit(repo, targetCommit, baseline, effLeadPaths, stopCommits);
  const resolvePolicies = makeHistoricalPolicyResolver({ trajectory: TRAJECTORY, records, revision: resolvedSnap?.head ?? revision, files: fileSet, allHandoffs: fullHandoffs, allRows: fullRows, currentPolicy: pol.policy });
  const priorCritics = scopedCritics.filter(ch => {
    if (!convergedCritic(ch)) return false;
    const c = ch.product?.commit ?? ch.product?.base;
    return Boolean(c && c !== judgedCommit && isAnc(c, judgedCommit) && !criticContradictedByTrajectory(scopedRows, ch, [c]));
  });
  const criticRows = priorCritics.map(ch => ({
    round: ch.round, role: "judge", verdict: "CONVERGED", commit: ch.product?.commit ?? ch.product?.base, suite: "1/0", criticCertId: ch.id,
  }));
  const judgeRows = allowPreTrajectoryPriors ? [...scopedRows, ...scopedJudges.flatMap(jh => {
    const c = jh.product?.commit ?? jh.product?.base;
    return c && c !== judgedCommit && isAnc(c, judgedCommit) && !scopedRows.some(r => r.role === "judge" && r.round === jh.round && r.commit === c)
      ? [{ round: jh.round, role: "judge", verdict: "CONVERGED", commit: c, suite: "1/0", preTrajectory: true }] : [];
  })] : scopedRows;
  const priorAccepted = (pj, pr, priors) => {
    if (proof?.review(patchCritics, pr.commit, priors)) return false;
    if (pr.criticCertId) {
      if (pj.role !== "critic" || pj.id !== pr.criticCertId || !convergedCritic(pj)) return false;
      const waveActors = unjudgedCoveringActors({ actors: scopedActors, targetCommit: pr.commit, priorConvergedCommits: priors, isAncestor: isAnc, baseline });
      if (sharedSessionActor(pj, waveActors)) return false;
      if (waveActors.some(a => !pj.product?.base || !isAnc(a.product.commit, pj.product.base))) return false;
      return !criticAllows || criticAllows(pr.commit, priors);
    }
    return pj.role === "judge" && accept(pj) && (!criticAllows || criticAllows(pr.commit, priors));
  };
  const priorConverged = priorConvergedCommits({
    rows: [...judgeRows, ...criticRows], judges: [...scopedJudges, ...priorCritics], actors: scopedActors, targetCommit: judgedCommit, targetRuling, targetJudge: judge,
    isAncestor: isAnc, policy: pol.policy, baseline, modelVendors,
    judgeAccepted: priorAccepted,
    rulingPolicies: (pr, pj) => resolvePolicies(pr?.preTrajectory || pr?.criticCertId ? null : pr, pj),
  });
  const patchWave = proof?.patches.some(h => (!effPhase || h.phase === effPhase) && !priorConverged.some(c => isAnc(h.product.commit, c)));
  const rawCovering = unjudgedCoveringActors({ actors: scopedActors, targetCommit: judgedCommit, priorConvergedCommits: priorConverged, isAncestor: isAnc, baseline });
  const covering = patchWave && priorConverged.length && rawCovering.every(a => priorConverged.some(c => isAnc(a.product.commit, c))) ? [] : rawCovering;
  const shared = evaluateJudge ? sharedSessionActor(judge, covering) : null;
  const patchProblem = proof?.review(patchCritics, judgedCommit, priorConverged);
  proof?.use(priorConverged, judge);
  const problem = patchProblem || (!evaluateJudge ? null
    : proof && judge && judge.product?.commit !== judgedCommit ? "certifier does not cover the effective commit"
    : shared ? `${judge.role ?? "judge"} ${judge.id} shares session with actor ${shared.id}`
    : waveIndependenceProblem({ judge, actors: covering, policy: pol.policy, requireActor: requireActor && !patchWave, modelVendors }));
  return { ok: problem === null, policy: pol.policy, baseline, judgedCommit, priorConverged, actors: covering, problem, patchWave };
}

function criticCoversActor(repo, critic, actor, targetSha, unjudgedSet) {
  if (!critic.product?.base || !critic.product?.commit) return false;
  if (isAncestor(repo, actor.product.commit, critic.product.base) && isAncestor(repo, critic.product.commit, targetSha)) return true;
  return Boolean(critic.dispatch?.plan && critic.dispatch.plan === actor.dispatch?.plan && critic.product.commit !== critic.product.base
    && unjudgedSet.has(critic.product.commit) && isAncestor(repo, critic.product.commit, actor.product.commit));
}

function evaluateWaveGate({ repo, records, snap, proof, handoffs, rows, windows, commits, leadOnlySet, baseline, full, branch, cfg, leadPaths }) {
  const pol = validateJudgeIndependence(cfg?.judgeIndependence);
  if (!pol.ok) return { required: true, ok: false, missing: ["judgeIndependence"], reasons: [pol.error] };
  const mv = validateModelVendors(cfg?.modelVendors);
  if (!mv.ok) return { required: true, ok: false, missing: ["modelVendors"], reasons: [mv.error] };
  const modelVendors = mv.vendors;
  const ciMatch = typeof branch === "string" ? CI_BRANCH.exec(branch) : null;
  const isProtected = Boolean(branch && Array.isArray(cfg?.protected) && cfg.protected.includes(branch));
  const isWorking = Boolean(branch && cfg?.branch && branch === cfg.branch);
  if (!ciMatch && !isProtected && !isWorking) return { required: false, ok: true, missing: [], reasons: [] };

  const phase = cfg?.phase ?? null, commitSet = new Set(commits);
  const scopedHandoffs = handoffs.filter(h => (!phase || h.phase === phase) && snap.files.has(h.record) && h.audit?.violations === 0);
  const scopedRows = phase ? rows.filter(r => r.phase === phase) : rows;
  const actorsInRange = scopedHandoffs.filter(h => h.role === "actor" && h.product?.commit && commitSet.has(h.product.commit) && hasValidPlan(h, snap.files, proof));
  const critics = scopedHandoffs.filter(h => h.role === "critic" && hasValidPlan(h, snap.files, proof));
  const judges = scopedHandoffs.filter(h => h.role === "judge" && !JUDGE_FRAME_STEP.test(h.step));
  const criticAllows = (c, priors) => {
    const unjudgedAtC = new Set(commits.filter(x => isAncestor(repo, x, c) && !priors.some(j => isAncestor(repo, x, j))));
    return actorsInRange.filter(a => unjudgedAtC.has(a.product.commit)).every(a => critics.some(cr => criticCoversActor(repo, cr, a, c, unjudgedAtC)));
  };
  const cov = coverage({ proof,
    repo, records, snap, cfg, phase, targetCommit: full, judges, critics, actors: actorsInRange, rows: scopedRows,
    allHandoffs: handoffs, allRows: rows, leadPaths, allowPreTrajectoryPriors: !isProtected, criticAllows, evaluateJudge: false,
  });
  if (!cov.ok) return { required: true, ok: false, missing: ["critic"], reasons: [cov.problem] };
  const { judgedCommit, priorConverged } = cov;
  const judgeErrors = [], unjudgedAtTip = new Set(commits.filter(x => isAncestor(repo, x, judgedCommit) && !priorConverged.some(j => isAncestor(repo, x, j))));
  let tipJudged = false;
  for (const jh of judges.filter(j => j.product?.base === judgedCommit || j.product?.commit === judgedCommit || (judgedCommit !== full && (j.product?.base === full || j.product?.commit === full)))) {
    if (!judgeAccepted(jh, { has: p => snap.files.has(p), read: snap.read })) { judgeErrors.push(`judge ${jh.id} lacks sealed CONVERGED/pass ruling on ${judgedCommit.slice(0, 12)}`); continue; }
    if (scopedRows.some(r => r.role === "judge" && r.round === jh.round && (r.commit === judgedCommit || r.commit === full) && (r.verdict !== "CONVERGED" || !PASSING_SUITE.test(r.suite ?? "")))) {
      judgeErrors.push(`trajectory row for judge ${jh.id} on ${judgedCommit.slice(0, 12)} is not CONVERGED`);
      continue;
    }
    const shared = sharedSessionActor(jh, cov.actors);
    if (shared) { judgeErrors.push(`judge ${jh.id} shares session with actor ${shared.id}`); continue; }
    const vErr = waveIndependenceProblem({ judge: jh, actors: cov.actors, policy: pol.policy, requireActor: false, modelVendors });
    if (vErr) { judgeErrors.push(vErr); continue; }
    const uncovered = actorsInRange.filter(a => unjudgedAtTip.has(a.product.commit) && !critics.some(cr => criticCoversActor(repo, cr, a, judgedCommit, unjudgedAtTip)));
    if (uncovered.length) { judgeErrors.push(`missing critic covering ${uncovered.map(a => a.id).join(", ")}`); continue; }
    tipJudged = true;
    break;
  }
  let appeals = null;
  if (!tipJudged) {
    const tipCritics = critics.filter(c =>
      c.product?.base === judgedCommit || c.product?.commit === judgedCommit
      || (judgedCommit !== full && (c.product?.base === full || c.product?.commit === full)));
    for (const ch of tipCritics) {
      if (!criticConvergedAccepted(ch, { has: p => snap.files.has(p), read: snap.read })) continue;
      const appeal = unsettledAppealFor({ commit: ch.product?.commit ?? ch.product?.base, isAncestor: (a, b) => isAncestor(repo, a, b),
        appeals: appeals ??= pendingActorAppeals({ handoffs, read: snap.read, has: p => snap.files.has(p), phase }) });
      if (appeal) { judgeErrors.push(`critic ${ch.id} certifies a commit covered by unsettled actor appeal ${appeal.id} (${appeal.appeals.join(", ")}); a code-ruling judge settles it first (P-0030)`); continue; }
      if (criticContradictedByTrajectory(scopedRows, ch, [judgedCommit, full])) {
        judgeErrors.push(`trajectory row contradicts critic ${ch.id} on ${judgedCommit.slice(0, 12)}`);
        continue;
      }
      const shared = sharedSessionActor(ch, cov.actors);
      if (shared) { judgeErrors.push(`critic ${ch.id} shares session with actor ${shared.id}`); continue; }
      const vErr = waveIndependenceProblem({ judge: ch, actors: cov.actors, policy: pol.policy, requireActor: false, modelVendors });
      if (vErr) { judgeErrors.push(vErr); continue; }
      const unjudgedActors = actorsInRange.filter(a => unjudgedAtTip.has(a.product.commit));
      const stale = unjudgedActors.filter(a => !ch.product?.base || !isAncestor(repo, a.product.commit, ch.product.base));
      if (stale.length) { judgeErrors.push(`critic ${ch.id} base misses actor(s) ${stale.map(a => a.id).join(", ")}`); continue; }
      const coverTarget = ch.product?.base === full || ch.product?.commit === full ? full : judgedCommit;
      const uncovered = unjudgedActors.filter(a => !critics.some(cr => criticCoversActor(repo, cr, a, coverTarget, unjudgedAtTip)));
      if (uncovered.length) { judgeErrors.push(`missing critic covering ${uncovered.map(a => a.id).join(", ")}`); continue; }
      tipJudged = true;
      break;
    }
  }

  const validJudged = tipJudged ? [...priorConverged, judgedCommit] : priorConverged;
  const unjudgedCommits = commits.filter(c => !validJudged.some(j => isAncestor(repo, c, j)));
  const unjudgedNonLead = unjudgedCommits.filter(c => !leadOnlySet.has(c)), unjudgedSet = new Set(unjudgedCommits);
  const waveActors = actorsInRange.filter(a => unjudgedSet.has(a.product.commit));
  const uncoveredActors = waveActors.filter(a => !critics.some(cr => criticCoversActor(repo, cr, a, full, unjudgedSet)));
  const hasAnyCritic = critics.some(cr => cr.product?.commit && isAncestor(repo, cr.product.commit, full));

  if (ciMatch) {
    const refId = ciMatch[1], missing = [], reasons = [], refHandoff = scopedHandoffs.find(h => h.id === refId);
    if (!refHandoff) { missing.push(`handoff:${refId}`); reasons.push(`wave gate on ${branch}: referenced handoff ${refId} is not recorded in ${HANDOFFS}`); }
    else if (refHandoff.product?.commit && !isAncestor(repo, refHandoff.product.commit, full)) {
      missing.push(`ancestor:${refId}`);
      reasons.push(`wave gate on ${branch}: ${full.slice(0, 12)} does not descend from ${refId} (${refHandoff.product.commit.slice(0, 12)})`);
    }
    if (unjudgedNonLead.length) {
      if (!waveActors.length && refHandoff?.role !== "critic") { missing.push("actor"); reasons.push(`wave gate on ${branch}: missing covering PL-NNNN actor handoff for ${full.slice(0, 12)}`); }
      if (uncoveredActors.length || (!waveActors.length && !hasAnyCritic)) { missing.push("critic"); reasons.push(`wave gate on ${branch}: missing covering critic handoff for ${uncoveredActors.map(a => a.id).join(", ") || full.slice(0, 12)}`); }
    }
    return { required: true, ok: missing.length === 0, missing, reasons };
  }
  if (!unjudgedNonLead.length) return { required: true, ok: true, missing: [], reasons: [] };
  const win = phase && windows.length ? windowState({ windows, handoffs: scopedHandoffs, rows: scopedRows, phase }) : null;
  if (!isProtected && win?.active && (win.mode === "slack" || win.mode === "converging")) {
    return { required: true, ok: true, deferredByWindow: win.active.id, windowMode: win.mode, missing: [], reasons: [] };
  }
  const missing = [], reasons = [];
  if (win?.active && win.gateDue) reasons.push(`window ${win.active.id} is gate-due (horizon ${win.active.horizon} reached)`);
  if (uncoveredActors.length || (!waveActors.length && !hasAnyCritic)) {
    missing.push("critic");
    reasons.push(`wave gate on ${branch}: missing covering critic handoff for ${uncoveredActors.map(a => a.id).join(", ") || full.slice(0, 12)}`);
  }
  missing.push("judge");
  const modeLabel = pol.policy === "session" ? "independent-session" : pol.policy === "model" ? "independent-model" : "cross-vendor";
  reasons.push(judgeErrors.length ? `wave gate on ${branch}: ${judgeErrors.join("; ")}`
    : `wave gate on ${branch}: missing ${modeLabel} judge (CONVERGED/pass) or independent no-dispute critic (PASS/CONVERGED) covering ${full.slice(0, 12)} above ${baseline.slice(0, 12)}`);
  return { required: true, ok: false, missing, reasons };
}

export function verifyWaveGate(input) {
  const result = verifyProvenance(input);
  return { ...result.waveGate, ok: result.ok, reasons: result.reasons };
}

export function verifyProvenance(input) {
  try { return verify(input); }
  catch (e) { return { ok: false, enforced: true, sha: input.sha, baseline: null, unattested: [], reasons: [e.message],
    waveGate: { required: true, ok: false, missing: ["provenance"] } }; }
}

function verify({ repo, records, sha, branch = null, cfg = null, mode = "push" }, pinned = {}) {
  const emptyWave = { required: false, ok: true, missing: [] };
  const result = (ok, fields) => ({ ok, enforced: true, mode, sha: String(sha), baseline: null, unattested: [], waveGate: emptyWave, reasons: [], ...fields });
  const full = commitOf(repo, sha);
  if (!full) return result(false, { reasons: [`${sha} is not a commit in ${repo}`] });
  let snap = null;
  if (records) {
    try { snap = pinned.snap ?? withVerifiedArchivedHistory(records, recordsSnapshot(records)); }
    catch (e) { return result(false, { sha: full, reasons: [`cannot read records ${records}: ${e.message}`] }); }
  }
  const authority = pinned.authority ?? deliveryAuthority(repo, snap, readLoopConfig({ cfg, records, snap }));
  const merged = authority.cfg, pol = validateJudgeIndependence(merged.judgeIndependence);
  if (!pol.ok) return result(false, { sha: full, reasons: [pol.error] });
  const mv = validateModelVendors(merged.modelVendors);
  if (!mv.ok) return result(false, { sha: full, reasons: [mv.error] });
  if (merged.provenanceBaseline == null) {
    const handoffs = pinned.handoffs ?? (snap ? parseHandoffs(snap.read(HANDOFFS)) : []);
    if (handoffs.some(isAttestedLeadPatch)) {
      const proof = deliveryProof({ repo, authority, handoffs, target: full });
      pinned.capture?.(proof);
      const issue = proof.review(handoffs.filter(h => h.role === "critic" && snap.files.has(h.record)), full);
      if (issue && mode !== "base") return result(false, { reasons: [issue] });
    }
    return result(true, { enforced: false, sha: full });
  }
  if (!SHA.test(merged.provenanceBaseline)) return result(false, { sha: full, reasons: [`invalid provenanceBaseline ${JSON.stringify(merged.provenanceBaseline)}`] });
  const baseline = merged.provenanceBaseline;
  if (!commitOf(repo, baseline)) return result(false, { sha: full, baseline, reasons: [`provenanceBaseline ${baseline} is not a commit in ${repo}`] });
  if ((full === baseline || isAncestor(repo, full, baseline)) && !authority.cut) return result(true, { sha: full, baseline });
  if (!isAncestor(repo, baseline, full) && !isAncestor(repo, full, baseline)) return result(false, { sha: full, baseline, unattested: [full], reasons: [`${full.slice(0, 12)} does not descend from provenanceBaseline ${baseline.slice(0, 12)}`] });
  if (!snap) return result(false, { sha: full, baseline, unattested: [full], reasons: ["provenance verification requires a records repository"] });

  let handoffs, rows, windows;
  try {
    handoffs = pinned.handoffs ?? parseHandoffs(snap.read(HANDOFFS));
    rows = snap.files.has(TRAJECTORY) ? parseRows(snap.read(TRAJECTORY)) : [];
    windows = snap.files.has(WINDOWS) ? parseWindows(snap.read(WINDOWS), WINDOWS) : [];
  } catch (e) { return result(false, { sha: full, baseline, reasons: [`invalid records state: ${e.message}`] }); }

  const leadPaths = authority.paths;
  const proof = deliveryProof({ repo, authority, handoffs, target: full, baseline });
  pinned.capture?.(proof);
  const wave = branch && (branch === merged.branch || merged.protected?.includes(branch) || CI_BRANCH.test(branch));
  if (mode !== "base" && !pinned.capture && authority.cut && !wave && proof.active.size) {
    const cov = coverage({ repo, records, snap, cfg: merged, targetCommit: full, leadPaths, proof, evaluateJudge: false, allHandoffs: handoffs, allRows: rows });
    if (!cov.ok && mode !== "base") return result(false, { baseline, reasons: [cov.problem] });
  }
  if (mode !== "base" && !pinned.capture && proof.patches.length) {
    const issue = proof.review(handoffs.filter(h => h.role === "critic" && snap.files.has(h.record) && hasValidPlan(h, snap.files, proof)), full);
    if (issue) return result(false, { baseline, reasons: [issue] });
  }
  const commits = gitLines(repo, "rev-list", "--topo-order", "--reverse", `${baseline}..${full}`);
  if (!commits) return result(false, { sha: full, baseline, unattested: [full], reasons: [`could not walk ${baseline.slice(0, 12)}..${full.slice(0, 12)}`] });
  const attestedHandoffs = attestedRoleCommits(handoffs, snap.files, proof);
  const verified = new Set([baseline]), revertable = new Set(attestedHandoffs), leadOnlySet = new Set(), unattested = [];
  for (const c of commits) {
    const parents = parentsOf(repo, c) ?? [];
    for (const p of parents) if (!verified.has(p) && isAncestor(repo, p, baseline)) verified.add(p);
    if (attestedHandoffs.has(c)) { verified.add(c); revertable.add(c); }
    else if (parents.length >= 2 && isCleanWaveMerge(repo, c, verified)) { verified.add(c); revertable.add(c); }
    else if (isLeadOnlyCommit(repo, c, leadPaths(c))) { verified.add(c); leadOnlySet.add(c); }
    else if (isExactRevertOfAttested(repo, c, revertable)) { verified.add(c); }
    else unattested.push(c);
  }
  const reasons = unattested.length ? [`unattested commit(s) above provenanceBaseline ${baseline.slice(0, 12)}: ${unattested.map(c => c.slice(0, 12)).join(", ")}`] : [];
  const waveGate = unattested.length ? { required: false, ok: false, missing: ["provenance"] }
    : evaluateWaveGate({ repo, records, snap, proof, handoffs, rows, windows, commits, leadOnlySet, baseline, full, branch, cfg: merged, leadPaths });
  if (waveGate.reasons?.length) reasons.push(...waveGate.reasons);
  const cleanWave = { required: waveGate.required, ok: waveGate.ok, missing: waveGate.missing, ...(waveGate.deferredByWindow ? { deferredByWindow: waveGate.deferredByWindow } : {}) };
  return result(unattested.length === 0 && waveGate.ok, { sha: full, baseline, unattested, waveGate: cleanWave, reasons });
}

export function certificationProblem({ records, repo, row, round, target, feature, converging = true }) {
  try {
    const snap = withVerifiedArchivedHistory(records, recordsSnapshot(records));
    const cfg = parseUniqueJSON(snap.read("loop.json") || "{}");
    const cut = recordsCut(snap);
    if (!cut && !cfg.provenanceBaseline && !parseHandoffs(snap.read(HANDOFFS)).some(isAttestedLeadPatch)) return null;
    const product = repo ?? resolve(records, cfg.product);
    const result = verifyProvenance({ repo: product, records, sha: target, mode: converging ? "certify" : "base" });
    if (!result.ok) return result.reasons.join(", ");
    if (!cut || !row || !converging) return null;
    if (round) {
      const committed = parseRows(snap.read(TRAJECTORY)).findLast(r => r.role === row.role && r.round === row.round && r.phase === row.phase);
      if (!same(row, committed)) return "missing or mismatched committed trajectory for " + round;
      const issue = rowReceiptProblem(row, path => snap.files.has(path) ? snap.read(path) : null);
      if (issue) return issue;
    }
    const handoffs = parseHandoffs(snap.read(HANDOFFS));
    const evidence = { has: path => snap.files.has(path), read: snap.read };
    const matches = handoffs.filter(h => h.phase === row.phase && h.round === row.round && h.role === row.role
      && h.product?.commit === row.commit && (!round || round === h.id) && (!feature || h.features?.includes(feature))
      && (h.role === "judge" ? !JUDGE_FRAME_STEP.test(h.step) && judgeAccepted(h, evidence) : criticConvergedAccepted(h, evidence)));
    if (!matches.length) return "missing committed acceptance for " + row.role + " round " + row.round;
    for (const judge of matches) {
      const cov = evaluateCertifiedWaveCoverage({ records, repo: product, targetCommit: target, judge, targetRuling: row,
        phase: row.phase, requireActor: false });
      if (cov.ok) return null;
      if (judge === matches.at(-1)) return cov.problem;
    }
  } catch (e) { return e.message; }
}
