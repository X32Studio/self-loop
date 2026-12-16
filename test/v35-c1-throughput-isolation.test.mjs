// Self-Loop v3.5 · C1 (Quantity 1, verification throughput): the lockfile epoch floor, witness-scoped
// red-set isolation with the adjacent-pair prior, probe tiers, failure streaming and the one L0 tree diff.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  certifyStanding, createCertificationSession, defaultLockfileSetup, detectLockfileEpochFloor,
} from '../src/probe.mjs';
import { collectChangedFiles } from '../src/runners.mjs';
import {
  PROBE_TIERS, cleanGitEnv, collectCommitChangedPaths, computeEvidenceKey, normalizeClaim, normalizeProbe,
} from '../src/schema.mjs';
import { openStore } from '../src/store.mjs';
import { admitToCandidateTrain, advanceVerifiedTrain, settleProvisionalClaims } from '../src/train.mjs';

const FAILURE_KEYS = ['claimId', 'probeId', 'verdict', 'diagnostic', 'summary', 'witnessPath', 'durationMs'];
const POISON = { 'poison.txt': 'x\n' };

// An npm lock: `esbuild` is the third-party install, `own` the repository's own version.
const lock = (esbuild, own = '1.0.0') => JSON.stringify({
  name: 'app', version: own, lockfileVersion: 3,
  packages: {
    '': { name: 'app', version: own },
    'node_modules/esbuild': { version: esbuild, resolved: `https://registry.npmjs.org/esbuild/-/esbuild-${esbuild}.tgz`, integrity: 'sha512-' + esbuild },
  },
}, null, 2) + '\n';
const BUMP = { 'package-lock.json': lock('0.25.0') };

function fixture(t, files = { 'README.md': 'base\n' }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-c1-'));
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(repoDir);
  const store = openStore(path.join(root, 'state'));
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, env: cleanGitEnv(), encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Kernel');
  git('config', 'user.email', 'kernel@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  function commit(updates, message = 'change') {
    for (const [file, body] of Object.entries(updates)) {
      const target = path.join(repoDir, file);
      if (body === null) fs.rmSync(target);
      else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, body);
      }
    }
    git('add', '-A');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  }
  const baseSha = commit({ '.gitignore': 'node_modules\n.venv\n', ...files }, 'base');
  store.setVerifiedHead(baseSha, null);
  store.setCandidateHead(baseSha, null);

  // The install a developer made in the working tree: what the kernel links into a clean checkout.
  const hostInstall = (dir = 'node_modules') => fs.mkdirSync(path.join(repoDir, dir, 'esbuild'), { recursive: true });

  // One stacked change per delta, admitted through the journal. Each proves its own claim with a
  // probe on the file it adds, so a full certification grows with the train.
  const pendingChanges = [];
  async function stack(deltas) {
    for (const delta of deltas) {
      const id = 'c' + (pendingChanges.length + 1);
      const own = `own/${id}.txt`;
      const baseCommit = store.getFrontier().candidateHead;
      const headCommit = commit({ [own]: id + '\n', ...delta }, id);
      store.putProbe({ id: 'own-' + id, command: `test -f ${own}`, reads: [own] });
      store.putClaim({ id: 'cl-' + id, state: 'PROVEN', requiredProbeIds: ['own-' + id] });
      const change = store.putChange({ id, claimId: 'cl-' + id, baseCommit, headCommit });
      assert.equal((await admitToCandidateTrain({ store, repoDir, change, recordJournal: true })).admitted, true);
      pendingChanges.push(change);
    }
    return pendingChanges;
  }
  const journal = () => store.listAdmissions({ unpromotedOnly: true }).map(row => ({ sha: row.integratedSha, parentSha: row.parentSha }));

  // A kernel-backed verifier: one session per promotion, and the red set the train hands to a prefix.
  function promote(options = {}) {
    const session = createCertificationSession();
    const trials = [];
    const promotion = advanceVerifiedTrain({
      store, repoDir, pendingChanges, isolationMode: 'bisect', syncCandidate: true, ...options,
      batchVerifierFn: async (batch, commitSha, context) => {
        const result = await certifyStanding({
          session, store, repoDir, commitSha, pendingChanges, includedChangeIds: batch.map(change => change.id),
          preferClaimIds: context.preferClaimIds, failFast: context.failFast, onlyClaimIds: context.onlyClaimIds,
        });
        trials.push({ phase: context.phase, sha: commitSha, size: batch.length, context, result });
        return result;
      },
    });
    return promotion.then(result => ({ result, trials, session }));
  }
  const standing = (id, probes) => {
    for (const probe of probes) store.putProbe(probe);
    return store.putClaim({ id, state: 'LANDED', requiredProbeIds: probes.map(probe => probe.id) });
  };
  const snapshot = () => ({
    frontier: store.getFrontier(),
    admissions: store.listAdmissions(),
    claims: store.listClaims().map(claim => [claim.id, claim.state, claim.repairBudgetRemaining]),
  });
  const certify = options => certifyStanding({ store, repoDir, commitSha: baseSha, ...options });
  return { root, repoDir, store, git, commit, baseSha, hostInstall, pendingChanges, stack, journal, promote, standing, snapshot, certify };
}

const ids = changes => changes.map(change => change.id);

// ---------------------------------------------------------------------------------------------
// (a) + (b) · lockfile epoch floor
// ---------------------------------------------------------------------------------------------

