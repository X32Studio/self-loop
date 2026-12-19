// Oracle checkout isolation, store concurrency, merge-first train bisection, T2 mutation arena & failure-matrix clustering.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { cleanGitEnv, computeEvidenceKey, normalizeClaim, normalizeProbe, normalizeSetup, sha256 } from '../src/schema.mjs';
import { openStore } from '../src/store.mjs';
import { scoreRisk } from '../src/risk.mjs';
import { compileContextPack, writeSelfcheckManifest, SELFCHECK_MANIFEST_FILENAME } from '../src/pack.mjs';
import { buildStandingDecisionClaims, checkWriteFences } from '../src/intent.mjs';
import { adjudicateChallenge, certifyStanding, evaluateClaimProbes, evaluateProbe } from '../src/probe.mjs';
import { buildFailureMatrix, checkClaimSatisfied, sweepCollateralFixes } from '../src/cluster.mjs';
import { admitToCandidateTrain, advanceVerifiedTrain, checkOccCompatibility, settleProvisionalClaims } from '../src/train.mjs';
import { collectChangedFiles, createAgentRunner, createWorktreePool, inspectCommitDiff, parseAgentOutput } from '../src/runners.mjs';
import { runKernelTick, runUntilIdle } from '../src/scheduler.mjs';
import * as probeMod from '../src/probe.mjs';
import * as clusterMod from '../src/cluster.mjs';
import * as trainMod from '../src/train.mjs';
import * as packMod from '../src/pack.mjs';
import * as intentMod from '../src/intent.mjs';
import * as graphMod from '../src/graph.mjs';
import { createTempGitRepoFixture } from './helpers/repo-fixture.mjs';
import { scratch, events, eventsOf, sql } from './helpers/store-fixture.mjs';
import { checkFixedHead } from './helpers/steady-state.mjs';

const CLI = path.resolve(import.meta.dirname, '../src/cli.mjs');
const BIN = path.resolve(import.meta.dirname, '../bin/self-loop');
const STORE_URL = new URL('../src/store.mjs', import.meta.url).href;
const env = cleanGitEnv({ NODE_TEST_CONTEXT: null });
const BASIC_HOOKS = {
  evaluateProbe: probeMod.evaluateProbe, evaluateClaimProbes: probeMod.evaluateClaimProbes,
  adjudicateChallenge: probeMod.adjudicateChallenge, runShellCommand: probeMod.runShellCommand,
};
const FULL_HOOKS = { ...probeMod, ...clusterMod, ...trainMod, ...packMod, ...intentMod, ...graphMod };

function repo(t, initialFiles = {}, { inRepoState = false } = {}) {
  const fx = createTempGitRepoFixture(t, initialFiles);
  const s = scratch(t);
  const stateDir = inRepoState ? path.join(fx.repoDir, '.warp') : s.stateDir;
  const open = (dir = stateDir, opts) => s.open(dir, opts);
  const writeMap = (updates) => { for (const [f, v] of Object.entries(updates)) fx.write(f, v); };
  const commitOn = (onto, message, updates = {}, edit = null) => {
    fx.git('checkout', '-q', '--detach', onto);
    writeMap(updates);
    if (edit) edit();
    const sha = fx.commit(message);
    fx.git('checkout', '-q', '--detach', fx.baseSha);
    return sha;
  };
  const filesAt = (sha) => fx.git('ls-tree', '-r', '--name-only', sha).split('\n');
  return { ...fx, open, stateDir, writeMap, commitOn, filesAt };
}

function oracleCliFixture(t, files = {}) {
  const fx = repo(t, { '.gitignore': '.warp/\nnode_modules/\n.venv/\n', value: 'base\n', ...files }, { inRepoState: true });
  const store = fx.open();
  const commit = (changes) => fx.commit('fixture', changes);
  const cli = (args, status = 0) => {
    const r = spawnSync(BIN, [...args, '--json'], { cwd: fx.repoDir, encoding: 'utf8', env });
    assert.equal(r.status, status, [args.join(' '), r.stderr, r.stdout].join('\n'));
    return JSON.parse(r.stdout);
  };
  const candidate = (changes) => {
    fx.git('switch', '--detach', fx.baseSha);
    const sha = commit(changes);
    fx.git('switch', 'main');
    return sha;
  };
  const observe = (probe, extra) => evaluateProbe({ store, repoDir: fx.repoDir, commitSha: fx.baseSha, probe, ...extra });
  return { root: fx.root, repoDir: fx.repoDir, store, git: fx.git, cli, base: fx.baseSha, write: fx.write, commit, candidate, observe };
}

function trackAFixture(t) {
  const fx = repo(t, { value: 'base', oracle: 'grep -qx base value' });
  const store = fx.open();
  store.setVerifiedHead(fx.baseSha, null);
  store.setCandidateHead(fx.baseSha, null);
  const commit = (files) => fx.commit('update', files);
  const observe = (probe, options) => evaluateProbe({ store, repoDir: fx.repoDir, commitSha: fx.baseSha, probe, ...options });
  const certify = (options) => certifyStanding({ store, repoDir: fx.repoDir, commitSha: fx.baseSha, ...options });
  const claim = (id, requiredProbeIds, state = 'LANDED', extra) => store.putClaim({ id, requiredProbeIds, state, ...extra });
  return { root: fx.root, store, repoDir: fx.repoDir, git: fx.git, base: fx.baseSha, commit, observe, certify, claim };
}

function track1Fixture(t) {
  const fx = repo(t, { 'src/value': 'clean', other: 'outside projection' });
  const store = fx.open();
  const options = { repoDir: fx.repoDir, store, commitSha: fx.baseSha };
  const setup = (step) => fs.writeFileSync(path.join(store.rootDir, 'config.json'),
    JSON.stringify({ probe: { setup: [{ id: 'build', reads: ['src'], ...step }] } }));
  const observe = (probe, extra) => evaluateProbe({ ...options, probe, ...extra });
  return { dir: fx.root, git: fx.git, write: fx.write, options, store, setup, observe };
}

function kernel(t, files) {
  const fx = repo(t, files);
  const store = fx.open();
  store.setVerifiedHead(fx.baseSha, null);
  store.setCandidateHead(fx.baseSha, null);
  const workPool = createWorktreePool(fx.repoDir, path.join(fx.stateDir, 'wt'));
  const runState = { parked: new Set(), redAt: new Map() };
  const args = (runner, { hooks = FULL_HOOKS, config = {}, pool = workPool } = {}) => (
    { store, repoDir: fx.repoDir, runner, workPool: pool, hooks, config: { runState, ...config } });
  return {
    root: fx.root, repoDir: fx.repoDir, git: fx.git, write: fx.writeMap,
    commitOn: (base, updates = {}, edit = null) => fx.commitOn(base, 'change', updates, edit),
    baseSha: fx.baseSha, store, workPool,
    tick: (runner, options) => runKernelTick(args(runner, options)),
    idle: (runner, options) => runUntilIdle(args(runner, options)),
    show: (sha, file) => fx.git('show', `${sha}:${file}`),
  };
}

test('schema preserves declared risk, witness metadata and evidence defaults', () => {
  const c = normalizeClaim({ id: 'c', state: 'CONTESTED', risk: 0.3, lastWitnessPath: ' log ', lastFailureSummary: 'x'.repeat(3000) });
  assert.equal(normalizeClaim({ ...c, risk: 0.9 }).declaredRisk, 0.3);
  assert.equal(c.lastWitnessPath, 'log');
  assert.equal(c.lastFailureSummary.length, 2000);
  assert.equal(normalizeProbe({ id: 'p', command: 'true', twinCassette: ' f ' }).twinCassette, 'f');
  const base = { probeId: 'p', command: 'true', inputClosureHash: 'tree' };
  const key = computeEvidenceKey(base);
  assert.equal(key, computeEvidenceKey({ ...base, cwd: '.', timeoutMs: 30_000, dependencyDigest: 'none' }));
  for (const extra of [{ cwd: 'src' }, { timeoutMs: 999 }, { dependencyDigest: 'xxx' }]) {
    assert.notEqual(key, computeEvidenceKey({ ...base, ...extra }));
  }
});

test('checkout exposes detached HEAD and private index, including from a linked worktree', async t => {
  const { store, root, git, base } = oracleCliFixture(t);
  const repoDir = path.join(root, 'linked');
  git('worktree', 'add', '--detach', repoDir, base);
  fs.writeFileSync(path.join(repoDir, 'dirty'), 'dirty');
  git('-C', repoDir, 'add', 'dirty');
  const command = `test "$(git rev-parse HEAD)" = ${base} && git ls-files | grep -qx value &&
    test -z "$(git status --porcelain)" && git rm --cached value && ! test -e dirty`;
  const { receipt } = await evaluateProbe({ store, repoDir, commitSha: base, probe: { id: 'git', command } });
  assert.equal(receipt.passed, true, receipt.stderrPreview);
  assert.equal(git('-C', repoDir, 'status', '--porcelain'), 'A  dirty');
  assert.equal(git('status', '--porcelain'), '');
});

test('dependency evidence follows only linked roots at depth zero through two', async t => {
  const { observe, write } = oracleCliFixture(t, {
    'apps/a/main': 'app', 'acceptance/b/main': 'test', 'x/y/z/main': 'deep', 'packages/p/main': 'package',
  });
  const probe = { id: 'deps', command: 'true' };
  write('x/y/z/node_modules/ignore', 'ignored');
  const first = await observe(probe);
  assert.equal(first.receipt.dependencyDigest, 'none');
  assert.equal(first.receipt.witnessPath, null);
  let previous = first.receipt.evidenceKey;
  for (const dir of ['node_modules', '.venv', 'apps/a/node_modules', 'acceptance/b/node_modules', 'packages/p/node_modules']) {
    write(dir + '/flag', 'present');
    const result = await observe(probe);
    assert.equal(result.cacheHit, false);
    assert.notEqual(result.receipt.evidenceKey, previous);
    previous = result.receipt.evidenceKey;
    assert.equal((await observe({ id: dir, command: 'test -L ' + dir + ' && test -f ' + dir + '/flag' })).receipt.passed, true);
  }
  assert.equal((await observe(probe)).cacheHit, true);
  write('node_modules/new-package/main', 'new');
  assert.equal((await observe(probe)).cacheHit, false);
});

test('receipt keeps bounded dual-stream head and tail, scrubbed before preview truncation', async t => {
  const { observe, store } = oracleCliFixture(t);
  const command = `node -e 'console.log("out-start", "a".repeat(50000), "out-end");
    console.error("err-start", "b".repeat(50000), process.cwd(), require("path").dirname(process.cwd()), "err-end");process.exitCode=1'`;
  const { receipt } = await observe({ id: 'noise', command });
  assert.equal(receipt.witnessPath, path.join(store.rootDir, 'witness', receipt.id + '.log'));
  const log = fs.readFileSync(receipt.witnessPath, 'utf8');
  assert.ok(log.length < 17000);
  assert.match(log, /out-start.*out-end.*err-start.*err-end/s);
  assert.doesNotMatch(log, /warp-probe-/);
  assert.match(receipt.stderrPreview, /<checkout> <checkout> err-end$/);
  assert.equal(receipt.stderrPreview.length, 500);
  assert.equal(receipt.stdoutDigest, sha256('out-start ' + 'a'.repeat(50000) + ' out-end\n'));
  assert.ok((await observe({ id: 'silent', command: 'false' })).receipt.witnessPath);
});

test('claim verdicts distinguish missing, quarantined, incomplete and reproducible red evidence', async t => {
  const { store, repoDir, base } = oracleCliFixture(t);
  for (const id of ['green', 'red', 'flaky', 'hidden']) {
    store.putProbe({ id, command: id === 'red' ? 'false' : 'true', flaky: ['hidden', 'flaky'].includes(id), holdout: id === 'hidden' });
  }
  const check = (requiredProbeIds, extra) => evaluateClaimProbes({
    store, repoDir, commitSha: base, claim: { requiredProbeIds }, ...extra,
  });
  for (const ids of [[], ['missing'], ['flaky'], ['green', 'hidden'], ['green', 'missing']]) {
    const r = await check(ids);
    assert.deepEqual([r.passed, r.complete, r.outcome], [false, false, 'UNKNOWN']);
  }
  const mixed = await check(['green', 'flaky']);
  assert.deepEqual([mixed.outcome, mixed.complete], ['PASS', false]);
  assert.equal((await check(['green', 'flaky'], { requireComplete: true })).outcome, 'UNKNOWN');
  assert.equal((await check(['green', 'hidden'], { includeHoldout: false, requireComplete: true })).outcome, 'PASS');
  assert.equal((await check(['green', 'red'])).outcome, 'FAIL');
});

test('claim jobs cap concurrent observers and preserve receipt order', async t => {
  const { root, store, repoDir, base } = oracleCliFixture(t);
  const log = path.join(root, 'events');
  const ids = ['p0', 'p1', 'p2', 'p3'];
  for (const id of ids) store.putProbe({ id, command: 'echo start >> "$LOG"; sleep 0.2; echo end >> "$LOG"' });
  const result = await evaluateClaimProbes({
    store, repoDir, commitSha: base, claim: { requiredProbeIds: ids }, jobs: 2, env: { LOG: log },
  });
  let running = 0;
  let peak = 0;
  for (const event of fs.readFileSync(log, 'utf8').trim().split('\n')) {
    running += event === 'start' ? 1 : -1;
    peak = Math.max(peak, running);
  }
  assert.equal(peak, 2);
  assert.deepEqual(result.receipts.map(r => r.probeId), ids);
});

test('challenge dedup follows resolved candidate and strict blocking requires a green witness', async t => {
  const { store, repoDir, base, commit } = oracleCliFixture(t);
  const red = commit({ value: 'red' });
  const green = commit({ value: 'green' });
  const check = (id, candidateSha, siblingCandidateShas = [], command = 'grep -qx green value') => adjudicateChallenge({
    store, repoDir, candidateSha, baseSha: base, siblingCandidateShas, requireGreenWitness: true,
    challenge: { id, claimId: 'c', probe: { id: 'p-' + id, command } },
  });
  const unwitnessed = await check('never', red, [green], 'exit 1');
  assert.deepEqual([unwitnessed.disposition, unwitnessed.reason, unwitnessed.greenWitness], ['NOTE', 'unwitnessed-red-probe', false]);
  assert.equal(store.getProbe('p-never'), null);
  const verdict = await check('bad', red, [base, green, 'must-not-be-resolved']);
  assert.deepEqual([verdict.disposition, verdict.basePassed, verdict.siblingPassed, verdict.greenWitness], ['BLOCK', false, true, true]);
  assert.equal((await check('duplicate', red)).duplicateOf, 'bad');
  assert.equal((await check('good', 'HEAD')).reason, 'probe-passes-on-candidate');
  assert.equal((await check('same', green)).disposition, 'DEDUP');
});

test('matrix normalizes nested temporary paths and groups concrete failures across scopes with bounded jobs', async t => {
  const { store, repoDir, base } = oracleCliFixture(t);
  const claims = ['a', 'b', 'c'].map(id => {
    store.putProbe({ id, command: 'false', reads: [id] });
    store.putProbe({ id: 'shared', command: 'true' });
    return store.putClaim({ id, scope: [id], requiredProbeIds: [id, 'shared'] });
  });
  let running = 0, peak = 0, shared = 0;
  async function evaluateProbeFn({ probe }) {
    if (probe.id === 'shared') shared++;
    peak = Math.max(peak, ++running);
    await new Promise(resolve => setTimeout(resolve, 10));
    running--;
    const file = '/private/var/folders/tmp/nested/sub/warp-probe-' + probe.id + '/tree/lib.js';
    return { receipt: { passed: probe.id === 'shared', stderrPreview: 'TypeError: invalid session token\n at auth (' + file + ':3:9)' } };
  }
  const r = await buildFailureMatrix({ store, repoDir, baseSha: base, claims, evaluateProbeFn, jobs: 2 });
  assert.equal(peak, 2);
  assert.equal(shared, 1);
  assert.deepEqual(r.clusters.map(c => c.claimIds), [['a', 'b', 'c']]);
  const options = { store, repoDir, candidateSha: base, evaluateProbeFn: async () => ({ receipt: { passed: true } }) };
  assert.equal(await checkClaimSatisfied({ ...options, claim: claims[0] }), true);
  assert.equal(await checkClaimSatisfied({ ...options, claim: { requiredProbeIds: [] } }), false);
  assert.equal(await checkClaimSatisfied({ ...options, claim: { requiredProbeIds: ['missing'] } }), false);
  const sweep = await sweepCollateralFixes({ ...options, primaryClaimId: 'a', changeId: 'fix', jobs: 2 });
  assert.deepEqual(sweep.satisfiedClaimIds, ['b', 'c']);
});

test('fix defaults to whole-tree reads and twin record/replay/drift feed cassette-aware evidence', t => {
  const { store, cli, write } = oracleCliFixture(t);
  const cassette = ['--cassette', 'session.jsonl'];
  const request = [...cassette, '--boundary', 'echo', '--request', '{"n":7}'];
  cli(['twin', 'record', ...request, '--response', '{"n":7}']);
  assert.deepEqual(cli(['twin', 'replay', ...request]).response, { n: 7 });
  assert.equal(cli(['twin', 'drift', ...cassette, '--live-cmd', 'echo "$WARP_TWIN_REQUEST"']).drifted, false);
  assert.equal(cli(['twin', 'drift', ...cassette, '--cmd', 'echo null'], 1).mismatches.length, 1);
  cli(['fix', '--id', 'C', '--scope', 'value', '--probe', 'grep -q echo "$WARP_TWIN_CASSETTE"', '--twin', 'session.jsonl']);
  assert.deepEqual(store.getProbe('P-C').reads, []);
  const verify = ['verify', '--claim', 'C'];
  const first = cli(verify).receipts[0];
  assert.equal(cli(verify).cacheHits, 1);
  write('session.jsonl', '');
  const next = cli(verify, 1);
  assert.equal(next.cacheHits, 0);
  assert.notEqual(next.receipts[0].envHash, first.envHash);
  cli(['fix', '--id', 'D', '--reads', 'value,other', '--probe', 'true']);
  assert.deepEqual(store.getProbe('P-D').reads, ['value', 'other']);
});

test('selfcheck snapshots staged, unstaged, deleted and new files without touching index or exposing holdouts', t => {
  const { repoDir, root, cli, write, git, store, base } = oracleCliFixture(t, { gone: 'yes' });
  const marker = path.join(root, 'holdout-ran');
  cli(['fix', '--id', 'C', '--probe', 'grep -qx dirty value && test -f extra && test ! -e gone && test ! -e .warp',
    '--holdout-probe', 'touch "' + marker + '"; exit 1']);
  write('value', 'staged');
  git('add', 'value');
  write('value', 'dirty');
  write('extra', 'new');
  fs.unlinkSync(path.join(repoDir, 'gone'));
  const index = () => fs.readFileSync(path.join(repoDir, '.git/index'));
  const before = index();
  const args = ['selfcheck', '--claim', 'C'];
  const result = cli(args);
  assert.equal(result.outcome, 'PASS');
  assert.equal(result.holdoutEvaluated, false);
  assert.equal(JSON.stringify(result).includes('holdout-ran'), false);
  assert.equal(result.receipts.length, 1);
  assert.equal(store.listReceiptsForCommit(result.commitSha).length, 0);
  assert.notEqual(result.commitSha, base);
  cli(['pack', '--claim', 'C', '--manifest', 'check.json']);
  const manifest = fs.readFileSync(path.join(repoDir, 'check.json'), 'utf8');
  assert.doesNotMatch(manifest, /holdout-ran|P-C-holdout/);
  assert.equal(cli([...args, '--manifest', 'check.json']).passed, true);
  write('.warp-selfcheck.json', JSON.stringify({ claimId: 'C', visibleProbes: [store.getProbe('P-C'), store.getProbe('P-C-holdout')] }));
  assert.equal(cli(args).receipts.length, 1);
  assert.equal(fs.existsSync(marker), false);
  assert.deepEqual(index(), before);
  assert.equal(git('rev-parse', 'HEAD'), base);
  assert.equal(git('show', ':value'), 'staged');
});

