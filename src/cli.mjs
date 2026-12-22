#!/usr/bin/env node
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { exec, execFileSync, spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { DEFAULT_STATE_DIR_NAME, ISOLATED_CLAIM_STATES, PROBE_TIERS, SETTLED_CLAIM_STATES, scopeCovers, cleanGitEnv, isIndependentVendor, isLinuxOwnerDead, isTestFilePath, managedWorktreesDir, readLinuxProcessInfo, resolveReviewBase, sha256 } from './schema.mjs';
import { measureMutationStrength, verifyConsolidationDominance } from './strength.mjs';
import { createTwinReplayer, detectTwinDrift, recordTwinInteraction } from './twin.mjs';
import { listFeedbackEvents, openStore, recordFeedbackEvent, updateFeedbackEvent } from './store.mjs';
import { createWorktreePool, createAgentRunner, detectDefaultModelPool, inspectCommitDiff } from './runners.mjs';
import { runUntilIdle } from './scheduler.mjs';
import { compileAuditPack, evaluateEntropyBreaker, evaluateEntropyDue, registerAuditFindings } from './audit.mjs';
import { discoverTestFixtures, evaluateEntropyGate, harvestShortcuts, measureCleanliness, measureDelta, planConsolidation, scanContextHygiene, scanEntropyDebt, scanStructuralCleanliness, scanTree } from './debt.mjs';
import * as probeMod from './probe.mjs';
import * as clusterMod from './cluster.mjs';
import * as trainMod from './train.mjs';
import * as packMod from './pack.mjs';
import * as intentMod from './intent.mjs';
export { ENVELOPE_RULES, isAuthenticOwnerInput, sha256Hex, ownerFrame, normalizeAsrText, senseIntent, routeWithAdvisory, overlap, harvestHints, composeProbe,
  lintProbe, isVacuousCommand, charterDigest, lintCharter, renderCharter, charterDecision, readReply, dispatchNeedsCharter, gateDispatch, createNegotiator,
  ingestOwnerDirective, checkWriteFences, describeFenceViolation, buildStandingDecisionClaims, verifyDecisionLedgerIntegrity, measureIntentBitrate,
  renderNorthStar, syncNorthStarFile, reconcileInterpretations, resolveIntentQuestion, classifyWitnesses, recordOwnerPromptHook,
  verifyOwnerLedgerSeal, detectTrustTier, draftStoreCharter, sealStoreCharter, gatePathY } from './intent.mjs';
import * as graphMod from './graph.mjs';
const hooks = {
  ...probeMod,
  ...clusterMod,
  ...trainMod,
  ...packMod,
  ...intentMod,
  ...graphMod,
  admitToCandidateTrain: admitTracked,
};
function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const [a, next] = [argv[i], argv[i + 1]];
    if (a === '--') { flags['--'] = argv.slice(i + 1); break; }
    if (!a.startsWith('--')) positional.push(a);
    else if (a.includes('=')) flags[a.slice(2, a.indexOf('='))] = a.slice(a.indexOf('=') + 1);
    else if (!next || next.startsWith('--') || BOOLEAN_FLAGS.has(a.slice(2))) flags[a.slice(2)] = true;
    else { flags[a.slice(2)] = next; i++; }
  }
  return { positional, flags };
}
const PROBE_FLAGS = {
  'timeout-ms <n>': 'Kill the probe after n ms (default: config probe.timeoutMs, else 30000)',
  'git-refs <glob,..>': 'Host refs the probe may read as a private snapshot, e.g. "refs/tags/*" or "*" (default: config probe.gitRefs)',
  'surface <s>': 'cli | http | ui | lib | corpus | static', 'twin <path>': 'Boundary twin cassette to replay',
  'reads <f,..>': 'Files the probe depends on (its cache key); default: the whole tree',
  'shareable': 'One run may serve several claims', 'exclusive': 'Never run concurrently with another probe',
  'pin-sha <sha>': 'Commit the oracle files are restored from', 'pin-paths <f,..>': 'Oracle files restored before the probe runs',
  'tier <t>': 'active (owed at every promote; default, or the tier the probe already has) | demoted | soak (owed only at promote --full-sweep and when its claim lands)',
  'ratchet': 'Numeric probe: its last stdout line may never rise above the parent / promoted watermark', 'ratchet-target <n>': 'Value the ratchet works toward', 'ratchet-up': 'The value may never fall instead',
};
const CLEANUP_FLAGS = {
  'subtract': 'Require a net token reduction outside tests, or in tests for a test-only cut',
  'retire <path[#sym],..>': 'Retire these paths or declarations and require subtraction',
  'retires <path[#sym],..>': 'Alias of --retire',
  'bad <sha>': 'Historical ancestor where a probe must fail before passing on the integrated change',
  'min-tokens <n>': 'Minimum reduction for subtraction (default 1)',
  'mutate <f,..>': 'Product files to mutate for test consolidation',
  'allow-clone': 'Allow an intentional copy of a large code block',
  'consolidate': 'Test-only consolidation: admit refuses a product edit, and a mutant the standing probes killed that the consolidated ones no longer kill',
  'test-budget <n>': 'Most test lines the change may add', 'retire-tests': 'The change retires tests: it may add none',
};
const CLAIM_FLAGS = {
  'charter <C>': 'Sealed charter covering this claim',
  'id <id>': 'Claim id', 'title "<t>"': 'One-line statement of the behavior', 'scope <f,..>': 'Files/dirs the work is expected in (context cone; not a fence)',
  'write-scope <f,..>': 'Strict allow-list: a change writing outside it is refused at admit',
  'after <id,..>': 'Claims this one builds on: dispatch waits until they are admitted',
  'depends-on <id,..>': 'Alias of --after',
  'decisions <D,..>': 'Decision cards served; their probes become obligations of this claim', 'risk <0..1>': 'Declared risk (routes T0/T1/T2)',
  'allow-oracle-update': 'The change may edit pinned oracle files', 'allow-amend': 'Re-open a LANDED / QUARANTINE / RETIRED claim',
  'contracts <C,..>': 'Frozen contracts the work builds against: pinned in its pack, and a provider update re-verifies it at admit',
  'allow-contract-update': 'This claim is the provider: it may change a frozen exported surface, which admit then re-pins',
  ...CLEANUP_FLAGS,
};
export const CLI_COMMANDS = [
  { cmd: 'init', usage: 'self-loop init [--repo <dir>] [--timeout-ms <n>] [--git-refs <glob,..>] [--auto-setup]', summary: 'Initialize .warp store & auto-detect agent CLIs',
    flags: { 'concurrency <k>': 'Default builder concurrency', 'timeout-ms <n>': 'Default probe timeout in .warp/config.json', 'git-refs <glob,..>': 'Default private Git ref patterns (default: refs/tags/*)',
      'auto-setup': 'Write the install the lockfile implies (npm ci | pnpm | yarn) into probe.setup: node_modules is then built per commit, never linked from the host' } },
  { cmd: 'fix', usage: 'self-loop fix --id <id> --title "<t>" --probe "<cmd>" [--scope <f,..>] [--decisions <D,..>] [--timeout-ms <n>] [--pin-oracle] [--tier <t>] [--subtract] [--retire <path[#sym],..>] [--bad <sha>] [--min-tokens <n>] [--consolidate] [--mutate <f,..>] [--allow-clone]', summary: 'Register bug/feature claim + probe in one step',
    flags: { ...CLAIM_FLAGS, 'probe "<cmd>"': 'Acceptance command: RED before the change, GREEN after', 'holdout-probe "<cmd>"': 'Hidden probe of the same behavior (never shown to builders)',
      'probe-id <id>': 'Probe id (default P-<claim id>)', 'pin-oracle': 'Pin --reads (or --pin-paths) to the verified head', ...PROBE_FLAGS } },
  { cmd: 'claim', usage: 'self-loop claim add --id <id> --probes <P,..> [--scope <f,..>] [--decisions <D,..>] [--allow-amend] [--subtract] [--retire <path[#sym],..>] [--bad <sha>] [--min-tokens <n>] [--consolidate] [--mutate <f,..>] [--allow-clone]', summary: 'Register or amend a behavioral claim',
    flags: { ...CLAIM_FLAGS, 'probes <P,..>': 'Required probe ids' } },
  { cmd: 'probe', usage: 'self-loop probe add --id <id> --cmd "<cmd>" [--reads <f,..>] [--timeout-ms <n>] [--git-refs <glob,..>] [--shareable] [--exclusive] [--holdout] [--tier <t>]', summary: 'Register an executable probe',
    flags: { 'id <id>': 'Probe id', 'cmd "<cmd>"': 'Shell command; exit 0 is green', 'holdout': 'Hide from builders', 'pure <bool>': 'false: never cache its receipts', ...PROBE_FLAGS,
      'supersedes <id>': 'Replace bound probe <id>: claims in flight and live decisions follow, the old one is demoted', 'word <W>': 'Owner word authorizing --supersedes (verified in an enforced repo)' } },
  { cmd: 'retire', usage: 'self-loop retire --id <R> [--claims <id|prefix*,..>] [--probes <id,..>] [--files <glob,..>] [--word <W>] [--text "<t>"]', summary: 'Retire claims and probes, and owe the deletion of files: no new claim registers until a claim executes it',
    flags: { 'id <R>': 'Retirement id', 'claims <id|prefix*,..>': 'Claims to retire', 'probes <id,..>': 'Probes to unbind and demote', 'files <glob,..>': 'Tracked files whose deletion is owed',
      'word <W>': 'Owner word authorizing it (verified in an enforced repo)', 'text "<t>"': 'Why, in the owner\'s words' } },
  { cmd: 'intent', usage: 'self-loop intent [sense|probe|charter|seal|audit|add|show|reconcile|resolve] [--route X|R2|Y|FAST] [--charter <C>] [--id <D>] [--word <W>] [--text "<t>"] [--probes <P,..>] [--deny-writes <glob,..>] [--supersedes <D>] [--file <input.json>] [--choice A|B|reject]',
    summary: 'Route requests, lint probes, present and seal charters, audit witnesses and resolve Owner decisions in NORTH_STAR.md',
    flags: { 'route <path>': 'Host advisory X | R2 | Y | FAST', 'claims <n|ids>': 'Planned count for sense or charter claim ids', 'risk <0..1>': 'Planned risk',
      'options <A|B>': 'Two concrete samples (pipe-separated or JSON array)', 'dilemma <text>': 'Concrete boundary case',
      'charter <C>': 'Presented charter to seal', 'scene <text>': 'Concrete scene', 'fence <text>': 'Prohibition', 'verify <text>': 'Observable check',
      'id <D>': 'Decision id (resolve: the assumed decision the answer is about)', 'word <W>': 'Owner word id this card quotes', 'text "<t>"': 'The decision, in the owner\'s words', 'kind <k>': 'goal | non-goal | invariant | journey | preference | threat',
      'scope <f,..>': 'Where the card applies (default *)', 'probes <P,..>': 'Probes that check it; inherited by every claim that serves it',
      'deny-writes <glob,..>': 'Write fence: no admitted change may touch these paths while the card is live', 'supersedes <D>': 'Retire an earlier card',
      'file <input.json>': 'Probe, charter, signed event or reconcile: [{ "vendor", "cards": [{ "kind", "key", "text", "polarity", "option", "scope", "blastRadius" }] }]',
      'choice <c>': 'resolve: A | confirm (keep the assumed card), B | override (replace it), reject (not wanted at all); default confirm',
      'option-text "<t>"': 'resolve: text of the card that replaces the assumed one (default: the owner\'s words)' } },
  { cmd: 'matrix', usage: 'self-loop matrix [--base <sha>] [--json]', summary: 'Run Failure Matrix: moot fixed bugs & cluster root causes', flags: { 'base <sha>': 'Commit to observe (default: candidate head)', 'jobs <n>': 'Parallel probes' } },
  { cmd: 'contract', usage: 'self-loop contract [freeze|verify|list] [--id <C>] [--owns <f,..>] [--depends <C,..>] [--commit <sha>] [--signatures|--no-signatures] [--unfrozen] [--json]', summary: 'Freeze, verify & list commit-pinned exported surfaces that let slices build in parallel',
    flags: { 'id <C>': 'Contract id (verify: only this one)', 'owns <f,..>': 'Files/dirs whose exported symbols are the contract', 'depends <C,..>': 'Contracts this one builds on',
      'commit <sha>': 'Commit the surface is read from (default: candidate head, else verified head, else HEAD)',
      'signatures': 'Hash normalized export signatures alongside names (auto-enabled for .rs files)',
      'no-signatures': 'Hash export names only, even for .rs files',
      'unfrozen': 'Pin the surface for OCC without refusing a change to it' } },
  { cmd: 'wave', usage: 'self-loop wave --file <plan.json>', summary: 'Register a whole feature at once: decisions (intent add flags), contracts (contract freeze flags), claims (fix flags + after), probe profile',
    flags: { ...CLEANUP_FLAGS, 'charter <C>': 'Sealed charter covering the wave', 'allow-overlap': 'Allow overlapping write cones in the same parallel wave level', 'file <plan.json>': 'Cleanup flags supply claim defaults. With mode=occam every claim requires a cleanup contract. { "probe": {..profile..}, "decisions": [{id, text, kind, denyWrites, ..}], "contracts": [{id, owns, depends}], "claims": [{id, title, probe, after, writeScope, contracts, ..}] }' } },
  { cmd: 'dispatch', usage: 'self-loop dispatch --claim <id> [--role builder|prober] [--reset]', summary: 'Create an isolated builder worktree + pack file and print the hand-off (the lead never edits product files)',
    flags: { 'claim <id>': 'Claim to hand off', 'role <r>': 'builder (default) | prober', 'budget <tokens>': 'Pack token budget', 'reset': 'Discard an existing unharvested dispatch worktree and re-dispatch cleanly',
      'budget-decision <id>': 'Live owner directive authorizing additive dispatch while the entropy hard breaker is active',
      'max-concurrency <n>': 'Max concurrent active builder worktrees (default: config maxConcurrency, else 4)', 'allow-overlap': 'Override active write-cone collision check' } },
  { cmd: 'pack', usage: 'self-loop pack --claim <id> [--role builder|prober|reviewer] [--commit <sha>] [--base <sha>] [--page <n>] [--json]', summary: 'Compile commit-pinned O(B) context pack with its @SEAMS map or context-blind reviewer diff pack (hides holdouts)',
    flags: { 'claim <id>': 'Claim', 'role <r>': 'builder | prober | reviewer', 'commit <sha>': 'Candidate commit to diff (for --role reviewer)', 'base <sha>': 'Snapshot or diff base commit', 'page <n>': 'Decision card page', 'budget <tokens>': 'Token budget', 'worktree': 'Read the working tree instead of a commit', 'manifest [path]': 'Also write the selfcheck manifest' } },
  { cmd: 'where', usage: 'self-loop where <query> [--base <sha>] [--role builder|prober|reviewer|lead] [--json]', summary: 'Locate a symbol, claim or probe in under 150 tokens: definition, callers, contracts, claims/probes & decisions',
    flags: { 'query <q>': 'Symbol name, claim id or probe id (same as the positional <query>)', 'base <sha>': 'Read this commit instead of the working tree', 'role <r>': 'builder (default: holdout redacted) | reviewer (holdout redacted) | prober | lead' } },
  { cmd: 'selfcheck', usage: 'self-loop selfcheck --claim <id> [--manifest <path>]', summary: 'Run visible probes on the current worktree via private Git index', flags: { 'claim <id>': 'Claim', 'manifest <path>': 'Manifest written by pack/dispatch', 'jobs <n>': 'Parallel probes' } },
  { cmd: 'strength', usage: 'self-loop strength --claim <id> [--commit <sha>] [--base <sha>] [--max-mutants <n>]', summary: 'Measure diff-targeted JS/TS mutation strength', flags: { 'claim <id>': 'Claim', 'commit <sha>': 'Commit to mutate', 'base <sha>': 'Diff base', 'max-mutants <n>': 'Mutant budget' } },
  { cmd: 'twin', usage: 'self-loop twin record|replay|drift --cassette <path> ...', summary: 'Record, replay, and drift-check boundary twins',
    flags: { 'cassette <path>': 'Cassette file', 'boundary <name>': 'Boundary name', 'request <json>': 'Request', 'response <json>': 'Response to record', 'metadata <json>': 'Metadata', 'strict': 'Miss is an error', 'live-cmd "<cmd>"': 'Live boundary for drift', 'cmd "<cmd>"': 'Alias of --live-cmd' } },
  { cmd: 'watch', usage: 'self-loop watch --max-gap-ms <n> [--for-ms <n>] [--min-events <n>] [--require-full-window] -- <cmd>', summary: 'Kernel-timed liveness probe: fail when an output stream goes silent longer than the bound',
    flags: { 'max-gap-ms <n>': 'Longest silence allowed between output lines, before first line, and before exit', 'for-ms <n>': 'Observe this long, then stop the command (default 4x the gap)', 'min-events <n>': 'Fewest lines that must arrive (default 2)', 'require-full-window': 'Fail if the command exits before --for-ms elapses' } },
  { cmd: 'verify', usage: 'self-loop verify --claim <id> [--commit <sha>] [--json]', summary: 'Clean-checkout Kernel observation + holdout check', flags: { 'claim <id>': 'Claim', 'commit <sha>': 'Commit (default HEAD)', 'no-holdout': 'Skip holdout probes', 'jobs <n>': 'Parallel probes', 'require-complete': 'UNKNOWN is not green' } },
  { cmd: 'challenge', usage: 'self-loop challenge --claim <id> --commit <sha> [--cmd "<cmd>"] [--pillar <p> --evidence "<file>:<line> <why>"]', summary: 'Zero-veto adversarial challenge and cross-vendor four-pillars diff adjudication',
    flags: { 'claim <id>': 'Claim', 'commit <sha>': 'Candidate commit', 'cmd "<cmd>"': 'Red probe that proves the objection', 'id <id>': 'Challenge id', 'base <sha>': 'Green-witness or diff base', 'vendor <v>': 'Prober/reviewer vendor', 'model <m>': 'Prober/reviewer model',
      'pillar <p>': 'Four-pillars violation: case-overfit | boundary-coupling | dual-truth | dual-control-plane',
      'evidence "<file>:<line> <why>"': 'Added/modified diff line anchor proving the four-pillars violation',
      'notes "<t>"': 'Non-blocking note (e.g. FOUR-PILLARS-CLEAN)', 'probe-id <id>': 'Probe id', 'surface <s>': 'Probe surface', 'holdout': 'Keep the probe hidden', 'siblings <sha,..>': 'Sibling candidates', 'require-green-witness': 'Bind only if green somewhere', 'timeout-ms <n>': 'Probe timeout' } },
  { cmd: 'contest', usage: 'self-loop contest --claim <id> --probe <probeId> --reason "<why>" [--json]', summary: 'Escalate a claim conflicting with a standing probe to CONTESTED without spending repair budget',
    flags: { 'claim <id>': 'Claim id to contest', 'probe <probeId>': 'Registered probe id locking conflicting or obsolete behavior', 'reason "<why>"': 'Concise reason for Owner/Lead ruling' } },
  { cmd: 'feedback', usage: 'self-loop feedback report|list|promote-claim|resolve [--kind <k>] [--title "<t>"] [--summary "<s>"] [--id <fb-id>] [--json]', summary: 'Record, inspect, promote or resolve durable upstream kernel feedback issues',
    flags: { 'kind <k>': 'bug | rigidity | missing-primitive | oracle-conflict | friction', 'title "<t>"': 'Concise issue title', 'summary "<s>"': 'Sanitized summary (no secrets, env or holdouts)',
      'operation <op>': 'Kernel command/operation affected', 'reason <r>': 'Normalized reason code', 'publish-gh': 'Also publish via gh issue create (keeps local entry if offline)',
      'gh-repo <owner/repo>': 'Target GitHub repository for --publish-gh', 'status <s>': 'list filter: open | promoted | resolved | all', 'id <fb-id>': 'Feedback entry id', 'dir <path>': 'Override feedback inbox directory',
      'claim-id <id>': 'promote-claim: explicit claim id', 'probes <P,..>': 'promote-claim: required probe ids', 'decisions <D,..>': 'promote-claim: decision ids',
      'scope <f,..>': 'promote-claim: file scope', 'note "<t>"': 'resolve: optional resolution note' } },
  { cmd: 'admit', usage: 'self-loop admit --claim <id> [--commit <sha>] [--base <sha>] [--tokens <n>] [--json]', summary: 'Atomic candidate admission via merge-first OCC + collateral sweep',
    flags: { 'claim <id>': 'Claim', 'commit <sha>': 'Builder commit (default: the HEAD of the worktree `dispatch` created)', 'base <sha>': 'Commit the builder started from', 'tokens <n>': 'Measured tokens',
      'solo': 'The lead wrote this change itself in the orchestrator checkout (recorded as vendor=lead)', 'allow-green-base': 'Admit although every probe was already green on the base (behavior-preserving change)',
      'change-id <id>': 'Change id', 'strategy <s>': 'direct | repair | arena_*', 'reads <f,..>': 'OCC read set', 'vendor <v>': 'Builder vendor', 'model <m>': 'Builder model', 'cache-tokens <n>': 'Cache-hit tokens', 'sweep': 'Sweep every open claim, not only the cluster', 'jobs <n>': 'Parallel probes',
      'require-commit-shape': 'With --commit: refuse unless it is one commit with a structured message (config admit.requireCommitShape)' } },
  { cmd: 'promote', usage: 'self-loop promote [--verify-cmd "<cmd>"] [--verify-timeout-ms <n>] [--target <branch>] [--jobs <n>] [--full-sweep] [--budget-decision <id>] [--json]', summary: 'Certify standing obligations in parallel, stream tip failures, isolate the red set & advance Verified Head',
    flags: { 'verify-cmd "<cmd>"': 'Whole-repo build/e2e command run on the candidate head', 'verify-timeout-ms <n>': 'Its timeout (default: config probe.timeoutMs, else 30000)', 'target <branch>': 'Branch to fast-forward',
      'jobs <n>': 'Parallel probes (default: CPU count, at most 8)', 'budget-decision <id>': 'Live owner directive authorizing this growth budget', 'full-sweep': 'Also certify demoted and soak probes',
      'require-review': 'Refuse unless every pending change has a challenge from a vendor other than its builder (config review.requireCrossVendor)' } },
  { cmd: 'push', usage: 'self-loop push [--remote <name|url>] [--dry-run] [--wait-ci] [--ci-timeout-ms <n>] [--json] [<ref>...]', summary: 'Publish only Verified Head certified refs to a Git remote (blocks unpromoted commits, dirty trees & force-pushes)',
    flags: { 'remote <name|url>': 'Git remote name or URL (default: origin)', 'dry-run': 'Verify frontier & remote fast-forward eligibility without pushing',
      'wait-ci': 'Wait for remote GitHub Actions CI on Verified Head and fail closed on red or timeout', 'ci-timeout-ms <n>': 'Max wait for --wait-ci in ms (default: 600000)' } },
  { cmd: 'hook', usage: 'self-loop hook pre-tool|user-prompt [--harness auto|antigravity|claude]', summary: 'Record Owner prompts or guard trust files, pending scope, push, hook settings and active dispatches',
    flags: { 'harness <h>': 'auto (default) | antigravity | claude' } },
  { cmd: 'run', usage: 'self-loop run [--max-ticks <n>] [--concurrency <k>] [--target <br>]', summary: 'Autonomous incremental execution loop', flags: { 'max-ticks <n>': 'Tick budget', 'concurrency <k>': 'Parallel builders', 'target <br>': 'Branch to fast-forward' } },
  { cmd: 'check', usage: 'self-loop check [--base <sha>] [--commit <sha>] [--strict] [--docs] [--context] [--json]', summary: 'Architecture layer DAG, domain boundaries, iterative SCC cycle ratchet, doc sync & context hygiene gate',
    flags: { 'base <sha>': 'Ratchet base', 'commit <sha>': 'Commit to check', 'strict': 'Fail on cycle growth', 'docs': 'Also check generated docs',
      'context': 'Also audit prompt-injection context files for dead paths, dangling links, shadow briefs & conflicting rules' } },
  { cmd: 'docs', usage: 'self-loop docs [--check|--sync] [--json]', summary: 'Verify or synchronize deterministic generated documentation blocks', flags: { 'check': 'Exit 1 on drift', 'sync': 'Rewrite the generated blocks' } },
  { cmd: 'gc', usage: 'self-loop gc [--json]', summary: 'Trigger bounded frontier & byte-ring .warp compaction', flags: {} },
  { cmd: 'sweep', usage: 'self-loop sweep [--dry-run] [--json]', summary: 'Stop abandoned Linux task descendants and report ambiguous services in this checkout',
    flags: { 'dry-run': 'List candidates without sending signals' } },
  { cmd: 'entropy', usage: 'self-loop entropy [--base <sha>] [--commit <sha>] [--json]', summary: 'Measure token mass, clones and structural debt, or changes since a base',
    flags: { 'base <sha>': 'Measure a delta from this commit', 'commit <sha>': 'Measure this commit (default working tree)' } },
  { cmd: 'audit', usage: 'self-loop audit [--since <ref>] [--commit <sha>] [--max-packs <n>] [--file <findings.json>] [--json]', summary: 'Compile read-only audit packs or register data-only cleanup findings',
    flags: { 'since <ref>': 'Start of the churn interval', 'commit <sha>': 'Snapshot to audit (default verified head or HEAD)', 'max-packs <n>': 'Limit package briefs (default 4)', 'file <findings.json>': 'Register findings against existing visible probes' } },
  { cmd: 'debt', usage: 'self-loop debt [--json]', summary: 'Harvest deliberate shortcut: and lubricate: tags', flags: {} },
  { cmd: 'consolidate', usage: 'self-loop consolidate [--apply] [--min-promotes <n>] [--json]', summary: 'Plan anti-rot consolidation: unanchored claims, zero-rent probes, duplicate blocks, dead exports & stale docs',
    flags: { 'apply': 'Demote the zero-rent probes (reversible: a later red re-activates one; nothing else is changed)', 'min-promotes <n>': 'Green promotions in a row, with no catch and no unique mutant kill, before a probe is zero-rent (default 5)' } },
  { cmd: 'metrics', usage: 'self-loop metrics [--json]', summary: 'Measure the four first-principles quantities: verification throughput, intent bitrate, contract graph width & cleanliness', flags: {} },
  { cmd: 'status', usage: 'self-loop status [--json]', summary: 'Display live kernel frontier, claim states & honest token ledger', flags: {} },
  { cmd: 'help', usage: 'self-loop help [<command>]', summary: 'Show CLI command reference', flags: {} },
];
const GLOBAL_FLAGS = { 'repo <dir>': 'Repository (default: cwd)', 'state <dir>': 'Kernel state directory (default: <repo>/.warp)', 'json': 'Machine-readable output', 'help': 'Show this command\'s flags' };
const BOOLEAN_FLAGS = new Set(
  [...CLI_COMMANDS.flatMap((c) => Object.keys(c.flags)), ...Object.keys(GLOBAL_FLAGS)]
    .filter((spec) => !spec.includes(' '))
);
const flagName = (spec) => spec.split(' ')[0];
export function renderCommandHelp(cmd) {
  const c = CLI_COMMANDS.find((entry) => entry.cmd === cmd);
  const rows = (table) => Object.entries(table).map(([spec, text]) => `  --${spec.padEnd(26)} ${text}`);
  return [c.usage, c.summary, '', 'Flags:', ...rows(c.flags), '', 'Global:', ...rows(GLOBAL_FLAGS)].join('\n');
}
function unknownFlags(cmd, flags) {
  const known = new Set([...Object.keys(CLI_COMMANDS.find((c) => c.cmd === cmd).flags), ...Object.keys(GLOBAL_FLAGS)].map(flagName));
  known.add('--');
  for (const alias of ['decision', 'probe']) if (known.has(alias + 's')) known.add(alias);
  return Object.keys(flags).filter((key) => !known.has(key)).map((key) => {
    const near = [...known].find((k) => k !== '--' && (k.startsWith(key) || key.startsWith(k) || k.replace(/-/g, '') === key.replace(/[-_]/g, '').toLowerCase()));
    return `--${key}${near ? ` (did you mean --${near}?)` : ''}`;
  });
}
const VALID_COMMAND_SET = new Set(CLI_COMMANDS.map((c) => c.cmd));
const BANNER = 'Self-Loop v4.0';