test('a mid-batch lockfile bump bounds the search: every healthy change lands and the later regression is convicted without entering the old epoch', async t => {
  const fx = fixture(t, { 'package-lock.json': lock('0.24.0') });
  const { store, repoDir, git } = fx;
  fx.hostInstall();
  // No declared reads: the whole tree is this probe's closure, so nothing singles out a suspect.
  fx.standing('GUARD', [{ id: 'guard', command: 'test ! -e poison.txt' }]);
  // c6 bumps esbuild (k = 6), c7 is the regression (j = 7 > k), c8 is healthy.
  const pending = await fx.stack([{}, {}, {}, {}, {}, BUMP, POISON, {}]);
  assert.deepEqual(detectLockfileEpochFloor(repoDir, fx.journal()),
    { floorIndex: 6, lockfiles: ['package-lock.json'], hostMatchedAtTip: true, owned: false });

  // Without the floor the first halving lands in the old epoch: the linked install is not evidence
  // there, the kernel answers UNKNOWN and the whole train is blocked on infrastructure.
  const before = fx.snapshot();
  const blind = await fx.promote({ epochFloor: 0 });
  assert.deepEqual([blind.result.advancedTo, blind.result.infraBlocked], [null, true]);
  assert.deepEqual(blind.result.conflicts, [{ changeIds: [], reason: 'verification-unknown' }]);
  assert.deepEqual(blind.trials.map(trial => [trial.phase, trial.size, trial.result.verdict]), [['tip', 8, 'FAIL'], ['prefix', 4, 'UNKNOWN']]);
  assert.match(blind.trials[1].result.failures[0].summary, /dependency drift: package-lock\.json/);
  assert.deepEqual(fx.snapshot(), before);

  const { result, trials } = await fx.promote();
  assert.deepEqual(trials.map(trial => [trial.phase, trial.size, trial.result.verdict]),
    [['tip', 8, 'FAIL'], ['prefix', 6, 'PASS'], ['prefix', 7, 'FAIL'], ['tip', 7, 'PASS']]);
  assert.ok(trials.every(trial => trial.result.unknownClaimIds.length === 0), 'no trial met the dependency-drift UNKNOWN');
  assert.deepEqual(result.conflicts, [{ changeIds: ['c7'], reason: 'verification-failed' }]);
  assert.deepEqual(result.promotedIds, ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c8']);
  assert.equal(result.promotedIds.length, pending.length - 1);
  assert.deepEqual([result.infraBlocked, result.lockfileEpochBlocked, result.tipFailures], [undefined, undefined, undefined]);
  assert.deepEqual([store.getClaim('cl-c7').state, store.getClaim('cl-c7').repairBudgetRemaining], ['REPAIR', 0]);
  assert.ok(result.promotedIds.every(id => store.getClaim('cl-' + id).state === 'LANDED'));
  assert.equal(store.getFrontier().verifiedHead, result.advancedTo);
  assert.equal(git('show', result.advancedTo + ':package-lock.json'), lock('0.25.0').trim());
  assert.equal(git('ls-tree', '-r', '--name-only', result.advancedTo).split('\n').includes('poison.txt'), false);
});

for (const [name, deltas, floor, prefixRuns] of [
  ['a regression older than the bump', [{}, POISON, BUMP, {}], 3, 1],
  ['the bump itself', [{}, {}, { ...BUMP, ...POISON }, {}], 3, 1],
  ['a bump that is the tip', [{}, POISON, BUMP], 3, 0],
]) {
  test(`${name} blocks the train on the lockfile epoch: environment-drift suspects, no verdict and no budget spent`, async t => {
    const fx = fixture(t, { 'package-lock.json': lock('0.24.0') });
    fx.hostInstall();
    fx.standing('GUARD', [{ id: 'guard', command: 'test ! -e poison.txt' }]);
    const pending = await fx.stack(deltas);
    const before = fx.snapshot();
    const { result, trials } = await fx.promote();
    assert.deepEqual(result, {
      advancedTo: null, infraBlocked: true, lockfileEpochBlocked: true, epochFloorIndex: floor,
      promotedIds: [], quarantinedIds: [], deferredRebaseIds: [],
      tipFailures: trials[0].result.failures,
      conflicts: [{ changeIds: ids(pending).slice(0, floor), reason: 'environment-drift' }],
    });
    assert.deepEqual(result.tipFailures.map(failure => [failure.claimId, failure.probeId, failure.verdict]), [['GUARD', 'guard', 'FAIL']]);
    // The floor itself is the only prefix that was asked, and nothing below it ever ran.
    assert.deepEqual(trials.slice(1).map(trial => [trial.phase, trial.size]), Array(prefixRuns).fill(['prefix', floor]));
    assert.ok(trials.every(trial => trial.result.verdict === 'FAIL'));
    assert.deepEqual(fx.snapshot(), before);
    assert.ok(before.claims.filter(([id]) => id.startsWith('cl-')).every(([, state, budget]) => state === 'PROVEN' && budget === 1));
  });
}

test('an UNKNOWN floor is the same block, and a setup that owns the install removes the floor altogether', async t => {
  const fx = fixture(t, { 'package-lock.json': lock('0.24.0') });
  const { store, repoDir } = fx;
  fx.hostInstall();
  fx.standing('GUARD', [{ id: 'guard', command: 'test ! -e poison.txt' }]);
  const pending = await fx.stack([POISON, {}, BUMP, {}]);
  const before = fx.snapshot();

  const phases = [];
  const unknown = await advanceVerifiedTrain({
    store, repoDir, pendingChanges: pending, isolationMode: 'bisect', syncCandidate: true, epochFloor: 2,
    batchVerifierFn: async (batch, sha, context) => {
      phases.push([context.phase, batch.length]);
      return context.phase === 'tip' ? { passed: false, failedClaimIds: ['GUARD'] } : { verdict: 'UNKNOWN', unknownClaimIds: ['GUARD'] };
    },
  });
  assert.deepEqual(phases, [['tip', 4], ['prefix', 2]]);
  assert.deepEqual(unknown, {
    advancedTo: null, infraBlocked: true, lockfileEpochBlocked: true, epochFloorIndex: 2,
    promotedIds: [], quarantinedIds: [], deferredRebaseIds: [], tipFailures: [],
    conflicts: [{ changeIds: ['c1', 'c2'], reason: 'environment-drift' }],
  });
  assert.deepEqual(fx.snapshot(), before);

  // The same train once a setup builds node_modules per commit: nothing is linked from the host, no
  // prefix can drift, and the regression that is older than the bump is convicted like any other.
  const deps = defaultLockfileSetup(repoDir);
  assert.deepEqual(deps, { id: 'deps', cmd: 'npm ci --prefer-offline --no-audit --no-fund', reads: ['package-lock.json', 'package.json'], owns: ['node_modules'] });
  const setup = { id: deps.id, command: 'mkdir -p node_modules/esbuild && cp package-lock.json node_modules/esbuild/', reads: deps.reads, outputs: deps.owns };
  fs.writeFileSync(path.join(store.rootDir, 'config.json'), JSON.stringify({ probe: { setup: [setup] } }));
  assert.deepEqual(detectLockfileEpochFloor(repoDir, fx.journal(), { ownedRoots: deps.owns }),
    { floorIndex: 0, lockfiles: [], hostMatchedAtTip: true, owned: true });
  const { result, trials, session } = await fx.promote();
  assert.deepEqual(result.conflicts, [{ changeIds: ['c1'], reason: 'verification-failed' }]);
  assert.deepEqual(result.promotedIds, ['c2', 'c3', 'c4']);
  assert.equal(result.lockfileEpochBlocked, undefined);
  assert.ok(trials.every(trial => trial.result.verdict !== 'UNKNOWN'));
  assert.equal(session.stats.setupsBuilt, 2, 'one install per lockfile');
});

test('detectLockfileEpochFloor reads Git objects against the host install and follows the kernel drift rule', async t => {
  const fx = fixture(t, { 'package-lock.json': lock('0.24.0'), 'uv.lock': 'requests==1\n' });
  const { repoDir, commit, git } = fx;
  const base = fx.baseSha;
  const shas = [
    commit({ 'a.txt': 'a\n' }),
    commit({ 'package-lock.json': lock('0.24.0', '1.0.1') }), // the repository's own version: the same install
    commit({ 'package-lock.json': lock('0.25.0', '1.0.1') }), // a third-party bump: a new epoch
    commit({ 'b.txt': 'b\n' }),
    commit({ 'package-lock.json': lock('0.25.0', '1.0.2') }), // released again inside that epoch
  ];
  const none = { floorIndex: 0, lockfiles: [], hostMatchedAtTip: true, owned: false };
  // No install on the host: nothing is linked, so nothing can drift.
  assert.deepEqual(detectLockfileEpochFloor(repoDir, shas), none);
  assert.deepEqual(detectLockfileEpochFloor(repoDir, []), none);

  fx.hostInstall();
  const found = { floorIndex: 3, lockfiles: ['package-lock.json'], hostMatchedAtTip: true, owned: false };
  assert.deepEqual(detectLockfileEpochFloor(repoDir, shas), found);
  const rows = shas.map((sha, i) => ({ sha, parentSha: i ? shas[i - 1] : base, change: { id: 'c' + i } }));
  assert.deepEqual(detectLockfileEpochFloor(repoDir, rows), found);
  // A suffix that begins inside the epoch: only its base differs (k = 1), or nothing does (k = 0).
  assert.equal(detectLockfileEpochFloor(repoDir, shas.slice(2)).floorIndex, 1);
  assert.equal(detectLockfileEpochFloor(repoDir, [{ sha: shas[3], parentSha: shas[1] }]).floorIndex, 1);
  assert.equal(detectLockfileEpochFloor(repoDir, shas.slice(3)).floorIndex, 0);
  // Nothing was checked out and the working tree was not touched.
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('rev-parse', 'HEAD'), shas[4]);

  // The owned install is not compared; a stale host install vouches for no prefix.
  assert.deepEqual(detectLockfileEpochFloor(repoDir, shas, { ownedRoots: ['./node_modules/'] }), { ...none, owned: true });
  fs.writeFileSync(path.join(repoDir, 'package-lock.json'), lock('0.24.0'));
  assert.deepEqual(detectLockfileEpochFloor(repoDir, shas), { ...found, floorIndex: 0, hostMatchedAtTip: false });
  git('checkout', '-q', '--', 'package-lock.json');

  // uv.lock is bound to .venv, and each lockfile to its own install.
  const uv = commit({ 'uv.lock': 'requests==2\n' });
  assert.deepEqual(detectLockfileEpochFloor(repoDir, [...shas, uv]), found);
  fx.hostInstall('.venv');
  assert.deepEqual(detectLockfileEpochFloor(repoDir, [...shas, uv]), { ...found, floorIndex: 6, lockfiles: ['package-lock.json', 'uv.lock'] });
  assert.deepEqual(detectLockfileEpochFloor(repoDir, [...shas, uv], { ownedRoots: ['.venv'] }), found);
  assert.deepEqual(detectLockfileEpochFloor(repoDir, [...shas, uv], { ownedRoots: ['node_modules'] }),
    { floorIndex: 6, lockfiles: ['uv.lock'], hostMatchedAtTip: true, owned: false });
  assert.throws(() => detectLockfileEpochFloor(repoDir, ['--output=/tmp/x']), /requires commit SHAs/);
});

