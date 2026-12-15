#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, execSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { cleanGitEnv } from './schema.mjs';
import { measureMutationStrength } from './strength.mjs';
import { createTwinReplayer, detectTwinDrift, recordTwinInteraction } from './twin.mjs';
import { openStore } from './store.mjs';
import { createWorktreePool, createAgentRunner, detectDefaultModelPool, inspectCommitDiff } from './runners.mjs';
import { runUntilIdle } from './scheduler.mjs';
import { harvestShortcuts } from './debt.mjs';
import * as probeMod from './probe.mjs';
import * as clusterMod from './cluster.mjs';
import * as trainMod from './train.mjs';
import * as packMod from './pack.mjs';
import * as intentMod from './intent.mjs';
import * as graphMod from './graph.mjs';

const hooks = {
  ...probeMod,
  ...clusterMod,
  ...trainMod,
  ...packMod,
  ...intentMod,
  ...graphMod,
};

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

export const CLI_COMMANDS = [
  { cmd: 'init', usage: 'self-loop init [--repo <dir>]', summary: 'Initialize .warp store & auto-detect agent CLIs' },
  { cmd: 'fix', usage: 'self-loop fix --id <id> --title "<t>" --probe "<cmd>" [--scope <f,..>] [--decisions <D,..>] [--pin-oracle]', summary: 'Register bug/feature claim + probe in one step' },
  { cmd: 'claim', usage: 'self-loop claim add --id <id> --probes <P,..> [--scope <f,..>] [--decisions <D,..>] [--allow-amend]', summary: 'Register or amend a behavioral claim' },
  { cmd: 'probe', usage: 'self-loop probe add --id <id> --cmd "<cmd>" [--reads <f,..>] [--shareable] [--exclusive] [--holdout]', summary: 'Register an executable probe' },
  { cmd: 'intent', usage: 'self-loop intent [add|show] [--id <D>] [--word <W>] [--text "<t>"] [--probes <P,..>] [--supersedes <D>]', summary: 'Record authentic Owner decision cards & render NORTH_STAR.md' },
  { cmd: 'matrix', usage: 'self-loop matrix [--base <sha>] [--json]', summary: 'Run Failure Matrix: moot fixed bugs & cluster root causes' },
  { cmd: 'pack', usage: 'self-loop pack --claim <id> [--role builder|prober] [--base <sha>] [--page <n>] [--json]', summary: 'Compile commit-pinned O(B) context pack (hides holdouts)' },
  { cmd: 'selfcheck', usage: 'self-loop selfcheck --claim <id> [--manifest <path>]', summary: 'Run visible probes on the current worktree via private Git index' },
  { cmd: 'strength', usage: 'self-loop strength --claim <id> [--commit <sha>] [--base <sha>] [--max-mutants <n>]', summary: 'Measure diff-targeted JS/TS mutation strength' },
  { cmd: 'twin', usage: 'self-loop twin record|replay|drift --cassette <path> ...', summary: 'Record, replay, and drift-check boundary twins' },
  { cmd: 'verify', usage: 'self-loop verify --claim <id> [--commit <sha>] [--json]', summary: 'Clean-checkout Kernel observation + holdout check' },
  { cmd: 'challenge', usage: 'self-loop challenge --claim <id> --commit <sha> [--cmd "<cmd>"]', summary: 'Zero-veto adversarial challenge adjudication' },
  { cmd: 'admit', usage: 'self-loop admit --claim <id> --commit <sha> [--base <sha>] [--tokens <n>] [--json]', summary: 'Atomic candidate admission via merge-first OCC + collateral sweep' },
  { cmd: 'promote', usage: 'self-loop promote [--verify-cmd "<cmd>"] [--target <branch>] [--json]', summary: 'Certify standing obligations, red-first bisect & advance Verified Head' },
  { cmd: 'run', usage: 'self-loop run [--max-ticks <n>] [--concurrency <k>] [--target <br>]', summary: 'Autonomous incremental execution loop' },
  { cmd: 'check', usage: 'self-loop check [--base <sha>] [--commit <sha>] [--strict] [--docs] [--json]', summary: 'Architecture layer DAG, iterative SCC cycle ratchet & doc sync gate' },
  { cmd: 'docs', usage: 'self-loop docs [--check|--sync] [--json]', summary: 'Verify or synchronize deterministic generated documentation blocks' },
  { cmd: 'gc', usage: 'self-loop gc [--json]', summary: 'Trigger bounded frontier & byte-ring .warp compaction' },
  { cmd: 'debt', usage: 'self-loop debt [--json]', summary: 'Harvest deliberate shortcut: and lubricate: tags' },
  { cmd: 'status', usage: 'self-loop status [--json]', summary: 'Display live kernel frontier, claim states & honest token ledger' },
  { cmd: 'help', usage: 'self-loop help', summary: 'Show CLI command reference' },
];
const VALID_COMMAND_SET = new Set(CLI_COMMANDS.map((c) => c.cmd));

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
    const gitCommon = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: repoDir,
      env: cleanGitEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const excludeFile = path.resolve(repoDir, gitCommon, 'info', 'exclude');
    fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
    const cur = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
    if (!cur.split('\n').some((l) => l.trim() === '.warp' || l.trim() === '.warp/')) {
      fs.appendFileSync(excludeFile, (cur.endsWith('\n') || !cur ? '' : '\n') + '.warp/\n', 'utf8');
    }
  } catch {
    // Non-git directory; ignore
  }
}

