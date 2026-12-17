import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store.mjs';
import { evaluateClaimProbes, evaluateProbe } from '../src/probe.mjs';
import { buildFailureMatrix, sweepCollateralFixes } from '../src/cluster.mjs';
import { createAgentRunner, createWorktreePool } from '../src/runners.mjs';
import { runUntilIdle } from '../src/scheduler.mjs';
import { admitToCandidateTrain, advanceVerifiedTrain } from '../src/train.mjs';
import { compileAuditPack, registerAuditFindings, evaluateEntropyDue } from '../src/audit.mjs';

const product = 'src/api.mjs';
const kept = 'export function ready(n) { return n > 0; }\n';
const original = kept + 'export function legacy(x) {\n  const value = x * 100;\n  return value + 42;\n}\n';
const command = 'node --input-type=module -e "import { ready } from \'./src/api.mjs\'; if (!ready(1) || ready(0)) process.exit(1)"';
const cut = { id: 'cut', subtract: true, retire: [product + '#legacy'], scope: [product], requiredProbeIds: ['behavior'] };

function fixture(t, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-train-'));
  const repoDir = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(repoDir);
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '-b', 'main');
  const write = (file, text, dir = repoDir) => {
    const dest = path.join(dir, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (text === null) fs.unlinkSync(dest);
    else fs.writeFileSync(dest, text);
  };
  function commit(updates) {
    for (const [file, text] of Object.entries(updates)) write(file, text);
    git('add', '-A');
    git('-c', 'user.name=Tester', '-c', 'user.email=test@local', 'commit', '-m', 'test');
    return git('rev-parse', 'HEAD');
  }
  const base = commit({ [product]: original, ...files });
  let store = openStore(stateDir);
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  store.setCandidateHead(base, null);
  store.setVerifiedHead(base, null);
  store.putProbe({ id: 'behavior', command });
  const restart = () => {
    store.close();
    store = openStore(stateDir);
    return store;
  };
  const change = (claimId, updates, baseCommit = base) => store.putChange({
    id: 'chg-' + claimId, claimId, baseCommit, headCommit: commit(updates), writes: Object.keys(updates),
  });
  const admit = (change, options = {}) => admitToCandidateTrain({ store, repoDir, change, recordJournal: true, ...options });
  const run = (edits, hooks = {}) => runUntilIdle({
    repoDir, store, workPool: createWorktreePool(repoDir, path.join(root, 'worktrees')),
    runner: createAgentRunner({ scriptedBuilder({ wtDir }) {
      for (const [file, text] of Object.entries(edits)) write(file, text, wtDir);
    } }),
    hooks: { evaluateProbe, evaluateClaimProbes, buildFailureMatrix, sweepCollateralFixes, ...hooks },
    maxTicks: 4,
  });
  return { repoDir, store, restart, base, git, write, commit, change, admit, run };
}

const big = Array.from({ length: 120 }, (_, i) => 'export const field' + i + ' = ' + i + ';\n').join('');
for (const [name, edits] of [
  ['cram', { [product]: original.replaceAll('\n', ' ') }],
  ['growth', { [product]: original + 'export const extra = 1;\n' }],
  ['clone', { 'src/copy.mjs': big }],
]) {
  test('green-base scheduler refuses ' + name + ' with the same evidence as direct admission', async t => {
    const { base, store, run, admit, change } = fixture(t, { 'src/large.mjs': big });
    store.putClaim({ ...cut, scope: ['src'], retire: [], repairBudgetRemaining: 0 });
    const refusal = await admit(change(cut.id, edits));
    assert.equal(refusal.admitted, false);
    assert.ok(refusal.violations.length);
    const { ticks } = await run(edits);
    assert.deepEqual(ticks[0].mooted, []);
    assert.equal(store.getClaim(cut.id).state, 'QUARANTINE');
    assert.equal(store.getClaim(cut.id).lastFailureSummary, refusal.detail);
    assert.deepEqual(store.getFrontier(), { candidateHead: base, verifiedHead: base });
  });
}