export function renderGeneratedDocBlocks(repoDir) {
  const g = graphMod.scanModuleGraph(repoDir, ['src']);
  const byLayer = new Map();
  for (const [file, node] of [...g.nodes.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!file.startsWith('src/')) continue;
    const layer = node.layer >= 0 ? node.layer : 99;
    if (!byLayer.has(layer)) byLayer.set(layer, []);
    byLayer.get(layer).push({ file, exports: node.exports });
  }
  const moduleLines = [
    '<!-- warp:module-contracts -->',
    ...([...byLayer.entries()].sort(([a], [b]) => a - b).flatMap(([layer, mods]) =>
      mods.map((m) => `- \`${m.file}\` (L${layer}): ${m.exports.map((e) => `\`${e}\``).join(', ')}`))),
    '<!-- /warp:module-contracts -->',
  ].join('\n');
  const cliLines = [
    '<!-- warp:cli-commands -->',
    ...CLI_COMMANDS.filter((c) => c.cmd !== 'help').map((c) => `- \`${c.usage}\` — ${c.summary}`),
    '<!-- /warp:cli-commands -->',
  ].join('\n');
  return { moduleContractsBlock: moduleLines, cliCommandsBlock: cliLines };
}

export function syncGeneratedDocs(repoDir, { checkOnly = false, files = ['ARCHITECTURE.md', 'README.md', 'SKILL.md'] } = {}) {
  const { moduleContractsBlock, cliCommandsBlock } = renderGeneratedDocBlocks(repoDir);
  const replacements = [
    [/<!-- warp:module-contracts -->[\s\S]*?<!-- \/warp:module-contracts -->/g, moduleContractsBlock],
    [/<!-- warp:cli-commands -->[\s\S]*?<!-- \/warp:cli-commands -->/g, cliCommandsBlock],
  ];
  const driftedFiles = [];
  const updatedFiles = [];
  for (const rel of files) {
    const abs = path.join(repoDir, rel);
    if (!fs.existsSync(abs)) continue;
    const before = fs.readFileSync(abs, 'utf8');
    let after = before;
    for (const [pattern, block] of replacements) {
      after = after.replace(pattern, block);
    }
    if (after !== before) {
      driftedFiles.push(rel);
      if (!checkOnly) {
        const tmp = `${abs}.tmp.${process.pid}`;
        fs.writeFileSync(tmp, after, 'utf8');
        fs.renameSync(tmp, abs);
        updatedFiles.push(rel);
      }
    }
  }
  return { ok: driftedFiles.length === 0, driftedFiles, updatedFiles };
}
function ensureGitExclude(repoDir) {
  try {
    const excludeFile = path.resolve(repoDir, git(repoDir, ['rev-parse', '--git-common-dir']).trim(), 'info', 'exclude');
    fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
    const cur = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
    if (!cur.split('\n').some((l) => ['.warp', '.warp/'].includes(l.trim()))) fs.appendFileSync(excludeFile, (cur.endsWith('\n') || !cur ? '' : '\n') + '.warp/\n', 'utf8');
  } catch { /* not a git directory */ }
}
function gitSha(repoDir, ref = 'HEAD') {
  return execFileSync('git', ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], { cwd: repoDir, env: cleanGitEnv(), encoding: 'utf8' }).trim();
}
function updateGitRef(repoDir, refName, sha) {
  if (sha) try { git(repoDir, ['update-ref', refName, sha]); } catch { /* a repository without refs */ }
}
function git(repoDir, args, extraEnv = {}) {
  return execFileSync('git', args, { cwd: repoDir, env: cleanGitEnv(extraEnv), encoding: 'utf8', stdio: 'pipe', maxBuffer: 64 * 1024 * 1024 });
}
function branchTip(repoDir, branch) {
  const ref = 'refs/heads/' + branch;
  git(repoDir, ['check-ref-format', ref]);
  return git(repoDir, ['for-each-ref', '--format=%(refname) %(objectname)', ref])
    .split('\n').find(line => line.startsWith(ref + ' '))?.split(' ')[1] ?? null;
}
function promoteBranchToSha(repoDir, branch, sha, expected) {
  const ref = 'refs/heads/' + branch;
  const deferred = reason => ({ published: false, syncDeferred: true, reason });
  if (branchTip(repoDir, branch) !== expected) return deferred('target-changed');
  if (expected === sha) return { published: true, syncDeferred: false };
  if (expected && spawnSync('git', ['merge-base', '--is-ancestor', expected, sha], { cwd: repoDir, env: cleanGitEnv() }).status !== 0) {
    return deferred('non-fast-forward');
  }
  const current = git(repoDir, ['branch', '--show-current']).trim();
  if (current === branch) {
    const files = (...args) => git(repoDir, ['diff', '--name-only', '--no-renames', '-z', ...args]).split('\0').filter(Boolean);
    const incoming = new Set(files(expected, sha));
    if ([...files('--cached'), ...files()].some(file => incoming.has(file))) return deferred('worktree-not-ready');
    if (branchTip(repoDir, branch) !== expected) return deferred('target-changed');
    try {
      git(repoDir, ['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', sha]);
    } catch {
      return deferred('worktree-not-ready');
    }
  } else {
    if (git(repoDir, ['worktree', 'list', '--porcelain', '-z']).split('\0').includes('branch ' + ref)) {
      return deferred('checked-out-elsewhere');
    }
    try {
      git(repoDir, ['update-ref', ref, sha, expected ?? '0'.repeat(sha.length)]);
    } catch (err) {
      if (branchTip(repoDir, branch) !== expected) return deferred('target-changed');
      throw err;
    }
  }
  return { published: true, syncDeferred: false };
}
async function runTwin(repoDir, sub, flags) {
  const cassettePath = path.resolve(repoDir, flags.cassette);
  const boundary = flags.boundary;
  const request = JSON.parse(flags.request ?? 'null');
  let result;
  if (sub === 'record') {
    result = recordTwinInteraction(cassettePath, { boundary, request, response: JSON.parse(flags.response),
      metadata: flags.metadata ? JSON.parse(flags.metadata) : undefined });
  } else if (sub === 'replay') {
    const twin = createTwinReplayer(cassettePath, { strict: Boolean(flags.strict) });
    result = { response: twin.replay(boundary, request), stats: twin.stats() };
  } else if (sub === 'drift') {
    const cmd = flags['live-cmd'] ?? flags.cmd;
    if (!cmd || !fs.existsSync(cassettePath)) throw new Error('twin drift requires an existing --cassette and --live-cmd');
    result = await detectTwinDrift({
      cassettePath,
      liveRunner: async (boundary, request) => {
        const response = await new Promise((resolve, reject) => {
          const child = exec(cmd, {
            cwd: repoDir, encoding: 'utf8', timeout: 30_000,
            env: { ...process.env, WARP_TWIN_BOUNDARY: boundary, WARP_TWIN_REQUEST: JSON.stringify(request) },
          }, (error, stdout) => error ? reject(error) : resolve(stdout));
          child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
          child.stdin.end(JSON.stringify({ boundary, request }));
        });
        return JSON.parse(response);
      },
    });
  } else throw new Error('Expected twin record, replay or drift');
  console.log(JSON.stringify(result, null, 2));
  return result.drifted ? 1 : 0;
}
const manifestName = packMod.SELFCHECK_MANIFEST_FILENAME ?? '.warp-selfcheck.json';
function positiveInteger(raw, name) {
  if (raw === true || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new Error('Expected a positive integer for --' + name);
  }
  return Number(raw);
}
function cleanupFields(repoDir, flags, occam = false) {
  const paths = value => {
    if (value === true) throw new Error('Expected a path list for --retire or --mutate');
    return value ? listFlag(value) : [];
  };
  const enabled = value => value === true || value === 'true';
  const retire = [...paths(flags.retire), ...paths(flags.retires)].map(target => target.replace(/:([\w$]+)$/, '#$1'));
  const subtract = enabled(flags.subtract) || retire.length > 0;
  const consolidate = enabled(flags.consolidate);
  if ((occam || /^OCCAM[-_]/i.test(String(flags.id).trim())) && !subtract && !consolidate) {
    throw new Error('OCCAM claim ' + flags.id + ' requires --subtract, --retire <path[#sym],..> or --consolidate');
  }
  const min = flags['min-tokens'], budget = flags['test-budget'];
  if (flags.bad === true || flags.bad === '') throw new Error('--bad requires a commit');
  if (budget !== undefined && !(String(budget).trim() !== '' && Number.isSafeInteger(Number(budget)) && Number(budget) >= 0)) throw new Error('Expected a non-negative integer for --test-budget');
  return {
    subtract, consolidate, retire, mutate: paths(flags.mutate), allowClone: enabled(flags['allow-clone']),
    minTokens: min == null ? 1 : positiveInteger(min, 'min-tokens'),
    bad: flags.bad ? gitSha(repoDir, flags.bad) : null,
    testBudget: budget === undefined ? null : Number(budget), retireTests: enabled(flags['retire-tests']),
  };
}
const refusal = (reason, hint, detail = {}) => Object.assign(new Error(hint), { refusal: { reason, ...detail } });
const trackedFiles = (repoDir, ref) => git(repoDir, ['ls-tree', '-r', '--name-only', '-z', ref]).split('\0').filter(Boolean);
const tipRef = (front) => front.candidateHead ?? front.verifiedHead ?? 'HEAD';
function pendingRetirementFiles(store, repoDir) {
  const owed = new Set(store.listRetirements().flatMap((r) => r.files ?? []));
  return owed.size ? trackedFiles(repoDir, tipRef(store.getFrontier())).filter((f) => owed.has(f)).sort() : [];
}
let retirementCarried = false; // a wave whose own claims execute the owed retirement registers as one unit
function registrationRefusal(claims, pendingFiles) {
  for (const { id, title } of claims) {
    const t = typeof title === 'string' ? title.trim() : '';
    if (t && (t.toLowerCase() === String(id ?? '').trim().toLowerCase() || /^(?:v\d+[-_.:]|wave\s*\d+|track\s*\d+|s\d+[-_]t\d+)\b/i.test(t))) {
      return refusal('procedural-title', `claim ${id}: "${t}" names the process, not the behavior; state what the change makes true`, { claimId: id });
    }
  }
  const executes = (c) => (c.subtract || c.retireTests || c.retire?.length)
    && pendingFiles.some((f) => [...(c.retire ?? []).map((r) => r.split('#')[0]), ...listFlag(c.scope), ...listFlag(c.writeScope)].some((t) => scopeCovers(t, f)));
  if (!pendingFiles.length || retirementCarried || claims.some(executes)) return null;
  return refusal('unexecuted-retirement', `retired file(s) still in the candidate tree: ${pendingFiles.slice(0, 5).join(', ')}. `
    + 'Register a --subtract / --retire claim scoped to them first', { pendingFiles });
}
function msFlag(flags, name, fallback) {
  if (flags[name] === undefined) return fallback;
  const raw = String(flags[name]).trim();
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`Invalid --${name}: ${flags[name]} (expected positive integer ms)`);
  const ms = Number(raw);
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647) {
    throw new Error(`Invalid --${name}: ${flags[name]} (out of range 1..2147483647)`);
  }
  return ms;
}
const probeEnv = (flags, cfg) => ({
  timeoutMs: msFlag(flags, 'timeout-ms', cfg.probe?.timeoutMs),
  gitRefs: flags['git-refs'] ? String(flags['git-refs']).split(',') : [],
  ...(flags.ratchet || flags['ratchet-target'] !== undefined || flags['ratchet-up']
    ? { ratchet: { direction: flags['ratchet-up'] ? 'up' : 'down', target: flags['ratchet-target'] !== undefined ? Number(flags['ratchet-target']) : null } } : {}),
});
function probeTier(flags) {
  if (flags.tier === undefined) return undefined;
  if (!PROBE_TIERS.includes(flags.tier)) throw new Error(`Invalid --tier: ${flags.tier} (expected ${PROBE_TIERS.join(' | ')})`);
  return flags.tier;
}
function seamLinesFor(repoDir, claim, baseSha) {
  const graph = baseSha ? graphMod.scanCommitGraph(repoDir, baseSha) : graphMod.scanModuleGraph(repoDir);
  return graphMod.compileSeamMap(graph, claim.scope ?? []).lines;
}
function renderWhere(res, role) {
  if (!res.found) return `WHERE ${res.query}: not found (no symbol, claim or probe matches)`;
  if (res.redactedHoldout) return `WHERE ${res.query} [probe]: holdout probe, redacted for role ${role}`;
  const clip = (text, max) => (text.length > max ? text.slice(0, max - 1) + '…' : text);
  const render = (cap) => {
    const list = (items) => (items.length ? items.slice(0, cap).map((item) => clip(item, 48)).join(', ') + (items.length > cap ? ` +${items.length - cap}` : '') : '-');
    const [first, ...others] = res.definitions;
    return [
      `WHERE ${clip(String(res.query), 60)} [${res.kind}]`,
      `DEF: ${first ? `${first.file}:${first.line} ${clip(first.signature, 72)}${others.length ? ` | ${list(others.map((d) => `${d.file}:${d.line}`))}` : ''}` : '-'}`,
      `CALLERS: ${list(res.callers.map((c) => `${c.file}:${c.line}`))}`,
      `CONTRACTS: ${list(res.contracts)}`,
      `CLAIMS/PROBES: ${list(res.claims)} / ${list(res.probes.map((pr) => (pr.holdout ? `${pr.id} (holdout)` : pr.id)))}`,
      `DECISIONS: ${list(res.decisions)}`,
    ].join('\n');
  };
  for (let cap = 4; cap > 1; cap--) {
    const text = render(cap);
    if (packMod.estimateTokens(text) < 150) return text;
  }
  return clip(render(1), 596);
}
const decisionProbes = (store, decisionIds) => decisionIds
  .flatMap((id) => store.getDecision(id)?.probeIds ?? []).filter((id) => store.getProbe(id));
