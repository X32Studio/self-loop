# Self-Loop v3 (Warp Kernel) · Architecture & Seam Contracts

Progressive-disclosure architecture map (`<= 120` lines). Strict forward-only dependency layers: `L0 -> L1 -> L2 -> L3`.

## 1. Constitutional Law (Rigid-vs-Flexible Dichotomy · `W-f771d50ed6`)
- **Hard Code Physics (100% invariant, 0% false refusal)**:
  1. Only Kernel observes green (`Receipt` minted from clean checkout exit code).
  2. Schema has NO prose blocker field (`Challenge` blocks ONLY via failing public-surface `Probe`).
  3. Monotonic dispute FSM (`repairBudgetRemaining` starts at `1`, strictly non-increasing; exhausted -> `QUARANTINE`).
  4. Logical/file Read-Write Set OCC (`writes_trunk ∩ (reads_change ∪ writes_change) === ∅` -> 0-retest fast land).
  5. Owner provenance isolation (`owner_directive` / `approved_principle` immutable to agents; subagent envelopes rejected).
- **Flexible Model Intelligence (0% arbitrary numeric code blocks)**:
  - No `<500L` file caps, no `0-comment` refusals, no mechanical hunk-stripping, no fixed rigid workflow for every task.
  - Continuous risk pricing (`T0_DIRECT` 1-shot 0-Critic -> `T1_BLIND_PROBE` parallel -> `T2_ARENA` K-way race with lubrication/subtraction candidate) minimizes total tokens via first-time-right execution (`W-ebefe66c61`).

## 2. Layer Map & Module Contracts

### Layer 0 · Foundation (`src/schema.mjs`, `src/store.mjs`) — Zero internal imports
- `src/schema.mjs`: `canonicalJson(v)`, `sha256(s)`, `computeEvidenceKey({probeId,command,inputClosureHash,envHash})`, `computeIssueKey({claimId,rootCauseCluster})`, `normalizeDecision(d)`, `normalizeContract(c)`, `normalizeProbe(p)`, `normalizeClaim(c)`, `normalizeChange(ch)`, `normalizeReceipt(r)`, `normalizeChallenge(c)`.
- `src/store.mjs`: `openStore(rootDir)` backed by `node:sqlite` WAL (`busy_timeout = 5000`) + post-COMMIT `events.jsonl` outbox. Exports `tx`, frontier CAS (`getFrontier`, `setCandidateHead`, `setVerifiedHead`), transactional `admissions` journal (`recordAdmission`, `listAdmissions`, `replaceAdmissionsAfter`), CRUD for `Decision/Contract/Probe/Claim/Change/Receipt/Challenge`, monotonic `transitionClaim` (with `{ spendBudget, cause }` and `CONTESTED` state), non-ABA monotonic `acquireLease/releaseLease/reapExpiredLeases/reapOrphanedRacingClaims`, honest `recordTokenUsage` (`NULL` when unmeasured), `recordDuplicateSaved`, `statusSnapshot`.

### Layer 1 · Graph, Intent, Context & Risk (`src/graph.mjs`, `src/intent.mjs`, `src/pack.mjs`, `src/risk.mjs`) — Imports L0 only
- `src/graph.mjs`:
  - `scanModuleGraph(repoDir, files?) -> { nodes: Map<string,{imports:string[],exports:string[],layer:number}>, reverse: Map<string,string[]> }`
  - `dependencyCone(graph, seedFiles) -> { forward: string[], reverse: string[], all: string[] }`
  - `extractContractSurface(repoDir, files) -> { exports: Record<string,string[]>, hash: string }`
  - `computeInputClosureHash(repoDir, reads, graph?) -> string`
  - `checkLayerViolations(graph, layerRules) -> { ok: boolean, violations: {from,to,fixHint}[] }`
- `src/intent.mjs`:
  - `isAuthenticOwnerInput(rawText, meta?) -> { ok: boolean, reason?: string, cleanText: string }`
  - `ingestOwnerDirective(store, { wordId, rawText, scope, kind? }) -> Decision`
  - `renderNorthStar(decisions) -> string`
  - `reconcileInterpretations(store, { wordId, rawText, interpretations }) -> { admitted: Decision[], assumed: Decision[], questions: {question,optionA,optionB,impactScore}[] }`
