import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { certifyStanding, createCertificationSession, evaluateClaimProbes } from '../src/probe.mjs';
import { cleanGitEnv } from '../src/schema.mjs';
import { openStore } from '../src/store.mjs';
import { advanceVerifiedTrain } from '../src/train.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-throughput-'));
  const repoDir = path.join(root, 'repo');
  const store = openStore(path.join(root, 'state'));
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(repoDir);
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, env: cleanGitEnv(), encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Kernel');
  git('config', 'user.email', 'kernel@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  function commit(file, data = file) {
    fs.mkdirSync(path.dirname(path.join(repoDir, file)), { recursive: true });
    fs.writeFileSync(path.join(repoDir, file), data);
    git('add', file);
    git('commit', '-qm', file);
    return git('rev-parse', 'HEAD');
  }
  const commitSha = commit('pkg-a/value', 'clean');
  store.setVerifiedHead(commitSha, null);
  const certify = options => certifyStanding({ store, repoDir, commitSha, ...options });
  return { store, repoDir, root, git, commit, commitSha, certify };
}

function configureSetup({ store, root }) {
  const setup = {
    id: 'build', reads: ['pkg-a'], outputs: ['artifact'],
    command: `echo build >> "${root}/builds"; test ! -e "${root}/broken" || exit 2;
      test ! -e pkg-b && cp pkg-a/value artifact`,
  };
  fs.writeFileSync(path.join(store.rootDir, 'config.json'), JSON.stringify({ probe: { setup: [setup] } }));
}

for (const isolationMode of ['bisect', 'ddmin']) {
  test(`${isolationMode} promotion builds once and runs only changed closures through the survivor check`, async t => {
    const fx = fixture(t);
    const { store, repoDir, root, commit, certify } = fx;
    configureSetup(fx);
    const pendingChanges = [];
    let baseCommit = fx.commitSha;
    for (const id of ['1', '2', '3', '4']) {
      const headCommit = commit((Number(id) <= 2 ? 'pkg-b/' : 'docs/') + id);
      const claimId = store.putClaim({ id: 'change-' + id, state: 'PROVEN', requiredProbeIds: [] }).id;
      pendingChanges.push({ id, claimId, baseCommit, headCommit });
      baseCommit = headCommit;
    }
    fs.writeFileSync(path.join(repoDir, 'pkg-a/value'), 'dirty');
    store.putProbe({ id: 'a', reads: ['pkg-a'], command: `echo a >> "${root}/a"; test "$(cat artifact)" = clean` });
    store.putProbe({ id: 'b', reads: ['pkg-b'], command: `echo b >> "${root}/b"; test ! -e pkg-b/2` });
    const claims = [{ id: 'standing', requiredProbeIds: ['a', 'b'] }];
    const session = createCertificationSession();
    const trials = [];
    const promotion = await advanceVerifiedTrain({
      store, repoDir, pendingChanges, isolationMode,
      batchVerifierFn: async (batch, commitSha, context) => {
        const includedChangeIds = batch.length === pendingChanges.length ? null : batch.map(change => change.id);
        const result = await certify({ session, claims, pendingChanges, commitSha, includedChangeIds, ...context });
        trials.push(result);
        return result;
      },
    });
    assert.deepEqual(promotion.promotedIds, ['1', '3', '4']);
    const runs = isolationMode === 'bisect' ? [2, 0, 1, 0] : [2, 0, 1, 1, 0];
    assert.deepEqual(trials.map(r => r.probeRuns), runs);
    assert.deepEqual(trials.map(r => r.sessionCacheHits), runs.map(n => 2 - n));
    assert.equal(fs.readFileSync(path.join(root, 'builds'), 'utf8'), 'build\n');
    assert.equal(fs.readFileSync(path.join(root, 'a'), 'utf8'), 'a\n');
    assert.equal(fs.readFileSync(path.join(root, 'b'), 'utf8'), 'b\n'.repeat(trials.length - 2));
    for (const result of trials) {
      assert.equal(result.receiptsByClaim.standing[0].id, trials[0].receiptsByClaim.standing[0].id);
      assert.ok(result.durationMs > 0 && Number.isFinite(result.durationMs));
      assert.equal(result.probesPerSec, result.probeRuns * 1000 / result.durationMs);
    }
    assert.deepEqual(session.stats, {
      trials: runs.length, probeRuns: runs.length - 1, sessionCacheHits: runs.length + 1, setupsBuilt: 1,
      totalDurationMs: trials.reduce((total, r) => total + r.durationMs, 0),
    });
    assert.equal(session.verifiedEvidence.size, session.stats.probeRuns);
    assert.equal(session.inflightEvidence.size, 0);
  });
}