test('strength measures real mutants on the requested commit without mutating local files', t => {
  const { cli, repoDir, write, base } = oracleCliFixture(t, { 'lib.mjs': 'export const valid = x => x >= 2;\n' });
  cli(['fix', '--id', 'logic', '--scope', 'lib.mjs', '--probe',
    `node -e "import('./lib.mjs').then(m=>process.exit(m.valid(1) || !m.valid(2) ? 1 : 0))"`]);
  write('lib.mjs', 'dirty');
  const r = cli(['strength', '--claim', 'logic', '--commit', base, '--max-mutants', '1']);
  assert.deepEqual(r.targetFiles, ['lib.mjs']);
  assert.deepEqual(r.baselineFailedProbeIds, []);
  assert.equal(r.total, 1);
  assert.equal(r.killed, 1);
  assert.equal(fs.readFileSync(path.join(repoDir, 'lib.mjs'), 'utf8'), 'dirty');
});

test('admit excludes historical writes and only sweeps unclustered claims on request', t => {
  const { cli, store, git, commit, base } = oracleCliFixture(t);
  cli(['init']);
  cli(['fix', '--id', 'other', '--probe', 'true']);
  cli(['fix', '--id', 'first', '--probe', 'test -f value']);
  const first = commit({ value: 'first' });
  assert.deepEqual(cli(['admit', '--claim', 'first', '--commit', first, '--base', base]).collateralSaved, []);
  assert.equal(store.getClaim('other').state, 'OPEN');
  cli(['promote']);
  cli(['fix', '--id', 'second', '--probe', 'grep -qx second value']);
  const second = commit({ value: 'second' });
  const adm = cli(['admit', '--claim', 'second', '--commit', second, '--base', first, '--sweep']);
  assert.equal(adm.newCandidateHead, git('rev-parse', 'HEAD'));
  assert.deepEqual(adm.collateralSaved, ['other']);
  assert.equal(store.getClaim('other').state, 'PROVEN');
});

test('write conflicts re-arm without repair cost and disjoint merges still undergo verification', t => {
  const { cli, store, base, candidate } = oracleCliFixture(t);
  cli(['init']);
  const trunk = candidate({ value: 'trunk' });
  const conflict = candidate({ value: 'different' });
  const disjoint = candidate({ other: 'new' });
  for (const [id, command] of [['trunk', 'true'], ['conflict', 'true'], ['bad', 'grep -qx base value || { echo regression >&2; exit 1; }']]) {
    cli(['fix', '--id', id, '--probe', command]);
  }
  const admit = (id, sha, code) => cli(['admit', '--claim', id, '--base', base, '--commit', sha], code);
  assert.equal(admit('trunk', trunk, 0).admitted, true);
  assert.equal(admit('conflict', conflict, 1).reason, 'write-conflict');
  const c = store.getClaim('conflict');
  assert.deepEqual([c.state, c.repairBudgetRemaining], ['ARMED', 1]);
  assert.equal(admit('bad', disjoint, 1).reason, 'verification-failed');
  assert.equal(store.getFrontier().candidateHead, trunk);
  assert.equal(store.getClaim('bad').lastFailureSummary, 'regression');
  assert.match(fs.readFileSync(store.getClaim('bad').lastWitnessPath, 'utf8'), /regression/);
});

test('promote checks all standing obligations and verify-cmd on the exact candidate even with no admissions', t => {
  const { cli, root, store, candidate, git, base } = oracleCliFixture(t);
  cli(['init']);
  const tip = candidate({ value: 'candidate' });
  store.setCandidateHead(tip, base);
  const log = path.join(root, 'checked');
  const states = ['MOOT', 'PROVEN', 'LANDED'];
  for (const state of states) {
    store.putProbe({ id: state, command: `echo ${state} $(git rev-parse HEAD) >> "${log}"; true` });
    store.putClaim({ id: state, state, requiredProbeIds: [state] });
  }
  const promote = ['promote', '--target', 'release', '--verify-cmd'];
  const verify = `echo global $(git rev-parse HEAD) >> "${log}"`;
  assert.equal(cli([...promote, verify + '; exit 1'], 1).advancedTo, null);
  assert.equal(store.getFrontier().verifiedHead, base);
  assert.equal(git('branch', '--list', 'release'), '');
  const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(lines.length, 4);
  assert.deepEqual(lines.slice(0, 3).sort(), [...states].sort().map(s => s + ' ' + tip));
  assert.equal(lines[3], 'global ' + tip);
  for (const id of states) {
    const probe = store.getProbe(id);
    store.putProbe({ ...probe, command: 'false' }, { allowSupersede: true });
    assert.equal(cli([...promote, verify], 1).advancedTo, null);
    store.putProbe(probe, { allowSupersede: true });
  }
  assert.equal(cli([...promote, verify]).advancedTo, tip);
  assert.equal(git('rev-parse', 'release'), tip);
  assert.equal(store.getClaim('PROVEN').state, 'LANDED');
});

test('checked-out publication defers overlapping edits and preserves disjoint staged changes on fast-forward', t => {
  const { cli, store, repoDir, git, write, candidate, base } = oracleCliFixture(t, { other: 'old' });
  cli(['init']);
  const tip = candidate({ value: 'release' });
  store.setCandidateHead(tip, base);
  write('value', 'local');
  git('add', 'value');
  const args = ['promote', '--target', 'main'];
  assert.equal(cli(args, 1).syncDeferred, true);
  assert.equal(git('rev-parse', 'HEAD'), base);
  assert.equal(git('show', ':value'), 'local');
  assert.equal(fs.readFileSync(path.join(repoDir, 'value'), 'utf8'), 'local');
  git('restore', '--staged', '--worktree', 'value');
  write('other', 'local');
  git('add', 'other');
  assert.equal(cli(args).published, true);
  assert.equal(git('rev-parse', 'main'), tip);
  assert.equal(git('show', ':other'), 'local');
  assert.equal(git('diff', '--cached', '--name-only'), 'other');
});

test('publication refuses a target moved during certification and a divergent branch', t => {
  const { cli, store, git, candidate, repoDir, base } = oracleCliFixture(t);
  cli(['init']);
  const tip = candidate({ value: 'tip' });
  const other = candidate({ value: 'other' });
  store.setCandidateHead(tip, base);
  git('branch', 'release', base);
  const args = ['promote', '--target', 'release'];
  const move = `git -C "${repoDir}" update-ref refs/heads/release ${other} ${base}`;
  assert.equal(cli([...args, '--verify-cmd', move], 1).reason, 'target-changed');
  assert.equal(cli(args, 1).reason, 'non-fast-forward');
  assert.equal(git('rev-parse', 'release'), other);
});

test('promotion certifies the integrated tip in admission order even when claims were registered in reverse', t => {
  const { cli, git, store, candidate, base } = oracleCliFixture(t);
  cli(['init']);
  const left = candidate({ left: 'a' });
  const right = candidate({ right: 'b' });
  for (const id of ['right', 'left']) cli(['fix', '--id', id, '--probe', 'test -f ' + id]);
  const admit = (id, head) => cli(['admit', '--claim', id, '--commit', head, '--base', base, '--change-id', 'change-' + id]);
  admit('left', left);
  const tip = admit('right', right).newCandidateHead;
  assert.notEqual(tip, right);
  assert.equal(git('rev-parse', tip + '^'), left);
  if (typeof store.listAdmissions === 'function') {
    assert.deepEqual(store.listAdmissions({ unpromotedOnly: true }).map(row => row.integratedSha), [left, tip]);
  }
  const result = cli(['promote', '--verify-cmd', `test "$(git rev-parse HEAD)" = ${tip} && test -f left && test -f right`]);
  assert.equal(result.advancedTo, tip);
  assert.deepEqual(store.getFrontier(), { candidateHead: tip, verifiedHead: tip });
  assert.equal(store.getClaim('left').state, 'LANDED');
  assert.equal(store.getClaim('right').state, 'LANDED');
  assert.equal(git('rev-parse', 'refs/warp/verified'), tip);
  if (typeof store.listAdmissions === 'function') {
    assert.deepEqual(result.promotedIds, ['change-left', 'change-right']);
    assert.deepEqual(store.listAdmissions({ unpromotedOnly: true }), []);
  }
});


const libProbe = (file, expr) => `node -e "import('./${file}').then(m => process.exit(${expr} ? 0 : 1))"`;

// ---------------------------------------------------------------------------------------------
// Layer 0 · store
// ---------------------------------------------------------------------------------------------

test('store: 40 concurrent writer processes lose no write and number every event exactly once', async (t) => {
  const { root, open } = scratch(t);
  const stateDir = path.join(root, 'shared');
  const writer = `
    import { openStore } from ${JSON.stringify(STORE_URL)};
    const store = openStore(process.env.WARP_T_ROOT);
    for (let i = 0; i < 5; i++) {
      store.tx(() => {
        store.putClaim({ id: process.env.WARP_T_NAME + '-' + i });
        store.appendEvent('writer.tick', { i });
      });
    }
    store.close();
  `;
  // Nobody creates the store first: all 40 processes race to create the schema as well.
  const results = await Promise.all(Array.from({ length: 40 }, (_, n) => new Promise((resolve) => {
    const env = { ...process.env, WARP_T_ROOT: stateDir, WARP_T_NAME: `w${n}` };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', writer], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stderr }));
  })));
  assert.deepEqual(results.filter((r) => r.code !== 0).map((r) => r.stderr.slice(-300)), [], 'no writer may fail with SQLITE_BUSY');

  const store = open(stateDir);
  assert.equal(store.listClaims().length, 200);
  const log = events(store);
  assert.equal(log.filter((e) => e.type === 'writer.tick').length, 200);
  const seqs = log.map((e) => e.seq).sort((a, b) => a - b);
  assert.deepEqual(seqs, Array.from({ length: log.length }, (_, i) => i + 1), 'seq is unique and gapless across processes');
  store.appendEvent('after.the.storm', {});
  assert.equal(events(store).at(-1).seq, log.length + 1, 'the counter is durable, not per process');
});

test('store: a refused BEGIN IMMEDIATE leaves the transaction depth intact', (t) => {
  const { open } = scratch(t);
  const store = open(undefined, { busyTimeoutMs: 60 });
  const blocker = new DatabaseSync(store.dbPath);
  blocker.exec('BEGIN IMMEDIATE');
  assert.throws(() => store.putClaim({ id: 'blocked-1' }), /locked|busy/i);
  assert.throws(() => store.tx(() => store.putClaim({ id: 'blocked-2' })), /locked|busy/i);
  blocker.exec('ROLLBACK');

  // If the failed BEGIN had been counted, this would be a savepoint inside no transaction at all:
  // the throw would undo nothing and the later write would never reach another connection.
  assert.throws(() => store.tx(() => {
    store.putClaim({ id: 'rolled-back' });
    throw new Error('boom');
  }), /boom/);
  assert.ok(!store.getClaim('rolled-back'));
  store.tx(() => {
    store.putClaim({ id: 'committed' });
    store.appendEvent('after.lock', {});
  });
  const seen = blocker.prepare('SELECT id FROM claims ORDER BY id').all().map((row) => row.id);
  blocker.close();
  assert.deepEqual(seen, ['committed']);
  assert.deepEqual(events(store).map((e) => e.type), ['after.lock'], 'the commit happened, so its event was written');
});

test('store: events reach events.jsonl only after the outer COMMIT, and never for rolled-back work', (t) => {
  const { open, stateDir } = scratch(t);
  const store = open();
  store.putClaim({ id: 'seed' });
  const before = events(store).length;

  assert.throws(() => store.tx(() => {
    store.putClaim({ id: 'ghost' });
    store.appendEvent('ghost.event', {});
    throw new Error('abort');
  }), /abort/);
  assert.equal(events(store).length, before, 'a rolled-back transaction leaves no event behind');

  let seenInside = null;
  store.tx(() => {
    store.appendEvent('outer.first', {});
    seenInside = events(store).length;
    assert.throws(() => store.tx(() => {
      store.appendEvent('inner.dropped', {});
      throw new Error('inner abort');
    }), /inner abort/);
    store.tx(() => store.appendEvent('inner.kept', {}));
  });
  assert.equal(seenInside, before, 'nothing is written while the transaction is still open');
  const log = events(store);
  assert.deepEqual(log.slice(before).map((e) => e.type), ['outer.first', 'inner.kept']);
  assert.deepEqual(log.map((e) => e.seq), Array.from({ length: log.length }, (_, i) => i + 1));

  store.close();
  const reopened = open(stateDir);
  reopened.appendEvent('after.reopen', {});
  assert.equal(events(reopened).at(-1).seq, log.length + 1);
});

test('store: only a red probe spends the repair budget, and CONTESTED is a state and a disposition', (t) => {
  const store = scratch(t).open();
  store.putClaim({ id: 'c1' });
  store.transitionClaim('c1', 'ARMED');
  store.transitionClaim('c1', 'RACING');
  assert.equal(store.transitionClaim('c1', 'REPAIR', {}, { spendBudget: false, cause: 'infra' }).repairBudgetRemaining, 1);
  assert.equal(store.transitionClaim('c1', 'ARMED', {}, { spendBudget: false, cause: 'rebase' }).repairBudgetRemaining, 1);
  assert.equal(store.transitionClaim('c1', 'REPAIR').repairBudgetRemaining, 0);
  assert.throws(() => store.transitionClaim('c1', 'REPAIR'), /budget exhausted/i);
  // A free retry stays possible at zero; it just cannot buy the budget back.
  assert.equal(store.transitionClaim('c1', 'REPAIR', {}, { spendBudget: false, cause: 'infra' }).repairBudgetRemaining, 0);
  assert.equal(store.transitionClaim('c1', 'CONTESTED').state, 'CONTESTED');

  const causes = events(store).filter((e) => e.type === 'claim.transition' && e.payload.to !== 'RACING' && e.payload.from !== 'OPEN')
    .map((e) => [e.payload.to, e.payload.cause ?? null, e.payload.spendBudget ?? true]);
  assert.deepEqual(causes, [
    ['REPAIR', 'infra', false], ['ARMED', 'rebase', false], ['REPAIR', 'probe-red', true], ['REPAIR', 'infra', false], ['CONTESTED', null, true],
  ]);

  const challenge = { id: 'ch-1', claimId: 'c1', proberVendor: 'v', proberModel: 'm', probe: { id: 'p-old', surface: 'cli', command: 'true' } };
  assert.equal(store.putChallenge(challenge, 'CONTESTED').disposition, 'CONTESTED');
  assert.throws(() => store.putChallenge(challenge, 'VETO'), RangeError);
  const snap = store.statusSnapshot();
  assert.equal(snap.contestedCount, 1);
  assert.equal(snap.contestedChallenges, 1);
  assert.equal(snap.quarantinedCount, 0);
  assert.ok(snap.TERMINAL_OR_ISOLATED.includes('CONTESTED'));
});

test('store: the admissions journal is ordered, knows what is promoted, and is replaced under CAS', (t) => {
  const store = scratch(t).open();
  const row = (n, parent) => ({ changeId: `chg-${n}`, claimId: `cl-${n}`, baseSha: 'sha-0', parentSha: parent, integratedSha: `sha-${n}`, treeSha: `tree-${n}` });
  store.setVerifiedHead('sha-0', null);
  store.setCandidateHead('sha-0', null);
  const [a1, a2, a3] = [row(1, 'sha-0'), row(2, 'sha-1'), row(3, 'sha-2')].map((r) => store.recordAdmission(r));
  store.setCandidateHead('sha-3', 'sha-0');
  assert.ok(a1.seq < a2.seq && a2.seq < a3.seq);
  assert.deepEqual(store.listAdmissions().map((r) => r.changeId), ['chg-1', 'chg-2', 'chg-3']);
  assert.deepEqual(store.listAdmissions({ afterSeq: a1.seq }).map((r) => r.integratedSha), ['sha-2', 'sha-3']);
  assert.equal(store.listAdmissions({ unpromotedOnly: true }).length, 3);
  store.setVerifiedHead('sha-2', 'sha-0');
  assert.deepEqual(store.listAdmissions({ unpromotedOnly: true }).map((r) => r.changeId), ['chg-3']);

  const replacement = { verifiedHead: 'sha-2', survivors: [row(4, 'sha-2')], newCandidateHead: 'sha-4' };
  assert.throws(() => store.replaceAdmissionsAfter({ ...replacement, expectedCandidateHead: 'stale' }), /CAS mismatch/);
  assert.equal(store.listAdmissions().length, 3, 'a refused replacement changes nothing');
  const [a4] = store.replaceAdmissionsAfter({ ...replacement, expectedCandidateHead: 'sha-3' });
  assert.ok(a4.seq > a3.seq, 'a sequence number is never reused');
  assert.deepEqual(store.listAdmissions().map((r) => r.changeId), ['chg-1', 'chg-2', 'chg-4']);
  assert.equal(store.getFrontier().candidateHead, 'sha-4');
  assert.throws(() => store.recordAdmission({ ...row(5, 'sha-4'), integratedSha: '' }));
});

test('store: lease generations only grow (no ABA), and orphaned RACING claims are re-armed for free', (t) => {
  const store = scratch(t).open();
  const first = store.acquireLease({ resourceId: 'claim:x', workerId: 'w1', ttlMs: 60_000 });
  assert.equal(store.acquireLease({ resourceId: 'claim:x', workerId: 'w2', ttlMs: 60_000 }), null);
  assert.equal(store.releaseLease('claim:x', 'w1', first.generation), true);
  const second = store.acquireLease({ resourceId: 'claim:x', workerId: 'w2', ttlMs: 60_000 });
  assert.ok(second.generation > first.generation, 'v3.0 deleted the row, so the next holder got generation 1 again');
  // The stale holder wakes up and releases "its" lease: it must not release the new holder's.
  assert.equal(store.releaseLease('claim:x', 'w1', first.generation), false);
  assert.equal(store.getLease('claim:x').workerId, 'w2');
  assert.equal(store.reapExpiredLeases(second.expiresAt + 1), 1);
  const third = store.acquireLease({ resourceId: 'claim:x', workerId: 'w1', ttlMs: 60_000 });
  assert.ok(third.generation > second.generation);
  assert.deepEqual(store.listActiveLeases().map((l) => [l.resourceId, l.workerId]), [['claim:x', 'w1']]);

  for (const id of ['orphan', 'held', 'expired']) {
    store.putClaim({ id });
    store.transitionClaim(id, 'ARMED');
    store.transitionClaim(id, 'RACING');
  }
  store.acquireLease({ resourceId: 'claim:held', workerId: 'w9', ttlMs: 60_000 });
  store.acquireLease({ resourceId: 'claim:expired', workerId: 'w9', ttlMs: 1, nowMs: Date.now() - 1_000 });
  assert.deepEqual(store.reapOrphanedRacingClaims().sort(), ['expired', 'orphan']);
  assert.deepEqual(['orphan', 'held', 'expired'].map((id) => store.getClaim(id).state), ['ARMED', 'RACING', 'ARMED']);
  assert.ok(['orphan', 'expired'].every((id) => store.getClaim(id).repairBudgetRemaining === 1));
});

