# Self-Loop v4.0 · Architecture & Seam Contracts

The six import layers (`L0` through `L5`) form a directed acyclic graph organized into four domains in `domains.json` (`foundation`, `context`, `oracle`, `execution`) plus the `src/cli.mjs` adapter. The runtime spans 15,006 LOC, with 14,996 LOC in 17 source modules and 10 in `bin/self-loop`.

CI runs both test suites. `npm test` runs the fast unit and combat test suites including 400-round steady-state checks. `npm run test:soak` runs seven workloads at 20,000 rounds each, checking dispatch retries, promotion and WAL retention, failed attempts, decision prefix stability, setup cache cost, fixed-head receipt compaction and negotiator retention.

The standalone Linux CLI sweeps before and after work commands. Children inherit `SELF_LOOP_TASK` with a digest of the real checkout path, UID and PID namespace, plus the owner's PID and start time. A sweep skips concurrent owners and rechecks target identity before SIGTERM. It reports processes still alive after 250 ms. A hard crash leaves cleanup to the next sweep. Imported `runCli` calls leave the host environment untouched.

Every sweep excludes its own process and the entire chain of callers. Explicit `sweep` reports unmarked processes under this checkout when the working directory was deleted, the parent is PID 1 or the user's systemd, or the process leads a session without a controlling terminal. These clues populate `reportOnly` and never authorize a signal.

## 1. Constitutional Law (Four Pillars & Rigid-vs-Flexible Dichotomy · `W-f771d50ed6`, `D-FOUR-PILLARS-CONSTITUTION`)
- **Four Pillars**: Every change is evaluated from **First Principles**, **Modularity**, **Single Source of Truth**, and **Single Control Plane**. Missing or invalid state defaults fail-closed while preserving raw data; unauthorized dual-track compatibility shims and hardcoded test samples are prohibited; obsolete standing probes escalate solely via `self-loop contest` (zero repair budget spent).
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

## 2. Four First-Principles Quantities (4Q) · `D-FIRST-PRINCIPLES-4Q`

`self-loop status` summarizes the four quantities on the `Physics (4Q)` line. `self-loop metrics --json` returns the following objects.

| Quantity | Source | Interpretation |
| :--- | :--- | :--- |
| **1. Verification Throughput** | `verificationThroughput` from `store.oracleMetrics()` | The `receipts_minted` trigger preserves lifetime receipt counts and probe time across compaction. `probesPerSec` uses that time, while `medianProbeMs` uses retained receipts. `occZeroRetestRate` measures admissions that reused evidence. |
| **2. Intent Channel Bitrate** | `intentBitrate` from `intent.measureIntentBitrate()` and the token ledger | `executableIntentRatio` counts the fraction of live decisions with a registered probe or write fence. `assumedDecisions` counts unresolved interpretations. The owner's A/B answer can retire claims tied only to the rejected reading. |
| **3. Contract Graph Width** | `contractGraphWidth` from `graph.analyzeWorkGraphWidth()` | `maxParallelWidth`, `criticalPathDepth` and `serialBottlenecks` show where a frozen contract could replace an ordering edge. `contractCoverageRatio` measures coverage. |
| **4. Cleanliness / Full-Lifecycle Anti-Entropy** | `cleanliness` from `debt.measureCleanliness()` | `cleanlinessScore` averages the anchored claim ratio, scoped decision ratio, a score for duplicates and dead exports, and a check for zero dead command references. The report also lists probe tier counts and demotion candidates. |

### Negotiation and execution

The import-free L0 `src/negotiator.mjs` (`self-loop/intent/core`) normalizes ASR for sensing while preserving the original utterance. `routeWithAdvisory` accepts foreground judgment about probing. `dispatchNeedsCharter` computes the structural floor from claim count, risk, package roots, contract changes and irreversible actions. The four lines bind a scene, fence, observable check and request for a seal. A digest covers the charter and its claim bindings.