test('each promotion cold-checks the producer, including when a prior green receipt exists', async t => {
  const fx = fixture(t);
  const { store, root, certify, commit } = fx;
  configureSetup(fx);
  store.putProbe({ id: 'consumer', reads: ['pkg-a'], command: 'test -s artifact' });
  const claims = [{ id: 'claim', requiredProbeIds: ['consumer'] }];
  const session = createCertificationSession();
  assert.equal((await certify({ claims, session })).verdict, 'PASS');
  const next = createCertificationSession();
  assert.notEqual(next.id, session.id);
  fs.writeFileSync(path.join(root, 'broken'), '');
  const red = await certify({ claims, session: next, forceRun: false });
  assert.equal(red.verdict, 'FAIL');
  assert.equal(red.receiptsByClaim.claim[0].setupFailed, true);
  assert.equal(red.sessionCacheHits, 0);
  assert.equal(fs.readFileSync(path.join(root, 'builds'), 'utf8'), 'build\nbuild\n');
  fs.unlinkSync(path.join(root, 'broken'));
  const commitSha = commit('pkg-a/value', 'changed');
  assert.equal((await certify({ claims, session, commitSha })).verdict, 'PASS');
  assert.equal(session.stats.setupsBuilt, 2);
});

test('private subscribers run separately, impure and global checks never carry forward', async t => {
  const { store, certify } = fixture(t);
  store.putProbe({ id: 'private', command: 'true' });
  store.putProbe({ id: 'impure', pure: false, shareable: true, command: 'true' });
  const claims = ['one', 'two'].map(id => ({ id, requiredProbeIds: ['private', 'impure'] }));
  const session = createCertificationSession();
  const run = () => certify({ session, claims, verifyCmd: 'true', jobs: 1 });
  const first = await run();
  const second = await run();
  assert.deepEqual([first.probeRuns, second.probeRuns, second.sessionCacheHits], [4, 3, 1]);
  for (const { receiptsByClaim: { one, two } } of [first, second]) {
    assert.notEqual(one[0].id, two[0].id);
    assert.equal(one[1].id, two[1].id);
  }
  assert.notEqual(first.globalReceipt.id, second.globalReceipt.id);
  assert.notEqual(first.receiptsByClaim.one[1].id, second.receiptsByClaim.one[1].id);
  assert.equal(session.verifiedEvidence.size, 1);
});

test('shareable flights coalesce across concurrent trials and a new session ignores stored evidence', async t => {
  const { store, certify, root } = fixture(t);
  store.putProbe({ id: 'shared', shareable: true, command: `echo x >> "${root}/runs"; sleep 0.1` });
  const claims = [{ id: 'claim', requiredProbeIds: ['shared'] }];
  const session = createCertificationSession();
  const run = session => certify({ session, claims, forceRun: false });
  const [a, b] = await Promise.all([run(session), run(session)]);
  assert.equal(a.receiptsByClaim.claim[0].id, b.receiptsByClaim.claim[0].id);
  assert.equal(session.stats.probeRuns, 1);
  assert.equal(session.stats.sessionCacheHits, 1);
  assert.equal(session.inflightEvidence.size, 0);
  assert.equal((await run(createCertificationSession())).probeRuns, 1);
  assert.equal(fs.readFileSync(path.join(root, 'runs'), 'utf8'), 'x\nx\n');
});

test('a batch isolates writes to tracked files and Git refs and refreshes tags on the next call', async t => {
  const { store, repoDir, git, commitSha, root } = fixture(t);
  git('tag', 'v1');
  const trace = path.join(root, 'trace');
  const previous = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  t.after(() => {
    if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previous;
  });
  const gitRefs = ['refs/tags/*'];
  store.putProbe({ id: 'writer', gitRefs, command: 'echo dirty > pkg-a/value && git add . && git tag private' });
  store.putProbe({ id: 'reader', gitRefs, command: 'git diff --quiet HEAD && git tag' });
  const claim = { requiredProbeIds: ['writer', 'reader'] };
  const run = () => evaluateClaimProbes({ store, repoDir, commitSha, claim, jobs: 1 });
  const first = await run();
  assert.equal(first.verdict, 'PASS');
  assert.equal(first.receipts[1].stdoutPreview, 'v1');
  const starts = fs.readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse).filter(event => event.event === 'start');
  for (const arg of ['for-each-ref', 'read-tree', 'ls-tree', commitSha + '^{commit}']) {
    assert.equal(starts.filter(event => event.argv.includes(arg)).length, 1, arg);
  }
  git('tag', 'v2');
  const second = await run();
  assert.equal(second.cacheHits, 0);
  assert.equal(second.receipts[1].stdoutPreview, 'v1\nv2');
});

test('dependency drift at the same SHA blocks session hits and UNKNOWN is retried', async t => {
  const { store, repoDir, commit, certify } = fixture(t);
  const commitSha = commit('yarn.lock', 'installed');
  const lock = path.join(repoDir, 'yarn.lock');
  fs.mkdirSync(path.join(repoDir, 'node_modules'));
  store.putProbe({ id: 'check', command: 'true' });
  const claims = [{ id: 'standing', requiredProbeIds: ['check'] }];
  const session = createCertificationSession();
  const run = () => certify({ session, claims, commitSha });
  assert.equal((await run()).verdict, 'PASS');
  fs.writeFileSync(lock, 'different version');
  assert.equal((await run()).verdict, 'UNKNOWN');
  const next = createCertificationSession();
  assert.equal((await certify({ session: next, claims, commitSha })).verdict, 'UNKNOWN');
  assert.equal(next.verifiedEvidence.size, 0);
  fs.writeFileSync(lock, 'installed');
  const retry = await certify({ session: next, claims, commitSha });
  assert.equal(retry.verdict, 'PASS');
  assert.equal(retry.probeRuns, 1);
});
