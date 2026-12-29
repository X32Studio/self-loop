#!/usr/bin/env node
import hosts from '../bin/hosts.json' with { type: 'json' };
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { DEFAULT_STATE_DIR_NAME, listCommitTree, PROBE_TIERS, SETTLED_CLAIM_STATES, scopeCovers, cleanGitEnv, resolveReviewBase } from './schema.mjs';
import { listFeedbackEvents, openStore, recordFeedbackEvent, updateFeedbackEvent } from './store.mjs';
import { gitRaw as git, gitSha } from './runners.mjs';
import { admitClaims, UNFINISHED, describeContractDrift, dispatchClaims, reapTickets, leadEdits, evaluateEntropyBreaker, promoteClaims, runSelfcheck, sweepTasks, taskScope } from './scheduler.mjs';
import { discoverTestFixtures, readAgnosticPolicy, scanContextHygiene, scanObjectAgnosticism } from './debt.mjs';
import { adjudicateChallenge, evaluateProbe, reconcileWorkspaceResources } from './probe.mjs';
import * as clusterMod from './cluster.mjs';
import * as trainMod from './train.mjs';
import * as packMod from './pack.mjs';
import { classifyWitnesses, ingestOwnerDirective, renderNorthStar, syncNorthStarFile, verifyDecisionLedgerIntegrity } from './intent.mjs';
import * as graphMod from './graph.mjs';

const hostHooks = hosts.hooks;
const harnesses = Object.keys(hostHooks);
const BANNER = 'Self-Loop v6.2';
const manifestName = packMod.SELFCHECK_MANIFEST_FILENAME ?? '.warp-selfcheck.json';
const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

const emit = (flags, data, text) => console.log(flags.json ? JSON.stringify(data, null, 2) : text);
const strFlag = (flags, key) => (typeof flags[key] === 'string' ? flags[key].trim() : '');
const listFlag = (v) => (v == null || v === true ? [] : String(v).split(',').map((s) => s.trim()).filter(Boolean));
const percent = (r) => `${(r * 100).toFixed(1)}%`;
const entropyLine = (d) => `ENTROPY: ${d.nonTest} non-test tokens | ${d.test.mass} test | ${d.total} total`;
const alarmLines = (alarms) => alarms.map((a) => '  ATTENTION: ' + a.detail);
const refusal = (reason, hint, detail = {}) => Object.assign(new Error(hint), { refusal: { reason, ...detail } });
const trackedFiles = (repoDir, ref) => listCommitTree(repoDir, ref).map((e) => e.file);
const tipRef = (front) => front.candidateHead ?? front.verifiedHead ?? 'HEAD';
const tryPassiveFeedback = (fn, fallback = null) => { try { return fn(); } catch { return fallback; } };

function parseArgs(argv) {
  const positional = [], flags = {};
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
  'git-refs <glob,..>': 'Host refs the probe may read as a private snapshot (default: config probe.gitRefs)',
  'surface <s>': 'cli | http | ui | lib | corpus | static', 'reads <f,..>': 'Files the probe depends on (cache key)',
  'shareable': 'One run may serve several claims', 'exclusive': 'Never run concurrently with another probe',
  'pin-sha <sha>': 'Commit oracle files are restored from', 'pin-paths <f,..>': 'Oracle files restored before running',
  'tier <t>': 'active (default) | demoted | soak (full-sweep only)',
  'ratchet': 'Numeric probe: last stdout line may never regress past watermark', 'ratchet-target <n>': 'Target value', 'ratchet-up': 'Never fall instead',
};
const CLEANUP_FLAGS = {
  'subtract': 'Require net token reduction outside tests (or in tests for test-only cut)',
  'retire <path[#sym],..>': 'Retire paths or declarations and require subtraction', 'retires <path[#sym],..>': 'Alias of --retire',
  'bad <sha>': 'Historical ancestor where probe must fail first', 'min-tokens <n>': 'Minimum reduction (default 1)',
  'test-budget <n>': 'Most test lines the change may add', 'retire-tests': 'Change retires tests: may add none',
};
const CLAIM_FLAGS = {
  'allow-cross-domain': 'Permit one claim to span multiple domains/packages',
  'id <id>': 'Claim id', 'title "<t>"': 'One-line behavior statement', 'scope <f,..>': 'Context cone files/dirs',
  'write-scope <f,..>': 'Strict allow-list enforced at admit', 'after <id,..>': 'Prerequisite claims', 'depends-on <id,..>': 'Alias of --after',
  'decisions <D,..>': 'Decision cards served (probes inherited)', 'risk <0..1>': 'Declared risk (>=0.5 warns without holdout)',
  'allow-oracle-update': 'May edit pinned oracle files', 'allow-amend': 'Re-open terminal claim',
  'contracts <C,..>': 'Frozen contracts pinned in pack', 'allow-contract-update': 'May change frozen surface (re-pinned at admit)',
  ...CLEANUP_FLAGS,
};

export const CLI_COMMANDS = [
  { cmd: 'init', usage: 'self-loop init [--repo <dir>] [--timeout-ms <n>] [--git-refs <glob,..>]', summary: 'Initialize .warp store & workspace config',
    flags: { 'concurrency <k>': 'Default builder concurrency', 'timeout-ms <n>': 'Default probe timeout', 'git-refs <glob,..>': 'Default private Git ref patterns' } },
  { cmd: 'fix', usage: 'self-loop fix --id <id> --title "<t>" --probe "<cmd>" [--scope <f,..>] [--decisions <D,..>] [--timeout-ms <n>] [--pin-oracle] [--tier <t>] [--subtract] [--retire <path[#sym],..>] [--bad <sha>] [--min-tokens <n>]', summary: 'Register bug/feature claim + probe in one step',
    flags: { ...CLAIM_FLAGS, 'probe "<cmd>"': 'Acceptance command: RED before, GREEN after', 'holdout-probe "<cmd>"': 'Hidden probe (stripped from builders)', 'probe-id <id>': 'Probe id (default P-<claim id>)', 'pin-oracle': 'Pin --reads to verified head', ...PROBE_FLAGS } },
  { cmd: 'claim', usage: 'self-loop claim add --id <id> --probes <P,..> [--scope <f,..>] [--decisions <D,..>] [--allow-amend] [--subtract] [--retire <path[#sym],..>] [--bad <sha>] [--min-tokens <n>]', summary: 'Register or amend a behavioral claim',
    flags: { ...CLAIM_FLAGS, 'probes <P,..>': 'Required probe ids' } },
  { cmd: 'probe', usage: 'self-loop probe add --id <id> --cmd "<cmd>" [--reads <f,..>] [--timeout-ms <n>] [--git-refs <glob,..>] [--shareable] [--exclusive] [--holdout] [--tier <t>]', summary: 'Register an executable probe',
    flags: { 'id <id>': 'Probe id', 'cmd "<cmd>"': 'Shell command; exit 0 is green', 'holdout': 'Hide from builders', 'pure <bool>': 'false: never cache receipts', ...PROBE_FLAGS, 'supersedes <id>': 'Replace bound probe <id>', 'word <W>': 'Owner word authorizing --supersedes' } },
  { cmd: 'retire', usage: 'self-loop retire --id <R> [--claims <id|prefix*,..>] [--probes <id|prefix*,..>] [--files <glob,..>] [--word <W>] [--text "<t>"]', summary: 'Retire claims/probes and owe deletion of tracked files',
    flags: { 'id <R>': 'Retirement id', 'claims <id|prefix*,..>': 'Claims to retire', 'probes <id|prefix*,..>': 'Probes to unbind and delete', 'files <glob,..>': 'Tracked files whose deletion is owed', 'word <W>': 'Owner word authorizing it', 'text "<t>"': 'Why, in the owner\'s words' } },
  { cmd: 'intent', usage: 'self-loop intent [add|show|audit] [--id <D>] [--word <W>] [--text "<t>"] [--kind <k>] [--scope <f,..>] [--probes <P,..>] [--deny-writes <glob,..>] [--supersedes <D>]', summary: 'Record Owner directives, render NORTH_STAR.md & audit decision witnesses',
    flags: { 'id <D>': 'Decision id', 'word <W>': 'Owner word id', 'text "<t>"': 'Owner words', 'kind <k>': 'goal | non-goal | invariant | journey | preference | threat',
      'scope <f,..>': 'Where the card applies (default *)', 'probes <P,..>': 'Bound probes', 'deny-writes <glob,..>': 'Write fence', 'supersedes <D>': 'Retire earlier card' } },
  { cmd: 'matrix', usage: 'self-loop matrix [--base <sha>] [--json]', summary: 'Run Failure Matrix: moot fixed bugs & cluster root causes', flags: { 'base <sha>': 'Commit to observe', 'jobs <n>': 'Parallel probes' } },
  { cmd: 'contract', usage: 'self-loop contract [freeze|verify|list] [--id <C>] [--owns <f,..>] [--depends <C,..>] [--commit <sha>] [--signatures|--no-signatures] [--unfrozen] [--json]', summary: 'Freeze, verify & list commit-pinned exported surfaces',
    flags: { 'id <C>': 'Contract id', 'owns <f,..>': 'Owned files/dirs', 'depends <C,..>': 'Upstream contracts', 'commit <sha>': 'Surface commit', 'signatures': 'Hash export signatures', 'no-signatures': 'Hash export names only', 'unfrozen': 'Pin for OCC without refusing drift' } },
  { cmd: 'wave', usage: 'self-loop wave --file <plan.json>', summary: 'Register decisions, contracts, claims & probe profile as one wave',
    flags: { ...CLEANUP_FLAGS, 'allow-cross-domain': CLAIM_FLAGS['allow-cross-domain'], 'allow-overlap': 'Allow overlapping write cones', 'file <plan.json>': 'Wave plan JSON' } },
  { cmd: 'dispatch', usage: 'self-loop dispatch (--claim <id> | --claims <ids> | --ready) [--role builder|prober] [--reset]', summary: 'Create isolated builder worktree + pack file and print hand-off',
    flags: { 'claims <id,..>': 'Dispatch claims together', 'ready': 'Dispatch maximal ready wave', 'claim <id>': 'Claim to hand off', 'role <r>': 'builder (default) | prober', 'budget <tokens>': 'Pack token budget', 'reset': 'Discard unharvested worktree and re-dispatch', 'budget-decision <id>': 'Live owner directive for entropy breaker', 'max-concurrency <n>': 'Max concurrent builders', 'allow-overlap': 'Override write-cone collision check' } },
  { cmd: 'pack', usage: 'self-loop pack --claim <id> [--role builder|prober|reviewer] [--commit <sha>] [--base <sha>] [--page <n>] [--json]', summary: 'Compile commit-pinned context pack with @SEAMS or blind reviewer diff pack',
    flags: { 'claim <id>': 'Claim', 'role <r>': 'builder | prober | reviewer', 'commit <sha>': 'Candidate commit (reviewer)', 'base <sha>': 'Snapshot/diff base', 'page <n>': 'Decision card page', 'budget <tokens>': 'Token budget', 'worktree': 'Read working tree', 'manifest [path]': 'Write selfcheck manifest' } },
  { cmd: 'selfcheck', usage: 'self-loop selfcheck --claim <id> [--manifest <path>]', summary: 'Run visible probes on current worktree via private Git index', flags: { 'claim <id>': 'Claim', 'manifest <path>': 'Manifest path', 'jobs <n>': 'Parallel probes' } },
  { cmd: 'challenge', usage: 'self-loop challenge --claim <id> --commit <sha> [--cmd "<cmd>"] [--pillar <p> --evidence "<file>:<line> <why>"]', summary: 'Zero-veto adversarial challenge and four-pillars diff adjudication',
    flags: { 'claim <id>': 'Claim', 'commit <sha>': 'Candidate commit', 'cmd "<cmd>"': 'Red repro probe', 'id <id>': 'Challenge id', 'base <sha>': 'Diff/witness base', 'vendor <v>': 'Reviewer vendor', 'model <m>': 'Reviewer model', 'pillar <p>': 'Four-pillars category', 'evidence "<file>:<line> <why>"': 'Diff line anchor', 'notes "<t>"': 'Non-blocking note', 'probe-id <id>': 'Probe id', 'surface <s>': 'Probe surface', 'holdout': 'Hide probe', 'siblings <sha,..>': 'Sibling candidates', 'require-green-witness': 'Bind only if green somewhere', 'timeout-ms <n>': 'Probe timeout' } },
  { cmd: 'contest', usage: 'self-loop contest --claim <id> --probe <probeId> --reason "<why>" [--json]', summary: 'Escalate stale standing probe conflict to CONTESTED without spending budget',
    flags: { 'claim <id>': 'Claim id', 'probe <probeId>': 'Conflicting probe id', 'reason "<why>"': 'Reason for Owner/Lead ruling' } },
  { cmd: 'feedback', usage: 'self-loop feedback report|list|promote-claim|resolve [--kind <k>] [--title "<t>"] [--summary "<s>"] [--id <fb-id>] [--json]', summary: 'Record, inspect, promote or resolve durable upstream kernel feedback issues',
    flags: { 'kind <k>': 'bug | rigidity | missing-primitive | oracle-conflict | friction', 'title "<t>"': 'Issue title', 'summary "<s>"': 'Sanitized summary', 'operation <op>': 'Affected command', 'reason <r>': 'Reason code', 'publish-gh': 'Also publish via gh issue create', 'gh-repo <owner/repo>': 'Target GitHub repo', 'status <s>': 'list filter', 'id <fb-id>': 'Feedback id', 'dir <path>': 'Override inbox directory', 'claim-id <id>': 'promote-claim: claim id', 'probes <P,..>': 'promote-claim: probe ids', 'decisions <D,..>': 'promote-claim: decision ids', 'scope <f,..>': 'promote-claim: scope', 'note "<t>"': 'resolve: note' } },
  { cmd: 'admit', usage: 'self-loop admit (--claim <id> | --claims <ids> | --ready) [--commit <sha>] [--base <sha>] [--tokens <n>] [--json]', summary: 'Atomic candidate admission via merge-first OCC + collateral sweep',
    flags: { 'claims <id,..>': 'Admit batch together', 'ready': 'Harvest all ready builders', 'claim <id>': 'Claim', 'commit <sha>': 'Builder commit', 'base <sha>': 'Base commit', 'tokens <n>': 'Measured tokens', 'solo': 'Lead wrote directly (vendor=lead)', 'allow-green-base': 'Allow already-green base', 'change-id <id>': 'Change id', 'strategy <s>': 'direct | repair', 'reads <f,..>': 'OCC read set', 'vendor <v>': 'Builder vendor', 'model <m>': 'Builder model', 'cache-tokens <n>': 'Cache-hit tokens', 'sweep': 'Sweep every open claim', 'jobs <n>': 'Parallel probes', 'require-commit-shape': 'Require single structured commit' } },
  { cmd: 'promote', usage: 'self-loop promote [--verify-cmd "<cmd>"] [--verify-timeout-ms <n>] [--target <branch>] [--jobs <n>] [--full-sweep] [--budget-decision <id>] [--json]', summary: 'Certify standing obligations in parallel, isolate red set & advance Verified Head',
    flags: { 'verify-cmd "<cmd>"': 'Whole-repo verify command', 'verify-timeout-ms <n>': 'Timeout ms', 'target <branch>': 'Branch to fast-forward', 'jobs <n>': 'Parallel probes (default max 8)', 'budget-decision <id>': 'Live owner directive for growth budget', 'full-sweep': 'Also certify demoted and soak probes', 'require-review': 'Require cross-vendor challenge', 'require-directives': 'Refuse unchecked owner directives', 'allow-unchecked-directives': 'Override unchecked directive gate' } },
  { cmd: 'push', usage: 'self-loop push [--remote <name|url>] [--dry-run] [--wait-ci] [--ci-timeout-ms <n>] [--json] [<ref>...]', summary: 'Publish only Verified Head certified refs to a Git remote',
    flags: { 'remote <name|url>': 'Git remote (default: origin)', 'dry-run': 'Check eligibility without pushing', 'wait-ci': 'Wait for GitHub Actions CI on Verified Head', 'ci-timeout-ms <n>': 'Max CI wait ms (default 600000)' } },
  { cmd: 'hook', usage: 'self-loop hook pre-tool [--harness auto|' + harnesses.join('|') + ']', summary: 'Guard direct pushes, host hook settings & active builder checkouts', flags: { 'harness <h>': 'auto (default) | ' + harnesses.join(' | ') } },
  { cmd: 'check', usage: 'self-loop check [--base <sha>] [--commit <sha>] [--strict] [--docs] [--sync-docs] [--context] [--json]', summary: 'Architecture layer DAG, domain boundaries, SCC cycle ratchet, doc sync & context hygiene gate',
    flags: { 'base <sha>': 'Ratchet base', 'commit <sha>': 'Commit to check', 'strict': 'Fail on cycle growth or agnosticPolicy object-coupling growth', 'docs': 'Also check generated docs', 'sync-docs': 'Synchronize generated documentation blocks', 'context': 'Audit context files for dead paths, shadow briefs & conflicting rules' } },
  { cmd: 'gc', usage: 'self-loop gc [--json]', summary: 'Trigger bounded frontier & byte-ring .warp compaction', flags: {} },
  { cmd: 'sweep', usage: 'self-loop sweep [--dry-run] [--json]', summary: 'Stop abandoned Linux task descendants and report ambiguous services', flags: { 'dry-run': 'List candidates without signaling' } },
  { cmd: 'status', usage: 'self-loop status [--json]', summary: 'Display live kernel frontier, claim states, receipts & outcome summary', flags: {} },
  { cmd: 'help', usage: 'self-loop help [<command>]', summary: 'Show CLI command reference', flags: {} },
];