test('store: an unmeasured agent call is NULL, not zero, and PROVEN is not yet verified', (t) => {
  const { open, stateDir } = scratch(t);
  let store = open();
  store.putClaim({ id: 'c' });
  store.recordTokenUsage({ claimId: 'c', role: 'builder', vendor: 'v', model: 'm', tokens: 1_000, cacheHitTokens: 700 });
  store.recordTokenUsage({ claimId: 'c', role: 'builder', vendor: 'v', model: 'm', tokens: null, cacheHitTokens: 999 });
  let snap = store.statusSnapshot();
  assert.deepEqual([snap.agentCalls, snap.measuredAgentCalls, snap.unmeasuredAgentCalls], [2, 1, 1]);
  assert.equal(snap.totalTokens, 1_000);
  assert.equal(snap.promptCacheHitRate, 0.7, 'an unmeasured call contributes to neither side of the ratio');
  assert.equal(store.getClaim('c').handoffsUsed, 2, 'the call still happened');

  for (const state of ['ARMED', 'RACING', 'PROVEN']) store.transitionClaim('c', state);
  snap = store.statusSnapshot();
  assert.deepEqual([snap.verifiedCount, snap.provenCount], [0, 1]);
  store.transitionClaim('c', 'LANDED');
  assert.equal(store.statusSnapshot().verifiedCount, 1);
  store.recordDuplicateSaved('c', 'chg-1', 420);
  assert.deepEqual(store.listSavings(), [{ claimId: 'c', savedByChangeId: 'chg-1', estimatedTokensSaved: 420 }]);
  store.close();

  // A store created by v3.0 declared `tokens INTEGER NOT NULL`; opening it migrates the column in place.
  const raw = new DatabaseSync(path.join(stateDir, path.basename(store.dbPath)));
  raw.exec(`
    DROP TABLE token_ledger;
    CREATE TABLE token_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT, claim_id TEXT, role TEXT NOT NULL, vendor TEXT NOT NULL, model TEXT NOT NULL,
      tokens INTEGER NOT NULL, cache_hit_tokens INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER NOT NULL DEFAULT 0, recorded_at TEXT NOT NULL
    );
    INSERT INTO token_ledger (claim_id, role, vendor, model, tokens, recorded_at) VALUES ('c', 'builder', 'v', 'm', 321, '2026-01-01T00:00:00Z');
  `);
  raw.close();
  store = open(stateDir);
  store.recordTokenUsage({ claimId: 'c', role: 'prober', vendor: 'v', model: 'm', tokens: null });
  snap = store.statusSnapshot();
  assert.deepEqual([snap.totalTokens, snap.agentCalls, snap.unmeasuredAgentCalls], [321, 2, 1]);
});

// ---------------------------------------------------------------------------------------------
// Layer 1 · risk and context pack
// ---------------------------------------------------------------------------------------------

test('risk: a claim declared high-risk reaches the T2 arena on its first attempt, and the breakdown round-trips', () => {
  const declared = scoreRisk({ coneSize: 1, irreversibility: 0.1, probeStrength: 0.8, declaredRisk: 0.85 });
  assert.equal(declared.tier, 'T2_CONTRACT_ARENA');
  assert.deepEqual([declared.kCandidates, declared.runConeMutation, declared.runBlindProber], [2, true, true]);
  // The way the scheduler has always passed a claim's risk: as irreversibility, with a tiny cone.
  assert.equal(scoreRisk({ coneSize: 1, irreversibility: 0.85, probeStrength: 0.8, ambiguity: 0 }).tier, 'T2_CONTRACT_ARENA');
  assert.equal(scoreRisk({ coneSize: 1, irreversibility: 0.5, probeStrength: 0.8 }).tier, 'T1_BLIND_PROBE');
  assert.equal(scoreRisk({ coneSize: 1, irreversibility: 0.05, probeStrength: 0.9 }).tier, 'T0_DIRECT');
  assert.equal(scoreRisk({ coneSize: 1, irreversibility: 0.1, priorFailures: 1 }).tier, 'T1_BLIND_PROBE');
  assert.equal(scoreRisk({ coneSize: 1, irreversibility: 0.5, priorFailures: 1 }).tier, 'T2_CONTRACT_ARENA');

  assert.deepEqual(Object.keys(declared.breakdown).sort(), ['ambiguity', 'blast', 'failurePenalty', 'irreversibility', 'oracleGap', 'probeStrength']);
  // The breakdown uses the input names, so storing it and passing it back prices the claim the same.
  const again = scoreRisk({ coneSize: 1, ...declared.breakdown, declaredRisk: 0.85 });
  assert.deepEqual([again.tier, again.risk, again.breakdown], [declared.tier, declared.risk, declared.breakdown]);
});

test('pack: selfcheck instruction, failure witness in the dynamic part only, and no holdout leak through a witness', (t) => {
  const { root, open } = scratch(t);
  const store = open();
  store.putProbe({ id: 'p-vis', surface: 'lib', command: 'node check-visible.mjs' });
  store.putProbe({ id: 'p-hid', surface: 'lib', command: 'node check-hidden.mjs', holdout: true });
  const claim = store.putClaim({ id: 'CL-PACK', title: 'Pack', requiredProbeIds: ['p-vis', 'p-hid'] });
  const compile = (extra) => compileContextPack({ store, repoDir: root, claim, role: 'builder', ...extra });

  const plain = compile();
  assert.ok(plain.dynamicTask.includes('self-loop selfcheck --claim CL-PACK'));
  assert.ok(!plain.dynamicTask.includes('## Latest Failure Witness'));

  const witnessed = compile({ failureWitness: 'Probe p-vis failed (exit 1): expected 5 got -1' });
  assert.ok(witnessed.dynamicTask.includes('## Latest Failure Witness'));
  assert.ok(witnessed.dynamicTask.includes('expected 5 got -1'));
  assert.equal(witnessed.stablePrefix, plain.stablePrefix, 'the cached prefix stays byte-identical');
  assert.equal(witnessed.prefixHash, plain.prefixHash);

  for (const leak of [
    'Probe p-hid failed (exit 1): secret-case-42',
    'ran `node check-hidden.mjs`, saw secret-case-42',
    'OVERFIT_DETECTED: visible green, secret-case-42 red',
    'Holdout failed: secret-case-42',
  ]) {
    const pack = compile({ failureWitness: leak });
    for (const secret of ['secret-case-42', 'p-hid', 'check-hidden']) assert.ok(!pack.dynamicTask.includes(secret), `${secret} leaked via: ${leak}`);
    assert.ok(pack.dynamicTask.includes('Its output is withheld'));
  }
  // A probe whose id merely starts like a holdout id is not a holdout.
  assert.ok(compile({ failureWitness: 'Probe p-hid-2 failed: visible-detail' }).dynamicTask.includes('visible-detail'));
  assert.ok(compileContextPack({ store, repoDir: root, claim, role: 'prober', failureWitness: 'Probe p-hid failed: secret-case-42' })
    .dynamicTask.includes('secret-case-42'), 'a role cleared for holdouts sees the witness');
  // Without an explicit witness the claim's own record is used.
  assert.ok(compile({ claim: { ...claim, lastFailureSummary: 'Probe p-vis failed (exit 1): boom-77' } }).dynamicTask.includes('boom-77'));

  const file = writeSelfcheckManifest(root, { claim, visibleProbes: ['p-vis', 'p-hid'].map((id) => store.getProbe(id)) });
  assert.equal(path.basename(file), SELFCHECK_MANIFEST_FILENAME);
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(doc.claim.id, 'CL-PACK');
  assert.deepEqual(doc.claim.requiredProbeIds, ['p-vis']);
  assert.deepEqual(doc.visibleProbes.map((p) => p.id), ['p-vis']);
  assert.ok(!JSON.stringify(doc).includes('check-hidden'));
});

// ---------------------------------------------------------------------------------------------
// Layer 3 · train
// ---------------------------------------------------------------------------------------------

test('train: a multi-commit change is merged whole, not just its last commit', async (t) => {
  const { repoDir, open, git, commitOn, filesAt, baseSha } = repo(t, { README: 'base\n' });
  const store = open();
  store.setVerifiedHead(baseSha, null);
  store.setCandidateHead(baseSha, null);
  const other = store.putChange({ id: 'other', claimId: 'cl-other', baseCommit: baseSha, headCommit: commitOn(baseSha, 'other', { 'other.txt': 'o\n' }), writes: ['other.txt'] });
  assert.equal((await admitToCandidateTrain({ store, repoDir, change: other, verifyRebasedFn: async () => true })).admitted, true);

  const one = commitOn(baseSha, 'step 1', { 'one.txt': '1\n' });
  const two = commitOn(one, 'step 2', { 'two.txt': '2\n' });
  const three = commitOn(two, 'step 3', { 'three.txt': '3\n' });
  const multi = store.putChange({ id: 'multi', claimId: 'cl-multi', baseCommit: baseSha, headCommit: three, writes: ['one.txt', 'two.txt', 'three.txt'] });
  const adm = await admitToCandidateTrain({ store, repoDir, change: multi, trunkChanges: [other], verifyRebasedFn: async () => true });
  assert.equal(adm.admitted, true);
  assert.deepEqual(filesAt(adm.newCandidateHead), ['README', 'one.txt', 'other.txt', 'three.txt', 'two.txt']);
  assert.equal(git('rev-parse', `${adm.newCandidateHead}^1`), other.headCommit, 'integrated on top of the candidate head');
});

