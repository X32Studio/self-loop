// Self-Loop v3.3 · Track 2 regression suite: what the autonomous loop (`self-loop run`) and the
// common train have to hold exactly as the manual commands do.
//   (a) `claim.after` is a DAG the scheduler follows: a blocked slice costs nothing until it is ready
//   (b) write fences are judged on what an admission really adds to the candidate head
//   (c) the standing decision ratchet evicts the change that broke an uncited invariant
//   (d) only a deterministic red refutes a root-cause cluster, and a holdout publishes nothing
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store.mjs';
import { buildStandingDecisionClaims, checkWriteFences } from '../src/intent.mjs';
import { buildFailureMatrix, sweepCollateralFixes } from '../src/cluster.mjs';
import { admitToCandidateTrain } from '../src/train.mjs';
import { collectChangedFiles, createAgentRunner, createWorktreePool, inspectCommitDiff } from '../src/runners.mjs';
import { runKernelTick, runUntilIdle } from '../src/scheduler.mjs';
import * as probeMod from '../src/probe.mjs';
import * as clusterMod from '../src/cluster.mjs';
import * as trainMod from '../src/train.mjs';
import * as packMod from '../src/pack.mjs';
import * as intentMod from '../src/intent.mjs';
import * as graphMod from '../src/graph.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
// Exactly what `self-loop run` hands the scheduler.
const KERNEL_HOOKS = { ...probeMod, ...clusterMod, ...trainMod, ...packMod, ...intentMod, ...graphMod };
const env = (() => {
  const e = { ...process.env };
  for (const key of Object.keys(e)) if (key.startsWith('GIT_') || key === 'NODE_TEST_CONTEXT') delete e[key];
  return e;
})();

/** A scratch repository, a store beside it and a worktree pool: what one `self-loop run` works with. */
function kernel(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-v33t2-'));
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(repoDir);
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, env, encoding: 'utf8', stdio: 'pipe' }).trim();
  const write = (updates) => {
    for (const [file, contents] of Object.entries(updates)) {
      fs.mkdirSync(path.dirname(path.join(repoDir, file)), { recursive: true });
      fs.writeFileSync(path.join(repoDir, file), contents);
    }
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Track 2');
  git('config', 'user.email', 'track2@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  write(files);
  git('add', '-A');
  git('commit', '-qm', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  /** One commit on top of `base`; `edit` may also run git itself (a move, a mode change, a merge). */
  const commitOn = (base, updates = {}, edit = null) => {
    git('checkout', '-q', '--detach', base);
    write(updates);
    if (edit) edit();
    git('add', '-A');
    git('commit', '-qm', 'change', '--allow-empty');
    const sha = git('rev-parse', 'HEAD');
    git('checkout', '-q', '--detach', baseSha);
    return sha;
  };
  const store = openStore(path.join(root, 'state'));
  store.setVerifiedHead(baseSha, null);
  store.setCandidateHead(baseSha, null);
  const workPool = createWorktreePool(repoDir, path.join(root, 'state', 'wt'));
  t.after(() => {
    try { store.close(); } catch { /* closed by the test */ }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const runState = { parked: new Set(), redAt: new Map() };
  const args = (runner, { hooks = KERNEL_HOOKS, config = {}, pool = workPool } = {}) => (
    { store, repoDir, runner, workPool: pool, hooks, config: { runState, ...config } });
  return {
    root, repoDir, git, write, commitOn, baseSha, store, workPool,
    tick: (runner, options) => runKernelTick(args(runner, options)),
    idle: (runner, options) => runUntilIdle(args(runner, options)),
    show: (sha, file) => git('show', `${sha}:${file}`),
  };
}

const events = (store, type) => (fs.existsSync(store.eventsPath) ? fs.readFileSync(store.eventsPath, 'utf8') : '')
  .split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((event) => event.type === type).map((event) => event.payload);

/** Reads the database behind the store's back, through a connection of its own. */
function sql(store, query) {
  const db = new DatabaseSync(store.dbPath);
  try {
    return db.prepare(query).all();
  } finally {
    db.close();
  }
}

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
  assert.deepEqual(events(store, 'dispatch.blocked'), waiting.map((block) => ({ ...block, spendBudget: false })));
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
  ['with certifyStanding', KERNEL_HOOKS],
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
