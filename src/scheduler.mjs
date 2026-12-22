import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ISOLATED_CLAIM_STATES, sha256, cleanGitEnv, collectCommitChangedLines, isTestFilePath, mapLimit } from './schema.mjs';
import * as debtMod from './debt.mjs';
import { evaluateEntropyBreaker, evaluateEntropyDue } from './audit.mjs';
import { isCleanupClaim } from './cluster.mjs';
import { compileContextPack } from './pack.mjs';
import * as graphMod from './graph.mjs';
import { evaluateClaimProbes } from './probe.mjs';
import { charterDigest, detectTrustTier, gatePathY, buildStandingDecisionClaims, checkWriteFences, describeFenceViolation } from './intent.mjs';
import { scoreRisk } from './risk.mjs';
import { measureMutationStrength } from './strength.mjs';
import { admitToCandidateTrain, advanceVerifiedTrain } from './train.mjs';
import { selectWinningCandidate } from './runners.mjs';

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

function describeContractDrift({ contractId, owns = [], removedExports = [], addedExports = [], changedSignatures = [] }) {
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
        const wt = workPool.acquire(`${claim.id}-${strategy}-${idx}`, baseSha);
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
          const priorRecorded = store.listChallenges(claim.id).find((c) => c.id === challenge.id);
          if (priorRecorded?.disposition === 'BLOCK' || priorRecorded?.disposition === 'CONTESTED') continue;
          let witnessedProbeId = null;
          let adjudicated = false;
          for (const cand of candidates) {
            const siblingCandidateShas = satisfying.filter((other) => other !== cand).map((other) => other.headCommit);
            const adj = await adjudicateChallengeFn({
              store,
              repoDir,
              candidateSha: cand.headCommit,
              baseSha,
              siblingCandidateShas,
              challenge,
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
          // One record per challenge: BLOCK only if it was witnessed on some candidate, else a NOTE.
          if (adjudicated) {
            try {
              const recorded = store.listChallenges(claim.id).find((c) => c.id === challenge.id);
              const wanted = witnessedProbeId ? 'BLOCK' : (recorded?.disposition === 'DEDUP' ? 'DEDUP' : 'NOTE');
              if (recorded && recorded.disposition !== wanted) store.putChallenge(recorded, wanted);
            } catch {
              // an unparseable challenge was already recorded as a NOTE by the adjudicator
            }
          }
        }
      }

      // Kernel-only observation of all candidates (visible + holdout probes)
      const refreshedClaim = store.getClaim(claim.id);
      const evalMap = new Map();
      for (const cand of candidates) {
        const ev = evaluateClaimProbesFn ? await observe(refreshedClaim, cand.headCommit) : { passed: true, receipts: [] };
        evalMap.set(cand.id, { ...ev });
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
          if (sibling.claimId === claim.id) continue;
          // An admission carried over from an earlier tick may predate the builder's base.
          const commonBase = change.baseCommit === sibling.baseCommit ? change.baseCommit
            : execFileSync('git', ['merge-base', change.baseCommit, sibling.baseCommit],
              { cwd: repoDir, encoding: 'utf8', env: cleanGitEnv() }).trim();
          const cross = await detectCrossChangeSeamsFn(repoDir, commonBase, change.headCommit, sibling.headCommit);
          if (!cross?.hasCrossSeam) continue;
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
      if (adm.admitted) onAdmitTx(); // a train that moved no head of its own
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
      const batchVerifierFn = config.batchVerifierFn ?? standingVerifier(pendingChanges, await heldDecisionClaims());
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