test('a green-base cut survives matrix, collateral and carry checks, receives pinned fixtures and lands', async t => {
  const { base, store, repoDir, run, git } = fixture(t);
  store.putClaim({ id: 'primary', state: 'LANDED' });
  const [claim] = registerAuditFindings(store, repoDir, { head: base, findings: [{
    scope: cut.scope, retire: cut.retire, probeIds: cut.requiredProbeIds,
  }] });
  assert.match(claim.id, /^CUT-[a-f0-9]{12}$/);
  assert.equal(claim.state, 'ARMED');
  const matrix = await buildFailureMatrix({ store, repoDir, baseSha: base, claims: [claim], evaluateProbeFn: evaluateProbe });
  assert.deepEqual(matrix.alreadySatisfiedClaimIds, []);
  const sweep = await sweepCollateralFixes({ store, repoDir, candidateSha: base, primaryClaimId: 'primary', evaluateProbeFn: evaluateProbe });
  assert.deepEqual(sweep.satisfiedClaimIds, []);
  const seen = [];
  const { ticks } = await run({ [product]: kept }, {
    discoverTestFixtures(repo, scope, options) {
      assert.deepEqual([repo, scope, options.commitSha], [repoDir, cut.scope, base]);
      return ['test/shared.mjs'];
    },
    compileContextPack({ options }) {
      seen.push(options.fixtureLines);
      return { text: 'pack' };
    },
  });
  assert.deepEqual(seen[0], ['test/shared.mjs']);
  assert.equal(store.getClaim(claim.id).state, 'LANDED', JSON.stringify(ticks));
  assert.equal(git('show', store.getFrontier().verifiedHead + ':' + product), kept.trim());
  assert.equal(store.listAuditFindings()[0].status, 'VERIFIED');
  assert.equal(store.getWaveEntropyHistory().length, 1);
  assert.equal(store.getEntropyAnchor().sha, store.getFrontier().verifiedHead);
});

test('a no-op builder cannot prove a green cleanup through the scheduler fallback', async t => {
  const { store, run } = fixture(t);
  store.putClaim({ ...cut, repairBudgetRemaining: 0 });
  await run({}, { buildFailureMatrix: undefined });
  assert.equal(store.getClaim(cut.id).state, 'QUARANTINE');
  assert.match(store.getClaim(cut.id).lastFailureSummary, /non-empty/);
});

test('integrated sibling additions cannot revive a pending symbol or path', async t => {
  const old = 'src/old.mjs';
  const { base, git, store, admit, change } = fixture(t, { [old]: 'export const old = 1;\n' });
  store.putClaim({ ...cut, retire: [...cut.retire, old] });
  const first = await admit(change(cut.id, { [product]: kept, [old]: null }));
  assert.equal(first.admitted, true);
  git('checkout', '--detach', base);
  store.putClaim({ id: 'sibling' });
  const sibling = change('sibling', { 'src/sibling.mjs': 'export { legacy } from "./api.mjs";\n' });
  assert.equal((await admit(sibling)).reason, 'pending-retirement');
  git('checkout', '--detach', first.newCandidateHead);
  store.putClaim({ id: 'revive' });
  const revive = change('revive', { [old]: 'export const old = 2;\n' }, first.newCandidateHead);
  assert.equal((await admit(revive)).reason, 'pending-retirement');
  git('checkout', '--detach', base);
  store.putClaim({ id: 'safe' });
  let checked;
  const safe = change('safe', { 'src/other.mjs': '// legacy\nexport const safe = 1;\n' });
  const result = await admit(safe, { entropyGateFn(repo, args) {
    checked = args;
    assert.equal(git('show', args.headSha + ':' + product), kept.trim());
    return { ok: true };
  } });
  assert.equal(result.admitted, true);
  assert.equal(checked.baseSha, first.newCandidateHead);
  assert.equal(checked.headSha, result.newCandidateHead);
  assert.equal(checked.stateDir, store.rootDir);
});

