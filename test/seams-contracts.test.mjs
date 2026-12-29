// Verification throughput, red-set isolation, intent bitrate, contract width & @SEAMS context compilation.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PROBE_TIERS, collectCommitChangedPaths, computeEvidenceKey, normalizeClaim, normalizeContract, normalizeProbe, sha256 } from '../src/schema.mjs';
import { certifyStanding, createCertificationSession, ensureSafeRuntimeBaseDir, evaluateClaimProbes } from '../src/probe.mjs';
import { admitToCandidateTrain, advanceVerifiedTrain, checkContractSurfaces, isContestedChange, settleProvisionalClaims } from '../src/train.mjs';
import { ingestOwnerDirective, verifyDecisionLedgerIntegrity } from '../src/intent.mjs';
import { analyzeWorkGraphWidth, compileSeamMap, detectCrossChangeSeams, extractCommitContractSurface, scanCommitGraph, scanModuleGraph } from '../src/graph.mjs';
import { compileContextPack } from '../src/pack.mjs';
import { collectChangedFiles } from '../src/runners.mjs';
import { createTempGitRepoFixture } from './helpers/repo-fixture.mjs';
import { scratch } from './helpers/store-fixture.mjs';

function repoWithStore(t, initialFiles = {}) {
  const fx = createTempGitRepoFixture(t, initialFiles);
  const { open, stateDir } = scratch(t);
  const store = open();
  const commitUpdates = (updates, msg = 'change') => {
    for (const [file, body] of Object.entries(updates)) {
      if (body === null) fs.rmSync(path.join(fx.repoDir, file), { force: true });
      else fx.write(file, body);
    }
    return fx.commit(msg);
  };
  return { ...fx, store, stateDir, commitUpdates };
}

function q1Fixture(t) {
  const fx = repoWithStore(t, { 'pkg-a/value': 'clean' });
  fx.store.setVerifiedHead(fx.baseSha, null);
  return {
    ...fx, commitSha: fx.baseSha,
    commit: (file, data = file) => fx.commitUpdates({ [file]: data }, file),
    certify: (options) => certifyStanding({ store: fx.store, repoDir: fx.repoDir, commitSha: fx.baseSha, ...options }),
  };
}

// ---------------------------------------------------------------- verification throughput & sessions

test('bisect promotion runs only changed closures through the survivor check', async t => {
  const fx = q1Fixture(t);
  const { store, repoDir, root, commit, certify } = fx;
  const pendingChanges = [];
  let baseCommit = fx.commitSha;
  for (const id of ['1', '2', '3', '4']) {
    const headCommit = commit((Number(id) <= 2 ? 'pkg-b/' : 'docs/') + id);
    const claimId = store.putClaim({ id: 'change-' + id, state: 'PROVEN', requiredProbeIds: [] }).id;
    pendingChanges.push({ id, claimId, baseCommit, headCommit });
    baseCommit = headCommit;
  }
  fs.writeFileSync(path.join(repoDir, 'pkg-a/value'), 'dirty');
  store.putProbe({ id: 'a', reads: ['pkg-a'], command: `echo a >> "${root}/a"; test "$(cat pkg-a/value)" = clean` });
  store.putProbe({ id: 'b', reads: ['pkg-b'], command: `echo b >> "${root}/b"; test ! -e pkg-b/2` });
  const claims = [{ id: 'standing', requiredProbeIds: ['a', 'b'] }];
  const session = createCertificationSession();
  const trials = [];
  const promotion = await advanceVerifiedTrain({
    store, repoDir, pendingChanges, isolationMode: 'bisect',
    batchVerifierFn: async (batch, commitSha, context) => {
      const includedChangeIds = batch.length === pendingChanges.length ? null : batch.map(c => c.id);
      const result = await certify({ session, claims, pendingChanges, commitSha, includedChangeIds, ...context });
      trials.push(result);
      return result;
    },
  });
  assert.deepEqual(promotion.promotedIds, ['1', '3', '4']);
  const runs = [2, 0, 1, 0];
  assert.deepEqual(trials.map(r => r.probeRuns), runs);
  assert.deepEqual(trials.map(r => r.sessionCacheHits), runs.map(n => 2 - n));
  assert.equal(fs.readFileSync(path.join(root, 'a'), 'utf8'), 'a\n');
  assert.equal(fs.readFileSync(path.join(root, 'b'), 'utf8'), 'b\n'.repeat(trials.length - 2));
  assert.deepEqual(session.stats, {
    trials: runs.length, probeRuns: runs.length - 1, sessionCacheHits: runs.length + 1,
    totalDurationMs: trials.reduce((total, r) => total + r.durationMs, 0),
  });
  assert.deepEqual([session.verifiedEvidence.size, session.inflightEvidence.size], [session.stats.probeRuns, 0]);
});

test('private impure subscribers, pure referential sharing, impure/global non-caching and flight coalescing', async t => {
  const fx2 = q1Fixture(t);
  fx2.store.putProbe({ id: 'pure-default', shareable: false, command: 'true' });
  fx2.store.putProbe({ id: 'private-impure', pure: false, shareable: false, command: 'true' });
  fx2.store.putProbe({ id: 'impure', pure: false, shareable: true, command: 'true' });
  const s2 = createCertificationSession();
  const pClaims = ['one', 'two'].map(id => ({ id, requiredProbeIds: ['pure-default', 'private-impure', 'impure'] }));
  const first = await fx2.certify({ session: s2, claims: pClaims, verifyCmd: 'true', jobs: 1 });
  const second = await fx2.certify({ session: s2, claims: pClaims, verifyCmd: 'true', jobs: 1 });
  assert.deepEqual([first.probeRuns, first.sessionCacheHits, second.probeRuns, second.sessionCacheHits, s2.verifiedEvidence.size], [5, 1, 4, 2, 1]);
  assert.equal(first.receiptsByClaim.one[0].id, first.receiptsByClaim.two[0].id, 'pure probe is shared across claims even when stored with shareable=false');
  assert.notEqual(first.receiptsByClaim.one[1].id, first.receiptsByClaim.two[1].id, 'pure=false shareable=false runs privately per claim');
  assert.notEqual(first.globalReceipt.id, second.globalReceipt.id);

  const fx3 = q1Fixture(t);
  fx3.store.putProbe({ id: 'shared', command: `echo x >> "${fx3.root}/runs"; sleep 0.1` });
  const s3 = createCertificationSession();
  const shClaims = [{ id: 'claim', requiredProbeIds: ['shared'] }];
  const [a, b] = await Promise.all([fx3.certify({ session: s3, claims: shClaims }), fx3.certify({ session: s3, claims: shClaims })]);
  assert.equal(a.receiptsByClaim.claim[0].id, b.receiptsByClaim.claim[0].id);
  assert.deepEqual([s3.stats.probeRuns, s3.stats.sessionCacheHits, s3.inflightEvidence.size], [1, 1, 0]);
  assert.deepEqual([
    (await fx3.certify({ session: createCertificationSession(), claims: shClaims, forceRun: false })).sessionCacheHits,
    (await fx3.certify({ session: createCertificationSession(), claims: shClaims, forceRun: true })).probeRuns,
  ], [1, 1]);
  assert.equal(fs.readFileSync(path.join(fx3.root, 'runs'), 'utf8'), 'x\nx\n');
});