test('defaultLockfileSetup names the install the lockfile implies', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-c1-setup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, body = '') => fs.writeFileSync(path.join(dir, name), body);
  assert.equal(defaultLockfileSetup(dir), null);
  write('package.json', '{"name":"app"}');
  assert.equal(defaultLockfileSetup(dir), null);
  write('package-lock.json', lock('0.25.0'));
  assert.deepEqual(defaultLockfileSetup(dir),
    { id: 'deps', cmd: 'npm ci --prefer-offline --no-audit --no-fund', reads: ['package-lock.json', 'package.json'], owns: ['node_modules'] });
  write('yarn.lock');
  assert.deepEqual(defaultLockfileSetup(dir),
    { id: 'deps', cmd: 'yarn install --frozen-lockfile --prefer-offline', reads: ['yarn.lock', 'package.json'], owns: ['node_modules'] });
  write('.yarnrc.yml');
  assert.equal(defaultLockfileSetup(dir).cmd, 'yarn install --immutable');
  write('pnpm-lock.yaml');
  assert.deepEqual(defaultLockfileSetup(dir),
    { id: 'deps', cmd: 'pnpm install --frozen-lockfile --prefer-offline', reads: ['pnpm-lock.yaml', 'package.json'], owns: ['node_modules'] });
  // A setup runs in a projection of its reads: a workspace install needs every member manifest.
  write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
  assert.deepEqual(defaultLockfileSetup(dir).reads, ['pnpm-lock.yaml', 'package.json', 'pnpm-workspace.yaml', '**/package.json']);
  for (const name of ['pnpm-lock.yaml', 'pnpm-workspace.yaml', 'yarn.lock']) fs.rmSync(path.join(dir, name));
  write('package.json', '{"name":"app","workspaces":["packages/*"]}');
  assert.deepEqual(defaultLockfileSetup(dir).reads, ['package-lock.json', 'package.json', '**/package.json']);
});