function gitSha(repoDir, ref = 'HEAD') {
  return execFileSync('git', ['rev-parse', `${ref}^{commit}`], { cwd: repoDir, env: cleanGitEnv(), encoding: 'utf8' }).trim();
}

function updateGitRef(repoDir, refName, sha) {
  if (!sha) return;
  try {
    execFileSync('git', ['update-ref', refName, sha], { cwd: repoDir, env: cleanGitEnv(), stdio: 'ignore' });
  } catch {
    // Ignore if repo has no git refs
  }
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
    // Git's fast-forward checkout checks local edits and updates HEAD with
    // the old oid as a guard. Never move HEAD behind a dirty index.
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
      liveRunner: (boundary, request) => JSON.parse(execSync(cmd, {
        cwd: repoDir, encoding: 'utf8', input: JSON.stringify({ boundary, request }), timeout: 30_000,
        env: { ...process.env, WARP_TWIN_BOUNDARY: boundary, WARP_TWIN_REQUEST: JSON.stringify(request) },
      })),
    });
  } else throw new Error('Expected twin record, replay or drift');
  console.log(JSON.stringify(result, null, 2));
  return result.drifted ? 1 : 0;
}

const manifestName = packMod.SELFCHECK_MANIFEST_FILENAME ?? '.warp-selfcheck.json';

function writeManifest(file, claim, probes) {
  const visibleProbes = probes.filter(p => !p.holdout);
  const visibleClaim = { id: claim.id, requiredProbeIds: visibleProbes.map(p => p.id) };
  if (typeof packMod.writeSelfcheckManifest === 'function' && path.basename(file) === manifestName) {
    packMod.writeSelfcheckManifest(path.dirname(file), { claim: visibleClaim, visibleProbes });
  } else {
    fs.writeFileSync(file, JSON.stringify({ claim: visibleClaim, visibleProbes }, null, 2) + '\n');
  }
}

function snapshotWorktree(repoDir, tmp, excluded) {
  const indexEnv = { GIT_INDEX_FILE: path.join(tmp, 'index') };
  const spawnEnv = cleanGitEnv(indexEnv);
  const parent = gitSha(repoDir);
  git(repoDir, ['read-tree', parent], indexEnv);
  const excludes = [...new Set(excluded.map(file => path.relative(repoDir, file)))]
    .filter(rel => rel && !rel.startsWith('..' + path.sep) && rel !== '..')
    // Git rejects explicit ignored paths, even in negative pathspecs.
    .filter(rel => spawnSync('git', ['check-ignore', '-q', '--', rel], { cwd: repoDir, env: spawnEnv }).status !== 0)
    .map(rel => ':(exclude,literal)' + rel);
  git(repoDir, ['add', '-A', '--', '.', ...excludes], indexEnv);
  const tree = git(repoDir, ['write-tree'], indexEnv).trim();
  return git(repoDir, ['-c', 'user.name=Warp Kernel', '-c', 'user.email=warp@local',
    'commit-tree', tree, '-p', parent, '-m', 'Self-check snapshot'], indexEnv).trim();
}