test('UNKNOWN/failFast short-circuits, forceRun bypass, supersedeProbe non-resurrection, isContestedChange, runtime perms & contested barrier', async t => {
  const { store, repoDir, commitSha, certify, root } = q1Fixture(t);
  const ran = id => fs.existsSync(path.join(root, 'ran-' + id));
  store.putProbe({ id: 'queued-green', command: `touch "${root}/ran-queued-green"; exit 0` });
  store.putProbe({ id: 'missing-cwd', cwd: 'does-not-exist', command: `touch "${root}/ran-missing-cwd"` });
  store.putProbe({ id: 'fast-red', command: `touch "${root}/ran-fast-red"; exit 1` });
  store.putProbe({ id: 'ok', command: 'true' });
  store.putProbe({ id: 'ok-red-old', command: 'exit 1' });

  const uRes = await certify({ claims: [{ id: 'U1', requiredProbeIds: ['missing-cwd', 'queued-green'] }, { id: 'U2', requiredProbeIds: ['queued-green'] }], jobs: 1, failFast: false, verifyCmd: `touch "${root}/ran-verify"` });
  assert.deepEqual([uRes.verdict, uRes.unknownClaimIds, uRes.globalReceipt, ran('queued-green'), ran('verify')], ['UNKNOWN', ['U1'], null, false, false]);

  const pRes = await certify({ session: createCertificationSession(), phase: 'prefix', pendingChanges: [{ id: 'ch-1', claimId: 'F1' }, { id: 'ch-2', claimId: 'F2' }], includedChangeIds: new Set(['ch-1']), claims: [{ id: 'F1', requiredProbeIds: ['fast-red', 'queued-green'] }, { id: 'F2', requiredProbeIds: ['queued-green'] }], jobs: 1, verifyCmd: `touch "${root}/ran-verify"` });
  assert.deepEqual([pRes.verdict, pRes.failedClaimIds, pRes.globalReceipt, ran('queued-green'), ran('verify')], ['FAIL', ['F1'], null, false, false]);

  store.putProbe({ id: 'imp-probe', command: `echo x >> "${root}/imp-runs"; exit 0` });
  assert.equal((await certify({ claims: [{ id: 'IMP', requiredProbeIds: ['imp-probe'] }] })).verdict, 'PASS');
  const sh = createCertificationSession();
  assert.equal((await certify({ session: sh, claims: [{ id: 'IMP', requiredProbeIds: ['imp-probe'] }], forceRun: false })).sessionCacheHits, 1);
  assert.equal((await certify({ session: sh, claims: [{ id: 'IMP', requiredProbeIds: ['imp-probe'] }], forceRun: true })).executedReceiptIds.length, 1);
  assert.equal(fs.readFileSync(path.join(root, 'imp-runs'), 'utf8'), 'x\nx\n');

  store.putClaim({ id: 'PROV', state: 'PROVEN', requiredProbeIds: ['ok'], provisionalAt: commitSha });
  store.putClaim({ id: 'MOOT-PROV', state: 'MOOT', requiredProbeIds: ['ok'], provisionalAt: commitSha });
  store.putClaim({ id: 'CONT', state: 'CONTESTED', requiredProbeIds: ['ok'] });
  store.putClaim({ id: 'LAND', state: 'LANDED', requiredProbeIds: ['ok'] });
  assert.equal(store.supersedeProbe({ oldId: 'ok', newProbe: { id: 'ok-v2', command: 'true' } }).newProbe.id, 'ok-v2');
  assert.deepEqual(['PROV', 'MOOT-PROV', 'CONT', 'LAND'].map(id => store.getClaim(id).requiredProbeIds), [['ok-v2'], ['ok-v2'], ['ok-v2'], ['ok']]);
  assert.deepEqual([store.putProbe({ id: 'ok', command: 'true', tier: 'active' }).supersededBy, store.getProbe('ok').tier], ['ok-v2', 'demoted']);
  assert.equal(store.getProbe('ok').tier, 'demoted');
  assert.deepEqual((await certify({ claims: [store.getClaim('LAND'), store.getClaim('PROV')], includeDemoted: true })).evaluatedClaimIds, ['PROV']);
  assert.deepEqual((await certify({ claims: [store.getClaim('LAND')], onlyClaimIds: ['LAND'] })).evaluatedClaimIds, ['LAND']);

  const tipClaims = [{ id: 'B1', requiredProbeIds: ['fast-red'] }, { id: 'B2', requiredProbeIds: ['ok-red-old'] }];
  assert.deepEqual((await certify({ session: createCertificationSession(), phase: 'tip', pendingChanges: [{ id: 'ch-one', claimId: 'B2' }], claims: tipClaims, jobs: 1 })).failedClaimIds.sort(), ['B1', 'B2']);
  assert.deepEqual((await certify({ session: createCertificationSession(), phase: 'tip', failFast: true, pendingChanges: [{ id: 'ch-one', claimId: 'B2' }], claims: tipClaims, jobs: 1 })).evaluatedClaimIds, ['B1']);

  store.putClaim({ id: 'CHG-C', state: 'ARMED', requiredProbeIds: ['ok-v2'] });
  store.putChallenge({ id: 'CHAL-OLD', claimId: 'CHG-C', candidateSha: 'old-sha', baseSha: 'base-sha', proberVendor: 'other', testCommand: 'true' }, 'CONTESTED');
  assert.deepEqual([isContestedChange(store, { claimId: 'CHG-C', headCommit: 'old-sha' }), isContestedChange(store, { claimId: 'CHG-C', headCommit: 'new-sha' })], [true, false]);

  store.putProbe({ id: 'prov-u', cwd: 'does-not-exist', command: 'true' });
  store.putProbe({ id: 'prov-g', command: 'true' });
  store.putClaim({ id: 'PU', state: 'PROVEN', requiredProbeIds: ['prov-u'], provisionalAt: commitSha });
  store.putClaim({ id: 'PG', state: 'PROVEN', requiredProbeIds: ['prov-g'], provisionalAt: commitSha });
  const settled = await settleProvisionalClaims({ store, repoDir, advancedTo: commitSha, jobs: 1 });
  assert.deepEqual([settled.landedClaimIds, settled.retainedMootClaimIds, store.getClaim('PG').state], [['PROV'], ['MOOT-PROV'], 'PROVEN']);
  assert.ok(settled.unknownClaimIds.includes('PU') && settled.unknownClaimIds.includes('PG'));

  const mixDir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-loop-mix-'));
  t.after(() => fs.rmSync(mixDir, { recursive: true, force: true }));
  const baseSafe = path.join(mixDir, 'rt-base'), linkBase = path.join(mixDir, 'rt-link');
  fs.mkdirSync(baseSafe, { mode: 0o755 });
  ensureSafeRuntimeBaseDir(baseSafe);
  assert.equal(fs.lstatSync(baseSafe).mode & 0o077, 0);
  fs.symlinkSync(baseSafe, linkBase);
  assert.throws(() => ensureSafeRuntimeBaseDir(linkBase), /Unsafe shared runtime directory ownership/);

  const mixOk = { id: 'ch-mix-ok', claimId: 'MIX-OK', headCommit: commitSha, baseCommit: commitSha, writes: ['a.js'], reads: [], contractHashes: {} };
  const mixCon = { id: 'ch-mix-con', claimId: 'MIX-CON', headCommit: commitSha, baseCommit: commitSha, writes: ['b.js'], reads: [], contractHashes: {} };
  store.putClaim({ id: 'MIX-OK', state: 'PROVEN', requiredProbeIds: ['ok-v2'] });
  store.putClaim({ id: 'MIX-CON', state: 'CONTESTED', requiredProbeIds: ['ok-v2'] });
  store.putChange(mixOk); store.putChange(mixCon);
  store.recordAdmission({ changeId: mixOk.id, claimId: 'MIX-OK', baseSha: commitSha, parentSha: commitSha, integratedSha: commitSha, treeSha: 'tree-mix-ok' });
  store.recordAdmission({ changeId: mixCon.id, claimId: 'MIX-CON', baseSha: commitSha, parentSha: commitSha, integratedSha: commitSha, treeSha: 'tree-mix-con' });
  const beforeMix = store.listAdmissions({ unpromotedOnly: true }).map(r => r.changeId);
  const mixRes = await advanceVerifiedTrain({ store, repoDir, pendingChanges: [mixOk, mixCon], batchVerifierFn: async () => { throw new Error('must not verify'); } });
  assert.deepEqual([mixRes.advancedTo, mixRes.promotedIds, mixRes.conflicts], [null, [], [{ changeIds: ['ch-mix-con'], reason: 'contested-claim' }]]);
  assert.deepEqual(store.listAdmissions({ unpromotedOnly: true }).map(r => r.changeId), beforeMix);
});

