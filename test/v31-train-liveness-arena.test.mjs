// Self-Loop v3.1 regression suite: store liveness, merge-first train, ordered bisection, honest token
// accounting, and the scheduler's fault isolation and T2 arena. Every test here fails on v3.0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store.mjs';
import { scoreRisk } from '../src/risk.mjs';
import { compileContextPack, writeSelfcheckManifest, SELFCHECK_MANIFEST_FILENAME } from '../src/pack.mjs';
import { admitToCandidateTrain, advanceVerifiedTrain } from '../src/train.mjs';
import { createWorktreePool, createAgentRunner, inspectCommitDiff, parseAgentOutput } from '../src/runners.mjs';
import { runKernelTick, runUntilIdle } from '../src/scheduler.mjs';
import * as probeMod from '../src/probe.mjs';

const STORE_URL = new URL('../src/store.mjs', import.meta.url).href;
const KERNEL_HOOKS = {
  evaluateProbe: probeMod.evaluateProbe,
  evaluateClaimProbes: probeMod.evaluateClaimProbes,
  adjudicateChallenge: probeMod.adjudicateChallenge,
  runShellCommand: probeMod.runShellCommand,
};

/** A scratch directory with a store in it; everything is closed and removed after the test. */
function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-v31-'));
  const stores = [];
  t.after(() => {
    for (const store of stores) {
      try { store.close(); } catch { /* already closed by the test */ }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const open = (dir = path.join(root, 'state'), options) => {
    const store = openStore(dir, options);
    stores.push(store);
    return store;
  };
  return { root, open, stateDir: path.join(root, 'state') };
}

/** A scratch git repository next to the store. */
function repo(t, files) {
  const env = scratch(t);
  const repoDir = path.join(env.root, 'repo');
  fs.mkdirSync(repoDir);
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: 'pipe' }).trim();
  const commit = (message, updates) => {
    for (const [file, contents] of Object.entries(updates)) {
      fs.mkdirSync(path.dirname(path.join(repoDir, file)), { recursive: true });
      fs.writeFileSync(path.join(repoDir, file), contents);
    }
    git('add', '-A');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'V31 Test');
  git('config', 'user.email', 'v31@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  const baseSha = commit('base', files);
  /** Commits `updates` on top of `onto` without moving any branch. */
  const commitOn = (onto, message, updates) => {
    git('checkout', '-q', '--detach', onto);
    const sha = commit(message, updates);
    git('checkout', '-q', '--detach', baseSha);
    return sha;
  };
  const filesAt = (sha) => git('ls-tree', '-r', '--name-only', sha).split('\n');
  return { ...env, repoDir, git, commit, commitOn, filesAt, baseSha };
}

const events = (store) => (fs.existsSync(store.eventsPath) ? fs.readFileSync(store.eventsPath, 'utf8') : '')
  .split('\n').filter(Boolean).map((line) => JSON.parse(line));

/** `node -e` probe: exits 0 iff `expr` (which may use the imported module `m`) is true. */
const libProbe = (file, expr) => `node -e "import('./${file}').then(m => process.exit(${expr} ? 0 : 1))"`;

// ---------------------------------------------------------------------------------------------
// Layer 0 · store
// ---------------------------------------------------------------------------------------------

test('store: 40 concurrent writer processes lose no write and number every event exactly once', async (t) => {
  const { root, open } = scratch(t);
  const stateDir = path.join(root, 'shared');
  const writer = `
    import { openStore } from ${JSON.stringify(STORE_URL)};
    const store = openStore(process.env.WARP_T_ROOT);
    for (let i = 0; i < 5; i++) {
      store.tx(() => {
        store.putClaim({ id: process.env.WARP_T_NAME + '-' + i });
        store.appendEvent('writer.tick', { i });
      });
    }
    store.close();
  `;
  // Nobody creates the store first: all 40 processes race to create the schema as well.
  const results = await Promise.all(Array.from({ length: 40 }, (_, n) => new Promise((resolve) => {
    const env = { ...process.env, WARP_T_ROOT: stateDir, WARP_T_NAME: `w${n}` };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', writer], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stderr }));
  })));
  assert.deepEqual(results.filter((r) => r.code !== 0).map((r) => r.stderr.slice(-300)), [], 'no writer may fail with SQLITE_BUSY');

  const store = open(stateDir);
  assert.equal(store.listClaims().length, 200);
  const log = events(store);
  assert.equal(log.filter((e) => e.type === 'writer.tick').length, 200);
  const seqs = log.map((e) => e.seq).sort((a, b) => a - b);
  assert.deepEqual(seqs, Array.from({ length: log.length }, (_, i) => i + 1), 'seq is unique and gapless across processes');
  store.appendEvent('after.the.storm', {});
  assert.equal(events(store).at(-1).seq, log.length + 1, 'the counter is durable, not per process');
});

test('store: a refused BEGIN IMMEDIATE leaves the transaction depth intact', (t) => {
  const { open } = scratch(t);
  const store = open(undefined, { busyTimeoutMs: 60 });
  const blocker = new DatabaseSync(store.dbPath);
  blocker.exec('BEGIN IMMEDIATE');
  assert.throws(() => store.putClaim({ id: 'blocked-1' }), /locked|busy/i);
  assert.throws(() => store.tx(() => store.putClaim({ id: 'blocked-2' })), /locked|busy/i);
  blocker.exec('ROLLBACK');

  // If the failed BEGIN had been counted, this would be a savepoint inside no transaction at all:
  // the throw would undo nothing and the later write would never reach another connection.
  assert.throws(() => store.tx(() => {
    store.putClaim({ id: 'rolled-back' });
    throw new Error('boom');
  }), /boom/);
  assert.ok(!store.getClaim('rolled-back'));
  store.tx(() => {
    store.putClaim({ id: 'committed' });
    store.appendEvent('after.lock', {});
  });
  const seen = blocker.prepare('SELECT id FROM claims ORDER BY id').all().map((row) => row.id);
  blocker.close();
  assert.deepEqual(seen, ['committed']);
  assert.deepEqual(events(store).map((e) => e.type), ['after.lock'], 'the commit happened, so its event was written');
});

test('store: events reach events.jsonl only after the outer COMMIT, and never for rolled-back work', (t) => {
  const { open, stateDir } = scratch(t);
  const store = open();
  store.putClaim({ id: 'seed' });
  const before = events(store).length;

  assert.throws(() => store.tx(() => {
    store.putClaim({ id: 'ghost' });
    store.appendEvent('ghost.event', {});
    throw new Error('abort');
  }), /abort/);
  assert.equal(events(store).length, before, 'a rolled-back transaction leaves no event behind');

  let seenInside = null;
  store.tx(() => {
    store.appendEvent('outer.first', {});
    seenInside = events(store).length;
    assert.throws(() => store.tx(() => {
      store.appendEvent('inner.dropped', {});
      throw new Error('inner abort');
    }), /inner abort/);
    store.tx(() => store.appendEvent('inner.kept', {}));
  });
  assert.equal(seenInside, before, 'nothing is written while the transaction is still open');
  const log = events(store);
  assert.deepEqual(log.slice(before).map((e) => e.type), ['outer.first', 'inner.kept']);
  assert.deepEqual(log.map((e) => e.seq), Array.from({ length: log.length }, (_, i) => i + 1));

  store.close();
  const reopened = open(stateDir);
  reopened.appendEvent('after.reopen', {});
  assert.equal(events(reopened).at(-1).seq, log.length + 1);
});

test('store: only a red probe spends the repair budget, and CONTESTED is a state and a disposition', (t) => {
  const store = scratch(t).open();
  store.putClaim({ id: 'c1' });
  store.transitionClaim('c1', 'ARMED');
  store.transitionClaim('c1', 'RACING');
  assert.equal(store.transitionClaim('c1', 'REPAIR', {}, { spendBudget: false, cause: 'infra' }).repairBudgetRemaining, 1);
  assert.equal(store.transitionClaim('c1', 'ARMED', {}, { spendBudget: false, cause: 'rebase' }).repairBudgetRemaining, 1);
  assert.equal(store.transitionClaim('c1', 'REPAIR').repairBudgetRemaining, 0);
  assert.throws(() => store.transitionClaim('c1', 'REPAIR'), /budget exhausted/i);
  // A free retry stays possible at zero; it just cannot buy the budget back.
  assert.equal(store.transitionClaim('c1', 'REPAIR', {}, { spendBudget: false, cause: 'infra' }).repairBudgetRemaining, 0);
  assert.equal(store.transitionClaim('c1', 'CONTESTED').state, 'CONTESTED');

  const causes = events(store).filter((e) => e.type === 'claim.transition' && e.payload.to !== 'RACING' && e.payload.from !== 'OPEN')
    .map((e) => [e.payload.to, e.payload.cause ?? null, e.payload.spendBudget ?? true]);
  assert.deepEqual(causes, [
    ['REPAIR', 'infra', false], ['ARMED', 'rebase', false], ['REPAIR', 'probe-red', true], ['REPAIR', 'infra', false], ['CONTESTED', null, true],
  ]);

  const challenge = { id: 'ch-1', claimId: 'c1', proberVendor: 'v', proberModel: 'm', probe: { id: 'p-old', surface: 'cli', command: 'true' } };
  assert.equal(store.putChallenge(challenge, 'CONTESTED').disposition, 'CONTESTED');
  assert.throws(() => store.putChallenge(challenge, 'VETO'), RangeError);
  const snap = store.statusSnapshot();
  assert.equal(snap.contestedCount, 1);
  assert.equal(snap.contestedChallenges, 1);
  assert.equal(snap.quarantinedCount, 0);
  assert.ok(snap.TERMINAL_OR_ISOLATED.includes('CONTESTED'));
});

test('store: the admissions journal is ordered, knows what is promoted, and is replaced under CAS', (t) => {
  const store = scratch(t).open();
  const row = (n, parent) => ({ changeId: `chg-${n}`, claimId: `cl-${n}`, baseSha: 'sha-0', parentSha: parent, integratedSha: `sha-${n}`, treeSha: `tree-${n}` });
  store.setVerifiedHead('sha-0', null);
  store.setCandidateHead('sha-0', null);
  const [a1, a2, a3] = [row(1, 'sha-0'), row(2, 'sha-1'), row(3, 'sha-2')].map((r) => store.recordAdmission(r));
  store.setCandidateHead('sha-3', 'sha-0');
  assert.ok(a1.seq < a2.seq && a2.seq < a3.seq);
  assert.deepEqual(store.listAdmissions().map((r) => r.changeId), ['chg-1', 'chg-2', 'chg-3']);
  assert.deepEqual(store.listAdmissions({ afterSeq: a1.seq }).map((r) => r.integratedSha), ['sha-2', 'sha-3']);
  assert.equal(store.listAdmissions({ unpromotedOnly: true }).length, 3);
  store.setVerifiedHead('sha-2', 'sha-0');
  assert.deepEqual(store.listAdmissions({ unpromotedOnly: true }).map((r) => r.changeId), ['chg-3']);

  const replacement = { verifiedHead: 'sha-2', survivors: [row(4, 'sha-2')], newCandidateHead: 'sha-4' };
  assert.throws(() => store.replaceAdmissionsAfter({ ...replacement, expectedCandidateHead: 'stale' }), /CAS mismatch/);
  assert.equal(store.listAdmissions().length, 3, 'a refused replacement changes nothing');
  const [a4] = store.replaceAdmissionsAfter({ ...replacement, expectedCandidateHead: 'sha-3' });
  assert.ok(a4.seq > a3.seq, 'a sequence number is never reused');
  assert.deepEqual(store.listAdmissions().map((r) => r.changeId), ['chg-1', 'chg-2', 'chg-4']);
  assert.equal(store.getFrontier().candidateHead, 'sha-4');
  assert.throws(() => store.recordAdmission({ ...row(5, 'sha-4'), integratedSha: '' }));
});

test('store: lease generations only grow (no ABA), and orphaned RACING claims are re-armed for free', (t) => {
  const store = scratch(t).open();
  const first = store.acquireLease({ resourceId: 'claim:x', workerId: 'w1', ttlMs: 60_000 });
  assert.equal(store.acquireLease({ resourceId: 'claim:x', workerId: 'w2', ttlMs: 60_000 }), null);
  assert.equal(store.releaseLease('claim:x', 'w1', first.generation), true);
  const second = store.acquireLease({ resourceId: 'claim:x', workerId: 'w2', ttlMs: 60_000 });
  assert.ok(second.generation > first.generation, 'v3.0 deleted the row, so the next holder got generation 1 again');
  // The stale holder wakes up and releases "its" lease: it must not release the new holder's.
  assert.equal(store.releaseLease('claim:x', 'w1', first.generation), false);
  assert.equal(store.getLease('claim:x').workerId, 'w2');
  assert.equal(store.reapExpiredLeases(second.expiresAt + 1), 1);
  const third = store.acquireLease({ resourceId: 'claim:x', workerId: 'w1', ttlMs: 60_000 });
  assert.ok(third.generation > second.generation);
  assert.deepEqual(store.listActiveLeases().map((l) => [l.resourceId, l.workerId]), [['claim:x', 'w1']]);

  for (const id of ['orphan', 'held', 'expired']) {
    store.putClaim({ id });
    store.transitionClaim(id, 'ARMED');
    store.transitionClaim(id, 'RACING');
  }
  store.acquireLease({ resourceId: 'claim:held', workerId: 'w9', ttlMs: 60_000 });
  store.acquireLease({ resourceId: 'claim:expired', workerId: 'w9', ttlMs: 1, nowMs: Date.now() - 1_000 });
  assert.deepEqual(store.reapOrphanedRacingClaims().sort(), ['expired', 'orphan']);
  assert.deepEqual(['orphan', 'held', 'expired'].map((id) => store.getClaim(id).state), ['ARMED', 'RACING', 'ARMED']);
  assert.ok(['orphan', 'expired'].every((id) => store.getClaim(id).repairBudgetRemaining === 1));
});

test('store: an unmeasured agent call is NULL, not zero, and PROVEN is not yet verified', (t) => {
  const { open, stateDir } = scratch(t);
  let store = open();
  store.putClaim({ id: 'c' });
  store.recordTokenUsage({ claimId: 'c', role: 'builder', vendor: 'v', model: 'm', tokens: 1_000, cacheHitTokens: 700 });
  store.recordTokenUsage({ claimId: 'c', role: 'builder', vendor: 'v', model: 'm', tokens: null, cacheHitTokens: 999 });
  let snap = store.statusSnapshot();
  assert.deepEqual([snap.agentCalls, snap.measuredAgentCalls, snap.unmeasuredAgentCalls], [2, 1, 1]);
  assert.equal(snap.totalTokens, 1_000);
  assert.equal(snap.promptCacheHitRate, 0.7, 'an unmeasured call contributes to neither side of the ratio');
  assert.equal(store.getClaim('c').handoffsUsed, 2, 'the call still happened');

  for (const state of ['ARMED', 'RACING', 'PROVEN']) store.transitionClaim('c', state);
  snap = store.statusSnapshot();
  assert.deepEqual([snap.verifiedCount, snap.provenCount], [0, 1]);
  store.transitionClaim('c', 'LANDED');
  assert.equal(store.statusSnapshot().verifiedCount, 1);
  store.recordDuplicateSaved('c', 'chg-1', 420);
  assert.deepEqual(store.listSavings(), [{ claimId: 'c', savedByChangeId: 'chg-1', estimatedTokensSaved: 420 }]);
  store.close();

  // A store created by v3.0 declared `tokens INTEGER NOT NULL`; opening it migrates the column in place.
  const raw = new DatabaseSync(path.join(stateDir, path.basename(store.dbPath)));
  raw.exec(`
    DROP TABLE token_ledger;
    CREATE TABLE token_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT, claim_id TEXT, role TEXT NOT NULL, vendor TEXT NOT NULL, model TEXT NOT NULL,
      tokens INTEGER NOT NULL, cache_hit_tokens INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER NOT NULL DEFAULT 0, recorded_at TEXT NOT NULL
    );
    INSERT INTO token_ledger (claim_id, role, vendor, model, tokens, recorded_at) VALUES ('c', 'builder', 'v', 'm', 321, '2026-01-01T00:00:00Z');
  `);
  raw.close();
  store = open(stateDir);
  store.recordTokenUsage({ claimId: 'c', role: 'prober', vendor: 'v', model: 'm', tokens: null });
  snap = store.statusSnapshot();
  assert.deepEqual([snap.totalTokens, snap.agentCalls, snap.unmeasuredAgentCalls], [321, 2, 1]);
});

// ---------------------------------------------------------------------------------------------
// Layer 1 · risk and context pack
// ---------------------------------------------------------------------------------------------

test('risk: a claim declared high-risk reaches the T2 arena on its first attempt, and the breakdown round-trips', () => {
  const declared = scoreRisk({ coneSize: 1, irreversibility: 0.1, probeStrength: 0.8, declaredRisk: 0.85 });
  assert.equal(declared.tier, 'T2_CONTRACT_ARENA');
  assert.deepEqual([declared.kCandidates, declared.runConeMutation, declared.runBlindProber], [2, true, true]);
  // The way the scheduler has always passed a claim's risk: as irreversibility, with a tiny cone.
  assert.equal(scoreRisk({ coneSize: 1, irreversibility: 0.85, probeStrength: 0.8, ambiguity: 0 }).tier, 'T2_CONTRACT_ARENA');
  assert.equal(scoreRisk({ coneSize: 1, irreversibility: 0.5, probeStrength: 0.8 }).tier, 'T1_BLIND_PROBE');
  assert.equal(scoreRisk({ coneSize: 1, irreversibility: 0.05, probeStrength: 0.9 }).tier, 'T0_DIRECT');
  assert.equal(scoreRisk({ coneSize: 1, irreversibility: 0.1, priorFailures: 1 }).tier, 'T1_BLIND_PROBE');
  assert.equal(scoreRisk({ coneSize: 1, irreversibility: 0.5, priorFailures: 1 }).tier, 'T2_CONTRACT_ARENA');

  assert.deepEqual(Object.keys(declared.breakdown).sort(), ['ambiguity', 'blast', 'failurePenalty', 'irreversibility', 'oracleGap', 'probeStrength']);
  // The breakdown uses the input names, so storing it and passing it back prices the claim the same.
  const again = scoreRisk({ coneSize: 1, ...declared.breakdown, declaredRisk: 0.85 });
  assert.deepEqual([again.tier, again.risk, again.breakdown], [declared.tier, declared.risk, declared.breakdown]);
});

test('pack: selfcheck instruction, failure witness in the dynamic part only, and no holdout leak through a witness', (t) => {
  const { root, open } = scratch(t);
  const store = open();
  store.putProbe({ id: 'p-vis', surface: 'lib', command: 'node check-visible.mjs' });
  store.putProbe({ id: 'p-hid', surface: 'lib', command: 'node check-hidden.mjs', holdout: true });
  const claim = store.putClaim({ id: 'CL-PACK', title: 'Pack', requiredProbeIds: ['p-vis', 'p-hid'] });
  const compile = (extra) => compileContextPack({ store, repoDir: root, claim, role: 'builder', ...extra });

  const plain = compile();
  assert.ok(plain.dynamicTask.includes('self-loop selfcheck --claim CL-PACK'));
  assert.ok(!plain.dynamicTask.includes('## Latest Failure Witness'));

  const witnessed = compile({ failureWitness: 'Probe p-vis failed (exit 1): expected 5 got -1' });
  assert.ok(witnessed.dynamicTask.includes('## Latest Failure Witness'));
  assert.ok(witnessed.dynamicTask.includes('expected 5 got -1'));
  assert.equal(witnessed.stablePrefix, plain.stablePrefix, 'the cached prefix stays byte-identical');
  assert.equal(witnessed.prefixHash, plain.prefixHash);

  for (const leak of [
    'Probe p-hid failed (exit 1): secret-case-42',
    'ran `node check-hidden.mjs`, saw secret-case-42',
    'OVERFIT_DETECTED: visible green, secret-case-42 red',
    'Holdout failed: secret-case-42',
  ]) {
    const pack = compile({ failureWitness: leak });
    for (const secret of ['secret-case-42', 'p-hid', 'check-hidden']) assert.ok(!pack.dynamicTask.includes(secret), `${secret} leaked via: ${leak}`);
    assert.ok(pack.dynamicTask.includes('Its output is withheld'));
  }
  // A probe whose id merely starts like a holdout id is not a holdout.
  assert.ok(compile({ failureWitness: 'Probe p-hid-2 failed: visible-detail' }).dynamicTask.includes('visible-detail'));
  assert.ok(compileContextPack({ store, repoDir: root, claim, role: 'prober', failureWitness: 'Probe p-hid failed: secret-case-42' })
    .dynamicTask.includes('secret-case-42'), 'a role cleared for holdouts sees the witness');
  // Without an explicit witness the claim's own record is used.
  assert.ok(compile({ claim: { ...claim, lastFailureSummary: 'Probe p-vis failed (exit 1): boom-77' } }).dynamicTask.includes('boom-77'));

  const file = writeSelfcheckManifest(root, { claim, visibleProbes: ['p-vis', 'p-hid'].map((id) => store.getProbe(id)) });
  assert.equal(path.basename(file), SELFCHECK_MANIFEST_FILENAME);
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(doc.claim.id, 'CL-PACK');
  assert.deepEqual(doc.claim.requiredProbeIds, ['p-vis']);
  assert.deepEqual(doc.visibleProbes.map((p) => p.id), ['p-vis']);
  assert.ok(!JSON.stringify(doc).includes('check-hidden'));
});

// ---------------------------------------------------------------------------------------------
// Layer 3 · train
// ---------------------------------------------------------------------------------------------

test('train: a multi-commit change is merged whole, not just its last commit', async (t) => {
  const { repoDir, open, git, commitOn, filesAt, baseSha } = repo(t, { README: 'base\n' });
  const store = open();
  store.setVerifiedHead(baseSha, null);
  store.setCandidateHead(baseSha, null);
  const other = store.putChange({ id: 'other', claimId: 'cl-other', baseCommit: baseSha, headCommit: commitOn(baseSha, 'other', { 'other.txt': 'o\n' }), writes: ['other.txt'] });
  assert.equal((await admitToCandidateTrain({ store, repoDir, change: other, verifyRebasedFn: async () => true })).admitted, true);

  const one = commitOn(baseSha, 'step 1', { 'one.txt': '1\n' });
  const two = commitOn(one, 'step 2', { 'two.txt': '2\n' });
  const three = commitOn(two, 'step 3', { 'three.txt': '3\n' });
  const multi = store.putChange({ id: 'multi', claimId: 'cl-multi', baseCommit: baseSha, headCommit: three, writes: ['one.txt', 'two.txt', 'three.txt'] });
  const adm = await admitToCandidateTrain({ store, repoDir, change: multi, trunkChanges: [other], verifyRebasedFn: async () => true });
  assert.equal(adm.admitted, true);
  assert.deepEqual(filesAt(adm.newCandidateHead), ['README', 'one.txt', 'other.txt', 'three.txt', 'two.txt']);
  assert.equal(git('rev-parse', `${adm.newCandidateHead}^1`), other.headCommit, 'integrated on top of the candidate head');
});

test('train: admission merges first; overlapping declarations are re-verified, only a real conflict is refused', async (t) => {
  const lines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`);
  const withLine = (index, text) => lines.map((line, i) => (i === index ? text : line)).join('\n') + '\n';
  const { repoDir, open, git, commitOn, baseSha } = repo(t, { 'lib.txt': lines.join('\n') + '\n' });
  const store = open();
  store.setVerifiedHead(baseSha, null);
  store.setCandidateHead(baseSha, null);
  const change = (id, updates) => store.putChange({ id, claimId: `cl-${id}`, baseCommit: baseSha, headCommit: commitOn(baseSha, id, updates), writes: Object.keys(updates) });
  const verified = [];
  const verifyRebasedFn = async ({ commitSha }) => { verified.push(commitSha); return true; };
  const admit = (c, trunkChanges, extra = {}) => admitToCandidateTrain({ store, repoDir, change: c, trunkChanges, verifyRebasedFn, recordJournal: true, ...extra });

  const top = change('top', { 'lib.txt': withLine(0, 'TOP') });
  assert.deepEqual(await admit(top, []), { admitted: true, newCandidateHead: top.headCommit, zeroRetest: true });

  // Same file, different hunks. v3.0 refused this as a write-conflict without asking git.
  const bottom = change('bottom', { 'lib.txt': withLine(9, 'BOTTOM') });
  const merged = await admit(bottom, [top]);
  assert.deepEqual(merged, { admitted: true, newCandidateHead: verified[0], zeroRetest: false });
  assert.equal(git('show', `${merged.newCandidateHead}:lib.txt`), withLine(0, 'TOP').replace('line 10', 'BOTTOM').trimEnd());

  const clash = change('clash', { 'lib.txt': withLine(0, 'OTHER TOP') });
  assert.deepEqual(await admit(clash, [top, bottom]), { admitted: false, newCandidateHead: null, zeroRetest: false, reason: 'write-conflict' });
  assert.equal(store.getFrontier().candidateHead, merged.newCandidateHead);

  // Disjoint files: the declaration says nothing was touched, so by default the merge is not re-run...
  const quiet = change('quiet', { 'quiet.txt': 'q\n' });
  const before = verified.length;
  assert.equal((await admit(quiet, [top, bottom])).zeroRetest, true);
  assert.equal(verified.length, before);
  // ...unless the caller wants every merged tree observed before it becomes the candidate head.
  const loud = change('loud', { 'loud.txt': 'l\n' });
  const observed = await admit(loud, [top, bottom, quiet], { alwaysVerifyMerge: true });
  assert.deepEqual([observed.zeroRetest, verified.at(-1)], [false, observed.newCandidateHead]);
  const red = change('red', { 'red.txt': 'r\n' });
  assert.equal((await admit(red, [], { alwaysVerifyMerge: true, verifyRebasedFn: async () => false })).reason, 'verification-failed');

  const journal = store.listAdmissions();
  assert.deepEqual(journal.map((r) => r.changeId), ['top', 'bottom', 'quiet', 'loud']);
  assert.deepEqual(journal.map((r) => r.parentSha), [baseSha, ...journal.slice(0, -1).map((r) => r.integratedSha)]);
  assert.equal(journal.at(-1).integratedSha, store.getFrontier().candidateHead);
});

/** Admits `count` stacked changes (each built on the candidate head) and returns them. */
async function stackedTrain({ store, repoDir, commitOn, baseSha, count, filesOf }) {
  store.setVerifiedHead(baseSha, null);
  store.setCandidateHead(baseSha, null);
  const changes = [];
  for (let i = 0; i < count; i++) {
    const tip = store.getFrontier().candidateHead;
    const id = `c${String(i).padStart(2, '0')}`;
    const updates = filesOf(i) ?? { [`f${i}.txt`]: `${i}\n` };
    store.putClaim({ id: `cl-${id}`, state: 'PROVEN' });
    const change = store.putChange({ id, claimId: `cl-${id}`, baseCommit: tip, headCommit: commitOn(tip, id, updates), writes: Object.keys(updates) });
    const adm = await admitToCandidateTrain({ store, repoDir, change, trunkChanges: [], verifyRebasedFn: async () => true, recordJournal: true });
    assert.equal(adm.admitted, true);
    changes.push(change);
  }
  return changes;
}

test('train: bisection over a 38-change stacked train evicts exactly the culprit in O(log N) verifier runs', async (t) => {
  const { repoDir, open, git, commitOn, filesAt, baseSha } = repo(t, { README: 'base\n' });
  const store = open();
  // c23 is the culprit; c30 edits the file c23 created, so it cannot be replayed without it.
  const pendingChanges = await stackedTrain({
    store, repoDir, commitOn, baseSha, count: 38,
    filesOf: (i) => (i === 23 ? { 'poison.txt': 'poison\n' } : i === 30 ? { 'poison.txt': 'poison\nstacked\n' } : null),
  });
  const candidateBefore = store.getFrontier().candidateHead;
  let runs = 0;
  const batchVerifierFn = async (_batch, sha) => {
    runs++;
    return !filesAt(sha).includes('poison.txt');
  };
  const result = await advanceVerifiedTrain({ store, repoDir, pendingChanges, batchVerifierFn, isolationMode: 'bisect', syncCandidate: true });

  assert.deepEqual(result.conflicts, [
    { changeIds: ['c23'], reason: 'verification-failed' },
    { changeIds: ['c30'], reason: 'rebase', dependsOn: 'c23' },
  ]);
  assert.deepEqual(result.deferredRebaseIds, ['c30']);
  assert.equal(result.promotedIds.length, 36);
  assert.ok(runs <= 8, `expected about log2(38) verifier runs, got ${runs}`);

  // Blame and budget: the culprit pays, the change that merely sat on top of it does not.
  assert.deepEqual([store.getClaim('cl-c23').state, store.getClaim('cl-c23').repairBudgetRemaining], ['REPAIR', 0]);
  assert.deepEqual([store.getClaim('cl-c30').state, store.getClaim('cl-c30').repairBudgetRemaining], ['ARMED', 1]);
  assert.ok(result.promotedIds.every((id) => store.getClaim(`cl-${id}`).state === 'LANDED'));

  // The evicted changes left the candidate head too, and the journal describes the new chain.
  const frontier = store.getFrontier();
  assert.equal(frontier.verifiedHead, result.advancedTo);
  assert.equal(frontier.candidateHead, result.advancedTo);
  assert.notEqual(frontier.candidateHead, candidateBefore);
  assert.equal(filesAt(result.advancedTo).length, 37, 'README + 36 surviving files');
  assert.deepEqual(store.listAdmissions({ unpromotedOnly: true }), []);
  assert.deepEqual(store.listAdmissions().map((r) => r.changeId), result.promotedIds);
  assert.equal(store.listAdmissions().at(-1).integratedSha, result.advancedTo);
  // The 23 changes before the culprit were never rebuilt: their SHAs are the ones that were admitted.
  assert.equal(git('merge-base', '--is-ancestor', pendingChanges[22].headCommit, result.advancedTo), '');
});

test('train: bisection blames only the later half of an interaction, and nobody when nothing was ever green', async (t) => {
  const { repoDir, open, git, commitOn, baseSha } = repo(t, { README: 'base\n' });
  const store = open();
  const pendingChanges = await stackedTrain({
    store, repoDir, commitOn, baseSha, count: 12,
    filesOf: (i) => (i === 2 ? { min: '7\n' } : i === 9 ? { max: '4\n' } : null),
  });
  const numberAt = (sha, file, fallback) => {
    try { return Number(git('show', `${sha}:${file}`)); } catch { return fallback; }
  };
  const rangeIsSane = async (_batch, sha) => numberAt(sha, 'min', 0) <= numberAt(sha, 'max', 10);

  // A verifier that is red everywhere proves nothing about any change: no blame, nothing moves.
  const frontier = store.getFrontier();
  const blind = await advanceVerifiedTrain({ store, repoDir, pendingChanges, batchVerifierFn: async () => false, isolationMode: 'bisect', syncCandidate: true });
  assert.deepEqual(blind, { advancedTo: null, promotedIds: [], quarantinedIds: [], deferredRebaseIds: [], conflicts: [{ changeIds: [], reason: 'base-red' }] });
  assert.deepEqual(store.getFrontier(), frontier);
  assert.ok(pendingChanges.every((c) => store.getClaim(c.claimId).state === 'PROVEN' && store.getClaim(c.claimId).repairBudgetRemaining === 1));

  // c02 (min=7) was green when it was admitted; c09 (max=4) is what turned the train red.
  const result = await advanceVerifiedTrain({ store, repoDir, pendingChanges, batchVerifierFn: rangeIsSane, isolationMode: 'bisect', syncCandidate: true });
  assert.deepEqual(result.conflicts, [{ changeIds: ['c09'], reason: 'verification-failed' }]);
  assert.equal(store.getClaim('cl-c02').state, 'LANDED');
  assert.equal(store.getClaim('cl-c09').state, 'REPAIR');
  assert.equal(result.promotedIds.length, 11);
  assert.equal(store.getFrontier().candidateHead, result.advancedTo);
});

test('train: a verifier that is red on the verified head cannot pin the blame on the first change', async (t) => {
  const { repoDir, open, commitOn, filesAt, baseSha } = repo(t, { README: 'base\n' });
  const store = open();
  // The verifier also checks an obligation that only c03 satisfies (a collateral fix), so every
  // prefix shorter than 4 is red through no fault of c00..c02. The real culprit is c06.
  const pendingChanges = await stackedTrain({
    store, repoDir, commitOn, baseSha, count: 8,
    filesOf: (i) => (i === 3 ? { 'collateral-fix.txt': 'ok\n' } : i === 6 ? { 'poison.txt': 'poison\n' } : null),
  });
  const batchVerifierFn = async (_batch, sha) => {
    const files = filesAt(sha);
    return files.includes('collateral-fix.txt') && !files.includes('poison.txt');
  };
  const result = await advanceVerifiedTrain({ store, repoDir, pendingChanges, batchVerifierFn, isolationMode: 'bisect', syncCandidate: true });
  assert.deepEqual(result.conflicts, [{ changeIds: ['c06'], reason: 'verification-failed' }]);
  assert.equal(store.getClaim('cl-c00').state, 'LANDED', 'plain bisection would have evicted c00');
  assert.equal(store.getClaim('cl-c00').repairBudgetRemaining, 1);
  assert.equal(result.promotedIds.length, 7);
});

test('train: ddmin hands back a change that only fails to merge, without charging it', async (t) => {
  const { repoDir, open, commitOn, baseSha } = repo(t, { 'shared.txt': 'base\n' });
  const store = open();
  store.setVerifiedHead(baseSha, null);
  const change = (id, updates) => {
    store.putClaim({ id: `cl-${id}`, state: 'PROVEN' });
    return store.putChange({ id, claimId: `cl-${id}`, baseCommit: baseSha, headCommit: commitOn(baseSha, id, updates), writes: Object.keys(updates) });
  };
  // Two changes rewrite the same line: together they cannot be merged, and no probe ever ran on them.
  const pendingChanges = [change('left', { 'shared.txt': 'left\n' }), change('fine', { 'fine.txt': 'f\n' }), change('right', { 'shared.txt': 'right\n' })];
  const result = await advanceVerifiedTrain({ store, repoDir, pendingChanges, batchVerifierFn: async () => true });
  assert.deepEqual(result.conflicts, [{ changeIds: ['left', 'right'], reason: 'write-conflict' }]);
  assert.deepEqual(result.deferredRebaseIds, ['left', 'right']);
  assert.deepEqual(result.quarantinedIds, []);
  assert.deepEqual(result.promotedIds, ['fine']);
  for (const id of ['left', 'right']) {
    assert.deepEqual([store.getClaim(`cl-${id}`).state, store.getClaim(`cl-${id}`).repairBudgetRemaining], ['ARMED', 1]);
  }
  assert.equal(store.getClaim('cl-fine').state, 'LANDED');
  await assert.rejects(advanceVerifiedTrain({ store, repoDir, pendingChanges: [], batchVerifierFn: async () => true, isolationMode: 'guess' }), RangeError);
});

// ---------------------------------------------------------------------------------------------
// Layer 3 · runners
// ---------------------------------------------------------------------------------------------

test('runners: diff inspection survives spaces, tabs, quotes, unicode and renames in file names', (t) => {
  const { repoDir, git, commit, baseSha } = repo(t, { 'old name.txt': 'one\ntwo\n', 'keep.txt': 'k\n' });
  git('mv', 'old name.txt', 'new name.txt');
  const odd = ['tab\there.txt', 'ünï cødé.txt', 'a => b "q".txt', 'dir with space/x.mjs'];
  const head = commit('odd names', Object.fromEntries(odd.map((name) => [name, 'a\nb\n'])));
  const diff = inspectCommitDiff(repoDir, baseSha, head);
  assert.deepEqual([...diff.writes].sort(), [...odd, 'new name.txt', 'old name.txt'].sort(), 'a rename writes both of its paths');
  assert.equal(diff.diffLinesAdded, odd.length * 2 + 2);
  assert.equal(diff.diffLinesDeleted, 2);
  assert.equal(diff.changed, true);
});

test('runners: token usage is parsed from the real claude and codex output formats, never estimated', async (t) => {
  // Captured from `claude -p --output-format json` (claude 2.1) and `codex exec --json` (codex 0.177).
  const claude = JSON.stringify({
    type: 'result', subtype: 'success', is_error: false, result: 'OK',
    usage: { input_tokens: 2, cache_creation_input_tokens: 12552, cache_read_input_tokens: 12417, output_tokens: 4 },
    modelUsage: {
      'claude-haiku-5-5': { inputTokens: 1208, outputTokens: 16, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      'claude-opus-5-5': { inputTokens: 2, outputTokens: 4, cacheReadInputTokens: 12417, cacheCreationInputTokens: 12552 },
    },
  });
  const codex = [
    '{"type":"thread.started","thread_id":"01a27524-c536-7ab3-8667-d24cd5d00c20"}',
    '{"type":"turn.started"}',
    '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"OK","phase":"final_answer"}}',
    '{"type":"turn.completed","usage":{"input_tokens":12700,"cached_input_tokens":9344,"cache_write_input_tokens":0,"output_tokens":5,"reasoning_output_tokens":0}}',
  ].join('\n');
  assert.deepEqual(parseAgentOutput(claude), { tokensUsed: 26199, cacheHitTokens: 12417, text: 'OK' });
  assert.deepEqual(parseAgentOutput(codex), { tokensUsed: 12705, cacheHitTokens: 9344, text: 'OK' });
  const prose = 'I fixed it. It was about four hundred characters of work.';
  assert.deepEqual(parseAgentOutput(prose), { tokensUsed: null, cacheHitTokens: null, text: prose });

  // A builder that reports no usage is recorded as unmeasured; the self-check manifest is in its
  // worktree while it runs and never in the candidate it produces.
  const { repoDir, open, stateDir, baseSha } = repo(t, { 'calc.mjs': 'export const add = (a, b) => a - b;\n' });
  const store = open();
  store.putProbe({ id: 'p-add', surface: 'lib', command: libProbe('calc.mjs', 'm.add(2, 3) === 5') });
  store.putProbe({ id: 'p-hidden', surface: 'lib', command: libProbe('calc.mjs', 'm.add(1, 1) === 2'), holdout: true });
  const claim = store.putClaim({ id: 'CL-ADD', requiredProbeIds: ['p-add', 'p-hidden'], scope: ['calc.mjs'] });
  const workPool = createWorktreePool(repoDir, path.join(stateDir, 'wt'));
  let manifestSeen = null;
  const runner = createAgentRunner({
    scriptedBuilder: async ({ wtDir }) => {
      manifestSeen = JSON.parse(fs.readFileSync(path.join(wtDir, SELFCHECK_MANIFEST_FILENAME), 'utf8'));
      fs.writeFileSync(path.join(wtDir, 'calc.mjs'), 'export const add = (a, b) => a + b;\n');
      return { vendor: 'local', model: 'scripted' };
    },
  });
  const wt = workPool.acquire('manifest', baseSha);
  try {
    const out = await runner.runBuilder({ claim, wtDir: wt.wtDir, contextPack: compileContextPack({ store, repoDir, claim, role: 'builder' }) });
    assert.equal(out.tokensUsed, null);
    assert.deepEqual(manifestSeen.visibleProbes.map((p) => p.id), ['p-add'], 'the builder can run its visible probes, and only those');
    assert.deepEqual(workPool.extractDiff(wt, 'candidate').writes, ['calc.mjs']);
  } finally {
    workPool.release(wt);
  }
});

// ---------------------------------------------------------------------------------------------
// Layer 4 · scheduler
// ---------------------------------------------------------------------------------------------

/** A repo with one broken function per file, a store, and a worktree pool. */
function arenaFixture(t, files) {
  const fx = repo(t, files);
  const store = fx.open();
  const workPool = createWorktreePool(fx.repoDir, path.join(fx.stateDir, 'wt'));
  return { ...fx, store, workPool, run: (runner, config = {}, hooks = KERNEL_HOOKS) => ({ store, repoDir: fx.repoDir, runner, workPool, hooks, config }) };
}

test('scheduler: a failed agent call neither discards its siblings nor spends repair budget', async (t) => {
  const fx = arenaFixture(t, Object.fromEntries(['a', 'b', 'c', 'd'].map((n) => [`${n}.mjs`, 'export const value = () => 0;\n'])));
  const { store } = fx;
  for (const n of ['a', 'b', 'c', 'd']) {
    store.putProbe({ id: `p-${n}`, surface: 'lib', command: libProbe(`${n}.mjs`, 'm.value() === 1') });
    // c is declared high-risk: two builders race for it.
    store.putClaim({ id: `CL-${n}`, requiredProbeIds: [`p-${n}`], scope: [`${n}.mjs`], risk: n === 'c' ? 0.9 : 0.1 });
  }
  const calls = { 'CL-a': 0, 'CL-b': 0, 'CL-c': 0, 'CL-d': 0 };
  const runner = createAgentRunner({
    scriptedBuilder: async ({ claim, wtDir, candidateIndex }) => {
      const attempt = ++calls[claim.id];
      if (claim.id === 'CL-a' && attempt === 1) throw new Error('Agent timed out after 600000ms');
      if (claim.id === 'CL-c' && candidateIndex === 0) throw new Error('Agent timed out after 600000ms');
      if (claim.id === 'CL-d') throw new Error('provider is down');
      fs.writeFileSync(path.join(wtDir, `${claim.id.slice(3)}.mjs`), 'export const value = () => 1;\n');
      return { vendor: 'local', model: 'scripted', tokensUsed: 100 };
    },
  });

  // v3.0 awaited every builder with Promise.all: this tick threw and all four claims were lost.
  const first = await runKernelTick(fx.run(runner, { enableConeMutation: false }));
  assert.deepEqual(first.infraRetried.sort(), ['CL-a', 'CL-d']);
  assert.deepEqual(first.proven.sort(), ['CL-b', 'CL-c'], 'CL-b finished, and CL-c won with its surviving candidate');
  assert.deepEqual(['CL-a', 'CL-b', 'CL-c', 'CL-d'].map((id) => store.getClaim(id).state), ['ARMED', 'LANDED', 'LANDED', 'ARMED']);

  const report = await runUntilIdle(fx.run(runner, { enableConeMutation: false, maxFreeRetries: 3 }));
  assert.equal(store.getClaim('CL-a').state, 'LANDED');
  // An outage is retried for free, a bounded number of times, and is never the claim's fault.
  assert.deepEqual([store.getClaim('CL-d').state, store.getClaim('CL-d').repairBudgetRemaining], ['ARMED', 1]);
  assert.ok(report.ticks.some((tick) => tick.parked.includes('CL-d')));
  assert.equal(calls['CL-d'], 4, 'one call in the first tick, then three free retries in the run');
  assert.ok(['CL-a', 'CL-b', 'CL-c'].every((id) => store.getClaim(id).repairBudgetRemaining === 1));
  assert.deepEqual([report.snapshot.verifiedCount, report.snapshot.quarantinedCount], [3, 0]);
  // Every call is in the ledger; the ones that died are unmeasured rather than free.
  assert.equal(report.snapshot.agentCalls, calls['CL-a'] + calls['CL-b'] + calls['CL-c'] + calls['CL-d']);
  assert.equal(report.snapshot.unmeasuredAgentCalls, 1 + 1 + calls['CL-d']);
  assert.deepEqual(store.listActiveLeases(), [], 'no lease outlives its tick');
});

test('scheduler: a claim left RACING by a dead worker is recovered, and the claim record keeps its declared risk', async (t) => {
  const fx = arenaFixture(t, { 'calc.mjs': 'export const add = (a, b) => a - b;\n' });
  const { store } = fx;
  store.putProbe({ id: 'p-add', surface: 'lib', command: libProbe('calc.mjs', 'm.add(2, 3) === 5') });
  const riskBreakdown = { irreversibility: 0.2, probeStrength: 0.9, ambiguity: 0.1, note: 'declared by the author' };
  store.putClaim({ id: 'CL-CRASH', requiredProbeIds: ['p-add'], scope: ['calc.mjs'], risk: 0.2, riskBreakdown });
  store.transitionClaim('CL-CRASH', 'ARMED');
  store.transitionClaim('CL-CRASH', 'RACING');
  // The worker died holding a lease that is nowhere near expiring.
  const dead = spawnSync(process.execPath, ['-e', '']);
  store.acquireLease({ resourceId: 'claim:CL-CRASH', workerId: `warp:${os.hostname()}:${dead.pid}:dead00`, ttlMs: 3_600_000 });
  assert.deepEqual(store.reapOrphanedRacingClaims(), [], 'the lease alone still looks alive');

  let calls = 0;
  const runner = createAgentRunner({
    scriptedBuilder: async ({ wtDir }) => {
      calls++;
      fs.writeFileSync(path.join(wtDir, 'calc.mjs'), 'export const add = (a, b) => a + b;\n');
      return { vendor: 'local', model: 'scripted', tokensUsed: 100 };
    },
  });
  const report = await runUntilIdle(fx.run(runner));
  assert.deepEqual(report.ticks[0].reaped, ['CL-CRASH']);
  const claim = store.getClaim('CL-CRASH');
  assert.deepEqual([claim.state, claim.repairBudgetRemaining, calls], ['LANDED', 1, 1]);
  // v3.0 overwrote both with the scheduler's own composite on every dispatch.
  assert.equal(claim.risk, 0.2);
  assert.deepEqual(claim.riskBreakdown, riskBreakdown);
});

test('scheduler: a prober probe that is red everywhere (exit 1) neither blocks nor becomes a requirement', async (t) => {
  const fx = arenaFixture(t, { 'calc.mjs': 'export const add = (a, b) => a - b;\n' });
  const { store } = fx;
  store.putProbe({ id: 'p-add', surface: 'lib', command: libProbe('calc.mjs', 'm.add(2, 3) === 5') });
  store.putClaim({ id: 'CL-ADD', requiredProbeIds: ['p-add'], scope: ['calc.mjs'], risk: 0.5 });
  let builderCalls = 0;
  const runner = createAgentRunner({
    scriptedBuilder: async ({ wtDir }) => {
      builderCalls++;
      fs.writeFileSync(path.join(wtDir, 'calc.mjs'), 'export const add = (a, b) => a + b;\n');
      return { vendor: 'openai', model: 'scripted', tokensUsed: 100 };
    },
    scriptedProber: async () => ({
      tokensUsed: 40,
      challenges: [
        { id: 'ch-hallucinated', probe: { id: 'p-hallucinated', surface: 'cli', command: 'exit 1' }, notes: 'this cannot possibly work' },
        { id: 'ch-prose', notes: 'I would have named it sum()' },
      ],
    }),
  });
  const report = await runUntilIdle(fx.run(runner));
  const claim = store.getClaim('CL-ADD');
  // v3.0: `exit 1` was a reproducible red, so it blocked, became required, and quarantined the claim.
  assert.deepEqual([claim.state, claim.repairBudgetRemaining, builderCalls], ['LANDED', 1, 1]);
  assert.deepEqual(claim.requiredProbeIds, ['p-add']);
  assert.deepEqual(store.listChallenges('CL-ADD').map((c) => [c.id, c.disposition]), [['ch-hallucinated', 'NOTE'], ['ch-prose', 'NOTE']]);
  assert.deepEqual([report.snapshot.blockingChallengesProven, report.snapshot.nitpickNotesIgnored, report.snapshot.quarantinedCount], [0, 2, 0]);
  assert.equal(report.snapshot.unmeasuredAgentCalls, 0, 'the prober reported its usage, so it is measured');
});

test('scheduler: a witnessed regression blocks and is repaired; a witnessed contradiction ends CONTESTED, not QUARANTINE', async (t) => {
  const broken = 'export const add = (a, b) => a - b;\nexport const sub = (a, b) => a - b;\n';
  const fx = arenaFixture(t, { 'calc.mjs': broken, 'legacy.mjs': 'export const total = (a, b) => a - b;\n' });
  const { store } = fx;
  store.putProbe({ id: 'p-add', surface: 'lib', command: libProbe('calc.mjs', 'm.add(2, 3) === 5') });
  store.putProbe({ id: 'p-total', surface: 'lib', command: libProbe('legacy.mjs', 'm.total(2, 3) === 5') });
  store.putClaim({ id: 'CL-ADD', requiredProbeIds: ['p-add'], scope: ['calc.mjs'], risk: 0.5 });
  store.putClaim({ id: 'CL-TOTAL', requiredProbeIds: ['p-total'], scope: ['legacy.mjs'], risk: 0.5 });
  const attempts = { 'CL-ADD': [], 'CL-TOTAL': [] };
  const runner = createAgentRunner({
    scriptedBuilder: async ({ claim, wtDir, contextPack, failureWitness }) => {
      attempts[claim.id].push(`${contextPack.dynamicTask}\n${failureWitness}`);
      if (claim.id === 'CL-ADD') {
        // First attempt fixes add() and breaks sub(); the repair fixes both.
        const sub = attempts[claim.id].length === 1 ? 'a + b' : 'a - b';
        fs.writeFileSync(path.join(wtDir, 'calc.mjs'), `export const add = (a, b) => a + b;\nexport const sub = (a, b) => ${sub};\n`);
      } else {
        fs.writeFileSync(path.join(wtDir, 'legacy.mjs'), `export const total = (a, b) => a + b; // attempt ${attempts[claim.id].length}\n`);
      }
      return { vendor: 'openai', model: 'scripted', tokensUsed: 100 };
    },
    scriptedProber: async ({ claim }) => (claim.id === 'CL-ADD'
      // Green on the base, red on the first candidate: a real regression with a witness.
      ? [{ id: 'ch-sub', probe: { id: 'p-sub', surface: 'lib', command: libProbe('calc.mjs', 'm.sub(5, 3) === 2') } }]
      // Green on the base only because it pins the very behavior the claim asks to change.
      : [{ id: 'ch-old', probe: { id: 'p-old-total', surface: 'lib', command: libProbe('legacy.mjs', 'm.total(2, 3) === -1') } }]),
  });
  const report = await runUntilIdle(fx.run(runner));

  // A medium-risk repair is arena-priced, so each claim costs 1 first attempt + 2 repair candidates.
  const add = store.getClaim('CL-ADD');
  assert.deepEqual([add.state, add.repairBudgetRemaining, attempts['CL-ADD'].length], ['LANDED', 0, 3]);
  assert.deepEqual(add.requiredProbeIds, ['p-add', 'p-sub'], 'the witnessed probe is now part of the claim');
  assert.ok(attempts['CL-ADD'][1].includes('p-sub'), 'the repair attempt is told which probe went red');
  assert.equal(store.listChallenges('CL-ADD')[0].disposition, 'BLOCK');

  const total = store.getClaim('CL-TOTAL');
  assert.deepEqual([total.state, attempts['CL-TOTAL'].length], ['CONTESTED', 3], 'three correct candidates, one standing contradiction');
  assert.equal(store.listChallenges('CL-TOTAL')[0].disposition, 'CONTESTED');
  assert.deepEqual([report.snapshot.contestedCount, report.snapshot.quarantinedCount, report.snapshot.verifiedCount], [1, 0, 1]);
  assert.equal(fx.git('show', `${store.getFrontier().verifiedHead}:legacy.mjs`), 'export const total = (a, b) => a - b;', 'nothing contested was landed');
});

