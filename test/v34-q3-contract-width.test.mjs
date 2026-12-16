import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { cleanGitEnv, normalizeContract, sha256 } from '../src/schema.mjs';
import { openStore } from '../src/store.mjs';
import { analyzeWorkGraphWidth, extractCommitContractSurface } from '../src/graph.mjs';
import { admitToCandidateTrain, checkContractSurfaces } from '../src/train.mjs';
import { createAgentRunner, createWorktreePool } from '../src/runners.mjs';
import { certifyStanding, evaluateClaimProbes } from '../src/probe.mjs';
import { runKernelTick } from '../src/scheduler.mjs';

const wire = 'export const send = () => 1;\nexport const ack = true;\n';
const breaking = wire.replace('send', 'publish');
const contract = { id: 'C-WIRE', owns: ['wire.mjs'] };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-q3-'));
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(repoDir);
  const store = openStore(path.join(root, 'state'));
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync('git', args, {
    cwd: repoDir, env: cleanGitEnv(), encoding: 'utf8', stdio: 'pipe',
  }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Q3');
  git('config', 'user.email', 'q3@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  function commit(files) {
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(repoDir, name), body);
    git('add', '-A');
    git('commit', '-qm', 'test');
    return git('rev-parse', 'HEAD');
  }
  const baseSha = commit({ 'wire.mjs': wire, 'a.mjs': 'export const a = 0;\n' });
  store.setVerifiedHead(baseSha, null);
  store.setCandidateHead(baseSha, null);
  function change(id, files, claim = {}) {
    store.putClaim({ id, state: 'ARMED', ...claim });
    const headCommit = commit(files);
    git('checkout', '-q', '--detach', baseSha);
    return store.putChange({ id: 'change-' + id, claimId: id, baseCommit: baseSha, headCommit, writes: Object.keys(files) });
  }
  const admit = (change, options) => admitToCandidateTrain({ store, repoDir, change, verifyRebasedFn: assert.fail, ...options });
  const tick = (scriptedBuilder, hooks) => runKernelTick({
    store, repoDir, runner: createAgentRunner({ scriptedBuilder }),
    workPool: createWorktreePool(repoDir, path.join(root, 'worktrees')),
    hooks: { evaluateClaimProbes, ...hooks },
  });
  return { store, repoDir, git, baseSha, change, admit, tick };
}

test('commit-pinned surfaces ignore the index, dirty exports and unrelated files', t => {
  const { repoDir, baseSha, git, change } = fixture(t);
  const next = change('EDIT', { 'wire.mjs': breaking });
  fs.writeFileSync(path.join(repoDir, 'wire.mjs'), 'export const staged = 1;');
  git('add', 'wire.mjs');
  fs.writeFileSync(path.join(repoDir, 'wire.mjs'), 'export const dirty = 2;');
  const exports = { 'wire.mjs': ['ack', 'send'] };
  assert.deepEqual(extractCommitContractSurface(repoDir, baseSha, contract.owns), {
    exports, flatExports: ['wire.mjs:ack', 'wire.mjs:send'], hash: sha256(exports),
  });
  const surface = extractCommitContractSurface(repoDir, next.headCommit, ['*.mjs']);
  assert.deepEqual(Object.keys(surface.exports), ['a.mjs', 'wire.mjs']);
  assert.deepEqual(surface.flatExports, ['a.mjs:a', 'wire.mjs:ack', 'wire.mjs:publish']);
  assert.equal(normalizeContract(contract).hash, sha256({ ...contract, exports: [], clauses: [], depends: [] }));
});

