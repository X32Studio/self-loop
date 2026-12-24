import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { managedWorktreesDir, SETTLED_CLAIM_STATES, ISOLATED_CLAIM_STATES, sha256, cleanGitEnv, collectCommitChangedLines, isTestFilePath, mapLimit } from './schema.mjs';
import * as debtMod from './debt.mjs';
import { evaluateEntropyBreaker, evaluateEntropyDue } from './audit.mjs';
import { isCleanupClaim, sweepCollateralFixes } from './cluster.mjs';
import { SELFCHECK_MANIFEST_FILENAME as manifestName, writeSelfcheckManifest, compileContextPack } from './pack.mjs';
import * as graphMod from './graph.mjs';
import { createCertificationSession, evaluateProbe, evaluateClaimProbes } from './probe.mjs';
import { charterDigest, detectTrustTier, gatePathY, buildStandingDecisionClaims, checkWriteFences, describeFenceViolation } from './intent.mjs';
import { scoreRisk } from './risk.mjs';
import { verifyConsolidationDominance, measureMutationStrength } from './strength.mjs';
import { admitBatch, checkContractSurfaces, partitionContestedChanges, validateCommitShape, admitToCandidateTrain, advanceVerifiedTrain } from './train.mjs';
import { gitRaw as git, gitSha, updateGitRef, createWorktreePool, inspectCommitDiff, selectWinningCandidate } from './runners.mjs';

const DEFAULT_LEASE_TTL_MS = 45 * 60_000;
const DEFAULT_FREE_RETRIES = 3;
const MUTABLE_SOURCE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/;
const WORKER_ID = /^warp:(.+):(\d+):[0-9a-z]+$/;
const OVERFIT_WITNESS = 'OVERFIT_DETECTED: a hidden holdout probe is red while every visible probe is green';
const STANDING_STATES = ['MOOT', 'LANDED', 'PROVEN']; // what a promotion has to keep green
const ADMITTED_STATES = new Set(['PROVEN', 'LANDED', 'MOOT']); // a prerequisite in one of these is in the candidate head
const BLOCK_RANK = { 'prerequisite-pending': 1, 'prerequisite-unsatisfiable': 2, 'prerequisite-cycle': 3 };

const processWorkerId = `warp:${os.hostname()}:${process.pid}:${Math.random().toString(36).slice(2, 8)}`;