test('scheduler: check before dispatch and check before blame prove collaterally fixed claims without an agent call', async (t) => {
  const fx = arenaFixture(t, { 'core.mjs': 'export const core = () => 0;\n', 'view.mjs': "import { core } from './core.mjs';\nexport const view = () => core();\n" });
  const { store } = fx;
  store.putProbe({ id: 'p-core', surface: 'lib', command: libProbe('core.mjs', 'm.core() === 1') });
  store.putProbe({ id: 'p-view', surface: 'lib', command: libProbe('view.mjs', 'm.view() === 1') });
  store.putProbe({ id: 'p-view-2', surface: 'lib', command: libProbe('view.mjs', 'm.view() + 1 === 2') });
  store.putClaim({ id: 'CL-1-core', requiredProbeIds: ['p-core'], scope: ['core.mjs'], risk: 0.1 });
  store.putClaim({ id: 'CL-2-view', requiredProbeIds: ['p-view'], scope: ['view.mjs'], risk: 0.1 });
  store.putClaim({ id: 'CL-3-view', requiredProbeIds: ['p-view-2'], scope: ['view.mjs'], risk: 0.1 });
  const calls = { 'CL-1-core': 0, 'CL-2-view': 0, 'CL-3-view': 0 };
  const runner = createAgentRunner({
    scriptedBuilder: async ({ claim, wtDir }) => {
      calls[claim.id]++;
      // Only the core builder changes anything; the view builder finds nothing to change in view.mjs.
      if (claim.id === 'CL-1-core') fs.writeFileSync(path.join(wtDir, 'core.mjs'), 'export const core = () => 1;\n');
      return { vendor: 'local', model: 'scripted', tokensUsed: 700 };
    },
  });
  // Two builders per tick: CL-3 waits for the second tick.
  const first = await runKernelTick(fx.run(runner, { maxConcurrency: 2 }));
  // CL-2's builder made no diff on a red base. v3.0 charged it a repair; the change admitted in the
  // same tick already made it green, so there is nothing to repair.
  assert.deepEqual(first.proven.sort(), ['CL-1-core', 'CL-2-view']);
  assert.deepEqual(first.repairScheduled, []);
  assert.equal(store.getClaim('CL-2-view').repairBudgetRemaining, 1);

  const second = await runKernelTick(fx.run(runner, { maxConcurrency: 2 }));
  assert.deepEqual(second.satisfiedBeforeDispatch, ['CL-3-view']);
  assert.deepEqual(second.executed, []);
  assert.deepEqual(calls, { 'CL-1-core': 1, 'CL-2-view': 1, 'CL-3-view': 0 });
  assert.ok(['CL-1-core', 'CL-2-view', 'CL-3-view'].every((id) => store.getClaim(id).state === 'LANDED'));
  const coreChange = store.listChangesForClaim('CL-1-core')[0].id;
  assert.deepEqual(store.listSavings().map((s) => [s.claimId, s.savedByChangeId, s.estimatedTokensSaved]),
    [['CL-2-view', coreChange, 700], ['CL-3-view', coreChange, 700]], 'a saving is credited to the change that did the work, at its measured cost');
});