async function selfcheck(repoDir, stateDir, flags) {
  const file = path.resolve(repoDir, flags.manifest ?? manifestName);
  const id = flags.claim;
  if (!id) throw new Error('selfcheck requires --claim');
  let probes;
  if (flags.manifest || fs.existsSync(file)) {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    if ((doc.claim?.id ?? doc.claimId ?? doc.claim) !== id) throw new Error('Self-check manifest claim mismatch');
    probes = doc.visibleProbes ?? doc.probes;
  } else {
    const source = openStore(stateDir);
    try {
      const claim = source.getClaim(id);
      if (!claim) throw new Error('Unknown claim: ' + id);
      probes = claim.requiredProbeIds.map(pid => source.getProbe(pid));
      if (probes.includes(null)) throw new Error('Incomplete probe set for ' + id);
    } finally {
      source.close();
    }
  }

  // Uncommitted code and builder-provided manifests never populate the kernel cache.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-selfcheck-'));
  const store = openStore(tmp);
  try {
    const commitSha = snapshotWorktree(repoDir, tmp, [tmp, stateDir, file, path.join(repoDir, '.warp'), path.join(repoDir, manifestName)]);
    const requiredProbeIds = probes.filter(p => p && !p.holdout).map(p => store.putProbe(p).id);
    const res = await probeMod.evaluateClaimProbes({
      store, repoDir, commitSha, claim: { id, requiredProbeIds }, includeHoldout: false, jobs: flags.jobs,
    });
    // The scratch store is removed below. Return useful previews, never dangling paths.
    for (const r of res.receipts) r.witnessPath = null;
    console.log(flags.json ? JSON.stringify({ commitSha, ...res }, null, 2)
      : ['SELFCHECK ' + id + ' ' + res.outcome, ...res.receipts.filter(r => !r.passed).map(r => r.stderrPreview)].join('\n'));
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
  // Older stores have no integration SHAs. Limit the fallback to the
  // candidate side of the fork, even if the proposed base is on a side branch.
  const writes = git(repoDir, ['diff', '--no-renames', '--name-only', '-z', base + '...' + tip]).split('\0').filter(Boolean);
  return writes.length ? [{ writes }] : [];
}

async function admitChange(store, repoDir, change, verifyRebasedFn, onAdmitTx) {
  const tip = store.getFrontier().candidateHead;
  return trainMod.admitToCandidateTrain({
    store, repoDir, change, verifyRebasedFn,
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

async function promote(store, repoDir, flags) {
  const { candidateHead, verifiedHead } = store.getFrontier();
  const tip = candidateHead ?? verifiedHead;
  if (!tip) throw new Error('Initialize the train before promotion');
  const expected = flags.target ? branchTip(repoDir, flags.target) : null;
  const standing = store.listClaims().filter(c => ['MOOT', 'LANDED', 'PROVEN'].includes(c.state));
  const journal = typeof store.listAdmissions === 'function' ? store.listAdmissions({ unpromotedOnly: true }) : [];
  const pendingChanges = journal.map(row => {
    const change = store.getChange(row.changeId);
    if (!change) throw new Error('Missing admitted change ' + row.changeId);
    return change;
  });
  const pendingIds = new Set(pendingChanges.map(ch => ch.claimId));
  const savedByClaim = new Map(
    (typeof store.listSavings === 'function' ? store.listSavings() : []).map(s => [s.claimId, s.savedByChangeId]),
  );

  const runCertify = async (batch, commitSha, context = {}) => {
    const isPrefix = batch.length < pendingChanges.length;
    const includedChangeIds = new Set(batch.map(ch => ch.id));
    if (typeof probeMod.certifyStanding === 'function') {
      return probeMod.certifyStanding({
        store, repoDir, commitSha, claims: standing,
        pendingChanges,
        includedChangeIds: isPrefix ? includedChangeIds : null,
        verifyCmd: flags['verify-cmd'] || null,
        jobs: flags.jobs,
        forceRun: true,
        preferClaimIds: context.preferClaimIds ?? null,
        failFast: Boolean(context.failFast ?? isPrefix),
      });
    }
    const includedClaims = new Set(batch.map(ch => ch.claimId));
    const prefer = new Set(context.preferClaimIds ?? []);
    const ordered = [...standing].sort((a, b) => Number(prefer.has(b.id)) - Number(prefer.has(a.id)));
    const failedClaimIds = [];
    const unknownClaimIds = [];
    for (const claim of ordered) {
      if (isPrefix) {
        if (claim.state === 'PROVEN' && pendingIds.has(claim.id) && !includedClaims.has(claim.id)) continue;
        if (claim.state === 'PROVEN' && !pendingIds.has(claim.id)) {
          const saver = savedByClaim.get(claim.id);
          if (claim.provisionalAt || (saver && !includedChangeIds.has(saver))) continue;
        }
        if (claim.state === 'MOOT' && claim.provisionalAt) continue;
      }
      const ev = await probeMod.evaluateClaimProbes({
        store, repoDir, commitSha, claim, requireComplete: true, jobs: flags.jobs, forceRun: true,
      });
      if (!ev.passed) {
        if (isUnknownEvaluation(ev)) unknownClaimIds.push(claim.id);
        else {
          failedClaimIds.push(claim.id);
          if (context.failFast ?? isPrefix) break;
        }
      }
    }
    if (flags['verify-cmd'] && (!isPrefix || failedClaimIds.length === 0)) {
      const probe = { id: 'P-GLOBAL-VERIFY-CMD', command: flags['verify-cmd'], pure: false, exclusive: true };
      const { receipt } = await probeMod.evaluateProbe({ store, repoDir, commitSha, probe, forceRun: true });
      if (!receipt.passed) {
        if (receipt.verdict === 'UNKNOWN' || receipt.timedOut) unknownClaimIds.push('P-GLOBAL-VERIFY-CMD');
        else failedClaimIds.push('P-GLOBAL-VERIFY-CMD');
      }
    }
    const verdict = failedClaimIds.length > 0 ? 'FAIL' : (unknownClaimIds.length > 0 ? 'UNKNOWN' : 'PASS');
    return { passed: verdict === 'PASS', verdict, failedClaimIds, unknownClaimIds };
  };

  const tipEval = await runCertify(pendingChanges, tip, { phase: 'tip', failFast: false });
  if (tipEval.verdict === 'UNKNOWN') {
    const result = {
      advancedTo: null, promotedIds: [], quarantinedIds: [], deferredRebaseIds: [],
      infraBlocked: true, conflicts: [{ changeIds: [], reason: 'verification-unknown', unknownClaimIds: tipEval.unknownClaimIds }],
    };
    console.log(flags.json ? JSON.stringify(result, null, 2) : 'PROMOTION DEFERRED (UNKNOWN / INFRA)');
    return 1;
  }

  let result;
  if (pendingChanges.length) {
    if (store.getFrontier().candidateHead !== candidateHead) throw new Error('Candidate changed during promotion');
    result = await trainMod.advanceVerifiedTrain({
      store, repoDir, pendingChanges, isolationMode: 'bisect', syncCandidate: true,
      batchVerifierFn: async (batch, sha, ctx = {}) => {
        if (sha === tip) return tipEval.passed;
        const ev = await runCertify(batch, sha, {
          ...ctx,
          preferClaimIds: ctx.preferClaimIds ?? tipEval.failedClaimIds,
          failFast: ctx.failFast ?? true,
        });
        return ev.verdict === 'UNKNOWN' ? ev : ev.passed;
      },
    });
  } else {
    result = { advancedTo: null, promotedIds: [], quarantinedIds: [], deferredRebaseIds: [], conflicts: [] };
    if (tipEval.passed) {
      store.tx(() => {
        if (store.getFrontier().candidateHead !== candidateHead) throw new Error('Candidate changed during promotion');
        store.setVerifiedHead(tip, verifiedHead);
      });
      result.advancedTo = tip;
      result.promotedIds = standing.filter(c => c.state === 'PROVEN')
        .flatMap(c => store.listChangesForClaim(c.id).slice(-1).map(ch => ch.id));
    } else {
      result.conflicts.push({ changeIds: [], reason: 'verification-failed' });
    }
  }
  if (result.advancedTo) {
    if (typeof trainMod.settleProvisionalClaims === 'function') {
      await trainMod.settleProvisionalClaims({ store, repoDir, advancedTo: result.advancedTo, jobs: flags.jobs });
    } else {
      const promotedSet = new Set(result.promotedIds ?? []);
      for (const c of standing) {
        const cur = store.getClaim(c.id);
        if (!cur || !['PROVEN', 'MOOT'].includes(cur.state)) continue;
        const isCollateral = cur.state === 'PROVEN' && (!pendingIds.has(c.id) || ![...promotedSet].some(cid => store.getChange(cid)?.claimId === c.id));
        const isProvisionalMoot = cur.state === 'MOOT' && Boolean(cur.provisionalAt);
        if (!isCollateral && !isProvisionalMoot) continue;
        if (result.advancedTo === tip && tipEval.passed) {
          if (cur.state === 'PROVEN') store.transitionClaim(c.id, 'LANDED', { provisionalAt: null });
          else if (cur.provisionalAt) store.putClaim({ ...cur, provisionalAt: null }, { allowAmend: true });
        } else {
          const ev = await probeMod.evaluateClaimProbes({
            store, repoDir, commitSha: result.advancedTo, claim: cur, requireComplete: true, jobs: flags.jobs, forceRun: true,
          });
          if (ev.passed) {
            if (cur.state === 'PROVEN') store.transitionClaim(c.id, 'LANDED', { provisionalAt: null });
          } else {
            store.transitionClaim(c.id, 'ARMED', { provisionalAt: null }, { spendBudget: false, cause: 'provisional-evicted' });
          }
        }
      }
    }
    for (const c of standing) {
      if (c.state === 'PROVEN' && store.getClaim(c.id)?.state === 'PROVEN') {
        store.transitionClaim(c.id, 'LANDED', { provisionalAt: null });
      }
    }
    if (typeof store.compact === 'function') store.compact();
    updateGitRef(repoDir, 'refs/warp/verified', result.advancedTo);
    updateGitRef(repoDir, 'refs/warp/candidate', store.getFrontier().candidateHead);
    if (flags.target) Object.assign(result, promoteBranchToSha(repoDir, flags.target, result.advancedTo, expected));
  }
  const status = result.advancedTo ? 'PROMOTED ' + result.advancedTo : 'PROMOTION REFUSED';
  console.log(flags.json ? JSON.stringify(result, null, 2) : status + (result.syncDeferred ? ' | target deferred: ' + result.reason : ''));
  return result.advancedTo && !result.syncDeferred ? 0 : 1;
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

export async function runCli(argv = process.argv.slice(2)) {
  const { positional, flags } = parseArgs(argv);
  const cmd = positional[0] ?? 'status';
  const sub = positional[1];

  if (cmd === 'help' || flags.help) {
    console.log([
      'Self-Loop v3.2 (Warp Kernel) — Deterministic Oracle & Incremental Behavioral Claim Engine',
      'Commands (`self-loop` or `warp`):',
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

  const repoDir = path.resolve(flags.repo ?? process.cwd());
  const stateDir = path.resolve(flags.state ?? path.join(repoDir, '.warp'));
  if (cmd === 'twin') return runTwin(repoDir, sub, flags);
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
    const layerRules = cfg.layerRules ?? cfg.architecture?.layers ?? {};
    const strict = Boolean(flags.strict || cfg.strictRatchet || cfg.architecture?.strict);
    const headGraph = flags.commit ? graphMod.scanCommitGraph(repoDir, gitSha(repoDir, flags.commit)) : graphMod.scanModuleGraph(repoDir);
    let baseSha = flags.base ? gitSha(repoDir, flags.base) : null;
    if (!baseSha && fs.existsSync(path.join(stateDir, 'warp.sqlite'))) {
      const roStore = openStore(stateDir);
      try { baseSha = roStore.getFrontier().verifiedHead; } finally { roStore.close(); }
    }
    let ratchet = null;
    let lv;
    if (baseSha) {
      try {
        const headSha = flags.commit ? gitSha(repoDir, flags.commit) : gitSha(repoDir, 'HEAD');
        const baseGraph = graphMod.scanCommitGraph(repoDir, baseSha);
        const renames = graphMod.detectGitRenames(repoDir, baseSha, headSha);
        ratchet = graphMod.diffArchitectureRatchet(baseGraph, headGraph, { renames, layerRules, strict });
        lv = { ok: ratchet.violations.length === 0, violations: ratchet.violations, coveredEdges: ratchet.coveredEdges, totalEdges: ratchet.totalEdges };
      } catch {
        lv = graphMod.checkLayerViolations(headGraph, layerRules);
      }
    } else {
      lv = graphMod.checkLayerViolations(headGraph, layerRules);
    }
    const scc = graphMod.findStronglyConnectedComponents(headGraph);
    const docsRes = flags.docs ? syncGeneratedDocs(repoDir, { checkOnly: true }) : null;
    const findings = [
      ...lv.violations,
      ...(strict && ratchet ? ratchet.grownCycleModules.map((g) => ({
        from: g.file, to: g.file, kind: 'cycle-growth',
        fixHint: `Cycle size for ${g.file} grew (${g.baseCycleSize} -> ${g.headCycleSize}); break the new cycle edge.`,
      })) : []),
      ...(docsRes && !docsRes.ok ? docsRes.driftedFiles.map((f) => ({
        from: f, to: f, kind: 'doc-drift',
        fixHint: `Run 'self-loop docs --sync' to update generated blocks in ${f}.`,
      })) : []),
    ];
    const ok = findings.length === 0;
    const payload = {
      ok,
      findings,
      coveredEdges: lv.coveredEdges,
      totalEdges: lv.totalEdges,
      cycles: scc.cycleComponents.length,
      ...(ratchet ? { grownCycleModules: ratchet.grownCycleModules, newCycleEdges: ratchet.newCycleEdges, removedExports: ratchet.removedExports } : {}),
      ...(docsRes ? { docsInSync: docsRes.ok, driftedDocs: docsRes.driftedFiles } : {}),
    };
    console.log(flags.json ? JSON.stringify(payload, null, 2)
      : ok ? 'WARP CHECK: CLEAN'
      : `WARP CHECK FAILED:\n${findings.map((f) => `  ${f.from} -> ${f.to}: ${f.fixHint}`).join('\n')}`);
    return ok ? 0 : 1;
  }

  ensureGitExclude(repoDir);
  const store = openStore(stateDir);
  const cfg = loadConfig(stateDir);

  try {
    if (cmd === 'init') {
      const cfgPath = path.join(stateDir, 'config.json');
      const models = cfg.models ?? detectDefaultModelPool();
      const written = { models, maxConcurrency: Number(flags.concurrency ?? cfg.maxConcurrency ?? 6) };
      fs.writeFileSync(cfgPath, JSON.stringify(written, null, 2) + '\n', 'utf8');
      try {
        const head = gitSha(repoDir, 'HEAD');
        const front = store.getFrontier();
        if (!front.verifiedHead) store.setVerifiedHead(head, null);
        if (!front.candidateHead) store.setCandidateHead(head, null);
      } catch {}
      const snap = store.statusSnapshot();
      const out = { ok: true, repoDir, stateDir, models: written.models, frontier: snap.frontier };
      console.log(flags.json ? JSON.stringify(out, null, 2) : `Initialized Warp v3 at ${stateDir} (models: ${models.map((m) => `${m.tier}=${m.adapter}:${m.model}`).join(', ')})`);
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
          supersedes: flags.supersedes ? String(flags.supersedes).trim() : null,
        });
        intentMod.syncNorthStarFile(store, stateDir);
        console.log(flags.json ? JSON.stringify(d, null, 2) : `Recorded Decision ${d.id}`);
        return 0;
      }
      intentMod.syncNorthStarFile(store, stateDir);
      console.log(intentMod.renderNorthStar(store.listDecisions(), { probeLookup: (id) => store.getProbe(id) }));
      return 0;
    }

    if (cmd === 'probe' && sub === 'add') {
      const p = store.putProbe({
        id: flags.id,
        surface: flags.surface ?? 'cli',
        command: flags.cmd,
        twinCassette: flags.twin,
        reads: flags.reads ? String(flags.reads).split(',') : [],
        pure: flags.pure !== 'false' && flags.pure !== false,
        shareable: Boolean(flags.shareable),
        exclusive: Boolean(flags.exclusive),
        holdout: Boolean(flags.holdout),
        pinnedOracleSha: flags['pin-sha'] ? gitSha(repoDir, flags['pin-sha']) : null,
        pinnedPaths: flags['pin-paths'] ? String(flags['pin-paths']).split(',') : [],
      });
      console.log(flags.json ? JSON.stringify(p, null, 2) : `Registered Probe ${p.id}`);
      return 0;
    }

    if (cmd === 'claim' && sub === 'add') {
      const goalDecisionIds = (flags.decisions ?? flags.decision) ? String(flags.decisions ?? flags.decision).split(',') : [];
      const c = store.putClaim({
        id: flags.id,
        title: flags.title ?? flags.id,
        goalDecisionIds,
        requiredProbeIds: flags.probes ? String(flags.probes).split(',') : [],
        scope: flags.scope ? String(flags.scope).split(',') : [],
        risk: flags.risk ? Number(flags.risk) : 0.2,
        allowOracleUpdate: Boolean(flags['allow-oracle-update']),
      }, { allowAmend: Boolean(flags['allow-amend']) });
      console.log(flags.json ? JSON.stringify(c, null, 2) : `Registered Claim ${c.id}`);
      return 0;
    }

    if (cmd === 'fix') {
      const claimId = String(flags.id);
      const allowAmend = Boolean(flags['allow-amend']);
      const existingClaim = store.getClaim(claimId);
      if (existingClaim && ['LANDED', 'QUARANTINE', 'RETIRED'].includes(existingClaim.state) && !allowAmend) {
        throw new Error(`Cannot rewind terminal claim ${claimId} from ${existingClaim.state} without --allow-amend`);
      }
      const scope = flags.scope ? String(flags.scope).split(',') : [];
      const reads = flags.reads ? String(flags.reads).split(',') : [];
      const goalDecisionIds = (flags.decisions ?? flags.decision) ? String(flags.decisions ?? flags.decision).split(',') : [];
      const probeId = flags['probe-id'] ?? `P-${claimId}`;
      const pinSha = flags['pin-oracle']
        ? (flags['pin-sha'] ? gitSha(repoDir, flags['pin-sha']) : (store.getFrontier().verifiedHead ?? gitSha(repoDir, 'HEAD')))
        : null;
      const pinPaths = flags['pin-paths'] ? String(flags['pin-paths']).split(',') : (pinSha ? reads : []);
      const requiredProbeIds = [probeId];
      if (flags['holdout-probe']) requiredProbeIds.push(`${probeId}-holdout`);
      let c;
      store.tx(() => {
        store.putProbe({
          id: probeId,
          surface: flags.surface ?? 'cli',
          command: flags.probe,
          twinCassette: flags.twin,
          reads,
          shareable: Boolean(flags.shareable),
          exclusive: Boolean(flags.exclusive),
          holdout: false,
          pinnedOracleSha: pinSha,
          pinnedPaths: pinPaths,
        });
        if (flags['holdout-probe']) {
          store.putProbe({
            id: `${probeId}-holdout`,
            surface: flags.surface ?? 'cli',
            command: flags['holdout-probe'],
            twinCassette: flags.twin,
            reads,
            shareable: Boolean(flags.shareable),
            exclusive: Boolean(flags.exclusive),
            holdout: true,
            pinnedOracleSha: pinSha,
            pinnedPaths: pinPaths,
          });
        }
        c = store.putClaim({
          id: claimId,
          title: flags.title ?? claimId,
          goalDecisionIds,
          requiredProbeIds,
          scope,
          risk: flags.risk ? Number(flags.risk) : 0.2,
          allowOracleUpdate: Boolean(flags['allow-oracle-update']),
        }, { allowAmend });
      });
      console.log(flags.json ? JSON.stringify({ claim: c, requiredProbeIds }, null, 2) : `Registered Claim ${c.id} with probe(s) ${requiredProbeIds.join(', ')}`);
      return 0;
    }

    if (cmd === 'matrix') {
      const baseSha = flags.base ? gitSha(repoDir, flags.base) : (store.getFrontier().candidateHead ?? gitSha(repoDir, 'HEAD'));
      const open = store.listClaims().filter((c) => ['OPEN', 'ARMED'].includes(c.state));
      const res = await clusterMod.buildFailureMatrix({
        store,
        repoDir,
        baseSha,
        claims: open,
        jobs: flags.jobs,
        evaluateProbeFn: probeMod.evaluateProbe,
      });
      for (const c of open) {
        const cur = store.getClaim(c.id);
        if (cur && cur.state === 'OPEN') store.transitionClaim(c.id, 'ARMED');
      }
      console.log(
        flags.json
          ? JSON.stringify(res, null, 2)
          : `Failure Matrix @ ${baseSha.slice(0, 10)}: ${res.alreadySatisfiedClaimIds.length} MOOT (already green), ${res.clusters.length} root-cause cluster(s) from ${open.length} ticket(s)`
      );
      return 0;
    }

    if (cmd === 'strength') {
      const claim = store.getClaim(flags.claim);
      if (!claim) throw new Error(`Unknown claim: ${flags.claim}`);
      return await strength(store, repoDir, claim, flags);
    }

    if (cmd === 'pack') {
      const claim = store.getClaim(flags.claim);
      if (!claim) throw new Error(`Unknown claim: ${flags.claim}`);
      const front = store.getFrontier();
      let baseSha = flags.base ? gitSha(repoDir, flags.base) : (front.candidateHead ?? front.verifiedHead ?? undefined);
      if (!baseSha) {
        try { baseSha = gitSha(repoDir, 'HEAD'); } catch { baseSha = undefined; }
      }
      const pack = packMod.compileContextPack({
        store,
        repoDir,
        claim,
        role: flags.role ?? 'builder',
        tokenBudget: flags.budget ? Number(flags.budget) : 3000,
        baseSha,
        preferWorktree: Boolean(flags.worktree),
        decisionPage: flags.page ? Number(flags.page) : 0,
      });
      if (flags.manifest) writeManifest(path.resolve(repoDir, flags.manifest === true ? manifestName : flags.manifest), claim, pack.visibleProbes);
      console.log(flags.json ? JSON.stringify(pack, null, 2) : `${pack.stablePrefix}\n---\n${pack.dynamicTask}`);
      return 0;
    }

    if (cmd === 'verify') {
      const claim = store.getClaim(flags.claim);
      if (!claim) throw new Error(`Unknown claim: ${flags.claim}`);
      const commitSha = gitSha(repoDir, flags.commit ?? 'HEAD');
      const res = await probeMod.evaluateClaimProbes({
        store,
        repoDir,
        commitSha,
        claim,
        includeHoldout: !flags['no-holdout'],
        jobs: flags.jobs,
        requireComplete: Boolean(flags['require-complete']),
      });
      console.log(flags.json ? JSON.stringify(res, null, 2) : `VERIFY ${claim.id} @ ${commitSha.slice(0, 10)}: ${res.passed ? 'GREEN' : res.outcome === 'UNKNOWN' ? 'UNKNOWN' : res.overfitDetected ? 'REJECTED (OVERFIT ON HOLDOUT)' : 'RED'}`);
      return res.passed ? 0 : 1;
    }

    if (cmd === 'challenge') {
      const candidateSha = gitSha(repoDir, flags.commit ?? 'HEAD');
      const baseSha = flags.base ? gitSha(repoDir, flags.base) : (store.getFrontier().verifiedHead ?? candidateSha);
      const challenge = {
        id: flags.id ?? `chal-${Date.now()}`,
        claimId: flags.claim,
        proberVendor: flags.vendor ?? 'independent',
        proberModel: flags.model ?? 'prober',
        notes: flags.notes ?? '',
        probe: flags.cmd
          ? {
              id: flags['probe-id'] ?? `P-chal-${Date.now()}`,
              surface: flags.surface ?? 'cli',
              command: flags.cmd,
              holdout: Boolean(flags.holdout),
            }
          : null,
      };
      const adj = await probeMod.adjudicateChallenge({
        store, repoDir, candidateSha, baseSha, challenge,
        siblingCandidateShas: flags.siblings ? flags.siblings.split(',').map(ref => gitSha(repoDir, ref)) : [],
        requireGreenWitness: Boolean(flags['require-green-witness']),
      });
      console.log(flags.json ? JSON.stringify(adj, null, 2) : `CHALLENGE DISPOSITION: ${adj.disposition} (${adj.reason})`);
      return 0;
    }

    if (cmd === 'admit') {
      let claim = store.getClaim(flags.claim);
      if (!claim) throw new Error(`Unknown claim: ${flags.claim}`);
      if (['QUARANTINE', 'RETIRED'].includes(claim.state)) {
        const msg = `Cannot admit change for ${claim.id} in terminal state ${claim.state}`;
        if (flags.json) console.log(JSON.stringify({ admitted: false, reason: 'terminal-claim-state', state: claim.state }, null, 2));
        else console.error(msg);
        return 1;
      }
      const front = store.getFrontier();
      const headSha = gitSha(repoDir, flags.commit);
      const baseSha = flags.base ? gitSha(repoDir, flags.base) : gitSha(repoDir, `${headSha}^1`);
      if (!front.verifiedHead) store.setVerifiedHead(baseSha, null);
      if (!front.candidateHead) store.setCandidateHead(baseSha, null);

      if (claim.state === 'OPEN') claim = store.transitionClaim(claim.id, 'ARMED');
      if (claim.state === 'ARMED') claim = store.transitionClaim(claim.id, 'RACING');

      const verify = commitSha => probeMod.evaluateClaimProbes({
        store, repoDir, commitSha, claim, requireComplete: true, jobs: flags.jobs,
        allowOracleUpdate: Boolean(claim.allowOracleUpdate),
      });
      const ev = await verify(headSha);
      if (!ev.passed) {
        const updated = rejectClaim(store, claim, 'probe-red', ev);
        const out = { admitted: false, outcome: ev.verdict ?? ev.outcome, state: updated.state, overfitDetected: ev.overfitDetected, repairBudgetRemaining: updated.repairBudgetRemaining };
        console.log(flags.json ? JSON.stringify(out, null, 2) : `ADMIT REFUSED (${updated.state}): probes failed on ${headSha.slice(0, 10)}`);
        return 1;
      }

      const diff = inspectCommitDiff(repoDir, baseSha, headSha);
      const measuredTokens = flags.tokens !== undefined && flags.tokens !== true ? Number(flags.tokens) : null;
      const change = store.putChange({
        id: flags['change-id'] ?? `chg-${claim.id}-${Date.now()}`,
        claimId: claim.id,
        strategy: flags.strategy ?? 'direct',
        baseCommit: diff.baseCommit,
        headCommit: diff.headCommit,
        diffSha256: diff.diffSha256,
        diffLinesAdded: diff.diffLinesAdded,
        diffLinesDeleted: diff.diffLinesDeleted,
        publicSymbolsDelta: diff.publicSymbolsDelta,
        reads: flags.reads ? String(flags.reads).split(',') : (claim.scope.length ? claim.scope : diff.writes),
        writes: diff.writes,
        vendor: flags.vendor ?? 'subagent',
        model: flags.model ?? 'default',
        tokensUsed: measuredTokens,
      });
      store.recordTokenUsage({
        claimId: claim.id,
        role: 'builder',
        vendor: change.vendor,
        model: change.model,
        tokens: measuredTokens,
        cacheHitTokens: flags['cache-tokens'] ? Number(flags['cache-tokens']) : 0,
      });

      let rebased;
      const adm = await admitChange(store, repoDir, change, async ({ commitSha }) => {
        rebased = await verify(commitSha);
        return rebased.passed;
      }, () => {
        store.transitionClaim(claim.id, 'PROVEN');
      });
      if (!adm.admitted) {
        const updated = rejectClaim(store, claim, adm.reason, rebased);
        console.log(flags.json ? JSON.stringify({ ...adm, state: updated.state, repairBudgetRemaining: updated.repairBudgetRemaining }, null, 2) : `ADMIT CONFLICT (${adm.reason}) -> ${updated.state}`);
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
      const out = { admitted: true, changeId: change.id, newCandidateHead: adm.newCandidateHead, zeroRetest: adm.zeroRetest, collateralSaved: sweep.satisfiedClaimIds };
      console.log(flags.json ? JSON.stringify(out, null, 2) : `ADMITTED ${claim.id} -> Candidate ${adm.newCandidateHead.slice(0, 10)} (zeroRetest=${adm.zeroRetest}, collateralSaved=${sweep.canceledCount})`);
      return 0;
    }

    if (cmd === 'promote') return await promote(store, repoDir, flags);

    if (cmd === 'gc') {
      const stats = typeof store.compact === 'function' ? store.compact() : { compacted: false };
      console.log(flags.json ? JSON.stringify(stats, null, 2) : `WARP GC: ${JSON.stringify(stats)}`);
      return 0;
    }

    if (cmd === 'debt') {
      const items = harvestShortcuts(repoDir);
      console.log(flags.json ? JSON.stringify({ count: items.length, items }, null, 2) : items.length === 0 ? 'SHORTCUT LEDGER: 0 deliberate shortcuts' : items.map((x) => `${x.file}:${x.line} [${x.kind}] ${x.note}`).join('\n'));
      return 0;
    }

    if (cmd === 'run') {
      const expected = flags.target ? branchTip(repoDir, flags.target) : null;
      const workPool = createWorktreePool(repoDir, path.join(stateDir, 'worktrees'));
      const runner = createAgentRunner(cfg);
      const report = await runUntilIdle({
        store,
        repoDir,
        runner,
        workPool,
        hooks,
        config: {
          ...cfg,
          maxConcurrency: flags.concurrency ? Number(flags.concurrency) : (cfg.maxConcurrency ?? 6),
        },
        maxTicks: flags['max-ticks'] ? Number(flags['max-ticks']) : 20,
      });
      const front = report.snapshot.frontier;
      updateGitRef(repoDir, 'refs/warp/candidate', front.candidateHead);
      updateGitRef(repoDir, 'refs/warp/verified', front.verifiedHead);
      if (flags.target && front.verifiedHead) report.snapshot.publication = promoteBranchToSha(repoDir, flags.target, front.verifiedHead, expected);
      console.log(JSON.stringify(report.snapshot, null, 2));
      return report.snapshot.publication?.syncDeferred ? 1 : 0;
    }

    const snap = store.statusSnapshot();
    if (flags.json) {
      console.log(JSON.stringify(snap, null, 2));
    } else {
      const hasMeasuredTokens = (snap.measuredCalls ?? (snap.totalTokens > 0 ? 1 : 0)) > 0;
      const tokPerClaimLabel = hasMeasuredTokens
        ? `${snap.tokensPerMeasuredClaim ?? snap.tokensPerVerifiedClaim} tokens/claim`
        : 'n/a tokens/claim (unmeasured)';
      console.log([
        `=== Self-Loop v3.2 (Warp Kernel) ===`,
        `Verified Head   : ${snap.frontier.verifiedHead ?? '-'}`,
        `Candidate Head  : ${snap.frontier.candidateHead ?? '-'}`,
        `Claims          : ${snap.totalClaims} total | ${snap.verifiedCount} verified | ${snap.mootCount} moot | ${snap.quarantinedCount} quarantined`,
        `Efficiency      : ${tokPerClaimLabel} | ${snap.avgHandoffsPerVerifiedClaim} handoffs/claim | cache ${(snap.promptCacheHitRate * 100).toFixed(1)}%`,
        `Work Eliminated : ${snap.duplicateWorkSavedCount} redundant tasks canceled (~${snap.estimatedTokensSaved} tokens saved)`,
        `Anti-Nitpick    : ${snap.nitpickNotesIgnored} unbacked prose notes ignored | ${snap.blockingChallengesProven} live repro blocks`,
      ].join('\n'));
    }
    return 0;
  } finally {
    store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().then((code) => process.exit(code));
}
