// Oracle checkout isolation, store concurrency, merge-first train bisection, write fences & failure clustering.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { cleanGitEnv, computeEvidenceKey, normalizeClaim, sha256 } from '../src/schema.mjs';
import { compileContextPack, writeSelfcheckManifest, SELFCHECK_MANIFEST_FILENAME } from '../src/pack.mjs';
import { buildStandingDecisionClaims, checkWriteFences } from '../src/intent.mjs';
import { adjudicateChallenge, certifyStanding, evaluateClaimProbes, evaluateProbe } from '../src/probe.mjs';
import { buildFailureMatrix, sweepCollateralFixes } from '../src/cluster.mjs';
import { admitToCandidateTrain, advanceVerifiedTrain, checkOccCompatibility, settleProvisionalClaims } from '../src/train.mjs';
import { collectChangedFiles, createWorktreePool, inspectCommitDiff } from '../src/runners.mjs';
import { createTempGitRepoFixture } from './helpers/repo-fixture.mjs';
import { scratch, events } from './helpers/store-fixture.mjs';
import { checkFixedHead } from './helpers/steady-state.mjs';

const BIN = path.resolve(import.meta.dirname, '../bin/self-loop');
const STORE_URL = new URL('../src/store.mjs', import.meta.url).href;
const env = cleanGitEnv({ NODE_TEST_CONTEXT: null });
const ownerDecision = (store, card) => store.putDecision({ tier: 'owner_directive', status: 'live', ...card }, { caller: 'owner' });
const crash = (msg, file = 'shared.txt') => `echo "Error: ${msg}" >&2; echo "    at check ($PWD/${file}:1:1)" >&2; exit 1`;

function repo(t, initialFiles = {}, { inRepoState = false, initHeads = false } = {}) {
  const fx = createTempGitRepoFixture(t, initialFiles);
  const s = scratch(t);
  const stateDir = inRepoState ? path.join(fx.repoDir, '.warp') : s.stateDir;
  const open = (dir = stateDir, opts) => s.open(dir, opts);
  const writeMap = (updates) => { for (const [f, v] of Object.entries(updates)) fx.write(f, v); };
  const commitOn = (onto, msg, updates = {}, edit = null) => {
    fx.git('checkout', '-q', '--detach', onto);
    writeMap(updates);
    if (edit) edit();
    const sha = fx.commit(msg);
    fx.git('checkout', '-q', '--detach', fx.baseSha);
    return sha;
  };
  const filesAt = (sha) => fx.git('ls-tree', '-r', '--name-only', sha).split('\n');
  const store = initHeads ? open() : null;
  if (store) { store.setVerifiedHead(fx.baseSha, null); store.setCandidateHead(fx.baseSha, null); }
  return {
    ...fx, open, stateDir, store, writeMap, commitOn, filesAt,
    base: fx.baseSha, dir: fx.root,
    show: (sha, file) => fx.git('show', `${sha}:${file}`),
    observe: (st, probe, extra) => evaluateProbe({ store: st, repoDir: fx.repoDir, commitSha: fx.baseSha, probe, ...extra }),
    certify: (st, options) => certifyStanding({ store: st, repoDir: fx.repoDir, commitSha: fx.baseSha, ...options }),
  };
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
  return { ...fx, store, cli, commit, candidate, observe: (p, e) => fx.observe(store, p, e) };
}

function trackAFixture(t) {
  const fx = repo(t, { value: 'base', oracle: 'grep -qx base value' }, { initHeads: true });
  const claim = (id, requiredProbeIds, state = 'LANDED', extra) => fx.store.putClaim({ id, requiredProbeIds, state, ...extra });
  return { ...fx, commit: (files) => fx.commit('update', files), observe: (p, e) => fx.observe(fx.store, p, e), certify: (o) => fx.certify(fx.store, o), claim };
}

function track1Fixture(t) {
  const fx = repo(t, { 'src/value': 'clean', other: 'outside projection' });
  const store = fx.open();
  const options = { repoDir: fx.repoDir, store, commitSha: fx.baseSha };
  return { ...fx, store, options, observe: (p, e) => fx.observe(store, p, e) };
}

const kernel = (t, files) => {
  const fx = repo(t, files, { initHeads: true });
  return { ...fx, write: fx.writeMap, commitOn: (b, u = {}, edit = null) => fx.commitOn(b, 'change', u, edit) };
};

async function stackChanges({ store, repoDir, commitOn, baseSha, count, filesOf = i => ({ [`f${i}.txt`]: `${i}\n` }), claimPrefix = 'cl-' }) {
  const frontier = store.getFrontier();
  if (!frontier.verifiedHead) store.setVerifiedHead(baseSha, null);
  if (!frontier.candidateHead) store.setCandidateHead(baseSha, null);
  const changes = [];
  for (let i = 0; i < count; i++) {
    const tip = store.getFrontier().candidateHead;
    const id = `c${String(i).padStart(2, '0')}`;
    const updates = filesOf(i) ?? { [`f${i}.txt`]: `${i}\n` };
    const claimId = `${claimPrefix}${id}`;
    store.putClaim({ id: claimId, state: 'PROVEN', requiredProbeIds: [] });
    const change = store.putChange({ id, claimId, baseCommit: tip, headCommit: commitOn(tip, id, updates), writes: Object.keys(updates) });
    assert.equal((await admitToCandidateTrain({ store, repoDir, change, verifyRebasedFn: async () => true, recordJournal: true })).admitted, true);
    changes.push(change);
  }
  return changes;
}

// ---------------------------------------------------------------- Layer 1 · schema & isolation

test('schema preserves declared risk, witness metadata and evidence defaults', () => {
  const c = normalizeClaim({ id: 'c', state: 'CONTESTED', risk: 0.3, lastWitnessPath: ' log ', lastFailureSummary: 'x'.repeat(3000) });
  assert.equal(normalizeClaim({ ...c, risk: 0.9 }).declaredRisk, 0.3);
  assert.equal(c.lastWitnessPath, 'log');
  assert.equal(c.lastFailureSummary.length, 2000);
  const base = { probeId: 'p', command: 'true', inputClosureHash: 'tree' };
  const key = computeEvidenceKey(base);
  assert.equal(key, computeEvidenceKey({ ...base, cwd: '.', timeoutMs: 30_000, dependencyDigest: 'none' }));
  for (const extra of [{ cwd: 'src' }, { timeoutMs: 999 }, { dependencyDigest: 'xxx' }]) assert.notEqual(key, computeEvidenceKey({ ...base, ...extra }));
});

test('checkout exposes detached HEAD and private index, including from a linked worktree', async t => {
  const { store, root, git, base } = oracleCliFixture(t);
  const repoDir = path.join(root, 'linked');
  git('worktree', 'add', '--detach', repoDir, base);
  fs.writeFileSync(path.join(repoDir, 'dirty'), 'dirty');
  git('-C', repoDir, 'add', 'dirty');
  const command = `test "$(git rev-parse HEAD)" = ${base} && git ls-files | grep -qx value && test -z "$(git status --porcelain)" && git rm --cached value && ! test -e dirty`;
  const { receipt } = await evaluateProbe({ store, repoDir, commitSha: base, probe: { id: 'git', command } });
  assert.equal(receipt.passed, true, receipt.stderrPreview);
  assert.equal(git('-C', repoDir, 'status', '--porcelain'), 'A  dirty');
  assert.equal(git('status', '--porcelain'), '');
});

test('checkout borrows objects while commit, branch, tag, update-ref, pack-refs and gc stay private', async t => {
  const { repoDir, git, observe } = trackAFixture(t);
  git('tag', 'original');
  const files = () => fs.readdirSync(path.join(repoDir, '.git', 'objects'), { recursive: true }).sort();
  const objects = files(), refs = git('show-ref');
  const { receipt } = await observe({
    id: 'git',
    command: `set -e; d=$(git rev-parse --absolute-git-dir); test ! -L "$d/objects" && test ! -L "$d/refs"
      test "$(cat "$d/objects/info/alternates")" = "${repoDir}/.git/objects"; test -z "$(git show-ref || true)"
      echo new > value; git -c user.name=probe -c user.email=p@example.invalid -c commit.gpgsign=false commit -qam local
      git tag local; git branch other; git update-ref refs/heads/main HEAD; git pack-refs --all; git gc --prune=now; git rev-parse HEAD`,
  });
  assert.equal(receipt.verdict, 'PASS', receipt.stderrPreview);
  assert.equal(git('show-ref'), refs);
  assert.deepEqual(files(), objects);
  assert.throws(() => git('cat-file', '-e', receipt.stdoutPreview));
  assert.equal(git('status', '--porcelain'), '');
});

test('dependency evidence follows only linked roots at depth zero through two', async t => {
  const { observe, write } = oracleCliFixture(t, { 'apps/a/main': 'app', 'acceptance/b/main': 'test', 'x/y/z/main': 'deep', 'packages/p/main': 'package' });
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
    assert.equal((await observe({ id: dir, command: `test -L ${dir} && test -f ${dir}/flag` })).receipt.passed, true);
  }
  assert.equal((await observe(probe)).cacheHit, true);
  write('node_modules/new-package/main', 'new');
  assert.equal((await observe(probe)).cacheHit, false);
});

test('witnesses keep bounded scrubbed dual-stream head/tail for red runs and opt-in green runs only', async t => {
  const { observe, store } = trackAFixture(t);
  const redCmd = `node -e 'console.log("out-start", "a".repeat(50000), "out-end");
    console.error("err-start", "b".repeat(50000), process.cwd(), require("path").dirname(process.cwd()), "err-end");process.exitCode=1'`;
  const { receipt } = await observe({ id: 'noise', command: redCmd });
  assert.equal(receipt.witnessPath, path.join(store.rootDir, 'witness', receipt.id + '.log'));
  const log = fs.readFileSync(receipt.witnessPath, 'utf8');
  assert.ok(log.length < 17000);
  assert.match(log, /out-start.*out-end.*err-start.*err-end/s);
  assert.doesNotMatch(log, /warp-probe-/);
  assert.match(receipt.stderrPreview, /<checkout> <checkout> err-end$/);
  assert.equal(receipt.stderrPreview.length, 500);
  assert.equal(receipt.stdoutDigest, sha256('out-start ' + 'a'.repeat(50000) + ' out-end\n'));
  assert.ok((await observe({ id: 'silent', command: 'false' })).receipt.witnessPath);

  const greenProbe = { id: 'noisy-green', command: 'printf "begin %0800d end" 1; pwd >&2' };
  const green = (await observe(greenProbe)).receipt;
  assert.equal(green.witnessPath, null);
  assert.match(green.stdoutPreview, /^begin .*….* end$/);
  assert.equal(green.stdoutPreview.length, 500);
  assert.equal(green.stderrPreview, '<checkout>');
  assert.equal(green.stdoutDigest, sha256('begin ' + '1'.padStart(800, '0') + ' end'));
  const optIn = await observe(greenProbe, { writeGreenWitness: true });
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
  const spawnFail = (await observe({ id: 'spawn', cwd: 'missing', command: 'true' })).receipt;
  assert.deepEqual([spawnFail.exitCode, spawnFail.timedOut, spawnFail.verdict], [127, false, 'UNKNOWN']);
  for (const r of [red, timeout, spawnFail]) assert.ok(fs.existsSync(r.witnessPath));
});

