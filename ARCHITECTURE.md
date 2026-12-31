# Self-Loop structural map
`SKILL.md` is the single governing meta-document.
`domains.json` defines ownership, public entries and adapters.
Layers L0..L5 define the dependency DAG from foundation to CLI.
Regenerate this export map with `self-loop check --repo . --sync-docs`.

<!-- warp:module-contracts -->
- `src/schema.mjs` (L0): `CLAIM_STATES`, `CODE_FILE_RE`, `DECISION_KINDS`, `DEFAULT_STATE_DIR_NAME`, `DIAGNOSTICS`, `FEEDBACK_KINDS`, `FEEDBACK_STATUSES`, `FOUR_PILLARS`, `ISOLATED_CLAIM_STATES`, `JS_TS_FILE_RE`, `KERNEL_MINT`, `LEX_KINDS`, `NOISE`, `PROBE_TIERS`, `SETTLED_CLAIM_STATES`, `TERMINAL_OR_ISOLATED_STATES`, `TEST_FILE_RE`, `canonicalJson`, `classifyPath`, `cleanGitEnv`, `collectCommitChangedLines`, `collectCommitChangedPaths`, `computeEvidenceKey`, `diagnosticRank`, `formatClaimCommitMessage`, `inferPackageRoot`, `isCodeFilePath`, `isHoldoutClearedRole`, `isIndependentVendor`, `isLinuxOwnerDead`, `isTestFilePath`, `langOfExt`, `lexCode`, `listCommitTree`, `managedWorktreesDir`, `mapLimit`, `normalizeChallenge`, `normalizeChange`, `normalizeClaim`, `normalizeContract`, `normalizeDecision`, `normalizeProbe`, `normalizeReceipt`, `normalizeScopePath`, `normalizeVendor`, `parseWorktreePorcelain`, `readBlobs`, `readLinuxBootId`, `readLinuxProcessInfo`, `resolveReviewBase`, `scopeCovers`, `scopesIntersect`, `scrubFeedbackText`, `sha256`, `validateCommitShape`
- `src/store.mjs` (L0): `listFeedbackEvents`, `openStore`, `recordFeedbackEvent`, `updateFeedbackEvent`
- `src/debt.mjs` (L1): `discoverTestFixtures`, `evaluateEntropyGate`, `measureBlob`, `measureDelta`, `readAgnosticPolicy`, `scanContextHygiene`, `scanObjectAgnosticism`, `scanTree`
- `src/graph.mjs` (L1): `analyzeDomainArchitecture`, `analyzeWorkGraphWidth`, `checkLayerViolations`, `claimDomains`, `compileSeamMap`, `detectCrossChangeSeams`, `detectDispatchCollisions`, `detectGitRenames`, `diagnoseArchitecture`, `diffArchitectureRatchet`, `diffSurfaceSignatures`, `evaluateArchitectureCohesion`, `extractCommitContractSurface`, `findStronglyConnectedComponents`, `lex`, `scanCommitGraph`, `scanModuleGraph`
- `src/intent.mjs` (L1): `ENVELOPE_RULES`, `buildStandingDecisionClaims`, `checkWriteFences`, `classifyWitnesses`, `describeFenceViolation`, `ingestOwnerDirective`, `isAuthenticOwnerInput`, `renderNorthStar`, `syncNorthStarFile`, `verifyDecisionLedgerIntegrity`
- `src/pack.mjs` (L1): `SELFCHECK_MANIFEST_FILENAME`, `compileContextPack`, `estimateTokens`, `writeSelfcheckManifest`
- `src/cluster.mjs` (L2): `buildFailureMatrix`, `isCleanupClaim`, `sweepCollateralFixes`
- `src/probe.mjs` (L2): `FLAKY_REASON`, `adjudicateChallenge`, `certifyStanding`, `createCertificationSession`, `ensureSafeRuntimeBaseDir`, `evaluateClaimProbes`, `evaluateProbe`, `isProbeOffDuty`, `reconcileWorkspaceResources`
- `src/runners.mjs` (L3): `collectChangedFiles`, `createWorktreePool`, `formatClaimCommitMessage`, `gitRaw`, `gitSha`, `inspectCommitDiff`, `snapshotWorktree`, `updateGitRef`, `validateCommitShape`
- `src/train.mjs` (L3): `admitBatch`, `admitToCandidateTrain`, `advanceVerifiedTrain`, `checkContractSurfaces`, `checkOccCompatibility`, `contractDrift`, `ddminFaults`, `formatClaimCommitMessage`, `isContestedChange`, `partitionContestedChanges`, `settleProvisionalClaims`, `validateCommitShape`
- `src/scheduler.mjs` (L4): `UNFINISHED`, `admitClaims`, `describeContractDrift`, `dispatchClaims`, `evaluateEntropyBreaker`, `leadEdits`, `promoteClaims`, `reapTickets`, `runSelfcheck`, `sweepTasks`, `taskScope`
- `src/cli.mjs` (L5): `CLI_COMMANDS`, `renderCommandHelp`, `runCli`, `syncGeneratedDocs`
<!-- /warp:module-contracts -->