test('settlement checks persisted definitions even after restart and a green custom verifier', async t => {
  const { base, repoDir, store, restart, admit, change } = fixture(t);
  store.putClaim(cut);
  const candidate = change(cut.id, { [product]: kept });
  assert.equal((await admit(candidate)).admitted, true);
  const reopened = restart();
  reopened.putProbe({ id: 'behavior', command: 'true' });
  for (const isolationMode of ['ddmin', 'bisect']) {
    const result = await advanceVerifiedTrain({
      store: reopened, repoDir, pendingChanges: [candidate], isolationMode, batchVerifierFn: assert.fail,
    });
    assert.equal(result.advancedTo, null);
    assert.equal(result.conflicts[0].reason, 'witness-drift');
    assert.equal(reopened.getFrontier().verifiedHead, base);
    assert.equal(reopened.getWaveEntropyHistory().length, 0);
  }
});

test('a replay that restores a retired binding cannot pass settlement even with a green tip trial', async t => {
  const { base, repoDir, store, admit, change } = fixture(t);
  store.putClaim(cut);
  const candidate = change(cut.id, { [product]: kept });
  const first = await admit(candidate);
  assert.equal(first.admitted, true);
  store.putClaim({ id: 'replay' });
  const replay = change('replay', { 'src/other.mjs': 'export function legacy() { return 42; }' }, first.newCandidateHead);
  const result = await advanceVerifiedTrain({
    store, repoDir, pendingChanges: [candidate, replay], batchVerifierFn: async () => true,
  });
  assert.equal(result.advancedTo, null);
  assert.equal(result.conflicts[0].reason, 'pending-retirement');
  assert.equal(store.getFrontier().verifiedHead, base);
});

test('cleanup metadata survives state transitions and an unrelated red ancestor is no witness', async t => {
  const { store, base, admit, commit, change } = fixture(t, { 'other.mjs': 'export const ok = false;' });
  const parent = commit({ 'other.mjs': 'export const ok = true;' });
  store.setCandidateHead(parent, base);
  store.putProbe({ id: 'unrelated', command: 'grep -q true other.mjs' });
  const cleanup = { ...cut, requiredProbeIds: ['unrelated'], bad: base, minTokens: 1, allowClone: true, mutate: [product] };
  store.putClaim(cleanup);
  const armed = store.transitionClaim(cut.id, 'ARMED');
  for (const key of ['subtract', 'retire', 'bad', 'minTokens', 'allowClone', 'mutate']) {
    assert.deepEqual(armed[key], cleanup[key]);
  }
  const candidate = change(cut.id, { [product]: kept }, parent);
  assert.equal((await admit(candidate)).reason, 'missed-witness');
});

test('subtraction requires a useful probe or a real overlapping historical counterexample', async t => {
  const { store, base, admit, commit, change } = fixture(t, { [product]: original.replace('n > 0', 'false') });
  const parent = commit({ [product]: original });
  store.setCandidateHead(parent, base);
  const candidate = change(cut.id, { [product]: kept }, parent);
  for (const command of ['true', ':', 'exit 0']) {
    store.putProbe({ id: 'noop', command });
    store.putClaim({ ...cut, requiredProbeIds: ['noop'] });
    assert.equal((await admit(candidate)).reason, 'subtraction-vacuous');
  }
  store.putClaim({ ...cut, requiredProbeIds: ['noop'], bad: base });
  assert.equal((await admit(candidate)).reason, 'missed-witness');
  store.putClaim({ ...cut, bad: base });
  assert.equal((await admit(candidate)).admitted, true);
});