// ---------------------------------------------------------------------------------------------
// (c) · red-set isolation and the adjacent-pair prior
// ---------------------------------------------------------------------------------------------

test('a red tip is searched for its red claim only: the suspect pair convicts in two prefix runs and the survivor tree is certified in full', async t => {
  const fx = fixture(t, { 'stable.txt': 'stable\n' });
  const { store } = fx;
  fx.standing('SLOW', ['one', 'two', 'three'].map(id => ({ id, reads: ['stable.txt'], command: 'grep -q stable stable.txt' })));
  fx.standing('GUARD', [{ id: 'guard', reads: ['poison.txt'], command: 'test ! -e poison.txt' }]);
  const pending = await fx.stack(Array.from({ length: 12 }, (_, i) => (i === 8 ? POISON : {})));

  const { result, trials, session } = await fx.promote();
  // Halving twelve changes takes three or four prefixes. The change that writes what the red probe
  // reads is asked first, then its predecessor: two, whatever the length of the train.
  assert.deepEqual(trials.map(trial => [trial.phase, trial.size, trial.result.verdict]),
    [['tip', 12, 'FAIL'], ['prefix', 9, 'FAIL'], ['prefix', 8, 'PASS'], ['tip', 11, 'PASS']]);
  assert.deepEqual(result.conflicts, [{ changeIds: ['c9'], reason: 'verification-failed' }]);
  assert.deepEqual(result.promotedIds, ids(pending).filter(id => id !== 'c9'));
  assert.equal(result.tipFailures, undefined, 'the tip that was promoted is green');

  const [tip, red, green, survivors] = trials;
  assert.deepEqual(tip.result.failedClaimIds, ['GUARD']);
  assert.deepEqual(tip.result.failures.map(failure => [failure.claimId, failure.probeId]), [['GUARD', 'guard']]);
  assert.equal(tip.result.evaluatedClaimIds.length, 14);
  assert.equal(tip.context.onlyClaimIds, undefined);
  for (const prefix of [red, green]) {
    // v3.2 pinned the enumerable context; the red set rides beside it.
    assert.deepEqual(prefix.context, { phase: 'prefix', preferClaimIds: ['GUARD'], failFast: true });
    assert.deepEqual(prefix.context.onlyClaimIds, ['GUARD']);
    assert.deepEqual(prefix.result.evaluatedClaimIds, ['GUARD']);
  }
  // The red prefix reads the same poison as the tip: answered from the session. The green one ran once.
  assert.deepEqual([red.result.probeRuns, red.result.sessionCacheHits], [0, 1]);
  assert.deepEqual([green.result.probeRuns, green.result.sessionCacheHits], [1, 0]);
  // The survivor tree is a tip again: every standing claim and every surviving change, from evidence
  // this promotion already observed.
  assert.equal(survivors.context.phase, 'tip');
  assert.deepEqual(survivors.result.evaluatedClaimIds.slice().sort(), ['GUARD', 'SLOW', ...result.promotedIds.map(id => 'cl-' + id)].sort());
  assert.deepEqual([survivors.result.probeRuns, survivors.result.sessionCacheHits], [0, 15]);
  assert.ok(session.stats.sessionCacheHits > 0);
  assert.deepEqual(Object.keys(session.stats), ['trials', 'probeRuns', 'sessionCacheHits', 'setupsBuilt', 'totalDurationMs']);
  assert.equal(store.getFrontier().verifiedHead, result.advancedTo);
});