test('freezing WIRE lets WIRE-IMPL, OPS and VARA build in a single parallel wave', async t => {
  const { store, tick, baseSha } = fixture(t);
  const provider = { id: 'WIRE-IMPL', scope: ['wire.mjs'] };
  const consumers = ['OPS', 'VARA'].map(id => ({ id, scope: [id + '.mjs'] }));
  const serial = [provider, ...consumers.map(c => ({ ...c, after: [provider.id] }))];
  const before = analyzeWorkGraphWidth(serial);
  assert.deepEqual(before.levels, [['WIRE-IMPL'], ['OPS', 'VARA']]);
  assert.deepEqual([before.maxParallelWidth, before.criticalPathDepth, before.parallelismRatio], [2, 2, 1.5]);
  assert.deepEqual(before.serialBottlenecks, [{ claimId: provider.id, dependentsCount: 2, suggestedContractScope: provider.scope }]);
  store.putContract({ ...contract, pinnedSha: baseSha });
  assert.deepEqual(analyzeWorkGraphWidth(serial, store.listContracts()).serialBottlenecks, []);
  for (const claim of [provider, ...consumers]) {
    const probe = store.putProbe({ id: 'probe-' + claim.id, command: 'grep -q ready ' + claim.scope[0] });
    store.putClaim({ ...claim, requiredProbeIds: [probe.id], contracts: ['C-WIRE'], risk: 0.1 });
  }
  const after = analyzeWorkGraphWidth(store.listClaims(), store.listContracts());
  assert.deepEqual(after.readyNowIds, ['OPS', 'VARA', 'WIRE-IMPL']);
  assert.deepEqual([after.maxParallelWidth, after.criticalPathDepth, after.parallelismRatio, after.contractCoverageRatio], [3, 1, 3, 1]);

  let running = 0, peak = 0, sessions = 0;
  const session = {};
  const seen = [];
  const result = await tick(async ({ claim, wtDir }) => {
    peak = Math.max(peak, ++running);
    await new Promise(resolve => setImmediate(resolve));
    fs.appendFileSync(path.join(wtDir, claim.scope[0]), '// ready\n');
    running--;
  }, {
    createCertificationSession: () => { sessions++; return session; },
    certifyStanding: options => { seen.push(options.session); return certifyStanding(options); },
  });
  assert.equal(peak, 3);
  assert.deepEqual(result.proven.sort(), after.readyNowIds);
  assert.equal(result.promotionError, undefined);
  assert.equal(result.promotedToVerified.length, 3);
  assert.equal(sessions, 1);
  assert.ok(seen.length && seen.every(s => s === session));
  assert.equal(store.getContract(contract.id).pinnedSha, baseSha);
});

test('missing prerequisites block descendants separately from cycles in the active wave', () => {
  const claims = [
    { id: 'old', state: 'LANDED' }, { id: 'ready', state: 'REPAIR', after: ['old'] },
    { id: 'wait', state: 'OPEN', after: ['missing'] }, { id: 'child', state: 'ARMED', after: ['wait'] },
  ];
  const partial = analyzeWorkGraphWidth(claims);
  assert.equal(partial.hasCycle, false);
  assert.deepEqual(partial.blockedIds, ['child', 'wait']);
  assert.deepEqual(partial.levels, [['ready']]);
  assert.equal(partial.parallelismRatio, 1);
  const cycle = analyzeWorkGraphWidth([...claims, { id: 'loop', state: 'OPEN', after: ['loop'] }]);
  assert.equal(cycle.hasCycle, true);
  assert.deepEqual(cycle.blockedIds, ['child', 'loop', 'wait']);
  assert.equal(cycle.totalClaims, 4);
  assert.equal(analyzeWorkGraphWidth([]).parallelismRatio, 1);
});

test('the train rejects frozen export drift even when the change declares no writes', async t => {
  const { store, baseSha, admit, change } = fixture(t);
  store.putContract(contract);
  const edit = change('BREAK', { 'wire.mjs': breaking });
  const result = await admit({ ...edit, writes: [] }, { recordJournal: true });
  assert.deepEqual([result.admitted, result.reason, result.mergeOnly], [false, 'contract-drift', false]);
  assert.deepEqual(result.violations, [{
    contractId: 'C-WIRE', owns: contract.owns,
    expectedHash: sha256({ 'wire.mjs': ['ack', 'send'] }), actualHash: sha256({ 'wire.mjs': ['ack', 'publish'] }),
    removedExports: ['wire.mjs:send'], addedExports: ['wire.mjs:publish'],
  }]);
  assert.deepEqual(store.listAdmissions(), []);
  assert.equal(store.getFrontier().candidateHead, baseSha);
  assert.equal((await admit(edit, { policyCheck: false })).admitted, true);
});

test('the scheduler disputes a green builder that breaks a frozen contract', async t => {
  const { store, tick, baseSha } = fixture(t);
  store.putContract(contract);
  store.putProbe({ id: 'green', command: 'grep -q publish wire.mjs' });
  store.putClaim({ id: 'BREAK', scope: contract.owns, requiredProbeIds: ['green'], risk: 0.1 });
  const result = await tick(({ wtDir }) => fs.writeFileSync(path.join(wtDir, 'wire.mjs'), breaking));
  assert.deepEqual(result.contractRefused, ['BREAK']);
  assert.deepEqual(result.repairScheduled, ['BREAK']);
  assert.match(store.getClaim('BREAK').lastFailureSummary, /contract drift.*C-WIRE.*wire.mjs:send.*wire.mjs:publish/i);
  assert.equal(store.getFrontier().candidateHead, baseSha);
});