test('a batch isolates writes to tracked files and Git refs and refreshes tags on the next call', async t => {
  const { store, repoDir, git, commitSha, root } = q1Fixture(t);
  git('tag', 'v1');
  const trace = path.join(root, 'trace'), prev = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  t.after(() => { if (prev === undefined) delete process.env.GIT_TRACE2_EVENT; else process.env.GIT_TRACE2_EVENT = prev; });
  const gitRefs = ['refs/tags/*'];
  store.putProbe({ id: 'writer', gitRefs, command: 'echo dirty > pkg-a/value && git add . && git tag private' });
  store.putProbe({ id: 'reader', gitRefs, command: 'git diff --quiet HEAD && git tag' });
  const run = () => evaluateClaimProbes({ store, repoDir, commitSha, claim: { requiredProbeIds: ['writer', 'reader'] }, jobs: 1 });
  const first = await run();
  assert.deepEqual([first.verdict, first.receipts[1].stdoutPreview], ['PASS', 'v1']);
  const starts = fs.readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse).filter(e => e.event === 'start');
  for (const arg of ['for-each-ref', 'read-tree', 'ls-tree', commitSha + '^{commit}']) assert.equal(starts.filter(e => e.argv.includes(arg)).length, 1, arg);
  git('tag', 'v2');
  const second = await run();
  assert.deepEqual([second.cacheHits, second.receipts[1].stdoutPreview], [0, 'v1\nv2']);
});

// ---------------------------------------------------------------- context pack contracts

const storeWith = (store, overrides) => Object.assign(Object.create(store), overrides);

test('context pack pins contracts in the dynamic task head while keeping stablePrefix byte-identical', (t) => {
  const { store, repoDir } = repoWithStore(t, {
    'src/auth/login.mjs': 'export function login(user) { return Boolean(user); }\n',
    'src/billing/invoice.mjs': 'export const BILLING_ONLY = 1;\n',
    'alphax-kernel/k1.js': 'export const k1 = 1;\n',
  });
  ingestOwnerDirective(store, { id: 'D-PROTECT', wordId: 'W-f771d50ed6', rawText: 'Never rewrite the regression suites', kind: 'non-goal', denyWrites: ['test/oracle-intent.test.mjs'] });
  const auth = store.putContract({ id: 'auth', owns: ['src/auth'], exports: ['login', 'logout'], clauses: [{ id: 'auth-1', text: 'login(user) returns a boolean' }] });
  const billing = store.putContract({ id: 'billing', owns: ['src/billing'], exports: ['invoice'] });
  const kernel = store.putContract({ id: 'kernel-api', owns: ['alphax-kernel/**'] });
  const stored = store.putClaim({ id: 'C-login', title: 'Login rejects empty users', scope: ['src/auth'], writeScope: ['src/auth/**'] });
  const contractLines = p => p.dynamicTask.split('\n').filter(l => l.startsWith('CONTRACT ['));
  const authLine = `CONTRACT [auth] (${auth.hash.slice(0, 10)}, frozen): owns src/auth · exports login, logout`;
  const kernelLine = `CONTRACT [kernel-api] (${kernel.hash.slice(0, 10)}, frozen): owns alphax-kernel/**`;

  const plain = compileContextPack({ store, repoDir, claim: stored });
  const citing = compileContextPack({ store, repoDir, claim: { ...stored, contracts: ['kernel-api'] } });
  assert.deepEqual([contractLines(plain), contractLines(citing)], [[authLine], [kernelLine, authLine]]);
  assert.equal(citing.stablePrefix, plain.stablePrefix);
  assert.equal(citing.stablePrefix.includes('CONTRACT ['), false);
  assert.equal(citing.dynamicTask.includes(`CONTRACT [billing] (${billing.hash.slice(0, 10)}`), false);
  assert.deepEqual(contractLines(compileContextPack({ store, repoDir, claim: { id: 'C-docs', title: 'Docs', scope: ['docs'] } })), []);

  const many = Array.from({ length: 15 }, (_, i) => `e${i + 1}`);
  const wide = Array.from({ length: 40 }, (_, i) => `src/auth/generated/module-${i}`);
  const shaped = storeWith(store, { listContracts: () => [
    { ...normalizeContract({ id: 'draft', hash: 'abcdef0123456789', owns: ['src/auth/draft'], exports: ['a'] }), frozen: false },
    { ...normalizeContract({ id: 'surface', hash: '0123456789abcdef', owns: ['src/auth'], exports: many }), frozen: true },
    normalizeContract({ id: 'wide', hash: 'ffffffffffffffff', owns: wide, exports: ['w'] }),
  ] });
  const shapedLines = contractLines(compileContextPack({ store: shaped, repoDir, claim: stored }));
  assert.equal(shapedLines[0], 'CONTRACT [draft] (abcdef0123): owns src/auth/draft · exports a');
  assert.equal(shapedLines[1], `CONTRACT [surface] (0123456789, frozen): owns src/auth · exports ${many.slice(0, 12).join(', ')}`);
  assert.deepEqual([shapedLines[2].length, shapedLines[2].endsWith('…')], [320, true]);

  const crowd = storeWith(store, { listContracts: () => [
    ...Array.from({ length: 10 }, (_, i) => normalizeContract({ id: `part-${i}`, hash: `${i}`.repeat(16), owns: [`src/auth/part-${i}`] })),
    normalizeContract({ id: 'zz-cited', hash: 'c'.repeat(16), owns: ['elsewhere'], exports: ['api'] }),
  ] });
  const crowded = compileContextPack({ store: crowd, repoDir, claim: { ...stored, contracts: ['zz-cited'] } });
  assert.deepEqual(contractLines(crowded).map(l => /^CONTRACT \[([^\]]+)\]/.exec(l)[1]), ['zz-cited', 'part-0', 'part-1', 'part-2', 'part-3', 'part-4', 'part-5', 'part-6']);
  assert.ok(crowded.dynamicTask.includes('\n[+3 more pinned contracts not shown]\n'));
});