test('a wrong suspect costs its pair and the halving finishes; the change that owns the red claim outranks a newer writer', async t => {
  const fx = fixture(t);
  fx.standing('GUARD', [{ id: 'guard', reads: ['poison.txt', 'decoy.txt'], command: 'test ! -e poison.txt' }]);
  // c6 is the regression. c7 is newer and also writes what the red probe reads: it is asked first.
  const pending = await fx.stack([{}, {}, {}, {}, {}, POISON, { 'decoy.txt': 'd\n' }, {}]);
  const first = await fx.promote();
  assert.deepEqual(first.trials.map(trial => [trial.phase, trial.size, trial.result.verdict]), [
    ['tip', 8, 'FAIL'], ['prefix', 7, 'FAIL'], ['prefix', 6, 'FAIL'],
    ['prefix', 3, 'PASS'], ['prefix', 4, 'PASS'], ['prefix', 5, 'PASS'], ['tip', 7, 'PASS'],
  ]);
  assert.deepEqual(first.result.conflicts, [{ changeIds: ['c6'], reason: 'verification-failed' }]);
  assert.deepEqual(first.result.promotedIds, ids(pending).filter(id => id !== 'c6'));

  // c5's own claim is red wherever c5 is. c6 is newer and edits the file that claim's probe reads.
  const next = fixture(t);
  const { store } = next;
  await next.stack([{}, {}, {}, {}, {}, { 'own/c5.txt': 'c5\nedited\n' }]);
  store.putProbe({ id: 'own-c5', reads: ['own/c5.txt'], command: 'grep -q fixed own/c5.txt' });
  const prefix4 = next.journal()[3].sha;
  const { result, trials } = await next.promote();
  assert.deepEqual(trials[0].result.failedClaimIds, ['cl-c5']);
  assert.deepEqual(trials.map(trial => [trial.phase, trial.size, trial.result.verdict, trial.result.evaluatedClaimIds.length]),
    [['tip', 6, 'FAIL', 6], ['prefix', 5, 'FAIL', 1], ['prefix', 4, 'PASS', 0], ['tip', 4, 'PASS', 4]]);
  // The prefix before c5 owes nothing of the red set. That is not a certificate: the same tree is then observed as a tip.
  assert.deepEqual(trials.slice(2).map(trial => trial.sha), [prefix4, prefix4]);
  assert.deepEqual(result.conflicts, [
    { changeIds: ['c5'], reason: 'verification-failed' },
    { changeIds: ['c6'], reason: 'rebase', dependsOn: 'c5' },
  ]);
  assert.deepEqual([result.promotedIds, result.deferredRebaseIds, result.advancedTo], [['c1', 'c2', 'c3', 'c4'], ['c6'], prefix4]);
  assert.deepEqual(['cl-c5', 'cl-c6'].map(id => [store.getClaim(id).state, store.getClaim(id).repairBudgetRemaining]), [['REPAIR', 0], ['ARMED', 1]]);
});

test('a green prefix never certifies the tree it names: the survivor tip is observed in full and can be red on another claim', async t => {
  const fx = fixture(t);
  const { store, git } = fx;
  fx.standing('X', [{ id: 'x', reads: ['poison.txt'], command: 'test ! -e poison.txt' }]);
  fx.standing('W', [{ id: 'w', reads: ['w-broken.txt', 'w-fixed.txt'], command: 'test ! -e w-broken.txt || test -e w-fixed.txt' }]);
  // c2 breaks W. c4, the last change, repairs W and breaks X: the tip is red on X alone.
  await fx.stack([{}, { 'w-broken.txt': 'b\n' }, {}, { 'w-fixed.txt': 'f\n', ...POISON }]);
  const prefix3 = fx.journal()[2].sha;
  const { result, trials } = await fx.promote();

  assert.deepEqual(trials[0].result.failedClaimIds, ['X']);
  const asked = trials.filter(trial => trial.sha === prefix3).map(trial => [trial.phase, trial.result.verdict, trial.result.evaluatedClaimIds.includes('W')]);
  // Green for the red set, and then, as the tree left by the eviction of c4, red in full.
  assert.deepEqual(asked, [['prefix', 'PASS', false], ['tip', 'FAIL', true]]);
  assert.deepEqual(result.conflicts, [
    { changeIds: ['c4'], reason: 'verification-failed' },
    { changeIds: ['c2'], reason: 'verification-failed' },
  ]);
  assert.deepEqual(result.promotedIds, ['c1', 'c3']);
  assert.equal(trials.at(-1).context.phase, 'tip');
  assert.equal(trials.at(-1).sha, result.advancedTo);
  assert.equal(trials.at(-1).result.verdict, 'PASS');
  assert.deepEqual(git('ls-tree', '-r', '--name-only', result.advancedTo).split('\n').filter(file => /poison|w-/.test(file)), []);
  assert.equal(store.getFrontier().verifiedHead, result.advancedTo);
});

