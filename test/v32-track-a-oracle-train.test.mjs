import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanGitEnv, sha256 } from '../src/schema.mjs';
import { openStore } from '../src/store.mjs';
import { evaluateProbe, evaluateClaimProbes, certifyStanding } from '../src/probe.mjs';
import { buildFailureMatrix, sweepCollateralFixes } from '../src/cluster.mjs';
import { admitToCandidateTrain, advanceVerifiedTrain, checkOccCompatibility, settleProvisionalClaims } from '../src/train.mjs';
import { createWorktreePool, parseAgentOutput } from '../src/runners.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-track-a-'));
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(repoDir);
  const store = openStore(path.join(root, '.warp'));
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', env: cleanGitEnv() }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Kernel');
  git('config', 'user.email', 'kernel@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  function commit(files) {
    for (const [file, value] of Object.entries(files)) fs.writeFileSync(path.join(repoDir, file), value);
    git('add', '.');
    git('commit', '-qm', 'update');
    return git('rev-parse', 'HEAD');
  }
  const base = commit({ value: 'base', oracle: 'grep -qx base value' });
  store.setVerifiedHead(base, null);
  store.setCandidateHead(base, null);
  const observe = (probe, options) => evaluateProbe({ store, repoDir, commitSha: base, probe, ...options });
  const certify = options => certifyStanding({ store, repoDir, commitSha: base, ...options });
  const claim = (id, requiredProbeIds, state = 'LANDED', extra) => store.putClaim({ id, requiredProbeIds, state, ...extra });
  return { root, store, repoDir, git, base, commit, observe, certify, claim };
}

test('checkout borrows objects while commit, branch, tag, update-ref, pack-refs and gc stay private', async t => {
  const { repoDir, git, observe } = fixture(t);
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
  const { observe, store } = fixture(t);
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
  const { observe, store, root } = fixture(t);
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
  const { store, repoDir, base, claim, certify } = fixture(t);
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
  const { base, commit, observe, claim, certify, store } = fixture(t);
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
  const { store, claim, certify, base } = fixture(t);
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
  const { root, observe } = fixture(t);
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
  const { store, repoDir, base, commit, claim } = fixture(t);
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
  const { store, repoDir, claim, base } = fixture(t);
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
  const { repoDir, store, base, commit, claim } = fixture(t);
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

async function stack({ store, repoDir, base, claim, commit }, count) {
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
  const fx = fixture(t);
  const train = await stack(fx, 4);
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
  const fx = fixture(t);
  const train = await stack(fx, 2);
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
  const { repoDir, root, store, base, observe, claim } = fixture(t);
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