test('claim verdicts fail closed on missing, flaky, incomplete and infra probes; deterministic red dominates', async t => {
  const { store, repoDir, base, claim, certify } = trackAFixture(t);
  store.putProbe({ id: 'green', command: 'true' });
  store.putProbe({ id: 'red', command: 'false' });
  store.putProbe({ id: 'flaky', command: 'true', flaky: true });
  store.putProbe({ id: 'hidden', command: 'true', flaky: true, holdout: true });
  store.putProbe({ id: 'infra', command: 'true', cwd: 'absent', holdout: true });
  const check = (requiredProbeIds, extra) => evaluateClaimProbes({ store, repoDir, commitSha: base, claim: { requiredProbeIds }, ...extra });
  for (const ids of [[], ['missing'], ['flaky'], ['green', 'hidden'], ['green', 'missing']]) {
    const r = await check(ids);
    assert.deepEqual([r.passed, r.complete, r.outcome], [false, false, 'UNKNOWN']);
  }
  const mixed = await check(['green', 'flaky']);
  assert.deepEqual([mixed.outcome, mixed.complete], ['PASS', false]);
  assert.equal((await check(['green', 'hidden'], { includeHoldout: false, requireComplete: true })).outcome, 'PASS');
  assert.equal((await check(['green', 'red'])).outcome, 'FAIL');
  for (const id of ['flaky', 'infra', 'missing']) {
    const res = await check(['green', id], { requireComplete: true });
    assert.deepEqual([res.passed, res.verdict, res.overfitDetected], [false, 'UNKNOWN', false]);
    assert.equal((await check(['red', id], { requireComplete: true })).verdict, 'FAIL');
  }
  claim('uncertain', ['flaky', 'green']);
  claim('broken', ['red']);
  const result = await certify({ verifyCmd: 'true', failFast: true });
  assert.deepEqual([result.unknownClaimIds, result.failedClaimIds, result.verdict, result.globalReceipt], [['uncertain'], ['broken'], 'FAIL', null]);
  const global = await certify({ claims: [], verifyCmd: 'exit 124' });
  assert.deepEqual([global.verdict, global.globalReceipt.probeId, global.probeRuns], ['FAIL', 'P-GLOBAL-VERIFY-CMD', 1]);
});

test('concurrency caps claim jobs and isolates exclusive probes across concurrent callers', async t => {
  const { root, store, repoDir, base, observe } = trackAFixture(t);
  const jobLog = path.join(root, 'job-events');
  const ids = ['p0', 'p1', 'p2', 'p3'];
  for (const id of ids) store.putProbe({ id, command: 'echo start >> "$LOG"; sleep 0.15; echo end >> "$LOG"' });
  const result = await evaluateClaimProbes({ store, repoDir, commitSha: base, claim: { requiredProbeIds: ids }, jobs: 2, env: { LOG: jobLog } });
  let running = 0, peak = 0;
  for (const ev of fs.readFileSync(jobLog, 'utf8').trim().split('\n')) { running += ev === 'start' ? 1 : -1; peak = Math.max(peak, running); }
  assert.equal(peak, 2);
  assert.deepEqual(result.receipts.map(r => r.probeId), ids);

  const exLog = path.join(root, 'ex-events');
  const exIds = ['ordinary', 'x1', 'x2', 'other'];
  const exRes = await Promise.all(exIds.map(id => observe({ id, exclusive: id.startsWith('x'), command: `echo +${id} >> "${exLog}"; sleep 0.1; echo -${id} >> "${exLog}"` })));
  assert.ok(exRes.every(r => r.receipt.passed));
  const active = new Set();
  for (const ev of fs.readFileSync(exLog, 'utf8').trim().split('\n')) {
    const id = ev.slice(1);
    if (ev.startsWith('+')) active.add(id); else assert.ok(active.delete(id));
    if ([...active].some(n => n.startsWith('x'))) assert.equal(active.size, 1);
  }
  assert.equal(active.size, 0);
});

test('challenge dedup follows resolved candidate and strict blocking requires a green witness', async t => {
  const { store, repoDir, base, commit } = oracleCliFixture(t);
  const red = commit({ value: 'red' }), green = commit({ value: 'green' });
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
    const file = `/private/var/folders/tmp/nested/sub/warp-probe-${probe.id}/tree/lib.js`;
    return { receipt: { passed: probe.id === 'shared', stderrPreview: `TypeError: invalid session token\n at auth (${file}:3:9)` } };
  }
  const r = await buildFailureMatrix({ store, repoDir, baseSha: base, claims, evaluateProbeFn, jobs: 2 });
  assert.deepEqual([peak, shared, r.clusters.map(c => c.claimIds)], [2, 1, [['a', 'b', 'c']]]);
  const sweep = await sweepCollateralFixes({ store, repoDir, candidateSha: base, primaryClaimId: 'a', changeId: 'fix', jobs: 2, evaluateProbeFn: async () => ({ receipt: { passed: true } }) });
  assert.deepEqual(sweep.satisfiedClaimIds, ['b', 'c']);
});

// ---------------------------------------------------------------- CLI end-to-end flows