test('train: admission merges first; overlapping declarations are re-verified, only a real conflict is refused', async (t) => {
  const lines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`);
  const withLine = (index, text) => lines.map((line, i) => (i === index ? text : line)).join('\n') + '\n';
  const { repoDir, open, git, commitOn, baseSha } = repo(t, { 'lib.txt': lines.join('\n') + '\n' });
  const store = open();
  store.setVerifiedHead(baseSha, null);
  store.setCandidateHead(baseSha, null);
  const change = (id, updates) => store.putChange({ id, claimId: `cl-${id}`, baseCommit: baseSha, headCommit: commitOn(baseSha, id, updates), writes: Object.keys(updates) });
  const verified = [];
  const verifyRebasedFn = async ({ commitSha }) => { verified.push(commitSha); return true; };
  const admit = (c, trunkChanges, extra = {}) => admitToCandidateTrain({ store, repoDir, change: c, trunkChanges, verifyRebasedFn, recordJournal: true, ...extra });

  const top = change('top', { 'lib.txt': withLine(0, 'TOP') });
  assert.deepEqual(await admit(top, []), { admitted: true, newCandidateHead: top.headCommit, zeroRetest: true });

  // Same file, different hunks. v3.0 refused this as a write-conflict without asking git.
  const bottom = change('bottom', { 'lib.txt': withLine(9, 'BOTTOM') });
  const merged = await admit(bottom, [top]);
  assert.deepEqual(merged, { admitted: true, newCandidateHead: verified[0], zeroRetest: false });
  assert.equal(git('show', `${merged.newCandidateHead}:lib.txt`), withLine(0, 'TOP').replace('line 10', 'BOTTOM').trimEnd());

  const clash = change('clash', { 'lib.txt': withLine(0, 'OTHER TOP') });
  assert.deepEqual(await admit(clash, [top, bottom]), { admitted: false, newCandidateHead: null, zeroRetest: false, reason: 'write-conflict' });
  assert.equal(store.getFrontier().candidateHead, merged.newCandidateHead);

  // Disjoint files: the declaration says nothing was touched, so by default the merge is not re-run...
  const quiet = change('quiet', { 'quiet.txt': 'q\n' });
  const before = verified.length;
  assert.equal((await admit(quiet, [top, bottom])).zeroRetest, true);
  assert.equal(verified.length, before);
  // ...unless the caller wants every merged tree observed before it becomes the candidate head.
  const loud = change('loud', { 'loud.txt': 'l\n' });
  const observed = await admit(loud, [top, bottom, quiet], { alwaysVerifyMerge: true });
  assert.deepEqual([observed.zeroRetest, verified.at(-1)], [false, observed.newCandidateHead]);
  const red = change('red', { 'red.txt': 'r\n' });
  assert.equal((await admit(red, [], { alwaysVerifyMerge: true, verifyRebasedFn: async () => false })).reason, 'verification-failed');

  const journal = store.listAdmissions();
  assert.deepEqual(journal.map((r) => r.changeId), ['top', 'bottom', 'quiet', 'loud']);
  assert.deepEqual(journal.map((r) => r.parentSha), [baseSha, ...journal.slice(0, -1).map((r) => r.integratedSha)]);
  assert.equal(journal.at(-1).integratedSha, store.getFrontier().candidateHead);
});

/** Admits `count` stacked changes (each built on the candidate head) and returns them. */
async function stackedTrain({ store, repoDir, commitOn, baseSha, count, filesOf }) {
  store.setVerifiedHead(baseSha, null);
  store.setCandidateHead(baseSha, null);
  const changes = [];
  for (let i = 0; i < count; i++) {
    const tip = store.getFrontier().candidateHead;
    const id = `c${String(i).padStart(2, '0')}`;
    const updates = filesOf(i) ?? { [`f${i}.txt`]: `${i}\n` };
    store.putClaim({ id: `cl-${id}`, state: 'PROVEN' });
    const change = store.putChange({ id, claimId: `cl-${id}`, baseCommit: tip, headCommit: commitOn(tip, id, updates), writes: Object.keys(updates) });
    const adm = await admitToCandidateTrain({ store, repoDir, change, trunkChanges: [], verifyRebasedFn: async () => true, recordJournal: true });
    assert.equal(adm.admitted, true);
    changes.push(change);
  }
  return changes;
}

test('train: bisection over a 38-change stacked train evicts exactly the culprit in O(log N) verifier runs', async (t) => {
  const { repoDir, open, git, commitOn, filesAt, baseSha } = repo(t, { README: 'base\n' });
  const store = open();
  // c23 is the culprit; c30 edits the file c23 created, so it cannot be replayed without it.
  const pendingChanges = await stackedTrain({
    store, repoDir, commitOn, baseSha, count: 38,
    filesOf: (i) => (i === 23 ? { 'poison.txt': 'poison\n' } : i === 30 ? { 'poison.txt': 'poison\nstacked\n' } : null),
  });
  const candidateBefore = store.getFrontier().candidateHead;
  let runs = 0;
  const batchVerifierFn = async (_batch, sha) => {
    runs++;
    return !filesAt(sha).includes('poison.txt');
  };
  const result = await advanceVerifiedTrain({ store, repoDir, pendingChanges, batchVerifierFn, isolationMode: 'bisect', syncCandidate: true });

  assert.deepEqual(result.conflicts, [
    { changeIds: ['c23'], reason: 'verification-failed' },
    { changeIds: ['c30'], reason: 'rebase', dependsOn: 'c23' },
  ]);
  assert.deepEqual(result.deferredRebaseIds, ['c30']);
  assert.equal(result.promotedIds.length, 36);
  assert.ok(runs <= 8, `expected about log2(38) verifier runs, got ${runs}`);

  // Blame and budget: the culprit pays, the change that merely sat on top of it does not.
  assert.deepEqual([store.getClaim('cl-c23').state, store.getClaim('cl-c23').repairBudgetRemaining], ['REPAIR', 0]);
  assert.deepEqual([store.getClaim('cl-c30').state, store.getClaim('cl-c30').repairBudgetRemaining], ['ARMED', 1]);
  assert.ok(result.promotedIds.every((id) => store.getClaim(`cl-${id}`).state === 'LANDED'));

  // The evicted changes left the candidate head too, and the journal describes the new chain.
  const frontier = store.getFrontier();
  assert.equal(frontier.verifiedHead, result.advancedTo);
  assert.equal(frontier.candidateHead, result.advancedTo);
  assert.notEqual(frontier.candidateHead, candidateBefore);
  assert.equal(filesAt(result.advancedTo).length, 37, 'README + 36 surviving files');
  assert.deepEqual(store.listAdmissions({ unpromotedOnly: true }), []);
  assert.deepEqual(store.listAdmissions().map((r) => r.changeId), result.promotedIds);
  assert.equal(store.listAdmissions().at(-1).integratedSha, result.advancedTo);
  // The 23 changes before the culprit were never rebuilt: their SHAs are the ones that were admitted.
  assert.equal(git('merge-base', '--is-ancestor', pendingChanges[22].headCommit, result.advancedTo), '');
});

test('train: bisection blames only the later half of an interaction, and nobody when nothing was ever green', async (t) => {
  const { repoDir, open, git, commitOn, baseSha } = repo(t, { README: 'base\n' });
  const store = open();
  const pendingChanges = await stackedTrain({
    store, repoDir, commitOn, baseSha, count: 12,
    filesOf: (i) => (i === 2 ? { min: '7\n' } : i === 9 ? { max: '4\n' } : null),
  });
  const numberAt = (sha, file, fallback) => {
    try { return Number(git('show', `${sha}:${file}`)); } catch { return fallback; }
  };
  const rangeIsSane = async (_batch, sha) => numberAt(sha, 'min', 0) <= numberAt(sha, 'max', 10);

  // A verifier that is red everywhere proves nothing about any change: no blame, nothing moves.
  const frontier = store.getFrontier();
  const blind = await advanceVerifiedTrain({ store, repoDir, pendingChanges, batchVerifierFn: async () => false, isolationMode: 'bisect', syncCandidate: true });
  assert.deepEqual(blind, { advancedTo: null, promotedIds: [], quarantinedIds: [], deferredRebaseIds: [], conflicts: [{ changeIds: [], reason: 'base-red' }] });
  assert.deepEqual(store.getFrontier(), frontier);
  assert.ok(pendingChanges.every((c) => store.getClaim(c.claimId).state === 'PROVEN' && store.getClaim(c.claimId).repairBudgetRemaining === 1));

  // c02 (min=7) was green when it was admitted; c09 (max=4) is what turned the train red.
  const result = await advanceVerifiedTrain({ store, repoDir, pendingChanges, batchVerifierFn: rangeIsSane, isolationMode: 'bisect', syncCandidate: true });
  assert.deepEqual(result.conflicts, [{ changeIds: ['c09'], reason: 'verification-failed' }]);
  assert.equal(store.getClaim('cl-c02').state, 'LANDED');
  assert.equal(store.getClaim('cl-c09').state, 'REPAIR');
  assert.equal(result.promotedIds.length, 11);
  assert.equal(store.getFrontier().candidateHead, result.advancedTo);
});

test('train: a verifier that is red on the verified head cannot pin the blame on the first change', async (t) => {
  const { repoDir, open, commitOn, filesAt, baseSha } = repo(t, { README: 'base\n' });
  const store = open();
  // The verifier also checks an obligation that only c03 satisfies (a collateral fix), so every
  // prefix shorter than 4 is red through no fault of c00..c02. The real culprit is c06.
  const pendingChanges = await stackedTrain({
    store, repoDir, commitOn, baseSha, count: 8,
    filesOf: (i) => (i === 3 ? { 'collateral-fix.txt': 'ok\n' } : i === 6 ? { 'poison.txt': 'poison\n' } : null),
  });
  const batchVerifierFn = async (_batch, sha) => {
    const files = filesAt(sha);
    return files.includes('collateral-fix.txt') && !files.includes('poison.txt');
  };
  const result = await advanceVerifiedTrain({ store, repoDir, pendingChanges, batchVerifierFn, isolationMode: 'bisect', syncCandidate: true });
  assert.deepEqual(result.conflicts, [{ changeIds: ['c06'], reason: 'verification-failed' }]);
  assert.equal(store.getClaim('cl-c00').state, 'LANDED', 'plain bisection would have evicted c00');
  assert.equal(store.getClaim('cl-c00').repairBudgetRemaining, 1);
  assert.equal(result.promotedIds.length, 7);
});

test('train: ddmin hands back a change that only fails to merge, without charging it', async (t) => {
  const { repoDir, open, commitOn, baseSha } = repo(t, { 'shared.txt': 'base\n' });
  const store = open();
  store.setVerifiedHead(baseSha, null);
  const change = (id, updates) => {
    store.putClaim({ id: `cl-${id}`, state: 'PROVEN' });
    return store.putChange({ id, claimId: `cl-${id}`, baseCommit: baseSha, headCommit: commitOn(baseSha, id, updates), writes: Object.keys(updates) });
  };
  // Two changes rewrite the same line: together they cannot be merged, and no probe ever ran on them.
  const pendingChanges = [change('left', { 'shared.txt': 'left\n' }), change('fine', { 'fine.txt': 'f\n' }), change('right', { 'shared.txt': 'right\n' })];
  const result = await advanceVerifiedTrain({ store, repoDir, pendingChanges, batchVerifierFn: async () => true });
  assert.deepEqual(result.conflicts, [{ changeIds: ['left', 'right'], reason: 'write-conflict' }]);
  assert.deepEqual(result.deferredRebaseIds, ['left', 'right']);
  assert.deepEqual(result.quarantinedIds, []);
  assert.deepEqual(result.promotedIds, ['fine']);
  for (const id of ['left', 'right']) {
    assert.deepEqual([store.getClaim(`cl-${id}`).state, store.getClaim(`cl-${id}`).repairBudgetRemaining], ['ARMED', 1]);
  }
  assert.equal(store.getClaim('cl-fine').state, 'LANDED');
  await assert.rejects(advanceVerifiedTrain({ store, repoDir, pendingChanges: [], batchVerifierFn: async () => true, isolationMode: 'guess' }), RangeError);
});

// ---------------------------------------------------------------------------------------------
// Layer 3 · runners
// ---------------------------------------------------------------------------------------------

test('runners: diff inspection survives spaces, tabs, quotes, unicode and renames in file names', (t) => {
  const { repoDir, git, commit, baseSha } = repo(t, { 'old name.txt': 'one\ntwo\n', 'keep.txt': 'k\n' });
  git('mv', 'old name.txt', 'new name.txt');
  const odd = ['tab\there.txt', 'ünï cødé.txt', 'a => b "q".txt', 'dir with space/x.mjs'];
  const head = commit('odd names', Object.fromEntries(odd.map((name) => [name, 'a\nb\n'])));
  const diff = inspectCommitDiff(repoDir, baseSha, head);
  assert.deepEqual([...diff.writes].sort(), [...odd, 'new name.txt', 'old name.txt'].sort(), 'a rename writes both of its paths');
  assert.equal(diff.diffLinesAdded, odd.length * 2 + 2);
  assert.equal(diff.diffLinesDeleted, 2);
  assert.equal(diff.changed, true);
});

test('runners: token usage is parsed from the real claude and codex output formats, never estimated', async (t) => {
  // Captured from `claude -p --output-format json` (claude 2.1) and `codex exec --json` (codex 0.177).
  const claude = JSON.stringify({
    type: 'result', subtype: 'success', is_error: false, result: 'OK',
    usage: { input_tokens: 2, cache_creation_input_tokens: 12552, cache_read_input_tokens: 12417, output_tokens: 4 },
    modelUsage: {
      'claude-haiku-5-5': { inputTokens: 1208, outputTokens: 16, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      'claude-opus-5-5': { inputTokens: 2, outputTokens: 4, cacheReadInputTokens: 12417, cacheCreationInputTokens: 12552 },
    },
  });
  const codex = [
    '{"type":"thread.started","thread_id":"01a27524-c536-7ab3-8667-d24cd5d00c20"}',
    '{"type":"turn.started"}',
    '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"OK","phase":"final_answer"}}',
    '{"type":"turn.completed","usage":{"input_tokens":12700,"cached_input_tokens":9344,"cache_write_input_tokens":0,"output_tokens":5,"reasoning_output_tokens":0}}',
  ].join('\n');
  assert.deepEqual(parseAgentOutput(claude), { tokensUsed: 26199, cacheHitTokens: 12417, text: 'OK' });
  assert.deepEqual(parseAgentOutput(codex), { tokensUsed: 12705, cacheHitTokens: 9344, text: 'OK' });
  const prose = 'I fixed it. It was about four hundred characters of work.';
  assert.deepEqual(parseAgentOutput(prose), { tokensUsed: null, cacheHitTokens: null, text: prose });

  // A builder that reports no usage is recorded as unmeasured; the self-check manifest is in its
  // worktree while it runs and never in the candidate it produces.
  const { repoDir, open, stateDir, baseSha } = repo(t, { 'calc.mjs': 'export const add = (a, b) => a - b;\n' });
  const store = open();
  store.putProbe({ id: 'p-add', surface: 'lib', command: libProbe('calc.mjs', 'm.add(2, 3) === 5') });
  store.putProbe({ id: 'p-hidden', surface: 'lib', command: libProbe('calc.mjs', 'm.add(1, 1) === 2'), holdout: true });
  const claim = store.putClaim({ id: 'CL-ADD', requiredProbeIds: ['p-add', 'p-hidden'], scope: ['calc.mjs'] });
  const workPool = createWorktreePool(repoDir, path.join(stateDir, 'wt'));
  let manifestSeen = null;
  const runner = createAgentRunner({
    scriptedBuilder: async ({ wtDir }) => {
      manifestSeen = JSON.parse(fs.readFileSync(path.join(wtDir, SELFCHECK_MANIFEST_FILENAME), 'utf8'));
      fs.writeFileSync(path.join(wtDir, 'calc.mjs'), 'export const add = (a, b) => a + b;\n');
      return { vendor: 'local', model: 'scripted' };
    },
  });
  const wt = workPool.acquire('manifest', baseSha);
  try {
    const out = await runner.runBuilder({ claim, wtDir: wt.wtDir, contextPack: compileContextPack({ store, repoDir, claim, role: 'builder' }) });
    assert.equal(out.tokensUsed, null);
    assert.deepEqual(manifestSeen.visibleProbes.map((p) => p.id), ['p-add'], 'the builder can run its visible probes, and only those');
    assert.deepEqual(workPool.extractDiff(wt, 'candidate').writes, ['calc.mjs']);
  } finally {
    workPool.release(wt);
  }
});

// ---------------------------------------------------------------------------------------------
// Layer 4 · scheduler
// ---------------------------------------------------------------------------------------------

/** A repo with one broken function per file, a store, and a worktree pool. */
function arenaFixture(t, files) {
  const fx = repo(t, files);
  const store = fx.open();
  const workPool = createWorktreePool(fx.repoDir, path.join(fx.stateDir, 'wt'));
  return { ...fx, store, workPool, run: (runner, config = {}, hooks = BASIC_HOOKS) => ({ store, repoDir: fx.repoDir, runner, workPool, hooks, config }) };
}

test('scheduler: a failed agent call neither discards its siblings nor spends repair budget', async (t) => {
  const fx = arenaFixture(t, Object.fromEntries(['a', 'b', 'c', 'd'].map((n) => [`${n}.mjs`, 'export const value = () => 0;\n'])));
  const { store } = fx;
  for (const n of ['a', 'b', 'c', 'd']) {
    store.putProbe({ id: `p-${n}`, surface: 'lib', command: libProbe(`${n}.mjs`, 'm.value() === 1') });
    // c is declared high-risk: two builders race for it.
    store.putClaim({ id: `CL-${n}`, requiredProbeIds: [`p-${n}`], scope: [`${n}.mjs`], risk: n === 'c' ? 0.9 : 0.1 });
  }
  const calls = { 'CL-a': 0, 'CL-b': 0, 'CL-c': 0, 'CL-d': 0 };
  const runner = createAgentRunner({
    scriptedBuilder: async ({ claim, wtDir, candidateIndex }) => {
      const attempt = ++calls[claim.id];
      if (claim.id === 'CL-a' && attempt === 1) throw new Error('Agent timed out after 600000ms');
      if (claim.id === 'CL-c' && candidateIndex === 0) throw new Error('Agent timed out after 600000ms');
      if (claim.id === 'CL-d') throw new Error('provider is down');
      fs.writeFileSync(path.join(wtDir, `${claim.id.slice(3)}.mjs`), 'export const value = () => 1;\n');
      return { vendor: 'local', model: 'scripted', tokensUsed: 100 };
    },
  });

  // v3.0 awaited every builder with Promise.all: this tick threw and all four claims were lost.
  const first = await runKernelTick(fx.run(runner, { enableConeMutation: false }));
  assert.deepEqual(first.infraRetried.sort(), ['CL-a', 'CL-d']);
  assert.deepEqual(first.proven.sort(), ['CL-b', 'CL-c'], 'CL-b finished, and CL-c won with its surviving candidate');
  assert.deepEqual(['CL-a', 'CL-b', 'CL-c', 'CL-d'].map((id) => store.getClaim(id).state), ['ARMED', 'LANDED', 'LANDED', 'ARMED']);

  const report = await runUntilIdle(fx.run(runner, { enableConeMutation: false, maxFreeRetries: 3 }));
  assert.equal(store.getClaim('CL-a').state, 'LANDED');
  // An outage is retried for free, a bounded number of times, and is never the claim's fault.
  assert.deepEqual([store.getClaim('CL-d').state, store.getClaim('CL-d').repairBudgetRemaining], ['ARMED', 1]);
  assert.ok(report.ticks.some((tick) => tick.parked.includes('CL-d')));
  assert.equal(calls['CL-d'], 4, 'one call in the first tick, then three free retries in the run');
  assert.ok(['CL-a', 'CL-b', 'CL-c'].every((id) => store.getClaim(id).repairBudgetRemaining === 1));
  assert.deepEqual([report.snapshot.verifiedCount, report.snapshot.quarantinedCount], [3, 0]);
  // Every call is in the ledger; the ones that died are unmeasured rather than free.
  assert.equal(report.snapshot.agentCalls, calls['CL-a'] + calls['CL-b'] + calls['CL-c'] + calls['CL-d']);
  assert.equal(report.snapshot.unmeasuredAgentCalls, 1 + 1 + calls['CL-d']);
  assert.deepEqual(store.listActiveLeases(), [], 'no lease outlives its tick');
});

test('scheduler: a claim left RACING by a dead worker is recovered, and the claim record keeps its declared risk', async (t) => {
  const fx = arenaFixture(t, { 'calc.mjs': 'export const add = (a, b) => a - b;\n' });
  const { store } = fx;
  store.putProbe({ id: 'p-add', surface: 'lib', command: libProbe('calc.mjs', 'm.add(2, 3) === 5') });
  const riskBreakdown = { irreversibility: 0.2, probeStrength: 0.9, ambiguity: 0.1, note: 'declared by the author' };
  store.putClaim({ id: 'CL-CRASH', requiredProbeIds: ['p-add'], scope: ['calc.mjs'], risk: 0.2, riskBreakdown });
  store.transitionClaim('CL-CRASH', 'ARMED');
  store.transitionClaim('CL-CRASH', 'RACING');
  // The worker died holding a lease that is nowhere near expiring.
  const dead = spawnSync(process.execPath, ['-e', '']);
  store.acquireLease({ resourceId: 'claim:CL-CRASH', workerId: `warp:${os.hostname()}:${dead.pid}:dead00`, ttlMs: 3_600_000 });
  assert.deepEqual(store.reapOrphanedRacingClaims(), [], 'the lease alone still looks alive');

  let calls = 0;
  const runner = createAgentRunner({
    scriptedBuilder: async ({ wtDir }) => {
      calls++;
      fs.writeFileSync(path.join(wtDir, 'calc.mjs'), 'export const add = (a, b) => a + b;\n');
      return { vendor: 'local', model: 'scripted', tokensUsed: 100 };
    },
  });
  const report = await runUntilIdle(fx.run(runner));
  assert.deepEqual(report.ticks[0].reaped, ['CL-CRASH']);
  const claim = store.getClaim('CL-CRASH');
  assert.deepEqual([claim.state, claim.repairBudgetRemaining, calls], ['LANDED', 1, 1]);
  // v3.0 overwrote both with the scheduler's own composite on every dispatch.
  assert.equal(claim.risk, 0.2);
  assert.deepEqual(claim.riskBreakdown, riskBreakdown);
});

test('scheduler: a prober probe that is red everywhere (exit 1) neither blocks nor becomes a requirement', async (t) => {
  const fx = arenaFixture(t, { 'calc.mjs': 'export const add = (a, b) => a - b;\n' });
  const { store } = fx;
  store.putProbe({ id: 'p-add', surface: 'lib', command: libProbe('calc.mjs', 'm.add(2, 3) === 5') });
  store.putClaim({ id: 'CL-ADD', requiredProbeIds: ['p-add'], scope: ['calc.mjs'], risk: 0.5 });
  let builderCalls = 0;
  const runner = createAgentRunner({
    scriptedBuilder: async ({ wtDir }) => {
      builderCalls++;
      fs.writeFileSync(path.join(wtDir, 'calc.mjs'), 'export const add = (a, b) => a + b;\n');
      return { vendor: 'openai', model: 'scripted', tokensUsed: 100 };
    },
    scriptedProber: async () => ({
      tokensUsed: 40,
      challenges: [
        { id: 'ch-hallucinated', probe: { id: 'p-hallucinated', surface: 'cli', command: 'exit 1' }, notes: 'this cannot possibly work' },
        { id: 'ch-prose', notes: 'I would have named it sum()' },
      ],
    }),
  });
  const report = await runUntilIdle(fx.run(runner));
  const claim = store.getClaim('CL-ADD');
  // v3.0: `exit 1` was a reproducible red, so it blocked, became required, and quarantined the claim.
  assert.deepEqual([claim.state, claim.repairBudgetRemaining, builderCalls], ['LANDED', 1, 1]);
  assert.deepEqual(claim.requiredProbeIds, ['p-add']);
  assert.deepEqual(store.listChallenges('CL-ADD').map((c) => [c.id, c.disposition]), [['ch-hallucinated', 'NOTE'], ['ch-prose', 'NOTE']]);
  assert.deepEqual([report.snapshot.blockingChallengesProven, report.snapshot.nitpickNotesIgnored, report.snapshot.quarantinedCount], [0, 2, 0]);
  assert.equal(report.snapshot.unmeasuredAgentCalls, 0, 'the prober reported its usage, so it is measured');
});

test('scheduler: a witnessed regression blocks and is repaired; a witnessed contradiction ends CONTESTED, not QUARANTINE', async (t) => {
  const broken = 'export const add = (a, b) => a - b;\nexport const sub = (a, b) => a - b;\n';
  const fx = arenaFixture(t, { 'calc.mjs': broken, 'legacy.mjs': 'export const total = (a, b) => a - b;\n' });
  const { store } = fx;
  store.putProbe({ id: 'p-add', surface: 'lib', command: libProbe('calc.mjs', 'm.add(2, 3) === 5') });
  store.putProbe({ id: 'p-total', surface: 'lib', command: libProbe('legacy.mjs', 'm.total(2, 3) === 5') });
  store.putClaim({ id: 'CL-ADD', requiredProbeIds: ['p-add'], scope: ['calc.mjs'], risk: 0.5 });
  store.putClaim({ id: 'CL-TOTAL', requiredProbeIds: ['p-total'], scope: ['legacy.mjs'], risk: 0.5 });
  const attempts = { 'CL-ADD': [], 'CL-TOTAL': [] };
  const runner = createAgentRunner({
    scriptedBuilder: async ({ claim, wtDir, contextPack, failureWitness }) => {
      attempts[claim.id].push(`${contextPack.dynamicTask}\n${failureWitness}`);
      if (claim.id === 'CL-ADD') {
        // First attempt fixes add() and breaks sub(); the repair fixes both.
        const sub = attempts[claim.id].length === 1 ? 'a + b' : 'a - b';
        fs.writeFileSync(path.join(wtDir, 'calc.mjs'), `export const add = (a, b) => a + b;\nexport const sub = (a, b) => ${sub};\n`);
      } else {
        fs.writeFileSync(path.join(wtDir, 'legacy.mjs'), `export const total = (a, b) => a + b; // attempt ${attempts[claim.id].length}\n`);
      }
      return { vendor: 'openai', model: 'scripted', tokensUsed: 100 };
    },
    scriptedProber: async ({ claim }) => (claim.id === 'CL-ADD'
      // Green on the base, red on the first candidate: a real regression with a witness.
      ? [{ id: 'ch-sub', probe: { id: 'p-sub', surface: 'lib', command: libProbe('calc.mjs', 'm.sub(5, 3) === 2') } }]
      // Green on the base only because it pins the very behavior the claim asks to change.
      : [{ id: 'ch-old', probe: { id: 'p-old-total', surface: 'lib', command: libProbe('legacy.mjs', 'm.total(2, 3) === -1') } }]),
  });
  const report = await runUntilIdle(fx.run(runner));

  // A medium-risk repair is arena-priced, so each claim costs 1 first attempt + 2 repair candidates.
  const add = store.getClaim('CL-ADD');
  assert.deepEqual([add.state, add.repairBudgetRemaining, attempts['CL-ADD'].length], ['LANDED', 0, 3]);
  assert.deepEqual(add.requiredProbeIds, ['p-add', 'p-sub'], 'the witnessed probe is now part of the claim');
  assert.ok(attempts['CL-ADD'][1].includes('p-sub'), 'the repair attempt is told which probe went red');
  assert.equal(store.listChallenges('CL-ADD')[0].disposition, 'BLOCK');

  const total = store.getClaim('CL-TOTAL');
  assert.deepEqual([total.state, attempts['CL-TOTAL'].length], ['CONTESTED', 3], 'three correct candidates, one standing contradiction');
  assert.equal(store.listChallenges('CL-TOTAL')[0].disposition, 'CONTESTED');
  assert.deepEqual([report.snapshot.contestedCount, report.snapshot.quarantinedCount, report.snapshot.verifiedCount], [1, 0, 1]);
  assert.equal(fx.git('show', `${store.getFrontier().verifiedHead}:legacy.mjs`), 'export const total = (a, b) => a - b;', 'nothing contested was landed');
});

test('scheduler: check before dispatch and check before blame prove collaterally fixed claims without an agent call', async (t) => {
  const fx = arenaFixture(t, { 'core.mjs': 'export const core = () => 0;\n', 'view.mjs': "import { core } from './core.mjs';\nexport const view = () => core();\n" });
  const { store } = fx;
  store.putProbe({ id: 'p-core', surface: 'lib', command: libProbe('core.mjs', 'm.core() === 1') });
  store.putProbe({ id: 'p-view', surface: 'lib', command: libProbe('view.mjs', 'm.view() === 1') });
  store.putProbe({ id: 'p-view-2', surface: 'lib', command: libProbe('view.mjs', 'm.view() + 1 === 2') });
  store.putClaim({ id: 'CL-1-core', requiredProbeIds: ['p-core'], scope: ['core.mjs'], risk: 0.1 });
  store.putClaim({ id: 'CL-2-view', requiredProbeIds: ['p-view'], scope: ['view.mjs'], risk: 0.1 });
  store.putClaim({ id: 'CL-3-view', requiredProbeIds: ['p-view-2'], scope: ['view.mjs'], risk: 0.1 });
  const calls = { 'CL-1-core': 0, 'CL-2-view': 0, 'CL-3-view': 0 };
  const runner = createAgentRunner({
    scriptedBuilder: async ({ claim, wtDir }) => {
      calls[claim.id]++;
      // Only the core builder changes anything; the view builder finds nothing to change in view.mjs.
      if (claim.id === 'CL-1-core') fs.writeFileSync(path.join(wtDir, 'core.mjs'), 'export const core = () => 1;\n');
      return { vendor: 'local', model: 'scripted', tokensUsed: 700 };
    },
  });
  // Two builders per tick: CL-3 waits for the second tick.
  const first = await runKernelTick(fx.run(runner, { maxConcurrency: 2 }));
  // CL-2's builder made no diff on a red base. v3.0 charged it a repair; the change admitted in the
  // same tick already made it green, so there is nothing to repair.
  assert.deepEqual(first.proven.sort(), ['CL-1-core', 'CL-2-view']);
  assert.deepEqual(first.repairScheduled, []);
  assert.equal(store.getClaim('CL-2-view').repairBudgetRemaining, 1);

  const second = await runKernelTick(fx.run(runner, { maxConcurrency: 2 }));
  assert.deepEqual(second.satisfiedBeforeDispatch, ['CL-3-view']);
  assert.deepEqual(second.executed, []);
  assert.deepEqual(calls, { 'CL-1-core': 1, 'CL-2-view': 1, 'CL-3-view': 0 });
  assert.ok(['CL-1-core', 'CL-2-view', 'CL-3-view'].every((id) => store.getClaim(id).state === 'LANDED'));
  const coreChange = store.listChangesForClaim('CL-1-core')[0].id;
  assert.deepEqual(store.listSavings().map((s) => [s.claimId, s.savedByChangeId, s.estimatedTokensSaved]),
    [['CL-2-view', coreChange, 700], ['CL-3-view', coreChange, 700]], 'a saving is credited to the change that did the work, at its measured cost');
});

test('scheduler: a builder with no diff on a claim that is green anyway proves it instead of burning a repair', async (t) => {
  const fx = arenaFixture(t, { 'calc.mjs': 'export const add = (a, b) => a + b;\n' });
  const { store } = fx;
  store.putProbe({ id: 'p-env', surface: 'cli', command: 'true' });
  store.putClaim({ id: 'CL-ENV', requiredProbeIds: ['p-env'], scope: ['calc.mjs'], risk: 0.1 });
  let observations = 0;
  let calls = 0;
  // An oracle whose first observation was red for a reason that is gone by the time the builder looked.
  const evaluateClaimProbes = async () => (++observations === 1
    ? { passed: false, receipts: [{ probeId: 'p-env', passed: false, exitCode: 1, stderrPreview: 'registry unreachable' }] }
    : { passed: true, receipts: [] });
  const runner = createAgentRunner({ scriptedBuilder: async () => { calls++; return { vendor: 'local', model: 'scripted', tokensUsed: 50 }; } });
  const report = await runUntilIdle(fx.run(runner, {}, { evaluateClaimProbes }));
  const claim = store.getClaim('CL-ENV');
  assert.deepEqual([claim.state, claim.repairBudgetRemaining, calls], ['LANDED', 1, 1]);
  assert.deepEqual(report.ticks[0].repairScheduled, []);
});