function resolveHeadSha(repoDir, store) {
  const frontier = store.getFrontier();
  if (frontier.candidateHead) return frontier.candidateHead;
  if (frontier.verifiedHead) return frontier.verifiedHead;
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8', env: cleanGitEnv() }).trim();
  store.setVerifiedHead(head, null);
  store.setCandidateHead(head, null);
  return head;
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/**
 * Crash recovery, run before anything is scheduled. A worker that died on this host can neither
 * renew nor release its leases, so they are released now instead of after their TTL; then expired
 * leases are reaped and every claim left RACING with nobody working on it goes back to ARMED.
 */
function recoverCrashedWork(store, nowMs = Date.now()) {
  for (const lease of store.listActiveLeases(nowMs)) {
    const match = WORKER_ID.exec(lease.workerId);
    if (!match || match[1] !== os.hostname() || Number(match[2]) === process.pid) continue;
    if (!processAlive(Number(match[2]))) store.releaseLease(lease.resourceId, lease.workerId, lease.generation);
  }
  store.reapExpiredLeases(nowMs);
  return store.reapOrphanedRacingClaims(nowMs);
}

const failedIdsOf = (ev) => ev?.failedProbeIds ?? (ev?.receipts ?? []).filter((r) => r && r.passed === false).map((r) => r.probeId);
// A three-valued oracle may answer UNKNOWN (missing, flaky or timed-out probe): that is not a red probe.
const isUnknown = (ev) => ev?.outcome === 'UNKNOWN' || ev?.verdict === 'UNKNOWN';
const verdictOf = (ev) => (ev?.passed === true ? 'PASS' : isUnknown(ev) ? 'UNKNOWN' : 'FAIL');

/** What the next builder is told. A holdout probe is never named and its output never quoted. */
function describeFailure(store, ev) {
  const failed = (ev?.receipts ?? []).filter((r) => r && r.passed === false);
  const visible = failed.find((r) => !store.getProbe(r.probeId)?.holdout);
  if (!visible) {
    return failed.length > 0 || ev?.overfitDetected
      ? { summary: OVERFIT_WITNESS, witnessPath: null }
      : { summary: 'Candidate did not pass the required probes', witnessPath: null };
  }
  return {
    summary: `Probe ${visible.probeId ?? 'unknown'} failed (exit ${visible.exitCode}): ${visible.stderrPreview ?? ''}`,
    witnessPath: visible.witnessPath ?? null,
  };
}

/**
 * Arena tie-break: how much of the code a candidate wrote do the claim's probes actually pin down?
 * Each passing candidate is exported to a scratch directory and single-site mutants of the lines
 * it changed are run against the probes. Returns Map(changeId -> killRate), or an empty map when
 * any candidate cannot be measured (a rate is only comparable if every candidate has one).
 */
async function measureArenaKillRates({ repoDir, store, claim, candidates, maxMutants, runShellCommandFn }) {
  const probes = claim.requiredProbeIds.map((id) => store.getProbe(id)).filter((p) => p && p.flaky !== true);
  const rates = new Map();
  if (probes.length === 0) return rates;
  // Probes run the way the Kernel runs them (same shell runner, same boundary twin) when it is wired in.
  const runProbeCmdFn = runShellCommandFn
    ? ({ probe, cwd, timeoutMs }) => runShellCommandFn({
        command: probe.command,
        cwd,
        timeoutMs,
        env: probe.twinCassette ? { WARP_TWIN_CASSETTE: path.resolve(repoDir, probe.twinCassette) } : {},
      })
    : undefined;
  for (const cand of candidates) {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-arena-'));
    try {
      execFileSync('sh', ['-c', 'git archive "$1" | tar -x -C "$2"', 'sh', cand.headCommit, workDir], { cwd: repoDir, stdio: 'ignore', env: cleanGitEnv() });
      for (const dep of ['node_modules', '.venv']) {
        const src = path.join(repoDir, dep);
        const dst = path.join(workDir, dep);
        if (fs.existsSync(src) && !fs.existsSync(dst)) fs.symlinkSync(src, dst, 'dir');
      }
      const targetFiles = (cand.writes ?? [])
        .filter((file) => MUTABLE_SOURCE.test(file) && !isTestFilePath(file) && fs.existsSync(path.join(workDir, file)));
      if (targetFiles.length === 0) return new Map();
      const changedLines = Object.fromEntries(targetFiles.map((file) => [file, collectCommitChangedLines(repoDir, cand.baseCommit, cand.headCommit, file)]));
      const run = (lines) => measureMutationStrength({ workDir, targetFiles, probes, runProbeCmdFn, maxMutants, changedLines: lines, computeZeroRent: false });
      let strength = await run(changedLines);
      // Nothing mutable on the changed lines (a deletion, a constant): price the whole files instead.
      if (strength.total === 0) strength = await run(null);
      if (strength.total === 0) return new Map();
      rates.set(cand.id, strength.killRate);
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }
  return rates;
}

/**
 * Which of `claims` may not be dispatched yet, as Map(claim id -> { reason, pending }). `claim.after`
 * names the claims a slice builds on: it is ready once every one of them is PROVEN, LANDED or MOOT,
 * that is, part of the candidate head its builder starts from.
 *   prerequisite-pending        a prerequisite is still in flight; the loop's own work can finish it
 *   prerequisite-unsatisfiable  a prerequisite is unknown, quarantined or retired
 *   prerequisite-cycle          the claim is on, or behind, a cycle of `after` edges
 * The last two wait for the owner: nothing the loop does makes them ready. Iterative, so a long
 * chain or a cycle costs no stack; only the claims reachable through `after` are read.
 */
function prerequisiteBlocks(store, claims) {
  const blocks = new Map();
  if (!claims.some((claim) => (claim.after ?? []).length > 0)) return blocks;
  const known = new Map(claims.map((claim) => [claim.id, claim]));
  const get = (id) => {
    if (!known.has(id)) known.set(id, store.getClaim(id));
    return known.get(id);
  };
  const pendingOf = (claim) => (claim.after ?? []).filter((id) => !ADMITTED_STATES.has(get(id)?.state));
  const worse = (a, b) => (BLOCK_RANK[a] >= BLOCK_RANK[b] ? a : b);
  const fate = new Map(); // claim id -> what waiting on that claim means
  const onPath = new Set();
  const stack = [];
  const enter = (id) => {
    const claim = get(id);
    if (!claim || ISOLATED_CLAIM_STATES.has(claim.state)) return fate.set(id, 'prerequisite-unsatisfiable');
    onPath.add(id);
    return stack.push({ id, todo: pendingOf(claim), result: 'prerequisite-pending' });
  };
  for (const claim of claims) {
    const pending = pendingOf(claim);
    if (pending.length === 0) continue;
    if (!fate.has(claim.id)) enter(claim.id);
    while (stack.length > 0) {
      const frame = stack.at(-1);
      const dep = frame.todo.at(-1);
      if (dep === undefined) {
        stack.pop();
        onPath.delete(frame.id);
        fate.set(frame.id, frame.result);
      } else if (fate.has(dep)) {
        frame.todo.pop();
        frame.result = worse(frame.result, fate.get(dep));
      } else if (onPath.has(dep)) {
        frame.todo.pop();
        frame.result = 'prerequisite-cycle';
      } else {
        enter(dep); // its fate is merged when this frame sees `dep` again
      }
    }
    blocks.set(claim.id, { reason: fate.get(claim.id), pending });
  }
  return blocks;
}

async function crossedSeams(repoDir, change, sibling, detect = graphMod.detectCrossChangeSeams) {
  if (change.claimId === sibling.claimId) return null;
  const base = change.baseCommit === sibling.baseCommit ? change.baseCommit
    : git(repoDir, ['merge-base', change.baseCommit, sibling.baseCommit]).trim();
  const cross = await detect(repoDir, base, change.headCommit, sibling.headCommit);
  return cross?.hasCrossSeam ? cross.seams ?? [] : null;
}

export function describeContractDrift({ contractId, owns = [], removedExports = [], addedExports = [], changedSignatures = [] }) {
  const changes = [];
  if (removedExports.length) changes.push(`removed ${removedExports.join(', ')}`);
  if (addedExports.length) changes.push(`added ${addedExports.join(', ')}`);
  if (changedSignatures.length) changes.push(`changed signature ${changedSignatures.map(s => s.symbol).join(', ')}`);
  return `Contract drift on ${contractId} (${owns.join(', ')}): ${changes.join(', ') || 'exported files changed'}`;
}

// Evaluate each sealed lane separately. Unreleased work must neither authorize nor
// strand its siblings. Reserve one tactical slot even after its claim goes green.
function intentBlocks(store, repoDir, config, run) {
  const trust = detectTrustTier({ repoDir, stateDir: store.rootDir, config });
  const blocked = new Map();
  if (!trust.enforced) return blocked;
  const since = Math.max(trust.lastWordAtMs, store.getIntentTrustedAtMs());
  if (run.window !== since) Object.assign(run, { window: since, tactical: null });
  const charters = store.listIntentCharters({ statuses: ['sealed', 'assumed'] }).filter(c =>
    c.trustTier !== 'unenrolled' && store.getDecision(c.decisionId)?.status !== 'superseded');
  const queue = store.listClaims().filter(c => !ISOLATED_CLAIM_STATES.has(c.state));
  const ready = c => ['OPEN', 'ARMED', 'REPAIR', 'RACING'].includes(c.state);
  const bound = c => charters.findLast(ch => ch.claims?.includes(c.id) || (!ch.claims?.length && c.goalDecisionIds.includes(ch.decisionId)));
  // Batch only work actually released together. The CLI gates the full proposal
  // at registration, but a tick can leave a risky sibling pending indefinitely.
  const batches = new Map();
  for (const c of queue) {
    if (!ready(c) && Date.parse(c.createdAt) <= since) continue;
    const charter = bound(c);
    const batch = batches.get(charter) ?? [];
    const claim = { ...c, risk: Math.max(c.risk, c.declaredRisk ?? 0),
      reads: c.requiredProbeIds.flatMap(id => store.getProbe(id)?.reads ?? []) };
    const view = { ...store, listClaims: () => batch };
    const gate = gatePathY(view, { claims: [claim] }, { trust, charterId: charter?.id });
    const authorized = charter && charter.sealedDigest === charterDigest(charter);
    if (gate.ok && (authorized || (run.tactical ??= c.id) === c.id)) {
      batch.push(claim);
      batches.set(charter, batch);
    } else if (ready(c)) {
      blocked.set(c.id, { reason: 'intent-gate', pending: gate.batch?.length ? gate.batch : run.tactical ? [run.tactical] : [],
        detail: gate.reason ?? 'A second unbound claim needs an Owner word or a sealed charter' });
    }
  }
  return blocked;
}

export async function runKernelTick({
  store,
  repoDir,
  runner,
  workPool,
  hooks = {},
  config = {},
}) {
  const evaluateProbeFn = hooks.evaluateProbe;
  const evaluateClaimProbesFn = hooks.evaluateClaimProbes;
  const adjudicateChallengeFn = hooks.adjudicateChallenge;
  const compileContextPackFn = hooks.compileContextPack ?? compileContextPack;
  const compileSeamMapFn = hooks.compileSeamMap ?? graphMod.compileSeamMap;
  const detectCrossChangeSeamsFn = hooks.detectCrossChangeSeams ?? graphMod.detectCrossChangeSeams;
  let baseGraph;
  const buildFailureMatrixFn = hooks.buildFailureMatrix;
  const sweepCollateralFixesFn = hooks.sweepCollateralFixes;
  const checkClaimSatisfiedFn = hooks.checkClaimSatisfied;
  // Boundaries and the decision ratchet are certain: they hold whether or not a caller wires them in.
  const checkWriteFencesFn = hooks.checkWriteFences ?? checkWriteFences;
  const describeFenceViolationFn = hooks.describeFenceViolation ?? describeFenceViolation;
  const buildStandingDecisionClaimsFn = hooks.buildStandingDecisionClaims ?? buildStandingDecisionClaims;
  const admitToCandidateTrainFn = hooks.admitToCandidateTrain ?? admitToCandidateTrain;
  const advanceVerifiedTrainFn = hooks.advanceVerifiedTrain ?? advanceVerifiedTrain;

  const workerId = config.workerId ?? processWorkerId;
  const leaseTtlMs = config.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  const jobs = config.jobs ?? 1;
  const failureWitnessMap = config.failureWitnessMap ?? new Map();
  // Per-run memory: which claims are parked for this run, and the candidate head at which a claim was
  // last seen red. How often a claim may be dispatched is not remembered here but in the store, so a
  // restart cannot buy it again.
  const run = config.runState ?? { parked: new Set(), redAt: new Map() };
  run.blocked ??= new Map(); // claim id -> the block last reported for it, so the event log says it once
  const maxDispatches = 1 + (config.maxFreeRetries ?? DEFAULT_FREE_RETRIES);
  // Rebuilding on a base the claim was never built on is progress; flipping between two bases is not.
  const rebased = (claimId) => store.advanceDispatchEpoch({ claimId, milestone: `base:${store.getFrontier().candidateHead}`, reason: 'rebase' });

  const reaped = recoverCrashedWork(store);
  const baseSha = resolveHeadSha(repoDir, store);

  const summary = {
    baseSha,
    reaped,
    mooted: [],
    clustered: 0,
    satisfiedBeforeDispatch: [],
    executed: [],
    proven: [],
    collateralSaved: [],
    repairScheduled: [],
    quarantined: [],
    contested: [],
    infraRetried: [],
    rebaseRetried: [],
    parked: [],
    arena: [],
    promotedToVerified: [],
    deferredRebase: [],
    blocked: [],
    clusterRefuted: [],
    clusterDeferred: [],
    fenceRefused: [],
    contractRefused: [],
    regressedDecisions: [],
  };

  const observe = (claim, commitSha) => (evaluateClaimProbesFn ?? evaluateClaimProbes)({
    store, repoDir, commitSha, claim, includeHoldout: true,
  });

  // Phase 1: Observe OPEN claims on baseSha -> MOOT already-satisfied claims (0 LLM tokens!) & cluster failures
  const held = intentBlocks(store, repoDir, config, run);
  const released = c => !held.has(c.id);
  const openClaims = store.listClaims({ state: 'OPEN' }).filter(released);
  const armedThisTick = new Set(openClaims.map((c) => c.id));
  if (openClaims.length > 0) {
    if (buildFailureMatrixFn && evaluateProbeFn) {
      const fm = await buildFailureMatrixFn({ store, repoDir, baseSha, claims: openClaims, evaluateProbeFn, jobs });
      summary.mooted.push(...(fm.alreadySatisfiedClaimIds ?? []));
      summary.clustered = fm.clusters?.length ?? 0;
      for (const c of openClaims) {
        const fresh = store.getClaim(c.id);
        if (fresh && fresh.state === 'OPEN') store.transitionClaim(c.id, 'ARMED');
      }
    } else if (evaluateClaimProbesFn) {
      for (const c of openClaims) {
        const pre = await observe(c, baseSha);
        if (pre.passed && !isCleanupClaim(c)) {
          store.transitionClaim(c.id, 'MOOT');
          summary.mooted.push(c.id);
        } else {
          store.transitionClaim(c.id, 'ARMED');
        }
      }
    } else {
      for (const c of openClaims) store.transitionClaim(c.id, 'ARMED');
    }
  }

  const listActionable = () => [
    ...store.listClaims({ state: 'REPAIR' }),
    ...store.listClaims({ state: 'ARMED' }),
  ].filter((c) => released(c) && !run.parked.has(c.id));

  // Phase 1b: Check before dispatch. A claim carried over from an earlier tick may already be green on
  // the current candidate head because another claim's change fixed it: prove it with 0 agent calls.
  if (checkClaimSatisfiedFn ? evaluateProbeFn : evaluateClaimProbesFn) {
    const carried = listActionable().filter((c) => !isCleanupClaim(c) && !armedThisTick.has(c.id) && run.redAt.get(c.id) !== baseSha && c.requiredProbeIds.length > 0);
    const lastAdmission = store.listAdmissions().at(-1);
    await mapLimit(carried, jobs, async (claim) => {
      const green = checkClaimSatisfiedFn
        ? await checkClaimSatisfiedFn({ store, repoDir, candidateSha: baseSha, claim, evaluateProbeFn })
        : (await observe(claim, baseSha)).passed === true;
      if (!green) {
        run.redAt.set(claim.id, baseSha);
        return;
      }
      const fresh = store.getClaim(claim.id);
      if (!fresh || isCleanupClaim(fresh) || !['ARMED', 'REPAIR'].includes(fresh.state)) return;
      // Credit the change that did the work: the cluster's own fix if there is one, else the newest admission.
      const sibling = fresh.rootCauseCluster
        ? store.listClaims({ cluster: fresh.rootCauseCluster }).flatMap((c) => store.listChangesForClaim(c.id)).at(-1)
        : null;
      const savedBy = sibling ?? (lastAdmission ? store.getChange(lastAdmission.changeId) : null);
      store.tx(() => {
        store.transitionClaim(claim.id, 'PROVEN');
        store.recordDuplicateSaved(claim.id, savedBy?.id ?? 'candidate-head', savedBy?.tokensUsed ?? 0);
      });
      summary.satisfiedBeforeDispatch.push(claim.id);
      summary.collateralSaved.push(claim.id);
    });
  }

  // Phase 2: Select ready ARMED / REPAIR claims (at most 1 representative per rootCauseCluster to eliminate duplicate work!)
  const seenClusters = new Set();
  const maxConcurrency = config.maxConcurrency ?? 6;
  const selected = [];
  const actionable = listActionable();
  // A slice whose prerequisites are not in the candidate head yet is not work for this tick. It is
  // skipped before anything is taken for it: no lease, no dispatch slot, no epoch, no budget. Once
  // they are admitted it is dispatched from the head that contains them.
  const entropyDueFn = hooks.evaluateEntropyDue ?? evaluateEntropyDue;
  const entropyDue = entropyDueFn({ store });
  const blocks = new Map([...prerequisiteBlocks(store, actionable), ...held]);
  for (const c of actionable) {
    const breaker = evaluateEntropyBreaker({
      store, entropyDue, budgetDecisionId: config.budgetDecision, exempt: isCleanupClaim(c),
    });
    if (breaker.blocked && !blocks.has(c.id)) {
      blocks.set(c.id, {
        reason: 'entropy-breaker',
        pending: [],
        detail: breaker.detail,
      });
    }
  }
  for (const [claimId, block] of blocks) {
    summary.blocked.push({ claimId, ...block });
    const said = `${block.reason}:${block.pending.join(',')}`;
    if (run.blocked.get(claimId) === said) continue;
    run.blocked.set(claimId, said);
    store.appendEvent('dispatch.blocked', { claimId, ...block, spendBudget: false });
  }
  for (const id of [...run.blocked.keys()]) if (!blocks.has(id)) run.blocked.delete(id);
  for (const c of actionable) {
    if (selected.length >= maxConcurrency) break;
    if (blocks.has(c.id)) continue;
    if (c.rootCauseCluster) {
      if (seenClusters.has(c.rootCauseCluster)) continue;
      seenClusters.add(c.rootCauseCluster);
    }
    // One worker per claim: a second coordinator on the same store skips what this one holds.
    const lease = store.acquireLease({ resourceId: `claim:${c.id}`, workerId, ttlMs: leaseTtlMs });
    if (!lease) continue;
    selected.push({ claim: c, lease });
  }

  const newlyAdmittedChanges = [];
  const releaseLease = (lease) => store.releaseLease(lease.resourceId, lease.workerId, lease.generation);
  const holdsLease = (lease) => {
    const current = store.getLease(lease.resourceId);
    return Boolean(current) && current.workerId === lease.workerId && current.generation === lease.generation && current.expiresAt > Date.now();
  };

  try {
    // Phase 3: Execute selected claims in parallel (Risk-priced 1-shot OR Builder || Blind Prober OR K-way Arena)
    const claimJobs = selected.map(async ({ claim }) => {
      const priorFailures = claim.state === 'REPAIR' ? 1 : 0;
      // The declared risk and its breakdown belong to the claim's author; they are read, never rewritten.
      const breakdown = claim.riskBreakdown ?? {};
      const declaredRisk = claim.declaredRisk ?? claim.risk;
      const plan = scoreRisk({
        coneSize: Math.max(1, claim.scope.length),
        irreversibility: breakdown.irreversibility ?? declaredRisk,
        probeStrength: breakdown.probeStrength ?? 0.8,
        ambiguity: breakdown.ambiguity ?? 0,
        priorFailures,
        declaredRisk,
      });

      const strategies = plan.kCandidates >= 2
        ? ['arena_primary', plan.includeSubtractionCandidate ? 'arena_lubricate' : 'arena_primary']
        : [priorFailures > 0 ? 'repair' : 'direct'];
      // Circuit breaker, checked before anything is bought. A requirement or probe definition the
      // claim was never dispatched under opens a new epoch; the same one again does not.
      const probesDigest = sha256(claim.requiredProbeIds.map((id) => store.getProbe(id) ?? { id }));
      store.advanceDispatchEpoch({ claimId: claim.id, milestone: `req:${probesDigest}`, reason: 'requirement' });
      const slot = store.claimDispatchSlot({
        claimId: claim.id, role: 'builder', strategy: strategies[0], fingerprint: sha256({ baseSha, probesDigest }), maxAttempts: maxDispatches,
      });
      if (!slot.allowed) return { claim, kind: 'parked' };

      if (claim.state === 'ARMED') store.transitionClaim(claim.id, 'RACING');
      summary.executed.push({ id: claim.id, tier: plan.tier, kCandidates: plan.kCandidates });

      const failureWitness = failureWitnessMap.get(claim.id) ?? claim.lastFailureSummary ?? '';
      // Packs are read from the commit the builders are checked out at, never from a dirty working tree.
      const packOptions = { ...config.packOptions };
      const fixtureLines = (hooks.discoverTestFixtures ?? debtMod.discoverTestFixtures)?.(repoDir, claim.scope ?? [], { commitSha: baseSha }) ?? [];
      // Preserve the v3.5 enumerable options when no fixtures were discovered.
      Object.defineProperty(packOptions, 'fixtureLines', { value: fixtureLines, enumerable: fixtureLines.length > 0 });
      if (typeof compileSeamMapFn === 'function') {
        baseGraph ??= graphMod.scanCommitGraph(repoDir, baseSha);
        const seamResult = compileSeamMapFn(baseGraph, claim.scope ?? []);
        packOptions.seamLines = seamResult?.lines ?? [];
      }
      const packArgs = { store, repoDir, claim, baseSha, options: packOptions };
      const builderPack = compileContextPackFn({ ...packArgs, role: 'builder', failureWitness: failureWitness || null });

      // Launch K builders AND (when risk-priced) 1 cross-vendor Blind Prober concurrently!
      const builderPromises = strategies.map(async (strategy, idx) => {
        const spec = runner.selectBuilderSpec(plan.modelTier, idx);
        const wt = workPool.acquire(`${claim.id}-w${idx}`, baseSha);
        try {
          // One ledger row per call, written before it: if the call dies (or this process does), it
          // was still billed and its usage is unknown, not zero. The report below fills the row in.
          const attemptId = `${claim.id}:${strategy}:${idx}:e${slot.epoch}a${slot.attempts}`;
          store.recordTokenUsage({ claimId: claim.id, role: 'builder', vendor: spec?.vendor ?? 'unknown', model: spec?.model ?? 'unknown', tokens: null, attemptId });
          const runRes = await runner.runBuilder({
            claim,
            strategy,
            modelTier: plan.modelTier,
            candidateIndex: idx,
            wtDir: wt.wtDir,
            contextPack: builderPack,
            failureWitness,
          });
          store.recordTokenUsage({
            claimId: claim.id,
            role: 'builder',
            vendor: runRes.vendor,
            model: runRes.model,
            tokens: runRes.tokensUsed,
            cacheHitTokens: runRes.cacheHitTokens,
            durationMs: runRes.durationMs,
            attemptId,
          });
          const diff = workPool.extractDiff({ ...wt, claim }, { claim });
          if (!diff.changed) {
            // An agent that died without touching anything is an outage, not an answer.
            if (Number.isInteger(runRes.exitCode) && runRes.exitCode !== 0) throw new Error(`Agent exited ${runRes.exitCode} without a diff`);
            return null;
          }
          return {
            ...store.putChange({
              id: `chg-${claim.id}-${Date.now()}-${idx}`,
              claimId: claim.id,
              strategy,
              baseCommit: diff.baseCommit,
              headCommit: diff.headCommit,
              diffSha256: diff.diffSha256,
              diffLinesAdded: diff.diffLinesAdded,
              diffLinesDeleted: diff.diffLinesDeleted,
              publicSymbolsDelta: diff.publicSymbolsDelta,
              reads: runRes.reads ?? claim.scope,
              writes: diff.writes,
              model: runRes.model,
              vendor: runRes.vendor,
              tokensUsed: runRes.tokensUsed ?? 0,
              durationMs: runRes.durationMs,
            }),
            newDependenciesDelta: diff.newDependenciesDelta ?? 0,
          };
        } finally {
          workPool.release(wt);
        }
      });

      // The prober pack is only compiled for claims that are priced for a prober, and a blind prober
      // sees the claim, the base and the probes only: what it said about exactly those is not bought twice.
      const proberPromise = plan.runBlindProber
        ? (async () => {
            const memoKey = { claimId: claim.id, baseSha, probesDigest };
            const memo = store.getProberCache(memoKey);
            if (memo) return { ...memo, cached: true };
            const excludedVendors = [...new Set(strategies.map((_, idx) => runner.selectBuilderSpec(plan.modelTier, idx)?.vendor).filter(Boolean))];
            const out = await runner.runBlindProber({
              claim,
              primaryVendor: excludedVendors[0],
              excludedVendors,
              baseSha,
              repoDir,
              contextPack: compileContextPackFn({ ...packArgs, role: 'prober' }),
            });
            if (out && !out.skipped) store.putProberCache({ ...memoKey, result: { vendor: out.vendor, model: out.model, challenges: out.challenges ?? [] } });
            return out;
          })()
        : Promise.resolve(null);

      // allSettled: one builder timing out must not discard a sibling that finished.
      const [builderResults, proberResult] = await Promise.all([Promise.allSettled(builderPromises), Promise.allSettled([proberPromise])]);
      const produced = builderResults.filter((r) => r.status === 'fulfilled' && r.value).map((r) => r.value);
      // Boundaries are certain: a candidate that crosses a write fence is not a candidate, green or not.
      const crossedBy = new Map(produced.map((cand) => [cand, checkWriteFencesFn(store, claim, cand.writes ?? [])]));
      const candidates = produced.filter((cand) => crossedBy.get(cand).length === 0);
      if (produced.length > 0 && candidates.length === 0) {
        const crossed = [...crossedBy.values()].flat();
        return { claim, kind: 'fail', evaluation: null, witness: { summary: crossed.map(describeFenceViolationFn).join('\n'), witnessPath: null } };
      }
      const builderErrors = builderResults.filter((r) => r.status === 'rejected').map((r) => String(r.reason?.message ?? r.reason));
      const proberOut = proberResult[0].status === 'fulfilled' ? proberResult[0].value : null;

      if (proberOut && !proberOut.skipped && !proberOut.cached) {
        store.recordTokenUsage({
          claimId: claim.id,
          role: 'prober',
          vendor: proberOut.vendor,
          model: proberOut.model,
          tokens: proberOut.tokensUsed,
          cacheHitTokens: proberOut.cacheHitTokens,
          durationMs: proberOut.durationMs,
        });
      }

      if (candidates.length === 0) {
        if (builderErrors.length === builderResults.length) return { claim, kind: 'infra', detail: builderErrors.join('; ') };
        if (isCleanupClaim(claim)) return { claim, kind: 'fail', witness: { summary: 'Cleanup requires a non-empty diff', witnessPath: null } };
        // A builder that changed nothing may simply be right: the claim can already be green.
        const standing = evaluateClaimProbesFn ? await observe(store.getClaim(claim.id), baseSha) : { passed: false };
        if (standing.passed === true) return { claim, kind: 'satisfied' };
        if (isUnknown(standing)) return { claim, kind: 'infra', detail: 'probe outcome UNKNOWN' };
        return { claim, kind: 'fail', evaluation: standing, witness: { summary: 'Builder produced no diff and the probes are still red', witnessPath: null } };
      }

      // Adjudicate blind challenges against EVERY candidate (zero prose veto!). A red probe binds only
      // with a green witness: green on the base, or green on a sibling candidate that itself satisfies
      // the claim. Without one, nothing shows the probe can pass at all, and it stays a note.
      if (proberOut?.challenges?.length > 0 && adjudicateChallengeFn) {
        const asked = store.getClaim(claim.id);
        const satisfying = [];
        for (const cand of candidates) {
          if (candidates.length > 1 && evaluateClaimProbesFn && (await observe(asked, cand.headCommit)).passed === true) satisfying.push(cand);
        }
        for (const chal of proberOut.challenges) {
          const challenge = { ...chal, claimId: claim.id, proberVendor: proberOut.vendor, proberModel: proberOut.model };
          if (!challenge.pillar) {
            const priorRecorded = store.listChallenges(claim.id).find((c) => c.id === challenge.id);
            if (priorRecorded?.disposition === 'BLOCK' || priorRecorded?.disposition === 'CONTESTED') continue;
          }
          let witnessedProbeId = null;
          let adjudicated = false;
          for (const cand of candidates) {
            const candChallenge = challenge.pillar
              ? { ...challenge, id: `${challenge.id}@${cand.headCommit.slice(0, 8)}` }
              : challenge;
            if (challenge.pillar) {
              const priorCand = store.listChallenges(claim.id).find((c) => c.id === candChallenge.id);
              if (priorCand?.disposition === 'BLOCK' || priorCand?.disposition === 'CONTESTED') continue;
            }
            const siblingCandidateShas = (challenge.pillar ? candidates : satisfying).filter((other) => other !== cand).map((other) => other.headCommit);
            const adj = await adjudicateChallengeFn({
              store,
              repoDir,
              candidateSha: cand.headCommit,
              baseSha,
              siblingCandidateShas,
              challenge: candChallenge,
              requireGreenWitness: true,
            });
            adjudicated = true;
            if (adj.disposition !== 'BLOCK') continue;
            const probeId = adj.probeId ?? chal.probe?.id;
            let witnessed = adj.greenWitness;
            if (witnessed === undefined) {
              // An adjudicator that predates green witnesses reports the base only; look for one here.
              witnessed = adj.basePassed === true;
              const probe = probeId ? store.getProbe(probeId) : null;
              for (const sha of siblingCandidateShas) {
                if (witnessed || !probe || !evaluateProbeFn) break;
                witnessed = (await evaluateProbeFn({ store, repoDir, commitSha: sha, probe })).receipt.passed === true;
              }
            }
            if (witnessed && probeId) witnessedProbeId = probeId;
          }
          if (witnessedProbeId) {
            const cur = store.getClaim(claim.id);
            if (!cur.requiredProbeIds.includes(witnessedProbeId)) {
              store.putClaim({ ...cur, requiredProbeIds: [...cur.requiredProbeIds, witnessedProbeId] });
            }
          }
          // One record per executable probe challenge: BLOCK only if it was witnessed on some candidate, else a NOTE.
          // Pillar challenges are already adjudicated and recorded with their authoritative BLOCK/CONTESTED/NOTE disposition.
          if (adjudicated) {
            try {
              const recorded = store.listChallenges(claim.id).find((c) => c.id === challenge.id);
              if (recorded && !recorded.pillar) {
                const wanted = witnessedProbeId ? 'BLOCK' : (recorded.disposition === 'DEDUP' ? 'DEDUP' : 'NOTE');
                if (recorded.disposition !== wanted) store.putChallenge(recorded, wanted);
              }
            } catch {
              // an unparseable challenge was already recorded as a NOTE by the adjudicator
            }
          }
        }
      }

      // Kernel-only observation of all candidates (visible + holdout probes)
      const refreshedClaim = store.getClaim(claim.id);
      if (refreshedClaim.state === 'CONTESTED') return { claim: refreshedClaim, kind: 'pillar-contested' };
      const pillarBlockedShas = new Set(
        store.listChallenges(claim.id)
          .filter((x) => x.pillar && (x.disposition === 'BLOCK' || x.disposition === 'CONTESTED') && x.candidateSha)
          .map((x) => x.candidateSha),
      );
      const evalMap = new Map();
      for (const cand of candidates) {
        const ev = evaluateClaimProbesFn ? await observe(refreshedClaim, cand.headCommit) : { passed: true, receipts: [] };
        const blocked = pillarBlockedShas.has(cand.headCommit);
        evalMap.set(cand.id, { ...ev, ...(blocked ? { passed: false, pillarBlocked: true } : {}) });
      }

      // T2 arena: when more than one candidate is green, the one whose code the probes pin down best wins.
      const passing = candidates.filter((cand) => evalMap.get(cand.id).passed === true);
      if (plan.runConeMutation && passing.length > 1 && config.enableConeMutation !== false) {
        try {
          const rates = await measureArenaKillRates({
            repoDir,
            store,
            claim: refreshedClaim,
            candidates: passing,
            maxMutants: config.maxMutants ?? 8,
            runShellCommandFn: hooks.runShellCommand,
          });
          for (const [candId, killRate] of rates) evalMap.get(candId).mutationKillRate = killRate;
          if (rates.size > 0) summary.arena.push({ claimId: claim.id, mutationKillRates: Object.fromEntries(rates) });
        } catch {
          // Measuring is optional: a failed measurement leaves the cheaper tie-breaks in charge.
        }
      }

      if (config.enableConeMutation !== false && passing.length > 1) for (const candidate of passing) {
        evalMap.get(candidate.id).entropyGate ??= debtMod.evaluateEntropyGate(repoDir, {
          baseSha: candidate.baseCommit, headSha: candidate.headCommit, claim: refreshedClaim, stateDir: store.rootDir,
        });
      }
      const { winner } = selectWinningCandidate(candidates, evalMap);
      if (winner) return { claim: refreshedClaim, kind: 'winner', winner };
      const evaluations = candidates.map((cand) => evalMap.get(cand.id));
      if (priorFailures > 0 && evaluateClaimProbesFn) {
        // A repair that turned a probe green which was red on its base moved forward, once per probe.
        const redOnBase = new Set(failedIdsOf(await observe(refreshedClaim, baseSha)));
        const nowGreen = evaluations.flatMap((ev) => ev.receipts ?? []).filter((r) => r?.passed === true && redOnBase.has(r.probeId));
        for (const probeId of new Set(nowGreen.map((r) => r.probeId))) {
          store.advanceDispatchEpoch({ claimId: claim.id, milestone: `green:${probeId}`, reason: 'progress' });
        }
      }
      if (candidates.some((cand) => evalMap.get(cand.id)?.pillarBlocked)) {
        return { claim: refreshedClaim, kind: 'pillar-blocked' };
      }
      if (evaluations.every(isUnknown)) return { claim: refreshedClaim, kind: 'infra', detail: 'probe outcome UNKNOWN' };
      // Repair against the candidate that came closest.
      const closest = evaluations.filter((ev) => !isUnknown(ev)).sort((a, b) => failedIdsOf(a).length - failedIdsOf(b).length)[0];
      return { claim: refreshedClaim, kind: 'fail', evaluation: closest, witness: describeFailure(store, closest) };
    });

    const settled = await Promise.allSettled(claimJobs);
    const outcomes = settled.map((result, index) => (result.status === 'fulfilled'
      ? result.value
      : { claim: selected[index].claim, kind: 'infra', detail: String(result.reason?.message ?? result.reason) }));

    // A retry that is nobody's fault costs no budget. It is not unlimited either: the next dispatch
    // has to get a slot, and those only come back with progress.
    const freeRetry = (claim, cause, bucket, patch = {}) => {
      const latest = store.getClaim(claim.id);
      // A repair attempt stays a repair attempt; anything else goes back to ARMED.
      store.transitionClaim(claim.id, latest.state === 'REPAIR' ? 'REPAIR' : 'ARMED', patch, { spendBudget: false, cause });
      if (cause === 'rebase') rebased(claim.id);
      bucket.push(claim.id);
    };

    // The candidate head, its journal row and the claim's PROVEN state move in one transaction, so a
    // crash cannot leave an admitted change whose claim would be dispatched again. `onAdmitTx` is
    // offered to a train that runs it itself; either way it runs once, with the head.
    const admitProven = async (claim, change, trunkChanges) => {
      let brokenSibling = null;
      const verifySeams = async commitSha => {
        if (typeof detectCrossChangeSeamsFn !== 'function') return true;
        const pending = new Map(trunkChanges.map(c => [c.id, c]));
        for (const row of store.listAdmissions({ unpromotedOnly: true })) {
          pending.set(row.changeId, store.getChange(row.changeId) ?? {
            claimId: row.claimId, baseCommit: row.baseSha, headCommit: row.integratedSha,
          });
        }
        for (const sibling of pending.values()) {
          if (!await crossedSeams(repoDir, change, sibling, detectCrossChangeSeamsFn)) continue;
          const other = store.getClaim(sibling.claimId);
          if (!other || (await observe(other, commitSha)).passed !== true) {
            brokenSibling = sibling.claimId;
            return false;
          }
        }
        return true;
      };
      // The train skips verifyRebasedFn on a fast-forward. The builder's head is
      // already the exact trial tree in that case, even with earlier admissions pending.
      const fastForward = store.getFrontier().candidateHead === change.baseCommit;
      if (fastForward && !(await verifySeams(change.headCommit))) {
        return { admitted: false, reason: 'seam-regression', brokenSibling };
      }
      let proven = false;
      const onAdmitTx = () => {
        if (proven) return;
        const { state } = store.getClaim(claim.id);
        if (ISOLATED_CLAIM_STATES.has(state)) throw new Error(`claim is ${state}: its candidate is not admitted`);
        store.transitionClaim(claim.id, 'PROVEN');
        proven = true;
      };
      const setCandidateHead = (sha, expected) => store.tx(() => {
        const head = store.setCandidateHead(sha, expected);
        onAdmitTx();
        return head;
      });
      const adm = await admitToCandidateTrainFn({
        store: { ...store, setCandidateHead },
        repoDir,
        change,
        trunkChanges,
        entropyGateFn: hooks.entropyGateFn ?? hooks.evaluateEntropyGate,
        // Every real merge is observed on the merged tree before it becomes the candidate head.
        alwaysVerifyMerge: true,
        recordJournal: true,
        onAdmitTx,
        // Fences are judged again on what the merge really adds to the candidate head: a candidate's
        // own write set is what its builder's worktree reported, not what git integrated.
        policyCheck: ({ writes }) => checkWriteFencesFn(store, store.getClaim(claim.id), writes),
        verifyRebasedFn: async ({ commitSha }) => {
          if (evaluateClaimProbesFn && (await observe(claim, commitSha)).passed !== true) return false;
          if (fastForward && commitSha === change.headCommit) return true;
          return verifySeams(commitSha);
        },
      });
      if (brokenSibling) return { admitted: false, reason: 'seam-regression', brokenSibling };
      if (adm.admitted) {
        onAdmitTx();
        if (adm.zeroRetest) store.recordZeroRetest?.();
      }
      return adm;
    };

    // Only a red probe spends the single dispute budget (1 -> 0 -> QUARANTINE).
    const disputeFailure = (claim, evaluation, witness) => {
      const latest = store.getClaim(claim.id);
      const patch = { lastFailureSummary: witness.summary, lastWitnessPath: witness.witnessPath };
      if (latest.repairBudgetRemaining > 0) {
        store.transitionClaim(claim.id, 'REPAIR', patch);
        failureWitnessMap.set(claim.id, witness.summary);
        summary.repairScheduled.push(claim.id);
        return;
      }
      // The repair is spent. If everything the claim itself asked for is green and only witnessed
      // challenge probes are red, the requirement and the old behavior disagree: that is a ruling for
      // the coordinator, not a defect to quarantine.
      const witnessed = store.listChallenges(claim.id).filter((c) => c.disposition === 'BLOCK' && c.probe?.id);
      const witnessedIds = new Set(witnessed.map((c) => c.probe.id));
      const failedIds = failedIdsOf(evaluation);
      if (failedIds.length > 0 && failedIds.every((id) => witnessedIds.has(id))) {
        store.tx(() => {
          store.transitionClaim(claim.id, 'CONTESTED', patch);
          for (const c of witnessed.filter((c) => failedIds.includes(c.probe.id))) store.putChallenge(c, 'CONTESTED');
        });
        summary.contested.push(claim.id);
        return;
      }
      store.transitionClaim(claim.id, 'QUARANTINE', patch);
      summary.quarantined.push(claim.id);
    };

    // Phase 4: Serialized Train Admission + Monotonic Dispute Transition. Winners are admitted first, so
    // a claim that failed on the old base is judged against everything this tick actually achieved.
    const trunkChanges = [];
    for (const outcome of [...outcomes.filter((o) => o.kind === 'winner'), ...outcomes.filter((o) => o.kind !== 'winner')]) {
      const { claim } = outcome;
      const { lease } = selected.find((entry) => entry.claim.id === claim.id);
      try {
        // Fencing: if the lease lapsed and someone else took the claim, this result is void.
        if (!holdsLease(lease)) continue;

        if (outcome.kind === 'parked') {
          run.parked.add(claim.id);
          summary.parked.push(claim.id);
        } else if (ISOLATED_CLAIM_STATES.has(store.getClaim(claim.id)?.state)) {
          // Quarantined or retired while its builders ran: whatever they produced is not admitted.
        } else if (outcome.kind === 'winner') {
          const { winner } = outcome;
          const adm = await admitProven(claim, winner, trunkChanges);
          if (adm.admitted) {
            trunkChanges.push(store.getChange(winner.id) ?? winner);
            newlyAdmittedChanges.push(winner);
            summary.proven.push(claim.id);
            failureWitnessMap.delete(claim.id);
            if (config.eagerCollateralSweep !== false && sweepCollateralFixesFn && evaluateProbeFn) {
              const sweep = await sweepCollateralFixesFn({
                store: held.size ? { ...store, listClaims: opts => store.listClaims(opts).filter(released) } : store,
                repoDir,
                candidateSha: adm.newCandidateHead ?? winner.headCommit,
                primaryClaimId: claim.id,
                changeId: winner.id,
                evaluateProbeFn,
                // A saving is priced at what the fixing call measurably cost, never at a guess.
                estimatedTokensPerClaim: winner.tokensUsed ?? 0,
              });
              summary.collateralSaved.push(...(sweep.satisfiedClaimIds ?? []));
              // A sibling observed red on the new head was never a symptom of this fix: it leaves the
              // cluster. One whose probes could not answer (UNKNOWN, a timeout) is not refuted by
              // that: it stays, and is checked again before anything is dispatched for it.
              for (const id of sweep.refutedClaimIds ?? []) {
                const sibling = store.getClaim(id);
                if (!sibling || sibling.id === claim.id || !['OPEN', 'ARMED'].includes(sibling.state)) continue;
                if (sibling.rootCauseCluster !== claim.rootCauseCluster) continue;
                store.putClaim({ ...sibling, rootCauseCluster: null });
                summary.clusterRefuted.push(id);
              }
              summary.clusterDeferred.push(...(sweep.unknownClaimIds ?? []));
            }
          } else if (adm.reason === 'seam-regression') {
            const message = `Cross-change seam: claim ${adm.brokenSibling} did not pass on the integrated tree`;
            freeRetry(claim, 'rebase', summary.rebaseRetried, { lastFailureSummary: message, lastWitnessPath: null });
            failureWitnessMap.set(claim.id, message);
          } else if (adm.reason === 'write-conflict') {
            // Git could not merge it onto the moved head: rebuild on the new head, at no cost.
            freeRetry(claim, 'rebase', summary.rebaseRetried);
          } else if (adm.reason === 'fence-violation' || adm.reason === 'contract-drift') {
            const drift = adm.reason === 'contract-drift';
            const describe = drift ? describeContractDrift : describeFenceViolationFn;
            const fallback = drift ? 'Contract drift on the candidate head' : 'The change crosses a write fence once merged onto the candidate head';
            const witness = { summary: (adm.violations ?? []).map(describe).join('\n') || fallback, witnessPath: null };
            (drift ? summary.contractRefused : summary.fenceRefused).push(claim.id);
            if (adm.mergeOnly) {
              // Its own range crosses nothing; only the merge onto the moved head does. That is a
              // rebase, not a red probe: rebuild on the new head, told where the boundary is.
              freeRetry(claim, 'rebase', summary.rebaseRetried, { lastFailureSummary: witness.summary, lastWitnessPath: null });
              failureWitnessMap.set(claim.id, witness.summary);
            } else {
              disputeFailure(claim, null, witness);
            }
          } else {
            const detail = adm.detail || adm.violations?.map(v => v.detail).join('\n')
              || (adm.reason === 'verification-failed' ? 'The change is green on its own base but red once merged onto the candidate head' : adm.reason);
            disputeFailure(claim, null, { summary: detail, witnessPath: null });
          }
        } else if (outcome.kind === 'satisfied') {
          store.transitionClaim(claim.id, 'PROVEN');
          summary.proven.push(claim.id);
        } else if (outcome.kind === 'pillar-contested') {
          summary.contested.push(claim.id);
        } else if (outcome.kind === 'pillar-blocked') {
          const cur = store.getClaim(claim.id);
          if (cur?.lastFailureSummary) failureWitnessMap.set(claim.id, cur.lastFailureSummary);
          summary.repairScheduled.push(claim.id);
        } else if (outcome.kind === 'infra') {
          freeRetry(claim, 'infra', summary.infraRetried);
        } else {
          // Check before blame: a change admitted a moment ago may already have made this claim green.
          const head = store.getFrontier().candidateHead;
          const savedBy = newlyAdmittedChanges.at(-1);
          if (!isCleanupClaim(claim) && savedBy && head && head !== baseSha && evaluateClaimProbesFn && (await observe(store.getClaim(claim.id), head)).passed === true) {
            store.tx(() => {
              store.transitionClaim(claim.id, 'PROVEN');
              store.recordDuplicateSaved(claim.id, savedBy.id, savedBy.tokensUsed ?? 0);
            });
            summary.proven.push(claim.id);
            summary.collateralSaved.push(claim.id);
            failureWitnessMap.delete(claim.id);
          } else {
            disputeFailure(claim, outcome.evaluation, outcome.witness);
          }
        }
      } catch (err) {
        // e.g. a concurrent admission moved the candidate head under this one: retry on the next tick.
        try { freeRetry(claim, 'infra', summary.infraRetried); } catch { /* the claim was moved on by someone else */ }
        summary.errors = [...(summary.errors ?? []), `${claim.id}: ${err.message}`];
      } finally {
        releaseLease(lease);
      }
    }
  } finally {
    // Nothing this tick still holds a claim, whatever happened above.
    for (const { lease } of selected) releaseLease(lease);
  }

  /**
   * What a promotion has to keep true: every standing obligation, not only the claims of the changes
   * being promoted. A change can be green for its own claim and break one that landed long ago.
   * Only a verdict that got worse is the train's doing: what the verified head already fails, or
   * cannot answer, is older than the batch. UNKNOWN is never red: nobody is blamed and no budget is
   * spent for it; the promotion waits (cause: infra) and the journal keeps everything.
   * `decisionClaims` are the held decisions of the ratchet (see heldDecisionClaims): they were just
   * observed green on the verified head, so a red one is a regression by the batch, whoever cites it.
   */
  const standingVerifier = (pending, decisionClaims = []) => {
    const session = hooks.createCertificationSession?.();
    const standing = [
      ...store.listClaims({ states: STANDING_STATES }).filter((claim) => claim.requiredProbeIds.length > 0),
      ...decisionClaims,
    ];
    const decisions = new Map(decisionClaims.map((claim) => [claim.id, claim]));
    const subjectOf = (claimId) => (decisions.has(claimId)
      ? `decision ${decisions.get(claimId).decisionId} [${decisions.get(claimId).sourceWordId ?? 'no-source-word'}]`
      : `claim ${claimId}`);
    const pendingClaims = new Set(pending.map((ch) => ch.claimId));
    const pendingChangeIds = new Set(pending.map((ch) => ch.id));
    const provenBy = new Map(store.listSavings().map((saving) => [saving.claimId, saving.savedByChangeId]));
    const { verifiedHead } = store.getFrontier();
    // claim id -> its verdict on the verified head, observed at most once
    const baseline = new Map(decisionClaims.map((claim) => [claim.id, 'PASS']));
    const brokenBy = new Map(); // change id -> the standing failure seen in the last red trial it was part of
    const defer = (sha, claimIds) => {
      store.appendEvent('promotion.deferred', { commitSha: sha, claimIds, cause: 'infra', spendBudget: false });
      throw new Error(`Promotion deferred (infra): UNKNOWN on ${String(sha).slice(0, 10)}${claimIds.length > 0 ? ` for ${claimIds.join(', ')}` : ''}`);
    };
    const verify = async (batch, sha, ctx = {}) => {
      if (hooks.certifyStanding) {
        const isPrefix = batch.length < pending.length;
        const res = await hooks.certifyStanding({
          session,
          store,
          repoDir,
          commitSha: sha,
          claims: standing,
          changes: batch,
          pendingChanges: pending,
          includedChangeIds: isPrefix ? batch.map((ch) => ch.id) : null,
          preferClaimIds: ctx.preferClaimIds ?? null,
          failFast: Boolean(ctx.failFast ?? isPrefix),
          jobs,
        });
        const verdict = typeof res === 'boolean' ? (res ? 'PASS' : 'FAIL') : res?.verdict ?? verdictOf(res);
        if (verdict === 'UNKNOWN') defer(sha, res?.unknownClaimIds ?? []);
        if (verdict !== 'PASS' && typeof res === 'object' && res !== null) {
          let realFailure = null;
          for (const cid of res.failedClaimIds ?? []) {
            const cl = store.getClaim(cid);
            if (cl && cl.state !== 'PROVEN' && evaluateClaimProbesFn && verifiedHead) {
              if (!baseline.has(cid)) baseline.set(cid, verdictOf(await observe(cl, verifiedHead)));
              if (baseline.get(cid) !== 'PASS') continue;
            }
            const receipts = res.receiptsByClaim?.[cid] ?? [];
            const failedProbeIds = receipts.filter((r) => !r.passed).map((r) => r.probeId);
            realFailure ??= { claimId: cid, subject: subjectOf(cid), ...describeFailure(store, { receipts, failedProbeIds }) };
          }
          if (!realFailure && (res.failedClaimIds?.length ?? 0) > 0 && !res.globalReceipt) return true;
          if (realFailure) {
            for (const change of batch) brokenBy.set(change.id, realFailure);
          }
        }
        return verdict === 'PASS';
      }
      if (!evaluateClaimProbesFn) return true;
      const batchClaims = new Set(batch.map((ch) => ch.claimId));
      const batchChanges = new Set(batch.map((ch) => ch.id));
      // A PROVEN claim is owed only by a trial that contains the change that proved it.
      const owed = standing.filter((claim) => claim.state !== 'PROVEN' || !(
        (pendingClaims.has(claim.id) && !batchClaims.has(claim.id))
        || (pendingChangeIds.has(provenBy.get(claim.id)) && !batchChanges.has(provenBy.get(claim.id)))));
      let red = null;
      const unknown = [];
      await mapLimit(owed, jobs, async (claim) => {
        if (red) return;
        const ev = await observe(claim, sha);
        const verdict = verdictOf(ev);
        if (verdict === 'PASS') return;
        if (claim.state !== 'PROVEN') {
          if (!baseline.has(claim.id)) baseline.set(claim.id, verifiedHead ? verdictOf(await observe(claim, verifiedHead)) : 'PASS');
          if (baseline.get(claim.id) !== 'PASS') return;
        }
        if (verdict === 'UNKNOWN') unknown.push(claim.id);
        else red ??= { claimId: claim.id, subject: subjectOf(claim.id), ...describeFailure(store, ev) };
      });
      if (red) {
        for (const change of batch) brokenBy.set(change.id, red);
        return false;
      }
      if (unknown.length > 0) defer(sha, unknown);
      return true;
    };
    return Object.assign(verify, { brokenBy, decisionIdOf: (claimId) => decisions.get(claimId)?.decisionId ?? null });
  };

  /**
   * The decision ratchet, the one `promote` applies: a live decision whose probes are green on the
   * verified head is owed by every later promotion, cited by a claim or not. Each such probe is
   * observed there once; only a PASS makes its decision a standing obligation (what the verified
   * head already fails, or cannot answer, is not this batch's doing).
   */
  const heldDecisionClaims = async () => {
    const { verifiedHead } = store.getFrontier();
    if (!verifiedHead || !evaluateClaimProbesFn || typeof store.listDecisions !== 'function') return [];
    const probeIds = [...new Set(buildStandingDecisionClaimsFn(store).flatMap((claim) => claim.requiredProbeIds))];
    if (probeIds.length === 0) return [];
    const verdicts = await mapLimit(probeIds, jobs, async (id) => verdictOf(
      await observe({ id: `decision-probe:${id}`, state: 'LANDED', requiredProbeIds: [id] }, verifiedHead)));
    return buildStandingDecisionClaimsFn(store, new Map(probeIds.map((id, index) => [id, verdicts[index]])));
  };

  // Phase 5: Advance Verified Frontier. The admissions journal, not this tick's memory, says what is
  // pending, so admissions stranded by an earlier crash are promoted too.
  const journal = store.listAdmissions({ unpromotedOnly: true });
  const journaled = journal.map((row) => store.getChange(row.changeId)).filter(Boolean);
  const pendingChanges = journaled.length === journal.length && journaled.length > 0 ? journaled : newlyAdmittedChanges;
  if (pendingChanges.length > 0) {
    try {
      const batchVerifierFn = config.batchVerifierFn ?? standingVerifier(
        partitionContestedChanges(store, pendingChanges).eligibleChanges, await heldDecisionClaims(),
      );
      const adv = await advanceVerifiedTrainFn({
        store,
        repoDir,
        pendingChanges,
        isolationMode: config.isolationMode ?? 'ddmin',
        // Evicted changes leave the candidate head too, so the next builder starts from a clean base.
        syncCandidate: pendingChanges === journaled,
        batchVerifierFn,
      });
      summary.promotedToVerified.push(...(adv.promotedIds ?? []));
      summary.quarantined.push(...(adv.quarantinedIds ?? []).map((changeId) => store.getChange(changeId)?.claimId ?? changeId));
      // A change evicted for breaking someone else's claim is green on its own probes: its repair
      // (or, once quarantined, its owner) has to be told what it broke, or the same thing is built again.
      for (const changeId of (adv.conflicts ?? []).filter((c) => c.reason === 'verification-failed').flatMap((c) => c.changeIds)) {
        const broke = batchVerifierFn.brokenBy?.get(changeId);
        const regressed = broke ? batchVerifierFn.decisionIdOf?.(broke.claimId) : null;
        if (regressed && !summary.regressedDecisions.includes(regressed)) summary.regressedDecisions.push(regressed);
        const claimId = store.getChange(changeId)?.claimId;
        const claim = broke && claimId ? store.getClaim(claimId) : null;
        if (!['REPAIR', 'QUARANTINE'].includes(claim?.state)) continue;
        const patch = { lastFailureSummary: `Promotion rejected: with this change ${broke.subject ?? `claim ${broke.claimId}`} is red. ${broke.summary}`, lastWitnessPath: broke.witnessPath };
        store.transitionClaim(claim.id, claim.state, patch, { spendBudget: false, cause: 'standing-regression' });
        if (claim.state === 'REPAIR') failureWitnessMap.set(claim.id, patch.lastFailureSummary);
      }
      for (const changeId of adv.deferredRebaseIds ?? []) {
        // Handed back for a rebase, free of charge; its next dispatch still has to get a slot.
        const claimId = store.getChange(changeId)?.claimId;
        summary.deferredRebase.push(claimId ?? changeId);
        if (claimId) rebased(claimId);
      }
    } catch (err) {
      // The journal still holds everything; the next tick promotes again.
      summary.promotionError = err.message;
    }
  }

  // Claims proven without a change of their own (collateral fixes, already-green no-diff runs) land
  // once they are observed green on the verified head itself.
  const frontier = store.getFrontier();
  if (evaluateClaimProbesFn && frontier.verifiedHead) {
    const stillPending = new Set(store.listAdmissions({ unpromotedOnly: true }).map((row) => row.claimId));
    for (const pc of store.listClaims({ state: 'PROVEN' })) {
      if (isCleanupClaim(pc) || stillPending.has(pc.id)) continue;
      const ok = await observe(pc, frontier.verifiedHead);
      if (ok.passed) {
        store.transitionClaim(pc.id, 'LANDED');
        summary.promotedToVerified.push(pc.id);
      } else if (!isUnknown(ok) && frontier.candidateHead === frontier.verifiedHead) {
        // Its proof left the train with an evicted change: back to work, at no cost.
        store.transitionClaim(pc.id, 'ARMED', {}, { spendBudget: false, cause: 'rebase' });
        rebased(pc.id);
        summary.deferredRebase.push(pc.id);
      }
    }
  }

  summary.progress = summary.reaped.length + summary.mooted.length + summary.satisfiedBeforeDispatch.length
    + summary.executed.length + summary.promotedToVerified.length > 0;
  return summary;
}

export async function runUntilIdle({ store, repoDir, runner, workPool, hooks = {}, config = {}, maxTicks = 20 }) {
  const ticks = [];
  const runState = { parked: new Set(), redAt: new Map() };
  const mergedConfig = { ...config, failureWitnessMap: config.failureWitnessMap ?? new Map(), runState };

  for (let i = 0; i < maxTicks; i++) {
    // A crashed run leaves claims RACING; they are work for the next tick to recover, not an idle store.
    const active = store.listClaims().filter((c) => ['OPEN', 'ARMED', 'REPAIR', 'RACING'].includes(c.state) && !runState.parked.has(c.id));
    if (active.length === 0 && store.listAdmissions({ unpromotedOnly: true }).length === 0) break;
    const t = await runKernelTick({ store, repoDir, runner, workPool, hooks, config: mergedConfig });
    ticks.push(t);
    if (!t.progress) break;
  }

  const snapshot = store.statusSnapshot();
  // What the loop left ARMED without ever starting it, and why: said, never silently skipped.
  const waiting = [...store.listClaims({ state: 'REPAIR' }), ...store.listClaims({ state: 'ARMED' })];
  const holds = intentBlocks(store, repoDir, config, runState);
  const blocked = [...new Map([...prerequisiteBlocks(store, waiting), ...holds])].map(([claimId, block]) => ({ claimId, ...block }));
  if (blocked.length > 0) snapshot.prerequisiteBlocked = blocked;
  return { ticks, snapshot };
}

export const UNFINISHED = ['OPEN', 'ARMED', 'RACING', 'REPAIR', 'PROVEN'];
const ticketStem = (claimId) => {
  const raw = String(claimId);
  return /^[A-Za-z0-9.-]+$/.test(raw) ? raw : `${raw.replace(/[^\w.-]/g, '_')}-${sha256(raw).slice(0, 8)}`;
};
const ticketFile = (stateDir, claimId) => path.join(stateDir, 'dispatch', `${ticketStem(claimId)}.json`);
function removeTicketFiles(stateDir, claimId, ticket = null) {
  const stem = ticketStem(claimId);
  const dir = path.join(stateDir, 'dispatch');
  if (ticket?.packFile) fs.rmSync(ticket.packFile, { force: true });
  for (const ext of ['json', 'builder.md', 'prober.md']) fs.rmSync(path.join(dir, stem + '.' + ext), { force: true });
}
function readTicket(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
function isDispatchedWorktreeDirty(wtDir) {
  try {
    return git(wtDir, ['status', '--porcelain', '-z']).split('\0').some(row => row && row !== '?? ' + manifestName);
  } catch { return true; }
}
export function reapTickets(store, repoDir, stateDir, { forcePrune = false, refreshClaimId = null } = {}) {
  const dir = path.join(stateDir, 'dispatch');
  if (refreshClaimId) {
    const t = readTicket(ticketFile(stateDir, refreshClaimId));
    const cl = store.getClaim(refreshClaimId);
    if (cl && t?.wtDir && fs.existsSync(t.wtDir) && (t.role ?? 'builder') === 'builder') {
      const base = t.baseSha ?? resolveHeadSha(repoDir, store);
      const pack = compileContextPack({ store, repoDir, claim: cl, role: 'builder', baseSha: base, tokenBudget: 3000 });
      if (t.packFile) fs.writeFileSync(t.packFile, pack.stablePrefix + '\n---\n' + pack.dynamicTask);
      writeSelfcheckManifest(t.wtDir, { claim: cl, visibleProbes: pack.visibleProbes, stateDir, repoDir });
    }
  }
  const protectedClaimIds = new Set();
  let unsettledCount = 0;
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.json')) : []) {
    const ticket = readTicket(path.join(dir, name));
    const ids = ticket?.wave ?? [ticket?.claimId];
    const claims = ids.map((id) => store.getClaim(id)).filter(Boolean);
    if (claims.some((c) => !SETTLED_CLAIM_STATES.has(c.state))) {
      unsettledCount++;
      if ((ticket?.role ?? 'builder') === 'builder' && ticket?.wtDir && fs.existsSync(ticket.wtDir)) {
        for (const id of ids) if (id) protectedClaimIds.add(id);
      }
      continue;
    }
    const allLanded = claims.length > 0 && claims.every((c) => c.state === 'LANDED');
    if (ticket?.wtDir && !forcePrune && !allLanded && fs.existsSync(ticket.wtDir) && (ticket.harvested ? isDispatchedWorktreeDirty(ticket.wtDir) : hasBuilderWork(ticket))) {
      if ((ticket?.role ?? 'builder') === 'builder') for (const id of ids) if (id) protectedClaimIds.add(id);
      continue;
    }
    if (ticket?.wtDir) createWorktreePool(repoDir, managedWorktreesDir(stateDir)).release(ticket);
    if (ticket?.claimId) removeTicketFiles(stateDir, ticket.claimId, ticket);
    fs.rmSync(path.join(dir, name), { force: true });
  }
  return { protectedClaimIds, unsettledCount };
}
function coordinated(store, repoDir, stateDir) {
  return reapTickets(store, repoDir, stateDir).unsettledCount > 0;
}
export function leadEdits(store, repoDir) {
  if (store.listClaims({ states: UNFINISHED }).length < 2) return [];
  try {
    return git(repoDir, ['status', '--porcelain', '--untracked-files=no']).split('\n').filter(Boolean).map((row) => row.slice(3));
  } catch {
    return [];
  }
}
export function entropyDueFor(store, repoDir, stock) {
  const history = store.getWaveEntropyHistory();
  const latest = history.at(-1);
  if (!stock && latest?.netTestTokens > 0 && latest.headSha === store.getFrontier().verifiedHead) {
    stock = { test: 0, src: 0 };
    for (const { cls, rec } of debtMod.scanTree(repoDir, { commitSha: latest.headSha, stateDir: store.rootDir }).values()) {
      if (cls === 'test' || cls === 'src') stock[cls] += rec.mass;
    }
  }
  return evaluateEntropyDue({ store, history, testToSrcRatio: stock?.src ? stock.test / stock.src : 0 });
}
function activeBuilders(stateDir, store = null) {
  const dir = path.join(stateDir, 'dispatch');
  return (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [])
    .filter(name => name.endsWith('.json') && name !== 'wave.json')
    .map(name => readTicket(path.join(dir, name)))
    .filter(t => t?.claimId && !t.harvested && (t.role ?? 'builder') === 'builder'
      && t.wtDir && fs.existsSync(t.wtDir) && (!store || !SETTLED_CLAIM_STATES.has(store.getClaim(t.claimId)?.state)));
}

function hasBuilderWork(ticket) {
  return ticket?.wtDir && fs.existsSync(ticket.wtDir) &&
    (isDispatchedWorktreeDirty(ticket.wtDir) || gitSha(ticket.wtDir) !== ticket.baseSha);
}

export function dispatchClaims({ store, repoDir, stateDir, flags, claimIds, batch, maxInFlight, requireIntent }) {
  const role = flags.role ?? 'builder';
  if (!['builder', 'prober'].includes(role)) throw new Error('Invalid --role: ' + role + ' (expected builder or prober)');
  reapTickets(store, repoDir, stateDir);
  const baseSha = resolveHeadSha(repoDir, store);
  const active = activeBuilders(stateDir, store);
  const selected = new Map(), skipped = [];
  const ids = flags.ready ? store.listClaims({ states: ['OPEN', 'ARMED', 'REPAIR'] }).map(c => c.id) : claimIds;
  let graph, entropyDue;
  const cone = () => graph ??= graphMod.scanCommitGraph(repoDir, baseSha);
  function preflight(id) {
    const claim = store.getClaim(id);
    if (!claim) return { reason: 'unknown-claim', hint: 'Unknown claim: ' + id };
    try { requireIntent([claim]); } catch (e) {
      if (!e.intentGate) throw e;
      return { reason: 'intent-gate', intentGate: e.intentGate, hint: e.message };
    }
    const pending = claim.after.filter(dep => !ADMITTED_STATES.has(store.getClaim(dep)?.state));
    if (pending.length) return { reason: 'prerequisite-pending', pending, hint: `${id} builds on ${pending.join(', ')}. Dispatch ${pending.join(', ')} first.` };
    const prior = readTicket(ticketFile(stateDir, id));
    const inFlight = flags.ready ? active.some(t => t.claimId === id) : (!flags.reset && hasBuilderWork(prior));
    if (inFlight) return { reason: 'already-dispatched', worktree: prior?.wtDir,
      hint: `${id} already has active unharvested edits in ${prior?.wtDir}. Run 'self-loop admit --claim ${id}' or pass --reset.` };
    if (role === 'builder') {
      entropyDue ??= entropyDueFor(store, repoDir);
      const breaker = evaluateEntropyBreaker({ store, entropyDue, budgetDecisionId: flags['budget-decision'], exempt: isCleanupClaim(claim) });
      if (breaker.blocked) return { reason: 'entropy-breaker', hint: breaker.detail, authReason: breaker.reason,
        growthSinceAnchor: entropyDue.growthSinceAnchor, hardLimit: entropyDue.hardLimit, triggers: entropyDue.triggers };
      const busy = active.filter(t => t.claimId !== id && !selected.has(t.claimId)).map(t => t.claimId);
      const activeClaimIds = [...busy, ...selected.keys()];
      if (activeClaimIds.length >= maxInFlight) return { reason: 'concurrency-cap', activeClaimIds, maxInFlight,
        hint: `${activeClaimIds.length} builder(s) already in flight (${activeClaimIds.join(', ')}), cap ${maxInFlight}. Admit one first or raise --max-concurrency.` };
      if (!flags['allow-overlap'] && activeClaimIds.length) {
        const others = activeClaimIds.map(key => store.getClaim(key)).filter(Boolean);
        const collisions = graphMod.detectDispatchCollisions([...others, claim], { graph: cone(), ignoreDefaultWildcard: true })
          .collisions.filter(c => c.claimA === id || c.claimB === id);
        if (collisions.length) return { reason: 'write-collision', collisions,
          hint: `${id} shares a write cone with builder(s) in flight: ${collisions.map(c => c.sharedPaths.join(', ')).join('; ')}. Admit them first, or pass --allow-overlap.` };
      }
    }
    selected.set(id, { claim, prior });
  }
  for (const id of ids) {
    const failure = preflight(id);
    if (!failure) continue;
    if (!flags.ready) return { ok: false, dispatched: false, claimId: id, ...failure };
    skipped.push({ claimId: id, reason: failure.reason });
  }

  const latest = new Map(store.listReceiptsForCommit(baseSha).map(r => [r.probeId, r.verdict]));
  const workers = [];
  const pool = selected.size && createWorktreePool(repoDir, managedWorktreesDir(stateDir));
  for (const { claim, prior } of selected.values()) {
    const pack = compileContextPack({ store, repoDir, claim, role, baseSha, tokenBudget: Number(flags.budget ?? 3000),
      options: { seamLines: graphMod.compileSeamMap(cone(), claim.scope).lines,
        fixtureLines: debtMod.discoverTestFixtures(repoDir, claim.scope, { commitSha: baseSha, stateDir }) } });
    const visible = pack.visibleProbes;
    const green = role === 'builder' && !isCleanupClaim(claim) && visible.length && visible.every(p => !p.flaky && latest.get(p.id) === 'PASS');
    const attention = green ? [`every visible probe of ${claim.id} already passes on ${baseSha.slice(0, 10)}: the builder has no red target (self-loop matrix would mark it MOOT)`] : [];
    const file = ticketFile(stateDir, claim.id);
    const packFile = file.replace(/\.json$/, '.' + role + '.md');
    const { wtDir } = pool.acquire(claim.id, baseSha);
    if (prior) { pool.release(prior); removeTicketFiles(stateDir, claim.id, prior); }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(packFile, pack.stablePrefix + '\n---\n' + pack.dynamicTask);
    writeSelfcheckManifest(wtDir, { claim, visibleProbes: pack.visibleProbes, stateDir, repoDir });
    fs.writeFileSync(file, JSON.stringify({ claimId: claim.id, role, wtDir, baseSha, packFile }));
    const worker = { claimId: claim.id, role, worktree: wtDir, baseSha, packFile, attention };
    if (!batch) return { ...worker,
      handoff: `Spawn ONE ${role} subagent with cwd=${wtDir} and this whole prompt: "Read ${packFile} and do exactly what it says, inside this directory only." When it returns, run: self-loop admit --claim ${claim.id}   (do not open, edit or commit product files yourself)` };
    workers.push(worker);
  }
  const dispatchedClaimIds = workers.map(w => w.claimId);
  const handoff = workers.map(w => `Run one ${role} for ${w.claimId} with cwd=${w.worktree}. Read ${w.packFile} and work only there.`);
  if (workers.length && role === 'builder') handoff.push('When all return, run self-loop admit --claims ' + dispatchedClaimIds.join(','));
  return { ok: true, dispatched: true, batch, baseSha, maxParallelWidth: workers.length, dispatchedClaimIds, workers, skipped, handoff: handoff.join('\n') };
}

async function harvest({ store, repoDir, stateDir, flags, cfg, requireIntent }, workPool, item) {
  let { claim } = item;
  const refuse = (reason, detail) => ({ reason, ...detail });
  if (!claim) return refuse('unknown-claim');
  if (ISOLATED_CLAIM_STATES.has(claim.state) || ['CONTESTED', 'LANDED', 'MOOT'].includes(claim.state)) {
    return refuse('terminal-claim-state', { hint: 'Cannot admit change for ' + claim.id + ' in terminal state ' + claim.state });
  }
  requireIntent([claim]);
  const front = store.getFrontier();
  const ticket = readTicket(ticketFile(stateDir, claim.id));
  if (!flags.commit && !ticket) return refuse('no-commit', { hint: 'pass --commit <sha>, or hand the claim to a builder first: self-loop dispatch --claim ' + claim.id });
  if (ticket && ticket.role && ticket.role !== 'builder') {
    return refuse('non-builder-ticket', { role: ticket.role, hint: `${claim.id} was dispatched with --role ${ticket.role}; only builder worktrees can be admitted as product changes.` });
  }
  if (ticket && flags.commit && !flags.solo) {
    return refuse('active-dispatch-ticket', {
      worktree: ticket.wtDir,
      hint: `${claim.id} has an active dispatched builder worktree (${ticket.wtDir}). Omit --commit to admit that worktree, or pass --solo to override without destroying the builder worktree.`,
    });
  }
  const harvested = flags.commit ? null : workPool.extractDiff(ticket, { claim });
  const headSha = harvested?.headCommit ?? gitSha(repoDir, flags.commit);
  const baseSha = flags.base ? gitSha(repoDir, flags.base) : harvested?.baseCommit ?? gitSha(repoDir, headSha + '^1');
  if (!flags.commit && ticket && headSha === baseSha) {
    item.started = true;
    return refuse('empty-dispatch-diff', { worktree: ticket.wtDir, hint: `dispatched builder made zero file changes in ${ticket.wtDir}` });
  }
  const shape = flags.commit && (flags['require-commit-shape'] || cfg.admit?.requireCommitShape) ? validateCommitShape(repoDir, baseSha, headSha) : null;
  if (shape && !shape.ok) return refuse('commit-shape', { commitCount: shape.commitCount, hint: `${headSha.slice(0, 10)}: ${shape.reason}` });
  const onLeadHead = headSha !== baseSha
    && spawnSync('git', ['merge-base', '--is-ancestor', headSha, 'HEAD'], { cwd: repoDir, env: cleanGitEnv() }).status === 0;
  if (onLeadHead && !flags.solo && coordinated(store, repoDir, stateDir)) {
    return refuse('lead-solo-commit', {
      commit: headSha,
      hint: `${headSha.slice(0, 10)} was committed in the orchestrator checkout while work is handed out to builders. `
        + `Hand the claim to a builder (self-loop dispatch --claim ${claim.id}), or own it explicitly with --solo.`,
    });
  }
  const diff = harvested && !flags.base ? harvested : inspectCommitDiff(repoDir, baseSha, headSha);
  if (flags.solo) requireIntent([{ ...claim, writeScope: [...claim.writeScope, ...diff.writes] }]);
  if (!front.verifiedHead) store.setVerifiedHead(baseSha, null);
  if (!front.candidateHead) store.setCandidateHead(baseSha, null);
  if (claim.state === 'OPEN') claim = store.transitionClaim(claim.id, 'ARMED');
  if (claim.state === 'ARMED') claim = store.transitionClaim(claim.id, 'RACING');
  item.started = true;
  if (harvested) item.snapshot = { ticket, headSha };
  const fenced = checkWriteFences(store, claim, diff.writes);
  if (fenced.length) return refuse('fence-violation', { violations: fenced, hint: fenced.map(describeFenceViolation).join('\n') });
  const { violations } = checkContractSurfaces({ store, repoDir, claim, parentSha: baseSha, integratedSha: headSha, writes: diff.writes });
  if (violations.length) return refuse('contract-drift', { violations, mergeOnly: false });
  const gate = debtMod.evaluateEntropyGate(repoDir, { baseSha, headSha, claim, stateDir });
  item.entropy = gate.delta;
  item.alarms = gate.alarms;
  if (!gate.ok) return refuse(gate.reason, { violations: gate.violations, hint: gate.detail || gate.violations.map(v => v.detail).join('\n') });
  const refuseConsolidation = (dom) => {
    const missed = (dom.witnessResults ?? []).filter((w) => w.status === 'missed').map((w) => w.id);
    const summary = dom.modifiedSourceFiles?.length ? `Consolidation claim ${claim.id} is test-only, but the change edits ${dom.modifiedSourceFiles.join(', ')}`
      : dom.lostKills?.length ? `Consolidation lost ${dom.lostKills.length} of ${dom.beforeKills.length} mutant kill(s) the standing probes had: ${dom.lostKills.slice(0, 5).join(', ')}`
      : `Consolidated probes no longer catch ${missed.join(', ') || 'what the standing probes caught'}`;
    return refuse(dom.reason ?? 'consolidation-dominance-failed', {
      modifiedSourceFiles: dom.modifiedSourceFiles ?? [], lostKills: dom.lostKills ?? [], missedWitnesses: missed,
      hint: `${summary}\nKeep the product files as they are and keep an assertion for every behavior the removed tests checked, or register the work without --consolidate.`,
    });
  };
  let consolidation;
  if (claim.consolidate) {
    const modifiedSourceFiles = diff.writes.filter(f => !isTestFilePath(f));
    if (modifiedSourceFiles.length) return refuseConsolidation({ reason: 'source-modified-in-test-consolidation', modifiedSourceFiles });
    const live = (probe) => probe && !probe.flaky && (probe.tier ?? 'active') === 'active';
    const standingIds = new Set([
      ...store.listClaims({ states: STANDING_STATES }).filter((c) => c.id !== claim.id).flatMap((c) => c.requiredProbeIds),
      ...store.listDecisions({ statuses: ['live'] }).flatMap((d) => d.probeIds ?? []),
    ]);
    const beforeProbes = [...standingIds].map((id) => store.getProbe(id)).filter(live);
    const afterProbes = [...beforeProbes, ...claim.requiredProbeIds.filter((id) => !standingIds.has(id)).map((id) => store.getProbe(id)).filter((probe) => probe && !probe.flaky)];
    const dom = await verifyConsolidationDominance({ repoDir, baseSha, commitSha: headSha, claim, beforeProbes, afterProbes, targetFiles: claim.mutate?.length ? claim.mutate : null, allowSourceEdits: false });
    if (!dom.ok) return refuseConsolidation(dom);
    consolidation = { dominated: true, totalMutants: dom.totalMutants, beforeKills: dom.beforeKills.length, afterKills: dom.afterKills.length, gainedKills: dom.gainedKills.length, zeroRentProbeIds: dom.zeroRentProbeIds };
  }
  const measuredTokens = flags.tokens !== undefined && flags.tokens !== true ? Number(flags.tokens) : null;
  const change = store.putChange({
    ...diff, // both commits, the diff hash, its line and export counts and the write set
    id: flags['change-id'] ?? `chg-${claim.id}-${Date.now()}`,
    claimId: claim.id,
    strategy: flags.strategy ?? 'direct',
    reads: flags.reads ? String(flags.reads).split(',') : (claim.scope.length ? claim.scope : diff.writes),
    vendor: flags.vendor ?? (flags.solo || onLeadHead ? 'lead' : 'subagent'),
    model: flags.model ?? 'default',
    tokensUsed: measuredTokens,
  });
  store.recordTokenUsage({ claimId: claim.id, role: 'builder', vendor: change.vendor, model: change.model,
    tokens: measuredTokens, cacheHitTokens: flags['cache-tokens'] ? Number(flags['cache-tokens']) : 0 });
  Object.assign(item, { claim, ticket, change, consolidation, onLeadHead });
  return null;
}

async function finishAdmission({ store, repoDir, flags, stateDir }, item, workPool, newCandidateHead, observe) {
  const { claim, ticket, change, consolidation, onLeadHead } = item;
  const sweep = !flags.sweep && !claim.rootCauseCluster
    ? { canceledCount: 0, satisfiedClaimIds: [] }
    : await sweepCollateralFixes({
      store, repoDir, sameClusterOnly: !flags.sweep, jobs: flags.jobs,
      candidateSha: newCandidateHead,
      primaryClaimId: claim.id,
      changeId: change.id,
      evaluateProbeFn: observe,
      protectedClaimIds: reapTickets(store, repoDir, stateDir).protectedClaimIds,
    });
  const clusterRefuted = sweep.refutedClaimIds ?? [];
  for (const id of clusterRefuted) store.putClaim({ ...store.getClaim(id), rootCauseCluster: null });
  if (ticket && !flags.commit) {
    workPool.release(ticket);
    removeTicketFiles(stateDir, claim.id, ticket);
  }
  const attention = [];
  const probes = claim.requiredProbeIds.map((id) => store.getProbe(id)).filter(Boolean);
  if (claim.risk >= 0.5 && !probes.some((p) => p.holdout) && !store.listChallenges(claim.id).some((c) => c.disposition === 'BLOCK')) {
    attention.push('no independent probe: every probe of this risk>=0.5 claim was visible to its builder (add --holdout-probe or run a prober + self-loop challenge)');
  }
  for (const d of claim.goalDecisionIds.map((id) => store.getDecision(id)).filter(Boolean)) {
    if (['invariant', 'non-goal'].includes(d.kind) && !d.probeIds.length && !(d.denyWrites ?? []).length) attention.push(`decision ${d.id} (${d.kind}) is prose only: no probe and no fence checks it`);
  }
  if (flags['allow-green-base']) attention.push('--allow-green-base: no probe distinguishes this change from its base');
  if (item.greenBase) attention.push('every probe already passed on the base: nothing was red before this change');
  if (flags.solo) attention.push('solo: written by the lead in the orchestrator checkout');
  else if (onLeadHead && store.listClaims({ states: UNFINISHED }).length >= 2) attention.push('written in the orchestrator checkout with other claims in flight (ledger: vendor=lead); hand work out with self-loop dispatch');
  const dirty = leadEdits(store, repoDir);
  if (dirty.length) attention.push(`orchestrator checkout has ${dirty.length} uncommitted tracked edit(s): ${dirty.slice(0, 5).join(', ')}`);
  if (consolidation && consolidation.totalMutants === 0) attention.push('consolidation: no mutant could be made for the selected product files, so dominance over the standing probes is unmeasured');
  return { attention, collateralSaved: sweep.satisfiedClaimIds, clusterRefuted };
}

// The CLI only chooses a projection. All tickets and explicit commits take the same train.
export async function admitClaims(request) {
  const { store, repoDir, stateDir, flags, batch } = request;
  const ids = flags.ready ? activeBuilders(stateDir, store).filter(hasBuilderWork).map(t => t.claimId) : request.claimIds;
  const workPool = createWorktreePool(repoDir, managedWorktreesDir(stateDir));
  const session = createCertificationSession(), observations = new Map(), items = new Map();
  const rejected = [], deferredRebaseClaimIds = [], admittedClaimIds = [], changeIds = [], attention = [], collateralSaved = [];
  const changes = [];
  let single, probeRuns = 0;
  function reject(id, { change, reason, outcome, evaluation, ...detail }) {
    const item = items.get(id);
    let claim = store.getClaim(id);
    const rebase = reason === 'write-conflict' || detail.mergeOnly;
    const free = rebase || outcome === 'UNKNOWN' || ['pending-retirement', 'subtraction-vacuous', 'vacuous-claim', 'empty-dispatch-diff', 'seam-regression'].includes(reason);
    if (reason === 'contract-drift') detail.hint = detail.violations.map(describeContractDrift).join('\n') + '\n' +
      (rebase ? `Rebuild on the current candidate head: self-loop dispatch --claim ${id} --reset` : 'Keep the frozen exports, or register the provider claim with --allow-contract-update.');
    if (item.started && !ISOLATED_CLAIM_STATES.has(claim.state)) {
      const failed = evaluation?.receipts.find(r => !r.passed && !store.getProbe(r.probeId)?.holdout);
      const state = free ? 'ARMED' : claim.repairBudgetRemaining ? 'REPAIR' : 'QUARANTINE';
      claim = store.transitionClaim(id, state, { lastWitnessPath: failed?.witnessPath ?? null,
        lastFailureSummary: failed?.stderrPreview || failed?.stdoutPreview || (evaluation?.overfitDetected ? 'Holdout failed' : detail.hint?.split('\nKeep the product')[0] || detail.detail || reason) },
      { spendBudget: !free, cause: rebase ? 'rebase' : reason });
    }
    const state = claim?.state ?? 'UNKNOWN';
    if (rebase) deferredRebaseClaimIds.push(id);
    else rejected.push({ claimId: id, reason, state });
    single = { admitted: false, reason, state, outcome, overfitDetected: evaluation?.overfitDetected, repairBudgetRemaining: claim?.repairBudgetRemaining,
      entropy: item.entropy, alarms: item.alarms, ...detail };
  }
  const parent = store.getFrontier().candidateHead;
  function observe(options) {
    const { probe, commitSha, allowOracleUpdate } = options;
    const key = JSON.stringify([commitSha, probe.id, !!allowOracleUpdate]);
    if (!observations.has(key)) observations.set(key, (async () => {
      let ratchetBound;
      if (probe.ratchet && parent && commitSha !== parent) {
        const baseline = await observe({ ...options, commitSha: parent });
        if (baseline.receipt.verdict === 'UNKNOWN') return baseline;
        const value = baseline.receipt.ratchetValue;
        if (Number.isFinite(value)) {
          const watermark = store.getProbeWatermark(probe.id);
          ratchetBound = (probe.ratchet.direction === 'up' ? Math.max : Math.min)(value, watermark ?? value);
        }
      }
      const result = await evaluateProbe({ ...options, session, ratchetBound });
      if (!result.cacheHit) probeRuns++;
      return result;
    })());
    return observations.get(key);
  }
  const evaluate = (claim, commitSha) => evaluateClaimProbes({ store, repoDir, claim, commitSha, observe, requireComplete: true, jobs: flags.jobs });
  for (const id of ids) {
    const claim = store.getClaim(id);
    const item = { claim };
    items.set(id, item);
    try {
      const failure = await harvest(request, workPool, item);
      if (failure) { reject(id, failure); continue; }
      const { baseCommit, headCommit } = item.change;
      if (!flags['allow-green-base'] && !claim.subtract && headCommit !== baseCommit) {
        // Compare the builder's own input closures, never a sibling's edits. Hashing needs no shell probe.
        let unchanged = claim.requiredProbeIds.length > 0;
        for (const pid of claim.requiredProbeIds) {
          const probe = store.getProbe(pid);
          const key = commitSha => evaluateProbe({ store, repoDir, commitSha, probe, allowOracleUpdate: claim.allowOracleUpdate, evidenceOnly: true });
          if (!probe?.reads.length || await key(baseCommit) !== await key(headCommit)) { unchanged = false; break; }
        }
        if (unchanged || !batch) item.greenBase = (await evaluate(claim, baseCommit)).verdict === 'PASS';
        if (unchanged && item.greenBase) {
          reject(id, { reason: 'vacuous-claim', base: baseCommit,
            hint: `no probe of ${id} reads anything this change touches. Widen the probe reads or pass --allow-green-base.` });
          continue;
        }
      }
      changes.push(item.change);
    } catch (error) {
      if (!batch) throw error;
      reject(id, { reason: error.intentGate ? 'intent-gate' : 'harvest-failed', outcome: 'UNKNOWN', hint: error.message });
    }
  }

  const standing = store.listAdmissions({ unpromotedOnly: true });
  for (const change of changes) {
    const item = items.get(change.claimId);
    item.seams = [];
    for (const row of standing) {
      const claim = store.getClaim(row.claimId);
      if (!ADMITTED_STATES.has(claim?.state)) continue;
      let seams;
      try { seams = await crossedSeams(repoDir, change, store.getChange(row.changeId)); }
      catch { seams = []; } // An unreadable seam cannot be ruled out.
      if (seams) item.seams.push({ claim, seams, source: change.claimId });
    }
  }
  async function verify(subset, tip) {
    const owed = new Map();
    for (const { claimId } of subset) {
      const { claim, seams } = items.get(claimId);
      owed.set(claimId, { claim });
      for (const entry of seams) owed.set(entry.claim.id, entry);
    }
    for (const { claim, seams, source } of owed.values()) {
      const evaluation = await evaluate(claim, tip);
      if (evaluation.passed) continue;
      const outcome = evaluation.verdict;
      if (seams) {
        const summary = `Seam regression: ${claim.id} is ${outcome === 'FAIL' ? 'red' : 'unknown'} on the tree this change integrates into (${seams.slice(0, 3).map(s => `${s.providerFile}:${s.symbol} used by ${s.consumerFile}`).join('; ') || 'the two changes could not be compared'})`;
        return { reason: 'seam-regression', outcome, brokenSibling: claim.id, seams,
          hint: summary + `\nKeep the export compatible with its consumer, or rebuild on the current candidate head: self-loop dispatch --claim ${source} --reset` };
      }
      const ratchet = evaluation.failedProbeIds.some(id => store.getProbe(id)?.ratchet);
      return { reason: ratchet ? 'ratchet-regressed' : 'verification-failed', outcome, evaluation };
    }
  }
  const { admissions, failures, newCandidateHead } = await admitBatch({ store, repoDir, changes, verify });
  if (newCandidateHead) updateGitRef(repoDir, 'refs/warp/candidate', newCandidateHead);
  for (const failure of failures) reject(failure.change.claimId, failure);
  for (const { change, zeroRetest } of admissions) {
    const item = items.get(change.claimId);
    const result = await finishAdmission(request, item, workPool, newCandidateHead, observe);
    admittedClaimIds.push(change.claimId);
    changeIds.push(change.id);
    attention.push(...result.attention);
    collateralSaved.push(...result.collateralSaved);
    const seamChecked = item.seams.map(s => s.claim.id);
    single = { admitted: true, changeId: change.id, newCandidateHead, zeroRetest, ...result,
      entropy: item.entropy, alarms: item.alarms, consolidation: item.consolidation ?? undefined,
      ...(seamChecked.length ? { seamChecked } : {}) };
  }
  if (!batch) {
    // Legacy callers inspect the refused snapshot via HEAD, and repair against HEAD~1.
    const snapshot = items.get(ids[0]).snapshot;
    if (!single.admitted && snapshot) {
      const { ticket, headSha } = snapshot;
      git(ticket.wtDir, ['reset', '--mixed', headSha]);
      fs.writeFileSync(ticketFile(stateDir, ticket.claimId), JSON.stringify({ ...ticket, harvested: true }));
    }
    return single;
  }
  const admitted = admittedClaimIds.length > 0;
  return { ok: admitted && !rejected.length && !deferredRebaseClaimIds.length, admitted, batch, admittedClaimIds, changeIds,
    reason: ids.length ? undefined : 'no-ready-claims', rejected, deferredRebaseClaimIds, newCandidateHead, probeRuns, collateralSaved, attention };
}