const GLOBAL_FLAGS = { 'repo <dir>': 'Repository (default: cwd)', 'state <dir>': 'Kernel state directory (default: <repo>/.warp)', 'json': 'Machine-readable output', 'help': 'Show this command\'s flags' };
const BOOLEAN_FLAGS = new Set([...CLI_COMMANDS.flatMap((c) => Object.keys(c.flags)), ...Object.keys(GLOBAL_FLAGS)].filter((s) => !s.includes(' ')));
const flagName = (spec) => spec.split(' ')[0];
const VALID_COMMAND_SET = new Set(CLI_COMMANDS.map((c) => c.cmd));

export function renderCommandHelp(cmd) {
  const c = CLI_COMMANDS.find((e) => e.cmd === cmd);
  const rows = (table) => Object.entries(table).map(([spec, text]) => `  --${spec.padEnd(26)} ${text}`);
  return [c.usage, c.summary, '', 'Flags:', ...rows(c.flags), '', 'Global:', ...rows(GLOBAL_FLAGS)].join('\n');
}

function unknownFlags(cmd, flags) {
  const known = new Set([...Object.keys(CLI_COMMANDS.find((c) => c.cmd === cmd).flags), ...Object.keys(GLOBAL_FLAGS)].map(flagName));
  known.add('--');
  for (const alias of ['decision', 'probe']) if (known.has(alias + 's')) known.add(alias);
  return Object.keys(flags).filter((k) => !known.has(k)).map((k) => {
    const near = [...known].find((c) => c !== '--' && (c.startsWith(k) || k.startsWith(c) || c.replace(/-/g, '') === k.replace(/[-_]/g, '').toLowerCase()));
    return `--${k}${near ? ` (did you mean --${near}?)` : ''}`;
  });
}