test('scheduler: a builder with no diff on a claim that is green anyway proves it instead of burning a repair', async (t) => {
  const fx = arenaFixture(t, { 'calc.mjs': 'export const add = (a, b) => a + b;\n' });
  const { store } = fx;
  store.putProbe({ id: 'p-env', surface: 'cli', command: 'true' });
  store.putClaim({ id: 'CL-ENV', requiredProbeIds: ['p-env'], scope: ['calc.mjs'], risk: 0.1 });
  let observations = 0;
  let calls = 0;
  // An oracle whose first observation was red for a reason that is gone by the time the builder looked.
  const evaluateClaimProbes = async () => (++observations === 1
    ? { passed: false, receipts: [{ probeId: 'p-env', passed: false, exitCode: 1, stderrPreview: 'registry unreachable' }] }
    : { passed: true, receipts: [] });
  const runner = createAgentRunner({ scriptedBuilder: async () => { calls++; return { vendor: 'local', model: 'scripted', tokensUsed: 50 }; } });
  const report = await runUntilIdle(fx.run(runner, {}, { evaluateClaimProbes }));
  const claim = store.getClaim('CL-ENV');
  assert.deepEqual([claim.state, claim.repairBudgetRemaining, calls], ['LANDED', 1, 1]);
  assert.deepEqual(report.ticks[0].repairScheduled, []);
});