// ---------------------------------------------------------------- contract graph width & surface pinning

const wire = 'export const send = () => 1;\nexport const ack = true;\n';
const breaking = wire.replace('send', 'publish');
const contract = { id: 'C-WIRE', owns: ['wire.mjs'] };

function q3Fixture(t) {
  const fx = repoWithStore(t, { 'wire.mjs': wire, 'a.mjs': 'export const a = 0;\n' });
  fx.store.setVerifiedHead(fx.baseSha, null); fx.store.setCandidateHead(fx.baseSha, null);
  const change = (id, files, claim = {}) => {
    fx.store.putClaim({ id, state: 'ARMED', ...claim });
    const headCommit = fx.commitUpdates(files, 'test');
    fx.git('checkout', '-q', '--detach', fx.baseSha);
    return fx.store.putChange({ id: 'change-' + id, claimId: id, baseCommit: fx.baseSha, headCommit, writes: Object.keys(files) });
  };
  return { ...fx, change, admit: (chg, options) => admitToCandidateTrain({ store: fx.store, repoDir: fx.repoDir, change: chg, verifyRebasedFn: assert.fail, ...options }) };
}

test('commit-pinned surfaces, wave width bottlenecks and missing/cycle detection', t => {
  const { store, repoDir, baseSha, git, change } = q3Fixture(t);
  const next = change('EDIT', { 'wire.mjs': breaking });
  fs.writeFileSync(path.join(repoDir, 'wire.mjs'), 'export const staged = 1;'); git('add', 'wire.mjs');
  fs.writeFileSync(path.join(repoDir, 'wire.mjs'), 'export const dirty = 2;');
  assert.deepEqual(extractCommitContractSurface(repoDir, baseSha, contract.owns), { exports: { 'wire.mjs': ['ack', 'send'] }, flatExports: ['wire.mjs:ack', 'wire.mjs:send'], hash: sha256({ 'wire.mjs': ['ack', 'send'] }) });
  assert.deepEqual(extractCommitContractSurface(repoDir, next.headCommit, ['*.mjs']).flatExports, ['a.mjs:a', 'wire.mjs:ack', 'wire.mjs:publish']);

  const fxW = q3Fixture(t);
  const provider = { id: 'WIRE-IMPL', scope: ['wire.mjs'] };
  const consumers = ['OPS', 'VARA'].map(id => ({ id, scope: [id + '.mjs'] }));
  const serial = [provider, ...consumers.map(c => ({ ...c, after: [provider.id] }))];
  const before = analyzeWorkGraphWidth(serial);
  assert.deepEqual([before.levels, before.maxParallelWidth, before.criticalPathDepth, before.parallelismRatio], [[['WIRE-IMPL'], ['OPS', 'VARA']], 2, 2, 1.5]);
  assert.deepEqual(before.serialBottlenecks, [{ claimId: 'WIRE-IMPL', dependentsCount: 2, suggestedContractScope: ['wire.mjs'] }]);
  fxW.store.putContract({ ...contract, pinnedSha: fxW.baseSha });
  assert.deepEqual(analyzeWorkGraphWidth(serial, fxW.store.listContracts()).serialBottlenecks, []);
  for (const c of [provider, ...consumers]) {
    const probe = fxW.store.putProbe({ id: 'probe-' + c.id, command: 'grep -q ready ' + c.scope[0] });
    fxW.store.putClaim({ ...c, requiredProbeIds: [probe.id], contracts: ['C-WIRE'], risk: 0.1 });
  }
  const after = analyzeWorkGraphWidth(fxW.store.listClaims(), fxW.store.listContracts());
  assert.deepEqual([after.readyNowIds, after.maxParallelWidth, after.criticalPathDepth, after.contractCoverageRatio], [['OPS', 'VARA', 'WIRE-IMPL'], 3, 1, 1]);

  const claims = [{ id: 'old', state: 'LANDED' }, { id: 'ready', state: 'REPAIR', after: ['old'] }, { id: 'wait', state: 'OPEN', after: ['missing'] }, { id: 'child', state: 'ARMED', after: ['wait'] }];
  const partial = analyzeWorkGraphWidth(claims);
  assert.deepEqual([partial.hasCycle, partial.blockedIds, partial.levels], [false, ['child', 'wait'], [['ready']]]);
  const cycle = analyzeWorkGraphWidth([...claims, { id: 'loop', state: 'OPEN', after: ['loop'] }]);
  assert.deepEqual([cycle.hasCycle, cycle.blockedIds, analyzeWorkGraphWidth([]).parallelismRatio], [true, ['child', 'loop', 'wait'], 1]);
});

test('frozen export drift, atomic authorized re-pin with OCC, lock-time freeze and rename-carried drift', async t => {
  const { store, baseSha, admit, change } = q3Fixture(t);
  store.putContract(contract);
  const edit = change('BREAK', { 'wire.mjs': breaking });
  const res = await admit({ ...edit, writes: [] }, { recordJournal: true });
  assert.deepEqual([res.admitted, res.reason, res.mergeOnly, res.violations[0].removedExports, res.violations[0].addedExports], [false, 'contract-drift', false, ['wire.mjs:send'], ['wire.mjs:publish']]);
  assert.equal((await admit(edit, { policyCheck: false })).admitted, true);

  const fx2 = q3Fixture(t);
  const initial = fx2.store.putContract({ ...contract, pinnedSha: fx2.baseSha });
  const provider = fx2.change('PROVIDER', { 'wire.mjs': breaking }, { allowContractUpdate: true });
  const consumer = fx2.change('OPS', { 'ops.mjs': 'export const ops = 1;' }, { contracts: ['C-WIRE'] });
  await assert.rejects(fx2.admit(provider, { onAdmitTx: () => { throw new Error('abort'); } }), /abort/);
  assert.deepEqual(fx2.store.getContract('C-WIRE'), initial);
  assert.equal((await fx2.admit(provider)).zeroRetest, true);
  const hash = sha256({ 'wire.mjs': ['ack', 'publish'] });
  assert.deepEqual(fx2.store.getChange(provider.id).contractHashes, { 'C-WIRE': hash });
  assert.equal((await fx2.admit(consumer, { trunkChanges: [provider], verifyRebasedFn: () => false })).reason, 'verification-failed');
  let verified;
  const ok = await fx2.admit(consumer, { trunkChanges: [fx2.store.getChange(provider.id)], verifyRebasedFn: ({ commitSha, conflicts }) => { assert.deepEqual(conflicts, ['C-WIRE']); verified = commitSha; return true; } });
  assert.deepEqual(ok, { admitted: true, zeroRetest: false, newCandidateHead: verified });

  const fx3 = q3Fixture(t);
  const e3 = fx3.change('EDIT', { 'wire.mjs': breaking });
  fx3.store.putContract({ ...contract, frozen: false });
  assert.deepEqual(checkContractSurfaces({ store: fx3.store, repoDir: fx3.repoDir, parentSha: fx3.baseSha, integratedSha: e3.headCommit, writes: e3.writes }).violations, []);
  const locked = await fx3.admit(e3, { trunkChanges: [{ writes: e3.writes }], verifyRebasedFn: () => { fx3.store.putContract({ ...contract, surfaceExports: { 'wire.mjs': ['cached'] }, pinnedSha: e3.headCommit }); return true; } });
  assert.deepEqual([locked.reason, locked.violations[0].removedExports], ['contract-drift', ['wire.mjs:cached']]);

  const fx4 = q3Fixture(t);
  fx4.store.putContract({ ...contract, owns: ['public.mjs'] });
  assert.equal((await fx4.admit(fx4.change('MOVE', { 'public.mjs': wire, 'wire.mjs': null }, { allowContractUpdate: true }))).admitted, true);
  const renamed = await fx4.admit(fx4.change('EDIT', { 'wire.mjs': breaking }), { recordJournal: true });
  assert.deepEqual([renamed.admitted, renamed.reason, renamed.mergeOnly, fx4.store.getClaim('EDIT').repairBudgetRemaining], [false, 'contract-drift', true, 1]);
});