export function syncGeneratedDocs(repoDir, { checkOnly = false, files = ['ARCHITECTURE.md', 'README.md', 'SKILL.md'] } = {}) {
  const g = graphMod.scanModuleGraph(repoDir, ['src']);
  const byLayer = new Map();
  for (const [file, node] of [...g.nodes.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!file.startsWith('src/')) continue;
    const layer = node.layer >= 0 ? node.layer : 99;
    if (!byLayer.has(layer)) byLayer.set(layer, []);
    byLayer.get(layer).push({ file, exports: node.exports });
  }
  const moduleContractsBlock = ['<!-- warp:module-contracts -->', ...([...byLayer.entries()].sort(([a], [b]) => a - b).flatMap(([layer, mods]) =>
    mods.map((m) => `- \`${m.file}\` (L${layer}): ${m.exports.map((e) => `\`${e}\``).join(', ')}`))), '<!-- /warp:module-contracts -->'].join('\n');
  const cliCommandsBlock = ['<!-- warp:cli-commands -->', ...CLI_COMMANDS.filter((c) => c.cmd !== 'help').map((c) => `- \`${c.usage}\` — ${c.summary}`), '<!-- /warp:cli-commands -->'].join('\n');
  const replacements = [
    [/<!-- warp:module-contracts -->[\s\S]*?<!-- \/warp:module-contracts -->/g, moduleContractsBlock],
    [/<!-- warp:cli-commands -->[\s\S]*?<!-- \/warp:cli-commands -->/g, cliCommandsBlock],
  ];
  const driftedFiles = [], updatedFiles = [];
  for (const rel of files) {
    const abs = path.join(repoDir, rel);
    if (!fs.existsSync(abs)) continue;
    const before = fs.readFileSync(abs, 'utf8');
    let after = before;
    for (const [re, block] of replacements) after = after.replace(re, block);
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

function positiveInteger(raw, name) {
  if (raw === true || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error(`Expected a positive integer for --${name}`);
  return Number(raw);
}

function msFlag(flags, name, fallback) {
  if (flags[name] === undefined) return fallback;
  const raw = String(flags[name]).trim();
  const ms = Number(raw);
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647) {
    throw new Error(`Invalid --${name}: ${flags[name]} (expected positive integer ms 1..2147483647)`);
  }
  return ms;
}

function cleanupFields(repoDir, flags, occam = false) {
  const paths = (v) => { if (v === true) throw new Error('Expected a path list for --retire'); return v ? listFlag(v) : []; };
  const enabled = (v) => v === true || v === 'true';
  const retire = [...paths(flags.retire), ...paths(flags.retires)].map((t) => t.replace(/:([\w$]+)$/, '#$1'));
  const subtract = enabled(flags.subtract) || retire.length > 0;
  if ((occam || /^OCCAM[-_]/i.test(String(flags.id).trim())) && !subtract) {
    throw new Error(`OCCAM claim ${flags.id} requires --subtract or --retire <path[#sym],..>`);
  }
  const min = flags['min-tokens'], budget = flags['test-budget'];
  if (flags.bad === true || flags.bad === '') throw new Error('--bad requires a commit');
  if (budget !== undefined && !(String(budget).trim() !== '' && Number.isSafeInteger(Number(budget)) && Number(budget) >= 0)) throw new Error('Expected a non-negative integer for --test-budget');
  return {
    subtract, retire,
    minTokens: min == null ? 1 : positiveInteger(min, 'min-tokens'), bad: flags.bad ? gitSha(repoDir, flags.bad) : null,
    testBudget: budget === undefined ? null : Number(budget), retireTests: enabled(flags['retire-tests']),
  };
}

function pendingRetirementFiles(store, repoDir) {
  const owed = new Set(store.listRetirements().flatMap((r) => r.files ?? []));
  return owed.size ? trackedFiles(repoDir, tipRef(store.getFrontier())).filter((f) => owed.has(f)).sort() : [];
}

let retirementCarried = false;
function registrationRefusal(claims, pendingFiles, repoDir) {
  for (const c of claims) {
    if (c.allowCrossDomain || c['allow-cross-domain'] || c.subtract || c.retire?.length || (c.allowContractUpdate && listFlag(c.contracts).length)) continue;
    const domains = graphMod.claimDomains(repoDir, c);
    if (domains.length > 1) return refusal('cross-domain-monolith', `Split ${c.id} by ownership (${domains.join(', ')}) or pass --allow-cross-domain.`, { domains, claimId: c.id });
  }
  for (const { id, title } of claims) {
    const t = typeof title === 'string' ? title.trim() : '';
    if (t && (t.toLowerCase() === String(id ?? '').trim().toLowerCase() || /^(?:v\d+[-_.:]|wave\s*\d+|track\s*\d+|s\d+[-_]t\d+)\b/i.test(t))) {
      return refusal('procedural-title', `claim ${id}: "${t}" names the process, not the behavior; state what the change makes true`, { claimId: id });
    }
  }
  const executes = (c) => (c.subtract || c.retireTests || c.retire?.length)
    && pendingFiles.some((f) => [...(c.retire ?? []).map((r) => r.split('#')[0]), ...listFlag(c.scope), ...listFlag(c.writeScope)].some((t) => scopeCovers(t, f)));
  if (!pendingFiles.length || retirementCarried || claims.some(executes)) return null;
  return refusal('unexecuted-retirement', `retired file(s) still in the candidate tree: ${pendingFiles.slice(0, 5).join(', ')}. Register a --subtract / --retire claim scoped to them first`, { pendingFiles });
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
const seamLinesFor = (repoDir, claim, baseSha) => graphMod.compileSeamMap(baseSha ? graphMod.scanCommitGraph(repoDir, baseSha) : graphMod.scanModuleGraph(repoDir), claim.scope ?? []).lines;
const decisionProbes = (store, ids) => ids.flatMap((id) => store.getDecision(id)?.probeIds ?? []).filter((id) => store.getProbe(id));
function claimContracts(store, flags) {
  const ids = listFlag(flags.contracts);
  const unknown = ids.filter((id) => !store.getContract(id));
  if (unknown.length) throw new Error(`Unknown contract(s): ${unknown.join(', ')}. Freeze first: self-loop contract freeze --id <C> --owns <f,..>`);
  return ids;
}

const EMPTY_RESOURCES = Object.freeze({
  managedWorktrees: [], unmanagedWorktrees: [], unmanagedWorktreeCount: 0, prunableWorktrees: [], prunableManagedCount: 0,
  prunedManagedRegistrations: 0, shadowStateDirs: [], shadowStateDirCount: 0, reclaimableScratchDirs: [],
  reclaimableScratchCount: 0, reclaimedScratchDirs: 0, reclaimedBytes: 0, unsafeRuntimeBase: false,
});
const safeReconcileResources = (repoDir, stateDir, opts) => { try { return reconcileWorkspaceResources(repoDir, stateDir, opts); } catch { return { ...EMPTY_RESOURCES }; } };

function captureResourceFeedback(repoDir, stateDir, resources, cfg = null) {
  if (!resources) return;
  for (const [hit, reason, title, summary] of [
    [resources.unmanagedWorktreeCount > 0, 'unmanaged-worktrees', 'Unmanaged Git worktrees detected outside .warp/worktrees', `${resources.unmanagedWorktreeCount} unmanaged worktree(s)`],
    [resources.shadowStateDirCount > 0, 'shadow-state-dirs', 'Shadow warp.sqlite state directory detected', `${resources.shadowStateDirCount} shadow state dir(s)`],
    [resources.reclaimedScratchDirs > 0, 'crashed-scratch-reclaimed', 'Reclaimed dead-owner runtime scratch directories', `Reclaimed ${resources.reclaimedScratchDirs} dir(s), ${resources.reclaimedBytes} byte(s)`],
  ]) if (hit) tryPassiveFeedback(() => recordFeedbackEvent({ repoDir, stateDir, cfg, kind: 'friction', operation: 'gc', reason, title, summary }));
}

function computeOutcomes(store, repoDir, stateDir, resources = null, cfg = null) {
  const res = resources ?? safeReconcileResources(repoDir, stateDir);
  return {
    unmanagedWorktreeCount: res.unmanagedWorktreeCount, unmanagedWorktrees: res.unmanagedWorktrees,
    shadowStateDirCount: res.shadowStateDirCount, shadowStateDirs: res.shadowStateDirs,
    reclaimableScratchCount: res.reclaimableScratchCount, unknownReceipts: store.oracleMetrics().unknownReceipts,
    contestedCount: store.listClaims({ states: ['CONTESTED'] }).length, quarantinedCount: store.statusSnapshot().quarantinedCount,
    openFeedbackCount: tryPassiveFeedback(() => listFeedbackEvents({ stateDir, cfg, status: 'open' }).length, null),
  };
}

function loadConfig(stateDir) {
  const cfgPath = path.join(stateDir, 'config.json');
  try { return fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : {}; } catch { return {}; }
}

const hookLock = 'host supervisor hook configuration (~/' + Object.values(hostHooks).join(', ~/') + ') is human-only; agents may never modify or disarm their own hooks.';
const pushLock = "direct 'git push' is blocked. Certify changes with 'self-loop promote' and publish via 'self-loop push'.";
const toolPath = (cwd, file, home = os.homedir()) => path.resolve(cwd, file.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, () => home));

function canonicalPath(file) {
  let parent = file;
  while (parent !== path.dirname(parent)) {
    try { return path.join(fs.realpathSync(parent), path.relative(parent, file)); } catch { parent = path.dirname(parent); }
  }
  return file;
}

function hostHook(file) {
  const target = path.join(canonicalPath(path.dirname(file)), path.basename(file));
  return Object.values(hostHooks).some((name) => {
    const hook = path.join(os.homedir(), name);
    return target.startsWith(path.join(canonicalPath(path.dirname(hook)), path.basename(hook))) || canonicalPath(file) === canonicalPath(hook);
  });
}

function orchestratorLock(file) {
  const target = canonicalPath(file);
  if (path.basename(target) === manifestName) return;
  let root = path.dirname(target);
  while (!fs.existsSync(path.join(root, '.git'))) { if (root === path.dirname(root)) return; root = path.dirname(root); }
  const rel = path.relative(root, target), state = path.join(root, '.warp'), dir = path.join(state, 'dispatch');
  if (rel.startsWith('.warp' + path.sep) || !fs.existsSync(path.join(state, 'warp.sqlite')) || !fs.existsSync(dir)) return;
  const active = fs.readdirSync(dir).some((name) => {
    if (!name.endsWith('.json')) return false;
    try { const { role = 'builder', wtDir } = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); return role === 'builder' && wtDir && fs.existsSync(path.resolve(root, wtDir)); } catch { return false; }
  });
  if (active && spawnSync('git', ['check-ignore', '-q', '--', rel], { cwd: root, env: cleanGitEnv() }).status !== 0) {
    return `${rel} is in the orchestrator checkout (${root}) while builder worktree(s) are active. Edit inside the dispatched builder worktree or harvest with 'self-loop admit'.`;
  }
}

function shellSegments(source) {
  const segments = [];
  let i = 0;
  function scan(end) {
    let words = [], outputs = [], word = null, quote = '', redirect = false;
    const flush = (seg) => {
      if (word !== null) (redirect ? outputs : words).push(word);
      if (word !== null || seg) redirect = false;
      word = null;
      if (seg && (words.length || outputs.length)) { segments.push({ words, outputs }); words = []; outputs = []; }
    };
    while (i < source.length) {
      const ch = source[i++];
      if (!quote && ch === end) break;
      if (ch === '\\' && quote !== "'" && i < source.length) { if (source[i] !== '\n') word = (word ?? '') + source[i]; i++; }
      else if (ch === quote) quote = '';
      else if (!quote && (ch === '"' || ch === "'")) { quote = ch; word ??= ''; }
      else if (quote !== "'" && (ch === '`' || (ch === '$' && source[i] === '('))) { if (ch === '$') i++; scan(ch === '$' ? ')' : ch); word = (word ?? '') + '$()'; }
      else if (quote) word += ch;
      else if (ch === '#' && word === null) while (i < source.length && source[i] !== '\n') i++;
      else if (ch === '(') { flush(true); scan(')'); }
      else if (';&|\n)'.includes(ch)) flush(true);
      else if (ch.trim() === '') flush(false);
      else if (ch === '>') { flush(false); redirect = true; if (source[i] === '>') i++; }
      else word = (word ?? '') + ch;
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
  return args[i] === 'push' && !args.slice(i + 1).some((a) => a === '--help' || a === '-h');
}

const hookOptions = ['--migrate-v09', '--enable-v3-hooks', '--disable-v3-hooks'];
const mutationOptions = [...hookOptions, '--write', '--delete', '--remove', '--install', '--in-place', '--output'];
function modifiesHook(command, args, home, cwd) {
  const protectedFile = (file) => file && hostHook(toolPath(cwd, file, home));
  if (['cat', 'echo', 'printf', 'git'].includes(command)) return false;
  if (args.some((a) => hookOptions.includes(a)) && [command, ...args].some((w) => path.basename(w) === 'install.sh')) return canonicalPath(home) === canonicalPath(os.homedir());
  if (['cp', 'install'].includes(command)) return protectedFile(args.at(-1));
  if (['tee', 'mv', 'rm', 'unlink', 'touch', 'truncate', 'chmod', 'chown', 'ln'].includes(command)
      || (['sed', 'perl'].includes(command) && args.some((a) => /^-\w*i/.test(a)))
      || args.some((a) => mutationOptions.includes(a.split('=')[0]))) {
    return args.some((a) => protectedFile(a.startsWith('--') ? a.slice(a.indexOf('=') + 1) : a));
  }
  for (const arg of args) {
    if (!/\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|unlinkSync|write_text|write_bytes|open\s*\([^,]+,\s*['"][wax+])/.test(arg)) continue;
    for (const [, envHome, file] of arg.matchAll(/(process\.env\.HOME\s*\+\s*)?['"]([^'"]+\.json[^'"]*)['"]/g)) if (protectedFile(envHome ? home + file : file)) return true;
  }
  return false;
}

function shellLock(source, cwd) {
  for (const { words, outputs } of shellSegments(source)) {
    if (outputs.some((f) => hostHook(toolPath(cwd, f)))) return hookLock;
    let i = 0, home = os.homedir();
    while (i < words.length) {
      const word = words[i], base = path.basename(word);
      if (/^[A-Za-z_]\w*=/.test(word)) { if (word.startsWith('HOME=')) home = toolPath(cwd, word.slice(5)); i++; }
      else if (['env', 'command', 'nohup', 'timeout'].includes(base)) {
        i++;
        while (words[i]?.startsWith('-')) i += ['-u', '--unset', '-k', '--kill-after', '-s', '--signal'].includes(words[i]) ? 2 : 1;
        if (base === 'timeout') i++;
      } else break;
    }
    const command = path.basename(words[i] ?? ''), args = words.slice(i + 1);
    if (command === 'git' && directPush(args)) return pushLock;
    if (modifiesHook(command, args, home, cwd)) return hookLock;
  }
}

function preToolHook(sub, harness) {
  if (sub !== 'pre-tool' || !['auto', ...harnesses].includes(harness)) { console.error(renderCommandHelp('hook')); return 2; }
  const raw = fs.readFileSync(0, 'utf8').trim();
  if (!raw) return 0;
  let ag = harness === hosts.nestedCalls, reason;
  try {
    const input = JSON.parse(raw), call = input.toolCall;
    if (harness === 'auto') ag = call != null && typeof call === 'object';
    const name = ag ? call?.name : input.tool_name;
    const payload = ag ? call?.args ?? call?.arguments ?? call?.argumentsJson : input.tool_input;
    const args = (typeof payload === 'string' ? JSON.parse(payload) : payload) ?? {};
    const cwd = (ag ? input.workingDirectory || input.workspaceRoots?.[0] : input.cwd) || process.cwd();
    if (['run_command', 'shell_exec', 'run_shell_command', 'Bash', 'Shell'].includes(name)) reason = shellLock(String(args.CommandLine ?? args.command ?? ''), cwd);
    else if (['write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(name)) {
      for (const file of [args.Path, args.path, args.file_path, args.filePath, args.TargetFile, args.SourceFile, args.AbsolutePath, args.notebook_path, args.paths].flat()) {
        if (!file || typeof file !== 'string') continue;
        const target = toolPath(cwd, file);
        reason = hostHook(target) ? hookLock : orchestratorLock(target);
        if (reason) break;
      }
    }
  } catch { reason = 'invalid pre-tool input'; }
  if (reason) {
    const message = 'self-loop guard: ' + reason;
    console.log(JSON.stringify(ag ? { decision: 'deny', reason: message } : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: message } }));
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
  if (process.env.SELF_LOOP_GH_REPO?.trim()) return process.env.SELF_LOOP_GH_REPO.trim();
  let url = String(remote ?? '').trim();
  if (!url.includes('://') && !url.includes('@') && !url.includes('/')) {
    try { url = git(repoDir, ['remote', 'get-url', url]).trim(); } catch { return null; }
  }
  const idx = url.toLowerCase().indexOf('github.com');
  if (idx < 0) return null;
  let tail = url.slice(idx + 10);
  if (!tail.startsWith(':') && !tail.startsWith('/')) return null;
  tail = tail.slice(1);
  while (tail.endsWith('/')) tail = tail.slice(0, -1);
  if (tail.endsWith('.git')) tail = tail.slice(0, -4);
  const parts = tail.split('/').filter(Boolean);
  return parts.length === 2 ? `${parts[0]}/${parts[1]}` : null;
}

async function waitRemoteCi(repoDir, stateDir, cfg, { remote, verifiedHead, timeoutMs }) {
  const ghRepo = resolveGitHubRepoSlug(repoDir, remote);
  if (!ghRepo) return { ok: false, reason: 'ci-unsupported-remote', detail: { remote, verifiedHead, pushed: true, hint: 'remote is not a GitHub repository (or set SELF_LOOP_GH_REPO=owner/repo)' } };
  let hasWorkflows = false;
  try { hasWorkflows = git(repoDir, ['ls-tree', '--name-only', `${verifiedHead}:.github/workflows`]).split('\n').some((s) => { const t = s.trim(); return t.endsWith('.yml') || t.endsWith('.yaml'); }); } catch { hasWorkflows = false; }
  const started = Date.now(), deadline = started + timeoutMs;
  const pollMs = Math.max(10, Number(process.env.SELF_LOOP_CI_POLL_MS) || 5000);
  const appearMs = Math.min(timeoutMs, Math.max(pollMs, Number(process.env.SELF_LOOP_CI_APPEAR_MS) || 45_000));
  const settleMs = process.env.SELF_LOOP_CI_SETTLE_MS !== undefined ? Math.max(0, Number(process.env.SELF_LOOP_CI_SETTLE_MS)) : (process.env.SELF_LOOP_CI_POLL_MS ? 0 : 4000);
  const passing = new Set(['success', 'neutral', 'skipped']);
  const fail = (reason, title, summary, extra = {}) => {
    tryPassiveFeedback(() => recordFeedbackEvent({ repoDir, stateDir, cfg, kind: 'friction', operation: 'push', reason, title, summary }));
    return { ok: false, reason, detail: { ghRepo, verifiedHead, pushed: true, ...extra } };
  };
  while (true) {
    const listRes = spawnSync('gh', ['run', 'list', '-R', ghRepo, '--commit', verifiedHead, '--limit', '20', '--json', 'databaseId,status,conclusion,name,url,workflowName,event'], { cwd: repoDir, env: cleanGitEnv(), encoding: 'utf8', timeout: 30_000 });
    if (listRes.error || listRes.status !== 0) {
      const stderr = listRes.stderr?.trim() || listRes.error?.message || 'gh run list failed';
      return fail('ci-check-failed', 'Failed to query remote GitHub Actions CI after self-loop push', `${verifiedHead.slice(0, 10)}: ${stderr}`, { stderr });
    }
    let runs = [];
    try { const parsed = JSON.parse(listRes.stdout || '[]'); if (Array.isArray(parsed)) runs = parsed; } catch { /* empty */ }
    if (!runs.length) {
      if (!hasWorkflows) return { ok: true, ci: { waited: true, ghRepo, status: 'no-workflows', runs: [] } };
      if (Date.now() - started >= appearMs || Date.now() >= deadline) {
        return fail('ci-no-runs-detected', 'No GitHub Actions runs appeared for pushed Verified Head', `${verifiedHead.slice(0, 10)} on ${ghRepo}`, { hint: 'No GitHub Actions runs appeared for Verified Head within timeout' });
      }
    } else {
      const completed = runs.filter((r) => r.status === 'completed');
      const failedRuns = completed.filter((r) => !passing.has(String(r.conclusion ?? '').toLowerCase()));
      if (failedRuns.length) {
        let failedLogExcerpt = '';
        if (failedRuns[0]?.databaseId != null) {
          const logRes = spawnSync('gh', ['run', 'view', String(failedRuns[0].databaseId), '-R', ghRepo, '--log-failed'], { cwd: repoDir, env: cleanGitEnv(), encoding: 'utf8', timeout: 30_000 });
          if (logRes.status === 0 && logRes.stdout) {
            const lines = logRes.stdout.trimEnd().split('\n');
            const focus = lines.filter((l) => l.includes('not ok ') || l.includes('Error:') || l.includes('AssertionError') || l.includes('##[error]'));
            failedLogExcerpt = (focus.length ? focus : lines).slice(-25).join('\n');
          }
        }
        const summary = failedRuns.map((r) => `${r.workflowName || r.name || r.databaseId}:${r.conclusion}${r.url ? ' (' + r.url + ')' : ''}`).join(', ');
        return fail('remote-ci-failed', 'Remote GitHub Actions CI failed after self-loop push', `${verifiedHead.slice(0, 10)}: ${summary}`,
          { failedRuns, ...(failedLogExcerpt ? { failedLogExcerpt } : {}), hint: `Remote CI failed (${summary}). Fix root cause, certify via admit + promote, and re-run self-loop push --wait-ci.` });
      }
      if (Date.now() - started >= settleMs && completed.length === runs.length) return { ok: true, ci: { waited: true, ghRepo, status: 'passed', runs } };
      if (Date.now() >= deadline) return fail('remote-ci-timeout', 'Timed out waiting for remote GitHub Actions CI after self-loop push', `${verifiedHead.slice(0, 10)} (${timeoutMs}ms)`, { runs, hint: `Timed out after ${timeoutMs}ms waiting for remote CI` });
    }
    await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(10, deadline - Date.now()))));
  }
}

async function pushVerified(repoDir, stateDir, flags, refs) {
  const ciTimeoutMs = msFlag(flags, 'ci-timeout-ms', 600_000), waitCi = Boolean(flags['wait-ci']);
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
        const res = (...args) => git(repoDir, ['rev-parse', '--verify', ...args, '--end-of-options', src || 'HEAD']).trim();
        object = res(); commitSha = gitSha(repoDir, object); fullName = res('--symbolic-full-name');
      } catch { return refusePush(flags, 'invalid-ref', { ref }); }
      if (commitSha !== verifiedHead && spawnSync('git', ['merge-base', '--is-ancestor', commitSha, verifiedHead], options).status !== 0) return refusePush(flags, 'unpromoted-commit', { ref, commitSha, verifiedHead });
      const target = dest ? (dest.startsWith('refs/') ? dest : (fullName.startsWith('refs/tags/') ? 'refs/tags/' : 'refs/heads/') + dest) : fullName;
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
    if (dryRun) ciField = { ci: { waited: false, skipped: 'dry-run' } };
    else {
      const ciRes = await waitRemoteCi(repoDir, stateDir, loadConfig(stateDir), { remote, verifiedHead, timeoutMs: ciTimeoutMs });
      if (!ciRes.ok) return refusePush(flags, ciRes.reason, ciRes.detail);
      ciField = { ci: ciRes.ci };
    }
  }
  const ciSuffix = ciField.ci?.waited ? ` | CI ${String(ciField.ci.status).toUpperCase()} (${ciField.ci.runs.length} run(s))` : '';
  emit(flags, { ok: true, pushed: !dryRun, ...publication, ...(dryRun && { dryRun, refs: resolvedRefs }), ...ciField },
    `${dryRun ? 'DRY RUN' : 'PUSHED'} ${refs.join(', ')} -> ${remote} (Verified Head ${verifiedHead.slice(0, 10)}${ciSuffix})`);
  return 0;
}

function resolveAuthoritativeWorkspace(cwd, flags, cmd) {
  if (flags.repo || flags.state) {
    const repoDir = path.resolve(flags.repo ?? cwd);
    return { repoDir, stateDir: path.resolve(flags.state ?? path.join(repoDir, DEFAULT_STATE_DIR_NAME)) };
  }
  if (cmd !== 'init' && cmd !== 'selfcheck') {
    for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
      const mPath = path.join(dir, manifestName);
      if (fs.existsSync(mPath)) {
        try {
          const m = JSON.parse(fs.readFileSync(mPath, 'utf8'));
          if (typeof m?.repoDir === 'string' && m.repoDir.trim() && typeof m?.stateDir === 'string' && m.stateDir.trim()) {
            return { repoDir: path.resolve(m.repoDir), stateDir: path.resolve(m.stateDir) };
          }
        } catch { /* fall through */ }
      }
      if (path.dirname(dir) === dir) break;
    }
    try {
      const res = spawnSync('git', ['rev-parse', '--show-toplevel', '--git-common-dir'], { cwd, encoding: 'utf8', env: cleanGitEnv() });
      if (res.status === 0) {
        const [top, common] = res.stdout.trim().split('\n').map((s) => s.trim()).filter(Boolean);
        const mainRepo = top && common && path.basename(path.resolve(cwd, common)) === '.git' ? path.dirname(path.resolve(cwd, common)) : null;
        if (mainRepo && mainRepo !== path.resolve(cwd, top) && fs.existsSync(path.join(mainRepo, DEFAULT_STATE_DIR_NAME, 'warp.sqlite'))) {
          return { repoDir: mainRepo, stateDir: path.join(mainRepo, DEFAULT_STATE_DIR_NAME) };
        }
      }
    } catch { /* not a linked worktree */ }
  }
  const repoDir = path.resolve(cwd);
  return { repoDir, stateDir: path.join(repoDir, DEFAULT_STATE_DIR_NAME) };
}

const taskCommands = new Set(['init', 'wave', 'matrix', 'dispatch', 'admit', 'promote', 'selfcheck', 'challenge']);
export async function runCli(argv = process.argv.slice(2)) {
  const { positional, flags } = parseArgs(argv);
  const cmd = positional[0] ?? 'status', sub = positional[1];
  if (cmd === 'push' && argv.some((a) => a.startsWith('+') || ['-f', '--force', '--force-with-lease'].includes(a.split('=')[0]))) return refusePush(flags, 'force-push-forbidden');
  const helpFor = cmd === 'help' ? sub : flags.help ? positional[0] : null;
  if (helpFor && VALID_COMMAND_SET.has(helpFor) && helpFor !== 'help') { console.log(renderCommandHelp(helpFor)); return 0; }
  if (cmd === 'help' || flags.help) {
    console.log([`${BANNER} — Deterministic Oracle & Incremental Behavioral Claim Engine`,
      'Commands (`self-loop` or `warp`); `self-loop <command> --help` lists every flag:',
      ...CLI_COMMANDS.map((c) => `  ${c.usage.padEnd(76)} ${c.summary}`)].join('\n'));
    return 0;
  }
  if (!VALID_COMMAND_SET.has(cmd)) {
    const msg = `Unknown command: ${cmd}. Run 'self-loop help' for available commands.`;
    if (flags.json) console.log(JSON.stringify({ ok: false, error: msg }, null, 2)); else console.error(msg);
    return 1;
  }
  const unknown = unknownFlags(cmd, flags);
  if (unknown.length) {
    const msg = `Unknown flag for '${cmd}': ${unknown.join(', ')}. Run 'self-loop ${cmd} --help'.`;
    if (flags.json) console.log(JSON.stringify({ ok: false, error: msg }, null, 2)); else console.error(msg);
    return 2;
  }
  const { repoDir, stateDir } = resolveAuthoritativeWorkspace(process.cwd(), flags, cmd);
  if (cmd === 'sweep') {
    const result = await sweepTasks(taskScope(repoDir), { dryRun: Boolean(flags['dry-run']), inspect: true });
    emit(flags, result, !result.supported ? 'SWEEP SKIPPED (requires readable Linux /proc and checkout)'
      : `SWEEP${result.dryRun ? ' PREVIEW' : ''} candidates=${result.candidates} signaled=${result.signaled} survivors=${result.survivors} report-only=${result.reportOnly.map((r) => r.pid)}`);
    return result.survivors.length ? 1 : 0;
  }
  const execute = () => runCommand({ positional, cmd, sub, flags, repoDir, stateDir });
  const scope = isMain && taskCommands.has(cmd) && taskScope(repoDir);
  if (!scope) return execute();
  const sweep = async (finishing) => {
    const r = await sweepTasks(scope, { finishing });
    if (r.candidates.length) console.error(`[sweep ${finishing ? 'after' : 'before'}] signaled=${r.signaled} survivors=${r.survivors}`);
  };
  await sweep(false);
  process.env.SELF_LOOP_TASK = scope.marker;
  try { return await execute(); } finally { delete process.env.SELF_LOOP_TASK; await sweep(true); }
}

async function runCommand({ positional, cmd, sub, flags, repoDir, stateDir }) {
  if (cmd === 'push') return pushVerified(repoDir, stateDir, flags, positional.slice(1).concat(flags['--'] ?? []));
  if (cmd === 'hook') return preToolHook(sub, flags.harness ?? 'auto');
  if (cmd === 'selfcheck') {
    const out = await runSelfcheck({ repoDir, stateDir, flags, openStore, loadConfig });
    emit(flags, out.payload, out.text);
    return out.code;
  }
  if (cmd === 'check') {
    if (flags['sync-docs']) {
      const res = syncGeneratedDocs(repoDir, { checkOnly: false });
      const msg = res.ok ? 'WARP DOCS: IN SYNC' : `WARP DOCS SYNCED: ${res.updatedFiles.join(', ')}`;
      if (!flags.strict && !flags.context && !flags.base && !flags.commit) { emit(flags, res, msg); return 0; }
      if (!flags.json) console.log(msg);
    }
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
        const baseGraph = graphMod.scanCommitGraph(repoDir, baseSha);
        ratchet = graphMod.diffArchitectureRatchet(baseGraph, headGraph, { renames: graphMod.detectGitRenames(repoDir, baseSha, headCommitSha ?? gitSha(repoDir, 'HEAD')), layerRules, strict });
        lv = { ok: !ratchet.violations.length, violations: ratchet.violations, coveredEdges: ratchet.coveredEdges, totalEdges: ratchet.totalEdges };
        const bd = graphMod.analyzeDomainArchitecture(repoDir, { graph: baseGraph, commitSha: baseSha });
        if (bd.configured) baseDomains = bd;
      } catch { lv = graphMod.checkLayerViolations(headGraph, layerRules); }
    } else lv = graphMod.checkLayerViolations(headGraph, layerRules);
    const domains = graphMod.analyzeDomainArchitecture(repoDir, { graph: headGraph, commitSha: headCommitSha });
    const scc = graphMod.findStronglyConnectedComponents(headGraph);
    const docsRes = flags.docs ? syncGeneratedDocs(repoDir, { checkOnly: true }) : null;
    const context = flags.context ? scanContextHygiene(repoDir) : null;
    let agnostic;
    try { agnostic = scanObjectAgnosticism(repoDir, { stateDir, commitSha: headCommitSha, baseSha }); } catch { agnostic = scanObjectAgnosticism(repoDir, { stateDir, commitSha: headCommitSha }); }
    const vacuous = Boolean(lv.vacuous || (Object.keys(layerRules).length > 0 && lv.coveredEdges === 0 && lv.totalEdges > 0));
    const findings = [
      ...lv.violations,
      ...(strict && vacuous && Object.keys(layerRules).length > 0 ? [{ from: '.', to: '.', kind: 'vacuous-layer-check', fixHint: 'Layer rules matched zero edges; check layer rules in .warp/config.json.' }] : []),
      ...(strict && domains.configured && domains.deepImports > (baseDomains?.deepImports ?? Infinity) ? domains.deepImportEdges.map((e) => ({ from: e.from, to: e.to, kind: 'domain-deep-import-growth', fixHint: `Domain ${e.domain} deep imports grew (${baseDomains.deepImports} -> ${domains.deepImports}); import via domain entry.` })) : []),
      ...(domains.forbiddenDepEdges ?? []).map((e) => ({ from: e.from, to: e.to, kind: 'domain-dep-violation', fixHint: `Domain ${e.fromDomain} may not depend on ${e.toDomain} (${e.kind} edge); update domains.json allowDeps or invert the dependency.` })),
      ...(domains.manifestCycles ?? []).map((cycle) => ({ from: cycle[0], to: cycle.at(-1), kind: 'manifest-cycle', fixHint: `Workspace crate cycle detected in Cargo.toml: ${cycle.join(' -> ')} -> ${cycle[0]}.` })),
      ...(strict && ratchet ? ratchet.grownCycleModules.map((g) => ({ from: g.file, to: g.file, kind: 'cycle-growth', fixHint: `Cycle size for ${g.file} grew (${g.baseCycleSize} -> ${g.headCycleSize}); break the new cycle edge.` })) : []),
      ...(docsRes && !docsRes.ok ? docsRes.driftedFiles.map((f) => ({ from: f, to: f, kind: 'doc-drift', fixHint: `Run 'self-loop check --sync-docs' to update generated blocks in ${f}.` })) : []),
      ...(context && !context.ok ? context.issues.map((i) => ({ from: `${i.file}:${i.line}`, to: i.kind, kind: `context-${i.kind}`, fixHint: i.detail })) : []),
      ...(strict ? agnostic.regressions.map((r) => ({ from: r.sites[0], to: `${r.kind}:${r.term}`, kind: 'object-coupling', fixHint: `${r.kind} "${r.term}" grew ${r.base} -> ${r.head} (${r.sites.slice(0, 4).join(', ')}${r.sites.length > 4 ? ` +${r.sites.length - 4}` : ''}); move it to config (agnosticPolicy.allowPaths) or read it from data.` })) : []),
    ];
    const ok = findings.length === 0 && (!context || context.ok), advisories = agnostic.notice ? [`AGNOSTIC POLICY: ${agnostic.notice}`] : [];
    emit(flags, {
      ok, findings, coveredEdges: lv.coveredEdges, totalEdges: lv.totalEdges, cycles: scc.cycleComponents.length, domains,
      ...(ratchet ? { grownCycleModules: ratchet.grownCycleModules, newCycleEdges: ratchet.newCycleEdges, removedExports: ratchet.removedExports } : {}),
      ...(docsRes ? { docsInSync: docsRes.ok, driftedDocs: docsRes.driftedFiles } : {}), ...(context ? { context } : {}),
      agnosticPolicy: agnostic.state, advisories, ...(agnostic.configured ? { agnostic: { hits: agnostic.hits.length, baseHits: agnostic.baseHits, regressions: agnostic.regressions } } : {}),
    }, [ok ? 'WARP CHECK: CLEAN' : `WARP CHECK FAILED:\n${findings.map((f) => `  ${f.from} -> ${f.to}: ${f.fixHint}`).join('\n')}`, ...advisories].join('\n'));
    return ok ? 0 : 1;
  }
  if (cmd === 'feedback' && sub !== 'promote-claim') {
    const cfg = loadConfig(stateDir), dir = strFlag(flags, 'dir') || null;
    try {
      if (sub === 'report') {
        const kind = strFlag(flags, 'kind'), title = strFlag(flags, 'title');
        if (!kind || !title) throw new Error('feedback report requires --kind <k> --title "<t>"');
        let item = recordFeedbackEvent({ repoDir, stateDir, cfg, dir, kind, operation: strFlag(flags, 'operation'), reason: strFlag(flags, 'reason'), title, summary: typeof flags.summary === 'string' ? flags.summary : '' });
        let upstreamIssueUrl = item.upstreamIssueUrl ?? null, published = false, publishError = null;
        if (flags['publish-gh']) {
          const ghRepo = strFlag(flags, 'gh-repo');
          if (!ghRepo) throw new Error('feedback report --publish-gh requires --gh-repo <owner/repo>');
          const body = [item.summary, item.operation ? `Operation: ${item.operation}` : '', item.reason ? `Reason: ${item.reason}` : ''].filter(Boolean).join('\n\n') || item.title;
          const res = spawnSync('gh', ['issue', 'create', '-R', ghRepo, '--title', item.title, '--body', body], { encoding: 'utf8' });
          if (res.status === 0) {
            upstreamIssueUrl = String(res.stdout ?? '').trim().split('\n').pop()?.trim() || null;
            published = Boolean(upstreamIssueUrl);
            if (upstreamIssueUrl) item = updateFeedbackEvent({ stateDir, cfg, dir, id: item.id, patch: { upstreamIssueUrl } }) ?? item;
          } else publishError = String(res.stderr || res.error?.message || `gh exited with status ${res.status}`).trim();
        }
        emit(flags, { ok: true, ...(flags['publish-gh'] ? { published, ...(publishError ? { publishError } : {}) } : {}), item },
          `FEEDBACK ${item.id} (${item.kind}, ${item.status}, x${item.occurrences}): ${item.title}${upstreamIssueUrl ? ` -> ${upstreamIssueUrl}` : ''}`);
        return 0;
      }
      if (sub === 'resolve') {
        const id = strFlag(flags, 'id');
        if (!id) throw new Error('feedback resolve requires --id <fb-id>');
        const item = updateFeedbackEvent({ stateDir, cfg, dir, id, patch: { status: 'resolved', ...(flags.note !== undefined ? { note: String(flags.note) } : {}) } });
        if (!item) { emit(flags, { ok: false, error: `Unknown feedback item: ${id}` }, `Unknown feedback item: ${id}`); return 1; }
        emit(flags, { ok: true, item }, `RESOLVED ${item.id}: ${item.title}`);
        return 0;
      }
      if (sub === 'list' || !sub) {
        const items = listFeedbackEvents({ stateDir, cfg, dir, status: strFlag(flags, 'status') || 'all' });
        emit(flags, { count: items.length, items }, !items.length ? 'FEEDBACK INBOX: empty'
          : items.map((e) => `${e.id} [${e.status}] (${e.kind} x${e.occurrences}${e.recurrencesAfterFix ? ` recur:${e.recurrencesAfterFix}` : ''}) ${e.title}`).join('\n'));
        return 0;
      }
      throw new Error(`Unknown feedback subcommand: ${sub} (expected report | list | promote-claim | resolve)`);
    } catch (err) {
      if (err instanceof RangeError) { emit(flags, { ok: false, error: err.message }, err.message); return 1; }
      throw err;
    }
  }
  ensureGitExclude(repoDir);
  const store = openStore(stateDir), cfg = loadConfig(stateDir);
  function registerOrAmendClaim(claimInput, claimFlags) {
    const id = claimInput.id, isFix = Boolean(claimInput.fix), allowAmend = Boolean(claimFlags['allow-amend']), existing = store.getClaim(id);
    if (existing && ['LANDED', 'QUARANTINE', 'RETIRED'].includes(existing.state) && !allowAmend) throw new Error(`Cannot rewind terminal claim ${id} from ${existing.state} without --allow-amend`);
    const reads = listFlag(claimInput.reads ?? claimFlags.reads);
    const claim = {
      id, title: claimInput.title ?? claimFlags.title ?? id, scope: claimInput.scope ?? listFlag(claimFlags.scope),
      writeScope: claimInput.writeScope ?? listFlag(claimFlags['write-scope']), after: claimInput.after ?? listFlag(claimFlags.after ?? claimFlags['depends-on']),
      risk: claimInput.risk ?? (claimFlags.risk ? Number(claimFlags.risk) : 0.2),
      allowOracleUpdate: Boolean(claimInput.allowOracleUpdate ?? claimFlags['allow-oracle-update']),
      allowContractUpdate: Boolean(claimInput.allowContractUpdate ?? claimFlags['allow-contract-update']),
      contracts: claimInput.contracts ?? claimContracts(store, claimFlags), ...cleanupFields(repoDir, claimFlags),
      ...(existing && !allowAmend ? { state: existing.state, repairBudgetRemaining: existing.repairBudgetRemaining, tokensUsed: existing.tokensUsed, handoffsUsed: existing.handoffsUsed, provisionalAt: existing.provisionalAt, lastFailureSummary: existing.lastFailureSummary, lastWitnessPath: existing.lastWitnessPath } : {}),
      ...(allowAmend && existing?.repairBudgetRemaining < 1 ? { repairBudgetRemaining: existing.repairBudgetRemaining } : {}),
    };
    const refused = registrationRefusal([{ ...claim, title: claimInput.rawTitle, allowCrossDomain: claimFlags['allow-cross-domain'] }], pendingRetirementFiles(store, repoDir), repoDir);
    if (refused) throw refused;
    const probeId = claimFlags['probe-id'] ?? 'P-' + id;
    const requiredProbeIds = [...(claimInput.requiredProbeIds ?? (isFix ? [probeId] : listFlag(claimFlags.probes)))];
    if (isFix && claimFlags['holdout-probe']) requiredProbeIds.push(probeId + '-holdout');
    const c = store.tx(() => {
      const goalDecisionIds = [...(claimInput.goalDecisionIds ?? listFlag(claimFlags.decisions ?? claimFlags.decision))];
      requiredProbeIds.push(...decisionProbes(store, goalDecisionIds));
      if (isFix) {
        const pin = claimFlags['pin-oracle'] ? (claimFlags['pin-sha'] ? gitSha(repoDir, claimFlags['pin-sha']) : (store.getFrontier().verifiedHead ?? gitSha(repoDir))) : null;
        const pure = claimFlags.pure !== 'false' && claimFlags.pure !== false;
        const shareable = claimFlags.shareable !== undefined ? (claimFlags.shareable !== 'false' && Boolean(claimFlags.shareable)) : pure;
        const common = { surface: claimFlags.surface ?? 'cli', reads, pure, shareable, exclusive: Boolean(claimFlags.exclusive), tier: probeTier(claimFlags), ...probeEnv(claimFlags, cfg) };
        store.putProbe({ ...common, id: probeId, command: claimFlags.probe, holdout: false, pinnedOracleSha: pin, pinnedPaths: claimFlags['pin-paths'] ? listFlag(claimFlags['pin-paths']) : (pin ? reads : []) });
        if (claimFlags['holdout-probe']) store.putProbe({ ...common, id: probeId + '-holdout', command: claimFlags['holdout-probe'], holdout: true });
      }
      if (claim.allowOracleUpdate && requiredProbeIds.some((pid) => store.getProbe(pid)?.ratchet) && !goalDecisionIds.some((d) => store.getDecision(d)?.tier === 'owner_directive')) {
        throw refusal('unverified-oracle-update', `${id} may update the oracle of a ratchet probe only when --decisions cites an owner_directive card`);
      }
      return store.putClaim({ ...claim, goalDecisionIds, requiredProbeIds }, { allowAmend });
    });
    reapTickets(store, repoDir, stateDir, { refreshClaimId: c.id });
    return { claim: c, requiredProbeIds };
  }
  try {
    if (cmd === 'init') {
      const probeCfg = { gitRefs: ['refs/tags/*'], ...cfg.probe };
      if (flags['timeout-ms'] !== undefined) probeCfg.timeoutMs = msFlag(flags, 'timeout-ms');
      if (flags['git-refs'] !== undefined) probeCfg.gitRefs = listFlag(flags['git-refs']);
      const agnosticPolicy = cfg.agnosticPolicy ?? { forbiddenLiterals: [], forbiddenKeyPrefixes: [], forbiddenRoleEnums: [], allowPaths: readAgnosticPolicy(stateDir).allowPaths };
      fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({ ...cfg, maxConcurrency: Number(flags.concurrency ?? cfg.maxConcurrency ?? 6), probe: probeCfg, agnosticPolicy }, null, 2) + '\n', 'utf8');
      try { const head = gitSha(repoDir, 'HEAD'), front = store.getFrontier(); if (!front.verifiedHead) store.setVerifiedHead(head, null); if (!front.candidateHead) store.setCandidateHead(head, null); } catch {}
      emit(flags, { ok: true, repoDir, stateDir, frontier: store.statusSnapshot().frontier }, `Initialized ${BANNER} at ${stateDir}`);
      return 0;
    }
    if (cmd === 'intent') {
      if (sub === 'add') {
        const d = ingestOwnerDirective(store, {
          id: flags.id ?? `D-${Date.now()}`, wordId: flags.word ?? 'W-owner', rawText: flags.text, kind: flags.kind ?? 'goal',
          scope: flags.scope ? String(flags.scope).split(',') : ['*'], probeIds: listFlag(flags.probes ?? flags.probe),
          denyWrites: flags['deny-writes'] ? String(flags['deny-writes']).split(',') : [], supersedes: strFlag(flags, 'supersedes') || null,
          explicitWord: Boolean(flags.word),
        });
        syncNorthStarFile(store, stateDir);
        emit(flags, d, `Recorded Decision ${d.id}`);
        return 0;
      }
      if (sub === 'audit') {
        const decisions = store.listDecisions();
        const files = { trackedFiles: git(repoDir, ['ls-files', '-z']).split('\0').filter(Boolean) };
        const witnesses = Object.fromEntries(classifyWitnesses(decisions, (id) => store.getProbe(id), files));
        const integrity = verifyDecisionLedgerIntegrity(store);
        const gaps = Object.keys(witnesses).filter((id) => !witnesses[id].probes.length && !witnesses[id].fences.length);
        emit(flags, { ok: integrity.ok, integrity, witnesses, gaps }, [
          `INTENT AUDIT: ${integrity.ok ? 'OK' : 'INTEGRITY FAILED'} (${decisions.length} decision(s), ${gaps.length} gap(s))`,
          ...gaps.map((id) => `  GAP: ${id} (0 probes, 0 fences)`),
        ].join('\n'));
        return integrity.ok ? 0 : 1;
      }
      if (sub && sub !== 'show') throw new Error(`Unknown intent subcommand: ${sub} (expected add | show | audit)`);
      syncNorthStarFile(store, stateDir);
      console.log(renderNorthStar(store.listDecisions(), { probeLookup: (id) => store.getProbe(id) }));
      return 0;
    }
    if (cmd === 'contract') {
      const front = store.getFrontier(), at = () => gitSha(repoDir, flags.commit ?? front.candidateHead ?? front.verifiedHead ?? 'HEAD');
      if (sub === 'freeze') {
        const prior = flags.id && flags.id !== true ? store.getContract(String(flags.id)) : null;
        const owns = flags.owns ? listFlag(flags.owns) : (prior?.owns ?? []);
        if (!flags.id || flags.id === true || !owns.length) throw new Error('contract freeze requires --id <C> --owns <f,..>');
        const commitSha = at(), rawSurf = graphMod.extractCommitContractSurface(repoDir, commitSha, owns);
        const includeSignatures = flags['no-signatures'] ? false : Boolean(flags.signatures || Object.keys(rawSurf.exports).some((f) => f.endsWith('.rs')));
        const surf = includeSignatures ? graphMod.extractCommitContractSurface(repoDir, commitSha, owns, { includeSignatures: true }) : rawSurf;
        const c = store.putContract({ ...prior, id: String(flags.id), owns, exports: surf.flatExports, surfaceExports: surf.exports, hash: surf.hash, ...(includeSignatures ? { surfaceSignatures: surf.signatures } : {}), depends: flags.depends ? listFlag(flags.depends) : (prior?.depends ?? []), frozen: !flags.unfrozen, pinnedSha: commitSha });
        const attention = surf.flatExports.length ? [] : [`no exported symbol under ${owns.join(', ')} at ${commitSha.slice(0, 10)}: the pinned surface is empty, so only a claim with --allow-contract-update can add to it`];
        emit(flags, { ...c, attention }, [`${c.frozen ? 'FROZE' : 'PINNED (unfrozen)'} ${c.id} @ ${commitSha.slice(0, 10)}: ${c.exports.length} export(s) in ${Object.keys(surf.exports).length} file(s) [${c.hash.slice(0, 12)}]`, ...attention.map((l) => `  ATTENTION: ${l}`)].join('\n'));
        return 0;
      }
      if (sub === 'verify') {
        const only = flags.id && flags.id !== true ? store.getContract(String(flags.id)) : null;
        if (flags.id && !only) throw new Error(`Unknown contract: ${flags.id}`);
        const commitSha = at(), contracts = (only ? [only] : store.listContracts()).map((c) => trainMod.contractDrift(repoDir, c, commitSha));
        const drifted = contracts.filter((c) => c.frozen && c.drifted), ok = !drifted.length;
        emit(flags, { ok, commitSha, checked: contracts.length, driftedIds: drifted.map((c) => c.contractId), contracts },
          ok ? `CONTRACTS VERIFIED @ ${commitSha.slice(0, 10)}: ${contracts.filter((c) => c.frozen).length} frozen surface(s) intact`
            : [`CONTRACT DRIFT @ ${commitSha.slice(0, 10)}:`, ...drifted.map((c) => `  ${describeContractDrift(c)}`)].join('\n'));
        return ok ? 0 : 1;
      }
      if (sub !== undefined && sub !== 'list') throw new Error(`Expected contract freeze, verify or list, got: ${sub}`);
      const contracts = store.listContracts();
      emit(flags, { count: contracts.length, contracts }, !contracts.length ? 'CONTRACTS: none frozen'
        : contracts.map((c) => `${c.id}  ${c.frozen !== false ? 'frozen  ' : 'unfrozen'}  @ ${(c.pinnedSha ?? '-').slice(0, 10)}  ${c.owns.join(',')}  (${c.exports.length} export(s)${c.depends.length ? `, depends ${c.depends.join(',')}` : ''})`).join('\n'));
      return 0;
    }
    if (cmd === 'retire') {
      const patterns = listFlag(flags.files);
      const files = patterns.length ? trackedFiles(repoDir, tipRef(store.getFrontier())).filter((f) => patterns.some((p) => scopeCovers(p, f))).sort() : [];
      const rec = store.retireClaimsAndProbes({ id: flags.id, wordId: flags.word ?? null, claimIds: listFlag(flags.claims), probeIds: listFlag(flags.probes), files, sealed: Boolean(flags.word) });
      syncNorthStarFile(store, stateDir);
      const out = { ...rec, ...(typeof flags.text === 'string' ? { text: flags.text } : {}) };
      emit(flags, out, `RETIRED ${rec.id}: ${rec.claimIds.length} claim(s), ${rec.probeIds.length} probe(s), ${files.length} file(s) owed`);
      return 0;
    }
    if (cmd === 'probe' && sub === 'add') {
      const pure = flags.pure !== 'false' && flags.pure !== false;
      const shareable = flags.shareable !== undefined ? (flags.shareable !== 'false' && Boolean(flags.shareable)) : pure;
      const next = { id: flags.id, surface: flags.surface ?? 'cli', command: flags.cmd, reads: flags.reads ? String(flags.reads).split(',') : [],
        pure, shareable, exclusive: Boolean(flags.exclusive), holdout: Boolean(flags.holdout),
        pinnedOracleSha: flags['pin-sha'] ? gitSha(repoDir, flags['pin-sha']) : null, pinnedPaths: flags['pin-paths'] ? String(flags['pin-paths']).split(',') : [], tier: probeTier(flags), ...probeEnv(flags, cfg) };
      if (flags.supersedes) {
        const res = store.supersedeProbe({ oldId: String(flags.supersedes), newProbe: next, wordId: flags.word ?? null });
        syncNorthStarFile(store, stateDir);
        emit(flags, res.newProbe, `Registered Probe ${res.newProbe.id} (supersedes ${flags.supersedes})`);
        return 0;
      }
      const oracle = (p) => JSON.stringify(['command', 'cwd', 'reads', 'pinnedOracleSha', 'pinnedPaths', 'ratchet', 'holdout', 'surface'].map((k) => p?.[k] ?? null));
      const p = store.tx(() => {
        const before = store.getProbe(next.id), stored = store.putProbe(next);
        if (before && oracle(before) !== oracle(stored) && store.isProbeBound(next.id, { includeProven: true }).bound) throw refusal('probe-immutable', `probe ${next.id} is bound and cannot be rewritten in place; use --supersedes ${next.id} with a new --id`);
        return stored;
      });
      emit(flags, p, `Registered Probe ${p.id}`);
      return 0;
    }
    if (cmd === 'fix' || (cmd === 'claim' && sub === 'add')) {
      const fix = cmd === 'fix', { claim: c, requiredProbeIds } = registerOrAmendClaim({ id: fix ? String(flags.id) : flags.id, fix, rawTitle: flags.title }, flags);
      emit(flags, fix ? { claim: c, requiredProbeIds } : c, `Registered Claim ${c.id}${fix ? ' with probe(s) ' + requiredProbeIds.join(', ') : ''}`);
      return 0;
    }
    if (cmd === 'matrix') {
      const { protectedClaimIds } = reapTickets(store, repoDir, stateDir);
      const baseSha = flags.base ? gitSha(repoDir, flags.base) : (store.getFrontier().candidateHead ?? gitSha(repoDir, 'HEAD'));
      const open = store.listClaims().filter((c) => ['OPEN', 'ARMED'].includes(c.state));
      const res = await clusterMod.buildFailureMatrix({ store, repoDir, baseSha, claims: open, jobs: flags.jobs, evaluateProbeFn: evaluateProbe, protectedClaimIds });
      for (const c of open) if (store.getClaim(c.id)?.state === 'OPEN') store.transitionClaim(c.id, 'ARMED');
      emit(flags, res, `Failure Matrix @ ${baseSha.slice(0, 10)}: ${res.alreadySatisfiedClaimIds.length} MOOT (already green), ${res.clusters.length} root-cause cluster(s) from ${open.length} ticket(s)`);
      return 0;
    }
    if (cmd === 'pack') {
      const claim = store.getClaim(flags.claim);
      if (!claim) throw new Error(`Unknown claim: ${flags.claim}`);
      const role = flags.role === undefined || flags.role === true ? 'builder' : String(flags.role).trim().toLowerCase();
      if (!['builder', 'prober', 'reviewer'].includes(role)) throw new Error(`Invalid --role: ${flags.role} (expected builder, prober or reviewer)`);
      const front = store.getFrontier();
      let commitSha, baseSha;
      if (role === 'reviewer') {
        commitSha = flags.commit ? gitSha(repoDir, flags.commit) : (front.candidateHead ?? gitSha(repoDir, 'HEAD'));
        const matched = store.listChangesForClaim(claim.id).findLast((ch) => ch.headCommit === commitSha) ?? null;
        baseSha = resolveReviewBase(repoDir, commitSha, { explicitBase: flags.base ? gitSha(repoDir, flags.base) : null, changeBase: matched?.baseCommit ?? null, verifiedHead: front.verifiedHead ?? null }) ?? undefined;
      } else {
        baseSha = flags.base ? gitSha(repoDir, flags.base) : (front.candidateHead ?? front.verifiedHead ?? undefined);
        if (!baseSha) try { baseSha = gitSha(repoDir, 'HEAD'); } catch { baseSha = undefined; }
        commitSha = flags.worktree ? null : baseSha;
      }
      const packOptions = { preferWorktree: Boolean(flags.worktree), decisionPage: flags.page ? Number(flags.page) : 0, ...(role === 'reviewer' ? { commitSha, diffBase: baseSha, agnosticNotice: readAgnosticPolicy(stateDir).notice } : {}) };
      const pack = packMod.compileContextPack({
        store, repoDir, claim, role, tokenBudget: flags.budget ? Number(flags.budget) : (role === 'reviewer' ? 8000 : 3000), baseSha,
        options: role === 'reviewer' ? packOptions : { ...packOptions, seamLines: seamLinesFor(repoDir, claim, commitSha), fixtureLines: discoverTestFixtures(repoDir, claim.scope ?? [], { commitSha, stateDir }) },
      });
      if (flags.manifest && role !== 'reviewer') packMod.writeSelfcheckManifest(repoDir, { claim, visibleProbes: pack.visibleProbes, stateDir, filename: flags.manifest === true ? manifestName : flags.manifest });
      emit(flags, pack, `${pack.stablePrefix}\n---\n${pack.dynamicTask}`);
      return 0;
    }
    if (cmd === 'wave') {
      const plan = JSON.parse(fs.readFileSync(path.resolve(String(flags.file)), 'utf8'));
      const kebab = (k) => k.replace(/[A-Z]/g, (ch) => '-' + ch.toLowerCase());
      const argv = (e) => Object.entries(e).flatMap(([k, v]) => (v === false || v == null || (Array.isArray(v) && !v.length) ? [] : v === true ? ['--' + kebab(k)] : ['--' + kebab(k), Array.isArray(v) ? v.join(',') : String(v)]));
      for (const entries of [plan.claims ?? plan.steps, plan.probes, plan.contracts, plan.decisions]) if (entries?.some((c) => 'repo' in c || 'state' in c)) throw Error('wave entries cannot redirect the repository or state');
      const defaults = Object.fromEntries(Object.keys(CLEANUP_FLAGS).map(flagName).filter((k) => k in flags).map((k) => [k, flags[k]]));
      const claims = (plan.claims ?? plan.steps ?? []).map((c) => {
        const copy = { ...c };
        if (plan.allowCrossDomain || flags['allow-cross-domain']) copy.allowCrossDomain = true;
        if (String(c.title ?? '').trim() === String(c.id)) delete copy.title;
        for (const [k, v] of Object.entries(defaults)) if (!Object.keys(c).some((ck) => kebab(ck) === k)) copy[k] = v;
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
      const norm = new Map(claims.map((c) => [c.id, { ...c, ...cleanupFields(repoDir, parseArgs(argv(c)).flags), scope: listFlag(c.scope), writeScope: listFlag(c.writeScope ?? c['write-scope']), allowContractUpdate: Boolean(c.allowContractUpdate ?? c['allow-contract-update']) }]));
      const waveRefused = registrationRefusal([...norm.values()], wavePending, repoDir);
      if (waveRefused) throw waveRefused;
      const waveHead = () => { const f = store.getFrontier(); return f.candidateHead ?? f.verifiedHead ?? gitSha(repoDir, 'HEAD'); };
      let coneGraph = null;
      if (!flags['allow-overlap'] && !plan.allowOverlap) {
        const collisions = levels.filter((ids) => ids.length >= 2).flatMap((ids) => graphMod.detectDispatchCollisions(ids.map((id) => norm.get(id)), { graph: (coneGraph ??= graphMod.scanCommitGraph(repoDir, waveHead())), ignoreDefaultWildcard: true }).collisions);
        if (collisions.length) {
          const hint = collisions.map((c) => `${c.claimA} x ${c.claimB} on ${c.sharedPaths.join(', ')}`).join('; ') + ': add "after" to serialize colliding claims';
          if (flags.json) console.log(JSON.stringify({ ok: false, reason: 'wave-write-collision', collisions, hint }, null, 2)); else console.error(`WAVE REFUSED (wave-write-collision): ${hint}`);
          return 1;
        }
      }
      const decisions = [...(plan.decisions ?? [])];
      if (plan.denyWrites && !decisions.some((d) => d.id === 'D-WAVE-FENCE')) {
        decisions.unshift({ id: 'D-WAVE-FENCE', kind: 'non-goal', word: plan.word ?? 'W-wave', denyWrites: plan.denyWrites, text: `Wave write fence: do not write ${Array.isArray(plan.denyWrites) ? plan.denyWrites.join(', ') : plan.denyWrites}` });
      }
      if (plan.probe) fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({ ...cfg, probe: { ...cfg.probe, ...plan.probe } }, null, 2) + '\n');
      const say = console.log;
      console.log = () => {};
      retirementCarried = wavePending.length > 0;
      try {
        for (const [subCmd, items] of [['probe', plan.probes ?? []], ['intent', decisions], ['contract', plan.contracts ?? []], ['fix', claims]]) {
          const prefix = subCmd === 'fix' ? ['fix'] : [subCmd, subCmd === 'contract' ? 'freeze' : 'add'];
          for (const item of items) if (await runCli([...prefix, '--repo', repoDir, '--state', stateDir, ...argv(item)]) !== 0) throw new Error(`wave: ${subCmd} ${item.id} was refused`);
        }
      } finally { console.log = say; retirementCarried = false; }
      fs.mkdirSync(path.join(stateDir, 'dispatch'), { recursive: true });
      fs.writeFileSync(path.join(stateDir, 'dispatch', 'wave.json'), JSON.stringify({ wave: claims.map((c) => c.id) }));
      const next = (levels[0] ?? []).map((id) => `self-loop dispatch --claim ${id}`), width = graphMod.analyzeWorkGraphWidth(store.listClaims(), store.listContracts());
      const maxParallelWidth = Math.max(0, ...width.levels.map((ids) => (ids.length < 2 ? ids.length : graphMod.detectDispatchCollisions(ids.map((id) => store.getClaim(id)).filter(Boolean), { graph: (coneGraph ??= graphMod.scanCommitGraph(repoDir, waveHead())), ignoreDefaultWildcard: true }).conflictFreeMaxWidth)));
      const out = { levels, next, contracts: (plan.contracts ?? []).map((c) => c.id), maxParallelWidth, serialBottlenecks: width.serialBottlenecks };
      emit(flags, out, [`WAVE: ${claims.length} claim(s) in ${levels.length} level(s), max width ${out.maxParallelWidth}${out.contracts.length ? `, ${out.contracts.length} contract(s) frozen` : ''}`,
        ...levels.map((ids, i) => `  ${i + 1}. ${ids.join(' | ')}`), ...next.map((l) => `  next: ${l}`),
        ...width.serialBottlenecks.map((b) => `  WIDEN: ${b.claimId} holds back ${b.dependentsCount} claim(s); freeze its surface under "contracts" to build them in parallel`)].join('\n'));
      return 0;
    }
    if (cmd === 'dispatch' || cmd === 'admit') {
      const claimIds = [...new Set(listFlag(flags.claims ?? flags.claim))];
      const batch = flags.claims !== undefined || flags.ready === true || claimIds.length > 1;
      if ([flags.claim, flags.claims, flags.ready].filter((v) => v !== undefined).length !== 1 || (!flags.ready && !claimIds.length) || (!batch && claimIds.length !== 1) || (batch && (flags.commit || flags.base || flags['change-id']))) {
        throw refusal('invalid-selection', 'Select --claim <id>, --claims <ids> or --ready. Explicit commits and change IDs require --claim.');
      }
      const request = { store, repoDir, stateDir, flags, cfg, claimIds, batch };
      if (cmd === 'dispatch') {
        const out = dispatchClaims({ ...request, maxInFlight: positiveInteger(flags['max-concurrency'] ?? cfg.maxConcurrency ?? 4, 'max-concurrency') });
        emit(flags, out, out.dispatched === false ? `DISPATCH REFUSED (${out.reason}): ${out.hint}`
          : batch ? out.handoff || 'No ready workers' : [`DISPATCHED ${out.claimId}`, `  worktree: ${out.worktree}`, `  pack    : ${out.packFile}`, out.handoff, ...out.attention.map((l) => '  ATTENTION: ' + l)].join('\n'));
        return out.dispatched === false ? 1 : 0;
      }
      const out = await admitClaims(request), lines = out.entropy ? [entropyLine(out.entropy), ...alarmLines(out.alarms)] : [], ok = batch ? out.ok : out.admitted;
      if (flags.json) console.log(JSON.stringify(out, null, 2));
      else if (batch) console.log(['ADMITTED ' + out.admittedClaimIds.join(', '), ...out.rejected.map((r) => `${r.claimId} ${r.reason}`), ...out.deferredRebaseClaimIds.map((id) => `${id} needs rebase`), out.reason, ...out.attention].filter(Boolean).join('\n'));
      else if (!ok) console.error([`ADMIT REFUSED (${out.reason}): ${out.hint ?? out.state}`, ...lines].join('\n'));
      else console.log([`ADMITTED ${flags.claim} -> Candidate ${out.newCandidateHead.slice(0, 10)} (zeroRetest=${out.zeroRetest}, collateralSaved=${out.collateralSaved.length})`, ...lines, ...out.clusterRefuted.map((id) => '  NOT FIXED BY THIS CHANGE (left the cluster, dispatch it): ' + id), ...out.attention.map((l) => '  ATTENTION: ' + l)].join('\n'));
      return ok ? 0 : 1;
    }
    if (cmd === 'challenge') {
      const candidateSha = gitSha(repoDir, flags.commit ?? 'HEAD');
      const matched = flags.claim ? store.listChangesForClaim(flags.claim).findLast((ch) => ch.headCommit === candidateSha) ?? null : null;
      const baseSha = resolveReviewBase(repoDir, candidateSha, { explicitBase: flags.base ? gitSha(repoDir, flags.base) : null, changeBase: matched?.baseCommit ?? null, verifiedHead: store.getFrontier().verifiedHead ?? null }) ?? undefined;
      const challenge = {
        id: flags.id ?? `chal-${Date.now()}`, claimId: flags.claim, proberVendor: flags.vendor ?? 'independent', proberModel: flags.model ?? 'prober', notes: flags.notes ?? '',
        ...(flags.pillar !== undefined ? { pillar: flags.pillar } : {}), ...(flags.evidence !== undefined ? { evidence: flags.evidence } : {}),
        probe: flags.cmd ? { id: flags['probe-id'] ?? `P-chal-${Date.now()}`, surface: flags.surface ?? 'cli', command: flags.cmd, holdout: Boolean(flags.holdout), timeoutMs: msFlag(flags, 'timeout-ms', cfg.probe?.timeoutMs) } : null,
      };
      const adj = await adjudicateChallenge({ store, repoDir, candidateSha, baseSha, challenge, siblingCandidateShas: flags.siblings ? flags.siblings.split(',').map((r) => gitSha(repoDir, r)) : [], requireGreenWitness: Boolean(flags['require-green-witness']) });
      if (adj.reason === 'sham-verification-reprimand' || adj.reason === 'sham-verification-host-escalation') {
        tryPassiveFeedback(() => recordFeedbackEvent({ repoDir, stateDir, cfg, kind: 'integrity-violation', operation: 'challenge', reason: adj.reason,
          title: adj.escalatedToHost ? `Host-Agent escalation on ${flags.claim}` : `Sham-verification reprimand (${adj.strike}/2) on ${flags.claim}`, summary: adj.summary ?? adj.reprimand ?? adj.evidence ?? '' }));
      }
      emit(flags, adj, [`CHALLENGE DISPOSITION: ${adj.disposition} (${adj.reason}${adj.pillar ? ` · ${adj.pillar}` : ''})`, ...(adj.reprimand ? [adj.reprimand] : []), ...(adj.summary ? [adj.summary] : [])].join('\n'));
      return 0;
    }
    if (cmd === 'contest') {
      const claimId = strFlag(flags, 'claim'), probeId = strFlag(flags, 'probe'), reason = strFlag(flags, 'reason');
      if (!claimId || !probeId || !reason) throw new Error('contest requires --claim <id> --probe <probeId> --reason "<why>"');
      const claim = store.getClaim(claimId), probe = store.getProbe(probeId);
      if (!claim) throw new Error(`Unknown claim: ${claimId}`);
      if (SETTLED_CLAIM_STATES.has(claim.state)) throw new Error(`Cannot contest claim ${claimId} in terminal state ${claim.state}`);
      if (!probe) throw new Error(`Unknown probe: ${probeId}`);
      const updated = store.transitionClaim(claim.id, 'CONTESTED', { lastFailureSummary: `CONTESTED ${probe.id}: ${reason}` }, { spendBudget: false, cause: 'contest' });
      store.appendEvent('claim.contested', { claimId: claim.id, probeId: probe.id, reason, spendBudget: false });
      tryPassiveFeedback(() => recordFeedbackEvent({ repoDir, stateDir, cfg, kind: 'oracle-conflict', operation: 'contest', reason: probe.id, title: `Probe ${probe.id} contested on ${claim.id}`, summary: reason }));
      emit(flags, { contested: true, claimId: updated.id, probeId: probe.id, state: updated.state, repairBudgetRemaining: updated.repairBudgetRemaining, lastFailureSummary: updated.lastFailureSummary }, `CONTESTED ${updated.id} (${probe.id}): ${reason}`);
      return 0;
    }
    if (cmd === 'feedback' && sub === 'promote-claim') {
      const id = strFlag(flags, 'id'), dir = strFlag(flags, 'dir') || null, requiredProbeIds = listFlag(flags.probes);
      if (!id || !requiredProbeIds.length) throw new Error('feedback promote-claim requires --id <fb-id> --probes <P,..>');
      const entry = listFeedbackEvents({ stateDir, cfg, dir, status: 'all' }).find((e) => e.id === id);
      if (!entry) { emit(flags, { ok: false, error: `Unknown feedback item: ${id}` }, `Unknown feedback item: ${id}`); return 1; }
      const claimId = strFlag(flags, 'claim-id') || `CLAIM-${entry.id}`;
      const { claim } = registerOrAmendClaim({ id: claimId, title: entry.title, rawTitle: entry.title, scope: listFlag(flags.scope), goalDecisionIds: listFlag(flags.decisions ?? flags.decision), requiredProbeIds }, flags);
      const item = updateFeedbackEvent({ stateDir, cfg, dir, id, patch: { status: 'promoted', linkedClaimId: claim.id } });
      emit(flags, { ok: true, claim, item }, `PROMOTED ${item.id} -> CLAIM ${claim.id}`);
      return 0;
    }
    if (cmd === 'promote') {
      const out = await promoteClaims({ store, repoDir, flags, cfg, stateDir, verifyTimeoutMs: msFlag(flags, 'verify-timeout-ms', cfg.probe?.timeoutMs),
        onTipFailure: flags.json ? null : (line) => process.stderr.write(line + '\n') });
      if (out.infraBlocked) tryPassiveFeedback(() => recordFeedbackEvent({ repoDir, stateDir, cfg, kind: 'friction', operation: 'promote', reason: 'verification-unknown', title: 'Promote deferred due to UNKNOWN verification', summary: out.tipFailures.map((f) => `${f.claimId}/${f.probeId}`).join(', ') || out.unknownClaimIds.join(', ') }));
      emit(flags, out.payload, out.text);
      return out.code;
    }
    if (cmd === 'gc') {
      const stats = typeof store.compact === 'function' ? store.compact() : { compacted: false };
      reapTickets(store, repoDir, stateDir);
      const resources = safeReconcileResources(repoDir, stateDir, { reclaim: true });
      captureResourceFeedback(repoDir, stateDir, resources, cfg);
      const payload = { ...stats, resources, outcomes: computeOutcomes(store, repoDir, stateDir, resources, cfg) };
      emit(flags, payload, `WARP GC: ${JSON.stringify(payload)}`);
      return 0;
    }
    const snap = store.statusSnapshot(), om = store.oracleMetrics(), outcomes = computeOutcomes(store, repoDir, stateDir, null, cfg);
    const breaker = evaluateEntropyBreaker({ store }), agnostic = readAgnosticPolicy(stateDir);
    const ratio = (n, d) => (d > 0 ? Number((n / d).toFixed(4)) : 0);
    const summary = {
      receipts: { total: om.totalReceipts, pass: om.passReceipts, fail: om.failReceipts, unknown: om.unknownReceipts, flakyProbes: om.flakyProbes, medianProbeMs: om.medianProbeMs },
      zeroRetestAdmissions: om.zeroRetestAdmissions, totalAdmissions: om.totalAdmissions, zeroRetestRate: ratio(om.zeroRetestAdmissions, om.totalAdmissions),
      openCount: store.listClaims({ states: UNFINISHED }).length, contestedCount: outcomes.contestedCount,
    };
    if (flags.json) console.log(JSON.stringify({ ...snap, summary, agnosticPolicy: agnostic.state, ...(breaker.breaker ? { entropyBreaker: breaker } : {}), outcomes }, null, 2));
    else {
      const tokLabel = (snap.measuredCalls ?? (snap.totalTokens > 0 ? 1 : 0)) > 0 ? `${snap.tokensPerMeasuredClaim ?? snap.tokensPerVerifiedClaim} tokens/claim` : 'n/a tokens/claim (unmeasured)';
      const dirty = leadEdits(store, repoDir);
      console.log([
        `=== ${BANNER} ===`,
        `Verified Head   : ${snap.frontier.verifiedHead ?? '-'}`,
        `Candidate Head  : ${snap.frontier.candidateHead ?? '-'}`,
        `Claims          : ${snap.totalClaims} total | ${snap.verifiedCount} verified | ${summary.openCount} open | ${summary.contestedCount} contested | ${snap.mootCount} moot | ${snap.quarantinedCount} quarantined`,
        `Receipts        : ${om.totalReceipts} (${om.passReceipts} pass | ${om.failReceipts} fail | ${om.unknownReceipts} unknown | median ${om.medianProbeMs}ms) | OCC zero-retest ${om.zeroRetestAdmissions}/${om.totalAdmissions} (${percent(summary.zeroRetestRate)})`,
        `Efficiency      : ${tokLabel} | ${snap.avgHandoffsPerVerifiedClaim} handoffs/claim | cache ${percent(snap.promptCacheHitRate)}`,
        `Work Eliminated : ${snap.duplicateWorkSavedCount} redundant tasks canceled (~${snap.estimatedTokensSaved} tokens saved)`,
        `Anti-Nitpick    : ${snap.nitpickNotesIgnored} unbacked prose notes ignored | ${snap.blockingChallengesProven} live repro blocks`,
        ...(breaker.breaker ? [`ENTROPY BREAKER : growth ${breaker.growthSinceAnchor} >= hardLimit ${breaker.hardLimit}`] : []),
        ...(dirty.length ? [`LEAD GUARD      : ${dirty.length} uncommitted tracked edit(s) in the orchestrator checkout while >1 claim is in flight: ${dirty.slice(0, 5).join(', ')}`] : []),
        ...(outcomes.unmanagedWorktreeCount > 0 || outcomes.shadowStateDirCount > 0 || outcomes.reclaimableScratchCount > 0 ? [`OUTCOME ALERT   : ${outcomes.unmanagedWorktreeCount} unmanaged worktree(s), ${outcomes.shadowStateDirCount} shadow state dir(s), ${outcomes.reclaimableScratchCount} reclaimable scratch dir(s)`] : []),
        ...(agnostic.notice ? [`AGNOSTIC POLICY : ${agnostic.notice}`] : []),
        ...(outcomes.openFeedbackCount > 0 ? [`UPSTREAM ISSUES : ${outcomes.openFeedbackCount} open feedback issue(s) (run self-loop feedback list)`] : []),
      ].join('\n'));
    }
    return 0;
  } catch (error) {
    const refused = error.refusal ?? (error.message.startsWith('probe-immutable:') ? { reason: 'probe-immutable' } : null);
    if (refused) {
      if (flags.json) console.log(JSON.stringify({ ok: false, error: refused.reason, ...refused, hint: error.message }, null, 2)); else console.error(`REFUSED (${refused.reason}): ${error.message}`);
      return 1;
    }
    throw error;
  } finally { store.close(); }
}

if (isMain) {
  runCli().then(async (code) => {
    process.exitCode = code;
    await Promise.all([process.stdout, process.stderr].filter((s) => s.writableLength).map((s) => new Promise((r) => s.write('', r))));
    process.exit(code);
  });
}