test('audit packs use pinned package history and tracked blobs, including non-code and cross-package copies', t => {
  const { repoDir, base, commit, write } = fixture(t);
  const file = 'packages/ui/src/fix.ts';
  const api = JSON.stringify(Array.from({ length: 2047 }, (_, i) => i), null, 2);
  const rows = Array.from({ length: 6 }, (_, i) => 'const x' + i + ' = ' + i + ';\n').join('');
  commit({
    'docs/openapi.json': api, 'packages/ui/openapi.json': api, 'packages/api/openapi.json': api,
    'packages/ui/test/a.ts': rows + 'run(1);\n', 'packages/api/test/b.ts': rows + 'run(2);\n', [file]: rows,
  });
  const patch = 'export const fix = s => s.replace(/a/g, "").replace(/b/g, "");\n';
  commit({ [file]: rows + patch });
  const head = commit({ [file]: rows + patch + 'fix("ab");\n' });
  const scan = () => compileAuditPack({ repoDir, sinceSha: base, commitSha: head });
  const clean = scan();
  write('packages/ui/openapi.json', 'dirty');
  write('untracked.json', api);
  write(file, 'dirty');
  const dirty = scan();
  assert.deepEqual(dirty, clean);
  const pack = dirty.packs.find(p => p.packageRoot === 'packages/ui');
  assert.equal(pack.duplicateBlobs[0].copies, 3);
  assert.equal(pack.duplicateBlobs[0].loc, 2049);
  assert.equal(pack.whackAMoleHotspots[0].touches, 3);
  assert.ok(pack.addOnlyDualTrackFiles.includes(file));
  assert.ok(pack.clonePartners.some(pair => pair.windows > 0));
  assert.equal(pack.salvage[0].replacements, 2);
  assert.equal(pack.salvage[0].regexes, 2);
  assert.match(pack.mandate, /READ-ONLY/);
  assert.match(pack.packDigest, /^[a-f0-9]{64}$/);
});

test('finding compiler rejects stale, unsafe, ambiguous and executable plans atomically', t => {
  const { repoDir, base, store } = fixture(t);
  store.putProbe({ id: 'secret', command: 'true', holdout: true });
  const item = { scope: [product], retire: cut.retire, probeIds: ['behavior'] };
  const register = (findings, head = base) => registerAuditFindings(store, repoDir, { head, findings });
  assert.throws(() => register([item], 'stale'), /stale/i);
  for (const field of ['probe', 'cmd', 'command', 'script', 'id', 'allowAmend', 'unknown']) {
    assert.throws(() => register([{ ...item, [field]: 'echo injected' }]), /Unknown audit field/);
  }
  for (const override of [
    { scope: ['../src'] }, { writeScope: ['/etc/passwd'] }, { scope: ['a/../src'] },
    { mutate: ['../src'] }, { retire: ['../bad'] }, { probeIds: ['secret'] }, { probeIds: ['missing'] },
    { probeIds: [{ command: 'echo injected' }] }, { bad: 'HEAD; exit' }, { after: ['missing'] },
  ]) assert.throws(() => register([{ ...item, ...override }]));
  const other = { ...item, retire: [product + '#other'] };
  assert.throws(() => register([item, other]), /overlapping/i);
  assert.deepEqual(store.listClaims(), []);
  assert.deepEqual(store.listAuditFindings(), []);
  const [a, b] = register([{ ...item, findingId: 'first' }, { ...other, after: ['first'] }]);
  assert.deepEqual(b.after, [a.id]);
  store.putClaim({ ...a, title: 'protected' });
  assert.throws(() => register([item]), /existing/);
  assert.equal(store.getClaim(a.id).title, 'protected');
  assert.equal(store.getProbe('behavior').command, command);
  const [tests] = register([{ scope: ['test/a.mjs'], consolidate: true, mutate: [product], probeIds: ['behavior'] }]);
  assert.equal(tests.consolidate, true);
  assert.equal(tests.state, 'ARMED');
});

test('growth, hot files, regex surge and growing test ratio independently trigger audit', () => {
  const due = (history, opts = {}) => evaluateEntropyDue({ history, ...opts });
  assert.equal(due([{ netSrcTokens: 4000 }]).due, false);
  assert.equal(due([{ netSrcTokens: 4001 }]).due, true);
  assert.equal(due([{ netSrcTokens: 4001 }], { currentTotals: { nonTestTokens: 300000 } }).budgetTokens, 6000);
  const hot = { dualTrackFiles: [product, product] };
  assert.equal(due([hot, hot]).due, false);
  assert.deepEqual(due([hot, {}, hot, {}, hot]).bandaidHotspots, [product]);
  assert.equal(due([{ regexDelta: 6 }]).due, true);
  assert.equal(due([{ netTestTokens: 0 }], { testToSrcRatio: 1.35 }).due, false);
  assert.equal(due([{ netTestTokens: 1 }], { testToSrcRatio: 1.35 }).due, true);
});