test('scheduler: in the T2 arena the candidate whose code the probes pin down wins, measured by real mutants', async (t) => {
  const tangled = [
    'export function isAdult(age) {',
    '  if (age === null) return false;',
    '  return age >= 18;',
    '}',
    '',
  ].join('\n');
  const pinned = [
    '// Adults are 18 or older.',
    'const ADULT_AGE = 18;',
    '',
    'export function isAdult(age) {',
    '  return age >= ADULT_AGE;',
    '}',
    '',
  ].join('\n');
  const arena = async (config) => {
    const fx = arenaFixture(t, { 'age.mjs': 'export function isAdult(age) { return false; }\n' });
    const { store } = fx;
    store.putProbe({ id: 'p-adult', surface: 'lib', command: libProbe('age.mjs', 'm.isAdult(30) === true') });
    store.putProbe({ id: 'p-child', surface: 'lib', command: libProbe('age.mjs', 'm.isAdult(5) === false') });
    store.putClaim({ id: 'CL-AGE', requiredProbeIds: ['p-adult', 'p-child'], scope: ['age.mjs'], risk: 0.9 });
    const strategies = [];
    const runner = createAgentRunner({
      scriptedBuilder: async ({ wtDir, strategy, candidateIndex }) => {
        strategies.push(strategy);
        // Candidate 0 is the smaller diff but carries a branch no probe exercises.
        fs.writeFileSync(path.join(wtDir, 'age.mjs'), candidateIndex === 0 ? tangled : pinned);
        return { vendor: 'local', model: 'scripted', tokensUsed: 100 };
      },
    });
    const report = await runUntilIdle(fx.run(runner, config));
    assert.deepEqual(strategies.sort(), ['arena_lubricate', 'arena_primary'], 'declared risk 0.9 races two builders on the first attempt');
    assert.equal(store.getClaim('CL-AGE').state, 'LANDED');
    return { report, landed: fx.git('show', `${store.getFrontier().verifiedHead}:age.mjs`) + '\n' };
  };

  const measured = await arena({});
  const [entry] = measured.report.ticks[0].arena;
  const rates = Object.values(entry.mutationKillRates).sort();
  assert.equal(entry.claimId, 'CL-AGE');
  assert.deepEqual(rates, [0.6, 1], 'the untested branch leaves 2 of 5 mutants alive; the pinned candidate loses none');
  assert.equal(measured.landed, pinned);

  // Control: without the measurement the tie goes to the smaller diff, i.e. to the weaker code.
  const unmeasured = await arena({ enableConeMutation: false });
  assert.deepEqual(unmeasured.report.ticks[0].arena, []);
  assert.equal(unmeasured.landed, tangled);
});


test('checkout borrows objects while commit, branch, tag, update-ref, pack-refs and gc stay private', async t => {
  const { repoDir, git, observe } = trackAFixture(t);
  git('tag', 'original');
  const files = () => fs.readdirSync(path.join(repoDir, '.git', 'objects'), { recursive: true }).sort();
  const objects = files();
  const refs = git('show-ref');
  const { receipt } = await observe({ id: 'git', command: `set -e
    d=$(git rev-parse --absolute-git-dir)
    test ! -L "$d/objects" && test ! -L "$d/refs"
    test "$(cat "$d/objects/info/alternates")" = "${repoDir}/.git/objects"
    test -z "$(git show-ref || true)"
    echo new > value
    git -c user.name=probe -c user.email=p@example.invalid -c commit.gpgsign=false commit -qam local
    git tag local
    git branch other
    git update-ref refs/heads/main HEAD
    git pack-refs --all
    git gc --prune=now
    git rev-parse HEAD` });
  assert.equal(receipt.verdict, 'PASS', receipt.stderrPreview);
  assert.equal(git('show-ref'), refs);
  assert.deepEqual(files(), objects);
  assert.throws(() => git('cat-file', '-e', receipt.stdoutPreview));
  assert.equal(git('status', '--porcelain'), '');
});

test('red-only witnesses keep both ends of scrubbed stdout and stderr on noisy green receipts', async t => {
  const { observe, store } = trackAFixture(t);
  const probe = { id: 'noisy', command: 'printf "begin %0800d end" 1; pwd >&2' };
  const { receipt } = await observe(probe);
  assert.equal(receipt.witnessPath, null);
  assert.equal(fs.existsSync(path.join(store.rootDir, 'witness')), false);
  assert.match(receipt.stdoutPreview, /^begin .*….* end$/);
  assert.equal(receipt.stdoutPreview.length, 500);
  assert.equal(receipt.stderrPreview, '<checkout>');
  assert.equal(receipt.stdoutDigest, sha256('begin ' + '1'.padStart(800, '0') + ' end'));
  const optIn = await observe(probe, { writeGreenWitness: true });
  assert.match(fs.readFileSync(optIn.receipt.witnessPath, 'utf8'), /begin .* end/);
});

test('exit 124 is deterministic, timeout and spawn failure are UNKNOWN and retried', async t => {
  const { observe, store, root } = trackAFixture(t);
  const red = (await observe({ id: 'exit', command: 'exit 124' })).receipt;
  assert.deepEqual([red.exitCode, red.timedOut, red.verdict], [124, false, 'FAIL']);
  const flag = path.join(root, 'ready');
  const slow = store.putProbe({ id: 'slow', command: `test -f "${flag}" || sleep 10`, timeoutMs: 250 });
  const timeout = (await observe(slow)).receipt;
  assert.deepEqual([timeout.exitCode, timeout.timedOut, timeout.verdict], [124, true, 'UNKNOWN']);
  fs.writeFileSync(flag, '');
  const retry = await observe(slow);
  assert.deepEqual([retry.cacheHit, retry.flakyQuarantined, retry.receipt.verdict], [false, false, 'PASS']);
  const spawn = (await observe({ id: 'spawn', cwd: 'missing', command: 'true' })).receipt;
  assert.deepEqual([spawn.exitCode, spawn.timedOut, spawn.verdict], [127, false, 'UNKNOWN']);
  for (const r of [red, timeout, spawn]) assert.ok(fs.existsSync(r.witnessPath));
});

test('required probe aggregation fails closed and deterministic red takes precedence', async t => {
  const { store, repoDir, base, claim, certify } = trackAFixture(t);
  store.putProbe({ id: 'green', command: 'true' });
  store.putProbe({ id: 'flaky', command: 'true', flaky: true });
  store.putProbe({ id: 'red', command: 'false' });
  store.putProbe({ id: 'infra', command: 'true', cwd: 'absent', holdout: true });
  const check = requiredProbeIds => evaluateClaimProbes({
    store, repoDir, commitSha: base, claim: { requiredProbeIds }, requireComplete: true,
  });
  for (const id of ['flaky', 'infra', 'missing']) {
    const res = await check(['green', id]);
    assert.deepEqual([res.passed, res.verdict, res.overfitDetected], [false, 'UNKNOWN', false]);
    assert.equal((await check(['red', id])).verdict, 'FAIL');
  }
  claim('uncertain', ['flaky', 'green']);
  claim('broken', ['red']);
  const result = await certify({ verifyCmd: 'true', failFast: true });
  assert.deepEqual(result.unknownClaimIds, ['uncertain']);
  assert.deepEqual(result.failedClaimIds, ['broken']);
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.globalReceipt, null);
  const global = await certify({ claims: [], verifyCmd: 'exit 124' });
  assert.deepEqual([global.verdict, global.globalReceipt.probeId, global.probeRuns], ['FAIL', 'P-GLOBAL-VERIFY-CMD', 1]);
});

test('approved oracle overrides edited tests and partitions evidence, custom closures and shared runs', async t => {
  const { base, commit, observe, claim, certify, store } = trackAFixture(t);
  const commitSha = commit({ value: 'broken', oracle: 'true' });
  const probe = store.putProbe({
    id: 'pinned', command: 'sh oracle', reads: ['value'], pinnedOracleSha: base, pinnedPaths: ['oracle'], shareable: true,
  });
  const options = { commitSha, computeClosureHashFn: dir => sha256(fs.readFileSync(path.join(dir, 'oracle'))) };
  const pinned = await observe(probe, options);
  const allowed = await observe(probe, { ...options, allowOracleUpdate: true });
  const plain = await observe({ ...probe, pinnedOracleSha: null, pinnedPaths: [] }, options);
  assert.deepEqual([pinned.receipt.verdict, allowed.receipt.verdict, plain.receipt.verdict], ['FAIL', 'PASS', 'PASS']);
  assert.equal(new Set([pinned, allowed, plain].map(r => r.receipt.evidenceKey)).size, 3);
  assert.equal((await observe(probe, options)).cacheHit, true);
  claim('protected', ['pinned']);
  claim('approved', ['pinned'], 'PROVEN', { allowOracleUpdate: true });
  const result = await certify({ commitSha });
  assert.equal(result.probeRuns, 2);
  assert.deepEqual(result.failedClaimIds, ['protected']);
});

test('standing certification shares only opted-in probes within a trial and filters provisional obligations', async t => {
  const { store, claim, certify, base } = trackAFixture(t);
  store.putProbe({ id: 'shared', shareable: true, pure: false, command: 'true' });
  store.putProbe({ id: 'private', command: 'true' });
  const probes = ['shared', 'private'];
  claim('standing', probes);
  claim('first', probes, 'PROVEN');
  claim('second', probes, 'PROVEN');
  claim('old', probes, 'RETIRED');
  claim('collateral', probes, 'PROVEN', { provisionalAt: base });
  claim('moot', probes, 'MOOT', { provisionalAt: base });
  claim('saved', probes, 'MOOT');
  store.recordDuplicateSaved('saved', 'b');
  const pendingChanges = [{ id: 'a', claimId: 'first' }, { id: 'b', claimId: 'second' }];
  const trial = () => certify({ pendingChanges, includedChangeIds: new Set(['a']) });
  const result = await trial();
  assert.deepEqual(result.evaluatedClaimIds, ['standing', 'first']);
  assert.equal(result.probeRuns, 3);
  const { first, standing } = result.receiptsByClaim;
  assert.equal(first[0].id, standing[0].id);
  assert.notEqual(first[1].id, standing[1].id);
  assert.notEqual((await trial()).receiptsByClaim.first[0].id, first[0].id);
  const cached = await certify({ pendingChanges, includedChangeIds: ['a'], forceRun: false });
  assert.notEqual(cached.receiptsByClaim.first[1].id, cached.receiptsByClaim.standing[1].id);
  const full = await certify();
  assert.deepEqual(full.evaluatedClaimIds, ['standing', 'first', 'second', 'collateral', 'moot', 'saved']);
  assert.equal(full.probeRuns, 7);
});

test('exclusive probes never overlap with ordinary or exclusive work in concurrent callers', async t => {
  const { root, observe } = trackAFixture(t);
  const log = path.join(root, 'events');
  const ids = ['ordinary', 'x1', 'x2', 'other'];
  const results = await Promise.all(ids.map(id => observe({
    id, exclusive: id.startsWith('x'), command: `echo +${id} >> "${log}"; sleep 0.15; echo -${id} >> "${log}"`,
  })));
  assert.ok(results.every(r => r.receipt.passed));
  const running = new Set();
  for (const event of fs.readFileSync(log, 'utf8').trim().split('\n')) {
    const id = event.slice(1);
    if (event.startsWith('+')) running.add(id);
    else assert.ok(running.delete(id));
    if ([...running].some(name => name.startsWith('x'))) assert.equal(running.size, 1);
  }
  assert.equal(running.size, 0);
});

test('failure matrix preserves visible diagnostics and marks pre-satisfied claims for settlement', async t => {
  const { store, repoDir, base, commit, claim } = trackAFixture(t);
  const candidateSha = commit({ fixed: 'yes' });
  store.setCandidateHead(candidateSha, base);
  store.putProbe({ id: 'out', command: 'echo diagnosis; false' });
  store.putProbe({ id: 'err', command: 'echo secondary; echo primary >&2; false' });
  store.putProbe({ id: 'fixed', command: 'test -e fixed' });
  store.putProbe({ id: 'always', command: 'true' });
  const claims = ['out', 'err', 'fixed', 'always'].map(id => claim(id, [id], 'OPEN'));
  const options = { store, repoDir, evaluateProbeFn: evaluateProbe, jobs: 2 };
  await buildFailureMatrix({ ...options, baseSha: candidateSha, claims });
  assert.equal(store.getClaim('out').lastFailureSummary, 'diagnosis');
  assert.match(fs.readFileSync(store.getClaim('out').lastWitnessPath, 'utf8'), /diagnosis/);
  assert.equal(store.getClaim('err').lastFailureSummary, 'primary');
  assert.equal(store.getClaim('fixed').provisionalAt, candidateSha);
  claim('kept', ['always'], 'ARMED');
  claim('lost', ['fixed'], 'ARMED', { repairBudgetRemaining: 0 });
  await sweepCollateralFixes({ ...options, candidateSha, changeId: 'fix', primaryClaimId: 'out' });
  assert.equal(store.getClaim('lost').provisionalAt, candidateSha);
  store.setCandidateHead(base, candidateSha);
  await settleProvisionalClaims({ store, repoDir, advancedTo: base });
  for (const [id, state] of Object.entries({ kept: 'LANDED', lost: 'ARMED', fixed: 'ARMED', always: 'MOOT' })) {
    const c = store.getClaim(id);
    assert.deepEqual([c.state, c.provisionalAt, c.repairBudgetRemaining], [state, null, id === 'lost' ? 0 : 1]);
  }
  assert.match(fs.readFileSync(store.eventsPath, 'utf8'), /provisional-evicted/);
});

test('provisional settlement leaves unknown and concurrently edited obligations pending', async t => {
  const { store, repoDir, claim, base } = trackAFixture(t);
  store.putProbe({ id: 'green', command: 'true' });
  const edited = claim('edited', ['green'], 'PROVEN', { provisionalAt: base });
  const unknown = claim('unknown', ['missing'], 'MOOT', { provisionalAt: base });
  const settling = settleProvisionalClaims({ store, repoDir, advancedTo: base });
  const updated = store.putClaim({ ...edited, requiredProbeIds: ['green', 'new'] });
  assert.deepEqual((await settling).unknownClaimIds, ['unknown']);
  assert.deepEqual(store.getClaim('edited'), updated);
  assert.deepEqual(store.getClaim('unknown'), unknown);
});

test('admission rolls back callback, journal and frontier and refuses ineligible claims', async t => {
  const { repoDir, store, base, commit, claim } = trackAFixture(t);
  const headCommit = commit({ change: 'new' });
  const change = store.putChange({ id: 'change', claimId: 'c', baseCommit: base, headCommit });
  const admit = onAdmitTx => admitToCandidateTrain({ store, repoDir, change, onAdmitTx });
  claim('c', [], 'RACING');
  const prove = ({ integratedSha, seq }) => {
    assert.equal(integratedSha, headCommit);
    assert.equal(store.getFrontier().candidateHead, integratedSha);
    assert.equal(store.listAdmissions()[0].seq, seq);
    store.transitionClaim('c', 'PROVEN');
  };
  await assert.rejects(admit(args => { prove(args); throw new Error('abort'); }), /abort/);
  assert.equal(store.getClaim('c').state, 'RACING');
  for (const state of ['QUARANTINE', 'RETIRED']) {
    claim('c', [], state);
    assert.equal((await admit(assert.fail)).admitted, false);
  }
  assert.equal(store.getFrontier().candidateHead, base);
  assert.deepEqual(store.listAdmissions(), []);
  store.putClaim({ id: 'c', requiredProbeIds: [], state: 'RACING' }, { allowAmend: true });
  assert.ok((await admit(prove)).admitted);
  assert.equal(store.getClaim('c').state, 'PROVEN');
});

async function trackAStack({ store, repoDir, base, claim, commit }, count) {
  const pendingChanges = [];
  let baseCommit = base;
  for (let i = 0; i < count; i++) {
    const id = 'change' + i;
    const headCommit = commit({ [id]: id });
    const change = store.putChange({ id, baseCommit, headCommit, claimId: claim('c' + i, [], 'PROVEN').id });
    await admitToCandidateTrain({ store, repoDir, change, recordJournal: true });
    pendingChanges.push(change);
    baseCommit = headCommit;
  }
  return { store, repoDir, pendingChanges, isolationMode: 'bisect', syncCandidate: true };
}

test('bisection tries the red claim first and skips other claims and global verification on a red prefix', async t => {
  const fx = trackAFixture(t);
  const train = await trackAStack(fx, 4);
  const { claim, store, certify } = fx;
  store.putProbe({ id: 'smoke', command: 'true' });
  store.putProbe({ id: 'guard', command: 'test ! -f change1' });
  const claims = [claim('slow', ['smoke']), claim('regression', ['guard'])];
  const trials = [];
  const result = await advanceVerifiedTrain({ ...train, batchVerifierFn: async (batch, commitSha, context) => {
    const r = await certify({ claims, commitSha, verifyCmd: 'true', ...context });
    trials.push({ context, r });
    return r;
  } });
  assert.deepEqual(trials[0].r.evaluatedClaimIds, ['slow', 'regression']);
  assert.deepEqual(trials[1].context, { phase: 'prefix', preferClaimIds: ['regression'], failFast: true });
  assert.deepEqual(trials[1].r.evaluatedClaimIds, ['regression']);
  assert.equal(trials[1].r.probeRuns, 1);
  assert.equal(trials[1].r.globalReceipt, null);
  assert.deepEqual(result.promotedIds, ['change0', 'change2', 'change3']);
  assert.equal(store.getClaim('c1').repairBudgetRemaining, 0);
});

test('UNKNOWN on tip, prefix, base or ddmin leaves all admissions and budgets intact', async t => {
  const fx = trackAFixture(t);
  const train = await trackAStack(fx, 2);
  const { store } = fx;
  const frontier = store.getFrontier();
  const admissions = store.listAdmissions();
  for (const [isolationMode, stop] of [['bisect', 'tip'], ['bisect', 'prefix'], ['bisect', 'base'], ['ddmin', 'prefix']]) {
    const result = await advanceVerifiedTrain({ ...train, isolationMode, batchVerifierFn: async (batch, sha, ctx) => {
      assert.equal(ctx.failFast, ctx.phase === 'prefix');
      return ctx.phase === stop ? { passed: false, verdict: 'UNKNOWN', unknownClaimIds: ['c0'] } : false;
    } });
    assert.deepEqual([result.advancedTo, result.infraBlocked], [null, true]);
    assert.deepEqual(result.conflicts, [{ changeIds: [], reason: 'verification-unknown' }]);
    assert.deepEqual(store.getFrontier(), frontier);
    assert.deepEqual(store.listAdmissions(), admissions);
    assert.ok(store.listClaims().every(c => c.state === 'PROVEN' && c.repairBudgetRemaining === 1));
  }
});

test('inherited Git variables cannot redirect observer, worktree or train commands', async t => {
  const { repoDir, root, store, base, observe, claim } = trackAFixture(t);
  const saved = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_SUPER_PREFIX']) {
    process.env[key] = path.join(root, 'missing');
    t.after(() => { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; });
  }
  const { receipt } = await observe({ id: 'git', command: 'test -z "$GIT_SUPER_PREFIX" && git rev-parse HEAD' });
  assert.equal(receipt.stdoutPreview, base);
  const forwarded = await observe({ id: 'forward', command: 'git rev-parse HEAD' }, { env: { GIT_DIR: process.env.GIT_DIR } });
  assert.equal(forwarded.receipt.stdoutPreview, base);
  const pool = createWorktreePool(repoDir, path.join(root, 'work'));
  const wt = pool.acquire('builder', base);
  try {
    fs.writeFileSync(path.join(wt.wtDir, 'value'), 'new');
    const diff = pool.extractDiff(wt);
    assert.deepEqual(diff.writes, ['value']);
    const change = store.putChange({ ...diff, id: 'diff', claimId: claim('c', [], 'PROVEN').id });
    assert.ok((await admitToCandidateTrain({ store, repoDir, change })).admitted);
  } finally {
    pool.release(wt);
  }
  assert.equal(fs.existsSync(wt.wtDir), false);
});

