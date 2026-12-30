import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { managedWorktreesDir, SETTLED_CLAIM_STATES, ISOLATED_CLAIM_STATES, sha256, cleanGitEnv, isCodeFilePath, isLinuxOwnerDead, mapLimit, readLinuxProcessInfo, DEFAULT_STATE_DIR_NAME } from './schema.mjs';
import * as debtMod from './debt.mjs';
import { isCleanupClaim, sweepCollateralFixes } from './cluster.mjs';
import { SELFCHECK_MANIFEST_FILENAME as manifestName, writeSelfcheckManifest, compileContextPack } from './pack.mjs';
import * as graphMod from './graph.mjs';
import { certifyStanding, createCertificationSession, evaluateProbe, evaluateClaimProbes, isProbeOffDuty } from './probe.mjs';
import { checkWriteFences, classifyWitnesses, describeFenceViolation } from './intent.mjs';
import { admitBatch, advanceVerifiedTrain, checkContractSurfaces, partitionContestedChanges, settleProvisionalClaims, validateCommitShape } from './train.mjs';
import { gitRaw as git, gitSha, snapshotWorktree, updateGitRef, createWorktreePool, inspectCommitDiff } from './runners.mjs';

const ADMITTED_STATES = new Set(['MOOT', 'LANDED', 'PROVEN']); // a prerequisite in one of these is in the candidate head
const COHESION_NOTICE = 'Do not dodge via prefix/suffix file renaming, wrappers, or alias tricks (convictable Four-Pillars strike: 2 strikes -> Host-Agent escalation).';
const formatCohesionHint = (findings, indent = '') => [...findings.map((f) => `${indent}${f.from} -> ${f.to} [${f.kind}]: ${f.fixHint}`), `${indent}${COHESION_NOTICE}`].join('\n');
function checkCohesion(repoDir, baseSha, headSha, writes, cfg = {}, evaluate = graphMod.evaluateArchitectureCohesion) {
  const layerRules = cfg.layerRules ?? cfg.architecture?.layers ?? cfg.layers ?? {};
  const arch = evaluate(repoDir, { baseSha, headSha, layerRules, strict: true, deltaOnly: true, writes });
  return arch.ok ? null : arch;
}

export function evaluateEntropyBreaker({ store, currentNonTestTokens = null, budgetDecisionId = null, exempt = false, thresholds = {} } = {}) {
  const anchor = store?.getEntropyAnchor?.();
  const history = store?.getWaveEntropyHistory?.() ?? [];
  const budgetTokens = thresholds.budgetTokens ?? Math.max(4000, Math.round(0.02 * (currentNonTestTokens ?? anchor?.nonTestTokens ?? 0)));
  const growthSinceAnchor = currentNonTestTokens != null && anchor?.nonTestTokens != null
    ? currentNonTestTokens - anchor.nonTestTokens
    : anchor?.growthSinceAnchor ?? history.at(-1)?.growthSinceAnchor
      ?? history.reduce((n, w) => n + (w.netNonTestTokens ?? w.netSrcTokens ?? 0), 0);
  const hardLimit = budgetTokens * 4;
  const breaker = growthSinceAnchor >= hardLimit;
  const id = typeof budgetDecisionId === 'string' ? budgetDecisionId.trim() || null : budgetDecisionId ? String(budgetDecisionId).trim() || null : null;
  let authorized = false, authError = null;
  if (id) {
    try { store.authorizeGrowth(id); authorized = true; } catch (err) { authError = err.message; }
  }
  const blocked = breaker && !exempt && !authorized;
  return {
    blocked, breaker, authorized, growthSinceAnchor, budgetTokens, hardLimit, budgetDecisionId: id,
    reason: !blocked ? null : id ? 'invalid-budget-decision' : 'missing-budget-decision',
    detail: blocked
      ? `Growth ${growthSinceAnchor} >= hardLimit ${hardLimit}; `
        + (id ? `decision '${id}' rejected (${authError})` : 'only cleanup claims or a live owner_directive --budget-decision may proceed')
      : null,
  };
}