- `src/pack.mjs`:
  - `compileContextPack({ store, repoDir, claim, role, tokenBudget? }) -> { prefixHash, stablePrefix, dynamicTask, visibleProbes, totalEstimatedTokens }`
- `src/risk.mjs`:
  - `scoreRisk({ coneSize, irreversibility, probeStrength, ambiguity, priorFailures }) -> { risk, tier, kCandidates, includeSubtractionCandidate, modelTier, requireHoldout, runConeMutation }`

### Layer 2 · Oracle, Twins, Strength & Clustering (`src/probe.mjs`, `src/twin.mjs`, `src/strength.mjs`, `src/cluster.mjs`) — Imports L0, L1
- `src/probe.mjs`:
  - `evaluateProbe({ store, repoDir, commitSha, probe, graph?, env? }) -> { receipt, cacheHit, flakyQuarantined }`
  - `evaluateClaimProbes({ store, repoDir, commitSha, claim, includeHoldout }) -> { passed, visiblePassed, holdoutPassed, overfitDetected, receipts, cacheHits }`
  - `adjudicateChallenge({ store, repoDir, candidateSha, baseSha, challenge }) -> { disposition: 'BLOCK'|'NOTE'|'DEDUP', receipt? }`
- `src/twin.mjs`:
  - `recordTwinInteraction(cassettePath, { boundary, request, response })`
  - `createTwinReplayer(cassettePath) -> { replay(boundary, request), stats() }`
  - `detectTwinDrift({ cassettePath, liveRunner }) -> { drifted: boolean, mismatches: object[] }`
- `src/strength.mjs`:
  - `generateConeMutants(sourceCode, filePath, maxMutants?) -> { id, description, mutatedCode }[]`
  - `measureMutationStrength({ repoDir, targetFiles, probes, maxMutants? }) -> { total, killed, killRate, surviving, probeKills: Record<string,string[]> }`
  - `evaluateSessionCorpus({ corpus, classifier }) -> { total, falseRefusals, falseAccepts, passed }`
- `src/cluster.mjs`:
  - `buildFailureMatrix({ store, repoDir, baseSha, claims }) -> { matrix, clusters: { clusterId, signature, claimIds: string[], representativeClaimId: string }[] }`
  - `sweepCollateralFixes({ store, repoDir, candidateSha, primaryClaimId, changeId }) -> { satisfiedClaimIds: string[], canceledCount: number, estimatedTokensSaved: number }`

### Layer 3 · Train, Runners, Scheduler & CLI (`src/train.mjs`, `src/runners.mjs`, `src/scheduler.mjs`, `src/cli.mjs`) — Imports L0..L2
- `src/train.mjs`:
  - `checkOccCompatibility({ baseChanges, candidateChange }) -> { fastPath: boolean, readConflicts: string[], writeConflicts: string[], contractConflicts: string[] }`
  - `admitToCandidateTrain({ store, repoDir, change, verifyIntersected }) -> { admitted: boolean, newCandidateHead?: string, zeroRetest: boolean, reason?: string }`
  - `advanceVerifiedTrain({ store, repoDir, pendingChanges, batchVerifier }) -> { advancedTo: string|null, promotedIds: string[], quarantinedIds: string[], conflicts: {changeIds:string[],probeId?:string}[] }`
  - `ddminFaults(items, testBatchFn) -> items`
- `src/runners.mjs`:
  - `createWorktreePool(repoDir, workRoot) -> { acquire(id, baseSha), extractDiff(wt), release(wt) }`
  - `selectWinningCandidate(candidates, resultsByCandidate) -> { winner, ranking }`
  - `createAgentRunner(config) -> { runBuilder(ctx), runBlindProber(ctx) }`
- `src/scheduler.mjs`:
  - `runKernelTick({ store, repoDir, runner, workPool, config }) -> TickSummary`
  - `runUntilIdle({ store, repoDir, runner, workPool, config, maxTicks? }) -> RunReport`
- `src/cli.mjs`: `self-loop` / `warp` (`init | intent | fix | matrix | pack | selfcheck | strength | twin | verify | challenge | admit | promote | run | check | debt | status`)