L1 `self-loop/intent` re-exports the portable API and connects it to the store. `detectTrustTier` selects a host signature over `ownerFrame`, a same-UID MAC on a later prompt that answers the code, or unenrolled reporting. `sealStoreCharter` advances a monotonic watermark and links an approved decision or an assumed fast-pass to the claims. SQLite keeps one pending charter, up to eight active seals and 32 history entries. Rejection supersedes the assumption and retires orphaned work.

The CLI calls `gatePathY` before wave registration, individual claim registration, dispatch and admission. A solo diff supplies actual writes. The scheduler checks each charter separately before observing or leasing work and keeps one unbound tactical slot per Owner word window. Blocked claims appear in `prerequisiteBlocked`. `intent audit` supplies tracked files to `classifyWitnesses` and `measureIntentBitrate` for a stricter Quantity 2 report. Ordinary `metrics` retains its existing inputs.

### Context compilation and lookup

`self-loop pack` and `self-loop dispatch` use `graph.compileSeamMap()` on the selected snapshot. The `@SEAMS` section maps the claim's dependencies and inbound callers. `pack.compileContextPack()` places it in the dynamic task so the shared prefix and its hash stay stable. `self-loop where compileContextPack --base HEAD` uses `graph.lookupSymbolWhere()` to join definitions and callers with contracts, claims, probes and decisions. Queries also accept claim or probe IDs. The default builder role redacts holdouts.

### Promotion and evidence reuse

`self-loop promote` starts one `probe.createCertificationSession()` for the entire promotion. The tip runs in parallel, with `--jobs` defaulting to the CPU count capped at eight. Each failed or unknown observation triggers immediate `TIP FAIL` output on stderr in text mode. In JSON mode the result carries the witnesses as `tipFailures`, including the claim, probe, diagnostic and witness path.

For a failing tip, `train.advanceVerifiedTrain()` bisects journal prefixes for the red set of failing claims. It reuses evidence for unchanged inputs and limits the search to the lockfile epoch identified by `probe.detectLockfileEpochFloor()`. If the earliest observable prefix cannot establish a green baseline, the train reports `lockfileEpochBlocked` and `environment-drift` without charging a repair. A surviving tip must pass the full set of applicable obligations before the frontier advances.

### Remote publication and supervisor hooks

`self-loop push` reads the existing frontier and checks tracked worktree changes before contacting the remote. It resolves each source to an object ID and checks the peeled commit against Verified Head with Git ancestry. Passing the pinned object ID to Git preserves annotated tags and prevents a moving local branch from changing the publication. A dry run asks Git to check the remote without updating it. A successful live push appends a `PUSH` event with the remote, requested refs and Verified Head.

`self-loop hook pre-tool` reads Antigravity or Claude Code JSON without initializing a store. It emits no output on allow and a harness-specific denial on stdout with exit code zero. The shell checks inspect literal command positions and hook settings writes without executing the input. A live builder ticket protects the orchestrator checkout. Independently, an enforced repository locks tracked paths in the scope of a presented charter or its claims. The guard also denies access to the Owner key, word ledger and pinned public key, and direct invocation of the prompt hook. A trusted host can separately invoke `self-loop hook user-prompt` on UserPromptSubmit. Capture failures leave the Owner prompt uninterrupted.

### Subtraction and audit

`schema.isTestFilePath()` classifies nested package tests. `debt.scanTree()` caches blob measurements in the state directory. The CLI keeps one set of source export names keyed by blob and extension for the working-tree cleanliness report. Packs pin `@FIXTURES` to the same snapshot as `@SEAMS`.

`selfcheck` measures a private snapshot against its first parent. `admit` checks the submitted range before executing probes. The shared train checks the integrated range, blocks resurrection of a pending retirement and rechecks cleanup evidence on the surviving prefix. A passing preview still needs admission to establish witness validity and consolidation dominance. A trivial subtraction probe or pending retirement re-arms the claim without spending a repair.

The structural gate refuses new exact source or test copies of at least 400 lexemes unless the claim permits copying or consolidates tests. Similar code with renamed identifiers, new wrappers, orphaned exports and added regular expressions raise review alarms. Subtraction also checks mass, retired declarations and references, guard loss, type escapes and new dependencies.