test('OCC recognizes directory scopes and wildcard overlaps', () => {
  const result = checkOccCompatibility({
    trunkChanges: [{ writes: ['src/a/file.js', 'docs'] }],
    candidateChange: { reads: ['src/**'], writes: ['docs/index.md', 'other'] },
  });
  assert.deepEqual(result.readConflicts, ['src/**']);
  assert.deepEqual(result.writeConflicts, ['docs/index.md']);
});

test('agent streams count each identified usage once and preserve anonymous turns', () => {
  const usage = { input_tokens: 10, cached_input_tokens: 6, output_tokens: 3 };
  const jsonl = docs => docs.map(doc => JSON.stringify(doc)).join('\n');
  for (const key of ['id', 'turn_id', 'request_id']) {
    const docs = ['one', 'one', 'two', undefined, undefined].map(id => ({ type: 'turn.completed', [key]: id, usage }));
    const result = parseAgentOutput(jsonl(docs));
    assert.deepEqual([result.tokensUsed, result.cacheHitTokens], [52, 24]);
  }
  const messages = ['m', 'm', 'other'].map(id => ({ type: 'assistant', message: { id, usage } }));
  assert.equal(parseAgentOutput(jsonl(messages)).tokensUsed, 26);
});


test('certification rebuilds once per trial across ordinary runs, parallel claims and global verification', async t => {
  const { options, dir, write, store, setup, observe } = track1Fixture(t);
  const log = path.join(dir, 'builds');
  const stop = path.join(dir, 'broken');
  setup({
    command: `echo build >> "${log}"; test ! -f "${stop}" || exit 2; test ! -e other && cp src/value artifact`,
    outputs: ['artifact'],
  });
  write('src/value', 'dirty');
  const command = 'test "$(cat artifact)" = clean';
  const probes = ['a', 'b'].map(id => store.putProbe({ id, command }));
  const claims = probes.map(({ id }) => ({ id, requiredProbeIds: [id] }));
  const builds = () => fs.readFileSync(log, 'utf8').trim().split('\n').length;
  const certify = () => certifyStanding({ ...options, claims, verifyCmd: command });
  assert.equal((await observe(probes[0])).receipt.verdict, 'PASS');
  assert.equal((await certify()).verdict, 'PASS');
  assert.equal(builds(), 2);
  const claim = { requiredProbeIds: ['a', 'b'] };
  assert.equal((await evaluateClaimProbes({ ...options, claim, freshSetup: true, jobs: 2 })).verdict, 'PASS');
  assert.equal(builds(), 3);
  fs.writeFileSync(stop, '');
  const broken = await certify();
  assert.equal(broken.verdict, 'FAIL');
  assert.deepEqual(broken.failedClaimIds, ['a', 'b']);
  assert.match(broken.globalReceipt.stderrPreview, /setup build failed \(exit 2\)/);
  assert.equal(builds(), 4, 'a failed producer also runs only once in a trial');
  fs.unlinkSync(stop);
  assert.equal((await certify()).verdict, 'PASS', 'consumers that never ran were not quarantined');
  assert.equal(builds(), 5);
  assert.deepEqual((await Promise.all([certify(), certify()])).map(r => r.verdict), ['PASS', 'PASS']);
  assert.equal(builds(), 7, 'concurrent trials never share a producer');
});

test('a promotion settles only provisional claims whose definitions still match the successful trial', async t => {
  const { options, store } = track1Fixture(t);
  const { commitSha } = options;
  store.setVerifiedHead('prior', null);
  store.setCandidateHead(commitSha, null);
  const claims = ['unchanged', 'edited', 'redefined'].map(id => {
    store.putProbe({ id, command: 'true' });
    return store.putClaim({ id, state: 'PROVEN', provisionalAt: commitSha, requiredProbeIds: [id] });
  });
  const pendingChanges = [{ id: 'fix', claimId: 'primary' }];
  assert.equal((await certifyStanding({ ...options, claims, pendingChanges })).verdict, 'PASS');
  store.putClaim({ ...claims[1], requiredProbeIds: ['edited', 'extra'] });
  store.putProbe({ id: 'redefined', command: 'false' });
  store.setVerifiedHead(commitSha, 'prior');
  assert.equal(store.getClaim('unchanged').state, 'LANDED');
  assert.equal(store.getClaim('edited').state, 'PROVEN');
  assert.equal(store.getClaim('redefined').state, 'PROVEN');
});

test('a consumer can rewrite and delete restored files without touching cached packages or later checkouts', async t => {
  const { setup, observe, store } = track1Fixture(t);
  setup({
    command: 'mkdir -p node_modules/pkg dist && cp src/value node_modules/pkg/data && chmod 444 node_modules/pkg/data'
      + ' && ln -s ../src node_modules/workspace && cp src/value dist/result',
    outputs: ['node_modules', 'dist'],
  });
  const check = 'test "$(cat node_modules/pkg/data)" = clean && test "$(cat dist/result)" = clean'
    + ' && test "$(cat node_modules/workspace/value)" = clean';
  const mutate = await observe({ id: 'mutate', command: check + ' && echo bad > node_modules/pkg/data && rm dist/result' });
  assert.equal(mutate.receipt.verdict, 'PASS', mutate.receipt.stderrPreview);
  const cache = path.join(store.rootDir, 'cache/setup');
  const out = path.join(cache, fs.readdirSync(cache)[0], 'out');
  for (const file of ['node_modules/pkg/data', 'dist/result']) assert.equal(fs.readFileSync(path.join(out, file), 'utf8'), 'clean');
  const next = await observe({ id: 'read', command: check });
  assert.deepEqual(next.setupsBuilt, []);
  assert.equal(next.receipt.verdict, 'PASS');
});

test('setup outputs reject checkout escapes, tracked overlap and links outside the tree', async t => {
  const { setup, observe, options, dir } = track1Fixture(t);
  const step = { id: 'build', command: 'true' };
  for (const rel of ['.', '../outside', '/tmp/absolute', '.git/config', 'dir/../../escape']) {
    assert.throws(() => normalizeSetup({ ...step, outputs: [rel] }), RangeError);
  }
  const probe = { id: 'read', command: 'true' };
  setup({ ...step, outputs: ['src'] });
  await assert.rejects(observe(probe), /overlaps tracked/);
  setup({ ...step, outputs: ['src'], allowTrackedOutputs: true });
  assert.equal((await observe(probe)).receipt.verdict, 'PASS');
  await assert.rejects(observe({ ...probe, pinnedOracleSha: options.commitSha, pinnedPaths: ['src/value'] }), /pinned oracle/);
  setup({ command: `ln -s "${dir}" artifact`, outputs: ['artifact'] });
  await assert.rejects(observe(probe), /symlink escapes/);
});

test('editable Python paths in Unix and Windows venv layouts produce UNKNOWN before running a probe', async t => {
  const { options, write, observe } = track1Fixture(t);
  const site = '.venv/lib/python3.12/site-packages';
  write('src/value', 'dirty');
  write(site + '/plain.pth', '# safe\n.\n');
  const probe = { id: 'editable', command: 'test -f .venv/lib/python3.12/site-packages/plain.pth' };
  assert.equal((await observe(probe)).receipt.verdict, 'PASS');
  for (const [file, contents] of [
    [site + '/source.pth', options.repoDir + '/src\n'],
    [site + '/source.egg-link', '../../../../src\n.\n'],
    ['.venv/Lib/site-packages/editable.pth', options.repoDir + '\n'],
    [site + '/hook.pth', 'import __editable___pkg_finder; __editable___pkg_finder.install()\n'],
  ]) {
    write(file, contents);
    const { receipt, cacheHit } = await observe(probe);
    assert.equal(cacheHit, false);
    assert.equal(receipt.verdict, 'UNKNOWN', file);
    assert.match(receipt.stderrPreview, /dependency leak/);
    fs.unlinkSync(path.join(options.repoDir, file));
  }
});

test('unshallow changes evidence at the same SHA with or without declared refs', async t => {
  const { git, dir, options, observe } = track1Fixture(t);
  git('commit', '--allow-empty', '-qm', 'tip');
  const repoDir = path.join(dir, 'shallow');
  git('clone', '-q', '--depth=1', 'file://' + options.repoDir, repoDir);
  const tip = { repoDir, commitSha: git('rev-parse', 'HEAD') };
  const probes = [[], ['refs/tags/*']].map((gitRefs, i) => ({ id: 'depth' + i, command: 'git rev-list --count HEAD', gitRefs }));
  const before = await Promise.all(probes.map(p => observe(p, tip)));
  git('-C', repoDir, 'fetch', '-q', '--unshallow');
  for (const [i, probe] of probes.entries()) {
    const after = await observe(probe, tip);
    assert.equal(before[i].receipt.stdoutPreview, '1');
    assert.equal(after.receipt.stdoutPreview, '2');
    assert.equal(after.cacheHit, false);
    assert.notEqual(after.receipt.evidenceKey, before[i].receipt.evidenceKey);
    assert.equal((await observe(probe, tip)).cacheHit, true);
  }
});

test('symbolic refs retain their targets privately and retargeting at the same object invalidates evidence', async t => {
  const { git, observe } = track1Fixture(t);
  const prefix = 'refs/remotes/origin/';
  const head = prefix + 'HEAD';
  const probe = { id: 'remote', gitRefs: [head], command: `git symbolic-ref ${head} && git rev-parse --verify ${head} >/dev/null && git symbolic-ref ${head} refs/heads/local` };
  for (const name of ['main', 'other']) git('update-ref', prefix + name, 'HEAD');
  for (const name of ['main', 'other']) {
    git('symbolic-ref', head, prefix + name);
    const { receipt, cacheHit } = await observe(probe);
    assert.equal(receipt.verdict, 'PASS', receipt.stderrPreview);
    assert.equal(cacheHit, false);
    assert.equal(receipt.stdoutPreview, prefix + name);
    assert.equal(git('symbolic-ref', head), prefix + name);
  }
});

test('compaction preserves the opposite verdict before quarantine and keeps a pinned proof', async t => {
  const { store, options, observe, dir } = track1Fixture(t);
  const { commitSha } = options;
  store.setVerifiedHead(commitSha, null);
  const flag = path.join(dir, 'flag');
  const probe = store.putProbe({ id: 'unstable', command: `test -f "${flag}"` });
  const pinned = (await observe(probe, { env: { CASE: 'pinned' } })).receipt;
  store.putClaim({ id: 'open', lastWitnessPath: pinned.witnessPath });
  store.mintAndStoreReceipt({ commitSha, probeId: probe.id, evidenceKey: pinned.evidenceKey, timedOut: true });
  const comparator = (await observe(probe)).receipt;
  fs.writeFileSync(flag, '');
  for (let i = 0; i < 6; i++) await observe(probe, { env: { CASE: String(i) } });
  store.compact();
  assert.ok(store.listReceiptsForCommit(commitSha).some(row => row.id === pinned.id));
  assert.equal(store.getCachedReceipt(pinned.evidenceKey).verdict, 'UNKNOWN', 'a pin cannot resurrect a stale verdict');
  assert.equal(store.getCachedReceipt(comparator.evidenceKey).id, comparator.id);
  assert.equal((await observe(probe, { forceRun: true })).flakyQuarantined, true);
});

test('400 evidence keys on a fixed head stay bounded across short-lived handles and keep the newest comparator', t => checkFixedHead(t, 400));


const ownerDecision = (store, card) => store.putDecision({ tier: 'owner_directive', status: 'live', ...card }, { caller: 'owner' });
const scripted = (build) => createAgentRunner({
  scriptedBuilder: async (ctx) => ({ vendor: 'local', model: 'scripted', tokensUsed: 10, ...(await build(ctx)) }),
});
// A failure with a diagnostic at a place inside the checkout: what a root-cause cluster is built on.
const crash = (message, file = 'shared.txt') => `echo "Error: ${message}" >&2; echo "    at check ($PWD/${file}:1:1)" >&2; exit 1`;

// ---------------------------------------------------------------------------------------------
// (a) Prerequisite readiness
// ---------------------------------------------------------------------------------------------

test('(a) run: a slice is dispatched only once everything it builds on is admitted, and waiting costs it nothing', async (t) => {
  const fx = kernel(t, { README: 'base\n' });
  const { store } = fx;
  const slice = (id, after, command) => {
    store.putProbe({ id: `P-${id}`, command });
    store.putClaim({ id, requiredProbeIds: [`P-${id}`], scope: [`${id.toLowerCase()}.txt`], after, risk: 0.1 });
  };
  slice('WIRE', [], 'grep -q wire-v2 wire.txt');
  slice('OPS', ['WIRE'], 'grep -q wire-v2 wire.txt && grep -q ops ops.txt');
  slice('VARA', ['WIRE'], 'grep -q wire-v2 wire.txt && grep -q vara vara.txt');
  const calls = { WIRE: 0, OPS: 0, VARA: 0 };
  const sawWire = {};
  const runner = scripted(({ claim, wtDir }) => {
    calls[claim.id]++;
    const name = claim.id.toLowerCase();
    if (claim.id === 'WIRE') {
      // The contract slice needs its one repair: the slices behind it must not pay for that.
      fs.writeFileSync(path.join(wtDir, 'wire.txt'), calls.WIRE === 1 ? 'wire-v1\n' : 'wire-v2\n');
    } else {
      sawWire[claim.id] = fs.existsSync(path.join(wtDir, 'wire.txt')) ? fs.readFileSync(path.join(wtDir, 'wire.txt'), 'utf8').trim() : null;
      fs.writeFileSync(path.join(wtDir, `${name}.txt`), `${name}\n`);
    }
  });
  const untouched = () => ['OPS', 'VARA'].map((id) => {
    const { state, repairBudgetRemaining, handoffsUsed, tokensUsed } = store.getClaim(id);
    return [state, repairBudgetRemaining, handoffsUsed, tokensUsed];
  });
  const waiting = [
    { claimId: 'OPS', reason: 'prerequisite-pending', pending: ['WIRE'] },
    { claimId: 'VARA', reason: 'prerequisite-pending', pending: ['WIRE'] },
  ];

  const first = await fx.tick(runner);
  assert.deepEqual(first.executed.map((e) => e.id), ['WIRE'], 'only the slice nothing waits for is dispatched');
  assert.deepEqual(first.blocked, waiting);
  assert.deepEqual(first.repairScheduled, ['WIRE']);
  assert.deepEqual(untouched(), [['ARMED', 1, 0, 0], ['ARMED', 1, 0, 0]]);

  const second = await fx.tick(runner);
  assert.deepEqual(second.executed.map((e) => e.id), ['WIRE'], 'the prerequisite was still in repair when this tick chose its work');
  assert.deepEqual(second.blocked, waiting);
  assert.deepEqual(second.proven, ['WIRE']);
  assert.deepEqual(untouched(), [['ARMED', 1, 0, 0], ['ARMED', 1, 0, 0]]);
  assert.deepEqual(sql(store, "SELECT claim_id FROM dispatch_epochs WHERE claim_id IN ('OPS', 'VARA')"), [], 'no dispatch slot, no epoch: the breaker never heard of them');
  assert.deepEqual(sql(store, "SELECT claim_id FROM token_ledger WHERE claim_id IN ('OPS', 'VARA')"), []);
  assert.deepEqual(calls, { WIRE: 2, OPS: 0, VARA: 0 });
  const contractHead = store.getFrontier().candidateHead;
  assert.equal(fx.show(contractHead, 'wire.txt'), 'wire-v2');

  const third = await fx.tick(runner);
  assert.deepEqual(third.blocked, []);
  assert.equal(third.baseSha, contractHead, 'both are built on the head that contains the admitted contract');
  assert.deepEqual(third.executed.map((e) => e.id).sort(), ['OPS', 'VARA'], 'and they run side by side');
  assert.deepEqual(sawWire, { OPS: 'wire-v2', VARA: 'wire-v2' });
  assert.deepEqual(third.proven.sort(), ['OPS', 'VARA']);
  assert.deepEqual(['WIRE', 'OPS', 'VARA'].map((id) => store.getClaim(id).state), ['LANDED', 'LANDED', 'LANDED']);
  assert.deepEqual(['OPS', 'VARA'].map((id) => [store.getClaim(id).repairBudgetRemaining, store.getClaim(id).handoffsUsed]), [[1, 1], [1, 1]]);
  assert.deepEqual(calls, { WIRE: 2, OPS: 1, VARA: 1 });
  // The wait is on the record once per claim, not once per tick, and it never spent anything.
  assert.deepEqual(eventsOf(store, 'dispatch.blocked'), waiting.map((block) => ({ ...block, spendBudget: false })));
});

test('(a) run: a cycle, an unknown or an isolated prerequisite blocks its slices without a crash, a dispatch or a charge', async (t) => {
  const fx = kernel(t, { README: 'base\n' });
  const { store } = fx;
  const slice = (id, after, state = 'OPEN') => {
    store.putProbe({ id: `P-${id}`, command: `test -f ${id}.txt` });
    store.putClaim({ id, requiredProbeIds: [`P-${id}`], scope: [`${id}.txt`], after, state, risk: 0.1 });
  };
  slice('A', ['B']);
  slice('B', ['A']);
  slice('C', ['A']); // not on the cycle, only behind it
  slice('SELF', ['SELF']);
  slice('D', ['GHOST']); // names a claim that was never registered
  slice('Q', [], 'QUARANTINE');
  slice('E', ['Q']);
  slice('FREE', []);
  const built = [];
  const runner = scripted(({ claim, wtDir }) => {
    built.push(claim.id);
    fs.writeFileSync(path.join(wtDir, `${claim.id}.txt`), 'done\n');
  });

  const report = await fx.idle(runner);
  assert.deepEqual(built, ['FREE'], 'the loop does the work that is ready and nothing else');
  assert.equal(store.getClaim('FREE').state, 'LANDED');
  const reasons = Object.fromEntries(report.snapshot.prerequisiteBlocked.map((block) => [block.claimId, [block.reason, block.pending]]));
  assert.deepEqual(reasons, {
    A: ['prerequisite-cycle', ['B']],
    B: ['prerequisite-cycle', ['A']],
    C: ['prerequisite-cycle', ['A']],
    SELF: ['prerequisite-cycle', ['SELF']],
    D: ['prerequisite-unsatisfiable', ['GHOST']],
    E: ['prerequisite-unsatisfiable', ['Q']],
  });
  for (const id of ['A', 'B', 'C', 'SELF', 'D', 'E']) {
    const claim = store.getClaim(id);
    assert.deepEqual([claim.state, claim.repairBudgetRemaining, claim.handoffsUsed], ['ARMED', 1, 0], id);
  }
  assert.deepEqual(sql(store, "SELECT claim_id FROM dispatch_epochs WHERE claim_id != 'FREE'"), []);
  assert.ok(report.ticks.length <= 3, `the loop ends once nothing is ready: ${report.ticks.length} ticks`);
  assert.deepEqual(store.listActiveLeases(), []);

  // 12,000 slices in one chain that ends in a cycle: walked without recursion, in one tick.
  const deep = kernel(t, { README: 'base\n' });
  const N = 12_000;
  deep.store.tx(() => {
    for (let i = 0; i < N; i++) deep.store.putClaim({ id: `S-${i}`, state: 'ARMED', after: [`S-${i === N - 1 ? N - 2 : i + 1}`] });
  });
  const tick = await deep.tick(runner);
  assert.deepEqual([tick.executed.length, tick.blocked.length], [0, N]);
  assert.ok(tick.blocked.every((block) => block.reason === 'prerequisite-cycle'));
  assert.deepEqual(built, ['FREE']);
});

// ---------------------------------------------------------------------------------------------
// (b) Write fences on the integrated delta
// ---------------------------------------------------------------------------------------------