test('scheduler: in the T2 arena the candidate whose code the probes pin down wins, measured by real mutants', async (t) => {
  const tangled = [
    'export function isAdult(age) {',
    '  if (age === null) return false;',
    '  return age >= 18;',
    '}',
    '',
  ].join('\n');
  const pinned = [
    '// Adults are 18 or older.',
    'const ADULT_AGE = 18;',
    '',
    'export function isAdult(age) {',
    '  return age >= ADULT_AGE;',
    '}',
    '',
  ].join('\n');
  const arena = async (config) => {
    const fx = arenaFixture(t, { 'age.mjs': 'export function isAdult(age) { return false; }\n' });
    const { store } = fx;
    store.putProbe({ id: 'p-adult', surface: 'lib', command: libProbe('age.mjs', 'm.isAdult(30) === true') });
    store.putProbe({ id: 'p-child', surface: 'lib', command: libProbe('age.mjs', 'm.isAdult(5) === false') });
    store.putClaim({ id: 'CL-AGE', requiredProbeIds: ['p-adult', 'p-child'], scope: ['age.mjs'], risk: 0.9 });
    const strategies = [];
    const runner = createAgentRunner({
      scriptedBuilder: async ({ wtDir, strategy, candidateIndex }) => {
        strategies.push(strategy);
        // Candidate 0 is the smaller diff but carries a branch no probe exercises.
        fs.writeFileSync(path.join(wtDir, 'age.mjs'), candidateIndex === 0 ? tangled : pinned);
        return { vendor: 'local', model: 'scripted', tokensUsed: 100 };
      },
    });
    const report = await runUntilIdle(fx.run(runner, config));
    assert.deepEqual(strategies.sort(), ['arena_lubricate', 'arena_primary'], 'declared risk 0.9 races two builders on the first attempt');
    assert.equal(store.getClaim('CL-AGE').state, 'LANDED');
    return { report, landed: fx.git('show', `${store.getFrontier().verifiedHead}:age.mjs`) + '\n' };
  };

  const measured = await arena({});
  const [entry] = measured.report.ticks[0].arena;
  const rates = Object.values(entry.mutationKillRates).sort();
  assert.equal(entry.claimId, 'CL-AGE');
  assert.deepEqual(rates, [0.6, 1], 'the untested branch leaves 2 of 5 mutants alive; the pinned candidate loses none');
  assert.equal(measured.landed, pinned);

  // Control: without the measurement the tie goes to the smaller diff, i.e. to the weaker code.
  const unmeasured = await arena({ enableConeMutation: false });
  assert.deepEqual(unmeasured.report.ticks[0].arena, []);
  assert.equal(unmeasured.landed, tangled);
});