When Verified Head moves, the CLI records one delta in the frontier transaction. The store retains 32 waves and tracks cumulative growth independently. Net non-positive growth since the anchor advances it automatically. A positive reset requires an explicit `promote --budget-decision <id>` backed by a live `owner_directive`. The store verifies the tier and status and records the ID. The operator must choose a directive that authorizes this budget.

`audit.evaluateEntropyDue()` checks growth against the larger of 4,000 tokens and 2% of stock, repeated additive changes, regex surges, test growth and outstanding findings. A due audit prompts review and leaves promotion available. `compileAuditPack()` reads immutable Git objects. `registerAuditFindings()` validates the frontier, write ownership and visible probe IDs in a transaction. Verified cuts settle the corresponding findings.

### Probe lifecycle and consolidation

The probe `tier` is `active | demoted | soak`. New probes default to `active`. Re-registering a probe without a tier preserves its current tier in the same SQLite statement. Routine standing certification selects active probes (excluding permanently retired `supersededBy` probes even under `--full-sweep`), reuses content-addressed stored `PASS` receipts for identical evidence keys (setup producers still cold-check once per session), and short-circuits immediately on any `UNKNOWN` observation across all phases or on `FAIL` during `failFast` prefix trials (tip trials collect the full `FAIL` set for `regressedDecisions` and bisection). `self-loop promote --full-sweep` includes demoted/soak probes and ignores stored or session-imported `PASS` receipts. The SQLite `probe_rent` ledger counts only actually executed consumer observations (cached hits and skipped setup consumers record 0 fake runs, ms, or green streaks). A catch resets the streak and reactivates a demoted (non-superseded) probe in the same transaction.

Temporary probe checkouts and trial setup builds live under a PID-stamped managed scratch root (`<tmp>/self-loop-runtime-<uid>/<pid>-<startTicks>` with `.owner.json`). `self-loop gc` compacts SQLite, reaps settled clean tickets (preserving `CONTESTED` and dirty unharvested worktrees), prunes missing managed worktree registrations, reclaims provably dead-owner scratch directories, and reports unmanaged worktrees and shadow `warp.sqlite` state directories without deleting unmanaged worktrees.

Kernel/control-plane adverse outcomes (`promote` `UNKNOWN`, `contest`, unmanaged worktrees, shadow state dirs, reclaimed crashed scratch dirs) are passively deduplicated into a durable ACID SQLite feedback inbox (`feedback.sqlite`, located under `SELF_LOOP_FEEDBACK_DIR` or `config.json` `feedback.dir` for a shared cross-repo upstream inbox, defaulting to `<stateDir>/feedback/feedback.sqlite`). `self-loop feedback report|list|promote-claim|resolve` closes the loop back into upstream claims, fails closed on corrupt databases, and reopens resolved items on recurrence.

`self-loop consolidate` returns a plan from `debt.planConsolidation()`. Only `--apply` demotes eligible probes. They must be active, unbound to live decisions, have no catches or unique kills and meet the green streak threshold (`--min-promotes`, default 5).

For a test-only claim registered with `--consolidate`, `self-loop admit` rejects changes outside recognized test paths. The kill-set dominance gate in `strength.verifyConsolidationDominance()` requires every mutant killed before consolidation to remain killed afterwards. The result identifies lost kills. If no mutant can be generated, admission reports the missing measurement in `attention`.

### Domain architecture, ratchets, retirements & context hygiene (v3.8)

