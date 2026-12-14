import { execFileSync } from 'node:child_process';
import { sha256, computeEvidenceKey } from './schema.mjs';
import { scoreRisk } from './risk.mjs';
import { selectWinningCandidate } from './runners.mjs';

function resolveHeadSha(repoDir, store) {
  const frontier = store.getFrontier();
  if (frontier.candidateHead) return frontier.candidateHead;
  if (frontier.verifiedHead) return frontier.verifiedHead;
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
  store.setVerifiedHead(head, null);
  store.setCandidateHead(head, null);
  return head;
}

function fallbackCompilePack({ store, claim, role }) {
  const decisions = store.listDecisions({ status: 'live', scope: claim.scope });
  const stablePrefix = decisions.map((d) => `[${d.kind.toUpperCase()}] (${d.id}): ${d.text}`).join('\n') || 'KERNEL_DEFAULT_CONTRACT';
  const visibleProbes = claim.requiredProbeIds
    .map((pid) => store.getProbe(pid))
    .filter((p) => p && !p.flaky && (role !== 'builder' || !p.holdout));
  const dynamicTask = `CLAIM ${claim.id}: ${claim.title}\nSCOPE: ${claim.scope.join(', ') || '*'}\nPROBES: ${visibleProbes.map((p) => p.id).join(', ')}`;
  return {
    prefixHash: sha256(stablePrefix),
    stablePrefix,
    dynamicTask,
    visibleProbes,
    totalEstimatedTokens: Math.ceil((stablePrefix.length + dynamicTask.length) / 4) + 120,
  };
}

