# Self-Loop v3.4 (Warp Kernel) · Architecture & Seam Contracts

Progressive-disclosure architecture map. Strict forward-only 6-group execution DAG (`L0 -> L1 -> L2 -> L3 -> L4 -> L5`, grouped conceptually into 4 tiers).

## 1. Constitutional Law (Rigid-vs-Flexible Dichotomy · `W-f771d50ed6`)
- **Hard Code Physics (100% invariant, 0% false refusal)**:
  1. Only Kernel observes green (`Receipt` minted from isolated checkout with `objects/info/alternates` + private `refs`; 3-valued `PASS | FAIL | UNKNOWN`).
  2. Schema has NO prose blocker field (`Challenge` blocks ONLY via witnessed reproducible failing public-surface `Probe`).
  3. Monotonic dispute FSM (`repairBudgetRemaining` starts at `1`, strictly non-increasing; `UNKNOWN`/infra/rebase never deducts budget; exhausted -> `QUARANTINE`; superseded decisions -> `RETIRED`).
  4. Merge-first base-relative `OCC` + atomic SQLite admission journal + red-first fail-fast prefix bisection / `ddmin` + standing `Decision` probe ratchet at `promote`.
  5. Owner provenance isolation (`owner_directive` / `approved_principle` immutable to agents; subagent envelopes rejected; deterministic `denyWrites` / `writeScope` fences enforced before probe execution).
  6. Zero-leak Monorepo probe isolation (per-entry shadow `node_modules` rewriting workspace symlinks into the clean checkout, projected-`reads` bounded `setup` cache with per-trial cold `promote` rebuilds, private reachable-tag + `shallow` Git snapshot, and `K=4` fixed-frontier receipt window).
  7. Frozen contract surfaces (`contract freeze` pins a commit's exported symbols; `admit` refuses an unauthorized change as `contract-drift` (before any probe runs while the candidate head is the builder's base, else on the merged tree), a merge-only drift is a free rebase, and only a claim with `allowContractUpdate` re-pins, which forces `OCC` re-verification of concurrent consumers).
- **Flexible Model Intelligence (0% arbitrary numeric code blocks)**:
  - No `<500L` file caps, no `0-comment` refusals, no mechanical hunk-stripping, no fixed rigid workflow for every task.
  - Continuous risk pricing (`T0_DIRECT` 1-shot 0-Critic -> `T1_BLIND_PROBE` parallel -> `T2_ARENA` K-way race with lubrication/subtraction candidate) + persistent SQLite progress-epoch circuit-breaker minimizes total tokens (`W-ebefe66c61`, `W-51b350e053`).

## 2. The Three First-Principles Quantities (`self-loop metrics` · `D-FIRST-PRINCIPLES-3Q`)

Once code generation is free, three quantities bound the system. Each has one seam that moves it and one meter that reads it from the store:

| Quantity | Seam | Meter (`self-loop metrics --json`) |
| :--- | :--- | :--- |
| **1. Verification Throughput** | `probe.createCertificationSession()` is created once per `promote` and passed to every `certifyStanding` trial: evidence observed cold once in a promotion answers each bisection / `ddmin` prefix whose probes read the same content | `verificationThroughput` from `store.oracleMetrics()`: lifetime `totalReceipts` / `pass` / `fail` / `unknown` and `totalProbeMs` kept by the `receipts_minted` trigger on table `oracle_telemetry` (untouched by retention), `medianProbeMs` of the retained receipts, `flakyProbes`, `totalAdmissions` (journaled) and `occZeroRetestAdmissions` (the train's `zeroRetest` verdict) |
| **2. Intent Channel Bitrate** | `intent.reconcileInterpretations()` stores a disputed reading as an `assumed` hypothesis and raises one impact-ranked A/B question; `intent.resolveIntentQuestion()` turns one owner bit into a live `owner_directive` and retires the claims built only on the rejected reading | `intentBitrate` from `intent.measureIntentBitrate()`: `executableIntentRatio` (live decisions with a registered probe or a `denyWrites` fence), `uncheckedHardDecisions`, `assumedDecisions`, plus the ledger's `promptCacheHitRate` |
| **3. Contract Graph Width** | `graph.extractCommitContractSurface()` + `train.checkContractSurfaces()`: a frozen surface replaces an `after` edge, so consumers build beside their provider | `contractGraphWidth` from `graph.analyzeWorkGraphWidth()`: `maxParallelWidth` (largest antichain level), `criticalPathDepth`, `parallelismRatio`, `contractCoverageRatio` and the `serialBottlenecks` a new contract would remove |

## 3. Generated Module Surface (`self-loop docs --sync` · 0-Byte Drift Gate)

<!-- warp:module-contracts -->
- `src/schema.mjs` (L0): `CHANGE_STRATEGIES`, `CLAIM_STATES`, `DECISION_KINDS`, `DECISION_STATUSES`, `DECISION_TIERS`, `DIAGNOSTICS`, `KERNEL_MINT`, `NOISE`, `PROBE_SURFACES`, `PROBE_VERDICTS`, `canonicalJson`, `cleanGitEnv`, `computeEvidenceKey`, `computeIssueKey`, `diagnosticRank`, `mapLimit`, `normalizeChallenge`, `normalizeChange`, `normalizeClaim`, `normalizeContract`, `normalizeDecision`, `normalizeProbe`, `normalizeReceipt`, `normalizeScopePath`, `normalizeSetup`, `scopeCovers`, `scopesIntersect`, `sha256`
- `src/store.mjs` (L0): `openStore`
- `src/debt.mjs` (L1): `PONYTAIL_LADDER_PROMPT`, `countManifestDependencyDelta`, `harvestShortcuts`
- `src/graph.mjs` (L1): `SELF_LOOP_LAYERS`, `analyzeWorkGraphWidth`, `checkLayerViolations`, `computeInputClosureHash`, `dependencyCone`, `detectGitRenames`, `diffArchitectureRatchet`, `extractCommitContractSurface`, `extractContractSurface`, `findStronglyConnectedComponents`, `scanCommitGraph`, `scanModuleGraph`
- `src/intent.mjs` (L1): `buildStandingDecisionClaims`, `checkWriteFences`, `compareDecisions`, `describeFenceViolation`, `ingestOwnerDirective`, `isAuthenticOwnerInput`, `measureIntentBitrate`, `reconcileInterpretations`, `renderNorthStar`, `resolveIntentQuestion`, `syncNorthStarFile`
- `src/pack.mjs` (L1): `SELFCHECK_MANIFEST_FILENAME`, `compileContextPack`, `estimateTokens`, `writeSelfcheckManifest`
- `src/risk.mjs` (L1): `scoreRisk`
- `src/cluster.mjs` (L2): `buildFailureMatrix`, `checkClaimSatisfied`, `runFailureMatrix`, `sweepCollateralFixes`
- `src/probe.mjs` (L2): `FLAKY_REASON`, `TIMEOUT_EXIT_CODE`, `adjudicateChallenge`, `certifyStanding`, `createCertificationSession`, `evaluateClaimProbes`, `evaluateProbe`, `evictSetupCache`, `materializeCommit`, `probeProfile`, `publishSetupEntry`, `runShellCommand`
- `src/strength.mjs` (L2): `evaluateSessionCorpus`, `generateConeMutants`, `maskNonCode`, `measureMutationStrength`
- `src/twin.mjs` (L2): `TwinMissError`, `TwinTimeoutError`, `createTwinReplayer`, `detectTwinDrift`, `loadCassette`, `recordTwinInteraction`, `twinRequestKey`
- `src/runners.mjs` (L3): `collectChangedFiles`, `createAgentRunner`, `createWorktreePool`, `detectDefaultModelPool`, `inspectCommitDiff`, `parseAgentOutput`, `pickIndependentVendor`, `selectWinningCandidate`
- `src/train.mjs` (L3): `admitCandidate`, `admitToCandidateTrain`, `advanceVerifiedTrain`, `checkContractSurfaces`, `checkOccCompatibility`, `ddminFaults`, `settleProvisionalClaims`
- `src/scheduler.mjs` (L4): `runKernelTick`, `runUntilIdle`
- `src/cli.mjs` (L5): `CLI_COMMANDS`, `renderCommandHelp`, `renderGeneratedDocBlocks`, `runCli`, `syncGeneratedDocs`
<!-- /warp:module-contracts -->

## 4. Generated CLI Command Registry (`self-loop` / `warp`)

<!-- warp:cli-commands -->
- `self-loop init [--repo <dir>] [--timeout-ms <n>] [--git-refs <glob,..>]` — Initialize .warp store & auto-detect agent CLIs
- `self-loop fix --id <id> --title "<t>" --probe "<cmd>" [--scope <f,..>] [--decisions <D,..>] [--timeout-ms <n>] [--pin-oracle]` — Register bug/feature claim + probe in one step
- `self-loop claim add --id <id> --probes <P,..> [--scope <f,..>] [--decisions <D,..>] [--allow-amend]` — Register or amend a behavioral claim
- `self-loop probe add --id <id> --cmd "<cmd>" [--reads <f,..>] [--timeout-ms <n>] [--git-refs <glob,..>] [--shareable] [--exclusive] [--holdout]` — Register an executable probe
- `self-loop intent [add|show|reconcile|resolve] [--id <D>] [--word <W>] [--text "<t>"] [--probes <P,..>] [--deny-writes <glob,..>] [--supersedes <D>] [--file <interpretations.json>] [--choice A|B|reject]` — Record authentic Owner decision cards, reconcile interpretations into one A/B question, resolve it with one owner bit & render NORTH_STAR.md
- `self-loop matrix [--base <sha>] [--json]` — Run Failure Matrix: moot fixed bugs & cluster root causes
- `self-loop contract [freeze|verify|list] [--id <C>] [--owns <f,..>] [--depends <C,..>] [--commit <sha>] [--unfrozen] [--json]` — Freeze, verify & list commit-pinned exported surfaces that let slices build in parallel
- `self-loop wave --file <plan.json>` — Register a whole feature at once: decisions (intent add flags), contracts (contract freeze flags), claims (fix flags + after), probe profile
- `self-loop dispatch --claim <id> [--role builder|prober] [--reset]` — Create an isolated builder worktree + pack file and print the hand-off (the lead never edits product files)
- `self-loop pack --claim <id> [--role builder|prober] [--base <sha>] [--page <n>] [--json]` — Compile commit-pinned O(B) context pack (hides holdouts)
- `self-loop selfcheck --claim <id> [--manifest <path>]` — Run visible probes on the current worktree via private Git index
- `self-loop strength --claim <id> [--commit <sha>] [--base <sha>] [--max-mutants <n>]` — Measure diff-targeted JS/TS mutation strength
- `self-loop twin record|replay|drift --cassette <path> ...` — Record, replay, and drift-check boundary twins
- `self-loop watch --max-gap-ms <n> [--for-ms <n>] [--min-events <n>] [--require-full-window] -- <cmd>` — Kernel-timed liveness probe: fail when an output stream goes silent longer than the bound
- `self-loop verify --claim <id> [--commit <sha>] [--json]` — Clean-checkout Kernel observation + holdout check
- `self-loop challenge --claim <id> --commit <sha> [--cmd "<cmd>"]` — Zero-veto adversarial challenge adjudication
- `self-loop admit --claim <id> [--commit <sha>] [--base <sha>] [--tokens <n>] [--json]` — Atomic candidate admission via merge-first OCC + collateral sweep
- `self-loop promote [--verify-cmd "<cmd>"] [--verify-timeout-ms <n>] [--target <branch>] [--json]` — Certify standing obligations, red-first bisect & advance Verified Head
- `self-loop run [--max-ticks <n>] [--concurrency <k>] [--target <br>]` — Autonomous incremental execution loop
- `self-loop check [--base <sha>] [--commit <sha>] [--strict] [--docs] [--json]` — Architecture layer DAG, iterative SCC cycle ratchet & doc sync gate
- `self-loop docs [--check|--sync] [--json]` — Verify or synchronize deterministic generated documentation blocks
- `self-loop gc [--json]` — Trigger bounded frontier & byte-ring .warp compaction
- `self-loop debt [--json]` — Harvest deliberate shortcut: and lubricate: tags
- `self-loop metrics [--json]` — Measure the three first-principles quantities: verification throughput, intent bitrate & contract graph width
- `self-loop status [--json]` — Display live kernel frontier, claim states & honest token ledger
<!-- /warp:cli-commands -->

