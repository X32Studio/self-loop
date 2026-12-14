#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, execSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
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

function ensureGitExclude(repoDir) {
  try {
    const gitCommon = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: repoDir,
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
  return execFileSync('git', ['rev-parse', `${ref}^{commit}`], { cwd: repoDir, encoding: 'utf8' }).trim();
}

function updateGitRef(repoDir, refName, sha) {
  if (!sha) return;
  try {
    execFileSync('git', ['update-ref', refName, sha], { cwd: repoDir, stdio: 'ignore' });
  } catch {
    // Ignore if repo has no git refs
  }
}

function git(repoDir, args, env = process.env) {
  return execFileSync('git', args, { cwd: repoDir, env, encoding: 'utf8', stdio: 'pipe', maxBuffer: 64 * 1024 * 1024 });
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
  if (expected && spawnSync('git', ['merge-base', '--is-ancestor', expected, sha], { cwd: repoDir }).status !== 0) {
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
  const env = { ...process.env, GIT_INDEX_FILE: path.join(tmp, 'index') };
  const parent = gitSha(repoDir);
  git(repoDir, ['read-tree', parent], env);
  const excludes = [...new Set(excluded.map(file => path.relative(repoDir, file)))]
    .filter(rel => rel && !rel.startsWith('..' + path.sep) && rel !== '..')
    // Git rejects explicit ignored paths, even in negative pathspecs.
    .filter(rel => spawnSync('git', ['check-ignore', '-q', '--', rel], { cwd: repoDir, env }).status !== 0)
    .map(rel => ':(exclude,literal)' + rel);
  git(repoDir, ['add', '-A', '--', '.', ...excludes], env);
  const tree = git(repoDir, ['write-tree'], env).trim();
  return git(repoDir, ['-c', 'user.name=Warp Kernel', '-c', 'user.email=warp@local',
    'commit-tree', tree, '-p', parent, '-m', 'Self-check snapshot'], env).trim();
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

async function strength(store, repoDir, claim, flags) {
  const commitSha = gitSha(repoDir, flags.commit ?? 'HEAD');
  const maxMutants = Number(flags['max-mutants'] ?? 12);
  if (!Number.isInteger(maxMutants) || maxMutants < 1) throw new Error('Invalid --max-mutants');
  const probes = claim.requiredProbeIds.map(id => store.getProbe(id));
  const { root, treeDir } = await probeMod.materializeCommit(repoDir, commitSha);
  try {
    const scope = claim.scope.some(s => s === '*' || s === '.') ? [] : claim.scope;
    const targetFiles = git(treeDir, ['ls-files', '-z', '--', ...scope]).split('\0')
      .filter(file => /\.[cm]?[jt]sx?$/.test(file) && fs.lstatSync(path.join(treeDir, file)).isFile());
    const result = await measureMutationStrength({
      workDir: treeDir, targetFiles, probes, maxMutants,
      runProbeCmdFn: ({ probe, cwd, workDir, timeoutMs }) => {
        if (!cwd.startsWith(workDir + path.sep) && cwd !== workDir) throw new Error('Probe cwd outside mutant');
        const env = probe.twinCassette ? { WARP_TWIN_CASSETTE: path.resolve(repoDir, probe.twinCassette) } : {};
        return probeMod.runShellCommand({ command: probe.command, cwd, timeoutMs, env });
      },
    });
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

async function admitChange(store, repoDir, change, verifyRebasedFn) {
  const tip = store.getFrontier().candidateHead;
  const options = {
    store, repoDir, change, verifyRebasedFn,
    trunkChanges: trunkSince(store, repoDir, change.baseCommit, tip),
    alwaysVerifyMerge: true, recordJournal: true,
  };
  if (typeof store.recordAdmission === 'function') return trainMod.admitToCandidateTrain(options);

  // The v3.0 train ignores alwaysVerifyMerge. Delay its CAS until a fast-path
  // merge has also passed on the integrated commit.
  let expected;
  options.store = { ...store, setCandidateHead: (_, previous) => { expected = previous; } };
  const result = await trainMod.admitToCandidateTrain(options);
  if (!result.admitted) return result;
  const commitSha = result.newCandidateHead;
  if (result.zeroRetest && commitSha !== change.headCommit) {
    if (!await verifyRebasedFn({ commitSha, change, conflicts: [] })) {
      return { admitted: false, reason: 'verification-failed', newCandidateHead: null, zeroRetest: false };
    }
    result.zeroRetest = false;
  }
  store.setCandidateHead(commitSha, expected);
  return result;
}

function rejectClaim(store, claim, reason, evaluation) {
  if (reason === 'write-conflict' || reason === 'REBASE') {
    return store.transitionClaim(claim.id, 'ARMED', {}, { spendBudget: false, cause: 'rebase' });
  }
  if (evaluation?.outcome === 'UNKNOWN') {
    return store.transitionClaim(claim.id, 'ARMED', {}, { spendBudget: false, cause: 'infra' });
  }
  const failed = evaluation?.receipts.find(r => !r.passed && !store.getProbe(r.probeId)?.holdout);
  return store.transitionClaim(claim.id, claim.repairBudgetRemaining > 0 ? 'REPAIR' : 'QUARANTINE', {
    lastWitnessPath: failed?.witnessPath,
    lastFailureSummary: failed?.stderrPreview || (evaluation?.overfitDetected ? 'Holdout failed' : null),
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
  const certify = async (batch, commitSha) => {
    // Prefix trials retain existing guarantees but omit claims whose fixes
    // have yet to be applied. Collateral PROVEN claims have no admission.
    const included = new Set(batch.map(ch => ch.claimId));
    let passed = true;
    for (const claim of standing) {
      if (claim.state === 'PROVEN' && pendingIds.has(claim.id) && !included.has(claim.id)) continue;
      const ev = await probeMod.evaluateClaimProbes({
        store, repoDir, commitSha, claim, requireComplete: true, jobs: flags.jobs, forceRun: true,
      });
      if (!ev.passed) passed = false;
    }
    if (flags['verify-cmd']) {
      const probe = { id: 'P-GLOBAL-VERIFY-CMD', command: flags['verify-cmd'], pure: false };
      const { receipt } = await probeMod.evaluateProbe({ store, repoDir, commitSha, probe });
      if (!receipt.passed) passed = false;
    }
    return passed;
  };

  const tipPassed = await certify(pendingChanges, tip);
  let result;
  if (pendingChanges.length) {
    if (store.getFrontier().candidateHead !== candidateHead) throw new Error('Candidate changed during promotion');
    result = await trainMod.advanceVerifiedTrain({
      store, repoDir, pendingChanges, isolationMode: 'bisect', syncCandidate: true,
      batchVerifierFn: (batch, sha) => sha === tip ? tipPassed : certify(batch, sha),
    });
  } else {
    // Empty journal (including pre-journal stores): publish only the exact
    // certified tip, without reconstructing a chain from claim creation order.
    result = { advancedTo: null, promotedIds: [], quarantinedIds: [], deferredRebaseIds: [], conflicts: [] };
    if (tipPassed) {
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
    for (const c of standing) {
      if (c.state === 'PROVEN' && store.getClaim(c.id).state === 'PROVEN') store.transitionClaim(c.id, 'LANDED');
    }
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
      'Self-Loop v3 (Warp Kernel) — Deterministic Oracle & Incremental Behavioral Claim Engine',
      'Commands (`self-loop` or `warp`):',
      '  self-loop init [--repo <dir>]                                          Initialize .warp store & auto-detect agent CLIs',
      '  self-loop fix --id <id> --title "<t>" --probe "<cmd>" [--scope <f,..>] [--reads <f,..>] [--twin <cassette>] Register bug/feature claim + probe in one step',
      '  self-loop matrix [--base <sha>] [--json]                               Run Failure Matrix: moot fixed bugs & cluster root causes',
      '  self-loop pack --claim <id> [--role builder|prober] [--json]           Compile prompt-cacheable context pack (hides holdouts)',
      '  self-loop selfcheck --claim <id> [--manifest <path>]                   Run visible probes on the current worktree',
      '  self-loop strength --claim <id> [--commit <sha>] [--max-mutants <n>]  Measure JS/TS mutation strength',
      '  self-loop twin record|replay --cassette <path> --boundary <name> --request <json> [--response <json>]',
      '  self-loop twin drift --cassette <path> --live-cmd "<cmd>"             JSON {boundary, request} on stdin, JSON response on stdout',
      '  self-loop verify --claim <id> [--commit <sha>] [--json]                Clean-checkout Kernel observation + holdout check',
      '  self-loop challenge --claim <id> --commit <sha> [--cmd "<cmd>"]        Zero-veto adversarial challenge adjudication',
      '  self-loop admit --claim <id> --commit <sha> [--base <sha>] [--json]    Admit candidate via OCC + cluster sweep (--sweep for all)',
      '  self-loop promote [--verify-cmd "<cmd>"] [--target <branch>] [--json]  Advance Verified Head (with bisect isolation) & update branch',
      '  self-loop run [--max-ticks <n>] [--concurrency <k>] [--target <br>]    Autonomous incremental execution loop',
      '  self-loop intent [add|show] / check / debt / status',
    ].join('\n'));
    return 0;
  }

  const repoDir = path.resolve(flags.repo ?? process.cwd());
  const stateDir = path.resolve(flags.state ?? path.join(repoDir, '.warp'));
  if (cmd === 'twin') return runTwin(repoDir, sub, flags);
  if (cmd === 'selfcheck') return selfcheck(repoDir, stateDir, flags);
  if (cmd === 'check') {
    const g = graphMod.scanModuleGraph(repoDir);
    const lv = graphMod.checkLayerViolations(g);
    const ok = lv.ok;
    console.log(flags.json ? JSON.stringify({ ok, findings: lv.violations }, null, 2) : ok ? 'WARP CHECK: CLEAN' : `WARP CHECK FAILED:\n${lv.violations.map((f) => `  ${f.from} -> ${f.to}: ${f.fixHint}`).join('\n')}`);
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
        const d = intentMod.ingestOwnerDirective(store, {
          id: flags.id ?? `D-${Date.now()}`,
          wordId: flags.word ?? 'W-owner',
          rawText: flags.text,
          kind: flags.kind ?? 'goal',
          scope: flags.scope ? String(flags.scope).split(',') : ['*'],
        });
        const nsPath = path.join(stateDir, 'NORTH_STAR.md');
        fs.writeFileSync(nsPath, intentMod.renderNorthStar(store.listDecisions({ status: 'live' })), 'utf8');
        console.log(flags.json ? JSON.stringify(d, null, 2) : `Recorded Decision ${d.id}`);
        return 0;
      }
      console.log(intentMod.renderNorthStar(store.listDecisions()));
      return 0;
    }

    if (cmd === 'probe' && sub === 'add') {
      const p = store.putProbe({
        id: flags.id,
        surface: flags.surface ?? 'cli',
        command: flags.cmd,
        twinCassette: flags.twin,
        reads: flags.reads ? String(flags.reads).split(',') : [],
        holdout: Boolean(flags.holdout),
      });
      console.log(flags.json ? JSON.stringify(p, null, 2) : `Registered Probe ${p.id}`);
      return 0;
    }

    if (cmd === 'claim' && sub === 'add') {
      const c = store.putClaim({
        id: flags.id,
        title: flags.title ?? flags.id,
        requiredProbeIds: flags.probes ? String(flags.probes).split(',') : [],
        scope: flags.scope ? String(flags.scope).split(',') : [],
        risk: flags.risk ? Number(flags.risk) : 0.2,
      });
      console.log(flags.json ? JSON.stringify(c, null, 2) : `Registered Claim ${c.id}`);
      return 0;
    }

    if (cmd === 'fix') {
      const claimId = String(flags.id);
      const scope = flags.scope ? String(flags.scope).split(',') : [];
      const reads = flags.reads ? String(flags.reads).split(',') : [];
      const probeId = flags['probe-id'] ?? `P-${claimId}`;
      const requiredProbeIds = [probeId];
      store.putProbe({
        id: probeId,
        surface: flags.surface ?? 'cli',
        command: flags.probe,
        twinCassette: flags.twin,
        reads,
        holdout: false,
      });
      if (flags['holdout-probe']) {
        const hId = `${probeId}-holdout`;
        store.putProbe({
          id: hId,
          surface: flags.surface ?? 'cli',
          command: flags['holdout-probe'],
          twinCassette: flags.twin,
          reads,
          holdout: true,
        });
        requiredProbeIds.push(hId);
      }
      const c = store.putClaim({
        id: claimId,
        title: flags.title ?? claimId,
        requiredProbeIds,
        scope,
        risk: flags.risk ? Number(flags.risk) : 0.2,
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
      const pack = packMod.compileContextPack({
        store,
        repoDir,
        claim,
        role: flags.role ?? 'builder',
        tokenBudget: flags.budget ? Number(flags.budget) : 3000,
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
      const front = store.getFrontier();
      const headSha = gitSha(repoDir, flags.commit);
      const baseSha = flags.base ? gitSha(repoDir, flags.base) : gitSha(repoDir, `${headSha}^1`);
      if (!front.verifiedHead) store.setVerifiedHead(baseSha, null);
      if (!front.candidateHead) store.setCandidateHead(baseSha, null);

      if (claim.state === 'OPEN') claim = store.transitionClaim(claim.id, 'ARMED');
      if (claim.state === 'ARMED') claim = store.transitionClaim(claim.id, 'RACING');

      const verify = commitSha => probeMod.evaluateClaimProbes({
        store, repoDir, commitSha, claim, requireComplete: true, jobs: flags.jobs,
      });
      const ev = await verify(headSha);
      if (!ev.passed) {
        const updated = rejectClaim(store, claim, 'probe-red', ev);
        const out = { admitted: false, outcome: ev.outcome, state: updated.state, overfitDetected: ev.overfitDetected, repairBudgetRemaining: updated.repairBudgetRemaining };
        console.log(flags.json ? JSON.stringify(out, null, 2) : `ADMIT REFUSED (${updated.state}): probes failed on ${headSha.slice(0, 10)}`);
        return 1;
      }

      const diff = inspectCommitDiff(repoDir, baseSha, headSha);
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
        tokensUsed: flags.tokens ? Number(flags.tokens) : 0,
      });
      if (flags.tokens) {
        store.recordTokenUsage({
          claimId: claim.id,
          role: 'builder',
          vendor: change.vendor,
          model: change.model,
          tokens: Number(flags.tokens),
          cacheHitTokens: flags['cache-tokens'] ? Number(flags['cache-tokens']) : 0,
        });
      }

      let rebased;
      const adm = await admitChange(store, repoDir, change, async ({ commitSha }) => {
        rebased = await verify(commitSha);
        return rebased.passed;
      });
      if (!adm.admitted) {
        const updated = rejectClaim(store, claim, adm.reason, rebased);
        console.log(flags.json ? JSON.stringify({ ...adm, state: updated.state, repairBudgetRemaining: updated.repairBudgetRemaining }, null, 2) : `ADMIT CONFLICT (${adm.reason}) -> ${updated.state}`);
        return 1;
      }

      updateGitRef(repoDir, 'refs/warp/candidate', adm.newCandidateHead);
      store.transitionClaim(claim.id, 'PROVEN');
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
      console.log([
        `=== Self-Loop v3 (Warp Kernel) ===`,
        `Verified Head   : ${snap.frontier.verifiedHead ?? '-'}`,
        `Candidate Head  : ${snap.frontier.candidateHead ?? '-'}`,
        `Claims          : ${snap.totalClaims} total | ${snap.verifiedCount} verified | ${snap.mootCount} moot | ${snap.quarantinedCount} quarantined`,
        `Efficiency      : ${snap.tokensPerVerifiedClaim} tokens/claim | ${snap.avgHandoffsPerVerifiedClaim} handoffs/claim | cache ${(snap.promptCacheHitRate * 100).toFixed(1)}%`,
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