const KERNEL_TREE = {
  'alphax-kernel/k1.js': 'export const k1 = 1;\n',
  'alphax-kernel/k2.js': 'export const k2 = 2;\n',
  'alphax-kernel/k3.js': 'export const k3 = 3;\n',
  'src/a.js': ['export const a = 1;', 'export const b = 2;', 'export const c = 3;', 'export const d = 4;', 'export const e = 5;', ''].join('\n'),
};
const zeroKernel = (store) => ownerDecision(store, {
  id: 'D-ZERO-KERNEL', kind: 'non-goal', sourceWordId: 'W-1', text: 'zero-kernel projection', denyWrites: ['alphax-kernel/**'],
});

test('(b) changed files: a move counts on both sides, a mode or type edit is a write, and no in-tree config hides a path', (t) => {
  const fx = kernel(t, { ...KERNEL_TREE, ' lead space.txt': 'x\n', 'tab\tname.txt': 'x\n', 'line\nbreak.txt': 'x\n', 'ünï.txt': 'x\n', 'gone.txt': 'x\n' });
  const { git, repoDir, baseSha } = fx;
  const head = fx.commitOn(baseSha, { ' lead space.txt': 'y\n', 'tab\tname.txt': 'y\n', 'line\nbreak.txt': 'y\n', 'ünï.txt': 'y\n', 'bin.dat': Buffer.from([0, 1, 2]) }, () => {
    git('mv', 'alphax-kernel/k2.js', 'src/k2.js'); // moved out of the fenced directory
    fs.chmodSync(path.join(repoDir, 'alphax-kernel/k1.js'), 0o755); // mode only
    fs.rmSync(path.join(repoDir, 'alphax-kernel/k3.js'));
    fs.symlinkSync('k1.js', path.join(repoDir, 'alphax-kernel/k3.js')); // a file becomes a symlink
    git('rm', '-q', 'gone.txt');
  });
  const expected = [' lead space.txt', 'alphax-kernel/k1.js', 'alphax-kernel/k2.js', 'alphax-kernel/k3.js', 'bin.dat', 'gone.txt',
    'line\nbreak.txt', 'src/k2.js', 'tab\tname.txt', 'ünï.txt'];
  // A repository that asks for rename detection everywhere still gets both sides.
  git('config', 'diff.renames', 'copies');
  assert.deepEqual(collectChangedFiles(repoDir, baseSha, head).sort(), expected);
  assert.deepEqual(inspectCommitDiff(repoDir, baseSha, head).writes.sort(), expected);
  assert.deepEqual(collectChangedFiles(repoDir, head, head), []);
  assert.throws(() => collectChangedFiles(repoDir, '--output=/tmp/x', head), /requires two commits/);

  // A submodule pointer under a fenced path, moved by a commit whose own .gitmodules says "ignore = all":
  // every porcelain diff drops it, the tree comparison does not.
  const pinned = fx.commitOn(baseSha, { '.gitmodules': '[submodule "lib"]\n\tpath = vendor/lib\n\turl = ./nowhere\n\tignore = all\n' },
    () => { fs.mkdirSync(path.join(repoDir, 'vendor/lib'), { recursive: true }); git('update-index', '--add', '--cacheinfo', `160000,${baseSha},vendor/lib`); });
  const bumped = fx.commitOn(pinned, { 'note.txt': 'visible\n' },
    () => { fs.mkdirSync(path.join(repoDir, 'vendor/lib'), { recursive: true }); git('update-index', '--add', '--cacheinfo', `160000,${head},vendor/lib`); });
  git('checkout', '-q', '--detach', bumped); // .gitmodules is read from the working tree
  assert.equal(git('diff', '--numstat', '--no-renames', pinned, bumped), '1\t0\tnote.txt', 'the porcelain diff shows only the decoy');
  assert.deepEqual(collectChangedFiles(repoDir, pinned, bumped).sort(), ['note.txt', 'vendor/lib']);
  assert.deepEqual(inspectCommitDiff(repoDir, pinned, bumped).writes.sort(), ['note.txt', 'vendor/lib']);
});

test('(b) train: a range of commits, a merge inside it or a mode-only edit cannot carry a fenced path onto the candidate head', async (t) => {
  const fx = kernel(t, KERNEL_TREE);
  const { store, repoDir, baseSha, git } = fx;
  zeroKernel(store);
  store.putClaim({ id: 'OPS', state: 'ARMED' });
  store.putClaim({ id: 'NARROW', state: 'ARMED', writeScope: ['src/**'] });
  const admit = (change, options = {}) => admitToCandidateTrain({ store, repoDir, change, recordJournal: true, ...options });
  const refusedFor = async (id, claimId, headCommit, declared) => {
    // The change record says what its builder reported: the last commit only.
    const change = store.putChange({ id, claimId, baseCommit: baseSha, headCommit, writes: declared });
    assert.deepEqual(checkWriteFences(store, store.getClaim(claimId), change.writes), [], `${id}: the declared write set is clean`);
    const adm = await admit(change);
    assert.deepEqual([adm.admitted, adm.reason, adm.mergeOnly, adm.newCandidateHead], [false, 'fence-violation', false, null], id);
    assert.deepEqual(store.getFrontier().candidateHead, baseSha, `${id}: the candidate head did not move`);
    return adm.violations;
  };

  // denyWrites · two commits: the first rewrites the kernel, the second is all the change admits to.
  const hidden = fx.commitOn(baseSha, { 'alphax-kernel/k1.js': 'export const k1 = 99;\n' });
  const twoCommits = fx.commitOn(hidden, { 'src/ops.js': 'export const ops = 1;\n' });
  assert.deepEqual((await refusedFor('chg-range', 'OPS', twoCommits, ['src/ops.js'])).map((v) => [v.decisionId, v.sourceWordId, v.files]),
    [['D-ZERO-KERNEL', 'W-1', ['alphax-kernel/k1.js']]]);

  // denyWrites · a merge commit inside the range brings the kernel edit in from a side branch.
  const side = fx.commitOn(baseSha, { 'alphax-kernel/k2.js': 'export const k2 = 99;\n' });
  const merged = fx.commitOn(baseSha, { 'src/ops.js': 'export const ops = 1;\n' }, () => {
    git('add', '-A');
    git('commit', '-qm', 'the visible part');
    git('merge', '-q', '--no-ff', '-m', 'merge side', side);
  });
  assert.deepEqual((await refusedFor('chg-merge', 'OPS', merged, ['src/ops.js'])).map((v) => v.files), [['alphax-kernel/k2.js']]);

  // denyWrites · a mode-only edit of a fenced file, next to an ordinary change.
  const chmod = fx.commitOn(baseSha, { 'src/ops.js': 'export const ops = 1;\n' }, () => fs.chmodSync(path.join(repoDir, 'alphax-kernel/k3.js'), 0o755));
  assert.deepEqual((await refusedFor('chg-mode', 'OPS', chmod, ['src/ops.js'])).map((v) => v.files), [['alphax-kernel/k3.js']]);

  // writeScope · the first of two commits writes outside the claim's allow-list.
  const stray = fx.commitOn(fx.commitOn(baseSha, { 'docs/guide.md': '# guide\n' }), { 'src/narrow.js': 'export const narrow = 1;\n' });
  assert.deepEqual((await refusedFor('chg-scope', 'NARROW', stray, ['src/narrow.js'])).map((v) => [v.decisionId, v.rule, v.files]),
    [[null, 'write-scope src/**', ['docs/guide.md']]]);
  assert.deepEqual(store.listAdmissions(), [], 'nothing entered the journal');

  // The check is the default, not a favour of the caller: it can be replaced, or switched off on purpose.
  let asked = null;
  const clean = store.putChange({ id: 'chg-clean', claimId: 'OPS', baseCommit: baseSha, headCommit: fx.commitOn(baseSha, { 'src/ops.js': 'export const ops = 1;\n' }), writes: ['src/ops.js'] });
  await assert.rejects(admit(clean, { policyCheck: async () => [] }), /policyCheck must be synchronous/);
  const admitted = await admit(clean, { policyCheck: (ctx) => { asked = ctx; return []; } });
  assert.equal(admitted.admitted, true);
  assert.deepEqual([asked.change.id, asked.parentSha, asked.integratedSha, asked.writes], ['chg-clean', baseSha, admitted.newCandidateHead, ['src/ops.js']]);
  assert.deepEqual(store.listAdmissions().map((row) => row.changeId), ['chg-clean']);
  const optOut = store.putChange({ id: 'chg-opt-out', claimId: 'OPS', baseCommit: admitted.newCandidateHead, writes: [],
    headCommit: fx.commitOn(admitted.newCandidateHead, { 'alphax-kernel/k1.js': 'export const k1 = 7;\n' }) });
  assert.equal((await admit(optOut)).reason, 'fence-violation');
  assert.equal((await admit(optOut, { policyCheck: null })).admitted, true, 'only an explicit null turns the fences off');
});

test('(b) train: a fence recorded while the merge is verified binds it, and a merge that carries an edit across a boundary is a rebase', async (t) => {
  const fx = kernel(t, KERNEL_TREE);
  const { store, repoDir, baseSha, git } = fx;
  store.putClaim({ id: 'LATE', state: 'ARMED' });
  store.putClaim({ id: 'MOVE', state: 'ARMED' });
  store.putClaim({ id: 'NARROW', state: 'ARMED', writeScope: ['src/**'] });

  // The owner fences a path between the first look and the write lock.
  const late = store.putChange({ id: 'chg-late', claimId: 'LATE', baseCommit: baseSha, reads: ['src'], writes: ['src/late.js'],
    headCommit: fx.commitOn(baseSha, { 'src/late.js': 'export const late = 1;\n' }) });
  let verified = 0;
  const raced = await admitToCandidateTrain({
    store, repoDir, change: late, recordJournal: true, trunkChanges: [{ writes: ['src/a.js'] }],
    verifyRebasedFn: async () => {
      verified++;
      ownerDecision(store, { id: 'D-FREEZE', kind: 'non-goal', sourceWordId: 'W-9', text: 'src/late.js is frozen', denyWrites: ['src/late.js'] });
      return true;
    },
  });
  assert.deepEqual([verified, raced.admitted, raced.reason, raced.violations[0].decisionId], [1, false, 'fence-violation', 'D-FREEZE']);
  assert.equal(store.getFrontier().candidateHead, baseSha);

  // MOVE renames src/a.js while NARROW, built on the old head, edits it inside its own allow-list.
  const move = store.putChange({ id: 'chg-move', claimId: 'MOVE', baseCommit: baseSha, writes: ['src/a.js', 'lib/a.js'],
    headCommit: fx.commitOn(baseSha, {}, () => { fs.mkdirSync(path.join(repoDir, 'lib')); git('mv', 'src/a.js', 'lib/a.js'); }) });
  assert.equal((await admitToCandidateTrain({ store, repoDir, change: move, recordJournal: true })).admitted, true);
  const edit = store.putChange({ id: 'chg-narrow', claimId: 'NARROW', baseCommit: baseSha, writes: ['src/a.js'],
    headCommit: fx.commitOn(baseSha, { 'src/a.js': KERNEL_TREE['src/a.js'].replace('c = 3', 'c = 33') }) });
  assert.deepEqual(checkWriteFences(store, store.getClaim('NARROW'), collectChangedFiles(repoDir, baseSha, edit.headCommit)), [], 'its own range stays in scope');
  const carried = await admitToCandidateTrain({ store, repoDir, change: edit, recordJournal: true, alwaysVerifyMerge: true, verifyRebasedFn: async () => assert.fail('a refused merge is never probed') });
  assert.deepEqual([carried.admitted, carried.reason, carried.mergeOnly], [false, 'fence-violation', true]);
  assert.deepEqual(carried.violations.map((v) => [v.rule, v.files]), [['write-scope src/**', ['lib/a.js']]], 'git followed the rename and wrote outside the allow-list');
  assert.equal(store.getFrontier().candidateHead, move.headCommit);
});

test('(b) run: a candidate whose reported write set hides a fenced path is refused at admission and repaired', async (t) => {
  const fx = kernel(t, KERNEL_TREE);
  const { store, baseSha, workPool } = fx;
  zeroKernel(store);
  store.putProbe({ id: 'P-OPS', command: 'grep -q projection src/ops.js' });
  store.putClaim({ id: 'OPS', requiredProbeIds: ['P-OPS'], scope: ['src/ops.js'], risk: 0.1 });
  const prompts = [];
  const runner = scripted(({ wtDir, contextPack }) => {
    prompts.push(contextPack.dynamicTask);
    fs.writeFileSync(path.join(wtDir, 'src/ops.js'), 'export const projection = 1;\n');
    if (prompts.length === 1) fs.writeFileSync(path.join(wtDir, 'alphax-kernel/k1.js'), 'export const k1 = 99;\n');
  });
  // A worktree pool that under-reports: the scheduler's own look at the candidate sees nothing wrong.
  const pool = { ...workPool, extractDiff: (wt, message) => {
    const diff = workPool.extractDiff(wt, message);
    return { ...diff, writes: diff.writes.filter((file) => !file.startsWith('alphax-kernel/')) };
  } };

  const first = await fx.tick(runner, { pool });
  assert.deepEqual([first.fenceRefused, first.proven, first.repairScheduled], [['OPS'], [], ['OPS']]);
  const refused = store.getClaim('OPS');
  assert.deepEqual([refused.state, refused.repairBudgetRemaining], ['REPAIR', 0], 'a fence its own range crosses is the builder\'s red');
  assert.match(refused.lastFailureSummary, /FENCE D-ZERO-KERNEL \[W-1\] \(deny-writes alphax-kernel\/\*\*\): 1 file\(s\) written across the boundary: alphax-kernel\/k1\.js/);
  assert.deepEqual([store.getFrontier().candidateHead, store.listAdmissions()], [baseSha, []]);

  await fx.idle(runner, { pool });
  assert.equal(store.getClaim('OPS').state, 'LANDED');
  assert.match(prompts[1], /Latest Failure Witness[\s\S]*FENCE D-ZERO-KERNEL \[W-1\]/, 'the repair is told which boundary it crossed');
  assert.equal(fx.show(store.getFrontier().verifiedHead, 'alphax-kernel/k1.js'), 'export const k1 = 1;');
});

test('(b) run: an edit that only a merge carries out of its write-scope goes back for a rebase, free of charge', async (t) => {
  const fx = kernel(t, KERNEL_TREE);
  const { store } = fx;
  store.putProbe({ id: 'P-MOVE', command: 'test -f lib/a.js && ! test -f src/a.js' });
  store.putClaim({ id: 'MOVE', requiredProbeIds: ['P-MOVE'], scope: ['src/a.js'], risk: 0.1 });
  store.putProbe({ id: 'P-NARROW', command: 'grep -rq "c = 33" src' });
  store.putClaim({ id: 'NARROW', requiredProbeIds: ['P-NARROW'], scope: ['src/a.js'], writeScope: ['src/**'], risk: 0.1 });
  const runner = scripted(({ claim, wtDir }) => {
    const source = path.join(wtDir, 'src/a.js');
    if (claim.id === 'MOVE') {
      fs.mkdirSync(path.join(wtDir, 'lib'));
      fs.renameSync(source, path.join(wtDir, 'lib/a.js'));
    } else if (fs.existsSync(source)) {
      fs.writeFileSync(source, fs.readFileSync(source, 'utf8').replace('c = 3', 'c = 33'));
    } else {
      fs.mkdirSync(path.join(wtDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(wtDir, 'src/c.js'), 'export const c = 33;\n');
    }
  });

  const first = await fx.tick(runner);
  assert.deepEqual(first.executed.map((e) => e.id), ['MOVE', 'NARROW'], 'both are built on the same base');
  assert.deepEqual([first.proven, first.fenceRefused, first.rebaseRetried, first.repairScheduled], [['MOVE'], ['NARROW'], ['NARROW'], []]);
  const waiting = store.getClaim('NARROW');
  assert.deepEqual([waiting.state, waiting.repairBudgetRemaining], ['ARMED', 1], 'not its fault: no budget is spent');
  assert.match(waiting.lastFailureSummary, /CLAIM WRITE-SCOPE \(write-scope src\/\*\*\): 1 file\(s\) written across the boundary: lib\/a\.js/);
  assert.equal(store.listAdmissions().length, 1);

  await fx.idle(runner);
  assert.deepEqual(['MOVE', 'NARROW'].map((id) => [store.getClaim(id).state, store.getClaim(id).repairBudgetRemaining]), [['LANDED', 1], ['LANDED', 1]]);
  const verified = store.getFrontier().verifiedHead;
  assert.match(fx.show(verified, 'lib/a.js'), /c = 3;/, 'the moved file was never edited through the merge');
  assert.equal(fx.show(verified, 'src/c.js'), 'export const c = 33;');
});

// ---------------------------------------------------------------------------------------------
// (c) Standing decision ratchet
// ---------------------------------------------------------------------------------------------

test('(c) intent: buildStandingDecisionClaims returns the live decisions whose usable probes are green on Verified Head', (t) => {
  const fx = kernel(t, { README: 'base\n' });
  const { store } = fx;
  for (const id of ['P-A', 'P-B', 'P-C', 'P-OLD']) store.putProbe({ id, command: `true # ${id}` });
  store.putProbe({ id: 'P-FLAKY', command: 'true # flaky', flaky: true });
  ownerDecision(store, { id: 'D-A', kind: 'invariant', sourceWordId: 'W-A', text: 'a holds', probeIds: ['P-A'] });
  ownerDecision(store, { id: 'D-BC', kind: 'invariant', sourceWordId: 'W-B', text: 'b and c hold', probeIds: ['P-B', 'P-C', 'P-FLAKY', 'P-NEVER-REGISTERED'] });
  ownerDecision(store, { id: 'D-PROSE', kind: 'invariant', sourceWordId: 'W-C', text: 'prose only' });
  ownerDecision(store, { id: 'D-FLAKY', kind: 'invariant', sourceWordId: 'W-D', text: 'only a flaky probe', probeIds: ['P-FLAKY'] });
  ownerDecision(store, { id: 'D-OLD', kind: 'invariant', sourceWordId: 'W-E', text: 'superseded', probeIds: ['P-OLD'] });
  ownerDecision(store, { id: 'D-NEW', kind: 'invariant', sourceWordId: 'W-F', text: 'replaces D-OLD', supersedes: 'D-OLD' });
  store.putDecision({ id: 'D-GUESS', kind: 'invariant', tier: 'hypothesis', status: 'assumed', text: 'an assumption binds nobody', probeIds: ['P-A'] });

  // Without a map: every decision that could bind, i.e. the probes to observe on Verified Head.
  assert.deepEqual(buildStandingDecisionClaims(store).map((c) => [c.id, c.requiredProbeIds]), [['decision:D-A', ['P-A']], ['decision:D-BC', ['P-B', 'P-C']]]);
  const held = buildStandingDecisionClaims(store, new Map([['P-A', true], ['P-B', true], ['P-C', false]]));
  assert.deepEqual(held, [{ id: 'decision:D-A', decisionId: 'D-A', sourceWordId: 'W-A', title: 'Standing decision D-A', state: 'LANDED', requiredProbeIds: ['P-A'] }]);
  assert.deepEqual(buildStandingDecisionClaims(store, { 'P-A': 'FAIL', 'P-B': 'PASS', 'P-C': 'PASS' }).map((c) => c.decisionId), ['D-BC'], 'a plain object of verdicts works too');
  assert.deepEqual(buildStandingDecisionClaims(store, { 'P-A': 'UNKNOWN', 'P-B': true }), [], 'UNKNOWN on Verified Head is not green, and a missing verdict is not either');
});

for (const [mode, hooks] of [
  ['with certifyStanding', FULL_HOOKS],
  ['observing claim by claim', { evaluateProbe: probeMod.evaluateProbe, evaluateClaimProbes: probeMod.evaluateClaimProbes }],
]) {
  test(`(c) run · ${mode}: a change that breaks an uncited live decision is evicted, and the innocent change lands`, async (t) => {
    const fx = kernel(t, { ...KERNEL_TREE, VERSION: '0\n' });
    const { store, baseSha } = fx;
    store.putProbe({ id: 'P-KERNEL-API', command: 'grep -q "export const k1 = 1" alphax-kernel/k1.js' });
    ownerDecision(store, { id: 'D-KERNEL-API', kind: 'invariant', sourceWordId: 'W-3', text: 'k1 stays 1', probeIds: ['P-KERNEL-API'] });
    // A decision the verified head does not satisfy yet is nobody's regression.
    store.putProbe({ id: 'P-LATER', command: 'test -f later.txt' });
    ownerDecision(store, { id: 'D-LATER', kind: 'invariant', sourceWordId: 'W-4', text: 'not built yet', probeIds: ['P-LATER'] });
    // Neither claim cites a decision, and no fence covers the kernel: only the ratchet can see it.
    store.putProbe({ id: 'P-GOOD', command: 'grep -q good VERSION' });
    store.putClaim({ id: 'GOOD', requiredProbeIds: ['P-GOOD'], scope: ['VERSION'], risk: 0.1 });
    store.putProbe({ id: 'P-BAD', command: 'test -f bad.txt' });
    store.putClaim({ id: 'BAD', requiredProbeIds: ['P-BAD'], scope: ['bad.txt'], risk: 0.1 });
    const attempts = { GOOD: 0, BAD: 0 };
    const witnesses = [];
    const runner = scripted(({ claim, wtDir, failureWitness }) => {
      attempts[claim.id]++;
      if (claim.id === 'GOOD') fs.writeFileSync(path.join(wtDir, 'VERSION'), 'good\n');
      if (claim.id === 'BAD') {
        witnesses.push(failureWitness);
        fs.writeFileSync(path.join(wtDir, 'bad.txt'), 'x\n');
        if (attempts.BAD === 1) fs.writeFileSync(path.join(wtDir, 'alphax-kernel/k1.js'), 'export const k1 = 2;\n');
      }
    });

    const tick = await fx.tick(runner, { hooks });
    assert.deepEqual(tick.proven.sort(), ['BAD', 'GOOD'], 'each is green for its own claim: both are admitted to the candidate head');
    assert.deepEqual(tick.regressedDecisions, ['D-KERNEL-API']);
    assert.deepEqual(tick.promotedToVerified, store.listChangesForClaim('GOOD').map((change) => change.id), 'the innocent change still lands');
    assert.equal(tick.promotionError, undefined);
    const evicted = store.getClaim('BAD');
    assert.deepEqual([store.getClaim('GOOD').state, evicted.state, evicted.repairBudgetRemaining], ['LANDED', 'REPAIR', 0]);
    assert.match(evicted.lastFailureSummary, /^Promotion rejected: with this change decision D-KERNEL-API \[W-3\] is red\. Probe P-KERNEL-API failed/);
    const { verifiedHead, candidateHead } = store.getFrontier();
    assert.notEqual(verifiedHead, baseSha);
    assert.equal(candidateHead, verifiedHead, 'the evicted change left the candidate head too');
    assert.equal(fx.show(verifiedHead, 'alphax-kernel/k1.js'), 'export const k1 = 1;');
    assert.equal(fx.show(verifiedHead, 'VERSION'), 'good');
    assert.throws(() => fx.show(verifiedHead, 'bad.txt'));

    // The repair is told what it broke and lands once it leaves the invariant alone.
    await fx.idle(runner, { hooks });
    assert.deepEqual([store.getClaim('BAD').state, attempts.BAD, attempts.GOOD], ['LANDED', 2, 1]);
    assert.match(witnesses[1], /decision D-KERNEL-API \[W-3\] is red/);
    const landed = store.getFrontier().verifiedHead;
    assert.equal(fx.show(landed, 'alphax-kernel/k1.js'), 'export const k1 = 1;');
    assert.equal(fx.show(landed, 'bad.txt'), 'x');
  });
}

test('(c) self-loop run: the autonomous loop holds the decision ratchet that promote holds', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-v33t2-run-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(path.join(repo, 'alphax-kernel'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'alphax-kernel/k1.js'), 'export const k1 = 1;\n');
  fs.writeFileSync(path.join(repo, 'VERSION'), '0\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.warp/\n');
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 't');
  git('config', 'user.email', 't@local');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const run = (args, extra = {}) => spawnSync(process.execPath, ['--no-warnings', CLI, ...args], { cwd: repo, env: { ...env, ...extra }, encoding: 'utf8' });
  const cli = (args) => {
    const res = run([...args, '--json']);
    assert.equal(res.status, 0, args.join(' ') + '\n' + res.stdout + res.stderr);
    return JSON.parse(res.stdout);
  };
  run(['init']);
  cli(['probe', 'add', '--id', 'P-KERNEL-API', '--cmd', 'grep -q "export const k1 = 1" alphax-kernel/k1.js']);
  cli(['intent', 'add', '--id', 'D-KERNEL-API', '--kind', 'invariant', '--word', 'W-3', '--probes', 'P-KERNEL-API', '--text', 'k1 stays 1']);
  cli(['fix', '--id', 'GOOD', '--probe', 'grep -q good VERSION']);
  cli(['fix', '--id', 'BAD', '--probe', 'test -f bad.txt']);
  // BAD's builder rewrites the kernel unless it is told which decision that breaks.
  const agent = [
    'p=$(cat)',
    'case "$p" in',
    '  *"# TASK GOOD"*) echo good > VERSION ;;',
    '  *"decision D-KERNEL-API"*) echo x > bad.txt ;;',
    '  *) echo x > bad.txt; echo "export const k1 = 2;" > alphax-kernel/k1.js ;;',
    'esac',
  ].join('\n');
  const res = run(['run', '--max-ticks', '6'], { WARP_AGENT_CMD: agent });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const store = openStore(path.join(repo, '.warp'));
  t.after(() => store.close());
  assert.deepEqual(['GOOD', 'BAD'].map((id) => store.getClaim(id).state), ['LANDED', 'LANDED']);
  assert.equal(store.getClaim('BAD').repairBudgetRemaining, 0, 'its first change was evicted by the ratchet and cost the one repair');
  assert.equal(store.listChangesForClaim('BAD').length, 2);
  assert.match(store.getClaim('BAD').lastFailureSummary, /with this change decision D-KERNEL-API \[W-3\] is red/);
  const verified = store.getFrontier().verifiedHead;
  assert.equal(git('show', `${verified}:alphax-kernel/k1.js`), 'export const k1 = 1;');
  assert.equal(git('show', `${verified}:bad.txt`), 'x');
});

