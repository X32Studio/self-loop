import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { certifyStanding, evaluateClaimProbes, evaluateProbe } from '../src/probe.mjs';
import { cleanGitEnv, normalizeSetup } from '../src/schema.mjs';
import { openStore } from '../src/store.mjs';

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-track1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t) {
  const dir = scratch(t);
  const repoDir = path.join(dir, 'repo');
  const store = openStore(path.join(dir, 'state'));
  t.after(() => store.close());
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', env: cleanGitEnv() }).trim();
  const write = (file, data) => {
    fs.mkdirSync(path.dirname(path.join(repoDir, file)), { recursive: true });
    fs.writeFileSync(path.join(repoDir, file), data);
  };
  write('src/value', 'clean');
  write('other', 'outside projection');
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('add', '.');
  git('commit', '-qm', 'base');
  const options = { repoDir, store, commitSha: git('rev-parse', 'HEAD') };
  const setup = step => fs.writeFileSync(path.join(store.rootDir, 'config.json'),
    JSON.stringify({ probe: { setup: [{ id: 'build', reads: ['src'], ...step }] } }));
  const observe = (probe, extra) => evaluateProbe({ ...options, probe, ...extra });
  return { dir, git, write, options, store, setup, observe };
}

test('certification rebuilds once per trial across ordinary runs, parallel claims and global verification', async t => {
  const { options, dir, write, store, setup, observe } = fixture(t);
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
  const { options, store } = fixture(t);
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
  const { setup, observe, store } = fixture(t);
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
  const { setup, observe, options, dir } = fixture(t);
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
  const { options, write, observe } = fixture(t);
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
  const { git, dir, options, observe } = fixture(t);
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
  const { git, observe } = fixture(t);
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
  const { store, options, observe, dir } = fixture(t);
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

test('20,000 evidence keys on a fixed head stay bounded across short-lived handles and keep the newest comparator', t => {
  const dir = scratch(t);
  let store = openStore(dir);
  const reader = new DatabaseSync(store.dbPath, { readOnly: true });
  t.after(() => { reader.close(); store.close(); });
  const count = reader.prepare('SELECT COUNT(*) AS n FROM receipts');
  store.setCandidateHead('fixed', null);
  store.setVerifiedHead('fixed', null);
  store.putProbe({ id: 'probe', command: 'true', flaky: true });
  let peak = 0;
  for (let start = 1; start <= 20_000; start += 5) {
    // Include all five uncommitted inserts in the upper bound, even on sweep boundaries.
    peak = Math.max(peak, count.get().n + 5);
    store.tx(() => {
      for (let i = start; i < start + 5; i++) store.mintAndStoreReceipt({
        id: 'r' + i, commitSha: 'fixed', probeId: 'probe', evidenceKey: 'env' + i,
        exitCode: i === 7 || i === 105 ? 1 : 0, timedOut: i === 19_999,
      });
    });
    if ((start + 4) % 25 === 0) { store.close(); store = openStore(dir); }
  }
  assert.ok(peak <= 64, `peak ${peak}`);
  store.compact();
  assert.ok(count.get().n <= 8);
  assert.equal(store.getCachedReceipt('env7'), null);
  assert.equal(store.getCachedReceipt('env105').verdict, 'FAIL');
  assert.equal(store.getCachedReceipt('env20000').verdict, 'PASS');
});
