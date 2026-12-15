import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { computeEvidenceKey, normalizeClaim, normalizeProbe, sha256 } from '../src/schema.mjs';
import { openStore } from '../src/store.mjs';
import { adjudicateChallenge, evaluateClaimProbes, evaluateProbe } from '../src/probe.mjs';
import { buildFailureMatrix, checkClaimSatisfied, sweepCollateralFixes } from '../src/cluster.mjs';

const bin = path.resolve('bin/self-loop');

function fixture(t, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-v31-'));
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(repoDir);
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: 'pipe' }).trim();
  const write = (rel, value) => {
    const file = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
  };
  const commit = changes => {
    for (const [file, value] of Object.entries(changes)) write(file, value);
    git('add', '-A');
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  const cli = (args, status = 0) => {
    const r = spawnSync(bin, [...args, '--json'], { cwd: repoDir, encoding: 'utf8' });
    assert.equal(r.status, status, [args.join(' '), r.stderr, r.stdout].join('\n'));
    return JSON.parse(r.stdout);
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'fixture');
  git('config', 'user.email', 'fixture@local');
  git('config', 'commit.gpgsign', 'false');
  const base = commit({ '.gitignore': '.warp/\nnode_modules/\n.venv/\n', value: 'base\n', ...files });
  const store = openStore(path.join(repoDir, '.warp'));
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const candidate = changes => {
    git('switch', '--detach', base);
    const sha = commit(changes);
    git('switch', 'main');
    return sha;
  };
  const observe = (probe, extra) => evaluateProbe({ store, repoDir, commitSha: base, probe, ...extra });
  return { root, repoDir, store, git, cli, base, write, commit, candidate, observe };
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
  const { store, root, git, base } = fixture(t);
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
  const { observe, write } = fixture(t, {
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
    // v3.3: a node_modules root is a real directory of links, never one symlink into the host tree.
    const linked = dir === '.venv' ? 'test -L ' + dir : 'test -d ' + dir + ' && test ! -L ' + dir;
    assert.equal((await observe({ id: dir, command: linked + ' && test -f ' + dir + '/flag' })).receipt.passed, true);
  }
  assert.equal((await observe(probe)).cacheHit, true);
  write('node_modules/new-package/main', 'new');
  assert.equal((await observe(probe)).cacheHit, false);
});

test('receipt keeps bounded dual-stream head and tail, scrubbed before preview truncation', async t => {
  const { observe, store } = fixture(t);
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
  const { store, repoDir, base } = fixture(t);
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
  const { root, store, repoDir, base } = fixture(t);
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
  const { store, repoDir, base, commit } = fixture(t);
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
  const { store, repoDir, base } = fixture(t);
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
  const { store, cli, write } = fixture(t);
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
  const { repoDir, root, cli, write, git, store, base } = fixture(t, { gone: 'yes' });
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
  const { cli, repoDir, write, base } = fixture(t, { 'lib.mjs': 'export const valid = x => x >= 2;\n' });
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
  const { cli, store, git, commit, base } = fixture(t);
  cli(['init']);
  cli(['fix', '--id', 'other', '--probe', 'true']);
  cli(['fix', '--id', 'first', '--probe', 'test -f value']);
  const first = commit({ value: 'first' });
  assert.deepEqual(cli(['admit', '--claim', 'first', '--commit', first, '--base', base, '--solo', '--allow-green-base']).collateralSaved, []);
  assert.equal(store.getClaim('other').state, 'OPEN');
  cli(['promote']);
  cli(['fix', '--id', 'second', '--probe', 'grep -qx second value']);
  const second = commit({ value: 'second' });
  const adm = cli(['admit', '--claim', 'second', '--commit', second, '--base', first, '--sweep', '--solo']);
  assert.equal(adm.newCandidateHead, git('rev-parse', 'HEAD'));
  assert.deepEqual(adm.collateralSaved, ['other']);
  assert.equal(store.getClaim('other').state, 'PROVEN');
});

test('write conflicts re-arm without repair cost and disjoint merges still undergo verification', t => {
  const { cli, store, base, candidate } = fixture(t);
  cli(['init']);
  const trunk = candidate({ value: 'trunk' });
  const conflict = candidate({ value: 'different' });
  const disjoint = candidate({ other: 'new' });
  for (const [id, command] of [['trunk', 'true'], ['conflict', 'true'], ['bad', 'grep -qx base value || { echo regression >&2; exit 1; }']]) {
    cli(['fix', '--id', id, '--probe', command]);
  }
  const admit = (id, sha, code) => cli(['admit', '--claim', id, '--base', base, '--commit', sha, '--allow-green-base'], code);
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
  const { cli, root, store, candidate, git, base } = fixture(t);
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
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), [...states, 'global'].map(s => s + ' ' + tip));
  for (const id of states) {
    const probe = store.getProbe(id);
    store.putProbe({ ...probe, command: 'false' });
    assert.equal(cli([...promote, verify], 1).advancedTo, null);
    store.putProbe(probe);
  }
  assert.equal(cli([...promote, verify]).advancedTo, tip);
  assert.equal(git('rev-parse', 'release'), tip);
  assert.equal(store.getClaim('PROVEN').state, 'LANDED');
});

test('checked-out publication defers overlapping edits and preserves disjoint staged changes on fast-forward', t => {
  const { cli, store, repoDir, git, write, candidate, base } = fixture(t, { other: 'old' });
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
  const { cli, store, git, candidate, repoDir, base } = fixture(t);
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
  const { cli, git, store, candidate, base } = fixture(t);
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