// ---------------------------------------------------------------------------------------------
// (d) Definite-red cluster refutation, diagnostics, holdout redaction
// ---------------------------------------------------------------------------------------------

test('(d) sweep: only a sibling observed deterministically red is refuted; a timeout or a flaky probe refutes nothing', async (t) => {
  const fx = kernel(t, { README: 'base\n' });
  const { store, repoDir, baseSha } = fx;
  const sibling = (id, cluster, probe = {}) => {
    store.putProbe({ id: `P-${id}`, command: `false # ${id}`, ...probe });
    return store.putClaim({ id, state: 'ARMED', rootCauseCluster: cluster, requiredProbeIds: [`P-${id}`] });
  };
  store.putClaim({ id: 'PRIMARY', state: 'PROVEN', rootCauseCluster: 'rc-auth' });
  sibling('GREEN', 'rc-auth');
  sibling('RED', 'rc-auth');
  sibling('SLOW', 'rc-auth');
  sibling('CRASHED', 'rc-auth');
  sibling('FLAKY', 'rc-auth', { flaky: true });
  sibling('ELSEWHERE', 'rc-other');
  // RED and SLOW both owe a second probe that is green: one red probe refutes, one unanswered probe does not.
  store.putProbe({ id: 'P-SHARED', command: 'true' });
  for (const id of ['RED', 'SLOW']) store.putClaim({ ...store.getClaim(id), requiredProbeIds: [`P-${id}`, 'P-SHARED'] });
  const receipts = {
    'P-GREEN': { passed: true, verdict: 'PASS', exitCode: 0 },
    'P-SHARED': { passed: true, verdict: 'PASS', exitCode: 0 },
    'P-RED': { passed: false, verdict: 'FAIL', exitCode: 1, stderrPreview: 'Error: still broken' },
    'P-SLOW': { passed: false, verdict: 'UNKNOWN', timedOut: true, exitCode: 124, stderrPreview: '\n[kernel] probe timed out after 30000ms' },
    'P-CRASHED': { passed: false, verdict: 'UNKNOWN', exitCode: 127, stderrPreview: '[kernel] dependency drift' },
    'P-FLAKY': { passed: false, verdict: 'FAIL', exitCode: 1 },
    'P-ELSEWHERE': { passed: false, verdict: 'FAIL', exitCode: 1 },
  };
  const sweep = (options = {}) => sweepCollateralFixes({
    store, repoDir, candidateSha: baseSha, primaryClaimId: 'PRIMARY', changeId: 'chg-fix', estimatedTokensPerClaim: 100,
    evaluateProbeFn: async ({ probe }) => ({ receipt: receipts[probe.id] }), ...options,
  });

  const res = await sweep();
  assert.deepEqual(res.satisfiedClaimIds, ['GREEN']);
  assert.deepEqual(res.refutedClaimIds, ['RED'], 'verdict FAIL on the new head, and nothing else');
  assert.deepEqual(res.unknownClaimIds.sort(), ['CRASHED', 'FLAKY', 'SLOW'], 'no answer is not a red answer');
  assert.deepEqual([res.canceledCount, res.estimatedTokensSaved], [1, 100]);
  // The sweep reports; it moves nothing but the claim it proved.
  assert.deepEqual(['GREEN', 'RED', 'SLOW', 'CRASHED', 'FLAKY', 'ELSEWHERE'].map((id) => [store.getClaim(id).state, store.getClaim(id).rootCauseCluster]),
    [['PROVEN', 'rc-auth'], ['ARMED', 'rc-auth'], ['ARMED', 'rc-auth'], ['ARMED', 'rc-auth'], ['ARMED', 'rc-auth'], ['ARMED', 'rc-other']]);

  // A sibling that was redefined while its probes ran is judged on nothing.
  const redefined = await sweep({ evaluateProbeFn: async ({ probe }) => {
    if (probe.id === 'P-RED') store.putProbe({ ...probe, command: 'false # redefined' });
    return { receipt: receipts[probe.id] };
  } });
  assert.deepEqual([redefined.refutedClaimIds, redefined.unknownClaimIds], [[], []]);
  // Without a cluster there is no hypothesis to refute, and the result keeps the shape it always had.
  store.putClaim({ id: 'LONER', state: 'PROVEN' });
  assert.deepEqual(Object.keys(await sweep({ primaryClaimId: 'LONER' })).sort(), ['canceledCount', 'estimatedTokensSaved', 'satisfiedClaimIds']);
});

test('(d) run: a cluster sibling that times out on the fixed head stays in the cluster; one that is red leaves it', async (t) => {
  const fx = kernel(t, { 'shared.txt': 'broken\n' });
  const { store } = fx;
  const boom = crash('boom');
  store.putProbe({ id: 'P-FIX', command: `grep -q fixed shared.txt || { ${boom}; }` });
  store.putProbe({ id: 'P-RED', command: boom });
  // Fails like the others on the base; on the fixed head it hangs until the kernel kills it.
  store.putProbe({ id: 'P-SLOW', command: `if grep -q fixed shared.txt; then sleep 30; fi; ${boom}`, timeoutMs: 400 });
  for (const id of ['FIX', 'RED', 'SLOW']) store.putClaim({ id, requiredProbeIds: [`P-${id}`], scope: ['shared.txt'], risk: 0.1 });
  const built = [];
  const runner = scripted(({ claim, wtDir }) => {
    built.push(claim.id);
    fs.writeFileSync(path.join(wtDir, 'shared.txt'), 'fixed\n');
  });

  const tick = await fx.tick(runner);
  assert.equal(tick.clustered, 1, 'one diagnostic at one place: one root cause, one builder');
  assert.deepEqual([built, tick.proven], [['FIX'], ['FIX']]);
  assert.deepEqual([tick.clusterRefuted, tick.clusterDeferred, tick.collateralSaved], [['RED'], ['SLOW'], []]);
  const cluster = store.getClaim('FIX').rootCauseCluster;
  assert.match(cluster, /^rc-[0-9a-f]{64}$/);
  assert.equal(store.getClaim('RED').rootCauseCluster, null, 'observed red on the fixed head: never a symptom of this fix');
  assert.equal(store.getClaim('SLOW').rootCauseCluster, cluster, 'a timeout says nothing: still a symptom until it is observed');
  assert.deepEqual(['RED', 'SLOW'].map((id) => [store.getClaim(id).state, store.getClaim(id).repairBudgetRemaining]), [['ARMED', 1], ['ARMED', 1]]);
});

test('(d) signature: the streamed diagnostic is one line, not two, and where the witness cut it out it is read first', async (t) => {
  const fx = kernel(t, { README: 'base\n' });
  const { store, repoDir, baseSha } = fx;
  const frame = 'at assertEqual (/tmp/x/warp-probe-aaa/tree/src/a.js:3:9)';
  const tsc = "src/shared.ts(7,3): error TS2339: Property 'x' does not exist";
  const receipts = {
    // The only line that mentions a failure is a stack frame: it is the frame, not also the error.
    frameA: { stderrPreview: `expected 1 to equal 2\n    ${frame}`, diagnostic: frame },
    frameB: { stderrPreview: `expected 1 to equal 2\n    ${frame.replace('aaa', 'bbb')}`, diagnostic: frame.replace('aaa', 'bbb') },
    // Coloured in the stream, plain in the witness: still the same line.
    colour: { stderrPreview: 'TypeError: bad token\n    at auth (/tmp/x/warp-probe-ccc/tree/src/auth.js:3:9)', diagnostic: '\x1b[31mTypeError: bad token\x1b[0m' },
    // The real diagnostic scrolled out of the preview; what is left ends in a different generic line.
    cutA: { stdoutPreview: '0000000000\n…[truncated]…\nError: Command failed with exit code 2', diagnostic: tsc },
    cutB: { stdoutPreview: '1111111111\n…[truncated]…\nError: process exited with status 2', diagnostic: tsc },
    // Runner noise is never a signature, streamed or not.
    noise: { stdoutPreview: 'expected true to be false', diagnostic: 'npm error code ELIFECYCLE' },
  };
  const claims = Object.keys(receipts).map((id) => {
    store.putProbe({ id: `P-${id}`, command: `false # ${id}` });
    return store.putClaim({ id, scope: [`packages/${id}`], requiredProbeIds: [`P-${id}`] });
  });
  const res = await buildFailureMatrix({ store, repoDir, baseSha, claims,
    evaluateProbeFn: async ({ probe }) => ({ receipt: { passed: false, exitCode: 1, ...receipts[probe.id.slice(2)] } }) });
  const signature = (id) => res.matrix[id][`P-${id}`].signature;
  const clusterOf = Object.fromEntries(res.clusters.flatMap((c) => c.claimIds.map((id) => [id, c.clusterId])));
  assert.equal(signature('frameA'), 'expected 1 to equal 2 at assertEqual (<checkout>/src/a.js:#)');
  assert.equal(signature('frameA').match(/assertEqual/g).length, 1);
  assert.equal(clusterOf.frameA, clusterOf.frameB);
  assert.equal(signature('colour'), 'TypeError: bad token at auth (<checkout>/src/auth.js:#)');
  assert.equal(signature('cutA'), "src/shared.ts(#): error TS2339: Property 'x' does not exist");
  assert.equal(signature('cutA'), signature('cutB'));
  assert.equal(clusterOf.cutA, clusterOf.cutB, 'one diagnostic at one place in shared code: one root cause, whatever followed it');
  assert.equal(signature('noise'), 'expected true to be false');
});

test('(d) matrix: a holdout is clustered on what it saw and publishes a fixed token, never its diagnostic', async (t) => {
  const fx = kernel(t, { 'src/auth.js': 'export const auth = () => null;\n' });
  const { store, repoDir, baseSha } = fx;
  const hidden = (marker) => crash(`oracle expects ${marker}`, 'src/auth.js');
  store.putProbe({ id: 'H-1', command: `${hidden('SECRET-MARKER-9f3')} # one`, holdout: true });
  store.putProbe({ id: 'H-2', command: `${hidden('SECRET-MARKER-9f3')} # two`, holdout: true });
  store.putProbe({ id: 'H-3', command: hidden('OTHER-MARKER-71c'), holdout: true });
  store.putProbe({ id: 'H-SLOW', command: 'echo SLOW-MARKER-e20 >&2; sleep 30', holdout: true, timeoutMs: 300 });
  store.putProbe({ id: 'V-1', command: crash('visible failure', 'src/auth.js') });
  const claims = [
    store.putClaim({ id: 'one', scope: ['src/one'], requiredProbeIds: ['H-1'] }),
    store.putClaim({ id: 'two', scope: ['src/two'], requiredProbeIds: ['H-2'] }),
    store.putClaim({ id: 'three', scope: ['src/three'], requiredProbeIds: ['H-3'] }),
    store.putClaim({ id: 'slow', scope: ['src/slow'], requiredProbeIds: ['H-SLOW'] }),
    store.putClaim({ id: 'mixed', scope: ['src/mixed'], requiredProbeIds: ['V-1', 'H-1'] }),
  ];
  // The real kernel observation: the marker is in the receipt's preview, its streamed diagnostic and its witness file.
  const leaked = [];
  const evaluateProbeFn = async (args) => {
    const out = await probeMod.evaluateProbe(args);
    leaked.push(`${out.receipt.diagnostic}\n${out.receipt.stderrPreview}\n${out.receipt.witnessPath ? fs.readFileSync(out.receipt.witnessPath, 'utf8') : ''}`);
    return out;
  };
  const res = await buildFailureMatrix({ store, repoDir, baseSha, claims, evaluateProbeFn, jobs: 4 });
  assert.match(leaked.join('\n'), /SECRET-MARKER-9f3[\s\S]*OTHER-MARKER-71c|OTHER-MARKER-71c[\s\S]*SECRET-MARKER-9f3/, 'the kernel did see the hidden diagnostics');

  const published = JSON.stringify(res);
  assert.doesNotMatch(published, /SECRET-MARKER|OTHER-MARKER|SLOW-MARKER|oracle expects/);
  for (const [claimId, probeId] of [['one', 'H-1'], ['two', 'H-2'], ['three', 'H-3'], ['mixed', 'H-1']]) {
    assert.deepEqual(res.matrix[claimId][probeId], { passed: false, signature: 'holdout failed', unknown: false }, `${claimId}/${probeId}: a fixed token and nothing else`);
  }
  assert.deepEqual(res.matrix.slow['H-SLOW'], { passed: false, signature: 'unknown', unknown: true });
  assert.match(res.matrix.mixed['V-1'].signature, /^Error: visible failure at check \(<checkout>\/src\/auth\.js:#\)$/, 'a visible probe still says what it saw');
  // Identical hidden diagnostics are one root cause; a different one is another. Clusters are named by hashes.
  const clusterOf = Object.fromEntries(res.clusters.flatMap((c) => c.claimIds.map((id) => [id, c])));
  assert.equal(clusterOf.one, clusterOf.two);
  assert.notEqual(clusterOf.one, clusterOf.three);
  assert.notEqual(clusterOf.one, clusterOf.mixed);
  assert.deepEqual(res.unknownClaimIds, ['slow']);
  for (const cluster of res.clusters) assert.match(`${cluster.clusterId} ${cluster.signature}`, /^rc-([0-9a-f]{64}) \1$/);
  // Nothing a builder is later handed carries it either: the claim record, the event log, its pack.
  assert.deepEqual(['one', 'two', 'three'].map((id) => [store.getClaim(id).lastFailureSummary, store.getClaim(id).lastWitnessPath]),
    [['Holdout failed', null], ['Holdout failed', null], ['Holdout failed', null]]);
  assert.match(store.getClaim('mixed').lastFailureSummary, /visible failure/);
  assert.doesNotMatch(store.getClaim('mixed').lastFailureSummary, /MARKER/);
  assert.doesNotMatch(fs.readFileSync(store.eventsPath, 'utf8'), /SECRET-MARKER|OTHER-MARKER|SLOW-MARKER/);
  for (const id of ['one', 'mixed']) {
    const pack = packMod.compileContextPack({ store, repoDir, claim: store.getClaim(id), role: 'builder', baseSha });
    assert.doesNotMatch(pack.fullPrompt, /SECRET-MARKER|oracle expects|H-1/);
  }
});