test('absolute stock and wave deltas cannot disagree or silently reset growth', t => {
  const { store, base } = fixture(t);
  store.setEntropyAnchor(base, { nonTestTokens: 100 });
  store.recordWaveEntropy({ headSha: 'large', nonTestTokens: 5100 });
  assert.equal(store.getEntropyAnchor().sha, base);
  assert.equal(evaluateEntropyDue({ store }).growthSinceAnchor, 5000);
  assert.throws(() => store.recordWaveEntropy({ headSha: 'small', nonTestTokens: 5099, netSrcTokens: -5000 }));
  assert.equal(store.getWaveEntropyHistory().length, 1);
  store.recordWaveEntropy({ headSha: 'small', nonTestTokens: 5099 });
  assert.equal(evaluateEntropyDue({ store }).growthSinceAnchor, 4999);
});

test('20,000 waves have bounded metadata, preserve open work and require net repayment or live owner authority', t => {
  const { base, store, restart } = fixture(t);
  store.setEntropyAnchor(base);
  store.upsertAuditFinding({ id: 'pending', status: 'OPEN' });
  const db = new DatabaseSync(store.dbPath, { readOnly: true });
  t.after(() => db.close());
  const bytes = () => db.prepare("SELECT SUM(length(value)) AS size FROM meta WHERE key IN ('wave_entropy_history','entropy_anchor','audit_findings')").get().size;
  store.tx(() => {
    for (let i = 0; i < 20000; i++) {
      const id = String(i).padStart(5, '0');
      store.recordWaveEntropy({ headSha: id, netSrcTokens: 1, netTestTokens: 0 });
      store.upsertAuditFinding({ id, claimId: 'claim-' + id });
      store.settleAuditFinding(id, { verifiedSha: id });
    }
  });
  const warm = bytes();
  assert.ok(warm < 16000, 'bounded journal bytes: ' + warm);
  for (let i = 0; i < 7; i++) store.recordWaveEntropy({ headSha: 'quiet', netSrcTokens: 0 });
  store.recordWaveEntropy({ headSha: 'small', netSrcTokens: -1 });
  const live = restart();
  assert.equal(live.getWaveEntropyHistory().length, 32);
  assert.equal(live.getEntropyAnchor().sha, base);
  assert.equal(evaluateEntropyDue({ store: live }).growthSinceAnchor, 19999);
  assert.deepEqual(live.listAuditFindings({ status: 'OPEN' }).map(row => row.id), ['pending']);
  assert.throws(() => live.setEntropyAnchor('small', { growthSinceAnchor: 0 }), /owner_directive/);
  assert.throws(() => live.setEntropyAnchor('small', { decisionId: 'fake' }), /owner_directive/);
  live.recordWaveEntropy({ headSha: 'paid', netSrcTokens: -19999 });
  assert.equal(live.getEntropyAnchor().sha, 'paid');
  assert.equal(evaluateEntropyDue({ store: live }).due, true);
  live.upsertAuditFinding({ id: 'pending', claimId: 'cut' });
  live.settleAuditFinding('pending', { claimId: 'cut', verifiedSha: 'paid' });
  assert.equal(evaluateEntropyDue({ store: live }).due, false);
  live.recordWaveEntropy({ headSha: 'growing', netSrcTokens: 4001 });
  live.putDecision({ id: 'derived', text: 'allow growth' });
  assert.throws(() => live.setEntropyAnchor('growing', { decisionId: 'derived' }), /owner_directive/);
  for (const status of ['superseded', 'live']) {
    live.putDecision({ id: status, status, tier: 'owner_directive', sourceWordId: 'W-1', text: 'Accept this growth' }, { caller: 'owner' });
  }
  assert.throws(() => live.setEntropyAnchor('growing', { decisionId: 'superseded' }), /owner_directive/);
  live.setEntropyAnchor('growing', { decisionId: 'live' });
  assert.equal(live.getEntropyAnchor().sha, 'growing');
  assert.equal(live.getWaveEntropyHistory().at(-1).decisionId, 'live');
  assert.equal(evaluateEntropyDue({ store: live }).due, false);
  assert.ok(bytes() <= warm + 200);
});