// ---------------------------------------------------------------- red-set isolation

const FAILURE_KEYS = ['claimId', 'probeId', 'verdict', 'diagnostic', 'summary', 'witnessPath', 'durationMs'];
const POISON = { 'poison.txt': 'x\n' };
const ids = changes => changes.map(c => c.id);

function c1Fixture(t, files = { 'README.md': 'base\n' }) {
  const fx = repoWithStore(t, { '.gitignore': 'node_modules\n.venv\n', ...files });
  fx.store.setVerifiedHead(fx.baseSha, null); fx.store.setCandidateHead(fx.baseSha, null);
  const pendingChanges = [];
  const stack = async (deltas) => {
    for (const delta of deltas) {
      const id = 'c' + (pendingChanges.length + 1), own = `own/${id}.txt`;
      const baseCommit = fx.store.getFrontier().candidateHead;
      const headCommit = fx.commitUpdates({ [own]: id + '\n', ...delta }, id);
      fx.store.putProbe({ id: 'own-' + id, command: `test -f ${own}`, reads: [own] });
      fx.store.putClaim({ id: 'cl-' + id, state: 'PROVEN', requiredProbeIds: ['own-' + id] });
      const change = fx.store.putChange({ id, claimId: 'cl-' + id, baseCommit, headCommit });
      assert.equal((await admitToCandidateTrain({ store: fx.store, repoDir: fx.repoDir, change, recordJournal: true })).admitted, true);
      pendingChanges.push(change);
    }
    return pendingChanges;
  };
  const journal = () => fx.store.listAdmissions({ unpromotedOnly: true }).map(r => ({ sha: r.integratedSha, parentSha: r.parentSha }));
  const promote = (options = {}) => {
    const session = createCertificationSession(), trials = [];
    return advanceVerifiedTrain({
      store: fx.store, repoDir: fx.repoDir, pendingChanges, isolationMode: 'bisect', syncCandidate: true, ...options,
      batchVerifierFn: async (batch, commitSha, context) => {
        const result = await certifyStanding({ session, store: fx.store, repoDir: fx.repoDir, commitSha, pendingChanges, includedChangeIds: batch.map(c => c.id), preferClaimIds: context.preferClaimIds, failFast: context.failFast, onlyClaimIds: context.onlyClaimIds });
        trials.push({ phase: context.phase, sha: commitSha, size: batch.length, context, result });
        return result;
      },
    }).then(result => ({ result, trials, session }));
  };
  const standing = (id, probes) => { for (const p of probes) fx.store.putProbe(p); return fx.store.putClaim({ id, state: 'LANDED', requiredProbeIds: probes.map(p => p.id) }); };
  return { ...fx, commit: fx.commitUpdates, pendingChanges, stack, journal, promote, standing, certify: o => certifyStanding({ store: fx.store, repoDir: fx.repoDir, commitSha: fx.baseSha, ...o }) };
}

test('red-set isolation convicts suspect pair in 2 runs, never certifies from green prefix, and supports boolean/certification verifiers', async t => {
  const fx = c1Fixture(t, { 'stable.txt': 'stable\n' });
  fx.standing('SLOW', ['one', 'two', 'three'].map(id => ({ id, reads: ['stable.txt'], command: 'grep -q stable stable.txt' })));
  fx.standing('GUARD', [{ id: 'guard', reads: ['poison.txt'], command: 'test ! -e poison.txt' }]);
  const pending = await fx.stack(Array.from({ length: 12 }, (_, i) => (i === 8 ? POISON : {})));
  const { result, trials } = await fx.promote();
  assert.deepEqual(trials.map(tr => [tr.phase, tr.size, tr.result.verdict]), [['tip', 12, 'FAIL'], ['prefix', 9, 'FAIL'], ['prefix', 8, 'PASS'], ['tip', 11, 'PASS']]);
  assert.deepEqual([trials[1].context.onlyClaimIds, trials[1].result.probeRuns, trials[3].result.probeRuns], [['GUARD'], 0, 0]);
  assert.deepEqual(result.promotedIds, ids(pending).filter(i => i !== 'c9'));

  const fx2 = c1Fixture(t);
  fx2.standing('GUARD', [{ id: 'guard', reads: ['poison.txt', 'decoy.txt'], command: 'test ! -e poison.txt' }]);
  const p2w = await fx2.stack([{}, {}, {}, {}, {}, POISON, { 'decoy.txt': 'd\n' }, {}]);
  const wRes = await fx2.promote();
  assert.deepEqual(wRes.trials.map(tr => [tr.phase, tr.size, tr.result.verdict]), [
    ['tip', 8, 'FAIL'], ['prefix', 7, 'FAIL'], ['prefix', 6, 'FAIL'],
    ['prefix', 3, 'PASS'], ['prefix', 4, 'PASS'], ['prefix', 5, 'PASS'], ['tip', 7, 'PASS'],
  ]);
  assert.deepEqual([wRes.result.conflicts, wRes.result.promotedIds], [[{ changeIds: ['c6'], reason: 'verification-failed' }], ids(p2w).filter(i => i !== 'c6')]);

  const fxOwn = c1Fixture(t);
  await fxOwn.stack([{}, {}, {}, {}, {}, { 'own/c5.txt': 'c5\nedited\n' }]);
  fxOwn.store.putProbe({ id: 'own-c5', reads: ['own/c5.txt'], command: 'grep -q fixed own/c5.txt' });
  const prefix4 = fxOwn.journal()[3].sha;
  const oRes = await fxOwn.promote();
  assert.deepEqual(oRes.trials.map(tr => [tr.phase, tr.size, tr.result.verdict, tr.result.evaluatedClaimIds.length]),
    [['tip', 6, 'FAIL', 6], ['prefix', 5, 'FAIL', 1], ['prefix', 4, 'PASS', 0], ['tip', 4, 'PASS', 4]]);
  assert.deepEqual([oRes.result.promotedIds, oRes.result.deferredRebaseIds, oRes.result.advancedTo], [['c1', 'c2', 'c3', 'c4'], ['c6'], prefix4]);

  const fxInt = c1Fixture(t);
  fxInt.standing('X', [{ id: 'x', reads: ['poison.txt'], command: 'test ! -e poison.txt' }]);
  fxInt.standing('W', [{ id: 'w', reads: ['w-broken.txt', 'w-fixed.txt'], command: 'test ! -e w-broken.txt || test -e w-fixed.txt' }]);
  await fxInt.stack([{}, { 'w-broken.txt': 'b\n' }, {}, { 'w-fixed.txt': 'f\n', ...POISON }]);
  const prefix3 = fxInt.journal()[2].sha;
  const r2 = await fxInt.promote();
  assert.deepEqual(r2.trials.filter(tr => tr.sha === prefix3).map(tr => [tr.phase, tr.result.verdict, tr.result.evaluatedClaimIds.includes('W')]), [['prefix', 'PASS', false], ['tip', 'FAIL', true]]);
  assert.deepEqual(r2.result.promotedIds, ['c1', 'c3']);

  const fx3 = c1Fixture(t);
  const p3 = await fx3.stack([{}, {}, {}, {}]);
  const failure = { claimId: 'X', probeId: 'x', verdict: 'FAIL', diagnostic: 'Error: x', summary: 'Probe x failed (exit 1): Error: x', witnessPath: null, durationMs: 1 };
  const red = await advanceVerifiedTrain({ store: fx3.store, repoDir: fx3.repoDir, pendingChanges: p3, syncCandidate: true, batchVerifierFn: async () => ({ passed: false, failedClaimIds: ['X'], failures: [failure] }) });
  assert.deepEqual([red.conflicts, red.tipFailures], [[{ changeIds: [], reason: 'base-red' }], [failure]]);
  for (const ans of [{ passed: false, unknownClaimIds: ['X'] }, { verdict: 'MAYBE', passed: true }, {}, null]) {
    assert.equal((await advanceVerifiedTrain({ store: fx3.store, repoDir: fx3.repoDir, pendingChanges: p3, batchVerifierFn: async () => ans })).infraBlocked, true);
  }
});