test('the verifier answers with a boolean or a certification, and the witnesses of a tip left red come back', async t => {
  const fx = fixture(t);
  const { store, repoDir } = fx;
  const pending = await fx.stack([{}, {}, {}, {}]);
  const failure = { claimId: 'X', probeId: 'x', verdict: 'FAIL', diagnostic: 'Error: x', summary: 'Probe x failed (exit 1): Error: x', witnessPath: null, durationMs: 1 };
  const before = fx.snapshot();
  const run = (isolationMode, answer) => {
    const seen = [];
    return advanceVerifiedTrain({
      store, repoDir, pendingChanges: pending, isolationMode, syncCandidate: true,
      batchVerifierFn: async (batch, sha, context) => {
        seen.push({ ...context, onlyClaimIds: context.onlyClaimIds });
        return answer(context, batch);
      },
    }).then(result => ({ result, seen }));
  };

  // `passed` alone is a verdict. Red everywhere: there is no witness against anyone, only against the tip.
  const red = await run('bisect', () => ({ passed: false, failedClaimIds: ['X'], failures: [failure] }));
  assert.deepEqual(red.result, {
    advancedTo: null, promotedIds: [], quarantinedIds: [], deferredRebaseIds: [],
    conflicts: [{ changeIds: [], reason: 'base-red' }], tipFailures: [failure],
  });
  assert.deepEqual(red.seen[0], { phase: 'tip', preferClaimIds: [], failFast: false, onlyClaimIds: undefined });
  assert.ok(red.seen.filter(context => context.phase === 'prefix').length > 0);
  for (const context of red.seen.filter(context => context.phase === 'prefix')) {
    assert.deepEqual(context, { phase: 'prefix', preferClaimIds: ['X'], failFast: true, onlyClaimIds: ['X'] });
  }
  assert.deepEqual(red.seen.find(context => context.phase === 'base'), { phase: 'base', preferClaimIds: ['X'], failFast: false, onlyClaimIds: undefined });
  assert.deepEqual(fx.snapshot(), before);

  // A tip that names no claim (a boolean, or only the global check) leaves nothing to narrow to.
  const bare = await run('bisect', () => false);
  assert.deepEqual(bare.result, { advancedTo: null, promotedIds: [], quarantinedIds: [], deferredRebaseIds: [], conflicts: [{ changeIds: [], reason: 'base-red' }] });
  assert.ok(bare.seen.filter(context => context.phase === 'prefix').every(context => context.onlyClaimIds === null));
  // A result that is neither is UNKNOWN: unknown claims without a red one, or no verdict at all.
  for (const answer of [{ passed: false, unknownClaimIds: ['X'] }, { verdict: 'MAYBE', passed: true }, {}, null]) {
    const unknown = await run('bisect', () => answer);
    assert.deepEqual([unknown.result.infraBlocked, unknown.result.conflicts], [true, [{ changeIds: [], reason: 'verification-unknown' }]]);
  }
  // ddmin memoizes one verdict per subset for both phases, so it is never handed a red set.
  const ddmin = await run(undefined, context => (context.phase === 'tip' ? { passed: false, failedClaimIds: ['X'] } : { verdict: 'UNKNOWN' }));
  assert.equal(ddmin.result.infraBlocked, true);
  assert.deepEqual(ddmin.seen[1], { phase: 'prefix', preferClaimIds: ['X'], failFast: true, onlyClaimIds: undefined });
  assert.deepEqual(fx.snapshot(), before);

  // And a certification that passes promotes the whole train.
  const green = await run('bisect', () => ({ passed: true }));
  assert.deepEqual(green.result.promotedIds, ids(pending));
  assert.equal(green.result.tipFailures, undefined);
});

// ---------------------------------------------------------------------------------------------
// (d) · certifyStanding: failure streaming, tiers, red set; the L0 tree diff
// ---------------------------------------------------------------------------------------------