test('an authorized provider re-pins atomically and forces OCC verification of a concurrent consumer', async t => {
  const { store, baseSha, change, admit, git } = fixture(t);
  const initial = store.putContract({ ...contract, pinnedSha: baseSha });
  const provider = change('PROVIDER', { 'wire.mjs': breaking }, { allowContractUpdate: true });
  const consumer = change('OPS', { 'ops.mjs': 'export const ops = 1;' }, { contracts: ['C-WIRE'] });
  const unrelated = change('OTHER', { 'other.mjs': 'export const other = 2;' });

  await assert.rejects(admit(provider, { onAdmitTx: () => { throw new Error('abort'); } }), /abort/);
  assert.deepEqual(store.getContract('C-WIRE'), initial);
  assert.equal(store.getFrontier().candidateHead, baseSha);
  assert.equal((await admit(provider)).zeroRetest, true);
  const surfaceExports = { 'wire.mjs': ['ack', 'publish'] };
  const hash = sha256(surfaceExports);
  assert.deepEqual(store.getContract('C-WIRE'), {
    ...initial, pinnedSha: provider.headCommit, surfaceExports, hash, exports: ['wire.mjs:ack', 'wire.mjs:publish'],
  });
  assert.deepEqual(store.getChange(provider.id).contractHashes, { 'C-WIRE': hash });
  assert.equal((await admit(unrelated, { trunkChanges: [provider] })).zeroRetest, true);

  // A caller may still hold the original changes without the hashes recorded during admission.
  const stale = await admit(consumer, { trunkChanges: [provider, unrelated], verifyRebasedFn: () => false });
  assert.equal(stale.reason, 'verification-failed');
  assert.deepEqual(store.getChange(consumer.id).contractHashes, {});
  let verified;
  const result = await admit(consumer, {
    trunkChanges: [store.getChange(provider.id), unrelated],
    verifyRebasedFn: ({ commitSha, conflicts }) => {
      assert.deepEqual(conflicts, ['C-WIRE']);
      assert.match(git('show', commitSha + ':wire.mjs'), /publish/);
      assert.match(git('show', commitSha + ':ops.mjs'), /ops/);
      verified = commitSha;
      return true;
    },
  });
  assert.ok(verified && verified !== consumer.headCommit);
  assert.deepEqual(result, { admitted: true, zeroRetest: false, newCandidateHead: verified });
  assert.deepEqual(store.getChange(consumer.id).contractHashes, { 'C-WIRE': hash });
  assert.equal(store.getContract('C-WIRE').pinnedSha, provider.headCommit);
});

test('a contract frozen during verification binds admission under the transaction lock', async t => {
  const { store, repoDir, change, admit, baseSha } = fixture(t);
  const edit = change('EDIT', { 'wire.mjs': breaking });
  store.putContract({ ...contract, frozen: false });
  assert.deepEqual(checkContractSurfaces({
    store, repoDir, parentSha: baseSha, integratedSha: edit.headCommit, writes: edit.writes,
  }), { violations: [], contractHashes: { 'C-WIRE': sha256({ 'wire.mjs': ['ack', 'publish'] }) } });
  const result = await admit(edit, {
    trunkChanges: [{ writes: edit.writes }],
    verifyRebasedFn: () => {
      store.putContract({ ...contract, surfaceExports: { 'wire.mjs': ['cached'] }, pinnedSha: edit.headCommit });
      return true;
    },
  });
  assert.equal(result.reason, 'contract-drift');
  assert.deepEqual(result.violations[0].removedExports, ['wire.mjs:cached']);
  assert.equal(store.getFrontier().candidateHead, baseSha);
});

test('a rename carrying an edit into a frozen file during merge earns a free rebase', async t => {
  const { store, tick } = fixture(t);
  store.putContract({ ...contract, owns: ['public.mjs'] });
  for (const [id, command] of [['MOVE', 'test -f public.mjs'], ['EDIT', 'grep -q publish wire.mjs']]) {
    store.putProbe({ id: 'P-' + id, command });
    store.putClaim({ id, requiredProbeIds: ['P-' + id], scope: contract.owns, risk: 0.1, allowContractUpdate: id === 'MOVE' });
  }
  const result = await tick(({ claim, wtDir }) => {
    const file = path.join(wtDir, 'wire.mjs');
    if (claim.id === 'MOVE') fs.renameSync(file, path.join(wtDir, 'public.mjs'));
    else fs.writeFileSync(file, breaking);
  });
  assert.deepEqual(result.proven, ['MOVE']);
  assert.deepEqual(result.contractRefused, ['EDIT']);
  assert.deepEqual(result.rebaseRetried, ['EDIT']);
  assert.deepEqual(result.repairScheduled, []);
  assert.equal(store.getClaim('EDIT').repairBudgetRemaining, 1);
  assert.match(store.getClaim('EDIT').lastFailureSummary, /public.mjs:send/);
});