test('certifyStanding streams failures immediately, redacts holdouts, and honors demoted/soak tiers', async t => {
  const { store, root, certify, repoDir, baseSha } = c1Fixture(t);
  const release = path.join(root, 'release');
  store.putProbe({ id: 'fast-red', command: 'echo "Error: boom" >&2; exit 3' });
  store.putProbe({ id: 'slow-green', command: `i=0; while [ ! -e "${release}" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done; test -e "${release}"` });
  store.putProbe({ id: 'hidden', holdout: true, command: 'echo "Error: secret case" >&2; exit 1' });
  const streamed = [];
  const res = await certify({
    claims: [{ id: 'SLOW', requiredProbeIds: ['slow-green'] }, { id: 'RED', requiredProbeIds: ['fast-red', 'hidden'] }],
    jobs: 4, verifyCmd: 'echo "FAIL global" && exit 1',
    onFailure: f => { streamed.push({ failure: f, slowDone: fs.existsSync(release) }); if (f.probeId === 'fast-red') fs.writeFileSync(release, ''); },
  });
  assert.deepEqual(res.failures, streamed.map(e => e.failure));
  for (const f of res.failures) assert.deepEqual(Object.keys(f), FAILURE_KEYS);
  const of = id => streamed.find(e => e.failure.probeId === id);
  assert.deepEqual([of('fast-red').slowDone, of('P-GLOBAL-VERIFY-CMD').slowDone], [false, true]);
  assert.deepEqual([of('hidden').failure.diagnostic, of('hidden').failure.summary, of('hidden').failure.witnessPath], ['', 'Holdout failed', null]);

  const fx2 = c1Fixture(t);
  const ran = id => fs.existsSync(path.join(fx2.root, 'ran-' + id));
  const probe = (id, tier, exit) => fx2.store.putProbe({ id, tier, command: `touch "${fx2.root}/ran-${id}"; exit ${exit}` });
  probe('a', undefined, 0); probe('d', 'demoted', 1); probe('s', 'soak', 1);
  const claims = [{ id: 'MIXED', requiredProbeIds: ['a', 'd'] }, { id: 'DORMANT', requiredProbeIds: ['s'] }, { id: 'ACTIVE', requiredProbeIds: ['a'] }];
  const routine = await fx2.certify({ claims });
  assert.deepEqual([routine.verdict, routine.evaluatedClaimIds, ran('d'), ran('s')], ['PASS', ['MIXED', 'ACTIVE'], false, false]);
  assert.deepEqual((await fx2.certify({ claims, onlyClaimIds: ['MIXED'], verifyCmd: 'false' })).evaluatedClaimIds, ['MIXED']);
  assert.deepEqual((await fx2.certify({ claims, onlyClaimIds: new Set(['ACTIVE', 'global:verify-cmd']), verifyCmd: 'false' })).globalReceipt.verdict, 'FAIL');
  assert.deepEqual((await fx2.certify({ claims, onlyClaimIds: [] })).evaluatedClaimIds, []);
  assert.deepEqual((await fx2.certify({ claims, onlyClaimIds: ['DORMANT'] })).failedClaimIds, ['DORMANT']);
  assert.deepEqual((await fx2.certify({ claims, includeDemoted: true })).failedClaimIds, ['MIXED', 'DORMANT']);
  fx2.store.putClaim({ id: 'PROVISIONAL', state: 'PROVEN', requiredProbeIds: ['a', 's'] });
  fx2.store.putClaim({ id: 'READY', state: 'PROVEN', requiredProbeIds: ['a'] });
  const settled = await settleProvisionalClaims({ store: fx2.store, repoDir: fx2.repoDir, advancedTo: fx2.baseSha });
  assert.deepEqual([settled.landedClaimIds, settled.evictedClaimIds], [['READY'], ['PROVISIONAL']]);
  assert.deepEqual([PROBE_TIERS, Object.isFrozen(PROBE_TIERS), normalizeProbe({ id: 'p', command: 'true', tier: 'nightly' }).tier, normalizeClaim({ id: 'c', consolidate: 'yes' }).consolidate], [['active', 'demoted', 'soak'], true, 'active', true]);
  assert.equal(computeEvidenceKey({ probeId: 'P-1', command: 'npm test', inputClosureHash: 'abc' }), '317f27685f833a42df304f55e1f16dcb40fc5e85942c7585b21131da1068796c');
});