test('certifyStanding streams each failure the moment it is observed and returns the same records', async t => {
  const { store, root, certify } = fixture(t);
  const release = path.join(root, 'release');
  store.putProbe({ id: 'fast-red', command: 'echo "Error: boom" >&2; exit 3' });
  // Green only if the failure of the other claim is heard while this probe is still running.
  store.putProbe({ id: 'slow-green', command: `i=0; while [ ! -e "${release}" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done; test -e "${release}"` });
  store.putProbe({ id: 'hidden', holdout: true, command: 'echo "Error: secret case" >&2; exit 1' });
  const claims = [{ id: 'SLOW', requiredProbeIds: ['slow-green'] }, { id: 'RED', requiredProbeIds: ['fast-red', 'hidden'] }];
  const streamed = [];
  const result = await certify({
    claims, jobs: 4, verifyCmd: 'echo "FAIL global" && exit 1',
    onFailure: (failure) => {
      streamed.push({ failure, slowDone: fs.existsSync(release) });
      if (failure.probeId === 'fast-red') fs.writeFileSync(release, '');
    },
  });
  assert.equal(result.verdict, 'FAIL');
  assert.deepEqual(result.failedClaimIds, ['RED']);
  assert.deepEqual(result.failures, streamed.map(entry => entry.failure));
  assert.deepEqual(result.failures.map(failure => [failure.claimId, failure.probeId, failure.verdict]).sort(), [
    ['RED', 'fast-red', 'FAIL'], ['RED', 'hidden', 'FAIL'], ['global:verify-cmd', 'P-GLOBAL-VERIFY-CMD', 'FAIL'],
  ]);
  for (const failure of result.failures) assert.deepEqual(Object.keys(failure), FAILURE_KEYS);
  const of = probeId => streamed.find(entry => entry.failure.probeId === probeId);
  // Told while the slow probe of the other claim was still running, not when the trial returned.
  assert.equal(of('fast-red').slowDone, false);
  assert.equal(result.receiptsByClaim.SLOW[0].passed, true);
  assert.equal(of('P-GLOBAL-VERIFY-CMD').slowDone, true);
  const { failure } = of('fast-red');
  assert.equal(failure.diagnostic, 'Error: boom');
  assert.equal(failure.summary, 'Probe fast-red failed (exit 3): Error: boom');
  assert.match(fs.readFileSync(failure.witnessPath, 'utf8'), /Error: boom/);
  assert.ok(Number.isInteger(failure.durationMs) && failure.durationMs >= 0);
  assert.equal(failure.witnessPath, result.receiptsByClaim.RED.find(receipt => receipt.probeId === 'fast-red').witnessPath);
  assert.equal(of('P-GLOBAL-VERIFY-CMD').failure.summary, 'Probe P-GLOBAL-VERIFY-CMD failed (exit 1): FAIL global');
  // A holdout is reported, its output is not quoted.
  assert.deepEqual(of('hidden').failure, { ...of('hidden').failure, diagnostic: '', summary: 'Holdout failed', witnessPath: null });

  // UNKNOWN is streamed too, and a green certification streams nothing.
  store.putProbe({ id: 'stuck', command: 'sleep 5', timeoutMs: 150 });
  const unknown = [];
  const timedOut = await certify({ claims: [{ id: 'STUCK', requiredProbeIds: ['stuck'] }], onFailure: failure => unknown.push(failure) });
  assert.deepEqual([timedOut.verdict, timedOut.unknownClaimIds], ['UNKNOWN', ['STUCK']]);
  assert.deepEqual(unknown.map(failure => [failure.claimId, failure.verdict]), [['STUCK', 'UNKNOWN']]);
  assert.match(unknown[0].summary, /^Probe stuck is unknown \(exit 124\): .*timed out after 150ms/s);
  const green = await certify({ claims: [claims[0]], onFailure: assert.fail });
  assert.deepEqual([green.verdict, green.failures], ['PASS', []]);
});

test('demoted and soak probes are owed only when asked for, and a red set stays inside what the tip observed', async t => {
  const { store, root, certify, repoDir, baseSha } = fixture(t);
  const ran = id => fs.existsSync(path.join(root, 'ran-' + id));
  const probe = (id, tier, exit) => store.putProbe({ id, tier, command: `touch "${root}/ran-${id}"; exit ${exit}` });
  probe('a', undefined, 0);
  probe('d', 'demoted', 1);
  probe('s', 'soak', 1);
  assert.deepEqual(['a', 'd', 's'].map(id => store.getProbe(id).tier), ['active', 'demoted', 'soak']);
  const claims = [
    { id: 'MIXED', requiredProbeIds: ['a', 'd'] }, { id: 'DORMANT', requiredProbeIds: ['s'] }, { id: 'ACTIVE', requiredProbeIds: ['a'] },
  ];
  const session = createCertificationSession();

  // Routine: the active tier only. A claim with nothing owed is not part of the trial at all.
  const routine = await certify({ claims, session });
  assert.deepEqual([routine.verdict, routine.evaluatedClaimIds, routine.probeRuns], ['PASS', ['MIXED', 'ACTIVE'], 2]);
  assert.deepEqual(routine.receiptsByClaim.MIXED.map(receipt => receipt.probeId), ['a']);
  assert.deepEqual([ran('a'), ran('d'), ran('s')], [true, false, false]);
  assert.deepEqual((await certify({ claims: [claims[1]] })).evaluatedClaimIds, []);

  // A red set narrows to its claims and keeps their tier: nothing the tip did not observe can turn a prefix red.
  const narrowed = await certify({ claims, onlyClaimIds: ['MIXED'], verifyCmd: 'false' });
  assert.deepEqual([narrowed.verdict, narrowed.evaluatedClaimIds, narrowed.globalReceipt], ['PASS', ['MIXED'], null]);
  assert.equal(ran('d'), false);
  // ... the global check runs for a red set only when it is named in it ...
  const global = await certify({ claims, onlyClaimIds: new Set(['ACTIVE', 'global:verify-cmd']), verifyCmd: 'false' });
  assert.deepEqual([global.verdict, global.evaluatedClaimIds, global.failedClaimIds, global.globalReceipt.verdict], ['FAIL', ['ACTIVE'], [], 'FAIL']);
  assert.deepEqual((await certify({ claims, onlyClaimIds: [] })).evaluatedClaimIds, []);
  // ... and a claim asked for by name is never passed for want of evidence.
  const named = await certify({ claims, onlyClaimIds: ['DORMANT'] });
  assert.deepEqual([named.verdict, named.evaluatedClaimIds, named.failedClaimIds], ['FAIL', ['DORMANT'], ['DORMANT']]);
  assert.equal(ran('s'), true);

  const soak = await certify({ claims, includeDemoted: true });
  assert.deepEqual([soak.verdict, soak.evaluatedClaimIds, soak.failedClaimIds], ['FAIL', ['MIXED', 'DORMANT', 'ACTIVE'], ['MIXED', 'DORMANT']]);
  assert.deepEqual(soak.failures.map(failure => failure.probeId).sort(), ['d', 's']);
  assert.equal(ran('d'), true);
  assert.deepEqual(Object.keys(session.stats), ['trials', 'probeRuns', 'sessionCacheHits', 'setupsBuilt', 'totalDurationMs']);

  // Landing a claim takes all of its proof: a provisional claim is not landed past a red soak probe.
  store.putClaim({ id: 'PROVISIONAL', state: 'PROVEN', requiredProbeIds: ['a', 's'] });
  store.putClaim({ id: 'READY', state: 'PROVEN', requiredProbeIds: ['a'] });
  const settled = await settleProvisionalClaims({ store, repoDir, advancedTo: baseSha });
  assert.deepEqual([settled.landedClaimIds, settled.evictedClaimIds], [['READY'], ['PROVISIONAL']]);
});