const listFlag = (value) => (value === undefined || value === null || value === true ? [] : String(value).split(',').map((s) => s.trim()).filter(Boolean));
function claimContracts(store, flags) {
  const ids = listFlag(flags.contracts);
  const unknown = ids.filter((id) => !store.getContract(id));
  if (unknown.length) throw new Error(`Unknown contract(s): ${unknown.join(', ')}. Freeze first: self-loop contract freeze --id <C> --owns <f,..>`);
  return ids;
}
function describeContractDrift({ contractId, owns = [], removedExports = [], addedExports = [], changedSignatures = [] }) {
  const changes = [];
  if (removedExports.length) changes.push(`removed ${removedExports.join(', ')}`);
  if (addedExports.length) changes.push(`added ${addedExports.join(', ')}`);
  if (changedSignatures.length) changes.push(`changed signature ${changedSignatures.map((s) => s.symbol).join(', ')}`);
  return `Contract drift on ${contractId} (${owns.join(', ')}): ${changes.join(', ') || 'exported files changed'}`;
}
const flatSurface = (surface) => Object.entries(surface ?? {}).flatMap(([file, names]) => names.map((name) => `${file}:${name}`)).sort();
function contractDrift(repoDir, contract, commitSha) {
  const withSigs = Boolean(contract.surfaceSignatures);
  const actual = graphMod.extractCommitContractSurface(repoDir, commitSha, contract.owns, { includeSignatures: withSigs });
  const pinnedSurf = contract.surfaceExports
    ? { exports: contract.surfaceExports, ...(withSigs ? { signatures: contract.surfaceSignatures } : {}) }
    : (contract.pinnedSha ? graphMod.extractCommitContractSurface(repoDir, contract.pinnedSha, contract.owns, { includeSignatures: withSigs }) : null);
  const pinned = pinnedSurf?.exports ?? null;
  const before = flatSurface(pinned);
  const expectedHash = pinned ? sha256(withSigs ? { exports: pinned, signatures: pinnedSurf.signatures ?? {} } : pinned) : null;
  const changedSignatures = withSigs && pinnedSurf ? graphMod.diffSurfaceSignatures(pinnedSurf.signatures, actual.signatures) : [];
  return {
    contractId: contract.id, owns: contract.owns, frozen: contract.frozen !== false, pinnedSha: contract.pinnedSha, pinned: Boolean(pinned),
    expectedHash, actualHash: actual.hash, drifted: Boolean(pinned) && expectedHash !== actual.hash,
    removedExports: before.filter((name) => !actual.flatExports.includes(name)),
    addedExports: pinned ? actual.flatExports.filter((name) => !before.includes(name)) : [],
    ...(changedSignatures.length ? { changedSignatures } : {}),
  };
}
function fourQuantities(store, repoDir) {
  const o = store.oracleMetrics();
  const ratio = (n, d, digits = 4) => (d > 0 ? Number((n / d).toFixed(digits)) : 0);
  return {
    verificationThroughput: {
      totalReceipts: o.totalReceipts, passReceipts: o.passReceipts, failReceipts: o.failReceipts, unknownReceipts: o.unknownReceipts,
      flakyProbes: o.flakyProbes, medianProbeMs: o.medianProbeMs, totalProbeMs: o.totalProbeMs,
      probesPerSec: ratio(o.totalReceipts * 1000, o.totalProbeMs, 2),
      totalAdmissions: o.totalAdmissions, occZeroRetestAdmissions: o.zeroRetestAdmissions,
      occZeroRetestRate: ratio(o.zeroRetestAdmissions, o.totalAdmissions),
    },
    intentBitrate: { ...intentMod.measureIntentBitrate(store), promptCacheHitRate: store.statusSnapshot().promptCacheHitRate },
    contractGraphWidth: graphMod.analyzeWorkGraphWidth(store.listClaims(), store.listContracts()),
    cleanliness: measureCleanliness(cleanlinessInputs(store, repoDir)),
  };
}
function cleanlinessInputs(store, repoDir) {
  const stateDir = store.rootDir;
  const file = path.join(stateDir, 'cache', 'exports-v1.json');
  const tree = scanTree(repoDir, { stateDir });
  const sources = [...tree].filter(([, e]) => e.cls === 'src');
  let cached = new Map();
  try {
    const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (rows.every(([, names]) => names === null || Array.isArray(names))) cached = new Map(rows);
  } catch { /* cold or corrupt */ }
  const missing = sources.filter(([, e]) => !cached.has(e.blob)).map(([name]) => name);
  if (missing.length) {
    const graph = cached.size ? graphMod.scanModuleGraph(repoDir, missing) : graphMod.scanModuleGraph(repoDir);
    for (const name of missing) cached.set(tree.get(name).blob, graph.nodes.get(name)?.exports ?? null);
  }
  const current = new Map(sources.map(([, e]) => [e.blob, cached.get(e.blob)]));
  if (missing.length || current.size !== cached.size) {
    const tmp = file + '.' + process.pid + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify([...current]));
      fs.renameSync(tmp, file);
    } catch { fs.rmSync(tmp, { force: true }); }
  }
  const nodes = new Map(sources.map(([name, e]) => [name, { exports: current.get(e.blob) }]));
  const resources = safeReconcileResources(repoDir, stateDir);
  return {
    store, repoDir, stateDir, graph: { nodes }, knownCommands: CLI_COMMANDS.map(c => c.cmd),
    unmanagedWorktreeCount: resources.unmanagedWorktreeCount,
    shadowStateDirCount: resources.shadowStateDirCount,
    resources,
  };
}
const EMPTY_RESOURCES = Object.freeze({
  managedWorktrees: [],
  unmanagedWorktrees: [],
  unmanagedWorktreeCount: 0,
  prunableWorktrees: [],
  prunableManagedCount: 0,
  prunedManagedRegistrations: 0,
  shadowStateDirs: [],
  shadowStateDirCount: 0,
  reclaimableScratchDirs: [],
  reclaimableScratchCount: 0,
  reclaimedScratchDirs: 0,
  reclaimedBytes: 0,
  unsafeRuntimeBase: false,
});
function safeReconcileResources(repoDir, stateDir, opts) {
  try {
    return probeMod.reconcileWorkspaceResources(repoDir, stateDir, opts);
  } catch {
    return { ...EMPTY_RESOURCES };
  }
}
function tryPassiveFeedback(fn, fallback = null) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}
function captureResourceFeedback(repoDir, stateDir, resources, cfg = null) {
  if (!resources) return;
  if (resources.unmanagedWorktreeCount > 0) {
    tryPassiveFeedback(() => recordFeedbackEvent({
      repoDir, stateDir, cfg, kind: 'friction', operation: 'gc', reason: 'unmanaged-worktrees',
      title: 'Unmanaged Git worktrees detected outside .warp/worktrees',
      summary: `${resources.unmanagedWorktreeCount} unmanaged worktree(s)`,
    }));
  }
  if (resources.shadowStateDirCount > 0) {
    tryPassiveFeedback(() => recordFeedbackEvent({
      repoDir, stateDir, cfg, kind: 'friction', operation: 'gc', reason: 'shadow-state-dirs',
      title: 'Shadow warp.sqlite state directory detected',
      summary: `${resources.shadowStateDirCount} shadow state dir(s)`,
    }));
  }
  if (resources.reclaimedScratchDirs > 0) {
    tryPassiveFeedback(() => recordFeedbackEvent({
      repoDir, stateDir, cfg, kind: 'friction', operation: 'gc', reason: 'crashed-scratch-reclaimed',
      title: 'Reclaimed dead-owner runtime scratch directories',
      summary: `Reclaimed ${resources.reclaimedScratchDirs} dir(s), ${resources.reclaimedBytes} byte(s)`,
    }));
  }
}
function computeOutcomes(store, repoDir, stateDir, resources = null, cfg = null) {
  const res = resources ?? safeReconcileResources(repoDir, stateDir);
  const oracle = store.oracleMetrics();
  const snap = store.statusSnapshot();
  const openFeedbackCount = tryPassiveFeedback(() => listFeedbackEvents({ stateDir, cfg, status: 'open' }).length, null);
  return {
    unmanagedWorktreeCount: res.unmanagedWorktreeCount,
    unmanagedWorktrees: res.unmanagedWorktrees,
    shadowStateDirCount: res.shadowStateDirCount,
    shadowStateDirs: res.shadowStateDirs,
    reclaimableScratchCount: res.reclaimableScratchCount,
    unknownReceipts: oracle.unknownReceipts,
    contestedCount: store.listClaims({ states: ['CONTESTED'] }).length,
    quarantinedCount: snap.quarantinedCount,
    openFeedbackCount,
  };
}
const percent = (r) => `${(r * 100).toFixed(1)}%`;
function renderFourQuantities({ verificationThroughput: v, intentBitrate: i, contractGraphWidth: w, cleanliness: c }) {
  return [
    `=== ${BANNER} · Four First-Principles Quantities ===`,
    `1. Verification Throughput : ${v.totalReceipts} receipt(s) (${v.passReceipts} pass | ${v.failReceipts} fail | ${v.unknownReceipts} unknown) | median ${v.medianProbeMs}ms | ${v.probesPerSec} probes/s | ${v.flakyProbes} flaky probe(s) | OCC zero-retest ${v.occZeroRetestAdmissions}/${v.totalAdmissions} (${percent(v.occZeroRetestRate)})`,
    `2. Intent Channel Bitrate  : ${i.executableDecisions}/${i.liveDecisions} live decision(s) executable (${percent(i.executableIntentRatio)}) | ${i.probeBackedDecisions} probe-backed | ${i.fenceBackedDecisions} fenced | ${i.uncheckedDecisions} unchecked (${i.uncheckedHardDecisions} hard) | ${i.assumedDecisions} assumed, awaiting one owner bit | prompt cache ${percent(i.promptCacheHitRate)}`,
    `3. Contract Graph Width    : max width ${w.maxParallelWidth} | depth ${w.criticalPathDepth} | parallelism ${w.parallelismRatio} | ready now: ${w.readyNowIds.join(', ') || '-'} | ${i.frozenContracts} frozen contract(s), coverage ${percent(w.contractCoverageRatio)} | ${w.serialBottlenecks.length} serial bottleneck(s)${w.hasCycle ? ' | CYCLE' : ''}`,
    `4. Cleanliness (Anti-Rot)  : score ${percent(c.cleanlinessScore)} (${c.anchoredClaims}/${c.anchoredClaims + c.unanchoredClaims} anchored, ${c.activeStandingProbes} active / ${c.demotedProbes} demoted probe(s), ${c.duplicateBlockCount} dup block(s), ${c.deadExportCount} dead export(s))`,
    ...w.serialBottlenecks.map((b) => `   WIDEN: ${b.claimId} holds back ${b.dependentsCount} claim(s); freeze its surface: self-loop contract freeze --id <C> --owns ${b.suggestedContractScope.join(',') || '<f,..>'}`),
    ...(w.blockedIds.length ? [`   BLOCKED: ${w.blockedIds.join(', ')}`] : []),
  ].join('\n');
}
async function admitTracked(options) {
  const { store, change } = options;
  const adm = await trainMod.admitToCandidateTrain(options);
  if (!adm.admitted) return adm;
  if (adm.zeroRetest) store.recordZeroRetest?.();
  if (store.getClaim(change.claimId)?.allowContractUpdate) {
    for (const c of store.listContracts()) {
      const exports = flatSurface(c.surfaceExports);
      if (c.pinnedSha === adm.newCandidateHead && exports.join() !== c.exports.join()) store.putContract({ ...c, exports });
    }
  }
  return adm;
}
const UNFINISHED = ['OPEN', 'ARMED', 'RACING', 'REPAIR', 'PROVEN'];
const ticketStem = (claimId) => {
  const raw = String(claimId);
  return /^[A-Za-z0-9.-]+$/.test(raw) ? raw : `${raw.replace(/[^\w.-]/g, '_')}-${sha256(raw).slice(0, 8)}`;
};
const ticketFile = (stateDir, claimId) => path.join(stateDir, 'dispatch', `${ticketStem(claimId)}.json`);
function removeTicketFiles(stateDir, claimId, ticket = null) {
  const stem = ticketStem(claimId);
  const dir = path.join(stateDir, 'dispatch');
  if (ticket?.packFile) fs.rmSync(ticket.packFile, { force: true });
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      if (name === `${stem}.json` || name.startsWith(`${stem}.`)) fs.rmSync(path.join(dir, name), { force: true });
    }
  }
}
function readTicket(stateDir, claimId) {
  try { return JSON.parse(fs.readFileSync(ticketFile(stateDir, claimId), 'utf8')); } catch { return null; }
}
function worktreeDirtyEntries(wtDir) {
  try {
    const entries = git(wtDir, ['status', '--porcelain']).split('\n').filter(Boolean).filter((line) => {
      const entry = line.slice(3).trim();
      return !(line.startsWith('?? ') && entry === manifestName);
    });
    return { ok: true, entries };
  } catch {
    return { ok: false, entries: null };
  }
}
function isDispatchedWorktreeDirty(wtDir) {
  const { ok, entries } = worktreeDirtyEntries(wtDir);
  return !ok || entries.length > 0;
}
function reapTickets(store, repoDir, stateDir, { forcePrune = false } = {}) {
  const dir = path.join(stateDir, 'dispatch');
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.json')) : []) {
    let ticket = null;
    try { ticket = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { /* unreadable: remove */ }
    const ids = ticket?.wave ?? [ticket?.claimId];
    const claims = ids.map((id) => store.getClaim(id)).filter(Boolean);
    if (claims.some((c) => !SETTLED_CLAIM_STATES.has(c.state))) continue;
    const allHarvested = claims.length > 0 && claims.every((c) => c.state === 'LANDED' || c.state === 'MOOT');
    if (ticket?.wtDir && !forcePrune && !allHarvested && fs.existsSync(ticket.wtDir) && isDispatchedWorktreeDirty(ticket.wtDir)) continue;
    if (ticket?.wtDir) createWorktreePool(repoDir, managedWorktreesDir(stateDir)).release(ticket);
    if (ticket?.claimId) removeTicketFiles(stateDir, ticket.claimId, ticket);
    fs.rmSync(path.join(dir, name), { force: true });
  }
}
function coordinated(store, repoDir, stateDir) {
  reapTickets(store, repoDir, stateDir);
  const dir = path.join(stateDir, 'dispatch');
  return fs.existsSync(dir) && fs.readdirSync(dir).some((name) => name.endsWith('.json'));
}
function leadEdits(store, repoDir) {
  if (store.listClaims({ states: UNFINISHED }).length < 2) return [];
  try {
    return git(repoDir, ['status', '--porcelain', '--untracked-files=no']).split('\n').filter(Boolean).map((row) => row.slice(3));
  } catch {
    return [];
  }
}
async function watch(flags) {
  const command = (flags['--'] ?? []).join(' ');
  const maxGap = msFlag(flags, 'max-gap-ms');
  if (!command || !maxGap) throw new Error('watch requires --max-gap-ms <n> -- <cmd>');
  const forMs = msFlag(flags, 'for-ms', maxGap * 4);
  const minEvents = Number(flags['min-events'] ?? 2);
  if (!Number.isInteger(minEvents) || minEvents < 1) throw new Error(`Invalid --min-events: ${flags['min-events']}`);
  const requireFullWindow = Boolean(flags['require-full-window']);
  const child = spawn(command, { shell: true, detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
  const started = performance.now();
  let last = started;
  let worst = 0;
  let events = 0;
  let pending = '';
  const recordLines = (lines, now) => {
    const nonEmpty = lines.filter((line) => line.trim());
    if (!nonEmpty.length) return;
    worst = Math.max(worst, now - last);
    last = now;
    events += nonEmpty.length;
  };
  child.stdout.on('data', (chunk) => {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop();
    recordLines(lines, performance.now());
  });
  let timer = null;
  const ended = await Promise.race([
    new Promise((resolve) => child.on('close', (code, signal) => resolve({ kind: 'exit', code, signal }))),
    new Promise((resolve) => { timer = setTimeout(resolve, forMs, { kind: 'window', code: 0, signal: null }); }),
  ]);
  if (timer) clearTimeout(timer);
  const endedAt = performance.now();
  if (pending.trim()) {
    recordLines([pending], endedAt);
    pending = '';
  }
  worst = Math.max(worst, endedAt - last);
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
  const exitOk = ended.kind === 'window' ? true : (!requireFullWindow && ended.code === 0 && !ended.signal);
  const ok = exitOk && events >= minEvents && worst <= maxGap;
  const out = {
    ok,
    events,
    longestSilenceMs: Math.round(worst),
    maxGapMs: maxGap,
    observedMs: Math.round(endedAt - started),
    endedBy: ended.kind,
    exitCode: ended.kind === 'exit' ? (ended.code ?? 1) : 0,
  };
  console.log(flags.json ? JSON.stringify(out, null, 2)
    : `WATCH ${ok ? 'OK' : 'FAILED'}: ${events} event(s), longest silence ${out.longestSilenceMs}ms (bound ${maxGap}ms) over ${out.observedMs}ms${ended.kind === 'exit' && !exitOk ? ` [exit=${ended.code ?? ended.signal}]` : ''}`);
  return ok ? 0 : 1;
}
function writeManifest(file, claim, probes, stateDir, repoDir = undefined) {
  const visibleProbes = probes.filter(p => !p.holdout && !p.flaky);
  if (!claim.consolidate && path.basename(file) === manifestName) {
    packMod.writeSelfcheckManifest(path.dirname(file), { claim, visibleProbes, stateDir, repoDir });
    return;
  }
  const { id, subtract, consolidate, retire, bad, minTokens, mutate, allowClone } = claim;
  const visibleClaim = { id, subtract, consolidate, retire, bad, minTokens, mutate, allowClone, requiredProbeIds: visibleProbes.map(p => p.id) };
  fs.writeFileSync(file, JSON.stringify({ v: 1, kind: 'warp-selfcheck', claimId: id, claim: visibleClaim, visibleProbes, stateDir, ...(repoDir ? { repoDir } : {}) }, null, 2) + '\n');
}
function snapshotWorktree(repoDir, tmp, excluded) {
  const indexEnv = { GIT_INDEX_FILE: path.join(tmp, 'index') };
  const spawnEnv = cleanGitEnv(indexEnv);
  const parent = gitSha(repoDir);
  git(repoDir, ['read-tree', parent], indexEnv);
  const excludes = [...new Set(excluded.map(file => path.relative(repoDir, file)))]
    .filter(rel => rel && !rel.startsWith('..' + path.sep) && rel !== '..')
    .filter(rel => spawnSync('git', ['check-ignore', '-q', '--', rel], { cwd: repoDir, env: spawnEnv }).status !== 0)
    .map(rel => ':(exclude,literal)' + rel);
  git(repoDir, ['add', '-A', '--', '.', ...excludes], indexEnv);
  const tree = git(repoDir, ['write-tree'], indexEnv).trim();
  return git(repoDir, ['-c', 'user.name=Warp Kernel', '-c', 'user.email=warp@local',
    'commit-tree', tree, '-p', parent, '-m', 'Self-check snapshot'], indexEnv).trim();
}
const entropyLine = d => 'ENTROPY: ' + d.nonTest + ' non-test tokens | ' + d.test.mass + ' test | ' + d.total + ' total';
const alarmLines = alarms => alarms.map(a => '  ATTENTION: ' + a.detail);
const nonTestWrites = files => files.filter(file => !isTestFilePath(file));
async function selfcheck(repoDir, stateDir, flags) {
  const file = path.resolve(repoDir, flags.manifest ?? manifestName);
  const id = flags.claim;
  if (!id) throw new Error('selfcheck requires --claim');
  const doc = flags.manifest || fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  if (doc && (doc.claim?.id ?? doc.claimId ?? doc.claim) !== id) throw new Error('Self-check manifest claim mismatch');
  const home = doc?.stateDir ?? stateDir;
  let claimMeta = doc?.claim;
  let probes = doc?.visibleProbes ?? doc?.probes;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-selfcheck-'));
  const store = openStore(tmp);
  try {
    const profile = loadConfig(home).probe;
    if (profile) {
      fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({ probe: { ...profile, cacheDir: path.resolve(home, profile.cacheDir ?? 'cache/setup') } }));
    }
    const commitSha = snapshotWorktree(repoDir, tmp, [tmp, stateDir, file, path.join(repoDir, '.warp'), path.join(repoDir, manifestName)]);
    const baseSha = commitSha + '^1';
    const writes = git(repoDir, ['diff', '--name-only', '--no-renames', '-z', baseSha, commitSha]).split('\0').filter(Boolean);
    if (fs.existsSync(path.join(home, 'warp.sqlite'))) {
      const kernel = openStore(home);
      try {
        claimMeta = kernel.getClaim(id) ?? claimMeta;
        if (!doc && claimMeta) probes = claimMeta.requiredProbeIds.map(pid => kernel.getProbe(pid));
        const fenced = intentMod.checkWriteFences(kernel, claimMeta, writes);
        if (fenced.length) {
          console.log(flags.json ? JSON.stringify({ commitSha, passed: false, outcome: 'FENCE', violations: fenced }, null, 2)
            : ['SELFCHECK ' + id + ' FENCE', ...fenced.map(intentMod.describeFenceViolation)].join('\n'));
          return 1;
        }
      } finally {
        kernel.close();
      }
    }
    if (!doc && !claimMeta) throw new Error('Unknown claim: ' + id);
    if (!probes || probes.includes(null)) throw new Error('Incomplete probe set for ' + id);
    const modifiedSourceFiles = claimMeta?.consolidate ? nonTestWrites(writes) : [];
    if (modifiedSourceFiles.length) {
      const outcome = 'source-modified-in-test-consolidation';
      console.log(flags.json ? JSON.stringify({ commitSha, passed: false, outcome, modifiedSourceFiles }, null, 2)
        : 'SELFCHECK ' + id + ' ' + outcome.toUpperCase() + ': ' + modifiedSourceFiles.join(', '));
      return 1;
    }
    const gate = evaluateEntropyGate(repoDir, { baseSha, headSha: commitSha, claim: claimMeta, stateDir: home });
    const { alarms, delta, violations } = gate;
    if (!gate.ok) {
      console.log(flags.json ? JSON.stringify({ commitSha, passed: false, outcome: gate.reason, violations, alarms, delta }, null, 2)
        : ['SELFCHECK ' + id + ' ' + gate.reason.toUpperCase(), gate.detail, ...alarmLines(alarms)].join('\n'));
      return 1;
    }
    const requiredProbeIds = probes.filter(p => p && !p.holdout).map(p => store.putProbe(p).id);
    const res = await probeMod.evaluateClaimProbes({
      store, repoDir, commitSha, claim: { id, requiredProbeIds }, includeHoldout: false, jobs: flags.jobs,
    });
    for (const r of res.receipts) r.witnessPath = null;
    console.log(flags.json ? JSON.stringify({ commitSha, ...res, alarms, delta }, null, 2)
      : ['SELFCHECK ' + id + ' ' + res.outcome, ...res.receipts.filter(r => !r.passed).map(r => r.stderrPreview), ...alarmLines(alarms)].join('\n'));
    return res.passed ? 0 : 1;
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
function extractChangedLinesMap(repoDir, baseSha, commitSha) {
  if (!baseSha || !commitSha || baseSha === commitSha) return null;
  try {
    const diffOut = git(repoDir, ['diff', '-U0', '--no-renames', `${baseSha}..${commitSha}`]);
    const byFile = new Map();
    let curFile = null;
    for (const line of diffOut.split('\n')) {
      if (line.startsWith('+++ b/')) {
        curFile = line.slice(6).trim();
      } else if (curFile && line.startsWith('@@ ')) {
        const m = /\+(\d+)(?:,(\d+))?/.exec(line);
        if (!m) continue;
        const start = Number(m[1]);
        const count = m[2] === undefined ? 1 : Number(m[2]);
        if (count <= 0) continue;
        if (!byFile.has(curFile)) byFile.set(curFile, new Set());
        const set = byFile.get(curFile);
        for (let ln = start; ln < start + count; ln++) set.add(ln);
      }
    }
    return byFile.size > 0 ? byFile : null;
  } catch {
    return null;
  }
}
async function strength(store, repoDir, claim, flags) {
  const commitSha = gitSha(repoDir, flags.commit ?? 'HEAD');
  const baseSha = flags.base ? gitSha(repoDir, flags.base) : store.getFrontier().verifiedHead;
  const maxMutants = Number(flags['max-mutants'] ?? 12);
  if (!Number.isInteger(maxMutants) || maxMutants < 1) throw new Error('Invalid --max-mutants');
  const probes = claim.requiredProbeIds.map(id => store.getProbe(id));
  const changedLinesByFile = extractChangedLinesMap(repoDir, baseSha, commitSha);
  const { root, treeDir } = await probeMod.materializeCommit(repoDir, commitSha);
  try {
    const scope = claim.scope.some(s => s === '*' || s === '.') ? [] : claim.scope;
    const targetFiles = git(treeDir, ['ls-files', '-z', '--', ...scope]).split('\0')
      .filter(file => /\.[cm]?[jt]sx?$/.test(file) && fs.lstatSync(path.join(treeDir, file)).isFile());
    const changedLines = changedLinesByFile
      ? Object.fromEntries([...changedLinesByFile.entries()].map(([f, set]) => [f, [...set]]))
      : undefined;
    const measureOpts = {
      workDir: treeDir, targetFiles, probes, maxMutants,
      ...(changedLines ? { changedLines } : {}),
      runProbeCmdFn: ({ probe, cwd, workDir, timeoutMs }) => {
        if (!cwd.startsWith(workDir + path.sep) && cwd !== workDir) throw new Error('Probe cwd outside mutant');
        const env = probe.twinCassette ? { WARP_TWIN_CASSETTE: path.resolve(repoDir, probe.twinCassette) } : {};
        return probeMod.runShellCommand({ command: probe.command, cwd, timeoutMs, env });
      },
    };
    let result = await measureMutationStrength(measureOpts);
    if (result.total === 0 && changedLines) {
      delete measureOpts.changedLines;
      result = await measureMutationStrength(measureOpts);
    }
    console.log(flags.json ? JSON.stringify({ commitSha, targetFiles, ...result }, null, 2)
      : `STRENGTH ${claim.id} ${result.killed}/${result.total} mutants killed`);
    return 0;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
function trunkSince(store, repoDir, base, tip) {
  if (!tip || tip === base) return [];
  if (typeof store.listAdmissions === 'function') {
    const since = new Set(git(repoDir, ['rev-list', base + '..' + tip]).trim().split('\n'));
    const changes = store.listAdmissions().filter(row => since.has(row.integratedSha))
      .map(row => store.getChange(row.changeId));
    if (changes.length && changes.every(Boolean)) return changes;
  }
  const writes = git(repoDir, ['diff', '--no-renames', '--name-only', '-z', base + '...' + tip]).split('\0').filter(Boolean);
  return writes.length ? [{ writes }] : [];
}
async function admitChange(store, repoDir, change, verifyRebasedFn, onAdmitTx, entropyGateFn) {
  const tip = store.getFrontier().candidateHead;
  return admitTracked({
    store, repoDir, change, verifyRebasedFn, entropyGateFn,
    trunkChanges: trunkSince(store, repoDir, change.baseCommit, tip),
    alwaysVerifyMerge: true, recordJournal: true,
    onAdmitTx,
  });
}
function isUnknownEvaluation(ev) {
  return Boolean(ev && (ev.verdict === 'UNKNOWN' || ev.outcome === 'UNKNOWN'));
}
function rejectClaim(store, claim, reason, evaluation) {
  if (reason === 'write-conflict' || reason === 'REBASE') {
    return store.transitionClaim(claim.id, 'ARMED', {}, { spendBudget: false, cause: 'rebase' });
  }
  if (isUnknownEvaluation(evaluation)) {
    return store.transitionClaim(claim.id, 'ARMED', {}, { spendBudget: false, cause: 'infra' });
  }
  const failed = evaluation?.receipts?.find(r => !r.passed && !store.getProbe(r.probeId)?.holdout);
  return store.transitionClaim(claim.id, claim.repairBudgetRemaining > 0 ? 'REPAIR' : 'QUARANTINE', {
    lastWitnessPath: failed?.witnessPath,
    lastFailureSummary: failed?.stderrPreview || failed?.stdoutPreview || (evaluation?.overfitDetected ? 'Holdout failed' : null),
  });
}
function recordPromotionRent(store, tipEval, promotedEval) {
  const receiptsOf = (ev) => new Map(Object.values(ev?.receiptsByClaim ?? {}).flat().map((r) => [r.probeId, r]));
  const executedSet = (ev) => (Array.isArray(ev?.executedReceiptIds) ? new Set(ev.executedReceiptIds) : null);
  const observed = receiptsOf(tipEval);
  const promoted = receiptsOf(promotedEval);
  const tipExecuted = executedSet(tipEval);
  const promExecuted = executedSet(promotedEval);
  store.tx(() => {
    for (const [probeId, r] of observed) {
      if (tipExecuted && !tipExecuted.has(r.id)) continue;
      store.recordProbeRent({ probeId, durationMs: r.durationMs ?? 0, caught: r.verdict === 'FAIL' });
    }
    for (const [probeId, r] of promoted) {
      if (promExecuted && !promExecuted.has(r.id)) continue;
      if (r.verdict === 'PASS' && observed.get(probeId)?.verdict !== 'FAIL') store.recordProbeRent({ probeId, promotedGreen: true });
    }
  });
}
function recordPromotionEntropy(store, repoDir, { baseSha, headSha }, decisionId) {
  if (!baseSha || baseSha === headSha) return null;
  const delta = measureDelta(repoDir, { baseSha, headSha, stateDir: store.rootDir });
  const { src, doc, data, generated } = delta.stock.base;
  store.recordWaveEntropy({
    baseSha, headSha, baseNonTestTokens: src + doc + data + generated,
    netNonTestTokens: delta.nonTest, netTestTokens: delta.test.mass, regexDelta: delta.regexes,
    dualTrackFiles: delta.files.filter(f => f.mass > 0 && f.cls !== 'test').map(f => f.file),
    decisionId,
  });
  return delta;
}
function entropyDueFor(store, repoDir, stock) {
  const history = store.getWaveEntropyHistory();
  const latest = history.at(-1);
  if (!stock && latest?.netTestTokens > 0 && latest.headSha === store.getFrontier().verifiedHead) {
    stock = { test: 0, src: 0 };
    for (const { cls, rec } of scanTree(repoDir, { commitSha: latest.headSha, stateDir: store.rootDir }).values()) {
      if (cls === 'test' || cls === 'src') stock[cls] += rec.mass;
    }
  }
  return evaluateEntropyDue({ store, history, testToSrcRatio: stock?.src ? stock.test / stock.src : 0 });
}
async function promote(store, repoDir, flags, cfg = {}, stateDir = path.join(repoDir, DEFAULT_STATE_DIR_NAME)) {
  const { candidateHead, verifiedHead } = store.getFrontier();
  const tip = candidateHead ?? verifiedHead;
  if (!tip) throw new Error('Initialize the train before promotion');
  const expected = flags.target ? branchTip(repoDir, flags.target) : null;
  const standing = store.listClaims({ states: ['MOOT', 'LANDED', 'PROVEN'] });
  const unmet = [];
  for (const d of store.listDecisions({ statuses: ['live'] })) {
    const probes = (d.probeIds ?? []).map((id) => store.getProbe(id)).filter(Boolean);
    if (!probes.length) continue;
    const held = verifiedHead && (await Promise.all(probes.map((probe) => probeMod.evaluateProbe({ store, repoDir, commitSha: verifiedHead, probe }))))
      .every(({ receipt }) => receipt.passed === true);
    if (held) standing.push({ id: 'decision:' + d.id, state: 'LANDED', requiredProbeIds: probes.map((probe) => probe.id) });
    else if (!store.listClaims({ states: UNFINISHED }).some((c) => c.requiredProbeIds.some((id) => d.probeIds.includes(id)))) unmet.push(d.id);
  }
  const journal = store.listAdmissions({ unpromotedOnly: true });
  const pendingChanges = journal.map(row => {
    const change = store.getChange(row.changeId);
    if (!change) throw new Error('Missing admitted change ' + row.changeId);
    return change;
  });
  const refused = (reason, detail, line) => {
    console.log(flags.json ? JSON.stringify({ advancedTo: null, refused: true, reason, ...detail }, null, 2) : `PROMOTION REFUSED (${reason}): ${line}`);
    return 1;
  };
  const { contestedChanges, contestedClaimIds } = trainMod.partitionContestedChanges(store, pendingChanges);
  const latestByClaim = new Map(pendingChanges.map((ch) => [ch.claimId, ch]));
  const latestChanges = pendingChanges.filter((ch) => latestByClaim.get(ch.claimId)?.id === ch.id);
  if (contestedChanges.length > 0) {
    const contested = latestChanges.filter((ch) => contestedClaimIds.has(ch.claimId)).map((ch) => {
      const claim = store.getClaim(ch.claimId);
      return { changeId: ch.id, claimId: ch.claimId, state: claim?.state ?? 'UNKNOWN', summary: claim?.lastFailureSummary ?? '' };
    });
    return refused('contested-claim', { contestedClaimIds: [...contestedClaimIds], changeIds: contestedChanges.map((c) => c.id), contested },
      contested.map((c) => `${c.claimId} (${c.state}${c.summary ? `: ${c.summary}` : ''})`).join('; '));
  }
  if (flags['require-review'] || cfg.review?.requireCrossVendor) {
    const unresolved = [];
    for (const ch of latestChanges) {
      for (const x of store.listChallenges(ch.claimId)) {
        if (x.candidateSha === ch.headCommit && (x.disposition === 'BLOCK' || x.disposition === 'CONTESTED')) {
          unresolved.push({ changeId: ch.id, claimId: ch.claimId, challengeId: x.id, disposition: x.disposition, pillar: x.pillar ?? null, evidence: x.evidence ?? null, notes: x.notes ?? '' });
        }
      }
    }
    if (unresolved.length) {
      return refused('unresolved-challenge', { unresolved },
        unresolved.map((u) => `${u.claimId} (${u.disposition}${u.pillar ? ` ${u.pillar}` : ''}${u.evidence ? `: ${u.evidence}` : u.notes ? `: ${u.notes}` : ''})`).join('; '));
    }
    const unreviewed = latestChanges.filter((ch) => {
      const builder = ch.builderVendor ?? ch.vendor ?? null;
      return !store.listChallenges(ch.claimId).some((x) => x.candidateSha === ch.headCommit
        && x.disposition === 'NOTE'
        && !x.pillar
        && !x.evidence
        && isIndependentVendor(x.proberVendor, builder));
    }).map((ch) => ({ changeId: ch.id, claimId: ch.claimId }));
    if (unreviewed.length) return refused('missing-independent-review', { unreviewed }, unreviewed.map((u) => u.claimId).join(', ') + ' lack a challenge from a vendor other than the builder');
  }
  const entropyDue = entropyDueFor(store, repoDir);
  if (entropyDue.breaker && verifiedHead && verifiedHead !== tip) {
    const pendingDelta = measureDelta(repoDir, { baseSha: verifiedHead, headSha: tip, stateDir });
    const breaker = evaluateEntropyBreaker({
      store, entropyDue, budgetDecisionId: flags['budget-decision'], exempt: pendingDelta.nonTest <= 0,
    });
    if (breaker.blocked) {
      return refused('entropy-breaker', {
        growthSinceAnchor: entropyDue.growthSinceAnchor, hardLimit: entropyDue.hardLimit,
        netNonTest: pendingDelta.nonTest, budgetDecisionId: breaker.budgetDecisionId, authReason: breaker.reason,
      }, `${breaker.detail} (wave adds +${pendingDelta.nonTest} non-test token(s))`);
    }
  }
  const ratchets = [];
  for (const probe of [...new Set(standing.flatMap((c) => c.requiredProbeIds))].map((id) => store.getProbe(id)).filter((p) => p?.ratchet)) {
    const value = async (commitSha, ratchetBound) => (await probeMod.evaluateProbe({ store, repoDir, commitSha, probe, ratchetBound })).receipt;
    const bound = store.getProbeWatermark(probe.id) ?? (verifiedHead ? (await value(verifiedHead, null)).ratchetValue : null);
    const at = await value(tip, bound);
    if (!at.passed && Number.isFinite(bound)) return refused('ratchet-regressed', { probeId: probe.id, bound, value: at.ratchetValue }, `${probe.id} ${at.ratchetValue ?? '?'} regressed past ${bound}`);
    ratchets.push({ probe, value, tipVal: at.ratchetValue });
  }
  const session = probeMod.createCertificationSession();
  const jobs = flags.jobs ? Number(flags.jobs) : Math.max(1, Math.min(os.cpus().length, 8));
  const tipFailures = [];
  const tipFailLine = (f) => `  TIP FAIL [${f.claimId}/${f.probeId}]: ${f.diagnostic || f.summary} (${f.witnessPath ?? 'no witness'})`;
  const onTipFailure = (failure) => {
    if (tipFailures.some((f) => f.claimId === failure.claimId && f.probeId === failure.probeId && f.witnessPath === failure.witnessPath)) return;
    tipFailures.push(failure);
    if (!flags.json) process.stderr.write(tipFailLine(failure) + '\n');
  };
  const runCertify = (batch, commitSha, context = {}) => {
    const isPrefix = batch.length < pendingChanges.length;
    return probeMod.certifyStanding({
      session, store, repoDir, commitSha, claims: standing,
      pendingChanges,
      includedChangeIds: isPrefix ? new Set(batch.map(ch => ch.id)) : null,
      verifyCmd: flags['verify-cmd'] || null,
      verifyTimeoutMs: msFlag(flags, 'verify-timeout-ms', cfg.probe?.timeoutMs),
      jobs,
      phase: context.phase ?? null,
      failFast: Boolean(context.failFast ?? isPrefix),
      preferClaimIds: context.preferClaimIds ?? null,
      onlyClaimIds: context.onlyClaimIds ?? null,
      includeDemoted: Boolean(flags['full-sweep']),
      onFailure: context.phase === 'tip' ? onTipFailure : null,
    });
  };
  const tipEval = await runCertify(pendingChanges, tip, { phase: 'tip', failFast: false });
  if (tipEval?.verdict === 'UNKNOWN') {
    tryPassiveFeedback(() => recordFeedbackEvent({
      repoDir, stateDir, cfg, kind: 'friction', operation: 'promote', reason: 'verification-unknown',
      title: 'Promote deferred due to UNKNOWN verification',
      summary: tipFailures.map((f) => `${f.claimId}/${f.probeId}`).join(', ') || tipEval.unknownClaimIds.join(', '),
    }));
    const result = {
      advancedTo: null, promotedIds: [], quarantinedIds: [], deferredRebaseIds: [],
      infraBlocked: true, conflicts: [{ changeIds: [], reason: 'verification-unknown', unknownClaimIds: tipEval.unknownClaimIds }],
      tipFailures, certificationStats: session.stats,
    };
    recordPromotionRent(store, tipEval, null);
    console.log(flags.json ? JSON.stringify(result, null, 2) : ['PROMOTION DEFERRED (UNKNOWN / INFRA)', ...tipFailures.map(tipFailLine)].join('\n'));
    return 1;
  }
  let result;
  let delta;
  const recordWaveEntropy = wave => {
    delta = recordPromotionEntropy(store, repoDir, wave, flags['budget-decision']);
  };
  let promotedEval = tipEval; // the certification of the tree that ends up promoted
  if (pendingChanges.length) {
    if (store.getFrontier().candidateHead !== candidateHead) throw new Error('Candidate changed during promotion');
    result = await trainMod.advanceVerifiedTrain({
      store: { ...store, recordWaveEntropy }, repoDir, pendingChanges, isolationMode: 'bisect', syncCandidate: true,
      batchVerifierFn: async (batch, sha, ctx = {}) => {
        if (tipEval && sha === tip && !ctx.onlyClaimIds) return tipEval;
        const ev = await runCertify(batch, sha, {
          phase: ctx.phase,
          failFast: ctx.failFast,
          preferClaimIds: ctx.preferClaimIds ?? tipEval?.failedClaimIds ?? null,
          onlyClaimIds: ctx.onlyClaimIds ?? null,
        });
        if (ctx.phase === 'tip') promotedEval = ev;
        return ev;
      },
    });
  } else {
    result = { advancedTo: null, promotedIds: [], quarantinedIds: [], deferredRebaseIds: [], conflicts: [] };
    if (tipEval.passed) {
      store.tx(() => {
        if (store.getFrontier().candidateHead !== candidateHead) throw new Error('Candidate changed during promotion');
        recordWaveEntropy({ baseSha: verifiedHead, headSha: tip });
        store.setVerifiedHead(tip, verifiedHead);
      });
      result.advancedTo = tip;
      result.promotedIds = standing.filter(c => c.state === 'PROVEN')
        .flatMap(c => store.listChangesForClaim(c.id).slice(-1).map(ch => ch.id));
    } else {
      result.conflicts.push({ changeIds: [], reason: 'verification-failed' });
    }
  }
  reapTickets(store, repoDir, stateDir);
  const effectiveTipEval = tipEval ?? promotedEval;
  recordPromotionRent(store, effectiveTipEval, result.advancedTo ? promotedEval : null);
  if (result.advancedTo) {
    await trainMod.settleProvisionalClaims({ store, repoDir, advancedTo: result.advancedTo, jobs });
    if (typeof store.compact === 'function') store.compact();
    updateGitRef(repoDir, 'refs/warp/verified', result.advancedTo);
    updateGitRef(repoDir, 'refs/warp/candidate', store.getFrontier().candidateHead);
    if (flags.target) Object.assign(result, promoteBranchToSha(repoDir, flags.target, result.advancedTo, expected));
    for (const r of ratchets) {
      const v = result.advancedTo === tip ? r.tipVal : (await r.value(result.advancedTo, null)).ratchetValue;
      if (Number.isFinite(v)) store.setProbeWatermark(r.probe.id, v);
    }
  }
  const scan = scanStructuralCleanliness(repoDir, { commitSha: result.advancedTo ?? tip, stateDir });
  Object.assign(result, { testToSrcRatio: scan.testToSrcRatio, totalTestLines: scan.totalTestLines, totalSrcLines: scan.totalSrcLines });
  result.regressedDecisions = (effectiveTipEval?.failedClaimIds ?? []).filter((id) => id.startsWith('decision:')).map((id) => id.slice(9));
  result.attention = unmet.map((id) => `decision ${id}: its probe is not green on Verified Head and no claim in flight owes it`);
  if (delta && result.advancedTo !== verifiedHead) {
    const audit = entropyDueFor(store, repoDir, delta.stock.head);
    result.entropy = { delta, audit };
    if (audit.due) result.attention.push('entropy audit due (' + audit.triggers.join(', ') + '). Run self-loop audit --json');
  }
  result.tipFailures = tipFailures;
  result.certificationStats = session.stats;
  const status = result.advancedTo ? 'PROMOTED ' + result.advancedTo : 'PROMOTION REFUSED';
  console.log(flags.json ? JSON.stringify(result, null, 2) : [status + (result.syncDeferred ? ' | target deferred: ' + result.reason : ''),
    ...(scan.totalSrcLines ? ['  TEST:SRC RATIO: ' + scan.totalTestLines + ':' + scan.totalSrcLines + ' (' + scan.testToSrcRatio + 'x)'] : []),
    ...tipFailures.map(tipFailLine),
    ...result.regressedDecisions.map((id) => `  REGRESSED: decision ${id} was green on Verified Head and is red on the candidate`),
    ...result.attention.map((line) => `  ATTENTION: ${line}`)].join('\n'));
  return result.advancedTo && !result.syncDeferred ? 0 : 1;
}
function readLedger(stateDir, inspect) {
  const file = path.join(stateDir, 'warp.sqlite');
  const db = fs.existsSync(file) ? new DatabaseSync(file, { readOnly: true }) : null;
  try { return inspect(db); } finally { db?.close(); }
}
function senseRequest(repoDir, stateDir, flags) {
  const { text, route: advisory, claims = 0, risk = 0 } = flags;
  if (typeof text !== 'string' || !/^\d+$/.test(claims) || risk === true || !(risk >= 0 && risk <= 1)
      || (advisory && !/^(X|R2|Y|FAST)$/.test(advisory))) throw Error('Expected --text, valid route, nonnegative claims and risk in [0,1]');
  const scope = listFlag(flags.scope);
  const sense = intentMod.routeWithAdvisory(text, { advisory, planned: { claims: Number(claims), risk: Number(risk), scope } });
  const snapshot = readLedger(stateDir, db => {
    const rows = sql => db?.prepare(sql).all().map(r => JSON.parse(r.json)) ?? [];
    const failures = rows('SELECT c.json FROM claims c WHERE NOT EXISTS (SELECT 1 FROM json_each(c.json, \'$.requiredProbeIds\') i JOIN probes p ON p.id=i.value WHERE p.holdout)')
      .filter(c => c.lastFailureSummary || c.lastWitnessPath).map(c => ({ ref: c.id, fact: c.lastFailureSummary ?? c.lastWitnessPath }));
    for (const r of rows('SELECT r.json FROM receipts r JOIN probes p ON p.id=r.probe_id WHERE NOT r.passed AND NOT p.holdout ORDER BY r.rowid DESC LIMIT 20')) {
      failures.push({ ref: r.probeId, fact: r.stderrPreview || r.diagnostic || r.stdoutPreview || r.witnessPath });
    }
    return { failures, contracts: rows('SELECT json FROM contracts').filter(c => c.frozen !== false),
      decisions: rows("SELECT json FROM decisions WHERE status IN ('live','assumed')") };
  });
  const churn = new Map();
  try {
    for (const file of git(repoDir, ['log', '-10', '--format=', '--name-only', '-z']).split('\0').filter(Boolean)) churn.set(file, (churn.get(file) ?? 0) + 1);
    snapshot.hotFiles = Array.from(churn, ([path, churn]) => ({ path, churn }));
    const focal = scope.length ? scope : [...churn.keys()].slice(0, 5);
    snapshot.seams = seamLinesFor(repoDir, { scope: focal }, 'HEAD').map(fact => ({ ref: '@SEAMS', fact }));
    const fixtures = discoverTestFixtures(repoDir, focal, { commitSha: 'HEAD', stateDir: path.join(os.devNull, 'cache') });
    snapshot.fixtures = fixtures.fixtures?.map(({ file, exports }) => ({ path: file, fact: '@FIXTURES ' + exports.join(', ') }));
  } catch { /* A host can also sense in an unborn repository. */ }
  const ranked = intentMod.harvestHints(snapshot, intentMod.normalizeAsrText(text));
  const kinds = new Set();
  const hints = ranked.filter((h, i) => {
    const first = !kinds.has(h.kind);
    kinds.add(h.kind);
    return i < 8 || first;
  });
  return { ...sense, hints, probe: sense.needsProbe ? intentMod.composeProbe(sense, hints) : null };
}
function negotiate(sub, flags, repoDir, stateDir, store = null) {
  const input = flags.file && ['probe', 'charter', 'seal'].includes(sub) ? JSON.parse(fs.readFileSync(flags.file, 'utf8')) : null;
  if (sub === 'sense') return senseRequest(repoDir, stateDir, flags);
  if (sub === 'probe') {
    const raw = flags.options ?? flags.dilemma ?? '';
    const options = raw.startsWith('[') ? JSON.parse(raw) : raw.split(raw.includes('|') ? '|' : ',');
    const probeKind = flags.dilemma ? 'bad-case-dilemma' : 'ab-sample';
    const probe = input ?? { ...intentMod.composeProbe({ probeKind }, [], { options, dilemma: flags.dilemma }), prompt: flags.text };
    const lint = intentMod.lintProbe(probe);
    if (!['ab-sample', 'bad-case-dilemma'].includes(probe.kind)) lint.problems.push('unknown-probe-kind');
    return { ok: !lint.problems.length, problems: lint.problems, probe };
  }
  if (sub === 'charter') {
    const spec = { ...input };
    for (const key of ['id', 'scene', 'fence', 'verify', 'supersedes']) if (flags[key]) spec[key] = flags[key];
    for (const [flag, key] of Object.entries({ claims: 'claims', scope: 'scope', probes: 'probeIds', 'deny-writes': 'denyWrites' })) {
      if (flags[flag]) spec[key] = listFlag(flags[flag]);
    }
    for (const k of ['claims', 'scope', 'probeIds', 'denyWrites']) {
      if (spec[k] != null && !Array.isArray(spec[k])) throw Error(k + ' must be an array');
    }
    return intentMod.draftStoreCharter(store, spec, { utterance: flags.text ?? input?.utterance });
  }
  const trust = intentMod.detectTrustTier({ repoDir, stateDir, config: loadConfig(stateDir) });
  if (sub === 'seal') {
    const result = intentMod.sealStoreCharter(store, { charterId: flags.charter ?? flags.id, wordId: flags.word, word: input, trust });
    if (result.ok) intentMod.syncNorthStarFile(store, stateDir);
    return result;
  }
  const files = { trackedFiles: git(repoDir, ['ls-files', '-z']).split('\0').filter(Boolean) };
  const witnesses = Object.fromEntries(intentMod.classifyWitnesses(store.listDecisions(), id => store.getProbe(id), files));
  store.retireSettledCharters();
  const charters = store.listIntentCharters();
  return { trust: { tier: trust.tier, enforced: trust.enforced }, charters, witnesses, intentBitrate: intentMod.measureIntentBitrate(store, files),
    gaps: Object.keys(witnesses).filter(id => !witnesses[id].probes.length && !witnesses[id].fences.length) };
}
function loadConfig(stateDir) {
  const cfgPath = path.join(stateDir, 'config.json');
  if (fs.existsSync(cfgPath)) {
    try {
      return JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    } catch {
      return {};
    }
  }
  return {};
}
const hookLock = 'host supervisor hook configuration (~/.gemini/config/hooks.json, ~/.claude/settings.json) is human-only; agents may never modify or disarm their own hooks.';
const pushLock = "direct 'git push' is blocked. Certify changes with 'self-loop promote' and publish via 'self-loop push'.";
function canonicalPath(file) {
  let parent = file;
  while (parent !== path.dirname(parent)) {
    try { return path.join(fs.realpathSync(parent), path.relative(parent, file)); }
    catch { parent = path.dirname(parent); }
  }
  return file;
}
function toolPath(cwd, file, home = os.homedir()) {
  return path.resolve(cwd, file.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, () => home));
}
function hostHook(file) {
  const parent = canonicalPath(path.dirname(file));
  const target = path.join(parent, path.basename(file));
  return ['.gemini/config/hooks.json', '.claude/settings.json'].some(name => {
    const hook = path.join(os.homedir(), name);
    const real = path.join(canonicalPath(path.dirname(hook)), path.basename(hook));
    return target.startsWith(real) || canonicalPath(file) === canonicalPath(hook);
  });
}
const ownerLock = 'Owner trust root and hook user-prompt are reserved for the host.';
function ownerTarget(file) {
  const key = process.env.SELF_LOOP_OWNER_KEY;
  return /(?:^|[\\/])(?:owner\.key|owner-words\.jsonl|warp-owner\.pub)$/.test(file) || (key && file === path.resolve(key));
}
function intentLock(root, state, rel) {
  if (!intentMod.detectTrustTier({ repoDir: root, config: loadConfig(state) }).enforced) return;
  const pending = readLedger(state, db => {
    const row = db.prepare("SELECT value FROM meta WHERE key='intent_state'").get();
    const ch = row && JSON.parse(row.value).active.find(c => c.status === 'presented');
    if (!ch) return;
    const scopes = (ch.claims ?? []).flatMap(id => {
      const c = JSON.parse(db.prepare('SELECT json FROM claims WHERE id=?').get(id)?.json ?? '{}');
      return [...(c.scope ?? []), ...(c.writeScope ?? [])];
    });
    if ([...(ch.scope ?? []), ...scopes].some(pattern => scopeCovers(pattern, rel))) return ch.id;
  });
  if (pending && git(root, ['ls-files', '--', ':(literal)' + rel])) return 'intent-lock: ' + rel + ' awaits unsealed charter ' + pending;
}
function orchestratorLock(file, dispatch = true) {
  const target = canonicalPath(file);
  if (path.basename(target) === manifestName) return;
  let root = path.dirname(target);
  while (!fs.existsSync(path.join(root, '.git'))) {
    if (root === path.dirname(root)) return;
    root = path.dirname(root);
  }
  const rel = path.relative(root, target);
  const state = path.join(root, '.warp');
  const dir = path.join(state, 'dispatch');
  if (rel.startsWith('.warp' + path.sep) || !fs.existsSync(path.join(state, 'warp.sqlite'))) return;
  const lock = intentLock(root, state, rel);
  if (lock || !dispatch || !fs.existsSync(dir)) return lock;
  const active = fs.readdirSync(dir).some(name => {
    if (!name.endsWith('.json')) return false;
    try {
      const { role = 'builder', wtDir } = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      return role === 'builder' && wtDir && fs.existsSync(path.resolve(root, wtDir));
    } catch { return false; }
  });
  if (active && spawnSync('git', ['check-ignore', '-q', '--', rel], { cwd: root, env: cleanGitEnv() }).status !== 0) {
    return rel + ' is in the orchestrator checkout (' + root + ") while builder worktree(s) are active. Edit inside the dispatched builder worktree or harvest with 'self-loop admit'.";
  }
}
function shellSegments(source) {
  const segments = [];
  let i = 0;
  function scan(end) {
    let words = [], outputs = [], word = null, quote = '', redirect = false;
    function flush(segment) {
      if (word !== null) (redirect ? outputs : words).push(word);
      if (word !== null || segment) redirect = false;
      word = null;
      if (segment && (words.length || outputs.length)) {
        segments.push({ words, outputs });
        words = [];
        outputs = [];
      }
    }
    while (i < source.length) {
      const ch = source[i++];
      if (!quote && ch === end) break;
      if (ch === '\\' && quote !== "'" && i < source.length) {
        if (source[i] !== '\n') word = (word ?? '') + source[i];
        i++;
      } else if (ch === quote) quote = '';
      else if (!quote && (ch === '"' || ch === "'")) {
        quote = ch;
        word ??= '';
      } else if (quote !== "'" && (ch === '`' || (ch === '$' && source[i] === '('))) {
        if (ch === '$') i++;
        scan(ch === '$' ? ')' : ch);
        word = (word ?? '') + '$()';
      } else if (quote) word += ch;
      else if (ch === '#' && word === null) {
        while (i < source.length && source[i] !== '\n') i++;
      } else if (ch === '(') {
        flush(true);
        scan(')');
      } else if (';&|\n)'.includes(ch)) flush(true);
      else if (ch.trim() === '') flush(false);
      else if (ch === '>') {
        flush(false);
        redirect = true;
        if (source[i] === '>') i++;
      } else word = (word ?? '') + ch;
    }
    flush(true);
  }
  scan();
  return segments;
}
function directPush(args) {
  let i = 0;
  while (args[i]?.startsWith('-')) {
    if (['--help', '-h'].includes(args[i])) return false;
    i += ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix'].includes(args[i]) ? 2 : 1;
  }
  return args[i] === 'push' && !args.slice(i + 1).some(arg => arg === '--help' || arg === '-h');
}
const hookOptions = ['--migrate-v09', '--enable-v3-hooks', '--disable-v3-hooks'];
const mutationOptions = [...hookOptions, '--write', '--delete', '--remove', '--install', '--in-place', '--output'];
function modifiesHook(command, args, home, cwd) {
  const protectedFile = file => file && hostHook(toolPath(cwd, file, home));
  if (['cat', 'echo', 'printf', 'git'].includes(command)) return false;
  if (args.some(arg => hookOptions.includes(arg)) && [command, ...args].some(word => path.basename(word) === 'install.sh')) {
    return canonicalPath(home) === canonicalPath(os.homedir());
  }
  if (['cp', 'install'].includes(command)) return protectedFile(args.at(-1));
  if (['tee', 'mv', 'rm', 'unlink', 'touch', 'truncate', 'chmod', 'chown', 'ln'].includes(command)
      || (['sed', 'perl'].includes(command) && args.some(a => /^-\w*i/.test(a)))
      || args.some(a => mutationOptions.includes(a.split('=')[0]))) {
    return args.some(a => protectedFile(a.startsWith('--') ? a.slice(a.indexOf('=') + 1) : a));
  }
  for (const arg of args) {
    if (!/\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|unlinkSync|write_text|write_bytes|open\s*\([^,]+,\s*['"][wax+])/.test(arg)) continue;
    for (const [, envHome, file] of arg.matchAll(/(process\.env\.HOME\s*\+\s*)?['"]([^'"]+\.json[^'"]*)['"]/g)) {
      if (protectedFile(envHome ? home + file : file)) return true;
    }
  }
  return false;
}
function shellLock(source, cwd) {
  for (const { words, outputs } of shellSegments(source)) {
    const tokens = [...words, ...outputs];
    if (/\bhook\b.*\buser-prompt\b|\b(?:owner\.key|owner-words\.jsonl|warp-owner\.pub|SELF_LOOP_OWNER_KEY)\b/.test(tokens.join(' ')) ||
        tokens.some(t => ownerTarget(canonicalPath(toolPath(cwd, t))))) return ownerLock;
    if (outputs.some(file => hostHook(toolPath(cwd, file)))) return hookLock;
    let i = 0, home = os.homedir();
    while (i < words.length) {
      const word = words[i], base = path.basename(word);
      if (/^[A-Za-z_]\w*=/.test(word)) {
        if (word.startsWith('HOME=')) home = toolPath(cwd, word.slice(5));
        i++;
      } else if (['env', 'command', 'nohup', 'timeout'].includes(base)) {
        i++;
        while (words[i]?.startsWith('-')) i += ['-u', '--unset', '-k', '--kill-after', '-s', '--signal'].includes(words[i]) ? 2 : 1;
        if (base === 'timeout') i++;
      } else break;
    }
    const command = path.basename(words[i] ?? '');
    const args = words.slice(i + 1);
    if (command === 'git' && directPush(args)) return pushLock;
    if (modifiesHook(command, args, home, cwd)) return hookLock;
    const edits = ['tee', 'mv', 'rm', 'touch', 'truncate', 'unlink'].includes(command) || (['sed', 'perl'].includes(command) && args.some(a => /^-\w*i/.test(a)));
    for (const file of [...outputs, ...(edits ? args : ['cp', 'install'].includes(command) ? args.slice(-1) : [])]) {
      const lock = orchestratorLock(toolPath(cwd, file, home), false);
      if (lock) return lock;
    }
  }
}
function preToolHook(sub, harness) {
  if (sub === 'user-prompt') {
    try {
      const e = JSON.parse(fs.readFileSync(0, 'utf8'));
      intentMod.recordOwnerPromptHook({ ...e, prompt: e.prompt ?? e.lastUserInput, cwd: e.cwd ?? e.workingDirectory, transcript_path: e.transcript_path ?? e.transcriptPath });
    } catch { /* Prompt capture must never interrupt the owner. */ }
    return 0;
  }
  if (sub !== 'pre-tool' || !['auto', 'antigravity', 'claude'].includes(harness)) {
    console.error(renderCommandHelp('hook'));
    return 2;
  }
  const raw = fs.readFileSync(0, 'utf8').trim();
  if (!raw) return 0;
  let ag = harness === 'antigravity', reason;
  try {
    const input = JSON.parse(raw);
    const call = input.toolCall;
    if (harness === 'auto') ag = call != null && typeof call === 'object';
    const name = ag ? call?.name : input.tool_name;
    const payload = ag ? call?.args ?? call?.arguments ?? call?.argumentsJson : input.tool_input;
    const args = (typeof payload === 'string' ? JSON.parse(payload) : payload) ?? {};
    const cwd = (ag ? input.workingDirectory || input.workspaceRoots?.[0] : input.cwd) || process.cwd();
    if (['run_command', 'shell_exec', 'run_shell_command', 'Bash', 'Shell'].includes(name)) {
      reason = shellLock(String(args.CommandLine ?? args.command ?? ''), cwd);
    } else {
      const editing = ['write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(name);
      const paths = [args.Path, args.path, args.file_path, args.filePath, args.TargetFile, args.SourceFile, args.AbsolutePath, args.notebook_path, args.paths].flat();
      for (const file of paths) {
        if (!file || typeof file !== 'string') continue;
        const target = toolPath(cwd, file);
        if (ownerTarget(target) || ownerTarget(canonicalPath(target))) reason = ownerLock;
        else if (editing) reason = hostHook(target) ? hookLock : orchestratorLock(target);
        if (reason) break;
      }
    }
  } catch {
    reason = 'invalid pre-tool input';
  }
  if (reason) {
    const message = 'self-loop guard: ' + reason;
    console.log(JSON.stringify(ag ? { decision: 'deny', reason: message } : {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: message },
    }));
  }
  return 0;
}
function refusePush(flags, reason, details = {}) {
  if (flags.json) console.log(JSON.stringify({ ok: false, reason, ...details }));
  else {
    console.error(`PUSH REFUSED (${reason}): ${details.stderr || details.hint || details.ref || ''}`.trim());
    if (details.failedLogExcerpt) console.error(details.failedLogExcerpt);
  }
  return 1;
}
function resolveGitHubRepoSlug(repoDir, remote) {
  if (process.env.SELF_LOOP_GH_REPO && process.env.SELF_LOOP_GH_REPO.trim()) return process.env.SELF_LOOP_GH_REPO.trim();
  let url = String(remote ?? '').trim();
  if (!url.includes('://') && !url.includes('@') && !url.includes('/')) {
    try { url = git(repoDir, ['remote', 'get-url', url]).trim(); } catch { return null; }
  }
  const idx = url.toLowerCase().indexOf('github.com');
  if (idx < 0) return null;
  let tail = url.slice(idx + 'github.com'.length);
  if (tail.startsWith(':') || tail.startsWith('/')) tail = tail.slice(1);
  else return null;
  while (tail.endsWith('/')) tail = tail.slice(0, -1);
  if (tail.endsWith('.git')) tail = tail.slice(0, -4);
  const parts = tail.split('/').filter(Boolean);
  return parts.length === 2 ? `${parts[0]}/${parts[1]}` : null;
}
async function waitRemoteCi(repoDir, stateDir, cfg, { remote, verifiedHead, timeoutMs }) {
  const ghRepo = resolveGitHubRepoSlug(repoDir, remote);
  if (!ghRepo) {
    return {
      ok: false,
      reason: 'ci-unsupported-remote',
      detail: { remote, verifiedHead, pushed: true, hint: 'remote is not a GitHub repository (or set SELF_LOOP_GH_REPO=owner/repo)' },
    };
  }
  let hasWorkflows = false;
  try {
    const names = git(repoDir, ['ls-tree', '--name-only', `${verifiedHead}:.github/workflows`]).split('\n').map((s) => s.trim());
    hasWorkflows = names.some((f) => f.endsWith('.yml') || f.endsWith('.yaml'));
  } catch { hasWorkflows = false; }
  const started = Date.now();
  const deadline = started + timeoutMs;
  const pollMs = Math.max(10, Number(process.env.SELF_LOOP_CI_POLL_MS) || 5000);
  const appearMs = Math.min(timeoutMs, Math.max(pollMs, Number(process.env.SELF_LOOP_CI_APPEAR_MS) || 45_000));
  const settleMs = process.env.SELF_LOOP_CI_SETTLE_MS !== undefined
    ? Math.max(0, Number(process.env.SELF_LOOP_CI_SETTLE_MS))
    : (process.env.SELF_LOOP_CI_POLL_MS ? 0 : 4000);
  const passing = new Set(['success', 'neutral', 'skipped']);
  while (true) {
    const listRes = spawnSync('gh', [
      'run', 'list', '-R', ghRepo, '--commit', verifiedHead, '--limit', '20',
      '--json', 'databaseId,status,conclusion,name,url,workflowName,event',
    ], { cwd: repoDir, env: cleanGitEnv(), encoding: 'utf8', timeout: 30_000 });
    if (listRes.error || listRes.status !== 0) {
      const stderr = listRes.stderr?.trim() || listRes.error?.message || 'gh run list failed';
      tryPassiveFeedback(() => recordFeedbackEvent({
        repoDir, stateDir, cfg, kind: 'friction', operation: 'push', reason: 'ci-check-failed',
        title: 'Failed to query remote GitHub Actions CI after self-loop push',
        summary: `${verifiedHead.slice(0, 10)}: ${stderr}`,
      }));
      return { ok: false, reason: 'ci-check-failed', detail: { ghRepo, verifiedHead, pushed: true, stderr } };
    }
    let runs = [];
    try { runs = JSON.parse(listRes.stdout || '[]'); } catch { runs = []; }
    if (!Array.isArray(runs)) runs = [];
    if (runs.length === 0) {
      if (!hasWorkflows) return { ok: true, ci: { waited: true, ghRepo, status: 'no-workflows', runs: [] } };
      if (Date.now() - started >= appearMs || Date.now() >= deadline) {
        tryPassiveFeedback(() => recordFeedbackEvent({
          repoDir, stateDir, cfg, kind: 'friction', operation: 'push', reason: 'ci-no-runs-detected',
          title: 'No GitHub Actions runs appeared for pushed Verified Head',
          summary: `${verifiedHead.slice(0, 10)} on ${ghRepo}`,
        }));
        return {
          ok: false,
          reason: 'ci-no-runs-detected',
          detail: { ghRepo, verifiedHead, pushed: true, hint: 'No GitHub Actions runs appeared for Verified Head within timeout' },
        };
      }
    } else {
      const completed = runs.filter((r) => r.status === 'completed');
      const failedRuns = completed.filter((r) => !passing.has(String(r.conclusion ?? '').toLowerCase()));
      if (failedRuns.length > 0) {
        let failedLogExcerpt = '';
        if (failedRuns[0]?.databaseId != null) {
          const logRes = spawnSync('gh', ['run', 'view', String(failedRuns[0].databaseId), '-R', ghRepo, '--log-failed'], {
            cwd: repoDir, env: cleanGitEnv(), encoding: 'utf8', timeout: 30_000,
          });
          if (logRes.status === 0 && logRes.stdout) {
            const lines = logRes.stdout.trimEnd().split('\n');
            const focus = lines.filter((l) => l.includes('not ok ') || l.includes('Error:') || l.includes('AssertionError') || l.includes('##[error]'));
            failedLogExcerpt = (focus.length ? focus : lines).slice(-25).join('\n');
          }
        }
        const failedSummary = failedRuns.map((r) => `${r.workflowName || r.name || r.databaseId}:${r.conclusion}${r.url ? ' (' + r.url + ')' : ''}`).join(', ');
        tryPassiveFeedback(() => recordFeedbackEvent({
          repoDir, stateDir, cfg, kind: 'friction', operation: 'push', reason: 'remote-ci-failed',
          title: 'Remote GitHub Actions CI failed after self-loop push',
          summary: `${verifiedHead.slice(0, 10)}: ${failedSummary}`,
        }));
        return {
          ok: false,
          reason: 'remote-ci-failed',
          detail: {
            ghRepo, verifiedHead, pushed: true, failedRuns,
            ...(failedLogExcerpt ? { failedLogExcerpt } : {}),
            hint: `Remote CI failed (${failedSummary}). Fix root cause, certify via admit + promote, and re-run self-loop push --wait-ci.`,
          },
        };
      }
      if (Date.now() - started >= settleMs && completed.length === runs.length) {
        return { ok: true, ci: { waited: true, ghRepo, status: 'passed', runs } };
      }
      if (Date.now() >= deadline) {
        tryPassiveFeedback(() => recordFeedbackEvent({
          repoDir, stateDir, cfg, kind: 'friction', operation: 'push', reason: 'remote-ci-timeout',
          title: 'Timed out waiting for remote GitHub Actions CI after self-loop push',
          summary: `${verifiedHead.slice(0, 10)} (${timeoutMs}ms)`,
        }));
        return {
          ok: false,
          reason: 'remote-ci-timeout',
          detail: { ghRepo, verifiedHead, pushed: true, runs, hint: `Timed out after ${timeoutMs}ms waiting for remote CI` },
        };
      }
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(10, deadline - Date.now()))));
  }
}
async function pushVerified(repoDir, stateDir, flags, refs) {
  const ciTimeoutMs = msFlag(flags, 'ci-timeout-ms', 600_000);
  const waitCi = Boolean(flags['wait-ci']);
  const unverified = () => refusePush(flags, 'unverified-frontier', { hint: "run 'self-loop promote' before pushing" });
  if (!fs.existsSync(path.join(stateDir, 'warp.sqlite'))) return unverified();
  let verifiedHead, remote, resolvedRefs, dryRun, publication;
  const store = openStore(stateDir);
  try {
    ({ verifiedHead } = store.getFrontier());
    if (!verifiedHead) return unverified();
    if (git(repoDir, ['status', '--porcelain', '--untracked-files=no'])) return refusePush(flags, 'dirty-worktree');
    if (!refs.length) {
      try { refs.push(git(repoDir, ['symbolic-ref', '--short', '-q', 'HEAD']).trim()); }
      catch { return refusePush(flags, 'detached-head', { hint: 'pass an explicit ref such as HEAD:main' }); }
    }
    remote = typeof flags.remote === 'string' ? flags.remote : 'origin';
    const options = { cwd: repoDir, env: cleanGitEnv(), encoding: 'utf8' };
    resolvedRefs = [];
    const refspecs = [];
    for (const ref of refs) {
      const [src, dest, extra] = ref.split(':');
      if (extra !== undefined || dest === '' || !ref) return refusePush(flags, 'invalid-ref', { ref });
      let object, commitSha, fullName;
      try {
        const resolve = (...args) => git(repoDir, ['rev-parse', '--verify', ...args, '--end-of-options', src || 'HEAD']).trim();
        object = resolve();
        commitSha = gitSha(repoDir, object);
        fullName = resolve('--symbolic-full-name');
      } catch { return refusePush(flags, 'invalid-ref', { ref }); }
      if (commitSha !== verifiedHead && spawnSync('git', ['merge-base', '--is-ancestor', commitSha, verifiedHead], options).status !== 0) {
        return refusePush(flags, 'unpromoted-commit', { ref, commitSha, verifiedHead });
      }
      const prefix = fullName.startsWith('refs/tags/') ? 'refs/tags/' : 'refs/heads/';
      const target = dest ? (dest.startsWith('refs/') ? dest : prefix + dest) : fullName;
      if (!target.startsWith('refs/')) return refusePush(flags, 'invalid-ref', { ref });
      refspecs.push(`${object}:${target}`);
      resolvedRefs.push({ ref, commitSha });
    }
    dryRun = Boolean(flags['dry-run']);
    const result = spawnSync('git', ['push', ...(dryRun ? ['--dry-run'] : []), '--', remote, ...refspecs], options);
    if (result.status !== 0) return refusePush(flags, 'git-push-failed', { stderr: result.stderr?.trim() || result.error?.message });
    publication = { remote, verifiedHead, refs };
    if (!dryRun) store.appendEvent('PUSH', publication);
  } finally { store.close(); }
  let ciField = {};
  if (waitCi) {
    if (dryRun) {
      ciField = { ci: { waited: false, skipped: 'dry-run' } };
    } else {
      const cfg = loadConfig(stateDir);
      const ciRes = await waitRemoteCi(repoDir, stateDir, cfg, { remote, verifiedHead, timeoutMs: ciTimeoutMs });
      if (!ciRes.ok) return refusePush(flags, ciRes.reason, ciRes.detail);
      ciField = { ci: ciRes.ci };
    }
  }
  const output = { ok: true, pushed: !dryRun, ...publication, ...(dryRun && { dryRun, refs: resolvedRefs }), ...ciField };
  const ciSuffix = ciField.ci?.waited ? ` | CI ${String(ciField.ci.status).toUpperCase()} (${ciField.ci.runs.length} run(s))` : '';
  console.log(flags.json ? JSON.stringify(output)
    : `${dryRun ? 'DRY RUN' : 'PUSHED'} ${refs.join(', ')} -> ${remote} (Verified Head ${verifiedHead.slice(0, 10)}${ciSuffix})`);
  return 0;
}

// A detached service can escape its probe's process group. Only an inherited task marker
// establishes ownership. PID 1, elapsed time and a deleted worktree never suffice.
function taskScope(repoDir) {
  if (process.platform !== 'linux') return null;
  try {
    if (Number(fs.readlinkSync('/proc/self')) !== process.pid) return null;
    const root = fs.realpathSync(repoDir), uid = process.getuid();
    const key = sha256([root, uid, fs.readlinkSync('/proc/self/ns/pid')]);
    const info = readLinuxProcessInfo(process.pid);
    if (!info) return null;
    const marker = `${key}:${process.pid}:${info.start}`;
    return { root, uid, key, marker };
  } catch { return null; }
}
function taskMarker(dir) {
  const env = fs.readFileSync(dir + '/environ');
  const prefix = 'SELF_LOOP_TASK=';
  const offset = env.indexOf(prefix);
  if (offset < 0 || (offset && env[offset - 1])) return null;
  const end = env.indexOf(0, offset);
  if (end < 0 || env.indexOf(prefix, end) >= 0) return null;
  return env.toString('utf8', offset + prefix.length, end);
}
async function sweepTasks(scope, { dryRun = false, finishing = false, inspect = false } = {}) {
  const candidates = [], signaled = [], reportOnly = [], pending = new Map();
  const out = { supported: false, dryRun, candidates, signaled, reportOnly, survivors: [] };
  if (!scope) return out;
  const callers = new Set();
  let entries;
  try {
    for (let pid = process.pid; pid > 1 && !callers.has(pid); pid = readLinuxProcessInfo(pid).parent) callers.add(pid);
    entries = fs.readdirSync('/proc');
  } catch { return out; }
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
        // A subreaper such as the user's systemd may adopt children before PID 1 can.
        const parent = '/proc/' + info.parent;
        let reason;
        if (cwd.endsWith(' (deleted)')) reason = 'deleted-cwd';
        else if (info.parent === 1) reason = 'unmarked-orphan';
        else if (info.detached) reason = 'detached-session';
        else if (fs.statSync(parent).uid === scope.uid && fs.readFileSync(parent + '/comm', 'utf8').trim() === 'systemd') reason = 'systemd-child';
        if (reason) reportOnly.push({ pid, reason });
        continue;
      }
      const [key, source, born] = marker.split(':');
      const owner = Number(source), start = Number(born);
      if (key !== scope.key || marker !== `${key}:${owner}:${start}` || owner === pid) continue;
      if (!Number.isSafeInteger(owner) || owner < 1 || owner > 4194304 || !Number.isSafeInteger(start) || start < 0 || start > info.start) continue;
      if (!(finishing && marker === scope.marker) && !isLinuxOwnerDead(owner, start)) continue;
      candidates.push(pid);
      if (dryRun) continue;
      pending.set(pid, info.start);
      if (fs.statSync(dir).uid !== scope.uid || taskMarker(dir) !== marker || readLinuxProcessInfo(pid).start !== info.start) continue;
      process.kill(pid, 'SIGTERM');
      signaled.push(pid);
    } catch { /* Exits and restricted /proc entries cannot authorize a signal. */ }
  }
  // Verify disappearance, including zombie transitions. Never escalate to SIGKILL.
  for (let n = 0; pending.size && n <= 10; n++) {
    if (n) await new Promise(resolve => setTimeout(resolve, 25));
    for (const [pid, start] of pending) if (isLinuxOwnerDead(pid, start)) pending.delete(pid);
  }
  out.survivors = [...pending.keys()];
  return out;
}
function resolveAuthoritativeWorkspace(cwd, flags, cmd) {
  if (flags.repo || flags.state) {
    const repoDir = path.resolve(flags.repo ?? cwd);
    const stateDir = path.resolve(flags.state ?? path.join(repoDir, DEFAULT_STATE_DIR_NAME));
    return { repoDir, stateDir };
  }
  if (cmd !== 'init' && cmd !== 'selfcheck') {
    let dir = path.resolve(cwd);
    while (true) {
      const manifestPath = path.join(dir, manifestName);
      if (fs.existsSync(manifestPath)) {
        try {
          const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
          if (typeof manifest?.repoDir === 'string' && manifest.repoDir.trim()
            && typeof manifest?.stateDir === 'string' && manifest.stateDir.trim()) {
            return { repoDir: path.resolve(manifest.repoDir), stateDir: path.resolve(manifest.stateDir) };
          }
        } catch { /* fall through to git worktree resolution */ }
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    try {
      const res = spawnSync('git', ['rev-parse', '--show-toplevel', '--git-common-dir'], {
        cwd, encoding: 'utf8', env: cleanGitEnv(),
      });
      if (res.status === 0) {
        const [topLevel, commonDir] = res.stdout.trim().split('\n').map((s) => s.trim()).filter(Boolean);
        if (topLevel && commonDir) {
          const absTop = path.resolve(cwd, topLevel);
          const absCommon = path.resolve(cwd, commonDir);
          const mainRepo = path.basename(absCommon) === '.git' ? path.dirname(absCommon) : null;
          if (mainRepo && mainRepo !== absTop && fs.existsSync(path.join(mainRepo, DEFAULT_STATE_DIR_NAME, 'warp.sqlite'))) {
            return { repoDir: mainRepo, stateDir: path.join(mainRepo, DEFAULT_STATE_DIR_NAME) };
          }
        }
      }
    } catch { /* not a linked worktree */ }
  }
  const repoDir = path.resolve(cwd);
  return { repoDir, stateDir: path.join(repoDir, DEFAULT_STATE_DIR_NAME) };
}
const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
const taskCommands = new Set(['init', 'wave', 'matrix', 'dispatch', 'run', 'admit', 'promote', 'selfcheck', 'verify', 'watch', 'strength', 'challenge', 'twin']);
export async function runCli(argv = process.argv.slice(2)) {
  const { positional, flags } = parseArgs(argv);
  const cmd = positional[0] ?? 'status';
  const sub = positional[1];
  if (cmd === 'push' && argv.some(arg => arg.startsWith('+') || ['-f', '--force', '--force-with-lease'].includes(arg.split('=')[0]))) {
    return refusePush(flags, 'force-push-forbidden');
  }
  const helpFor = cmd === 'help' ? sub : flags.help ? positional[0] : null;
  if (helpFor && VALID_COMMAND_SET.has(helpFor) && helpFor !== 'help') {
    console.log(renderCommandHelp(helpFor));
    return 0;
  }
  if (cmd === 'help' || flags.help) {
    console.log([
      `${BANNER} — Deterministic Oracle & Incremental Behavioral Claim Engine`,
      'Commands (`self-loop` or `warp`); `self-loop <command> --help` lists every flag:',
      ...CLI_COMMANDS.map((c) => `  ${c.usage.padEnd(76)} ${c.summary}`),
    ].join('\n'));
    return 0;
  }
  if (!VALID_COMMAND_SET.has(cmd)) {
    const msg = `Unknown command: ${cmd}. Run 'self-loop help' for available commands.`;
    if (flags.json) console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
    else console.error(msg);
    return 1;
  }
  const unknown = unknownFlags(cmd, flags);
  if (unknown.length) {
    const msg = `Unknown flag for '${cmd}': ${unknown.join(', ')}. Run 'self-loop ${cmd} --help'.`;
    if (flags.json) console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
    else console.error(msg);
    return 2;
  }
  const { repoDir, stateDir } = resolveAuthoritativeWorkspace(process.cwd(), flags, cmd);
  if (cmd === 'sweep') {
    const result = await sweepTasks(taskScope(repoDir), { dryRun: Boolean(flags['dry-run']), inspect: true });
    console.log(flags.json ? JSON.stringify(result, null, 2) : !result.supported ? 'SWEEP SKIPPED (requires readable Linux /proc and checkout)'
      : `SWEEP${result.dryRun ? ' PREVIEW' : ''} candidates=${result.candidates} signaled=${result.signaled} survivors=${result.survivors} report-only=${result.reportOnly.map(r => r.pid)}`);
    return result.survivors.length ? 1 : 0;
  }
  const execute = () => runCommand({ positional, cmd, sub, flags, repoDir, stateDir });
  // Imported runCli calls share an embedding process and cannot own its environment.
  const scope = isMain && taskCommands.has(cmd) && taskScope(repoDir);
  if (!scope) return execute();
  const sweep = async (finishing) => {
    const result = await sweepTasks(scope, { finishing });
    if (result.candidates.length) console.error(`[sweep ${finishing ? 'after' : 'before'}] signaled=${result.signaled} survivors=${result.survivors}`);
  };
  await sweep(false);
  process.env.SELF_LOOP_TASK = scope.marker;
  try { return await execute(); }
  finally { delete process.env.SELF_LOOP_TASK; await sweep(true); }
}
async function runCommand({ positional, cmd, sub, flags, repoDir, stateDir }) {
  if (cmd === 'push') return pushVerified(repoDir, stateDir, flags, positional.slice(1).concat(flags['--'] ?? []));
  if (cmd === 'hook') return preToolHook(sub, flags.harness ?? 'auto');
  if (cmd === 'intent' && ['sense', 'probe', 'charter', 'seal', 'audit'].includes(sub)) {
    const readOnly = ['sense', 'probe'].includes(sub);
    if (!readOnly) ensureGitExclude(repoDir);
    const source = readOnly ? null : openStore(stateDir);
    try {
      const result = negotiate(sub, flags, repoDir, stateDir, source);
      console.log(!flags.json && sub === 'charter' && result.ok ? result.text : JSON.stringify(result, null, 2));
      return result.ok === false ? 1 : 0;
    } catch (e) { console.log(JSON.stringify({ ok: false, reason: e.message })); return 1; }
    finally { source?.close(); }
  }
  if (cmd === 'twin') return runTwin(repoDir, sub, flags);
  if (cmd === 'watch') return watch(flags);
  if (cmd === 'selfcheck') return selfcheck(repoDir, stateDir, flags);
  if (cmd === 'docs') {
    const checkOnly = !flags.sync || Boolean(flags.check);
    const res = syncGeneratedDocs(repoDir, { checkOnly });
    console.log(flags.json ? JSON.stringify(res, null, 2)
      : res.ok ? 'WARP DOCS: IN SYNC'
      : checkOnly ? `WARP DOCS DRIFTED: ${res.driftedFiles.join(', ')}`
      : `WARP DOCS SYNCED: ${res.updatedFiles.join(', ')}`);
    return checkOnly && !res.ok ? 1 : 0;
  }
  if (cmd === 'check') {
    const cfg = loadConfig(stateDir);
    const layerRules = cfg.layerRules ?? cfg.architecture?.layers ?? cfg.layers ?? {};
    const strict = Boolean(flags.strict || cfg.strictRatchet || cfg.architecture?.strict);
    const headCommitSha = flags.commit ? gitSha(repoDir, flags.commit) : null;
    const headGraph = headCommitSha ? graphMod.scanCommitGraph(repoDir, headCommitSha) : graphMod.scanModuleGraph(repoDir);
    let baseSha = flags.base ? gitSha(repoDir, flags.base) : null;
    if (!baseSha && fs.existsSync(path.join(stateDir, 'warp.sqlite'))) {
      const roStore = openStore(stateDir);
      try { baseSha = roStore.getFrontier().verifiedHead; } finally { roStore.close(); }
    }
    let ratchet = null, baseDomains = null, lv;
    if (baseSha) {
      try {
        const headSha = headCommitSha ?? gitSha(repoDir, 'HEAD');
        const baseGraph = graphMod.scanCommitGraph(repoDir, baseSha);
        const renames = graphMod.detectGitRenames(repoDir, baseSha, headSha);
        ratchet = graphMod.diffArchitectureRatchet(baseGraph, headGraph, { renames, layerRules, strict });
        lv = { ok: ratchet.violations.length === 0, violations: ratchet.violations, coveredEdges: ratchet.coveredEdges, totalEdges: ratchet.totalEdges };
        const bd = graphMod.analyzeDomainArchitecture(repoDir, { graph: baseGraph, commitSha: baseSha });
        if (bd.configured) baseDomains = bd;
      } catch { lv = graphMod.checkLayerViolations(headGraph, layerRules); }
    } else { lv = graphMod.checkLayerViolations(headGraph, layerRules); }
    const domains = graphMod.analyzeDomainArchitecture(repoDir, { graph: headGraph, commitSha: headCommitSha });
    const scc = graphMod.findStronglyConnectedComponents(headGraph);
    const docsRes = flags.docs ? syncGeneratedDocs(repoDir, { checkOnly: true }) : null;
    const context = flags.context ? scanContextHygiene(repoDir) : null;
    const vacuous = Boolean(lv.vacuous || (Object.keys(layerRules).length > 0 && lv.coveredEdges === 0 && lv.totalEdges > 0));
    const findings = [
      ...lv.violations,
      ...(strict && vacuous && Object.keys(layerRules).length > 0 ? [{ from: '.', to: '.', kind: 'vacuous-layer-check', fixHint: 'Layer rules matched zero edges; check layer rules in .warp/config.json.' }] : []),
      ...(strict && domains.configured && domains.deepImports > (baseDomains?.deepImports ?? Infinity) ? domains.deepImportEdges.map((e) => ({
        from: e.from, to: e.to, kind: 'domain-deep-import-growth',
        fixHint: `Domain ${e.domain} deep imports grew (${baseDomains.deepImports} -> ${domains.deepImports}); import via domain entry.`,
      })) : []),
      ...(domains.forbiddenDepEdges ?? []).map((e) => ({
        from: e.from, to: e.to, kind: 'domain-dep-violation',
        fixHint: `Domain ${e.fromDomain} may not depend on ${e.toDomain} (${e.kind} edge); update domains.json allowDeps or invert the dependency.`,
      })),
      ...(domains.manifestCycles ?? []).map((cycle) => ({
        from: cycle[0], to: cycle[cycle.length - 1], kind: 'manifest-cycle',
        fixHint: `Workspace crate cycle detected in Cargo.toml: ${cycle.join(' -> ')} -> ${cycle[0]}.`,
      })),
      ...(strict && ratchet ? ratchet.grownCycleModules.map((g) => ({
        from: g.file, to: g.file, kind: 'cycle-growth',
        fixHint: `Cycle size for ${g.file} grew (${g.baseCycleSize} -> ${g.headCycleSize}); break the new cycle edge.`,
      })) : []),
      ...(docsRes && !docsRes.ok ? docsRes.driftedFiles.map((f) => ({
        from: f, to: f, kind: 'doc-drift', fixHint: `Run 'self-loop docs --sync' to update generated blocks in ${f}.`,
      })) : []),
      ...(context && !context.ok ? context.issues.map((i) => ({ from: `${i.file}:${i.line}`, to: i.kind, kind: `context-${i.kind}`, fixHint: i.detail })) : []),
    ];
    const ok = findings.length === 0 && (!context || context.ok);
    const payload = {
      ok, findings, coveredEdges: lv.coveredEdges, totalEdges: lv.totalEdges, cycles: scc.cycleComponents.length, domains,
      ...(ratchet ? { grownCycleModules: ratchet.grownCycleModules, newCycleEdges: ratchet.newCycleEdges, removedExports: ratchet.removedExports } : {}),
      ...(docsRes ? { docsInSync: docsRes.ok, driftedDocs: docsRes.driftedFiles } : {}),
      ...(context ? { context } : {}),
    };
    console.log(flags.json ? JSON.stringify(payload, null, 2) : ok ? 'WARP CHECK: CLEAN'
      : `WARP CHECK FAILED:\n${findings.map((f) => `  ${f.from} -> ${f.to}: ${f.fixHint}`).join('\n')}`);
    return ok ? 0 : 1;
  }
  if (cmd === 'entropy') {
    const commitSha = flags.commit ? gitSha(repoDir, flags.commit) : null;
    if (flags.base) {
      const delta = measureDelta(repoDir, { baseSha: gitSha(repoDir, flags.base), headSha: commitSha, stateDir });
      console.log(flags.json ? JSON.stringify(delta, null, 2) : entropyLine(delta));
    } else {
      const report = scanEntropyDebt(repoDir, { commitSha, stateDir });
      const { totals, cloneGroups, wrappers, unusedExports } = report;
      console.log(flags.json ? JSON.stringify(report, null, 2)
        : 'ENTROPY: ' + totals.total.mass + ' tokens (' + totals.src.mass + ' source, ' + totals.test.mass + ' test) | '
          + cloneGroups.length + ' clone groups | ' + wrappers.length + ' wrappers | ' + unusedExports.length + ' unused exports');
    }
    return 0;
  }
  if (cmd === 'feedback' && sub !== 'promote-claim') {
    const cfg = loadConfig(stateDir);
    const dir = typeof flags.dir === 'string' && flags.dir.trim() ? flags.dir.trim() : null;
    try {
      if (sub === 'report') {
        const kind = typeof flags.kind === 'string' ? flags.kind.trim() : '';
        const title = typeof flags.title === 'string' ? flags.title.trim() : '';
        if (!kind || !title) throw new Error('feedback report requires --kind <k> --title "<t>"');
        const summary = typeof flags.summary === 'string' ? flags.summary : '';
        const operation = typeof flags.operation === 'string' ? flags.operation : '';
        const reason = typeof flags.reason === 'string' ? flags.reason : '';
        let item = recordFeedbackEvent({ repoDir, stateDir, cfg, dir, kind, operation, reason, title, summary });
        let upstreamIssueUrl = item.upstreamIssueUrl ?? null;
        let published = false;
        let publishError = null;
        if (flags['publish-gh']) {
          const ghRepo = typeof flags['gh-repo'] === 'string' ? flags['gh-repo'].trim() : '';
          if (!ghRepo) throw new Error('feedback report --publish-gh requires --gh-repo <owner/repo>');
          const body = [item.summary, item.operation ? `Operation: ${item.operation}` : '', item.reason ? `Reason: ${item.reason}` : ''].filter(Boolean).join('\n\n') || item.title;
          const res = spawnSync('gh', ['issue', 'create', '-R', ghRepo, '--title', item.title, '--body', body], { encoding: 'utf8' });
          if (res.status === 0) {
            const url = String(res.stdout ?? '').trim().split('\n').pop()?.trim() || null;
            upstreamIssueUrl = url;
            published = Boolean(url);
            if (url) item = updateFeedbackEvent({ stateDir, cfg, dir, id: item.id, patch: { upstreamIssueUrl: url } }) ?? item;
          } else {
            publishError = String(res.stderr || res.error?.message || `gh exited with status ${res.status}`).trim();
          }
        }
        const out = { ok: true, ...(flags['publish-gh'] ? { published, ...(publishError ? { publishError } : {}) } : {}), item };
        console.log(flags.json ? JSON.stringify(out, null, 2) : `FEEDBACK ${item.id} (${item.kind}, ${item.status}, x${item.occurrences}): ${item.title}${upstreamIssueUrl ? ` -> ${upstreamIssueUrl}` : ''}`);
        return 0;
      }
      if (sub === 'resolve') {
        const id = typeof flags.id === 'string' ? flags.id.trim() : '';
        if (!id) throw new Error('feedback resolve requires --id <fb-id>');
        const item = updateFeedbackEvent({ stateDir, cfg, dir, id, patch: { status: 'resolved', ...(flags.note !== undefined ? { note: String(flags.note) } : {}) } });
        if (!item) {
          const msg = `Unknown feedback item: ${id}`;
          console.log(flags.json ? JSON.stringify({ ok: false, error: msg }, null, 2) : msg);
          return 1;
        }
        console.log(flags.json ? JSON.stringify({ ok: true, item }, null, 2) : `RESOLVED ${item.id}: ${item.title}`);
        return 0;
      }
      if (sub === 'list' || !sub) {
        const status = typeof flags.status === 'string' ? flags.status.trim() : 'all';
        const items = listFeedbackEvents({ stateDir, cfg, dir, status });
        console.log(flags.json ? JSON.stringify({ count: items.length, items }, null, 2)
          : items.length === 0 ? 'FEEDBACK INBOX: empty'
          : items.map((e) => `${e.id} [${e.status}] (${e.kind} x${e.occurrences}${e.recurrencesAfterFix ? ` recur:${e.recurrencesAfterFix}` : ''}) ${e.title}`).join('\n'));
        return 0;
      }
      throw new Error(`Unknown feedback subcommand: ${sub} (expected report | list | promote-claim | resolve)`);
    } catch (err) {
      if (err instanceof RangeError) {
        console.log(flags.json ? JSON.stringify({ ok: false, error: err.message }, null, 2) : err.message);
        return 1;
      }
      throw err;
    }
  }
  if (cmd === 'audit' && flags.file === undefined) {
    const source = fs.existsSync(path.join(stateDir, 'warp.sqlite')) ? openStore(stateDir) : null;
    try {
      const commitSha = flags.commit ?? source?.getFrontier().verifiedHead ?? 'HEAD';
      const maxPacks = positiveInteger(flags['max-packs'] ?? 4, 'max-packs');
      const pack = compileAuditPack({ store: source, repoDir, commitSha, sinceSha: flags.since, maxPacks });
      console.log(JSON.stringify(pack, null, 2));
      return 0;
    } finally { source?.close(); }
  }
  ensureGitExclude(repoDir);
  const store = openStore(stateDir);
  const cfg = loadConfig(stateDir);
  function requireIntent(claims, plan = {}) {
    const trust = intentMod.detectTrustTier({ repoDir, stateDir, config: cfg });
    const active = store.listIntentCharters({ statuses: ['sealed', 'assumed'] }).filter(c =>
      (!trust.enforced || c.trustTier !== 'unenrolled') && store.getDecision(c.decisionId)?.status !== 'superseded');
    const matching = active.findLast(c => claims.length && claims.every(cl => c.claims?.includes(cl.id)));
    const charterId = flags.charter ?? plan.charterId ?? (typeof plan.charter === 'string' ? plan.charter : matching?.id);
    const batch = claims.map(c => c.requiredProbeIds ? { ...c, risk: Math.max(c.risk, c.declaredRisk ?? 0),
      reads: c.requiredProbeIds.flatMap(id => store.getProbe(id)?.reads ?? []) } : c);
    const gate = intentMod.gatePathY(store, { ...plan, claims: batch }, { trust, charterId });
    if (gate.enforced) for (const c of claims) {
      const goals = listFlag(c.decisions ?? c.decision ?? c.goalDecisionIds);
      if (active.some(ch => goals.includes(ch.decisionId) && ch.claims?.length && !ch.claims.includes(c.id))) {
        gate.ok = false;
        gate.reason = 'claims-outside-charter: ' + c.id;
      }
    }
    if (!gate.ok) throw Object.assign(Error(gate.reason), { intentGate: gate });
    const explicit = active.find(c => c.id === charterId && !c.claims?.length);
    return { ...gate, charterId: gate.charterId ?? explicit?.id ?? matching?.id };
  }
  function registerOrAmendClaim(storeRef, repo, state, claimInput, claimFlags) {
    const id = claimInput.id;
    const isFix = Boolean(claimInput.fix);
    const allowAmend = Boolean(claimFlags['allow-amend']);
    const existing = storeRef.getClaim(id);
    if (existing && ['LANDED', 'QUARANTINE', 'RETIRED'].includes(existing.state) && !allowAmend) {
      throw new Error('Cannot rewind terminal claim ' + id + ' from ' + existing.state + ' without --allow-amend');
    }
    const reads = listFlag(claimInput.reads ?? claimFlags.reads);
    const claim = {
      id,
      title: claimInput.title ?? claimFlags.title ?? id,
      scope: claimInput.scope ?? listFlag(claimFlags.scope),
      writeScope: claimInput.writeScope ?? listFlag(claimFlags['write-scope']),
      after: claimInput.after ?? listFlag(claimFlags.after ?? claimFlags['depends-on']),
      risk: claimInput.risk ?? (claimFlags.risk ? Number(claimFlags.risk) : 0.2),
      allowOracleUpdate: Boolean(claimInput.allowOracleUpdate ?? claimFlags['allow-oracle-update']),
      allowContractUpdate: Boolean(claimInput.allowContractUpdate ?? claimFlags['allow-contract-update']),
      contracts: claimInput.contracts ?? claimContracts(storeRef, claimFlags),
      ...cleanupFields(repo, claimFlags),
      ...(existing && !allowAmend ? {
        state: existing.state,
        repairBudgetRemaining: existing.repairBudgetRemaining,
        tokensUsed: existing.tokensUsed,
        handoffsUsed: existing.handoffsUsed,
        provisionalAt: existing.provisionalAt,
        lastFailureSummary: existing.lastFailureSummary,
        lastWitnessPath: existing.lastWitnessPath,
      } : {}),
      ...(allowAmend && existing?.repairBudgetRemaining < 1 ? { repairBudgetRemaining: existing.repairBudgetRemaining } : {}),
    };
    const refused = registrationRefusal([{ ...claim, title: claimInput.rawTitle }], pendingRetirementFiles(storeRef, repo));
    if (refused) throw refused;
    const probeId = claimFlags['probe-id'] ?? 'P-' + id;
    const requiredProbeIds = [...(claimInput.requiredProbeIds ?? (isFix ? [probeId] : listFlag(claimFlags.probes)))];
    if (isFix && claimFlags['holdout-probe']) requiredProbeIds.push(probeId + '-holdout');
    const c = storeRef.tx(() => {
      const goalDecisionIds = [...(claimInput.goalDecisionIds ?? listFlag(claimFlags.decisions ?? claimFlags.decision))];
      const gate = requireIntent([{ ...claim, goalDecisionIds, ...(isFix ? { reads } : { requiredProbeIds }) }]);
      const card = gate.charterId && storeRef.getIntentCharter(gate.charterId)?.decisionId;
      if (card && !goalDecisionIds.includes(card)) goalDecisionIds.push(card);
      requiredProbeIds.push(...decisionProbes(storeRef, goalDecisionIds));
      if (isFix) {
        const pin = claimFlags['pin-oracle'] ? (claimFlags['pin-sha'] ? gitSha(repo, claimFlags['pin-sha']) : (storeRef.getFrontier().verifiedHead ?? gitSha(repo))) : null;
        const common = { surface: claimFlags.surface ?? 'cli', twinCassette: claimFlags.twin, reads, shareable: Boolean(claimFlags.shareable),
          exclusive: Boolean(claimFlags.exclusive), tier: probeTier(claimFlags), ...probeEnv(claimFlags, cfg) };
        storeRef.putProbe({ ...common, id: probeId, command: claimFlags.probe, holdout: false, pinnedOracleSha: pin,
          pinnedPaths: claimFlags['pin-paths'] ? listFlag(claimFlags['pin-paths']) : (pin ? reads : []) });
        if (claimFlags['holdout-probe']) storeRef.putProbe({ ...common, id: probeId + '-holdout', command: claimFlags['holdout-probe'], holdout: true });
      }
      if (claim.allowOracleUpdate && requiredProbeIds.some((pid) => storeRef.getProbe(pid)?.ratchet)
        && !goalDecisionIds.some((d) => storeRef.getDecision(d)?.tier === 'owner_directive')) {
        throw refusal('unverified-oracle-update', `${id} may update the oracle of a ratchet probe only when --decisions cites an owner_directive card`);
      }
      return storeRef.putClaim({ ...claim, goalDecisionIds, requiredProbeIds }, { allowAmend });
    });
    return { claim: c, requiredProbeIds };
  }
  try {
    if (cmd === 'audit') {
      if (flags.commit || flags.since || flags['max-packs']) throw new Error('--file takes a pinned plan and cannot override its range');
      let claims;
      try {
        const plan = JSON.parse(fs.readFileSync(path.resolve(flags.file), 'utf8'));
        claims = registerAuditFindings(store, repoDir, plan);
      } catch (error) {
        if (flags.json) console.log(JSON.stringify({ ok: false, error: error.message }));
        else console.error('AUDIT REFUSED: ' + error.message);
        return 1;
      }
      console.log(flags.json ? JSON.stringify({ claims }, null, 2) : 'Registered audit claims: ' + claims.map(c => c.id).join(', '));
      return 0;
    }
    if (cmd === 'init') {
      const cfgPath = path.join(stateDir, 'config.json');
      const models = cfg.models ?? detectDefaultModelPool();
      const probeCfg = { gitRefs: ['refs/tags/*'], ...cfg.probe };
      if (flags['timeout-ms'] !== undefined) probeCfg.timeoutMs = msFlag(flags, 'timeout-ms');
      if (flags['git-refs'] !== undefined) probeCfg.gitRefs = String(flags['git-refs']).split(',').map((s) => s.trim()).filter(Boolean);
      const lockSetup = probeMod.defaultLockfileSetup(repoDir);
      const suggestedSetup = lockSetup && { id: lockSetup.id, command: lockSetup.cmd, reads: lockSetup.reads, outputs: lockSetup.owns };
      const declared = (probeCfg.setup ?? []).filter((entry) => entry.id !== suggestedSetup?.id);
      const setupApplied = Boolean(flags['auto-setup'] && suggestedSetup
        && !declared.some((entry) => (entry.outputs ?? []).some((root) => suggestedSetup.outputs.includes(root))));
      if (setupApplied) probeCfg.setup = [...declared, suggestedSetup];
      const written = { ...cfg, models, maxConcurrency: Number(flags.concurrency ?? cfg.maxConcurrency ?? 6), probe: probeCfg };
      fs.writeFileSync(cfgPath, JSON.stringify(written, null, 2) + '\n', 'utf8');
      try {
        const head = gitSha(repoDir, 'HEAD');
        const front = store.getFrontier();
        if (!front.verifiedHead) store.setVerifiedHead(head, null);
        if (!front.candidateHead) store.setCandidateHead(head, null);
      } catch {}
      const snap = store.statusSnapshot();
      const out = { ok: true, repoDir, stateDir, models: written.models, frontier: snap.frontier,
        ...(suggestedSetup ? { suggestedSetup } : {}), ...(flags['auto-setup'] ? { setupApplied } : {}) };
      console.log(flags.json ? JSON.stringify(out, null, 2) : [`Initialized Self-Loop v4.0 at ${stateDir} (models: ${models.map((m) => `${m.tier}=${m.adapter}:${m.model}`).join(', ')})`,
        ...(setupApplied ? [`  probe.setup: ${suggestedSetup.id} = ${suggestedSetup.command} (builds ${suggestedSetup.outputs.join(', ')} per commit)`]
          : flags['auto-setup'] ? [`  probe.setup unchanged: ${suggestedSetup ? `a declared setup already builds ${suggestedSetup.outputs.join(', ')}` : 'no pnpm-lock.yaml, yarn.lock or package-lock.json here'}`] : [])].join('\n'));
      return 0;
    }
    if (cmd === 'intent') {
      if (sub === 'add') {
        const probeIds = (flags.probes ?? flags.probe) ? String(flags.probes ?? flags.probe).split(',').map((s) => s.trim()).filter(Boolean) : [];
        const d = intentMod.ingestOwnerDirective(store, {
          id: flags.id ?? `D-${Date.now()}`,
          wordId: flags.word ?? 'W-owner',
          rawText: flags.text,
          kind: flags.kind ?? 'goal',
          scope: flags.scope ? String(flags.scope).split(',') : ['*'],
          probeIds,
          denyWrites: flags['deny-writes'] ? String(flags['deny-writes']).split(',') : [],
          supersedes: flags.supersedes ? String(flags.supersedes).trim() : null,
          trust: intentMod.detectTrustTier({ repoDir, stateDir, config: cfg }), explicitWord: Boolean(flags.word),
        });
        intentMod.syncNorthStarFile(store, stateDir);
        console.log(flags.json ? JSON.stringify(d, null, 2) : `Recorded Decision ${d.id}`);
        return 0;
      }
      if (sub === 'reconcile') {
        if (!flags.file || flags.file === true) throw new Error('intent reconcile requires --word <W> --text "<t>" --file <interpretations.json>');
        const doc = JSON.parse(fs.readFileSync(path.resolve(String(flags.file)), 'utf8'));
        const res = intentMod.reconcileInterpretations(store, { wordId: flags.word, rawText: flags.text, interpretations: Array.isArray(doc) ? doc : doc.interpretations });
        intentMod.syncNorthStarFile(store, stateDir);
        console.log(flags.json ? JSON.stringify(res, null, 2) : [
          `RECONCILED ${flags.word}: ${res.admitted.length} admitted | ${res.assumed.length} assumed | ${res.questions.length} question(s) | ${res.rejected.length} rejected card(s)`,
          ...res.questions.flatMap((q) => [`  ${q.id} (impact ${q.impactScore}) ${q.question}`, `    A: ${q.optionA}`, `    B: ${q.optionB}`,
            `    answer: self-loop intent resolve --id ${q.assumedDecisionId} --word <W> --text "<owner's words>" --choice A|B|reject`]),
        ].join('\n'));
        return 0;
      }
      if (sub === 'resolve') {
        const retired = () => new Set(store.listClaims({ states: ['RETIRED'] }).map((c) => c.id));
        const before = retired();
        const res = intentMod.resolveIntentQuestion(store, {
          decisionId: flags.id === true ? undefined : flags.id, wordId: flags.word, rawText: flags.text,
          choice: flags.choice === undefined || flags.choice === true ? 'confirm' : flags.choice,
          optionText: typeof flags['option-text'] === 'string' ? flags['option-text'] : null,
          probeIds: (flags.probes ?? flags.probe) ? listFlag(flags.probes ?? flags.probe) : undefined,
          denyWrites: flags['deny-writes'] ? listFlag(flags['deny-writes']) : undefined,
        });
        intentMod.syncNorthStarFile(store, stateDir);
        const out = { ...res, retiredClaimIds: [...retired()].filter((id) => !before.has(id)) };
        console.log(flags.json ? JSON.stringify(out, null, 2)
          : `RESOLVED ${flags.id} -> ${res.resolvedDecision.id} (${res.resolvedDecision.kind})${res.supersededId ? ` | superseded ${res.supersededId}` : ''}${out.retiredClaimIds.length ? ` | retired ${out.retiredClaimIds.join(', ')}` : ''}`);
        return 0;
      }
      intentMod.syncNorthStarFile(store, stateDir);
      console.log(intentMod.renderNorthStar(store.listDecisions(), { probeLookup: (id) => store.getProbe(id) }));
      return 0;
    }
    if (cmd === 'contract') {
      const front = store.getFrontier();
      const at = () => gitSha(repoDir, flags.commit ?? front.candidateHead ?? front.verifiedHead ?? 'HEAD');
      if (sub === 'freeze') {
        const prior = flags.id && flags.id !== true ? store.getContract(String(flags.id)) : null;
        const owns = flags.owns ? listFlag(flags.owns) : (prior?.owns ?? []);
        if (!flags.id || flags.id === true || !owns.length) throw new Error('contract freeze requires --id <C> --owns <f,..>');
        const commitSha = at();
        const rawSurf = graphMod.extractCommitContractSurface(repoDir, commitSha, owns);
        const hasRust = Object.keys(rawSurf.exports).some((f) => f.endsWith('.rs'));
        const includeSignatures = flags['no-signatures'] ? false : Boolean(flags.signatures || hasRust);
        const surf = includeSignatures ? graphMod.extractCommitContractSurface(repoDir, commitSha, owns, { includeSignatures: true }) : rawSurf;
        const c = store.putContract({
          ...prior, id: String(flags.id), owns, exports: surf.flatExports, surfaceExports: surf.exports, hash: surf.hash,
          ...(includeSignatures ? { surfaceSignatures: surf.signatures } : {}),
          depends: flags.depends ? listFlag(flags.depends) : (prior?.depends ?? []), frozen: !flags.unfrozen, pinnedSha: commitSha,
        });
        const attention = surf.flatExports.length ? [] : [`no exported symbol under ${owns.join(', ')} at ${commitSha.slice(0, 10)}: the pinned surface is empty, so only a claim with --allow-contract-update can add to it`];
        console.log(flags.json ? JSON.stringify({ ...c, attention }, null, 2) : [`${c.frozen ? 'FROZE' : 'PINNED (unfrozen)'} ${c.id} @ ${commitSha.slice(0, 10)}: ${c.exports.length} export(s) in ${Object.keys(surf.exports).length} file(s) [${c.hash.slice(0, 12)}]`,
          ...attention.map((line) => `  ATTENTION: ${line}`)].join('\n'));
        return 0;
      }
      if (sub === 'verify') {
        const only = flags.id && flags.id !== true ? store.getContract(String(flags.id)) : null;
        if (flags.id && !only) throw new Error(`Unknown contract: ${flags.id}`);
        const commitSha = at();
        const contracts = (only ? [only] : store.listContracts()).map((c) => contractDrift(repoDir, c, commitSha));
        const drifted = contracts.filter((c) => c.frozen && c.drifted);
        const out = { ok: drifted.length === 0, commitSha, checked: contracts.length, driftedIds: drifted.map((c) => c.contractId), contracts };
        console.log(flags.json ? JSON.stringify(out, null, 2) : out.ok
          ? `CONTRACTS VERIFIED @ ${commitSha.slice(0, 10)}: ${contracts.filter((c) => c.frozen).length} frozen surface(s) intact`
          : [`CONTRACT DRIFT @ ${commitSha.slice(0, 10)}:`, ...drifted.map((c) => `  ${describeContractDrift(c)}`)].join('\n'));
        return out.ok ? 0 : 1;
      }
      if (sub !== undefined && sub !== 'list') throw new Error(`Expected contract freeze, verify or list, got: ${sub}`);
      const contracts = store.listContracts();
      console.log(flags.json ? JSON.stringify({ count: contracts.length, contracts }, null, 2) : contracts.length === 0 ? 'CONTRACTS: none frozen'
        : contracts.map((c) => `${c.id}  ${c.frozen !== false ? 'frozen  ' : 'unfrozen'}  @ ${(c.pinnedSha ?? '-').slice(0, 10)}  ${c.owns.join(',')}  (${c.exports.length} export(s)${c.depends.length ? `, depends ${c.depends.join(',')}` : ''})`).join('\n'));
      return 0;
    }
    const ownerWord = (reason) => {
      const trust = intentMod.detectTrustTier({ repoDir, stateDir, config: cfg });
      const seen = !trust.enforced || trust.tier === 'host-signed' ? { ok: true }
        : intentMod.verifyOwnerWordInLedger({ wordId: flags.word, keyPath: trust.keyPath, ledgerPath: trust.ledgerPath });
      if (!seen.ok) throw refusal(reason, `owner word ${flags.word ?? '(none)'} is not in the owner ledger (${seen.reason})`);
      return trust;
    };
    if (cmd === 'retire') {
      const trust = ownerWord('unverified-retire-word');
      const at = tipRef(store.getFrontier()), patterns = listFlag(flags.files);
      const files = patterns.length ? trackedFiles(repoDir, at).filter((f) => patterns.some((pat) => scopeCovers(pat, f))).sort() : [];
      const rec = store.retireClaimsAndProbes({ id: flags.id, wordId: flags.word ?? null, claimIds: listFlag(flags.claims), probeIds: listFlag(flags.probes),
        files, sealed: Boolean(trust.enforced || flags.word) });
      intentMod.syncNorthStarFile(store, stateDir);
      const out = { ...rec, ...(typeof flags.text === 'string' ? { text: flags.text } : {}), unsealed: !trust.enforced };
      console.log(flags.json ? JSON.stringify(out, null, 2) : `RETIRED ${rec.id}: ${rec.claimIds.length} claim(s), ${rec.probeIds.length} probe(s), ${files.length} file(s) owed${out.unsealed ? ' (unsealed)' : ''}`);
      return 0;
    }
    if (cmd === 'probe' && sub === 'add') {
      const next = { id: flags.id, surface: flags.surface ?? 'cli', command: flags.cmd, twinCassette: flags.twin, reads: flags.reads ? String(flags.reads).split(',') : [],
        pure: flags.pure !== 'false' && flags.pure !== false, shareable: Boolean(flags.shareable), exclusive: Boolean(flags.exclusive), holdout: Boolean(flags.holdout),
        pinnedOracleSha: flags['pin-sha'] ? gitSha(repoDir, flags['pin-sha']) : null, pinnedPaths: flags['pin-paths'] ? String(flags['pin-paths']).split(',') : [],
        tier: probeTier(flags), ...probeEnv(flags, cfg) };
      if (flags.supersedes) {
        ownerWord('unverified-supersede-word');
        const res = store.supersedeProbe({ oldId: String(flags.supersedes), newProbe: next, wordId: flags.word ?? null });
        intentMod.syncNorthStarFile(store, stateDir);
        console.log(flags.json ? JSON.stringify(res.newProbe, null, 2) : `Registered Probe ${res.newProbe.id} (supersedes ${flags.supersedes})`);
        return 0;
      }
      const oracle = (p) => JSON.stringify(['command', 'cwd', 'reads', 'pinnedOracleSha', 'pinnedPaths', 'ratchet', 'holdout', 'surface', 'twinCassette'].map((k) => p?.[k] ?? null));
      const p = store.tx(() => {
        const before = store.getProbe(next.id), stored = store.putProbe(next);
        if (before && oracle(before) !== oracle(stored) && store.isProbeBound(next.id, { includeProven: true }).bound) {
          throw refusal('probe-immutable', `probe ${next.id} is bound and cannot be rewritten in place; use --supersedes ${next.id} with a new --id`);
        }
        return stored;
      });
      console.log(flags.json ? JSON.stringify(p, null, 2) : `Registered Probe ${p.id}`);
      return 0;
    }
    if (cmd === 'fix' || (cmd === 'claim' && sub === 'add')) {
      const fix = cmd === 'fix', id = fix ? String(flags.id) : flags.id;
      const { claim: c, requiredProbeIds } = registerOrAmendClaim(store, repoDir, stateDir, {
        id, fix, rawTitle: flags.title,
      }, flags);
      console.log(flags.json ? JSON.stringify(fix ? { claim: c, requiredProbeIds } : c, null, 2)
        : 'Registered Claim ' + c.id + (fix ? ' with probe(s) ' + requiredProbeIds.join(', ') : ''));
      return 0;
    }
    if (cmd === 'matrix') {
      const baseSha = flags.base ? gitSha(repoDir, flags.base) : (store.getFrontier().candidateHead ?? gitSha(repoDir, 'HEAD'));
      const open = store.listClaims().filter((c) => ['OPEN', 'ARMED'].includes(c.state));
      const res = await clusterMod.buildFailureMatrix({ store, repoDir, baseSha, claims: open, jobs: flags.jobs, evaluateProbeFn: probeMod.evaluateProbe });
      for (const c of open) if (store.getClaim(c.id)?.state === 'OPEN') store.transitionClaim(c.id, 'ARMED');
      console.log(flags.json ? JSON.stringify(res, null, 2)
        : `Failure Matrix @ ${baseSha.slice(0, 10)}: ${res.alreadySatisfiedClaimIds.length} MOOT (already green), ${res.clusters.length} root-cause cluster(s) from ${open.length} ticket(s)`);
      return 0;
    }
    if (cmd === 'strength') {
      const claim = store.getClaim(flags.claim);
      if (!claim) throw new Error(`Unknown claim: ${flags.claim}`);
      return await strength(store, repoDir, claim, flags);
    }
    if (cmd === 'where') {
      const query = typeof flags.query === 'string' ? flags.query : sub;
      if (!query) throw new Error('where requires a <query>: a symbol name, a claim id or a probe id');
      const role = flags.role === undefined || flags.role === true ? 'builder' : String(flags.role).trim().toLowerCase();
      if (!['builder', 'prober', 'reviewer', 'lead'].includes(role)) throw new Error(`Invalid --role: ${flags.role} (expected builder, prober, reviewer or lead)`);
      const res = graphMod.lookupSymbolWhere(repoDir, query, { commitSha: flags.base ? gitSha(repoDir, flags.base) : null, store, role });
      console.log(flags.json ? JSON.stringify(res, null, 2) : renderWhere(res, role));
      return res.found ? 0 : 1;
    }
    if (cmd === 'pack') {
      const claim = store.getClaim(flags.claim);
      if (!claim) throw new Error(`Unknown claim: ${flags.claim}`);
      const role = flags.role === undefined || flags.role === true ? 'builder' : String(flags.role).trim().toLowerCase();
      if (!['builder', 'prober', 'reviewer'].includes(role)) throw new Error(`Invalid --role: ${flags.role} (expected builder, prober or reviewer)`);
      const front = store.getFrontier();
      let commitSha;
      let baseSha;
      if (role === 'reviewer') {
        commitSha = flags.commit ? gitSha(repoDir, flags.commit) : (front.candidateHead ?? gitSha(repoDir, 'HEAD'));
        const matchedChange = store.listChangesForClaim(claim.id).findLast((ch) => ch.headCommit === commitSha) ?? null;
        baseSha = resolveReviewBase(repoDir, commitSha, {
          explicitBase: flags.base ? gitSha(repoDir, flags.base) : null,
          changeBase: matchedChange?.baseCommit ?? null,
          verifiedHead: front.verifiedHead ?? null,
        }) ?? undefined;
      } else {
        baseSha = flags.base ? gitSha(repoDir, flags.base) : (front.candidateHead ?? front.verifiedHead ?? undefined);
        if (!baseSha) {
          try { baseSha = gitSha(repoDir, 'HEAD'); } catch { baseSha = undefined; }
        }
        commitSha = flags.worktree ? null : baseSha;
      }
      const packOptions = {
        preferWorktree: Boolean(flags.worktree),
        decisionPage: flags.page ? Number(flags.page) : 0,
        ...(role === 'reviewer' ? { commitSha, diffBase: baseSha } : {}),
      };
      const defaultBudget = role === 'reviewer' ? 8000 : 3000;
      const pack = packMod.compileContextPack({
        store, repoDir, claim, role, tokenBudget: flags.budget ? Number(flags.budget) : defaultBudget, baseSha,
        options: role === 'reviewer' ? packOptions : { ...packOptions, seamLines: seamLinesFor(repoDir, claim, commitSha), fixtureLines: discoverTestFixtures(repoDir, claim.scope ?? [], { commitSha, stateDir }) },
      });
      if (flags.manifest && role !== 'reviewer') writeManifest(path.resolve(repoDir, flags.manifest === true ? manifestName : flags.manifest), claim, pack.visibleProbes, stateDir);
      console.log(flags.json ? JSON.stringify(pack, null, 2) : `${pack.stablePrefix}\n---\n${pack.dynamicTask}`);
      return 0;
    }
    if (cmd === 'wave') {
      const plan = JSON.parse(fs.readFileSync(path.resolve(String(flags.file)), 'utf8'));
      const kebab = (key) => key.replace(/[A-Z]/g, (ch) => '-' + ch.toLowerCase());
      const argv = (entry) => Object.entries(entry).flatMap(([key, value]) => (value === false || value === undefined || value === null || (Array.isArray(value) && !value.length) ? []
        : value === true ? ['--' + kebab(key)] : ['--' + kebab(key), Array.isArray(value) ? value.join(',') : String(value)]));
      for (const entries of [plan.claims ?? plan.steps, plan.probes, plan.contracts, plan.decisions]) {
        if (entries?.some(c => 'repo' in c || 'state' in c)) throw Error('wave entries cannot redirect the repository or state');
      }
      const defaults = Object.fromEntries(Object.keys(CLEANUP_FLAGS).map(flagName).filter(k => k in flags).map(k => [k, flags[k]]));
      const rawClaims = plan.claims ?? plan.steps ?? [];
      const claims = rawClaims.map((c) => {
        const copy = { ...c };
        if (String(c.title ?? '').trim() === String(c.id)) delete copy.title; // the default title, as if omitted
        for (const [key, value] of Object.entries(defaults)) {
          if (!Object.keys(c).some(k => kebab(k) === key)) copy[key] = value;
        }
        cleanupFields(repoDir, parseArgs(argv(copy)).flags, plan.mode === 'occam');
        if (copy.dependsOn !== undefined && copy.after === undefined) copy.after = copy.dependsOn;
        delete copy.dependsOn;
        return copy;
      });
      const left = new Map(claims.map((c) => [c.id, Array.isArray(c.after) ? c.after : (c.after ? String(c.after).split(',') : [])]));
      if (left.size !== claims.length) throw new Error('wave: duplicate claim id');
      const levels = [];
      while (left.size) {
        const ready = [...left].filter(([, after]) => after.every((id) => !left.has(id) && (claims.some((c) => c.id === id) || store.getClaim(id)))).map(([id]) => id);
        if (!ready.length) throw new Error(`wave: cycle or unknown prerequisite among ${[...left.keys()].join(', ')}`);
        ready.forEach((id) => left.delete(id));
        levels.push(ready);
      }
      const wavePending = pendingRetirementFiles(store, repoDir);
      const norm = new Map(claims.map((c) => [c.id, { ...c, ...cleanupFields(repoDir, parseArgs(argv(c)).flags), scope: listFlag(c.scope),
        writeScope: listFlag(c.writeScope ?? c['write-scope']), allowContractUpdate: Boolean(c.allowContractUpdate ?? c['allow-contract-update']) }]));
      const waveRefused = registrationRefusal([...norm.values()], wavePending);
      if (waveRefused) throw waveRefused;
      const waveHead = () => { const f = store.getFrontier(); return f.candidateHead ?? f.verifiedHead ?? gitSha(repoDir, 'HEAD'); };
      let coneGraph = null;
      if (!flags['allow-overlap'] && !plan.allowOverlap) {
        const collisions = levels.filter((ids) => ids.length >= 2).flatMap((ids) => graphMod.detectDispatchCollisions(
          ids.map((id) => norm.get(id)), { graph: (coneGraph ??= graphMod.scanCommitGraph(repoDir, waveHead())), ignoreDefaultWildcard: true },
        ).collisions);
        if (collisions.length) {
          const hint = collisions.map((c) => `${c.claimA} x ${c.claimB} on ${c.sharedPaths.join(', ')}`).join('; ') + ': add "after" to serialize colliding claims';
          if (flags.json) console.log(JSON.stringify({ ok: false, reason: 'wave-write-collision', collisions, hint }, null, 2)); else console.error(`WAVE REFUSED (wave-write-collision): ${hint}`);
          return 1;
        }
      }
      const intentGate = requireIntent(claims.map(c => ({ ...c, scope: listFlag(c.scope),
        writeScope: listFlag(c.writeScope ?? c['write-scope']), reads: listFlag(c.reads) })), plan);
      const decisions = [...(plan.decisions ?? [])];
      if (plan.denyWrites && !decisions.some((d) => d.id === 'D-WAVE-FENCE')) {
        decisions.unshift({ id: 'D-WAVE-FENCE', kind: 'non-goal', word: plan.word ?? 'W-wave', denyWrites: plan.denyWrites,
          text: `Wave write fence: do not write ${Array.isArray(plan.denyWrites) ? plan.denyWrites.join(', ') : plan.denyWrites}` });
      }
      if (plan.probe) fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({ ...cfg, probe: { ...cfg.probe, ...plan.probe } }, null, 2) + '\n');
      const say = console.log;
      console.log = () => {};
      retirementCarried = wavePending.length > 0;
      try {
        for (const p of plan.probes ?? []) if (await runCli(['probe', 'add', '--repo', repoDir, '--state', stateDir, ...argv(p)]) !== 0) throw new Error(`wave: probe ${p.id} was refused`);
        for (const d of decisions) if (await runCli(['intent', 'add', '--repo', repoDir, '--state', stateDir, ...argv(d)]) !== 0) throw new Error(`wave: decision ${d.id} was refused`);
        for (const c of plan.contracts ?? []) if (await runCli(['contract', 'freeze', '--repo', repoDir, '--state', stateDir, ...argv(c)]) !== 0) throw new Error(`wave: contract ${c.id} was refused`);
        for (const c of claims) if (await runCli(['fix', '--repo', repoDir, '--state', stateDir, ...argv({ ...c, charter: intentGate.charterId })]) !== 0) throw new Error(`wave: claim ${c.id} was refused`);
      } finally { console.log = say; retirementCarried = false; }
      fs.mkdirSync(path.join(stateDir, 'dispatch'), { recursive: true });
      fs.writeFileSync(path.join(stateDir, 'dispatch', 'wave.json'), JSON.stringify({ wave: claims.map((c) => c.id), intentGate }));
      const next = (levels[0] ?? []).map((id) => `self-loop dispatch --claim ${id}`);
      const width = graphMod.analyzeWorkGraphWidth(store.listClaims(), store.listContracts());
      const maxParallelWidth = Math.max(0, ...width.levels.map((ids) => (ids.length < 2 ? ids.length : graphMod.detectDispatchCollisions(
        ids.map((id) => store.getClaim(id)).filter(Boolean), { graph: (coneGraph ??= graphMod.scanCommitGraph(repoDir, waveHead())), ignoreDefaultWildcard: true },
      ).conflictFreeMaxWidth)));
      const out = { levels, next, intentGate, contracts: (plan.contracts ?? []).map((c) => c.id), maxParallelWidth, serialBottlenecks: width.serialBottlenecks };
      console.log(flags.json ? JSON.stringify(out, null, 2) : [`WAVE: ${claims.length} claim(s) in ${levels.length} level(s), max width ${out.maxParallelWidth}${out.contracts.length ? `, ${out.contracts.length} contract(s) frozen` : ''}`,
        '  Intent: ' + intentGate.status + ' (' + intentGate.trustTier + ')',
        ...levels.map((ids, i) => `  ${i + 1}. ${ids.join(' | ')}`), ...out.next.map((line) => `  next: ${line}`),
        ...out.serialBottlenecks.map((b) => `  WIDEN: ${b.claimId} holds back ${b.dependentsCount} claim(s); freeze its surface under "contracts" to build them in parallel`)].join('\n'));
      return 0;
    }
    if (cmd === 'dispatch') {
      const claim = store.getClaim(flags.claim);
      if (!claim) throw new Error(`Unknown claim: ${flags.claim}`);
      requireIntent([claim]);
      const role = flags.role ?? 'builder';
      if (!['builder', 'prober'].includes(role)) throw new Error(`Invalid --role: ${role} (expected builder or prober)`);
      reapTickets(store, repoDir, stateDir);
      const refuse = (reason, hint, detail) => {
        console.log(flags.json ? JSON.stringify({ dispatched: false, reason, ...detail, hint }, null, 2) : `DISPATCH REFUSED (${reason}): ${hint}`);
        return 1;
      };
      const pending = (claim.after ?? []).filter((id) => !['PROVEN', 'LANDED', 'MOOT'].includes(store.getClaim(id)?.state));
      if (pending.length) return refuse('prerequisite-pending', `${claim.id} builds on ${pending.join(', ')}, which ${pending.length > 1 ? 'are' : 'is'} not admitted yet. Dispatch ${pending.join(', ')} first.`, { pending });
      const prior = readTicket(stateDir, claim.id);
      if (prior && !flags.reset && prior.wtDir && fs.existsSync(prior.wtDir)) {
        const wtDirty = isDispatchedWorktreeDirty(prior.wtDir);
        if (wtDirty || gitSha(prior.wtDir, 'HEAD') !== prior.baseSha) {
          return refuse('already-dispatched', `${claim.id} already has active unharvested edits in ${prior.wtDir}. Run 'self-loop admit --claim ${claim.id}' to harvest them, or pass '--reset' to discard and re-dispatch.`, { worktree: prior.wtDir });
        }
      }
      const front = store.getFrontier(), baseSha = front.candidateHead ?? front.verifiedHead ?? gitSha(repoDir, 'HEAD');
      if (role === 'builder') {
        const entropyDue = entropyDueFor(store, repoDir);
        const breaker = evaluateEntropyBreaker({
          store, entropyDue, budgetDecisionId: flags['budget-decision'], exempt: clusterMod.isCleanupClaim(claim),
        });
        if (breaker.blocked) {
          return refuse('entropy-breaker', breaker.detail,
            { growthSinceAnchor: entropyDue.growthSinceAnchor, hardLimit: entropyDue.hardLimit, triggers: entropyDue.triggers, authReason: breaker.reason });
        }
      }
      if (role === 'builder') {
        const dispatchDir = path.join(stateDir, 'dispatch');
        const active = (fs.existsSync(dispatchDir) ? fs.readdirSync(dispatchDir).sort() : []).filter((n) => n.endsWith('.json') && n !== 'wave.json')
          .map((n) => { try { return JSON.parse(fs.readFileSync(path.join(dispatchDir, n), 'utf8')); } catch { return null; } })
          .filter((tk) => tk?.claimId && tk.claimId !== claim.id && !tk.harvested && (tk.role ?? 'builder') === 'builder' && tk.wtDir && fs.existsSync(path.resolve(repoDir, tk.wtDir)));
        const activeClaimIds = active.map((tk) => tk.claimId);
        const maxInFlight = flags['max-concurrency'] !== undefined ? positiveInteger(flags['max-concurrency'], 'max-concurrency') : Number(cfg.maxConcurrency ?? 4);
        if (active.length >= maxInFlight) {
          return refuse('concurrency-cap', `${active.length} builder(s) already in flight (${activeClaimIds.join(', ')}), cap ${maxInFlight}. Admit one first or raise --max-concurrency.`, { activeClaimIds, maxInFlight });
        }
        const activeClaims = activeClaimIds.map((id) => store.getClaim(id)).filter(Boolean);
        const mine = flags['allow-overlap'] || !activeClaims.length ? [] : graphMod.detectDispatchCollisions([...activeClaims, claim], {
          graph: graphMod.scanCommitGraph(repoDir, baseSha), ignoreDefaultWildcard: true,
        }).collisions.filter((c) => c.claimA === claim.id || c.claimB === claim.id);
        if (mine.length) {
          return refuse('write-collision', `${claim.id} shares a write cone with builder(s) in flight: ${mine.map((c) => `${c.claimA === claim.id ? c.claimB : c.claimA} on ${c.sharedPaths.join(', ')}`).join('; ')}. `
            + `Admit them first, or pass --allow-overlap.`, { collisions: mine });
        }
      }
      const workPool = createWorktreePool(repoDir, managedWorktreesDir(stateDir));
      if (prior) { workPool.release(prior); removeTicketFiles(stateDir, claim.id, prior); }
      const green = role === 'builder' && !clusterMod.isCleanupClaim(claim) && (await probeMod.evaluateClaimProbes({ store, repoDir, commitSha: baseSha, claim, includeHoldout: false })).verdict === 'PASS';
      const wt = workPool.acquire(claim.id, baseSha);
      const pack = packMod.compileContextPack({
        store, repoDir, claim, role, baseSha, tokenBudget: flags.budget ? Number(flags.budget) : 3000,
        options: { seamLines: seamLinesFor(repoDir, claim, baseSha), fixtureLines: discoverTestFixtures(repoDir, claim.scope ?? [], { commitSha: baseSha, stateDir }) },
      });
      const packFile = ticketFile(stateDir, claim.id).replace(/\.json$/, `.${role}.md`);
      fs.mkdirSync(path.dirname(packFile), { recursive: true });
      fs.writeFileSync(packFile, `${pack.stablePrefix}\n---\n${pack.dynamicTask}`);
      writeManifest(path.join(wt.wtDir, manifestName), claim, pack.visibleProbes, stateDir, repoDir);
      fs.writeFileSync(ticketFile(stateDir, claim.id), JSON.stringify({ claimId: claim.id, role, wtDir: wt.wtDir, baseSha, packFile }));
      const out = {
        claimId: claim.id, role, worktree: wt.wtDir, baseSha, packFile,
        handoff: `Spawn ONE ${role} subagent with cwd=${wt.wtDir} and this whole prompt: "Read ${packFile} and do exactly what it says, inside this directory only." `
          + `When it returns, run: self-loop admit --claim ${claim.id}   (do not open, edit or commit product files yourself)`,
        attention: green ? [`every visible probe of ${claim.id} already passes on ${baseSha.slice(0, 10)}: the builder has no red target (self-loop matrix would mark it MOOT)`] : [],
      };
      console.log(flags.json ? JSON.stringify(out, null, 2) : [`DISPATCHED ${claim.id}`, `  worktree: ${out.worktree}`, `  pack    : ${packFile} (${pack.totalEstimatedTokens} tokens)`, `  ${out.handoff}`,
        ...out.attention.map((line) => `  ATTENTION: ${line}`)].join('\n'));
      return 0;
    }
    if (cmd === 'verify') {
      const claim = store.getClaim(flags.claim);
      if (!claim) throw new Error(`Unknown claim: ${flags.claim}`);
      const commitSha = gitSha(repoDir, flags.commit ?? 'HEAD');
      const res = await probeMod.evaluateClaimProbes({ store, repoDir, commitSha, claim, includeHoldout: !flags['no-holdout'], jobs: flags.jobs, requireComplete: Boolean(flags['require-complete']) });
      console.log(flags.json ? JSON.stringify(res, null, 2) : `VERIFY ${claim.id} @ ${commitSha.slice(0, 10)}: ${res.passed ? 'GREEN' : res.outcome === 'UNKNOWN' ? 'UNKNOWN' : res.overfitDetected ? 'REJECTED (OVERFIT ON HOLDOUT)' : 'RED'}`);
      return res.passed ? 0 : 1;
    }
    if (cmd === 'challenge') {
      const candidateSha = gitSha(repoDir, flags.commit ?? 'HEAD');
      const matchedChange = flags.claim
        ? store.listChangesForClaim(flags.claim).findLast((ch) => ch.headCommit === candidateSha) ?? null
        : null;
      const baseSha = resolveReviewBase(repoDir, candidateSha, {
        explicitBase: flags.base ? gitSha(repoDir, flags.base) : null,
        changeBase: matchedChange?.baseCommit ?? null,
        verifiedHead: store.getFrontier().verifiedHead ?? null,
      }) ?? undefined;
      const challenge = {
        id: flags.id ?? `chal-${Date.now()}`, claimId: flags.claim,
        proberVendor: flags.vendor ?? 'independent', proberModel: flags.model ?? 'prober', notes: flags.notes ?? '',
        ...(flags.pillar !== undefined ? { pillar: flags.pillar } : {}),
        ...(flags.evidence !== undefined ? { evidence: flags.evidence } : {}),
        probe: flags.cmd ? { id: flags['probe-id'] ?? `P-chal-${Date.now()}`, surface: flags.surface ?? 'cli',
          command: flags.cmd, holdout: Boolean(flags.holdout), timeoutMs: msFlag(flags, 'timeout-ms', cfg.probe?.timeoutMs) } : null,
      };
      const adj = await probeMod.adjudicateChallenge({
        store, repoDir, candidateSha, baseSha, challenge,
        siblingCandidateShas: flags.siblings ? flags.siblings.split(',').map(ref => gitSha(repoDir, ref)) : [],
        requireGreenWitness: Boolean(flags['require-green-witness']),
      });
      console.log(flags.json ? JSON.stringify(adj, null, 2) : `CHALLENGE DISPOSITION: ${adj.disposition} (${adj.reason}${adj.pillar ? ` · ${adj.pillar}` : ''})`);
      return 0;
    }
    if (cmd === 'contest') {
      const claimId = typeof flags.claim === 'string' ? flags.claim.trim() : '';
      const probeId = typeof flags.probe === 'string' ? flags.probe.trim() : '';
      const reason = typeof flags.reason === 'string' ? flags.reason.trim() : '';
      if (!claimId || !probeId || !reason) throw new Error('contest requires --claim <id> --probe <probeId> --reason "<why>"');
      const claim = store.getClaim(claimId);
      if (!claim) throw new Error(`Unknown claim: ${claimId}`);
      if (SETTLED_CLAIM_STATES.has(claim.state)) {
        throw new Error(`Cannot contest claim ${claimId} in terminal state ${claim.state}`);
      }
      const probe = store.getProbe(probeId);
      if (!probe) throw new Error(`Unknown probe: ${probeId}`);
      const summary = `CONTESTED ${probe.id}: ${reason}`;
      const updated = store.transitionClaim(claim.id, 'CONTESTED', { lastFailureSummary: summary }, { spendBudget: false, cause: 'contest' });
      store.appendEvent('claim.contested', { claimId: claim.id, probeId: probe.id, reason, spendBudget: false });
      tryPassiveFeedback(() => recordFeedbackEvent({
        repoDir, stateDir, cfg, kind: 'oracle-conflict', operation: 'contest', reason: probe.id,
        title: `Probe ${probe.id} contested on ${claim.id}`, summary: reason,
      }));
      const out = { contested: true, claimId: updated.id, probeId: probe.id, state: updated.state, repairBudgetRemaining: updated.repairBudgetRemaining, lastFailureSummary: updated.lastFailureSummary };
      console.log(flags.json ? JSON.stringify(out, null, 2) : `CONTESTED ${updated.id} (${probe.id}): ${reason}`);
      return 0;
    }
    if (cmd === 'feedback' && sub === 'promote-claim') {
      const id = typeof flags.id === 'string' ? flags.id.trim() : '';
      const dir = typeof flags.dir === 'string' && flags.dir.trim() ? flags.dir.trim() : null;
      const requiredProbeIds = listFlag(flags.probes);
      if (!id || !requiredProbeIds.length) throw new Error('feedback promote-claim requires --id <fb-id> --probes <P,..>');
      const entry = listFeedbackEvents({ stateDir, cfg, dir, status: 'all' }).find((e) => e.id === id);
      if (!entry) {
        const msg = `Unknown feedback item: ${id}`;
        console.log(flags.json ? JSON.stringify({ ok: false, error: msg }, null, 2) : msg);
        return 1;
      }
      const claimId = (typeof flags['claim-id'] === 'string' && flags['claim-id'].trim()) || `CLAIM-${entry.id}`;
      const goalDecisionIds = listFlag(flags.decisions ?? flags.decision);
      const scope = listFlag(flags.scope);
      const { claim } = registerOrAmendClaim(store, repoDir, stateDir, {
        id: claimId, title: entry.title, rawTitle: entry.title, scope, goalDecisionIds, requiredProbeIds,
      }, flags);
      const item = updateFeedbackEvent({ stateDir, cfg, dir, id, patch: { status: 'promoted', linkedClaimId: claim.id } });
      console.log(flags.json ? JSON.stringify({ ok: true, claim, item }, null, 2) : `PROMOTED ${item.id} -> CLAIM ${claim.id}`);
      return 0;
    }
    if (cmd === 'admit') {
      let claim = store.getClaim(flags.claim);
      if (!claim) throw new Error(`Unknown claim: ${flags.claim}`);
      requireIntent([claim]);
      if (ISOLATED_CLAIM_STATES.has(claim.state)) {
        const msg = `Cannot admit change for ${claim.id} in terminal state ${claim.state}`;
        if (flags.json) console.log(JSON.stringify({ admitted: false, reason: 'terminal-claim-state', state: claim.state }, null, 2));
        else console.error(msg);
        return 1;
      }
      const front = store.getFrontier();
      let gate;
      const entropyFields = () => gate ? { entropy: gate.delta, alarms: gate.alarms } : {};
      const entropyLines = () => gate ? [entropyLine(gate.delta), ...alarmLines(gate.alarms)] : [];
      const refuse = (reason, detail, code = 1) => {
        if (flags.json) console.log(JSON.stringify({ admitted: false, reason, ...detail, ...entropyFields() }, null, 2));
        else console.error(['ADMIT REFUSED (' + reason + '): ' + detail.hint, ...entropyLines()].join('\n'));
        return code;
      };
      const ticket = readTicket(stateDir, claim.id);
      const workPool = ticket ? createWorktreePool(repoDir, managedWorktreesDir(stateDir)) : null;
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
      const headSha = flags.commit ? gitSha(repoDir, flags.commit)
        : workPool.extractDiff({ wtDir: ticket.wtDir, baseSha: ticket.baseSha, claim }, { claim }).headCommit;
      const baseSha = flags.base ? gitSha(repoDir, flags.base) : (!flags.commit && ticket ? ticket.baseSha : gitSha(repoDir, `${headSha}^1`));
      if (!flags.commit && ticket && headSha === baseSha) {
        return refuse('empty-dispatch-diff', { worktree: ticket.wtDir, hint: `dispatched builder made zero file changes in ${ticket.wtDir}` });
      }
      const shape = flags.commit && (flags['require-commit-shape'] || cfg.admit?.requireCommitShape) ? trainMod.validateCommitShape(repoDir, baseSha, headSha) : null;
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
      const diff = inspectCommitDiff(repoDir, baseSha, headSha);
      if (flags.solo) requireIntent([{ ...claim, writeScope: [...claim.writeScope, ...diff.writes] }]);
      if (!front.verifiedHead) store.setVerifiedHead(baseSha, null);
      if (!front.candidateHead) store.setCandidateHead(baseSha, null);
      if (claim.state === 'OPEN') claim = store.transitionClaim(claim.id, 'ARMED');
      if (claim.state === 'ARMED') claim = store.transitionClaim(claim.id, 'RACING');
      if (ticket && !flags.commit) fs.writeFileSync(ticketFile(stateDir, claim.id), JSON.stringify({ ...ticket, harvested: true }));
      const verify = commitSha => probeMod.evaluateClaimProbes({
        store, repoDir, commitSha, claim, requireComplete: true, jobs: flags.jobs,
        allowOracleUpdate: Boolean(claim.allowOracleUpdate),
      });
      const fenced = intentMod.checkWriteFences(store, claim, diff.writes);
      if (fenced.length) {
        const summary = fenced.map(intentMod.describeFenceViolation).join('\n');
        const updated = store.transitionClaim(claim.id, claim.repairBudgetRemaining > 0 ? 'REPAIR' : 'QUARANTINE', { lastFailureSummary: summary, lastWitnessPath: null });
        return refuse('fence-violation', { violations: fenced, state: updated.state, repairBudgetRemaining: updated.repairBudgetRemaining, hint: summary });
      }
      const refuseDrift = ({ violations = [], mergeOnly = false }) => {
        const summary = violations.map(describeContractDrift).join('\n') || 'Contract drift on the candidate head';
        const patch = { lastFailureSummary: summary, lastWitnessPath: null };
        const updated = mergeOnly ? store.transitionClaim(claim.id, 'ARMED', patch, { spendBudget: false, cause: 'rebase' })
          : store.transitionClaim(claim.id, claim.repairBudgetRemaining > 0 ? 'REPAIR' : 'QUARANTINE', patch);
        return refuse('contract-drift', { violations, mergeOnly, state: updated.state, repairBudgetRemaining: updated.repairBudgetRemaining,
          hint: `${summary}\n${mergeOnly ? `Rebuild on the current candidate head: self-loop dispatch --claim ${claim.id} --reset`
            : 'Keep the frozen exports, or register the provider claim with --allow-contract-update.'}` });
      };
      if ((front.candidateHead ?? baseSha) === baseSha) {
        const { violations } = trainMod.checkContractSurfaces({ store, repoDir, claim, parentSha: baseSha, integratedSha: headSha, writes: diff.writes });
        if (violations.length) return refuseDrift({ violations });
      }
      const refuseConsolidation = (dom) => {
        const missed = (dom.witnessResults ?? []).filter((w) => w.status === 'missed').map((w) => w.id);
        const summary = dom.modifiedSourceFiles?.length ? `Consolidation claim ${claim.id} is test-only, but the change edits ${dom.modifiedSourceFiles.join(', ')}`
          : dom.lostKills?.length ? `Consolidation lost ${dom.lostKills.length} of ${dom.beforeKills.length} mutant kill(s) the standing probes had: ${dom.lostKills.slice(0, 5).join(', ')}`
          : `Consolidated probes no longer catch ${missed.join(', ') || 'what the standing probes caught'}`;
        const updated = store.transitionClaim(claim.id, claim.repairBudgetRemaining > 0 ? 'REPAIR' : 'QUARANTINE', { lastFailureSummary: summary, lastWitnessPath: null });
        return refuse(dom.reason ?? 'consolidation-dominance-failed', {
          modifiedSourceFiles: dom.modifiedSourceFiles ?? [], lostKills: dom.lostKills ?? [], missedWitnesses: missed,
          state: updated.state, repairBudgetRemaining: updated.repairBudgetRemaining,
          hint: `${summary}\nKeep the product files as they are and keep an assertion for every behavior the removed tests checked, or register the work without --consolidate.`,
        });
      };
      if (claim.consolidate) {
        const modifiedSourceFiles = nonTestWrites(diff.writes);
        if (modifiedSourceFiles.length) return refuseConsolidation({ reason: 'source-modified-in-test-consolidation', modifiedSourceFiles });
      }
      const refuseEntropy = ({ reason, detail, violations = [] }) => {
        const hint = detail || violations.map(v => v.detail).join('\n') || reason;
        const free = reason === 'pending-retirement' || reason === 'subtraction-vacuous';
        const state = free ? 'ARMED' : claim.repairBudgetRemaining > 0 ? 'REPAIR' : 'QUARANTINE';
        const updated = store.transitionClaim(claim.id, state, { lastFailureSummary: hint, lastWitnessPath: null },
          { spendBudget: !free, cause: reason });
        return refuse(reason, { violations, hint, state: updated.state, repairBudgetRemaining: updated.repairBudgetRemaining });
      };
      const observeGate = (repo, options) => (gate = evaluateEntropyGate(repo, options));
      observeGate(repoDir, { baseSha, headSha, claim, stateDir });
      if (!gate.ok) return refuseEntropy(gate);
      const ev = await verify(headSha);
      if (!ev.passed) {
        const updated = rejectClaim(store, claim, 'probe-red', ev);
        const out = { ...entropyFields(), admitted: false, outcome: ev.verdict ?? ev.outcome, state: updated.state, overfitDetected: ev.overfitDetected, repairBudgetRemaining: updated.repairBudgetRemaining };
        console.log(flags.json ? JSON.stringify(out, null, 2) : `ADMIT REFUSED (${updated.state}): probes failed on ${headSha.slice(0, 10)}`);
        return 1;
      }
      for (const probe of claim.requiredProbeIds.map((id) => store.getProbe(id)).filter((p) => p?.ratchet)) {
        const at = (commitSha, ratchetBound) => probeMod.evaluateProbe({ store, repoDir, commitSha, probe, ratchetBound, allowOracleUpdate: Boolean(claim.allowOracleUpdate) }).then((r) => r.receipt);
        const parent = await at(front.candidateHead ?? baseSha, null);
        if (!Number.isFinite(parent.ratchetValue)) continue;
        const cand = await at(headSha, parent.ratchetValue);
        if (!cand.passed) return refuseEntropy({ reason: 'ratchet-regressed', detail: `${probe.id}: ${cand.ratchetValue ?? 'no value'} regressed past the parent's ${parent.ratchetValue} (${probe.ratchet.direction})` });
      }
      let greenBase = false;
      if (!gate.subtraction.active && !flags['allow-green-base'] && headSha !== baseSha) {
        const before = await verify(baseSha);
        const keys = (res) => res.receipts.map((r) => r.evidenceKey).sort().join();
        greenBase = before.verdict === 'PASS';
        if (greenBase && keys(before) === keys(ev)) {
          store.transitionClaim(claim.id, 'ARMED', {}, { spendBudget: false, cause: 'vacuous' });
          return refuse('vacuous-claim', {
            base: baseSha,
            hint: `no probe of ${claim.id} reads anything this change touches: its receipts are the receipts of the base ${baseSha.slice(0, 10)}. `
              + 'Widen the probe reads, register a probe that observes the change, or pass --allow-green-base.',
          });
        }
      }
      let consolidation = null;
      if (claim.consolidate) {
        const live = (probe) => probe && !probe.flaky && (probe.tier ?? 'active') === 'active';
        const standingIds = new Set([
          ...store.listClaims({ states: ['MOOT', 'LANDED', 'PROVEN'] }).filter((c) => c.id !== claim.id).flatMap((c) => c.requiredProbeIds),
          ...store.listDecisions({ statuses: ['live'] }).flatMap((d) => d.probeIds ?? []),
        ]);
        const beforeProbes = [...standingIds].map((id) => store.getProbe(id)).filter(live);
        const afterProbes = [...beforeProbes, ...claim.requiredProbeIds.filter((id) => !standingIds.has(id)).map((id) => store.getProbe(id)).filter((probe) => probe && !probe.flaky)];
        const dom = await verifyConsolidationDominance({ repoDir, baseSha, commitSha: headSha, beforeProbes, afterProbes, targetFiles: claim.mutate?.length ? claim.mutate : null, allowSourceEdits: false });
        if (!dom.ok) return refuseConsolidation(dom);
        consolidation = { dominated: true, totalMutants: dom.totalMutants, beforeKills: dom.beforeKills.length, afterKills: dom.afterKills.length, gainedKills: dom.gainedKills.length, zeroRentProbeIds: dom.zeroRentProbeIds };
      }
      let brokenSeam = null;
      const seamChecked = [];
      const verifySeams = async (commitSha) => {
        for (const row of store.listAdmissions({ unpromotedOnly: true })) {
          const sibling = store.getChange(row.changeId) ?? { claimId: row.claimId, baseCommit: row.baseSha, headCommit: row.integratedSha };
          const other = store.getClaim(sibling.claimId);
          if (sibling.claimId === claim.id || !other || !['MOOT', 'LANDED', 'PROVEN'].includes(other.state)) continue;
          let seams = null; // stays null when the commits cannot be compared: a seam is then not ruled out
          try {
            const commonBase = sibling.baseCommit === baseSha ? baseSha : git(repoDir, ['merge-base', baseSha, sibling.baseCommit]).trim();
            ({ seams } = graphMod.detectCrossChangeSeams(repoDir, commonBase, headSha, sibling.headCommit));
          } catch { /* observe the sibling */ }
          if (seams && !seams.length) continue;
          seamChecked.push(other.id);
          const observed = await probeMod.evaluateClaimProbes({ store, repoDir, commitSha, claim: other, requireComplete: true, jobs: flags.jobs });
          if (!observed.passed) {
            brokenSeam = { claimId: other.id, seams: seams ?? [], outcome: observed.verdict };
            return false;
          }
        }
        return true;
      };
      const refuseSeam = () => {
        const { claimId, seams, outcome } = brokenSeam;
        const summary = `Seam regression: ${claimId} is ${outcome === 'FAIL' ? 'red' : 'unknown'} on the tree this change integrates into (${seams.slice(0, 3).map((seam) => `${seam.providerFile}:${seam.symbol} used by ${seam.consumerFile}`).join('; ') || 'the two changes could not be compared'})`;
        const updated = store.transitionClaim(claim.id, 'ARMED', { lastFailureSummary: summary, lastWitnessPath: null }, { spendBudget: false, cause: 'rebase' });
        return refuse('seam-regression', { brokenSibling: claimId, seams, state: updated.state, repairBudgetRemaining: updated.repairBudgetRemaining,
          hint: `${summary}\nKeep the export compatible with its consumer, or rebuild on the current candidate head: self-loop dispatch --claim ${claim.id} --reset` });
      };
      if ((store.getFrontier().candidateHead ?? baseSha) === baseSha && !(await verifySeams(headSha))) return refuseSeam();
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
      let rebased;
      const adm = await admitChange(store, repoDir, change, async ({ commitSha }) => {
        rebased = await verify(commitSha);
        return rebased.passed && (commitSha === headSha || await verifySeams(commitSha));
      }, () => {
        store.transitionClaim(claim.id, 'PROVEN');
      }, observeGate);
      if (!adm.admitted) {
        if (!gate.ok || ['pending-retirement', 'subtraction-vacuous', 'missed-witness', 'witness-drift'].includes(adm.reason)) return refuseEntropy(adm);
        if (adm.reason === 'contract-drift') return refuseDrift(adm);
        if (brokenSeam) return refuseSeam();
        const updated = rejectClaim(store, claim, adm.reason, rebased);
        console.log(flags.json ? JSON.stringify({ ...adm, ...entropyFields(), state: updated.state, repairBudgetRemaining: updated.repairBudgetRemaining }, null, 2) : `ADMIT CONFLICT (${adm.reason}) -> ${updated.state}`);
        return 1;
      }
      if (store.getClaim(claim.id)?.state !== 'PROVEN') {
        store.transitionClaim(claim.id, 'PROVEN');
      }
      updateGitRef(repoDir, 'refs/warp/candidate', adm.newCandidateHead);
      const sweep = !flags.sweep && !claim.rootCauseCluster
        ? { canceledCount: 0, satisfiedClaimIds: [] }
        : await clusterMod.sweepCollateralFixes({
          store, repoDir, sameClusterOnly: !flags.sweep, jobs: flags.jobs,
          candidateSha: adm.newCandidateHead,
          primaryClaimId: claim.id,
          changeId: change.id,
          evaluateProbeFn: probeMod.evaluateProbe,
        });
      const refutedIds = Array.isArray(sweep.refutedClaimIds)
        ? sweep.refutedClaimIds
        : (claim.rootCauseCluster
          ? store.listClaims({ cluster: claim.rootCauseCluster }).filter((c) => c.id !== claim.id && ['OPEN', 'ARMED'].includes(c.state)).map((c) => c.id)
          : []);
      const clusterRefuted = refutedIds.map((id) => store.getClaim(id)).filter(Boolean);
      for (const sibling of clusterRefuted) store.putClaim({ ...sibling, rootCauseCluster: null });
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
      if (greenBase) attention.push('every probe already passed on the base: nothing was red before this change');
      if (flags.solo) attention.push('solo: written by the lead in the orchestrator checkout');
      else if (onLeadHead && store.listClaims({ states: UNFINISHED }).length >= 2) attention.push('written in the orchestrator checkout with other claims in flight (ledger: vendor=lead); hand work out with self-loop dispatch');
      const dirty = leadEdits(store, repoDir);
      if (dirty.length) attention.push(`orchestrator checkout has ${dirty.length} uncommitted tracked edit(s): ${dirty.slice(0, 5).join(', ')}`);
      if (consolidation && consolidation.totalMutants === 0) attention.push('consolidation: no mutant could be made for the selected product files, so dominance over the standing probes is unmeasured');
      const out = { ...entropyFields(), admitted: true, changeId: change.id, newCandidateHead: adm.newCandidateHead, zeroRetest: adm.zeroRetest, collateralSaved: sweep.satisfiedClaimIds,
        clusterRefuted: clusterRefuted.map((c) => c.id), ...(consolidation ? { consolidation } : {}), ...(seamChecked.length ? { seamChecked } : {}), attention };
      console.log(flags.json ? JSON.stringify(out, null, 2) : [`ADMITTED ${claim.id} -> Candidate ${adm.newCandidateHead.slice(0, 10)} (zeroRetest=${adm.zeroRetest}, collateralSaved=${sweep.canceledCount})`,
        ...entropyLines(), ...out.clusterRefuted.map((id) => `  NOT FIXED BY THIS CHANGE (left the cluster, dispatch it): ${id}`), ...attention.map((line) => `  ATTENTION: ${line}`)].join('\n'));
      return 0;
    }
    if (cmd === 'promote') return await promote(store, repoDir, flags, cfg, stateDir);
    if (cmd === 'gc') {
      const stats = typeof store.compact === 'function' ? store.compact() : { compacted: false };
      reapTickets(store, repoDir, stateDir);
      const resources = safeReconcileResources(repoDir, stateDir, { reclaim: true });
      captureResourceFeedback(repoDir, stateDir, resources, cfg);
      const outcomes = computeOutcomes(store, repoDir, stateDir, resources, cfg);
      const payload = { ...stats, resources, outcomes };
      console.log(flags.json ? JSON.stringify(payload, null, 2) : `WARP GC: ${JSON.stringify(payload)}`);
      return 0;
    }
    if (cmd === 'debt') {
      const items = harvestShortcuts(repoDir);
      console.log(flags.json ? JSON.stringify({ count: items.length, items }, null, 2) : items.length === 0 ? 'SHORTCUT LEDGER: 0 deliberate shortcuts' : items.map((x) => `${x.file}:${x.line} [${x.kind}] ${x.note}`).join('\n'));
      return 0;
    }
    if (cmd === 'consolidate') {
      const minGreenPromotes = flags['min-promotes'] === undefined ? 5 : Number(flags['min-promotes']);
      if (!Number.isInteger(minGreenPromotes) || minGreenPromotes < 1) throw new Error(`Invalid --min-promotes: ${flags['min-promotes']} (expected a positive integer)`);
      const plan = planConsolidation({ ...cleanlinessInputs(store, repoDir), minGreenPromotes });
      const out = flags.apply ? { ...plan, demotedProbeIds: store.demoteZeroRentProbes({ minGreenPromotes, dryRun: false }).demotedProbeIds } : plan;
      const target = (t) => (typeof t === 'string' ? t : t.symbol ? `${t.file}:${t.symbol}` : t.command ? `${t.file}: ${t.command}`
        : t.locations ? t.locations.map((at) => `${at.file}:${at.startLine}`).join(' = ') : `${t.file}:${t.line}`);
      const c = plan.cleanliness;
      console.log(flags.json ? JSON.stringify(out, null, 2) : [
        `CONSOLIDATION ${plan.needed ? 'NEEDED' : 'CLEAN'}: ${plan.proposals.length} proposal(s) | cleanliness ${percent(c.cleanlinessScore)} | ${c.zeroRentCandidateCount} zero-rent probe(s) after ${minGreenPromotes} green promotion(s)`,
        ...plan.proposals.map((pr) => `  [${pr.severity}] ${pr.kind} (${pr.targets.length}): ${pr.summary}: ${pr.targets.slice(0, 4).map(target).join(', ')}${pr.targets.length > 4 ? ` +${pr.targets.length - 4}` : ''}`),
        ...(flags.apply ? [`  DEMOTED: ${out.demotedProbeIds.join(', ') || 'none'}`] : []),
      ].join('\n'));
      return 0;
    }
    if (cmd === 'run') {
      const expected = flags.target ? branchTip(repoDir, flags.target) : null;
      const workPool = createWorktreePool(repoDir, managedWorktreesDir(stateDir));
      const runner = createAgentRunner(cfg);
      const report = await runUntilIdle({
        store: { ...store, recordWaveEntropy: wave => recordPromotionEntropy(store, repoDir, wave) },
        repoDir, runner, workPool, hooks,
        config: { ...cfg, maxConcurrency: flags.concurrency ? Number(flags.concurrency) : (cfg.maxConcurrency ?? 6) },
        maxTicks: flags['max-ticks'] ? Number(flags['max-ticks']) : 20,
      });
      const front = report.snapshot.frontier;
      updateGitRef(repoDir, 'refs/warp/candidate', front.candidateHead);
      updateGitRef(repoDir, 'refs/warp/verified', front.verifiedHead);
      if (flags.target && front.verifiedHead) report.snapshot.publication = promoteBranchToSha(repoDir, flags.target, front.verifiedHead, expected);
      console.log(JSON.stringify(report.snapshot, null, 2));
      return report.snapshot.publication?.syncDeferred ? 1 : 0;
    }
    if (cmd === 'metrics') {
      const quantities = fourQuantities(store, repoDir);
      const outcomes = computeOutcomes(store, repoDir, stateDir, null, cfg);
      console.log(flags.json ? JSON.stringify({ ...quantities, outcomes }, null, 2) : renderFourQuantities(quantities));
      return 0;
    }
    const snap = store.statusSnapshot();
    const entropyDue = entropyDueFor(store, repoDir);
    const outcomes = computeOutcomes(store, repoDir, stateDir, null, cfg);
    if (flags.json) {
      console.log(JSON.stringify({ ...snap, ...(entropyDue.due ? { entropyDue } : {}), outcomes }, null, 2));
    } else {
      const { verificationThroughput: vt, intentBitrate: ib, contractGraphWidth: gw, cleanliness: cl } = fourQuantities(store, repoDir);
      const hasMeasuredTokens = (snap.measuredCalls ?? (snap.totalTokens > 0 ? 1 : 0)) > 0;
      const tokPerClaimLabel = hasMeasuredTokens
        ? `${snap.tokensPerMeasuredClaim ?? snap.tokensPerVerifiedClaim} tokens/claim`
        : 'n/a tokens/claim (unmeasured)';
      const showOutcomeAlert = outcomes.unmanagedWorktreeCount > 0 || outcomes.shadowStateDirCount > 0 || outcomes.reclaimableScratchCount > 0;
      const showFeedbackAlert = outcomes.openFeedbackCount > 0;
      console.log([
        `=== ${BANNER} ===`,
        `Verified Head   : ${snap.frontier.verifiedHead ?? '-'}`,
        `Candidate Head  : ${snap.frontier.candidateHead ?? '-'}`,
        `Claims          : ${snap.totalClaims} total | ${snap.verifiedCount} verified | ${snap.mootCount} moot | ${snap.quarantinedCount} quarantined`,
        `Efficiency      : ${tokPerClaimLabel} | ${snap.avgHandoffsPerVerifiedClaim} handoffs/claim | cache ${(snap.promptCacheHitRate * 100).toFixed(1)}%`,
        `Work Eliminated : ${snap.duplicateWorkSavedCount} redundant tasks canceled (~${snap.estimatedTokensSaved} tokens saved)`,
        `Anti-Nitpick    : ${snap.nitpickNotesIgnored} unbacked prose notes ignored | ${snap.blockingChallengesProven} live repro blocks`,
        `Physics (4Q)    : verify ${vt.probesPerSec} probes/s (median ${vt.medianProbeMs}ms, zero-retest ${percent(vt.occZeroRetestRate)}) | intent ${percent(ib.executableIntentRatio)} executable (${ib.assumedDecisions} assumed) | width ${gw.maxParallelWidth} (${ib.frozenContracts} frozen contract(s)) | clean ${percent(cl.cleanlinessScore)} (${cl.duplicateBlockCount} dup, ${cl.demotedProbes} demoted)`,
        ...(entropyDue.due ? ['ENTROPY AUDIT   : due (' + entropyDue.triggers.join(', ') + ')'] : []),
        ...(leadEdits(store, repoDir).length ? [`LEAD GUARD      : ${leadEdits(store, repoDir).length} uncommitted tracked edit(s) in the orchestrator checkout while >1 claim is in flight: ${leadEdits(store, repoDir).slice(0, 5).join(', ')}`] : []),
        ...(showOutcomeAlert ? [`OUTCOME ALERT   : ${outcomes.unmanagedWorktreeCount} unmanaged worktree(s), ${outcomes.shadowStateDirCount} shadow state dir(s), ${outcomes.reclaimableScratchCount} reclaimable scratch dir(s)`] : []),
        ...(showFeedbackAlert ? [`UPSTREAM ISSUES : ${outcomes.openFeedbackCount} open feedback issue(s) (run self-loop feedback list)`] : []),
      ].join('\n'));
    }
    return 0;
  } catch (error) {
    const refused = error.refusal ?? (error.message.startsWith('probe-immutable:') ? { reason: 'probe-immutable' } : null);
    if (refused) {
      if (flags.json) console.log(JSON.stringify({ ok: false, error: refused.reason, ...refused, hint: error.message }, null, 2));
      else console.error(`REFUSED (${refused.reason}): ${error.message}`);
      return 1;
    }
    if (!error.intentGate) throw error;
    console.log(flags.json ? JSON.stringify({ ok: false, reason: 'intent-gate', intentGate: error.intentGate }) : 'INTENT GATE REFUSED: ' + error.message);
    return 1;
  } finally {
    store.close();
  }
}
if (isMain) {
  runCli().then(async (code) => {
    process.exitCode = code;
    await Promise.all([process.stdout, process.stderr].filter(stream => stream.writableLength)
      .map(stream => new Promise(resolve => stream.write('', resolve))));
    process.exit(code);
  });
}