- **Domain architecture (`domains.json`):** `graph.analyzeDomainArchitecture()` verifies domain ownership, public `entry` boundaries, `adapters`, homonyms, and unresolved specifiers. `self-loop check` always emits `domains` metrics, fails strict vacuous layer checks, and ratchets deep-import growth. `debt.evaluateEntropyGate()` enforces `misplaced-file` / `split-tax`, `zombie-declaration` / `witness-codeleted`, and `testBudget` / `retireTests` with no `<500L` file-line cap.
- **Numeric ratchets, append-only oracles & retirements:** Probes with `--ratchet` parse their last stdout line against parent / promoted watermarks (`probe_watermarks`). Bound probes are append-only (`probe-immutable`) and replaced via `self-loop probe add --supersedes`. `self-loop retire` retires claims/probes and locks unrelated new claims (`unexecuted-retirement`) until owed files are deleted.
- **Write-collision & concurrency isolation:** `graph.detectDispatchCollisions()` blocks colliding same-level `self-loop wave` claims (`wave-write-collision`) and overlapping active `self-loop dispatch` worktrees (`write-collision`), with `--max-concurrency` (`concurrency-cap`).
- **Context hygiene (`self-loop check --context`):** `debt.scanContextHygiene()` audits agent prompt files (`AGENTS.md`, `CLAUDE.md`, `SKILL.md`, north stars, skills) for dead local paths, legacy scripts, dangling wikilinks or markdown imports, shadow brief files, and conflicting file-line-cap or commit rules.

## 3. Generated Module Surface (`self-loop docs --sync` · 0-Byte Drift Gate)