test('the schema carries probe tiers and claim consolidation without moving any evidence key', () => {
  assert.deepEqual(PROBE_TIERS, ['active', 'demoted', 'soak']);
  assert.ok(Object.isFrozen(PROBE_TIERS));
  const probe = extra => normalizeProbe({ id: 'p', command: 'true', ...extra });
  assert.deepEqual([undefined, 'active', 'demoted', 'soak', 'nightly', 7, null].map(tier => probe({ tier }).tier),
    ['active', 'active', 'demoted', 'soak', 'active', 'active', 'active']);
  assert.throws(() => normalizeProbe(undefined), /Probe must be an object/);
  assert.deepEqual([undefined, false, true, 1, 'yes'].map(consolidate => normalizeClaim({ id: 'c', consolidate }).consolidate),
    [false, false, true, true, true]);
  // The keys v3.4 minted, for the same inputs: a tier is policy, not evidence.
  assert.equal(computeEvidenceKey({ probeId: 'P-1', command: 'npm test', inputClosureHash: 'abc' }),
    '317f27685f833a42df304f55e1f16dcb40fc5e85942c7585b21131da1068796c');
  assert.equal(computeEvidenceKey({
    probeId: ' P-2 ', command: ' make check ', inputClosureHash: 'tree', envHash: 'env', cwd: 'pkg', timeoutMs: 1000, dependencyDigest: 'deps',
  }), 'a2cea2619f95c728098ef36003236a62ed966732095ef5c5cb76473eae8dcc39');
});

test('one tree diff serves fences, contracts and suspects: byte-exact, both sides of a move, sorted and unique', t => {
  const { repoDir, commit, git, baseSha } = fixture(t, { 'moved.txt': 'm\n', 'gone.txt': 'g\n', 'tool.sh': '#!/bin/sh\n', 'kept.txt': 'k\n' });
  const odd = ['sp ace.txt', 'ta\tb.txt', 'quo"te.txt', 'new\nline.txt', 'ünï.txt', 'back\\slash.txt', 'dir/nested.txt'];
  git('mv', 'moved.txt', 'renamed.txt');
  fs.chmodSync(path.join(repoDir, 'tool.sh'), 0o755);
  const head = commit({ 'gone.txt': null, ...Object.fromEntries(odd.map(name => [name, name])) });
  const expected = [...odd, 'gone.txt', 'moved.txt', 'renamed.txt', 'tool.sh'].sort();
  const paths = collectCommitChangedPaths(repoDir, baseSha, head);
  assert.deepEqual(paths, expected);
  assert.deepEqual(collectChangedFiles(repoDir, baseSha, head), paths);
  assert.deepEqual(collectCommitChangedPaths(repoDir, 'main~1', 'main'), paths);
  assert.deepEqual(collectCommitChangedPaths(repoDir, head, head), []);
  assert.deepEqual(collectCommitChangedPaths(repoDir, head, baseSha), paths);

  // Without a base: the commit against its first parent, and a root commit against nothing.
  assert.deepEqual(collectCommitChangedPaths(repoDir, null, head), paths);
  assert.deepEqual(collectCommitChangedPaths(repoDir, undefined, baseSha), ['.gitignore', 'gone.txt', 'kept.txt', 'moved.txt', 'tool.sh']);
  git('checkout', '-q', '-b', 'side', baseSha);
  commit({ 'side.txt': 's\n' });
  git('checkout', '-q', 'main');
  git('merge', '-q', '--no-ff', '-m', 'merge', 'side');
  assert.deepEqual(collectCommitChangedPaths(repoDir, null, git('rev-parse', 'HEAD')), ['side.txt']);

  for (const [from, to] of [['--output=/tmp/x', head], [baseSha, '--output=/tmp/x'], [baseSha, ''], [baseSha, null]]) {
    assert.throws(() => collectCommitChangedPaths(repoDir, from, to), RangeError);
  }
  assert.throws(() => collectChangedFiles(repoDir, null, head), /requires two commits/);
  assert.throws(() => collectCommitChangedPaths(repoDir, baseSha, 'no-such-ref'));
  // The layers above keep no copy of the comparison.
  for (const file of ['runners.mjs', 'train.mjs']) {
    const source = fs.readFileSync(new URL('../src/' + file, import.meta.url), 'utf8');
    assert.match(source, /collectCommitChangedPaths/);
    assert.doesNotMatch(source, /diff-tree/);
  }
});