function resolveHeadSha(repoDir, store) {
  const frontier = store.getFrontier();
  if (frontier.candidateHead) return frontier.candidateHead;
  if (frontier.verifiedHead) return frontier.verifiedHead;
  const head = git(repoDir, ['rev-parse', 'HEAD']).trim();
  store.setVerifiedHead(head, null);
  store.setCandidateHead(head, null);
  return head;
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
const readTicket = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const isDispatchedWorktreeDirty = (wtDir) => {
  try { return git(wtDir, ['status', '--porcelain', '-z']).split('\0').some(row => row && row !== '?? ' + manifestName); }
  catch { return true; }
};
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

export function dispatchClaims({ store, repoDir, stateDir, flags, claimIds, batch, maxInFlight }) {
  const role = flags.role ?? 'builder';
  if (!['builder', 'prober'].includes(role)) throw new Error('Invalid --role: ' + role + ' (expected builder or prober)');
  reapTickets(store, repoDir, stateDir);
  const baseSha = resolveHeadSha(repoDir, store);
  const active = activeBuilders(stateDir, store);
  const selected = new Map(), skipped = [];
  const ids = flags.ready ? store.listClaims({ states: ['OPEN', 'ARMED', 'REPAIR'] }).map(c => c.id) : claimIds;
  let graph;
  const cone = () => graph ??= graphMod.scanCommitGraph(repoDir, baseSha);
  function preflight(id) {
    const claim = store.getClaim(id);
    if (!claim) return { reason: 'unknown-claim', hint: 'Unknown claim: ' + id };
    const pending = claim.after.filter(dep => !ADMITTED_STATES.has(store.getClaim(dep)?.state));
    if (pending.length) return { reason: 'prerequisite-pending', pending, hint: `${id} builds on ${pending.join(', ')}. Dispatch ${pending.join(', ')} first.` };
    const prior = readTicket(ticketFile(stateDir, id));
    const inFlight = flags.ready ? active.some(t => t.claimId === id) : (!flags.reset && hasBuilderWork(prior));
    if (inFlight) return { reason: 'already-dispatched', worktree: prior?.wtDir,
      hint: `${id} already has active unharvested edits in ${prior?.wtDir}. Run 'self-loop admit --claim ${id}' or pass --reset.` };
    if (role === 'builder') {
      const breaker = evaluateEntropyBreaker({ store, budgetDecisionId: flags['budget-decision'], exempt: isCleanupClaim(claim) });
      if (breaker.blocked) return { reason: 'entropy-breaker', hint: breaker.detail, authReason: breaker.reason,
        growthSinceAnchor: breaker.growthSinceAnchor, hardLimit: breaker.hardLimit };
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
  const agnostic = debtMod.readAgnosticPolicy(stateDir);
  for (const { claim, prior } of selected.values()) {
    const pack = compileContextPack({ store, repoDir, claim, role, baseSha, tokenBudget: Number(flags.budget ?? 3000),
      options: { seamLines: graphMod.compileSeamMap(cone(), claim.scope).lines,
        fixtureLines: debtMod.discoverTestFixtures(repoDir, claim.scope, { commitSha: baseSha, stateDir }) } });
    const visible = pack.visibleProbes;
    const green = role === 'builder' && !isCleanupClaim(claim) && visible.length && visible.every(p => !p.flaky && latest.get(p.id) === 'PASS');
    const attention = [
      ...(green ? [`every visible probe of ${claim.id} already passes on ${baseSha.slice(0, 10)}: the builder has no red target (self-loop matrix would mark it MOOT)`] : []),
      ...(agnostic.notice ? [`agnostic policy ${agnostic.notice}`] : []),
    ];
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

async function harvest({ store, repoDir, stateDir, flags, cfg }, workPool, item) {
  let { claim } = item;
  const refuse = (reason, detail) => ({ reason, ...detail });
  if (!claim) return refuse('unknown-claim');
  if (ISOLATED_CLAIM_STATES.has(claim.state) || ['CONTESTED', 'LANDED', 'MOOT'].includes(claim.state)) {
    return refuse('terminal-claim-state', { hint: 'Cannot admit change for ' + claim.id + ' in terminal state ' + claim.state });
  }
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
  const arch = checkCohesion(repoDir, baseSha, headSha, diff.writes, cfg);
  if (arch) return refuse('architecture-cohesion', { violations: arch.findings, hint: formatCohesionHint(arch.findings) });
  const measuredTokens = flags.tokens !== undefined && flags.tokens !== true ? Number(flags.tokens) : null;
  const change = store.putChange({
    ...diff, id: flags['change-id'] ?? `chg-${claim.id}-${Date.now()}`, claimId: claim.id,
    strategy: flags.strategy ?? 'direct',
    reads: flags.reads ? String(flags.reads).split(',') : (claim.scope.length ? claim.scope : diff.writes),
    vendor: flags.vendor ?? (flags.solo || onLeadHead ? 'lead' : 'subagent'),
    model: flags.model ?? 'default', tokensUsed: measuredTokens,
  });
  store.recordTokenUsage({ claimId: claim.id, role: 'builder', vendor: change.vendor, model: change.model,
    tokens: measuredTokens, cacheHitTokens: flags['cache-tokens'] ? Number(flags['cache-tokens']) : 0 });
  Object.assign(item, { claim, ticket, change, onLeadHead });
  return null;
}

async function finishAdmission({ store, repoDir, flags, stateDir }, item, workPool, newCandidateHead, observe) {
  const { claim, ticket, change, onLeadHead } = item;
  const sweep = !flags.sweep && !claim.rootCauseCluster
    ? { canceledCount: 0, satisfiedClaimIds: [] }
    : await sweepCollateralFixes({
      store, repoDir, sameClusterOnly: !flags.sweep, jobs: flags.jobs, candidateSha: newCandidateHead,
      primaryClaimId: claim.id, changeId: change.id, evaluateProbeFn: observe,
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
    else if (reason === 'architecture-cohesion' && detail.violations) detail.hint ??= formatCohesionHint(detail.violations);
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
      entropy: item.entropy, alarms: item.alarms,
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

function branchTip(repoDir, branch) {
  const ref = 'refs/heads/' + branch;
  git(repoDir, ['check-ref-format', ref]);
  return git(repoDir, ['for-each-ref', '--format=%(refname) %(objectname)', ref]).split('\n').find((l) => l.startsWith(ref + ' '))?.split(' ')[1] ?? null;
}

function promoteBranchToSha(repoDir, branch, sha, expected) {
  const ref = 'refs/heads/' + branch;
  const deferred = (reason) => ({ published: false, syncDeferred: true, reason });
  if (branchTip(repoDir, branch) !== expected) return deferred('target-changed');
  if (expected === sha) return { published: true, syncDeferred: false };
  if (expected && spawnSync('git', ['merge-base', '--is-ancestor', expected, sha], { cwd: repoDir, env: cleanGitEnv() }).status !== 0) return deferred('non-fast-forward');
  if (git(repoDir, ['branch', '--show-current']).trim() === branch) {
    const files = (...args) => git(repoDir, ['diff', '--name-only', '--no-renames', '-z', ...args]).split('\0').filter(Boolean);
    const incoming = new Set(files(expected, sha));
    if ([...files('--cached'), ...files()].some((f) => incoming.has(f))) return deferred('worktree-not-ready');
    if (branchTip(repoDir, branch) !== expected) return deferred('target-changed');
    try { git(repoDir, ['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', sha]); } catch { return deferred('worktree-not-ready'); }
  } else {
    if (git(repoDir, ['worktree', 'list', '--porcelain', '-z']).split('\0').includes('branch ' + ref)) return deferred('checked-out-elsewhere');
    try { git(repoDir, ['update-ref', ref, sha, expected ?? '0'.repeat(sha.length)]); }
    catch (err) { if (branchTip(repoDir, branch) !== expected) return deferred('target-changed'); throw err; }
  }
  return { published: true, syncDeferred: false };
}

function recordPromotionEntropy(store, repoDir, { baseSha, headSha }, decisionId) {
  if (!baseSha || baseSha === headSha) return null;
  const delta = debtMod.measureDelta(repoDir, { baseSha, headSha, stateDir: store.rootDir });
  const { src, doc, data, generated } = delta.stock.base;
  store.recordWaveEntropy({
    baseSha, headSha, baseNonTestTokens: src + doc + data + generated, netNonTestTokens: delta.nonTest,
    netTestTokens: delta.test.mass, regexDelta: delta.regexes,
    dualTrackFiles: delta.files.filter((f) => f.mass > 0 && f.cls !== 'test').map((f) => f.file), decisionId,
  });
  return delta;
}

export async function runSelfcheck({ repoDir, stateDir, flags, openStore, loadConfig }) {
  const file = path.resolve(repoDir, flags.manifest ?? manifestName), id = flags.claim;
  if (!id) throw new Error('selfcheck requires --claim');
  const doc = flags.manifest || fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  if (doc && (doc.claim?.id ?? doc.claimId ?? doc.claim) !== id) throw new Error('Self-check manifest claim mismatch');
  const home = doc?.stateDir ?? stateDir;
  let claimMeta = doc?.claim, probes = doc?.visibleProbes ?? doc?.probes;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-selfcheck-'));
  const store = openStore(tmp);
  try {
    const homeCfg = loadConfig(home), profile = homeCfg.probe;
    if (profile) fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({ probe: profile }));
    const commitSha = snapshotWorktree(repoDir, tmp, [tmp, stateDir, file, path.join(repoDir, '.warp'), path.join(repoDir, manifestName)]);
    const baseSha = commitSha + '^1';
    const writes = git(repoDir, ['diff', '--name-only', '--no-renames', '-z', baseSha, commitSha]).split('\0').filter(Boolean);
    if (fs.existsSync(path.join(home, 'warp.sqlite'))) {
      const kernel = openStore(home);
      try {
        claimMeta = kernel.getClaim(id) ?? claimMeta;
        if (!doc && claimMeta) probes = claimMeta.requiredProbeIds.map((pid) => kernel.getProbe(pid));
        const fenced = checkWriteFences(kernel, claimMeta, writes);
        if (fenced.length) {
          return { code: 1, payload: { commitSha, passed: false, outcome: 'FENCE', violations: fenced }, text: [`SELFCHECK ${id} FENCE`, ...fenced.map(describeFenceViolation)].join('\n') };
        }
      } finally { kernel.close(); }
    }
    if (!doc && !claimMeta) throw new Error('Unknown claim: ' + id);
    if (!probes || probes.includes(null)) throw new Error('Incomplete probe set for ' + id);
    const { ok, reason, detail, alarms, delta, violations } = debtMod.evaluateEntropyGate(repoDir, { baseSha, headSha: commitSha, claim: claimMeta, stateDir: home });
    if (!ok) {
      return { code: 1, payload: { commitSha, passed: false, outcome: reason, violations, alarms, delta }, text: [`SELFCHECK ${id} ${reason.toUpperCase()}`, detail, ...alarms.map((a) => '  ATTENTION: ' + a.detail)].join('\n') };
    }
    const arch = checkCohesion(repoDir, baseSha, commitSha, writes, homeCfg);
    if (arch) {
      return { code: 1, payload: { commitSha, passed: false, outcome: 'architecture-cohesion', violations: arch.findings, alarms, delta }, text: [`SELFCHECK ${id} ARCHITECTURE-COHESION`, formatCohesionHint(arch.findings, '  '), ...alarms.map((a) => '  ATTENTION: ' + a.detail)].join('\n') };
    }
    const requiredProbeIds = probes.filter((p) => p && !p.holdout).map((p) => store.putProbe(p).id);
    const res = await evaluateClaimProbes({ store, repoDir, commitSha, claim: { id, requiredProbeIds }, includeHoldout: false, jobs: flags.jobs });
    for (const r of res.receipts) r.witnessPath = null;
    return { code: res.passed ? 0 : 1, payload: { commitSha, ...res, alarms, delta }, text: [`SELFCHECK ${id} ${res.outcome}`, ...res.receipts.filter((r) => !r.passed).map((r) => r.stderrPreview), ...alarms.map((a) => '  ATTENTION: ' + a.detail)].join('\n') };
  } finally { store.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
}

export async function promoteClaims({ store, repoDir, flags, cfg = {}, stateDir = path.join(repoDir, DEFAULT_STATE_DIR_NAME), verifyTimeoutMs, onTipFailure = null }) {
  const { candidateHead, verifiedHead } = store.getFrontier();
  const tip = candidateHead ?? verifiedHead;
  if (!tip) throw new Error('Initialize the train before promotion');
  const expected = flags.target ? branchTip(repoDir, flags.target) : null;
  const includeDemoted = Boolean(flags['full-sweep']);
  const standing = store.listClaims({ states: ['MOOT', 'LANDED', 'PROVEN'] });
  const liveDecisions = store.listDecisions({ statuses: ['live'] });
  const witnesses = classifyWitnesses(liveDecisions, (id) => store.getProbe(id));
  const jobs = flags.jobs ? Number(flags.jobs) : Math.max(1, Math.min(os.cpus().length, 8));
  const unmet = [], uncheckedDirectives = [], uncheckedHardDirectives = [], decisionProbes = new Map(), uniqueHeld = new Map();
  for (const d of liveDecisions) {
    const w = witnesses.get(d.id) ?? { probes: [], fences: [] };
    const allProbes = w.probes.map((id) => store.getProbe(id)).filter(Boolean);
    if (!allProbes.length) {
      if (!w.fences.length) {
        const isHard = ['invariant', 'non-goal'].includes(d.kind);
        if (isHard) uncheckedHardDirectives.push(d.id);
        if (d.tier === 'owner_directive' || isHard) uncheckedDirectives.push(d.id);
      }
      continue;
    }
    const probes = allProbes.filter((p) => !isProbeOffDuty(p, { includeDemoted }));
    if (!probes.length) continue;
    decisionProbes.set(d, probes);
    if (verifiedHead) for (const p of probes) uniqueHeld.set(p.id, p);
  }
  const pendingChanges = store.listAdmissions({ unpromotedOnly: true }).map((row) => {
    const change = store.getChange(row.changeId);
    if (!change) throw new Error('Missing admitted change ' + row.changeId);
    return change;
  });
  const refused = (reason, detail, line) => ({ code: 1, payload: { advancedTo: null, refused: true, reason, ...detail }, text: `PROMOTION REFUSED (${reason}): ${line}` });
  const { eligibleChanges, contestedChanges, contestedClaimIds, isolatedChanges, evictableIsolatedChanges, trainChanges, unresolvedChallenges: unresolved, unreviewedChanges: unreviewed } =
    partitionContestedChanges(store, pendingChanges, { requireReview: Boolean(flags['require-review'] || cfg.review?.requireCrossVendor) });
  if (contestedChanges.length) {
    const contested = [...new Map(contestedChanges.map((ch) => [ch.claimId, ch])).values()].map((ch) => {
      const claim = store.getClaim(ch.claimId);
      const escalatedToHost = store.listChallenges(ch.claimId).some((x) => x.disposition === 'CONTESTED' && Boolean(x.pillar) && (!x.candidateSha || x.candidateSha === ch.headCommit));
      return { changeId: ch.id, claimId: ch.claimId, state: claim?.state ?? 'UNKNOWN', escalatedToHost, summary: claim?.lastFailureSummary ?? '' };
    });
    return refused('contested-claim', { contestedClaimIds: [...contestedClaimIds], changeIds: contestedChanges.map((c) => c.id), contested },
      contested.map((c) => `${c.claimId} (${c.state}${c.summary ? `: ${c.summary}` : ''})`).join('; '));
  }
  if (unresolved.length) return refused('unresolved-challenge', { unresolved }, unresolved.map((u) => `${u.claimId} (${u.disposition}${u.pillar ? ` ${u.pillar}` : ''}${u.evidence ? `: ${u.evidence}` : u.notes ? `: ${u.notes}` : ''})`).join('; '));
  if (unreviewed.length) return refused('missing-independent-review', { unreviewed }, unreviewed.map((u) => u.claimId).join(', ') + ' lack a challenge from a vendor other than the builder');
  const blockingUnchecked = uncheckedDirectives.filter((id) => id !== flags['budget-decision']);
  if (!flags['allow-unchecked-directives'] && (flags['require-directives'] || cfg.intent?.requireDirectives || cfg.intent?.gate === 'enforce') && blockingUnchecked.length) {
    return refused('unchecked-owner-directive', { uncheckedDirectives: blockingUnchecked }, `${blockingUnchecked.join(', ')} have 0 bound probes and 0 write fences`);
  }
  const preBreaker = evaluateEntropyBreaker({ store });
  if (preBreaker.breaker && verifiedHead && verifiedHead !== tip) {
    const pendingDelta = debtMod.measureDelta(repoDir, { baseSha: verifiedHead, headSha: tip, stateDir });
    const breaker = evaluateEntropyBreaker({ store, budgetDecisionId: flags['budget-decision'], exempt: pendingDelta.nonTest <= 0 });
    if (breaker.blocked) {
      return refused('entropy-breaker', { growthSinceAnchor: breaker.growthSinceAnchor, hardLimit: breaker.hardLimit, netNonTest: pendingDelta.nonTest, budgetDecisionId: breaker.budgetDecisionId, authReason: breaker.reason },
        `${breaker.detail} (wave adds +${pendingDelta.nonTest} non-test token(s))`);
    }
  }
  const session = createCertificationSession(), tipFailures = [];
  const preCertifySha = evictableIsolatedChanges.length === 0 ? tip : (eligibleChanges.length === 0 ? (verifiedHead ?? pendingChanges[0]?.baseCommit ?? null) : null);
  const heldByProbe = new Map(), lazyVerifiedProbes = new Map();
  if (verifiedHead && uniqueHeld.size) {
    await mapLimit([...uniqueHeld.values()], jobs, async (probe) => {
      if (!includeDemoted && preCertifySha === tip && verifiedHead !== tip && !probe.ratchet) {
        const onTip = await evaluateProbe({ store, repoDir, commitSha: tip, probe, session });
        if (!onTip.cacheHit) session.stats.probeRuns++;
        if (onTip.receipt.passed === true) {
          heldByProbe.set(probe.id, true);
          lazyVerifiedProbes.set(probe.id, probe);
          return;
        }
      }
      const useSession = verifiedHead === tip;
      const onVerified = await evaluateProbe({
        store, repoDir, commitSha: verifiedHead, probe,
        ...(useSession ? { session, forceRun: includeDemoted } : {}),
      });
      if (useSession && !onVerified.cacheHit) session.stats.probeRuns++;
      heldByProbe.set(probe.id, onVerified.receipt.passed === true);
    });
  }
  const unfinished = store.listClaims({ states: UNFINISHED });
  const syncDecisionStanding = () => {
    unmet.length = 0;
    for (let i = standing.length - 1; i >= 0; i--) if (standing[i].id.startsWith('decision:')) standing.splice(i, 1);
    for (const [d, probes] of decisionProbes) {
      const held = Boolean(verifiedHead) && probes.every((p) => heldByProbe.get(p.id) === true);
      if (held) standing.push({ id: 'decision:' + d.id, state: 'LANDED', requiredProbeIds: probes.map((p) => p.id) });
      else if (!unfinished.some((c) => c.requiredProbeIds.some((id) => d.probeIds.includes(id)))) unmet.push(d.id);
    }
  };
  syncDecisionStanding();
  const ratchets = [];
  for (const probe of [...new Set(standing.flatMap((c) => c.requiredProbeIds))].map((id) => store.getProbe(id)).filter((p) => p?.ratchet && !isProbeOffDuty(p, { includeDemoted }))) {
    const value = async (commitSha, ratchetBound) => (await evaluateProbe({ store, repoDir, commitSha, probe, ratchetBound })).receipt;
    const bound = store.getProbeWatermark(probe.id) ?? (verifiedHead ? (await value(verifiedHead, null)).ratchetValue : null);
    const at = await value(tip, bound);
    if (!at.passed && Number.isFinite(bound)) return refused('ratchet-regressed', { probeId: probe.id, bound, value: at.ratchetValue }, `${probe.id} ${at.ratchetValue ?? '?'} regressed past ${bound}`);
    ratchets.push({ probe, value, tipVal: at.ratchetValue });
  }
  const tipFailLine = (f) => `  TIP FAIL [${f.claimId}/${f.probeId}]: ${f.diagnostic || f.summary} (${f.witnessPath ?? 'no witness'})`;
  const recordTipFailure = (failure) => {
    if (tipFailures.some((f) => f.claimId === failure.claimId && f.probeId === failure.probeId && f.witnessPath === failure.witnessPath)) return;
    tipFailures.push(failure);
    onTipFailure?.(tipFailLine(failure));
  };
  const runCertify = (batch, commitSha, ctx = {}) => {
    const isPrefix = batch.length < trainChanges.length;
    return certifyStanding({
      session, store, repoDir, commitSha, claims: standing, pendingChanges: trainChanges,
      includedChangeIds: isPrefix ? new Set(batch.map((ch) => ch.id)) : null,
      verifyCmd: flags['verify-cmd'] || null, verifyTimeoutMs,
      jobs, phase: ctx.phase ?? null, failFast: Boolean(ctx.failFast ?? isPrefix), preferClaimIds: ctx.preferClaimIds ?? null,
      onlyClaimIds: ctx.onlyClaimIds ?? null, includeDemoted,
      onFailure: ctx.phase === 'tip' ? recordTipFailure : null,
    });
  };
  const tipEval = preCertifySha ? await runCertify(trainChanges, preCertifySha, { phase: 'tip', failFast: false }) : null;
  if (tipEval?.verdict === 'UNKNOWN') {
    return {
      code: 1, infraBlocked: true, tipFailures, unknownClaimIds: tipEval.unknownClaimIds,
      payload: { advancedTo: null, promotedIds: [], quarantinedIds: [], deferredRebaseIds: [], infraBlocked: true, conflicts: [{ changeIds: [], reason: 'verification-unknown', unknownClaimIds: tipEval.unknownClaimIds }], tipFailures, certificationStats: session.stats },
      text: ['PROMOTION DEFERRED (UNKNOWN / INFRA)', ...tipFailures.map(tipFailLine)].join('\n'),
    };
  }
  let result, delta, promotedEval = tipEval;
  const recordWaveEntropy = (wave) => { delta = recordPromotionEntropy(store, repoDir, wave, flags['budget-decision']); };
  if (pendingChanges.length) {
    if (store.getFrontier().candidateHead !== candidateHead) throw new Error('Candidate changed during promotion');
    if (tipEval && !tipEval.passed && lazyVerifiedProbes.size) {
      await mapLimit([...lazyVerifiedProbes.values()], jobs, async (probe) => {
        heldByProbe.set(probe.id, (await evaluateProbe({ store, repoDir, commitSha: verifiedHead, probe })).receipt.passed === true);
      });
      syncDecisionStanding();
    }
    result = await advanceVerifiedTrain({
      store: { ...store, recordWaveEntropy }, repoDir, pendingChanges, syncCandidate: true,
      batchVerifierFn: async (batch, sha, ctx = {}) => {
        if (tipEval && sha === tip && !ctx.onlyClaimIds) return tipEval;
        const ev = await runCertify(batch, sha, { phase: ctx.phase, failFast: ctx.failFast, preferClaimIds: ctx.preferClaimIds ?? tipEval?.failedClaimIds ?? null, onlyClaimIds: ctx.onlyClaimIds ?? null });
        if (ctx.phase === 'tip') promotedEval = ev;
        return ev;
      },
    });
    if (isolatedChanges.length > 0 && eligibleChanges.length === 0) {
      if (tipEval?.passed) result.advancedTo = verifiedHead ?? pendingChanges[0]?.baseCommit ?? null;
      else if (tipEval) result.conflicts.push({ changeIds: [], reason: 'verification-failed' });
    }
  } else {
    result = { advancedTo: null, promotedIds: [], quarantinedIds: [], deferredRebaseIds: [], conflicts: [] };
    if (tipEval.passed) {
      store.tx(() => {
        if (store.getFrontier().candidateHead !== candidateHead) throw new Error('Candidate changed during promotion');
        recordWaveEntropy({ baseSha: verifiedHead, headSha: tip });
        store.setVerifiedHead(tip, verifiedHead);
      });
      result.advancedTo = tip;
      result.promotedIds = standing.filter((c) => c.state === 'PROVEN').flatMap((c) => store.listChangesForClaim(c.id).slice(-1).map((ch) => ch.id));
    } else result.conflicts.push({ changeIds: [], reason: 'verification-failed' });
  }
  reapTickets(store, repoDir, stateDir);
  const effectiveTipEval = tipEval ?? promotedEval;
  if (result.advancedTo) {
    await settleProvisionalClaims({ store, repoDir, advancedTo: result.advancedTo, jobs, session, forceRun: false });
    store.compact?.();
    updateGitRef(repoDir, 'refs/warp/verified', result.advancedTo);
    updateGitRef(repoDir, 'refs/warp/candidate', store.getFrontier().candidateHead);
    if (flags.target) Object.assign(result, promoteBranchToSha(repoDir, flags.target, result.advancedTo, expected));
    for (const r of ratchets) {
      const v = result.advancedTo === tip ? r.tipVal : (await r.value(result.advancedTo, null)).ratchetValue;
      if (Number.isFinite(v)) store.setProbeWatermark(r.probe.id, v);
    }
  }
  let totalTestLines = 0, totalSrcLines = 0;
  for (const [file, e] of debtMod.scanTree(repoDir, { commitSha: result.advancedTo ?? tip, stateDir })) {
    if (!isCodeFilePath(file)) continue;
    if (e.cls === 'test') totalTestLines += e.rec.lines;
    else if (e.cls === 'src') totalSrcLines += e.rec.lines;
  }
  const testToSrcRatio = totalSrcLines > 0 ? Number((totalTestLines / totalSrcLines).toFixed(2)) : 0;
  Object.assign(result, { testToSrcRatio, totalTestLines, totalSrcLines, tipFailures, certificationStats: session.stats });
  result.regressedDecisions = (effectiveTipEval?.failedClaimIds ?? []).filter((id) => id.startsWith('decision:')).map((id) => id.slice(9));
  if (uncheckedDirectives.length) result.uncheckedDirectives = uncheckedDirectives;
  if (uncheckedHardDirectives.length) result.uncheckedHardDirectives = uncheckedHardDirectives;
  result.attention = [
    ...unmet.map((id) => `decision ${id}: its probe is not green on Verified Head and no claim in flight owes it`),
    ...uncheckedDirectives.map((id) => `decision ${id}: UNCHECKED ${uncheckedHardDirectives.includes(id) ? 'hard' : 'owner'} directive (0 probes and 0 write fences defend it)`),
  ];
  if (delta && result.advancedTo !== verifiedHead) {
    const audit = evaluateEntropyBreaker({ store });
    result.entropy = { delta, audit };
    if (audit.breaker) result.attention.push(`entropy growth ${audit.growthSinceAnchor} >= hardLimit ${audit.hardLimit}`);
  }
  return {
    code: result.advancedTo && !result.syncDeferred ? 0 : 1, payload: result,
    text: [
      (result.advancedTo ? 'PROMOTED ' + result.advancedTo : 'PROMOTION REFUSED') + (result.syncDeferred ? ' | target deferred: ' + result.reason : ''),
      ...(totalSrcLines ? [`  TEST:SRC RATIO: ${totalTestLines}:${totalSrcLines} (${testToSrcRatio}x)`] : []),
      ...(result.deferredRebaseIds?.length ? ['  DEFERRED (rebase): ' + result.deferredRebaseIds.join(', ')] : []),
      ...tipFailures.map(tipFailLine),
      ...result.regressedDecisions.map((id) => `  REGRESSED: decision ${id} was green on Verified Head and is red on the candidate`),
      ...result.attention.map((l) => `  ATTENTION: ${l}`),
    ].join('\n'),
  };
}

export function taskScope(repoDir) {
  if (process.platform !== 'linux') return null;
  try {
    if (Number(fs.readlinkSync('/proc/self')) !== process.pid) return null;
    const root = fs.realpathSync(repoDir), uid = process.getuid(), key = sha256([root, uid, fs.readlinkSync('/proc/self/ns/pid')]);
    const info = readLinuxProcessInfo(process.pid);
    return info ? { root, uid, key, marker: `${key}:${process.pid}:${info.start}` } : null;
  } catch { return null; }
}

function taskMarker(dir) {
  const env = fs.readFileSync(dir + '/environ'), prefix = 'SELF_LOOP_TASK=', offset = env.indexOf(prefix);
  if (offset < 0 || (offset && env[offset - 1])) return null;
  const end = env.indexOf(0, offset);
  return end < 0 || env.indexOf(prefix, end) >= 0 ? null : env.toString('utf8', offset + prefix.length, end);
}

export async function sweepTasks(scope, { dryRun = false, finishing = false, inspect = false } = {}) {
  const candidates = [], signaled = [], reportOnly = [], pending = new Map();
  const out = { supported: false, dryRun, candidates, signaled, reportOnly, survivors: [] };
  if (!scope) return out;
  const callers = new Set();
  let entries;
  try { for (let pid = process.pid; pid > 1 && !callers.has(pid); pid = readLinuxProcessInfo(pid).parent) callers.add(pid); entries = fs.readdirSync('/proc'); } catch { return out; }
  out.supported = true;
  for (const name of entries) {
    const pid = Number(name);
    if (!(pid > 1) || callers.has(pid)) continue;
    const dir = '/proc/' + name;
    try {
      if (fs.statSync(dir).uid !== scope.uid) continue;
      const info = readLinuxProcessInfo(pid);
      if (info.exited) continue;
      const marker = taskMarker(dir);
      if (!marker) {
        if (!inspect) continue;
        const cwd = fs.readlinkSync(dir + '/cwd');
        if (cwd !== scope.root && !cwd.startsWith(scope.root + '/')) continue;
        const parent = '/proc/' + info.parent;
        const reason = cwd.endsWith(' (deleted)') ? 'deleted-cwd' : info.parent === 1 ? 'unmarked-orphan' : info.detached ? 'detached-session'
          : fs.statSync(parent).uid === scope.uid && fs.readFileSync(parent + '/comm', 'utf8').trim() === 'systemd' ? 'systemd-child' : null;
        if (reason) reportOnly.push({ pid, reason });
        continue;
      }
      const [key, source, born] = marker.split(':'), owner = Number(source), start = Number(born);
      if (key !== scope.key || marker !== `${key}:${owner}:${start}` || owner === pid || !Number.isSafeInteger(owner) || owner < 1 || owner > 4194304 || !Number.isSafeInteger(start) || start < 0 || start > info.start) continue;
      if (!(finishing && marker === scope.marker) && !isLinuxOwnerDead(owner, start)) continue;
      candidates.push(pid);
      if (dryRun) continue;
      pending.set(pid, info.start);
      if (fs.statSync(dir).uid !== scope.uid || taskMarker(dir) !== marker || readLinuxProcessInfo(pid).start !== info.start) continue;
      process.kill(pid, 'SIGTERM');
      signaled.push(pid);
    } catch { /* exited or restricted /proc */ }
  }
  for (let n = 0; pending.size && n <= 10; n++) {
    if (n) await new Promise((r) => setTimeout(r, 25));
    for (const [pid, start] of pending) if (isLinuxOwnerDead(pid, start)) pending.delete(pid);
  }
  out.survivors = [...pending.keys()];
  return out;
}