export async function runKernelTick({
  store,
  repoDir,
  runner,
  workPool,
  hooks = {},
  config = {},
}) {
  const baseSha = resolveHeadSha(repoDir, store);
  const evaluateProbeFn = hooks.evaluateProbe;
  const evaluateClaimProbesFn = hooks.evaluateClaimProbes;
  const adjudicateChallengeFn = hooks.adjudicateChallenge;
  const compileContextPackFn = hooks.compileContextPack ?? fallbackCompilePack;
  const buildFailureMatrixFn = hooks.buildFailureMatrix;
  const sweepCollateralFixesFn = hooks.sweepCollateralFixes;
  const admitToCandidateTrainFn = hooks.admitToCandidateTrain;
  const advanceVerifiedTrainFn = hooks.advanceVerifiedTrain;

  const summary = {
    baseSha,
    mooted: [],
    clustered: 0,
    executed: [],
    proven: [],
    collateralSaved: [],
    repairScheduled: [],
    quarantined: [],
    promotedToVerified: [],
  };

  // Phase 1: Observe OPEN claims on baseSha -> MOOT already-satisfied claims (0 LLM tokens!) & cluster failures
  const openClaims = store.listClaims({ state: 'OPEN' });
  if (openClaims.length > 0) {
    if (buildFailureMatrixFn && evaluateProbeFn) {
      const fm = await buildFailureMatrixFn({ store, repoDir, baseSha, claims: openClaims, evaluateProbeFn });
      summary.mooted.push(...(fm.alreadySatisfiedClaimIds ?? []));
      summary.clustered = fm.clusters?.length ?? 0;
      for (const c of openClaims) {
        const fresh = store.getClaim(c.id);
        if (fresh && fresh.state === 'OPEN') store.transitionClaim(c.id, 'ARMED');
      }
    } else if (evaluateClaimProbesFn) {
      for (const c of openClaims) {
        const pre = await evaluateClaimProbesFn({ store, repoDir, commitSha: baseSha, claim: c, includeHoldout: true });
        if (pre.passed) {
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

  // Phase 2: Select ready ARMED / REPAIR claims (at most 1 representative per rootCauseCluster to eliminate duplicate work!)
  const actionable = [
    ...store.listClaims({ state: 'REPAIR' }),
    ...store.listClaims({ state: 'ARMED' }),
  ];
  const seenClusters = new Set();
  const maxConcurrency = config.maxConcurrency ?? 6;
  const selected = [];
  for (const c of actionable) {
    if (selected.length >= maxConcurrency) break;
    if (c.rootCauseCluster) {
      if (seenClusters.has(c.rootCauseCluster)) continue;
      seenClusters.add(c.rootCauseCluster);
    }
    selected.push(c);
  }

  const newlyAdmittedChanges = [];
  const failureWitnessMap = config.failureWitnessMap ?? new Map();

  // Phase 3: Execute selected claims in parallel (Risk-priced 1-shot OR Builder || Blind Prober OR K-way Arena)
  const claimJobs = selected.map(async (claim) => {
    const priorFailures = claim.state === 'REPAIR' ? 1 : 0;
    const plan = scoreRisk({
      coneSize: Math.max(1, claim.scope.length),
      irreversibility: claim.riskBreakdown?.irreversibility ?? claim.risk,
      probeStrength: claim.riskBreakdown?.probeStrength ?? 0.8,
      ambiguity: claim.riskBreakdown?.ambiguity ?? 0,
      priorFailures,
    });

    if (claim.state === 'ARMED') {
      store.transitionClaim(claim.id, 'RACING', { risk: plan.risk, riskBreakdown: plan.breakdown });
    }
    summary.executed.push({ id: claim.id, tier: plan.tier, kCandidates: plan.kCandidates });

    const builderPack = compileContextPackFn({ store, repoDir, claim, role: 'builder' });
    const proberPack = compileContextPackFn({ store, repoDir, claim, role: 'prober' });
    const strategies = plan.kCandidates >= 2
      ? ['arena_primary', plan.includeSubtractionCandidate ? 'arena_lubricate' : 'arena_primary']
      : [priorFailures > 0 ? 'repair' : 'direct'];

    // Launch K builders AND (when risk-priced) 1 cross-vendor Blind Prober concurrently!
    const builderPromises = strategies.map(async (strategy, idx) => {
      const wt = workPool.acquire(`${claim.id}-${strategy}-${idx}`, baseSha);
      try {
        const runRes = await runner.runBuilder({
          claim,
          strategy,
          modelTier: plan.modelTier,
          candidateIndex: idx,
          wtDir: wt.wtDir,
          contextPack: builderPack,
          failureWitness: failureWitnessMap.get(claim.id) ?? '',
        });
        store.recordTokenUsage({
          claimId: claim.id,
          role: 'builder',
          vendor: runRes.vendor,
          model: runRes.model,
          tokens: runRes.tokensUsed,
          cacheHitTokens: runRes.cacheHitTokens,
          durationMs: runRes.durationMs,
        });
        const diff = workPool.extractDiff(wt, `warp(${claim.id}): ${strategy}`);
        if (!diff.changed) return null;
        return store.putChange({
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
          tokensUsed: runRes.tokensUsed,
          durationMs: runRes.durationMs,
        });
      } finally {
        workPool.release(wt);
      }
    });

    const proberPromise = plan.runBlindProber
      ? runner.runBlindProber({
          claim,
          primaryVendor: runner.selectBuilderSpec(plan.modelTier, 0).vendor,
          baseSha,
          repoDir,
          contextPack: proberPack,
        })
      : Promise.resolve(null);

    const [rawCandidates, proberOut] = await Promise.all([Promise.all(builderPromises), proberPromise]);
    const candidates = rawCandidates.filter(Boolean);

    if (proberOut && proberOut.tokensUsed > 0) {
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

    // Adjudicate blind challenges against each candidate (zero prose veto!)
    if (proberOut?.challenges?.length > 0 && adjudicateChallengeFn && candidates.length > 0) {
      for (const chal of proberOut.challenges) {
        const adj = await adjudicateChallengeFn({
          store,
          repoDir,
          candidateSha: candidates[0].headCommit,
          baseSha,
          challenge: { ...chal, claimId: claim.id, proberVendor: proberOut.vendor, proberModel: proberOut.model },
        });
        if (adj.disposition === 'BLOCK' && chal.probe?.id) {
          const cur = store.getClaim(claim.id);
          if (!cur.requiredProbeIds.includes(chal.probe.id)) {
            store.putClaim({ ...cur, requiredProbeIds: [...cur.requiredProbeIds, chal.probe.id] });
          }
        }
      }
    }

    // Kernel-only observation of all candidates (visible + holdout probes)
    const refreshedClaim = store.getClaim(claim.id);
    const evalMap = new Map();
    let lastFailWitness = 'Candidate produced no passing diff';
    for (const cand of candidates) {
      const ev = evaluateClaimProbesFn
        ? await evaluateClaimProbesFn({ store, repoDir, commitSha: cand.headCommit, claim: refreshedClaim, includeHoldout: true })
        : { passed: true, receipts: [] };
      evalMap.set(cand.id, ev);
      if (!ev.passed) {
        const failedRcpt = (ev.receipts ?? []).find((r) => !r.passed);
        lastFailWitness = ev.overfitDetected
          ? `OVERFIT_DETECTED on holdout probe (${failedRcpt?.probeId ?? 'holdout'})`
          : `Probe ${failedRcpt?.probeId ?? 'unknown'} failed (exit ${failedRcpt?.exitCode}): ${failedRcpt?.stderrPreview ?? ''}`;
      }
    }

    const { winner } = selectWinningCandidate(candidates, evalMap);
    return { claim: refreshedClaim, winner, lastFailWitness };
  });

  const outcomes = await Promise.all(claimJobs);

  // Phase 4: Serialized OCC Train Admission + Collateral Fix Sweep + Monotonic Dispute Transition
  const trunkChanges = [];
  for (const { claim, winner, lastFailWitness } of outcomes) {
    if (winner) {
      let admittedSha = winner.headCommit;
      let admittedOk = true;
      if (admitToCandidateTrainFn) {
        const adm = await admitToCandidateTrainFn({
          store,
          repoDir,
          change: winner,
          trunkChanges,
          verifyRebasedFn: async ({ commitSha }) => {
            if (!evaluateClaimProbesFn) return true;
            const re = await evaluateClaimProbesFn({ store, repoDir, commitSha, claim, includeHoldout: true });
            return re.passed;
          },
        });
        admittedOk = adm.admitted;
        if (adm.newCandidateHead) admittedSha = adm.newCandidateHead;
      } else {
        const curFront = store.getFrontier();
        store.setCandidateHead(winner.headCommit, curFront.candidateHead);
      }

      if (admittedOk) {
        trunkChanges.push(winner);
        newlyAdmittedChanges.push(winner);
        store.transitionClaim(claim.id, 'PROVEN');
        summary.proven.push(claim.id);

        if (sweepCollateralFixesFn && evaluateProbeFn) {
          const sweep = await sweepCollateralFixesFn({
            store,
            repoDir,
            candidateSha: admittedSha,
            primaryClaimId: claim.id,
            changeId: winner.id,
            evaluateProbeFn,
          });
          summary.collateralSaved.push(...(sweep.satisfiedClaimIds ?? []));
        }
        continue;
      }
    }

    // Failed or OCC write-conflicted: strictly monotonic repair budget (1 -> 0 -> QUARANTINE)
    const latest = store.getClaim(claim.id);
    if (latest.repairBudgetRemaining > 0) {
      store.transitionClaim(claim.id, 'REPAIR');
      failureWitnessMap.set(claim.id, lastFailWitness);
      summary.repairScheduled.push(claim.id);
    } else {
      store.transitionClaim(claim.id, 'QUARANTINE');
      summary.quarantined.push(claim.id);
    }
  }

  // Phase 5: Advance Verified Frontier (with ddmin causal isolation if batch verifier provided)
  if (newlyAdmittedChanges.length > 0) {
    if (advanceVerifiedTrainFn) {
      const adv = await advanceVerifiedTrainFn({
        store,
        repoDir,
        pendingChanges: newlyAdmittedChanges,
        batchVerifierFn: config.batchVerifierFn ?? (async (_changes, sha) => {
          if (!evaluateClaimProbesFn) return true;
          for (const ch of _changes) {
            const cl = store.getClaim(ch.claimId);
            const res = await evaluateClaimProbesFn({ store, repoDir, commitSha: sha, claim: cl, includeHoldout: true });
            if (!res.passed) return false;
          }
          return true;
        }),
      });
      summary.promotedToVerified.push(...(adv.promotedIds ?? []));
      summary.quarantined.push(...(adv.quarantinedIds ?? []));
      if (adv.advancedTo && evaluateClaimProbesFn) {
        for (const pc of store.listClaims({ state: 'PROVEN' })) {
          const ok = await evaluateClaimProbesFn({ store, repoDir, commitSha: adv.advancedTo, claim: pc, includeHoldout: true });
          if (ok.passed) {
            store.transitionClaim(pc.id, 'LANDED');
            summary.promotedToVerified.push(pc.id);
          }
        }
      }
    } else {
      const front = store.getFrontier();
      const tip = newlyAdmittedChanges[newlyAdmittedChanges.length - 1].headCommit;
      store.setVerifiedHead(tip, front.verifiedHead);
      for (const ch of newlyAdmittedChanges) {
        const cl = store.getClaim(ch.claimId);
        if (cl && cl.state === 'PROVEN') {
          store.transitionClaim(cl.id, 'LANDED');
          summary.promotedToVerified.push(cl.id);
        }
      }
    }
  }

  return summary;
}

export async function runUntilIdle({ store, repoDir, runner, workPool, hooks = {}, config = {}, maxTicks = 20 }) {
  const ticks = [];
  const witnessMap = new Map();
  const mergedConfig = { ...config, failureWitnessMap: witnessMap };

  for (let i = 0; i < maxTicks; i++) {
    const active = store.listClaims().filter((c) => ['OPEN', 'ARMED', 'REPAIR'].includes(c.state));
    if (active.length === 0) break;
    const t = await runKernelTick({ store, repoDir, runner, workPool, hooks, config: mergedConfig });
    ticks.push(t);
    if (t.executed.length === 0 && t.mooted.length === 0) break;
  }

  return {
    ticks,
    snapshot: store.statusSnapshot(),
  };
}