test('one tree diff serves fences, contracts and suspects: byte-exact, both sides of a move, sorted and unique', t => {
  const { repoDir, commit, git, baseSha } = c1Fixture(t, { 'moved.txt': 'm\n', 'gone.txt': 'g\n', 'tool.sh': '#!/bin/sh\n', 'kept.txt': 'k\n' });
  const odd = ['sp ace.txt', 'ta\tb.txt', 'quo"te.txt', 'new\nline.txt', 'ünï.txt', 'back\\slash.txt', 'dir/nested.txt'];
  git('mv', 'moved.txt', 'renamed.txt');
  fs.chmodSync(path.join(repoDir, 'tool.sh'), 0o755);
  const head = commit({ 'gone.txt': null, ...Object.fromEntries(odd.map(name => [name, name])) });
  const expected = [...odd, 'gone.txt', 'moved.txt', 'renamed.txt', 'tool.sh'].sort();
  assert.deepEqual(collectCommitChangedPaths(repoDir, baseSha, head), expected);
  assert.deepEqual(collectChangedFiles(repoDir, baseSha, head), expected);
  assert.deepEqual(collectCommitChangedPaths(repoDir, null, head), expected);
  assert.deepEqual(collectCommitChangedPaths(repoDir, undefined, baseSha), ['.gitignore', 'gone.txt', 'kept.txt', 'moved.txt', 'tool.sh']);
  assert.deepEqual(collectCommitChangedPaths(repoDir, head, head), []);
  git('checkout', '-q', '-b', 'side', baseSha);
  commit({ 'side.txt': 's\n' });
  git('checkout', '-q', 'main');
  git('merge', '-q', '--no-ff', '-m', 'merge', 'side');
  assert.deepEqual(collectCommitChangedPaths(repoDir, null, git('rev-parse', 'HEAD')), ['side.txt']);
  for (const [from, to] of [['--output=/tmp/x', head], [baseSha, '--output=/tmp/x'], [baseSha, ''], [baseSha, null]]) assert.throws(() => collectCommitChangedPaths(repoDir, from, to), RangeError);
  for (const file of ['runners.mjs', 'train.mjs']) {
    const source = fs.readFileSync(new URL('../src/' + file, import.meta.url), 'utf8');
    assert.match(source, /collectCommitChangedPaths/);
    assert.doesNotMatch(source, /diff-tree/);
  }
});

// ---------------------------------------------------------------- @SEAMS compilation, symbol where & ledger integrity

const selfRoot = path.resolve(import.meta.dirname, '..');
const selfPack = (scope, options = {}) => compileContextPack({ repoDir: selfRoot, store: { listDecisions: () => [] }, tokenBudget: 3000, options, claim: { id: 'Q5', title: 'README self-loop kernel train', scope } });
const c2Fixture = (t) => { const fx = createTempGitRepoFixture(t); return { repoDir: fx.repoDir, git: fx.git, write: fx.write, commit: changes => fx.commit('fixture', changes) }; };

test('scheduler seams include injected hooks and inbound consumers without changing the shared prefix', () => {
  const graph = scanModuleGraph(selfRoot);
  const focalFiles = ['src/scheduler.mjs'];
  const { seams, lines } = compileSeamMap(graph, focalFiles, { maxSeams: 25 });
  assert.ok(new Set(seams.map(s => s.symbol)).size >= 10 && seams.length <= 25 && lines.length === seams.length);
  assert.ok(lines.every(line => line.split(/\s+/).length < 40));
  assert.deepEqual(compileSeamMap({ graph, focalFiles: ['./src/sched'], maxSeams: 25 }), { seams, lines });
  assert.ok(seams.some(s => s.symbol === 'compileContextPack' && s.defFile === 'src/pack.mjs'));
  assert.ok(seams.some(s => s.symbol === 'admitClaims' && s.direction === 'inbound' && s.sites.includes('src/cli.mjs')));
  assert.ok(seams.some(s => s.symbol === 'reapTickets' && s.direction === 'inbound' && s.sites.includes('src/cli.mjs')));
  const batchSeam = seams.find(s => s.symbol === 'admitBatch');
  assert.deepEqual([batchSeam.direction, batchSeam.defFile, batchSeam.sites], ['outbound', 'src/train.mjs', focalFiles]);
  const plain = selfPack(focalFiles), enriched = selfPack(focalFiles, { seamLines: lines });
  assert.deepEqual([enriched.stablePrefix, enriched.prefixHash], [plain.stablePrefix, plain.prefixHash]);
  assert.ok(!plain.fullPrompt.includes('@SEAMS') && enriched.dynamicTask.includes('## Architecture Seams (@SEAMS)'));
});

test('Q5 gives both implementation files space before Markdown and outline omits constant blocks already shown verbatim', t => {
  const p = selfPack(['src/probe.mjs', 'src/train.mjs', 'README.md']);
  assert.ok(p.estimatedTokens <= 3000);
  assert.deepEqual(p.filesIncluded.slice(0, 2), ['src/probe.mjs', 'src/train.mjs']);
  const [outline] = p.dynamicTask.split('## Cone files');
  assert.match(outline, /L\d+: export function createCertificationSession/);
  assert.match(outline, /L\d+: export async function certifyStanding/);
  assert.ok(outline.indexOf('certifyStanding') < outline.indexOf('function memoSet'));

  const { repoDir, write } = c2Fixture(t);
  write('module.mjs', ['const LIMIT = 10;', 'let count = 0;', 'function internal() {', '}', 'export class Public {', '}', ...Array(300).fill('// filler')].join('\n'));
  const mp = compileContextPack({ store: { listDecisions: () => [] }, repoDir, tokenBudget: 800, claim: { id: 'outline', scope: ['module.mjs'] } });
  assert.equal(mp.dynamicTask.match(/const LIMIT/g).length, 1);
  assert.equal(mp.dynamicTask.match(/let count/g).length, 1);
  assert.match(mp.dynamicTask, /L5: export class Public\nL3: function internal/);
});

test('compileSeamMap resolves aliases and default exports and compileContextPack prioritizes code before markdown', t => {
  const f2 = c2Fixture(t);
  f2.write('api.mjs', 'export default function renderView() {}\nexport function parseData() {}\n');
  f2.write('app.mjs', "import render, { parseData as parse } from './api.mjs';\nrender(parse());\n");
  f2.write('README.markdown', 'Short guide');
  assert.deepEqual(compileSeamMap(scanModuleGraph(f2.repoDir), ['app.mjs']).seams.map(s => s.symbol).sort(), ['parseData', 'renderView']);
  assert.deepEqual(compileContextPack({ store: { listDecisions: () => [] }, repoDir: f2.repoDir, claim: { id: 'tiny', scope: ['README.markdown', 'app.mjs'] } }).filesIncluded, ['app.mjs', 'README.markdown']);
});