<!-- warp:module-contracts -->
- `src/negotiator.mjs` (L0): `ENVELOPE_RULES`, `charterDecision`, `charterDigest`, `composeProbe`, `createNegotiator`, `dispatchNeedsCharter`, `gateDispatch`, `harvestHints`, `isAuthenticOwnerInput`, `isVacuousCommand`, `lintCharter`, `lintProbe`, `normalizeAsrText`, `overlap`, `ownerFrame`, `readReply`, `renderCharter`, `routeWithAdvisory`, `senseIntent`, `sha256Hex`
- `src/schema.mjs` (L0): `CLAIM_STATES`, `CODE_FILE_RE`, `DECISION_KINDS`, `DEFAULT_STATE_DIR_NAME`, `DIAGNOSTICS`, `FEEDBACK_KINDS`, `FEEDBACK_STATUSES`, `FOUR_PILLARS`, `HOLDOUT_CLEARED_ROLES`, `ISOLATED_CLAIM_STATES`, `JS_TS_FILE_RE`, `KERNEL_MINT`, `NOISE`, `PROBE_TIERS`, `SETTLED_CLAIM_STATES`, `TERMINAL_OR_ISOLATED_STATES`, `TEST_FILE_RE`, `canonicalJson`, `classifyPath`, `cleanGitEnv`, `collectCommitChangedLines`, `collectCommitChangedPaths`, `computeEvidenceKey`, `diagnosticRank`, `formatClaimCommitMessage`, `inferPackageRoot`, `isCodeFilePath`, `isHoldoutClearedRole`, `isIndependentVendor`, `isLinuxOwnerDead`, `isTestFilePath`, `managedWorktreesDir`, `mapLimit`, `normalizeChallenge`, `normalizeChange`, `normalizeClaim`, `normalizeContract`, `normalizeDecision`, `normalizeProbe`, `normalizeReceipt`, `normalizeScopePath`, `normalizeSetup`, `normalizeVendor`, `parseWorktreePorcelain`, `readBlobs`, `readLinuxBootId`, `readLinuxProcessInfo`, `resolveReviewBase`, `scopeCovers`, `scopesIntersect`, `scrubFeedbackText`, `sha256`, `validateCommitShape`
- `src/store.mjs` (L0): `listFeedbackEvents`, `openStore`, `recordFeedbackEvent`, `resolveFeedbackStorePath`, `updateFeedbackEvent`
- `src/debt.mjs` (L1): `PONYTAIL_LADDER_PROMPT`, `countManifestDependencyDelta`, `discoverTestFixtures`, `evaluateEntropyGate`, `harvestShortcuts`, `measureBlob`, `measureCleanliness`, `measureDelta`, `planConsolidation`, `scanContextHygiene`, `scanEntropyDebt`, `scanStructuralCleanliness`, `scanTree`, `traceImports`
- `src/graph.mjs` (L1): `analyzeDomainArchitecture`, `analyzeWorkGraphWidth`, `checkLayerViolations`, `compileSeamMap`, `computeInputClosureHash`, `dependencyCone`, `detectCrossChangeSeams`, `detectDispatchCollisions`, `detectGitRenames`, `diffArchitectureRatchet`, `diffSurfaceSignatures`, `extractCommitContractSurface`, `extractContractSurface`, `findStronglyConnectedComponents`, `lex`, `lookupSymbolWhere`, `readCommitBlobs`, `scanCommitGraph`, `scanModuleGraph`
- `src/intent.mjs` (L1): `ENVELOPE_RULES`, `buildStandingDecisionClaims`, `charterDecision`, `charterDigest`, `checkWriteFences`, `classifyWitnesses`, `composeProbe`, `createNegotiator`, `describeFenceViolation`, `detectTrustTier`, `dispatchNeedsCharter`, `draftStoreCharter`, `gateDispatch`, `gatePathY`, `harvestHints`, `ingestOwnerDirective`, `isAuthenticOwnerInput`, `isVacuousCommand`, `lintCharter`, `lintProbe`, `measureIntentBitrate`, `normalizeAsrText`, `overlap`, `ownerFrame`, `readReply`, `reconcileInterpretations`, `recordOwnerPromptHook`, `renderCharter`, `renderNorthStar`, `resolveIntentQuestion`, `routeWithAdvisory`, `sealStoreCharter`, `senseIntent`, `sha256Hex`, `syncNorthStarFile`, `verifyDecisionLedgerIntegrity`, `verifyOwnerLedgerSeal`, `verifyOwnerWordInLedger`
- `src/pack.mjs` (L1): `SELFCHECK_MANIFEST_FILENAME`, `compileContextPack`, `estimateTokens`, `writeSelfcheckManifest`
- `src/risk.mjs` (L1): `scoreRisk`
- `src/audit.mjs` (L2): `compileAuditPack`, `evaluateEntropyBreaker`, `evaluateEntropyDue`, `registerAuditFindings`
- `src/cluster.mjs` (L2): `buildFailureMatrix`, `checkClaimSatisfied`, `isCleanupClaim`, `sweepCollateralFixes`
- `src/probe.mjs` (L2): `FLAKY_REASON`, `adjudicateChallenge`, `certifyStanding`, `createCertificationSession`, `createManagedTempDir`, `createManagedTempDirSync`, `defaultLockfileSetup`, `detectLockfileEpochFloor`, `ensureSafeRuntimeBaseDir`, `evaluateClaimProbes`, `evaluateProbe`, `evictSetupCache`, `getManagedScratchRoot`, `managedRuntimeBaseDir`, `materializeCommit`, `probeProfile`, `publishSetupEntry`, `reconcileWorkspaceResources`, `runShellCommand`
- `src/strength.mjs` (L2): `evaluateSessionCorpus`, `generateConeMutants`, `maskNonCode`, `measureMutationStrength`, `verifyConsolidationDominance`
- `src/twin.mjs` (L2): `TwinMissError`, `TwinTimeoutError`, `createTwinReplayer`, `detectTwinDrift`, `recordTwinInteraction`
- `src/runners.mjs` (L3): `collectChangedFiles`, `createAgentRunner`, `createWorktreePool`, `detectDefaultModelPool`, `formatClaimCommitMessage`, `inspectCommitDiff`, `parseAgentOutput`, `selectWinningCandidate`, `validateCommitShape`
- `src/train.mjs` (L3): `admitToCandidateTrain`, `advanceVerifiedTrain`, `checkContractSurfaces`, `checkOccCompatibility`, `ddminFaults`, `formatClaimCommitMessage`, `isContestedChange`, `partitionContestedChanges`, `settleProvisionalClaims`, `validateCommitShape`
- `src/scheduler.mjs` (L4): `runKernelTick`, `runUntilIdle`
- `src/cli.mjs` (L5): `CLI_COMMANDS`, `ENVELOPE_RULES`, `buildStandingDecisionClaims`, `charterDecision`, `charterDigest`, `checkWriteFences`, `classifyWitnesses`, `composeProbe`, `createNegotiator`, `describeFenceViolation`, `detectTrustTier`, `dispatchNeedsCharter`, `draftStoreCharter`, `gateDispatch`, `gatePathY`, `harvestHints`, `ingestOwnerDirective`, `isAuthenticOwnerInput`, `isVacuousCommand`, `lintCharter`, `lintProbe`, `measureIntentBitrate`, `normalizeAsrText`, `overlap`, `ownerFrame`, `readReply`, `reconcileInterpretations`, `recordOwnerPromptHook`, `renderCharter`, `renderCommandHelp`, `renderGeneratedDocBlocks`, `renderNorthStar`, `resolveIntentQuestion`, `routeWithAdvisory`, `runCli`, `sealStoreCharter`, `senseIntent`, `sha256Hex`, `syncGeneratedDocs`, `syncNorthStarFile`, `verifyDecisionLedgerIntegrity`, `verifyOwnerLedgerSeal`
<!-- /warp:module-contracts -->