test('selfcheck snapshots staged, unstaged, deleted and new files without touching index or exposing holdouts', t => {
  const { repoDir, root, cli, write, git, store, base } = oracleCliFixture(t, { gone: 'yes' });
  const marker = path.join(root, 'holdout-ran');
  cli(['fix', '--id', 'C', '--probe', 'grep -qx dirty value && test -f extra && test ! -e gone && test ! -e .warp', '--holdout-probe', `touch "${marker}"; exit 1`]);
  write('value', 'staged'); git('add', 'value'); write('value', 'dirty'); write('extra', 'new');
  fs.unlinkSync(path.join(repoDir, 'gone'));
  const index = () => fs.readFileSync(path.join(repoDir, '.git/index'));
  const before = index();
  const result = cli(['selfcheck', '--claim', 'C']);
  assert.deepEqual([result.outcome, result.holdoutEvaluated, JSON.stringify(result).includes('holdout-ran'), result.receipts.length], ['PASS', false, false, 1]);
  assert.equal(store.listReceiptsForCommit(result.commitSha).length, 0);
  assert.notEqual(result.commitSha, base);
  cli(['pack', '--claim', 'C', '--manifest', 'check.json']);
  assert.doesNotMatch(fs.readFileSync(path.join(repoDir, 'check.json'), 'utf8'), /holdout-ran|P-C-holdout/);
  assert.equal(cli(['selfcheck', '--claim', 'C', '--manifest', 'check.json']).passed, true);
  write('.warp-selfcheck.json', JSON.stringify({ claimId: 'C', visibleProbes: [store.getProbe('P-C'), store.getProbe('P-C-holdout')] }));
  assert.equal(cli(['selfcheck', '--claim', 'C']).receipts.length, 1);
  assert.equal(fs.existsSync(marker), false);
  assert.deepEqual(index(), before);
  assert.equal(git('rev-parse', 'HEAD'), base);
  assert.equal(git('show', ':value'), 'staged');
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
  const trunk = candidate({ value: 'trunk' }), conflict = candidate({ value: 'different' }), disjoint = candidate({ other: 'new' });
  for (const [id, command] of [['trunk', 'true'], ['conflict', 'true'], ['bad', 'grep -qx base value || { echo regression >&2; exit 1; }']]) {
    cli(['fix', '--id', id, '--probe', command]);
  }
  const admit = (id, sha, code) => cli(['admit', '--claim', id, '--base', base, '--commit', sha], code);
  assert.equal(admit('trunk', trunk, 0).admitted, true);
  assert.equal(admit('conflict', conflict, 1).reason, 'write-conflict');
  assert.deepEqual([store.getClaim('conflict').state, store.getClaim('conflict').repairBudgetRemaining], ['ARMED', 1]);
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
  assert.deepEqual(lines.slice(0, 3).sort(), [...states].sort().map(s => `${s} ${tip}`));
  assert.equal(lines[3], `global ${tip}`);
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

test('checked-out publication defers overlapping edits, preserves disjoint staged changes, and guards moved/divergent targets', t => {
  const { cli, store, repoDir, git, write, candidate, base } = oracleCliFixture(t, { other: 'old' });
  cli(['init']);
  const tip = candidate({ value: 'release' }), other = candidate({ value: 'other' });
  store.setCandidateHead(tip, base);
  write('value', 'local'); git('add', 'value');
  assert.equal(cli(['promote', '--target', 'main'], 1).syncDeferred, true);
  assert.equal(git('rev-parse', 'HEAD'), base);
  assert.equal(git('show', ':value'), 'local');
  assert.equal(fs.readFileSync(path.join(repoDir, 'value'), 'utf8'), 'local');
  git('restore', '--staged', '--worktree', 'value');
  write('other', 'local'); git('add', 'other');
  assert.equal(cli(['promote', '--target', 'main']).published, true);
  assert.equal(git('rev-parse', 'main'), tip);
  assert.equal(git('show', ':other'), 'local');
  assert.equal(git('diff', '--cached', '--name-only'), 'other');

  git('branch', 'release', base);
  const args = ['promote', '--target', 'release'];
  assert.equal(cli([...args, '--verify-cmd', `git -C "${repoDir}" update-ref refs/heads/release ${other} ${base}`], 1).reason, 'target-changed');
  assert.equal(cli(args, 1).reason, 'non-fast-forward');
  assert.equal(git('rev-parse', 'release'), other);
});

test('promotion certifies the integrated tip in admission order even when claims were registered in reverse', t => {
  const { cli, git, store, candidate, base } = oracleCliFixture(t);
  cli(['init']);
  const left = candidate({ left: 'a' }), right = candidate({ right: 'b' });
  for (const id of ['right', 'left']) cli(['fix', '--id', id, '--probe', 'test -f ' + id]);
  const admit = (id, head) => cli(['admit', '--claim', id, '--commit', head, '--base', base, '--change-id', 'change-' + id]);
  admit('left', left);
  const tip = admit('right', right).newCandidateHead;
  assert.notEqual(tip, right);
  assert.equal(git('rev-parse', tip + '^'), left);
  assert.deepEqual(store.listAdmissions({ unpromotedOnly: true }).map(r => r.integratedSha), [left, tip]);
  const result = cli(['promote', '--verify-cmd', `test "$(git rev-parse HEAD)" = ${tip} && test -f left && test -f right`]);
  assert.equal(result.advancedTo, tip);
  assert.deepEqual(store.getFrontier(), { candidateHead: tip, verifiedHead: tip });
  assert.deepEqual([store.getClaim('left').state, store.getClaim('right').state], ['LANDED', 'LANDED']);
  assert.equal(git('rev-parse', 'refs/warp/verified'), tip);
  assert.deepEqual(result.promotedIds, ['change-left', 'change-right']);
  assert.deepEqual(store.listAdmissions({ unpromotedOnly: true }), []);
});

// ---------------------------------------------------------------- Layer 0 · store

test('store: 40 concurrent writer processes lose no write and number every event exactly once', async (t) => {
  const { root, open } = scratch(t);
  const stateDir = path.join(root, 'shared');
  const writer = `import { openStore } from ${JSON.stringify(STORE_URL)};
    const store = openStore(process.env.WARP_T_ROOT);
    for (let i = 0; i < 5; i++) store.tx(() => { store.putClaim({ id: process.env.WARP_T_NAME + '-' + i }); store.appendEvent('writer.tick', { i }); });
    store.close();`;
  const results = await Promise.all(Array.from({ length: 40 }, (_, n) => new Promise((resolve) => {
    const childEnv = { ...process.env, WARP_T_ROOT: stateDir, WARP_T_NAME: `w${n}` };
    delete childEnv.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', writer], { env: childEnv, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => resolve({ code, stderr }));
  })));
  assert.deepEqual(results.filter(r => r.code !== 0).map(r => r.stderr.slice(-300)), []);
  const store = open(stateDir);
  assert.equal(store.listClaims().length, 200);
  const log = events(store);
  assert.equal(log.filter(e => e.type === 'writer.tick').length, 200);
  assert.deepEqual(log.map(e => e.seq).sort((a, b) => a - b), Array.from({ length: log.length }, (_, i) => i + 1));
  store.appendEvent('after.the.storm', {});
  assert.equal(events(store).at(-1).seq, log.length + 1);
});

test('store: refused BEGIN IMMEDIATE leaves tx depth intact and events flush only after outer COMMIT', (t) => {
  const { open, stateDir } = scratch(t);
  const store = open(undefined, { busyTimeoutMs: 60 });
  const blocker = new DatabaseSync(store.dbPath);
  blocker.exec('BEGIN IMMEDIATE');
  assert.throws(() => store.putClaim({ id: 'blocked-1' }), /locked|busy/i);
  assert.throws(() => store.tx(() => store.putClaim({ id: 'blocked-2' })), /locked|busy/i);
  blocker.exec('ROLLBACK');
  assert.throws(() => store.tx(() => { store.putClaim({ id: 'rolled-back' }); store.appendEvent('ghost.event', {}); throw new Error('boom'); }), /boom/);
  assert.ok(!store.getClaim('rolled-back'));
  assert.equal(events(store).length, 0);
  let seenInside = null;
  store.tx(() => {
    store.putClaim({ id: 'committed' });
    store.appendEvent('outer.first', {});
    seenInside = events(store).length;
    assert.throws(() => store.tx(() => { store.appendEvent('inner.dropped', {}); throw new Error('inner abort'); }), /inner abort/);
    store.tx(() => store.appendEvent('inner.kept', {}));
  });
  assert.equal(seenInside, 0);
  assert.deepEqual(blocker.prepare('SELECT id FROM claims ORDER BY id').all().map(r => r.id), ['committed']);
  blocker.close();
  const log = events(store);
  assert.deepEqual(log.map(e => e.type), ['outer.first', 'inner.kept']);
  store.close();
  const reopened = open(stateDir);
  reopened.appendEvent('after.reopen', {});
  assert.equal(events(reopened).at(-1).seq, log.length + 1);
});

test('store: only a red probe spends repair budget, and CONTESTED is a state and disposition', (t) => {
  const store = scratch(t).open();
  store.putClaim({ id: 'c1' });
  store.transitionClaim('c1', 'ARMED');
  store.transitionClaim('c1', 'RACING');
  assert.equal(store.transitionClaim('c1', 'REPAIR', {}, { spendBudget: false, cause: 'infra' }).repairBudgetRemaining, 1);
  assert.equal(store.transitionClaim('c1', 'ARMED', {}, { spendBudget: false, cause: 'rebase' }).repairBudgetRemaining, 1);
  assert.equal(store.transitionClaim('c1', 'REPAIR').repairBudgetRemaining, 0);
  assert.throws(() => store.transitionClaim('c1', 'REPAIR'), /budget exhausted/i);
  assert.equal(store.transitionClaim('c1', 'REPAIR', {}, { spendBudget: false, cause: 'infra' }).repairBudgetRemaining, 0);
  assert.equal(store.transitionClaim('c1', 'CONTESTED').state, 'CONTESTED');
  const causes = events(store).filter(e => e.type === 'claim.transition' && e.payload.to !== 'RACING' && e.payload.from !== 'OPEN')
    .map(e => [e.payload.to, e.payload.cause ?? null, e.payload.spendBudget ?? true]);
  assert.deepEqual(causes, [['REPAIR', 'infra', false], ['ARMED', 'rebase', false], ['REPAIR', 'probe-red', true], ['REPAIR', 'infra', false], ['CONTESTED', null, true]]);
  const challenge = { id: 'ch-1', claimId: 'c1', proberVendor: 'v', proberModel: 'm', probe: { id: 'p-old', surface: 'cli', command: 'true' } };
  assert.equal(store.putChallenge(challenge, 'CONTESTED').disposition, 'CONTESTED');
  assert.throws(() => store.putChallenge(challenge, 'VETO'), RangeError);
  const snap = store.statusSnapshot();
  assert.deepEqual([snap.contestedCount, snap.contestedChallenges, snap.quarantinedCount, snap.TERMINAL_OR_ISOLATED.includes('CONTESTED')], [1, 1, 0, true]);
});

test('store: admissions journal ordering/CAS replacement and NULL unmeasured token migration', (t) => {
  const { open, stateDir } = scratch(t);
  let store = open();
  const row = (n, parent) => ({ changeId: `chg-${n}`, claimId: `cl-${n}`, baseSha: 'sha-0', parentSha: parent, integratedSha: `sha-${n}`, treeSha: `tree-${n}` });
  store.setVerifiedHead('sha-0', null); store.setCandidateHead('sha-0', null);
  const [a1, a2, a3] = [row(1, 'sha-0'), row(2, 'sha-1'), row(3, 'sha-2')].map(r => store.recordAdmission(r));
  store.setCandidateHead('sha-3', 'sha-0');
  assert.ok(a1.seq < a2.seq && a2.seq < a3.seq);
  assert.deepEqual(store.listAdmissions({ afterSeq: a1.seq }).map(r => r.integratedSha), ['sha-2', 'sha-3']);
  store.setVerifiedHead('sha-2', 'sha-0');
  assert.deepEqual(store.listAdmissions({ unpromotedOnly: true }).map(r => r.changeId), ['chg-3']);
  const replacement = { verifiedHead: 'sha-2', survivors: [row(4, 'sha-2')], newCandidateHead: 'sha-4' };
  assert.throws(() => store.replaceAdmissionsAfter({ ...replacement, expectedCandidateHead: 'stale' }), /CAS mismatch/);
  const [a4] = store.replaceAdmissionsAfter({ ...replacement, expectedCandidateHead: 'sha-3' });
  assert.ok(a4.seq > a3.seq);
  assert.deepEqual(store.listAdmissions().map(r => r.changeId), ['chg-1', 'chg-2', 'chg-4']);
  assert.throws(() => store.recordAdmission({ ...row(5, 'sha-4'), integratedSha: '' }));

  store.putClaim({ id: 'c' });
  store.recordTokenUsage({ claimId: 'c', role: 'builder', vendor: 'v', model: 'm', tokens: 1_000, cacheHitTokens: 700 });
  store.recordTokenUsage({ claimId: 'c', role: 'builder', vendor: 'v', model: 'm', tokens: null, cacheHitTokens: 999 });
  let snap = store.statusSnapshot();
  assert.deepEqual([snap.agentCalls, snap.measuredAgentCalls, snap.unmeasuredAgentCalls, snap.totalTokens, snap.promptCacheHitRate], [2, 1, 1, 1_000, 0.7]);
  for (const state of ['ARMED', 'RACING', 'PROVEN']) store.transitionClaim('c', state);
  assert.deepEqual([store.statusSnapshot().verifiedCount, store.statusSnapshot().provenCount], [0, 1]);
  store.transitionClaim('c', 'LANDED');
  assert.equal(store.statusSnapshot().verifiedCount, 1);
  store.recordDuplicateSaved('c', 'chg-1', 420);
  assert.deepEqual(store.listSavings(), [{ claimId: 'c', savedByChangeId: 'chg-1', estimatedTokensSaved: 420 }]);
  store.close();

  const raw = new DatabaseSync(path.join(stateDir, path.basename(store.dbPath)));
  raw.exec(`DROP TABLE token_ledger; CREATE TABLE token_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT, claim_id TEXT, role TEXT NOT NULL, vendor TEXT NOT NULL, model TEXT NOT NULL,
    tokens INTEGER NOT NULL, cache_hit_tokens INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER NOT NULL DEFAULT 0, recorded_at TEXT NOT NULL);
    INSERT INTO token_ledger (claim_id, role, vendor, model, tokens, recorded_at) VALUES ('c', 'builder', 'v', 'm', 321, '2026-01-01T00:00:00Z');`);
  raw.close();
  store = open(stateDir);
  store.recordTokenUsage({ claimId: 'c', role: 'prober', vendor: 'v', model: 'm', tokens: null });
  snap = store.statusSnapshot();
  assert.deepEqual([snap.totalTokens, snap.agentCalls, snap.unmeasuredAgentCalls], [321, 2, 1]);
});

test('pack: selfcheck instruction, failure witness in the dynamic part only, and no holdout leak through a witness', (t) => {
  const { root, open } = scratch(t);
  const store = open();
  store.putProbe({ id: 'p-vis', surface: 'lib', command: 'node check-visible.mjs' });
  store.putProbe({ id: 'p-hid', surface: 'lib', command: 'node check-hidden.mjs', holdout: true });
  const claim = store.putClaim({ id: 'CL-PACK', title: 'Pack', requiredProbeIds: ['p-vis', 'p-hid'] });
  const compile = (extra) => compileContextPack({ store, repoDir: root, claim, role: 'builder', ...extra });
  const plain = compile();
  assert.ok(plain.dynamicTask.includes('self-loop selfcheck --claim CL-PACK') && !plain.dynamicTask.includes('## Latest Failure Witness'));
  const witnessed = compile({ failureWitness: 'Probe p-vis failed (exit 1): expected 5 got -1' });
  assert.ok(witnessed.dynamicTask.includes('expected 5 got -1'));
  assert.deepEqual([witnessed.stablePrefix, witnessed.prefixHash], [plain.stablePrefix, plain.prefixHash]);
  for (const leak of ['Probe p-hid failed (exit 1): secret-case-42', 'ran `node check-hidden.mjs`, saw secret-case-42', 'OVERFIT_DETECTED: visible green, secret-case-42 red', 'Holdout failed: secret-case-42']) {
    const pack = compile({ failureWitness: leak });
    for (const secret of ['secret-case-42', 'p-hid', 'check-hidden']) assert.ok(!pack.dynamicTask.includes(secret), `${secret} leaked via: ${leak}`);
    assert.ok(pack.dynamicTask.includes('Its output is withheld'));
  }
  assert.ok(compile({ failureWitness: 'Probe p-hid-2 failed: visible-detail' }).dynamicTask.includes('visible-detail'));
  assert.ok(compileContextPack({ store, repoDir: root, claim, role: 'prober', failureWitness: 'Probe p-hid failed: secret-case-42' }).dynamicTask.includes('secret-case-42'));
  assert.ok(compile({ claim: { ...claim, lastFailureSummary: 'Probe p-vis failed (exit 1): boom-77' } }).dynamicTask.includes('boom-77'));
  const file = writeSelfcheckManifest(root, { claim, visibleProbes: ['p-vis', 'p-hid'].map(id => store.getProbe(id)) });
  assert.equal(path.basename(file), SELFCHECK_MANIFEST_FILENAME);
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([doc.claim.id, doc.claim.requiredProbeIds, doc.visibleProbes.map(p => p.id)], ['CL-PACK', ['p-vis'], ['p-vis']]);
  assert.ok(!JSON.stringify(doc).includes('check-hidden'));
});

// ---------------------------------------------------------------- Layer 3 · train & bisection

test('train: multi-commit change merges whole and admission merges first with OCC re-verify on overlap', async (t) => {
  const lines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`);
  const withLine = (index, text) => lines.map((line, i) => (i === index ? text : line)).join('\n') + '\n';
  const fx = repo(t, { README: 'base\n', 'lib.txt': lines.join('\n') + '\n' }, { initHeads: true });
  const { repoDir, store, git, commitOn, filesAt, baseSha } = fx;
  const change = (id, updates) => store.putChange({ id, claimId: `cl-${id}`, baseCommit: baseSha, headCommit: commitOn(baseSha, id, updates), writes: Object.keys(updates) });
  const verified = [];
  const admit = (c, trunkChanges, extra = {}) => admitToCandidateTrain({
    store, repoDir, change: c, trunkChanges, verifyRebasedFn: async ({ commitSha }) => { verified.push(commitSha); return true; }, recordJournal: true, ...extra,
  });

  const top = change('top', { 'lib.txt': withLine(0, 'TOP') });
  assert.deepEqual(await admit(top, []), { admitted: true, newCandidateHead: top.headCommit, zeroRetest: true });
  const bottom = change('bottom', { 'lib.txt': withLine(9, 'BOTTOM') });
  const merged = await admit(bottom, [top]);
  assert.deepEqual(merged, { admitted: true, newCandidateHead: verified[0], zeroRetest: false });
  assert.equal(git('show', `${merged.newCandidateHead}:lib.txt`), withLine(0, 'TOP').replace('line 10', 'BOTTOM').trimEnd());
  assert.deepEqual(await admit(change('clash', { 'lib.txt': withLine(0, 'OTHER TOP') }), [top, bottom]),
    { admitted: false, newCandidateHead: null, zeroRetest: false, reason: 'write-conflict' });
  const before = verified.length;
  assert.equal((await admit(change('quiet', { 'quiet.txt': 'q\n' }), [top, bottom])).zeroRetest, true);
  assert.equal(verified.length, before);
  const loud = await admit(change('loud', { 'loud.txt': 'l\n' }), [top, bottom], { alwaysVerifyMerge: true });
  assert.deepEqual([loud.zeroRetest, verified.at(-1)], [false, loud.newCandidateHead]);
  assert.equal((await admit(change('red', { 'red.txt': 'r\n' }), [], { alwaysVerifyMerge: true, verifyRebasedFn: async () => false })).reason, 'verification-failed');

  const one = commitOn(baseSha, 'step 1', { 'one.txt': '1\n' });
  const three = commitOn(commitOn(one, 'step 2', { 'two.txt': '2\n' }), 'step 3', { 'three.txt': '3\n' });
  const multi = store.putChange({ id: 'multi', claimId: 'cl-multi', baseCommit: baseSha, headCommit: three, writes: ['one.txt', 'two.txt', 'three.txt'] });
  const multiAdm = await admit(multi, [top]);
  assert.equal(multiAdm.admitted, true);
  assert.deepEqual(filesAt(multiAdm.newCandidateHead), ['README', 'lib.txt', 'loud.txt', 'one.txt', 'quiet.txt', 'three.txt', 'two.txt']);
  assert.deepEqual(store.listAdmissions().map(r => r.changeId), ['top', 'bottom', 'quiet', 'loud', 'multi']);
});

test('train: bisection over a 38-change stacked train evicts exactly the culprit in O(log N) verifier runs', async (t) => {
  const fx = repo(t, { README: 'base\n' }, { initHeads: true });
  const { store, repoDir, git, filesAt } = fx;
  const pendingChanges = await stackChanges({ ...fx, count: 38, filesOf: i => (i === 23 ? { 'poison.txt': 'poison\n' } : i === 30 ? { 'poison.txt': 'poison\nstacked\n' } : null) });
  const candidateBefore = store.getFrontier().candidateHead;
  let runs = 0;
  const result = await advanceVerifiedTrain({
    store, repoDir, pendingChanges, isolationMode: 'bisect', syncCandidate: true,
    batchVerifierFn: async (_batch, sha) => { runs++; return !filesAt(sha).includes('poison.txt'); },
  });
  assert.deepEqual(result.conflicts, [{ changeIds: ['c23'], reason: 'verification-failed' }, { changeIds: ['c30'], reason: 'rebase', dependsOn: 'c23' }]);
  assert.deepEqual([result.deferredRebaseIds, result.promotedIds.length], [['c30'], 36]);
  assert.ok(runs <= 8, `expected <= 8 verifier runs, got ${runs}`);
  assert.deepEqual([store.getClaim('cl-c23').state, store.getClaim('cl-c23').repairBudgetRemaining], ['REPAIR', 0]);
  assert.deepEqual([store.getClaim('cl-c30').state, store.getClaim('cl-c30').repairBudgetRemaining], ['ARMED', 1]);
  assert.ok(result.promotedIds.every(id => store.getClaim(`cl-${id}`).state === 'LANDED'));
  assert.deepEqual([store.getFrontier().verifiedHead, store.getFrontier().candidateHead], [result.advancedTo, result.advancedTo]);
  assert.notEqual(result.advancedTo, candidateBefore);
  assert.equal(filesAt(result.advancedTo).length, 37);
  assert.deepEqual(store.listAdmissions().map(r => r.changeId), result.promotedIds);
  assert.equal(git('merge-base', '--is-ancestor', pendingChanges[22].headCommit, result.advancedTo), '');
});

test('train: bisection handles interaction, base-red, collateral-fix, and merge-only rebase without false blame', async (t) => {
  const fx = repo(t, { README: 'base\n' }, { initHeads: true });
  const { store, repoDir, git } = fx;
  const pending = await stackChanges({ ...fx, count: 12, filesOf: i => (i === 2 ? { min: '7\n' } : i === 9 ? { max: '4\n' } : null) });
  const numAt = (sha, file, fallback) => { try { return Number(git('show', `${sha}:${file}`)); } catch { return fallback; } };
  const frontier = store.getFrontier();
  const blind = await advanceVerifiedTrain({ store, repoDir, pendingChanges: pending, batchVerifierFn: async () => false, syncCandidate: true });
  assert.deepEqual(blind, { advancedTo: null, promotedIds: [], quarantinedIds: [], deferredRebaseIds: [], conflicts: [{ changeIds: [], reason: 'base-red' }] });
  assert.deepEqual(store.getFrontier(), frontier);
  const inter = await advanceVerifiedTrain({ store, repoDir, pendingChanges: pending, batchVerifierFn: async (_b, sha) => numAt(sha, 'min', 0) <= numAt(sha, 'max', 10), syncCandidate: true });
  assert.deepEqual([inter.conflicts, store.getClaim('cl-c02').state, store.getClaim('cl-c09').state, inter.promotedIds.length],
    [[{ changeIds: ['c09'], reason: 'verification-failed' }], 'LANDED', 'REPAIR', 11]);

  const fx2 = repo(t, { README: 'base\n' }, { initHeads: true });
  const pending2 = await stackChanges({ ...fx2, count: 8, filesOf: i => (i === 3 ? { 'collateral-fix.txt': 'ok\n' } : i === 6 ? { 'poison.txt': 'poison\n' } : null) });
  const res2 = await advanceVerifiedTrain({ store: fx2.store, repoDir: fx2.repoDir, pendingChanges: pending2, batchVerifierFn: async (_b, sha) => fx2.filesAt(sha).includes('collateral-fix.txt') && !fx2.filesAt(sha).includes('poison.txt'), syncCandidate: true });
  assert.deepEqual([res2.conflicts, fx2.store.getClaim('cl-c00').state, fx2.store.getClaim('cl-c00').repairBudgetRemaining, res2.promotedIds.length],
    [[{ changeIds: ['c06'], reason: 'verification-failed' }], 'LANDED', 1, 7]);

  const fx3 = repo(t, { 'shared.txt': 'base\n' }, { initHeads: true });
  const ch = (id, updates) => {
    fx3.store.putClaim({ id: `cl-${id}`, state: 'PROVEN' });
    return fx3.store.putChange({ id, claimId: `cl-${id}`, baseCommit: fx3.baseSha, headCommit: fx3.commitOn(fx3.baseSha, id, updates), writes: Object.keys(updates) });
  };
  const res3 = await advanceVerifiedTrain({ store: fx3.store, repoDir: fx3.repoDir, pendingChanges: [ch('left', { 'shared.txt': 'left\n' }), ch('fine', { 'fine.txt': 'f\n' }), ch('right', { 'shared.txt': 'right\n' })], batchVerifierFn: async () => true });
  assert.deepEqual([res3.conflicts, res3.deferredRebaseIds, res3.promotedIds, fx3.store.getClaim('cl-right').state, fx3.store.getClaim('cl-right').repairBudgetRemaining],
    [[{ changeIds: ['right'], reason: 'rebase' }], ['right'], ['left', 'fine'], 'ARMED', 1]);
});

test('runners: diff inspection survives spaces, tabs, quotes, unicode and renames in file names', (t) => {
  const { repoDir, git, commit, baseSha } = repo(t, { 'old name.txt': 'one\ntwo\n', 'keep.txt': 'k\n' });
  git('mv', 'old name.txt', 'new name.txt');
  const odd = ['tab\there.txt', 'ünï cødé.txt', 'a => b "q".txt', 'dir with space/x.mjs'];
  const head = commit('odd names', Object.fromEntries(odd.map(name => [name, 'a\nb\n'])));
  const diff = inspectCommitDiff(repoDir, baseSha, head);
  assert.deepEqual([...diff.writes].sort(), [...odd, 'new name.txt', 'old name.txt'].sort());
  assert.deepEqual([diff.diffLinesAdded, diff.diffLinesDeleted, diff.changed], [odd.length * 2 + 2, 2, true]);
});

// ---------------------------------------------------------------- oracle pins, sessions, setup cache & leases

test('approved oracle overrides edited tests and partitions evidence, custom closures and shared runs', async t => {
  const { base, commit, observe, claim, certify, store } = trackAFixture(t);
  const commitSha = commit({ value: 'broken', oracle: 'true' });
  const probe = store.putProbe({ id: 'pinned', command: 'sh oracle', reads: ['value'], pinnedOracleSha: base, pinnedPaths: ['oracle'], shareable: true });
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
  assert.deepEqual([result.probeRuns, result.failedClaimIds], [2, ['protected']]);
});

test('standing certification shares pure and opted-in impure probes within a trial, keeps private impure probes unshared, and filters provisional obligations', async t => {
  const { store, claim, certify, base } = trackAFixture(t);
  store.putProbe({ id: 'shared', shareable: true, pure: false, command: 'true' });
  store.putProbe({ id: 'private', shareable: false, pure: false, command: 'true' });
  const probes = ['shared', 'private'];
  claim('standing', probes); claim('first', probes, 'PROVEN'); claim('second', probes, 'PROVEN');
  claim('old', probes, 'RETIRED'); claim('collateral', probes, 'PROVEN', { provisionalAt: base });
  claim('moot', probes, 'MOOT', { provisionalAt: base }); claim('saved', probes, 'MOOT');
  store.recordDuplicateSaved('saved', 'b');
  const pendingChanges = [{ id: 'a', claimId: 'first' }, { id: 'b', claimId: 'second' }];
  const trial = () => certify({ pendingChanges, includedChangeIds: new Set(['a']) });
  const result = await trial();
  assert.deepEqual([result.evaluatedClaimIds, result.probeRuns], [['standing', 'first'], 3]);
  assert.equal(result.receiptsByClaim.first[0].id, result.receiptsByClaim.standing[0].id);
  assert.notEqual(result.receiptsByClaim.first[1].id, result.receiptsByClaim.standing[1].id);
  assert.notEqual((await trial()).receiptsByClaim.first[0].id, result.receiptsByClaim.first[0].id);
  const full = await certify();
  assert.deepEqual([full.evaluatedClaimIds, full.probeRuns], [['standing', 'first', 'second', 'collateral', 'moot', 'saved'], 7]);
});

test('failure matrix preserves diagnostics and provisional settlement skips unknown and concurrently edited claims', async t => {
  const { store, repoDir, base, commit, claim } = trackAFixture(t);
  const candidateSha = commit({ fixed: 'yes' });
  store.setCandidateHead(candidateSha, base);
  store.putProbe({ id: 'out', command: 'echo diagnosis; false' });
  store.putProbe({ id: 'err', command: 'echo secondary; echo primary >&2; false' });
  store.putProbe({ id: 'fixed', command: 'test -e fixed' });
  store.putProbe({ id: 'always', command: 'true' });
  const claims = ['out', 'err', 'fixed', 'always'].map(id => claim(id, [id], 'OPEN'));
  const opts = { store, repoDir, evaluateProbeFn: evaluateProbe, jobs: 2 };
  await buildFailureMatrix({ ...opts, baseSha: candidateSha, claims });
  assert.equal(store.getClaim('out').lastFailureSummary, 'diagnosis');
  assert.match(fs.readFileSync(store.getClaim('out').lastWitnessPath, 'utf8'), /diagnosis/);
  assert.equal(store.getClaim('err').lastFailureSummary, 'primary');
  assert.equal(store.getClaim('fixed').provisionalAt, candidateSha);
  claim('kept', ['always'], 'ARMED');
  claim('lost', ['fixed'], 'ARMED', { repairBudgetRemaining: 0 });
  await sweepCollateralFixes({ ...opts, candidateSha, changeId: 'fix', primaryClaimId: 'out' });
  store.setCandidateHead(base, candidateSha);
  await settleProvisionalClaims({ store, repoDir, advancedTo: base });
  for (const [id, state] of Object.entries({ kept: 'LANDED', lost: 'ARMED', fixed: 'ARMED', always: 'MOOT' })) {
    const c = store.getClaim(id);
    assert.deepEqual([c.state, c.provisionalAt, c.repairBudgetRemaining], [state, null, id === 'lost' ? 0 : 1]);
  }
  assert.match(fs.readFileSync(store.eventsPath, 'utf8'), /provisional-evicted/);

  const fx2 = trackAFixture(t);
  fx2.store.putProbe({ id: 'green', command: 'true' });
  const edited = fx2.claim('edited', ['green'], 'PROVEN', { provisionalAt: fx2.base });
  const unknown = fx2.claim('unknown', ['missing'], 'MOOT', { provisionalAt: fx2.base });
  const settling = settleProvisionalClaims({ store: fx2.store, repoDir: fx2.repoDir, advancedTo: fx2.base });
  const updated = fx2.store.putClaim({ ...edited, requiredProbeIds: ['green', 'new'] });
  assert.deepEqual((await settling).unknownClaimIds, ['unknown']);
  assert.deepEqual(fx2.store.getClaim('edited'), updated);
  assert.deepEqual(fx2.store.getClaim('unknown'), unknown);
});

test('admission rolls back callback, journal and frontier and refuses ineligible claims', async t => {
  const { repoDir, store, base, commit, claim } = trackAFixture(t);
  const headCommit = commit({ change: 'new' });
  const change = store.putChange({ id: 'change', claimId: 'c', baseCommit: base, headCommit });
  const admit = onAdmitTx => admitToCandidateTrain({ store, repoDir, change, onAdmitTx });
  claim('c', [], 'RACING');
  const prove = ({ integratedSha, seq }) => {
    assert.deepEqual([integratedSha, store.getFrontier().candidateHead, store.listAdmissions()[0].seq], [headCommit, integratedSha, seq]);
    store.transitionClaim('c', 'PROVEN');
  };
  await assert.rejects(admit(args => { prove(args); throw new Error('abort'); }), /abort/);
  assert.equal(store.getClaim('c').state, 'RACING');
  for (const state of ['QUARANTINE', 'RETIRED']) { claim('c', [], state); assert.equal((await admit(assert.fail)).admitted, false); }
  assert.deepEqual([store.getFrontier().candidateHead, store.listAdmissions()], [base, []]);
  store.putClaim({ id: 'c', requiredProbeIds: [], state: 'RACING' }, { allowAmend: true });
  assert.ok((await admit(prove)).admitted);
  assert.equal(store.getClaim('c').state, 'PROVEN');
});

test('bisection tries red claim first, skips global check on red prefix, and leaves UNKNOWN untouched', async t => {
  const fx = trackAFixture(t);
  const pendingChanges = await stackChanges({ ...fx, count: 4, claimPrefix: 'c' });
  const train = { store: fx.store, repoDir: fx.repoDir, pendingChanges, isolationMode: 'bisect', syncCandidate: true };
  fx.store.putProbe({ id: 'smoke', command: 'true' });
  fx.store.putProbe({ id: 'guard', command: 'test ! -f f1.txt' });
  const claims = [fx.claim('slow', ['smoke']), fx.claim('regression', ['guard'])];
  const trials = [];
  const result = await advanceVerifiedTrain({ ...train, batchVerifierFn: async (_b, commitSha, context) => {
    const r = await fx.certify({ claims, commitSha, verifyCmd: 'true', ...context });
    trials.push({ context, r });
    return r;
  } });
  assert.deepEqual(trials[0].r.evaluatedClaimIds, ['slow', 'regression']);
  assert.deepEqual(trials[1].context, { phase: 'prefix', preferClaimIds: ['regression'], failFast: true });
  assert.deepEqual([trials[1].r.evaluatedClaimIds, trials[1].r.probeRuns, trials[1].r.globalReceipt], [['regression'], 1, null]);
  assert.deepEqual(result.promotedIds, ['c00', 'c02', 'c03']);

  const fx2 = trackAFixture(t);
  const train2 = { store: fx2.store, repoDir: fx2.repoDir, pendingChanges: await stackChanges({ ...fx2, count: 2 }), syncCandidate: true };
  const frontier = fx2.store.getFrontier(), admissions = fx2.store.listAdmissions();
  for (const stop of ['tip', 'prefix', 'base']) {
    const res = await advanceVerifiedTrain({ ...train2, batchVerifierFn: async (_b, _s, ctx) => {
      assert.equal(ctx.failFast, ctx.phase === 'prefix');
      return ctx.phase === stop ? { passed: false, verdict: 'UNKNOWN', unknownClaimIds: ['cl-c00'] } : false;
    } });
    assert.deepEqual([res.advancedTo, res.infraBlocked, res.conflicts], [null, true, [{ changeIds: [], reason: 'verification-unknown' }]]);
    assert.deepEqual([fx2.store.getFrontier(), fx2.store.listAdmissions()], [frontier, admissions]);
    assert.ok(fx2.store.listClaims().every(c => c.state === 'PROVEN' && c.repairBudgetRemaining === 1));
  }
});

test('inherited Git variables cannot redirect observer, worktree or train commands', async t => {
  const { repoDir, root, store, base, observe, claim } = trackAFixture(t);
  const saved = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_SUPER_PREFIX']) {
    process.env[key] = path.join(root, 'missing');
    t.after(() => { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; });
  }
  assert.equal((await observe({ id: 'git', command: 'test -z "$GIT_SUPER_PREFIX" && git rev-parse HEAD' })).receipt.stdoutPreview, base);
  assert.equal((await observe({ id: 'forward', command: 'git rev-parse HEAD' }, { env: { GIT_DIR: process.env.GIT_DIR } })).receipt.stdoutPreview, base);
  const pool = createWorktreePool(repoDir, path.join(root, 'work'));
  const wt = pool.acquire('builder', base);
  try {
    fs.writeFileSync(path.join(wt.wtDir, 'value'), 'new');
    const diff = pool.extractDiff(wt);
    assert.deepEqual(diff.writes, ['value']);
    assert.ok((await admitToCandidateTrain({ store, repoDir, change: store.putChange({ ...diff, id: 'diff', claimId: claim('c', [], 'PROVEN').id }) })).admitted);
  } finally { pool.release(wt); }
  assert.equal(fs.existsSync(wt.wtDir), false);
});

test('OCC recognizes directory scopes and wildcard overlaps', () => {
  const result = checkOccCompatibility({ trunkChanges: [{ writes: ['src/a/file.js', 'docs'] }], candidateChange: { reads: ['src/**'], writes: ['docs/index.md', 'other'] } });
  assert.deepEqual([result.readConflicts, result.writeConflicts], [['src/**'], ['docs/index.md']]);
});

test('promotion settles only unchanged provisionals', async t => {
  const { options, store } = track1Fixture(t);
  const { commitSha } = options;
  store.setVerifiedHead('prior', null); store.setCandidateHead(commitSha, null);
  const claims = ['unchanged', 'edited', 'redefined'].map(id => {
    store.putProbe({ id, command: 'true' });
    return store.putClaim({ id, state: 'PROVEN', provisionalAt: commitSha, requiredProbeIds: [id] });
  });
  assert.equal((await certifyStanding({ ...options, claims, pendingChanges: [{ id: 'fix', claimId: 'primary' }] })).verdict, 'PASS');
  store.putClaim({ ...claims[1], requiredProbeIds: ['edited', 'extra'] });
  store.putProbe({ id: 'redefined', command: 'false' });
  store.setVerifiedHead(commitSha, 'prior');
  assert.deepEqual(claims.map(c => store.getClaim(c.id).state), ['LANDED', 'PROVEN', 'PROVEN']);
});

test('editable Python venv leaks produce UNKNOWN, unshallow and symref changes invalidate evidence, and compaction preserves comparator', async t => {
  const { options, write, observe, git, dir, store } = track1Fixture(t);
  const site = '.venv/lib/python3.12/site-packages';
  write('src/value', 'dirty'); write(site + '/plain.pth', '# safe\n.\n');
  const probe = { id: 'editable', command: `test -f ${site}/plain.pth` };
  assert.equal((await observe(probe)).receipt.verdict, 'PASS');
  for (const [file, contents] of [
    [site + '/source.pth', options.repoDir + '/src\n'], [site + '/source.egg-link', '../../../../src\n.\n'],
    ['.venv/Lib/site-packages/editable.pth', options.repoDir + '\n'], [site + '/hook.pth', 'import __editable___pkg_finder; __editable___pkg_finder.install()\n'],
  ]) {
    write(file, contents);
    const { receipt, cacheHit } = await observe(probe);
    assert.deepEqual([cacheHit, receipt.verdict], [false, 'UNKNOWN'], file);
    assert.match(receipt.stderrPreview, /dependency leak/);
    fs.unlinkSync(path.join(options.repoDir, file));
  }

  const head = 'refs/remotes/origin/HEAD';
  const symProbe = { id: 'remote', gitRefs: [head], command: `git symbolic-ref ${head} && git rev-parse --verify ${head} >/dev/null && git symbolic-ref ${head} refs/heads/local` };
  for (const name of ['main', 'other']) git('update-ref', 'refs/remotes/origin/' + name, 'HEAD');
  for (const name of ['main', 'other']) {
    git('symbolic-ref', head, 'refs/remotes/origin/' + name);
    const { receipt, cacheHit } = await observe(symProbe);
    assert.deepEqual([receipt.verdict, cacheHit, receipt.stdoutPreview], ['PASS', false, 'refs/remotes/origin/' + name]);
  }

  git('commit', '--allow-empty', '-qm', 'tip');
  const shallowDir = path.join(dir, 'shallow');
  git('clone', '-q', '--depth=1', 'file://' + options.repoDir, shallowDir);
  const tip = { repoDir: shallowDir, commitSha: git('rev-parse', 'HEAD') };
  const depthProbes = [[], ['refs/tags/*']].map((gitRefs, i) => ({ id: 'depth' + i, command: 'git rev-list --count HEAD', gitRefs }));
  const before = await Promise.all(depthProbes.map(p => observe(p, tip)));
  git('-C', shallowDir, 'fetch', '-q', '--unshallow');
  for (const [i, p] of depthProbes.entries()) {
    const after = await observe(p, tip);
    assert.deepEqual([before[i].receipt.stdoutPreview, after.receipt.stdoutPreview, after.cacheHit], ['1', '2', false]);
    assert.notEqual(after.receipt.evidenceKey, before[i].receipt.evidenceKey);
    assert.equal((await observe(p, tip)).cacheHit, true);
  }

  store.setVerifiedHead(options.commitSha, null);
  const flag = path.join(dir, 'flag');
  const unstable = store.putProbe({ id: 'unstable', command: `test -f "${flag}"` });
  const pinned = (await observe(unstable, { env: { CASE: 'pinned' } })).receipt;
  store.putClaim({ id: 'open', lastWitnessPath: pinned.witnessPath });
  store.mintAndStoreReceipt({ commitSha: options.commitSha, probeId: unstable.id, evidenceKey: pinned.evidenceKey, timedOut: true });
  const comparator = (await observe(unstable)).receipt;
  fs.writeFileSync(flag, '');
  for (let i = 0; i < 6; i++) await observe(unstable, { env: { CASE: String(i) } });
  store.compact();
  assert.ok(store.listReceiptsForCommit(options.commitSha).some(r => r.id === pinned.id));
  assert.equal(store.getCachedReceipt(pinned.evidenceKey).verdict, 'UNKNOWN');
  assert.equal(store.getCachedReceipt(comparator.evidenceKey).id, comparator.id);
  assert.equal((await observe(unstable, { forceRun: true })).flakyQuarantined, true);
});

test('400 evidence keys on a fixed head stay bounded across short-lived handles and keep the newest comparator', t => checkFixedHead(t, 400));

// ---------------------------------------------------------------- (b) Write fences on integrated delta

const KERNEL_TREE = {
  'alphax-kernel/k1.js': 'export const k1 = 1;\n',
  'alphax-kernel/k2.js': 'export const k2 = 2;\n',
  'alphax-kernel/k3.js': 'export const k3 = 3;\n',
  'src/a.js': ['export const a = 1;', 'export const b = 2;', 'export const c = 3;', 'export const d = 4;', 'export const e = 5;', ''].join('\n'),
};
const zeroKernel = (store) => ownerDecision(store, { id: 'D-ZERO-KERNEL', kind: 'non-goal', sourceWordId: 'W-1', text: 'zero-kernel projection', denyWrites: ['alphax-kernel/**'] });

test('(b) changed files: move counts both sides, mode/type edits are writes, and in-tree config hides nothing', (t) => {
  const fx = kernel(t, { ...KERNEL_TREE, ' lead space.txt': 'x\n', 'tab\tname.txt': 'x\n', 'line\nbreak.txt': 'x\n', 'ünï.txt': 'x\n', 'gone.txt': 'x\n' });
  const { git, repoDir, baseSha } = fx;
  const head = fx.commitOn(baseSha, { ' lead space.txt': 'y\n', 'tab\tname.txt': 'y\n', 'line\nbreak.txt': 'y\n', 'ünï.txt': 'y\n', 'bin.dat': Buffer.from([0, 1, 2]) }, () => {
    git('mv', 'alphax-kernel/k2.js', 'src/k2.js');
    fs.chmodSync(path.join(repoDir, 'alphax-kernel/k1.js'), 0o755);
    fs.rmSync(path.join(repoDir, 'alphax-kernel/k3.js'));
    fs.symlinkSync('k1.js', path.join(repoDir, 'alphax-kernel/k3.js'));
    git('rm', '-q', 'gone.txt');
  });
  const expected = [' lead space.txt', 'alphax-kernel/k1.js', 'alphax-kernel/k2.js', 'alphax-kernel/k3.js', 'bin.dat', 'gone.txt', 'line\nbreak.txt', 'src/k2.js', 'tab\tname.txt', 'ünï.txt'];
  git('config', 'diff.renames', 'copies');
  assert.deepEqual(collectChangedFiles(repoDir, baseSha, head).sort(), expected);
  assert.deepEqual(inspectCommitDiff(repoDir, baseSha, head).writes.sort(), expected);
  assert.deepEqual(collectChangedFiles(repoDir, head, head), []);
  assert.throws(() => collectChangedFiles(repoDir, '--output=/tmp/x', head), /requires two commits/);

  const pinned = fx.commitOn(baseSha, { '.gitmodules': '[submodule "lib"]\n\tpath = vendor/lib\n\turl = ./nowhere\n\tignore = all\n' },
    () => { fs.mkdirSync(path.join(repoDir, 'vendor/lib'), { recursive: true }); git('update-index', '--add', '--cacheinfo', `160000,${baseSha},vendor/lib`); });
  const bumped = fx.commitOn(pinned, { 'note.txt': 'visible\n' },
    () => { fs.mkdirSync(path.join(repoDir, 'vendor/lib'), { recursive: true }); git('update-index', '--add', '--cacheinfo', `160000,${head},vendor/lib`); });
  git('checkout', '-q', '--detach', bumped);
  assert.equal(git('diff', '--numstat', '--no-renames', pinned, bumped), '1\t0\tnote.txt');
  assert.deepEqual(collectChangedFiles(repoDir, pinned, bumped).sort(), ['note.txt', 'vendor/lib']);
  assert.deepEqual(inspectCommitDiff(repoDir, pinned, bumped).writes.sort(), ['note.txt', 'vendor/lib']);
});

test('(b) train: range commits, merges, mode-only edits, late fences and rename-carried edits enforce write fences', async (t) => {
  const fx = kernel(t, KERNEL_TREE);
  const { store, repoDir, baseSha, git } = fx;
  zeroKernel(store);
  store.putClaim({ id: 'OPS', state: 'ARMED' });
  store.putClaim({ id: 'NARROW', state: 'ARMED', writeScope: ['src/**'] });
  const admit = (change, options = {}) => admitToCandidateTrain({ store, repoDir, change, recordJournal: true, ...options });
  const refusedFor = async (id, claimId, headCommit, declared) => {
    const change = store.putChange({ id, claimId, baseCommit: baseSha, headCommit, writes: declared });
    assert.deepEqual(checkWriteFences(store, store.getClaim(claimId), change.writes), []);
    const adm = await admit(change);
    assert.deepEqual([adm.admitted, adm.reason, adm.mergeOnly, adm.newCandidateHead], [false, 'fence-violation', false, null], id);
    return adm.violations;
  };
  const twoCommits = fx.commitOn(fx.commitOn(baseSha, { 'alphax-kernel/k1.js': 'export const k1 = 99;\n' }), { 'src/ops.js': 'export const ops = 1;\n' });
  assert.deepEqual((await refusedFor('chg-range', 'OPS', twoCommits, ['src/ops.js'])).map(v => [v.decisionId, v.sourceWordId, v.files]), [['D-ZERO-KERNEL', 'W-1', ['alphax-kernel/k1.js']]]);
  const side = fx.commitOn(baseSha, { 'alphax-kernel/k2.js': 'export const k2 = 99;\n' });
  const merged = fx.commitOn(baseSha, { 'src/ops.js': 'export const ops = 1;\n' }, () => { git('add', '-A'); git('commit', '-qm', 'vis'); git('merge', '-q', '--no-ff', '-m', 'merge', side); });
  assert.deepEqual((await refusedFor('chg-merge', 'OPS', merged, ['src/ops.js'])).map(v => v.files), [['alphax-kernel/k2.js']]);
  const chmod = fx.commitOn(baseSha, { 'src/ops.js': 'export const ops = 1;\n' }, () => fs.chmodSync(path.join(repoDir, 'alphax-kernel/k3.js'), 0o755));
  assert.deepEqual((await refusedFor('chg-mode', 'OPS', chmod, ['src/ops.js'])).map(v => v.files), [['alphax-kernel/k3.js']]);
  const stray = fx.commitOn(fx.commitOn(baseSha, { 'docs/guide.md': '# guide\n' }), { 'src/narrow.js': 'export const narrow = 1;\n' });
  assert.deepEqual((await refusedFor('chg-scope', 'NARROW', stray, ['src/narrow.js'])).map(v => [v.decisionId, v.rule, v.files]), [[null, 'write-scope src/**', ['docs/guide.md']]]);

  let asked = null;
  const clean = store.putChange({ id: 'chg-clean', claimId: 'OPS', baseCommit: baseSha, headCommit: fx.commitOn(baseSha, { 'src/ops.js': 'export const ops = 1;\n' }), writes: ['src/ops.js'] });
  await assert.rejects(admit(clean, { policyCheck: async () => [] }), /policyCheck must be synchronous/);
  const admitted = await admit(clean, { policyCheck: ctx => { asked = ctx; return []; } });
  assert.deepEqual([admitted.admitted, asked.change.id, asked.parentSha, asked.integratedSha, asked.writes], [true, 'chg-clean', baseSha, admitted.newCandidateHead, ['src/ops.js']]);
  const optOut = store.putChange({ id: 'chg-opt-out', claimId: 'OPS', baseCommit: admitted.newCandidateHead, writes: [], headCommit: fx.commitOn(admitted.newCandidateHead, { 'alphax-kernel/k1.js': 'export const k1 = 7;\n' }) });
  assert.equal((await admit(optOut)).reason, 'fence-violation');
  assert.equal((await admit(optOut, { policyCheck: null })).admitted, true);

  const fx2 = kernel(t, KERNEL_TREE);
  fx2.store.putClaim({ id: 'LATE', state: 'ARMED' });
  fx2.store.putClaim({ id: 'MOVE', state: 'ARMED' });
  fx2.store.putClaim({ id: 'NARROW', state: 'ARMED', writeScope: ['src/**'] });
  const late = fx2.store.putChange({ id: 'chg-late', claimId: 'LATE', baseCommit: fx2.baseSha, reads: ['src'], writes: ['src/late.js'], headCommit: fx2.commitOn(fx2.baseSha, { 'src/late.js': 'export const late = 1;\n' }) });
  const raced = await admitToCandidateTrain({
    store: fx2.store, repoDir: fx2.repoDir, change: late, recordJournal: true, trunkChanges: [{ writes: ['src/a.js'] }],
    verifyRebasedFn: async () => { ownerDecision(fx2.store, { id: 'D-FREEZE', kind: 'non-goal', sourceWordId: 'W-9', text: 'frozen', denyWrites: ['src/late.js'] }); return true; },
  });
  assert.deepEqual([raced.admitted, raced.reason, raced.violations[0].decisionId], [false, 'fence-violation', 'D-FREEZE']);
  const move = fx2.store.putChange({ id: 'chg-move', claimId: 'MOVE', baseCommit: fx2.baseSha, writes: ['src/a.js', 'lib/a.js'], headCommit: fx2.commitOn(fx2.baseSha, {}, () => { fs.mkdirSync(path.join(fx2.repoDir, 'lib')); fx2.git('mv', 'src/a.js', 'lib/a.js'); }) });
  assert.equal((await admitToCandidateTrain({ store: fx2.store, repoDir: fx2.repoDir, change: move, recordJournal: true })).admitted, true);
  const edit = fx2.store.putChange({ id: 'chg-narrow', claimId: 'NARROW', baseCommit: fx2.baseSha, writes: ['src/a.js'], headCommit: fx2.commitOn(fx2.baseSha, { 'src/a.js': KERNEL_TREE['src/a.js'].replace('c = 3', 'c = 33') }) });
  const carried = await admitToCandidateTrain({ store: fx2.store, repoDir: fx2.repoDir, change: edit, recordJournal: true, alwaysVerifyMerge: true, verifyRebasedFn: async () => assert.fail('refused merge must not probe') });
  assert.deepEqual([carried.admitted, carried.reason, carried.mergeOnly, carried.violations.map(v => [v.rule, v.files])], [false, 'fence-violation', true, [['write-scope src/**', ['lib/a.js']]]]);
});

// ---------------------------------------------------------------- (c) Standing decisions & (d) cluster diagnostics / holdouts

test('(c) intent: buildStandingDecisionClaims returns live decisions whose usable probes are green on Verified Head', (t) => {
  const { store } = kernel(t, { README: 'base\n' });
  for (const id of ['P-A', 'P-B', 'P-C', 'P-OLD']) store.putProbe({ id, command: `true # ${id}` });
  store.putProbe({ id: 'P-FLAKY', command: 'true # flaky', flaky: true });
  ownerDecision(store, { id: 'D-A', kind: 'invariant', sourceWordId: 'W-A', text: 'a holds', probeIds: ['P-A'] });
  ownerDecision(store, { id: 'D-BC', kind: 'invariant', sourceWordId: 'W-B', text: 'b and c hold', probeIds: ['P-B', 'P-C', 'P-FLAKY', 'P-NEVER-REGISTERED'] });
  ownerDecision(store, { id: 'D-PROSE', kind: 'invariant', sourceWordId: 'W-C', text: 'prose only' });
  ownerDecision(store, { id: 'D-FLAKY', kind: 'invariant', sourceWordId: 'W-D', text: 'only flaky', probeIds: ['P-FLAKY'] });
  ownerDecision(store, { id: 'D-OLD', kind: 'invariant', sourceWordId: 'W-E', text: 'superseded', probeIds: ['P-OLD'] });
  ownerDecision(store, { id: 'D-NEW', kind: 'invariant', sourceWordId: 'W-F', text: 'replaces D-OLD', supersedes: 'D-OLD' });
  store.putDecision({ id: 'D-GUESS', kind: 'invariant', tier: 'hypothesis', status: 'assumed', text: 'assumed', probeIds: ['P-A'] });
  assert.deepEqual(buildStandingDecisionClaims(store).map(c => [c.id, c.requiredProbeIds]), [['decision:D-A', ['P-A']], ['decision:D-BC', ['P-B', 'P-C']]]);
  assert.deepEqual(buildStandingDecisionClaims(store, new Map([['P-A', true], ['P-B', true], ['P-C', false]])), [{ id: 'decision:D-A', decisionId: 'D-A', sourceWordId: 'W-A', title: 'Standing decision D-A', state: 'LANDED', requiredProbeIds: ['P-A'] }]);
  assert.deepEqual(buildStandingDecisionClaims(store, { 'P-A': 'FAIL', 'P-B': 'PASS', 'P-C': 'PASS' }).map(c => c.decisionId), ['D-BC']);
  assert.deepEqual(buildStandingDecisionClaims(store, { 'P-A': 'UNKNOWN', 'P-B': true }), []);
});

test('(d) sweep: only a sibling observed deterministically red is refuted; timeout or flaky refutes nothing', async (t) => {
  const { store, repoDir, baseSha } = kernel(t, { README: 'base\n' });
  const sibling = (id, cluster, probe = {}) => {
    store.putProbe({ id: `P-${id}`, command: `false # ${id}`, ...probe });
    return store.putClaim({ id, state: 'ARMED', rootCauseCluster: cluster, requiredProbeIds: [`P-${id}`] });
  };
  store.putClaim({ id: 'PRIMARY', state: 'PROVEN', rootCauseCluster: 'rc-auth' });
  ['GREEN', 'RED', 'SLOW', 'CRASHED'].forEach(id => sibling(id, 'rc-auth'));
  sibling('FLAKY', 'rc-auth', { flaky: true });
  sibling('ELSEWHERE', 'rc-other');
  store.putProbe({ id: 'P-SHARED', command: 'true' });
  for (const id of ['RED', 'SLOW']) store.putClaim({ ...store.getClaim(id), requiredProbeIds: [`P-${id}`, 'P-SHARED'] });
  const receipts = {
    'P-GREEN': { passed: true, verdict: 'PASS', exitCode: 0 }, 'P-SHARED': { passed: true, verdict: 'PASS', exitCode: 0 },
    'P-RED': { passed: false, verdict: 'FAIL', exitCode: 1, stderrPreview: 'Error: still broken' },
    'P-SLOW': { passed: false, verdict: 'UNKNOWN', timedOut: true, exitCode: 124, stderrPreview: '\n[kernel] probe timed out after 30000ms' },
    'P-CRASHED': { passed: false, verdict: 'UNKNOWN', exitCode: 127, stderrPreview: '[kernel] dependency drift' },
    'P-FLAKY': { passed: false, verdict: 'FAIL', exitCode: 1 }, 'P-ELSEWHERE': { passed: false, verdict: 'FAIL', exitCode: 1 },
  };
  const sweep = (opts = {}) => sweepCollateralFixes({ store, repoDir, candidateSha: baseSha, primaryClaimId: 'PRIMARY', changeId: 'chg-fix', estimatedTokensPerClaim: 100, evaluateProbeFn: async ({ probe }) => ({ receipt: receipts[probe.id] }), ...opts });
  const res = await sweep();
  assert.deepEqual([res.satisfiedClaimIds, res.refutedClaimIds, res.unknownClaimIds.sort(), res.canceledCount, res.estimatedTokensSaved], [['GREEN'], ['RED'], ['CRASHED', 'FLAKY', 'SLOW'], 1, 100]);
  assert.deepEqual(['GREEN', 'RED', 'SLOW', 'CRASHED', 'FLAKY', 'ELSEWHERE'].map(id => store.getClaim(id).state), ['PROVEN', 'ARMED', 'ARMED', 'ARMED', 'ARMED', 'ARMED']);
  const redefined = await sweep({ evaluateProbeFn: async ({ probe }) => { if (probe.id === 'P-RED') store.putProbe({ ...probe, command: 'false # redefined' }); return { receipt: receipts[probe.id] }; } });
  assert.deepEqual([redefined.refutedClaimIds, redefined.unknownClaimIds], [[], []]);
  store.putClaim({ id: 'LONER', state: 'PROVEN' });
  assert.deepEqual(Object.keys(await sweep({ primaryClaimId: 'LONER' })).sort(), ['canceledCount', 'estimatedTokensSaved', 'satisfiedClaimIds']);
});

test('(d) signature & holdout matrix: single-line diagnostic normalization and zero holdout leakage', async (t) => {
  const { store, repoDir, baseSha } = kernel(t, { 'src/auth.js': 'export const auth = () => null;\n' });
  const frame = 'at assertEqual (/tmp/x/warp-probe-aaa/tree/src/a.js:3:9)';
  const tsc = "src/shared.ts(7,3): error TS2339: Property 'x' does not exist";
  const receipts = {
    frameA: { stderrPreview: `expected 1 to equal 2\n    ${frame}`, diagnostic: frame },
    frameB: { stderrPreview: `expected 1 to equal 2\n    ${frame.replace('aaa', 'bbb')}`, diagnostic: frame.replace('aaa', 'bbb') },
    colour: { stderrPreview: 'TypeError: bad token\n    at auth (/tmp/x/warp-probe-ccc/tree/src/auth.js:3:9)', diagnostic: '\x1b[31mTypeError: bad token\x1b[0m' },
    cutA: { stdoutPreview: '0000000000\n…[truncated]…\nError: Command failed with exit code 2', diagnostic: tsc },
    cutB: { stdoutPreview: '1111111111\n…[truncated]…\nError: process exited with status 2', diagnostic: tsc },
    noise: { stdoutPreview: 'expected true to be false', diagnostic: 'npm error code ELIFECYCLE' },
  };
  const sigClaims = Object.keys(receipts).map(id => { store.putProbe({ id: `P-${id}`, command: `false # ${id}` }); return store.putClaim({ id, scope: [`packages/${id}`], requiredProbeIds: [`P-${id}`] }); });
  const sigRes = await buildFailureMatrix({ store, repoDir, baseSha, claims: sigClaims, evaluateProbeFn: async ({ probe }) => ({ receipt: { passed: false, exitCode: 1, ...receipts[probe.id.slice(2)] } }) });
  const sig = id => sigRes.matrix[id][`P-${id}`].signature;
  const sigCluster = Object.fromEntries(sigRes.clusters.flatMap(c => c.claimIds.map(id => [id, c.clusterId])));
  assert.equal(sig('frameA'), 'expected 1 to equal 2 at assertEqual (<checkout>/src/a.js:#)');
  assert.equal(sigCluster.frameA, sigCluster.frameB);
  assert.equal(sig('colour'), 'TypeError: bad token at auth (<checkout>/src/auth.js:#)');
  assert.equal(sig('cutA'), "src/shared.ts(#): error TS2339: Property 'x' does not exist");
  assert.equal(sigCluster.cutA, sigCluster.cutB);
  assert.equal(sig('noise'), 'expected true to be false');

  const fx2 = kernel(t, { 'src/auth.js': 'export const auth = () => null;\n' });
  const s2 = fx2.store;
  const hidden = m => crash(`oracle expects ${m}`, 'src/auth.js');
  s2.putProbe({ id: 'H-1', command: `${hidden('SECRET-MARKER-9f3')} # one`, holdout: true });
  s2.putProbe({ id: 'H-2', command: `${hidden('SECRET-MARKER-9f3')} # two`, holdout: true });
  s2.putProbe({ id: 'H-3', command: hidden('OTHER-MARKER-71c'), holdout: true });
  s2.putProbe({ id: 'H-SLOW', command: 'echo SLOW-MARKER-e20 >&2; sleep 30', holdout: true, timeoutMs: 300 });
  s2.putProbe({ id: 'V-1', command: crash('visible failure', 'src/auth.js') });
  const claims = [
    s2.putClaim({ id: 'one', scope: ['src/one'], requiredProbeIds: ['H-1'] }),
    s2.putClaim({ id: 'two', scope: ['src/two'], requiredProbeIds: ['H-2'] }),
    s2.putClaim({ id: 'three', scope: ['src/three'], requiredProbeIds: ['H-3'] }),
    s2.putClaim({ id: 'slow', scope: ['src/slow'], requiredProbeIds: ['H-SLOW'] }),
    s2.putClaim({ id: 'mixed', scope: ['src/mixed'], requiredProbeIds: ['V-1', 'H-1'] }),
  ];
  const leaked = [];
  const res = await buildFailureMatrix({
    store: s2, repoDir: fx2.repoDir, baseSha: fx2.baseSha, claims, jobs: 4,
    evaluateProbeFn: async args => { const out = await evaluateProbe(args); leaked.push(`${out.receipt.diagnostic}\n${out.receipt.stderrPreview}`); return out; },
  });
  assert.match(leaked.join('\n'), /SECRET-MARKER-9f3[\s\S]*OTHER-MARKER-71c|OTHER-MARKER-71c[\s\S]*SECRET-MARKER-9f3/);
  assert.doesNotMatch(JSON.stringify(res), /SECRET-MARKER|OTHER-MARKER|SLOW-MARKER|oracle expects/);
  for (const [cid, pid] of [['one', 'H-1'], ['two', 'H-2'], ['three', 'H-3'], ['mixed', 'H-1']]) {
    assert.deepEqual(res.matrix[cid][pid], { passed: false, signature: 'holdout failed', unknown: false });
  }
  assert.deepEqual(res.matrix.slow['H-SLOW'], { passed: false, signature: 'unknown', unknown: true });
  assert.match(res.matrix.mixed['V-1'].signature, /^Error: visible failure at check \(<checkout>\/src\/auth\.js:#\)$/);
  const clusterOf = Object.fromEntries(res.clusters.flatMap(c => c.claimIds.map(id => [id, c])));
  assert.equal(clusterOf.one, clusterOf.two);
  assert.notEqual(clusterOf.one, clusterOf.three);
  assert.notEqual(clusterOf.one, clusterOf.mixed);
  assert.deepEqual(res.unknownClaimIds, ['slow']);
  for (const c of res.clusters) assert.match(`${c.clusterId} ${c.signature}`, /^rc-([0-9a-f]{64}) \1$/);
  assert.deepEqual(['one', 'two', 'three'].map(id => [s2.getClaim(id).lastFailureSummary, s2.getClaim(id).lastWitnessPath]), [['Holdout failed', null], ['Holdout failed', null], ['Holdout failed', null]]);
  assert.doesNotMatch(fs.readFileSync(s2.eventsPath, 'utf8'), /SECRET-MARKER|OTHER-MARKER|SLOW-MARKER/);
  for (const id of ['one', 'mixed']) assert.doesNotMatch(compileContextPack({ store: s2, repoDir: fx2.repoDir, claim: s2.getClaim(id), role: 'builder', baseSha: fx2.baseSha }).fullPrompt, /SECRET-MARKER|oracle expects|H-1/);
});