test('Q1 x Q3 detects changed signatures in both directions and ledger audits verbatim owner inputs', t => {
  const { repoDir, git, commit } = c2Fixture(t);
  const baseSha = commit({ 'probe.mjs': 'export function certifyStanding({ session }) {}\nexport const legacy = 1;', 'scheduler.mjs': 'export function runTick() {}', 'untouched.mjs': 'hooks.certifyStanding();' });
  const changeASha = commit({ 'probe.mjs': 'export function certifyStanding({\n  session, options\n}) { hooks.runTick(); }\nexport class Session {}' });
  git('checkout', '-q', '--detach', baseSha);
  const changeBSha = commit({ 'scheduler.mjs': "import { legacy as old, Session } from './probe.mjs';\nexport function runTick(input) { hooks.certifyStanding(input); }" });
  assert.ok(scanCommitGraph(repoDir, changeBSha).nodes.get('scheduler.mjs').references.includes('certifyStanding'));
  const result = detectCrossChangeSeams(repoDir, baseSha, changeASha, changeBSha);
  assert.deepEqual(result.seams, [...['Session', 'certifyStanding', 'legacy'].map(symbol => ({ symbol, direction: 'A->B', providerFile: 'probe.mjs', consumerFile: 'scheduler.mjs' })), { symbol: 'runTick', direction: 'B->A', providerFile: 'scheduler.mjs', consumerFile: 'probe.mjs' }]);
  git('checkout', '-q', '--detach', baseSha);
  assert.deepEqual(detectCrossChangeSeams(repoDir, baseSha, commit({ 'probe.mjs': 'export function certifyStanding({ session }) { return 42; }\nexport const legacy = 1;' }), changeBSha), { hasCrossSeam: false, seams: [] });

  const owner = { id: 'O', status: 'live', tier: 'owner_directive', sourceWordId: 'W', text: '原文', scope: ['src'] };
  const cards = [owner, { id: 'F', status: 'live', scope: ['*'], denyWrites: ['test'] }, { id: 'P', status: 'live', scope: [], probeIds: ['live'] }, { id: 'U', status: 'live', scope: [] }, { id: 'A', status: 'assumed', scope: [] }];
  const store = { listDecisions: ({ statuses }) => cards.filter(d => statuses.includes(d.status)), getProbe: id => (id === 'live' ? { id } : null) };
  assert.deepEqual(verifyDecisionLedgerIntegrity(store, { recordedWords: { W: '原文' } }), { ok: true, violations: [], deadProbeRefs: [], unscopedDecisionIds: ['F', 'P', 'U'], liveCount: 4, scopedOrExecutableCount: 3, page0ScopedRatio: 0.75 });
  owner.text = '改写';
  assert.equal(verifyDecisionLedgerIntegrity(store, { recordedWords: new Map([['W', '原文']]) }).ok, false);
  owner.sourceSha256 = sha256('原文');
  assert.equal(verifyDecisionLedgerIntegrity(store).violations[0].decisionId, 'O');
  owner.text = '原文';
  cards.at(-1).probeIds = ['gone'];
  assert.deepEqual(verifyDecisionLedgerIntegrity(store, { recordedWords: { W: '原文' } }).deadProbeRefs, [{ decisionId: 'A', probeId: 'gone' }]);
  delete owner.sourceWordId;
  owner.text = '<paseo-message>not owner input</paseo-message>';
  delete owner.sourceSha256;
  assert.equal(verifyDecisionLedgerIntegrity(store).violations.length, 2);
});

test('rust pub extraction & signature-level contract freeze catch signature drift and ignore bodies and comments', t => {
  const spiLib = `
/// Doc comment v1
pub trait MailConnector { fn send(&self, msg: Message) -> Result<(), String>; }
pub struct Message { pub to: String, secret: bool }
impl Message {
    pub fn new(to: String) -> Self { Self { to, secret: false } }
    pub(crate) fn hidden(&self) -> bool { self.secret }
}
pub enum Status { Ok, Err(String) }
pub type MailId = u64;
pub const MAX_BYTES: usize = 1024;
pub async fn ping(id: MailId) -> bool { id > 0 }
pub use self::sub::{Alpha, Beta as SpiBeta};
pub(crate) fn internal_only() {}
#[cfg(test)]
pub mod tests { pub fn test_helper() {} }
`;
  const { repoDir, store, baseSha, commitUpdates } = repoWithStore(t, {
    'crates/spi/Cargo.toml': '[package]\nname = "acme-spi"\nversion = "0.1.0"\n',
    'crates/spi/src/lib.rs': spiLib, 'crates/spi/src/sub.rs': 'pub struct Alpha;\npub struct Beta;\n',
    'wire.js': 'export function send(a, b) { return a + b; }\n',
  });
  const base = extractCommitContractSurface(repoDir, baseSha, ['crates/spi/src/lib.rs'], { includeSignatures: true });
  assert.deepEqual(base.exports['crates/spi/src/lib.rs'], ['Alpha', 'MAX_BYTES', 'MailConnector', 'MailId', 'Message', 'Message::new', 'SpiBeta', 'Status', 'ping']);
  const benignSha = commitUpdates({ 'crates/spi/src/lib.rs': spiLib.replace('Doc comment v1', 'Doc v2').replace('{ id > 0 }', '{\n    // refactored\n    id != 0\n}') }, 'benign');
  assert.equal(extractCommitContractSurface(repoDir, benignSha, ['crates/spi/src/lib.rs'], { includeSignatures: true }).hash, base.hash);
  store.putContract({ id: 'C-SPI', owns: ['crates/spi/src/lib.rs'], pinnedSha: baseSha, exports: base.flatExports, surfaceExports: base.exports, surfaceSignatures: base.signatures, hash: base.hash });
  const driftSha = commitUpdates({ 'crates/spi/src/lib.rs': spiLib
    .replace('fn send(&self, msg: Message) -> Result<(), String>;', 'fn send(&self, msg: Message, retry: u8) -> Result<(), String>;')
    .replace('pub to: String,', 'pub to: Vec<String>,').replace('pub async fn ping(id: MailId) -> bool', 'pub async fn ping(id: i64) -> bool')
    .replace('pub fn new(to: String) -> Self', 'pub fn new(to: String, cc: String) -> Self') }, 'drift');
  const check = checkContractSurfaces({ store, repoDir, parentSha: baseSha, integratedSha: driftSha, writes: ['crates/spi/src/lib.rs'] });
  assert.deepEqual([check.violations.length, check.violations[0].removedExports, check.violations[0].addedExports], [1, [], []]);
  assert.deepEqual(check.violations[0].changedSignatures.map(s => s.symbol), ['crates/spi/src/lib.rs:MailConnector', 'crates/spi/src/lib.rs:Message', 'crates/spi/src/lib.rs:Message::new', 'crates/spi/src/lib.rs:ping']);

  const cliPath = path.resolve(import.meta.dirname, '../src/cli.mjs'), stateDir = path.join(repoDir, '.warp');
  const runCli = args => spawnSync(process.execPath, [cliPath, ...args, '--repo', repoDir, '--state', stateDir, '--json'], { encoding: 'utf8' });
  const rsAuto = runCli(['contract', 'freeze', '--id', 'C-RS-AUTO', '--owns', 'crates/spi/src/lib.rs', '--commit', baseSha]);
  const rsNames = runCli(['contract', 'freeze', '--id', 'C-RS-NAMES', '--owns', 'crates/spi/src/lib.rs', '--commit', baseSha, '--no-signatures']);
  const jsSig = runCli(['contract', 'freeze', '--id', 'C-JS-SIG', '--owns', 'wire.js', '--commit', baseSha, '--signatures']);
  assert.ok(rsAuto.status === 0 && JSON.parse(rsAuto.stdout).surfaceSignatures);
  assert.ok(rsNames.status === 0 && JSON.parse(rsNames.stdout).surfaceSignatures === undefined);
  assert.ok(jsSig.status === 0 && JSON.parse(jsSig.stdout).surfaceSignatures);
  const vAuto = runCli(['contract', 'verify', '--id', 'C-RS-AUTO', '--commit', driftSha]);
  assert.deepEqual([vAuto.status, JSON.parse(vAuto.stdout).contracts[0].changedSignatures.length], [1, 4]);
  assert.equal(runCli(['contract', 'verify', '--id', 'C-RS-NAMES', '--commit', driftSha]).status, 0);
  const jsDriftSha = commitUpdates({ 'wire.js': 'export function send(a, b, c) { return a + b + c; }\n' }, 'js-drift');
  const vJs = runCli(['contract', 'verify', '--id', 'C-JS-SIG', '--commit', jsDriftSha]);
  assert.deepEqual([vJs.status, JSON.parse(vJs.stdout).contracts[0].changedSignatures.map(s => s.symbol)], [1, ['wire.js:send']]);
});