## 4. Generated CLI Command Registry (`self-loop`)

<!-- warp:cli-commands -->
- `self-loop init [--repo <dir>] [--timeout-ms <n>] [--git-refs <glob,..>] [--auto-setup]` — Initialize .warp store & auto-detect agent CLIs
- `self-loop fix --id <id> --title "<t>" --probe "<cmd>" [--scope <f,..>] [--decisions <D,..>] [--timeout-ms <n>] [--pin-oracle] [--tier <t>] [--subtract] [--retire <path[#sym],..>] [--bad <sha>] [--min-tokens <n>] [--consolidate] [--mutate <f,..>] [--allow-clone]` — Register bug/feature claim + probe in one step
- `self-loop claim add --id <id> --probes <P,..> [--scope <f,..>] [--decisions <D,..>] [--allow-amend] [--subtract] [--retire <path[#sym],..>] [--bad <sha>] [--min-tokens <n>] [--consolidate] [--mutate <f,..>] [--allow-clone]` — Register or amend a behavioral claim
- `self-loop probe add --id <id> --cmd "<cmd>" [--reads <f,..>] [--timeout-ms <n>] [--git-refs <glob,..>] [--shareable] [--exclusive] [--holdout] [--tier <t>]` — Register an executable probe
- `self-loop retire --id <R> [--claims <id|prefix*,..>] [--probes <id,..>] [--files <glob,..>] [--word <W>] [--text "<t>"]` — Retire claims and probes, and owe the deletion of files: no new claim registers until a claim executes it
- `self-loop intent [sense|probe|charter|seal|audit|add|show|reconcile|resolve] [--route X|R2|Y|FAST] [--charter <C>] [--id <D>] [--word <W>] [--text "<t>"] [--probes <P,..>] [--deny-writes <glob,..>] [--supersedes <D>] [--file <input.json>] [--choice A|B|reject]` — Route requests, lint probes, present and seal charters, audit witnesses and resolve Owner decisions in NORTH_STAR.md
- `self-loop matrix [--base <sha>] [--json]` — Run Failure Matrix: moot fixed bugs & cluster root causes
- `self-loop contract [freeze|verify|list] [--id <C>] [--owns <f,..>] [--depends <C,..>] [--commit <sha>] [--signatures|--no-signatures] [--unfrozen] [--json]` — Freeze, verify & list commit-pinned exported surfaces that let slices build in parallel
- `self-loop wave --file <plan.json>` — Register a whole feature at once: decisions (intent add flags), contracts (contract freeze flags), claims (fix flags + after), probe profile
- `self-loop dispatch --claim <id> [--role builder|prober] [--reset]` — Create an isolated builder worktree + pack file and print the hand-off (the lead never edits product files)
- `self-loop pack --claim <id> [--role builder|prober|reviewer] [--commit <sha>] [--base <sha>] [--page <n>] [--json]` — Compile commit-pinned O(B) context pack with its @SEAMS map or context-blind reviewer diff pack (hides holdouts)
- `self-loop where <query> [--base <sha>] [--role builder|prober|reviewer|lead] [--json]` — Locate a symbol, claim or probe in under 150 tokens: definition, callers, contracts, claims/probes & decisions
- `self-loop selfcheck --claim <id> [--manifest <path>]` — Run visible probes on the current worktree via private Git index
- `self-loop strength --claim <id> [--commit <sha>] [--base <sha>] [--max-mutants <n>]` — Measure diff-targeted JS/TS mutation strength
- `self-loop twin record|replay|drift --cassette <path> ...` — Record, replay, and drift-check boundary twins
- `self-loop watch --max-gap-ms <n> [--for-ms <n>] [--min-events <n>] [--require-full-window] -- <cmd>` — Kernel-timed liveness probe: fail when an output stream goes silent longer than the bound
- `self-loop verify --claim <id> [--commit <sha>] [--json]` — Clean-checkout Kernel observation + holdout check
- `self-loop challenge --claim <id> --commit <sha> [--cmd "<cmd>"] [--pillar <p> --evidence "<file>:<line> <why>"]` — Zero-veto adversarial challenge and cross-vendor four-pillars diff adjudication
- `self-loop contest --claim <id> --probe <probeId> --reason "<why>" [--json]` — Escalate a claim conflicting with a standing probe to CONTESTED without spending repair budget
- `self-loop feedback report|list|promote-claim|resolve [--kind <k>] [--title "<t>"] [--summary "<s>"] [--id <fb-id>] [--json]` — Record, inspect, promote or resolve durable upstream kernel feedback issues
- `self-loop admit --claim <id> [--commit <sha>] [--base <sha>] [--tokens <n>] [--json]` — Atomic candidate admission via merge-first OCC + collateral sweep
- `self-loop promote [--verify-cmd "<cmd>"] [--verify-timeout-ms <n>] [--target <branch>] [--jobs <n>] [--full-sweep] [--budget-decision <id>] [--json]` — Certify standing obligations in parallel, stream tip failures, isolate the red set & advance Verified Head
- `self-loop push [--remote <name|url>] [--dry-run] [--wait-ci] [--ci-timeout-ms <n>] [--json] [<ref>...]` — Publish only Verified Head certified refs to a Git remote (blocks unpromoted commits, dirty trees & force-pushes)
- `self-loop hook pre-tool|user-prompt [--harness auto|antigravity|claude]` — Record Owner prompts or guard trust files, pending scope, push, hook settings and active dispatches
- `self-loop run [--max-ticks <n>] [--concurrency <k>] [--target <br>]` — Autonomous incremental execution loop
- `self-loop check [--base <sha>] [--commit <sha>] [--strict] [--docs] [--context] [--json]` — Architecture layer DAG, domain boundaries, iterative SCC cycle ratchet, doc sync & context hygiene gate
- `self-loop docs [--check|--sync] [--json]` — Verify or synchronize deterministic generated documentation blocks
- `self-loop gc [--json]` — Trigger bounded frontier & byte-ring .warp compaction
- `self-loop sweep [--dry-run] [--json]` — Stop abandoned Linux task descendants and report ambiguous services in this checkout
- `self-loop entropy [--base <sha>] [--commit <sha>] [--json]` — Measure token mass, clones and structural debt, or changes since a base
- `self-loop audit [--since <ref>] [--commit <sha>] [--max-packs <n>] [--file <findings.json>] [--json]` — Compile read-only audit packs or register data-only cleanup findings
- `self-loop debt [--json]` — Harvest deliberate shortcut: and lubricate: tags
- `self-loop consolidate [--apply] [--min-promotes <n>] [--json]` — Plan anti-rot consolidation: unanchored claims, zero-rent probes, duplicate blocks, dead exports & stale docs
- `self-loop metrics [--json]` — Measure the four first-principles quantities: verification throughput, intent bitrate, contract graph width & cleanliness
- `self-loop status [--json]` — Display live kernel frontier, claim states & honest token ledger
<!-- /warp:cli-commands -->

