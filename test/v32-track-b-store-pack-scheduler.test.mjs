// Self-Loop v3.2 · Track B regression suite: the store's obligation lifecycle, persistent dispatch
// breaker and retention; the commit-pinned, budget-capped context pack; and the scheduler's use of
// both, including the standing-regression hole in promotion. Every test here fails on v3.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store.mjs';
import { compileContextPack } from '../src/pack.mjs';
import { admitToCandidateTrain } from '../src/train.mjs';
import { createWorktreePool, createAgentRunner } from '../src/runners.mjs';
import { runKernelTick, runUntilIdle } from '../src/scheduler.mjs';
import * as probeMod from '../src/probe.mjs';

const N = 20_000;
const MiB = 1024 * 1024;
const SELF_LOOP_BIN = fileURLToPath(new URL('../bin/self-loop', import.meta.url));
const KERNEL_HOOKS = {
  evaluateProbe: probeMod.evaluateProbe,
  evaluateClaimProbes: probeMod.evaluateClaimProbes,
  adjudicateChallenge: probeMod.adjudicateChallenge,
  runShellCommand: probeMod.runShellCommand,
};

/** A scratch directory with a store in it; everything is closed and removed after the test. */
function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-v32b-'));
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
  git('config', 'user.name', 'V32 Test');
  git('config', 'user.email', 'v32@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  const baseSha = commit('base', files);
  return { ...env, repoDir, git, commit, baseSha };
}

/** A repository, a store and a worktree pool: what one `self-loop run` works with. */
function kernelFixture(t, files) {
  const fx = repo(t, files);
  const store = fx.open();
  const workPool = createWorktreePool(fx.repoDir, path.join(fx.stateDir, 'wt'));
  return { ...fx, store, workPool, run: (runner, config = {}, hooks = KERNEL_HOOKS, on = store) => ({ store: on, repoDir: fx.repoDir, runner, workPool, hooks, config }) };
}

const events = (store) => (fs.existsSync(store.eventsPath) ? fs.readFileSync(store.eventsPath, 'utf8') : '')
  .split('\n').filter(Boolean).map((line) => JSON.parse(line));
const eventsOf = (store, type) => events(store).filter((event) => event.type === type).map((event) => event.payload);

/** Reads the database behind the store's back, through a connection of its own. */
function sql(store, query) {
  const db = new DatabaseSync(store.dbPath);
  try {
    return db.prepare(query).all();
  } finally {
    db.close();
  }
}
const count = (store, table) => Number(sql(store, `SELECT COUNT(*) AS n FROM ${table}`)[0].n);
const bytes = (file) => fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
const gunzipEvents = (file) => zlib.gunzipSync(fs.readFileSync(file)).toString('utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
const consecutive = (list) => list.every((event, i) => i === 0 || event.seq === list[i - 1].seq + 1);

/** `node -e` probe: exits 0 iff `expr` (which may use the imported module `m`) is true. */
const libProbe = (file, expr) => `node -e "import('./${file}').then(m => process.exit(${expr} ? 0 : 1))"`;

// ---------------------------------------------------------------------------------------------
// Layer 0 · store
// ---------------------------------------------------------------------------------------------

test('store: claims and decisions are filtered in SQL on indexed columns, and RETIRED is a terminal state', (t) => {
  const store = scratch(t).open();
  store.tx(() => {
    for (let i = 0; i < 3000; i++) {
      const state = { 7: 'REPAIR', 8: 'RETIRED', 9: 'CONTESTED' }[i % 1000] ?? 'LANDED';
      store.putClaim({ id: `CL-${i}`, state, rootCauseCluster: i % 1500 === 7 ? 'rc-auth' : null });
      store.putDecision({ id: `D-${i}`, kind: i % 1000 === 3 ? 'invariant' : 'goal', status: i % 1000 === 5 ? 'assumed' : 'live', text: `decision ${i}` });
    }
  });
  const ids = (list) => list.map((entry) => entry.id);
  assert.deepEqual(ids(store.listClaims({ state: 'REPAIR' })), ['CL-7', 'CL-1007', 'CL-2007']);
  assert.deepEqual(ids(store.listClaims({ states: ['RETIRED', 'CONTESTED'] })), ['CL-8', 'CL-9', 'CL-1008', 'CL-1009', 'CL-2008', 'CL-2009']);
  assert.deepEqual(ids(store.listClaims({ cluster: 'rc-auth' })), ['CL-7', 'CL-1507']);
  assert.deepEqual(ids(store.listClaims({ state: 'LANDED', cluster: 'rc-auth' })), ['CL-1507']);
  assert.equal(store.listClaims().length, 3000);
  assert.deepEqual(ids(store.listDecisions({ status: 'assumed' })), ['D-5', 'D-1005', 'D-2005']);
  assert.deepEqual(ids(store.listDecisions({ kind: 'invariant' })), ['D-3', 'D-1003', 'D-2003']);
  assert.deepEqual(ids(store.listDecisions({ status: 'assumed', kind: 'invariant' })), []);
  assert.equal(store.listDecisions({ statuses: ['live', 'assumed'] }).length, 3000);

  const plan = (query) => sql(store, `EXPLAIN QUERY PLAN ${query}`).map((row) => row.detail).join(' | ');
  assert.match(plan("SELECT json FROM claims WHERE state IN ('REPAIR', 'ARMED')"), /idx_claims_state/);
  assert.match(plan("SELECT json FROM decisions WHERE status IN ('assumed')"), /idx_decisions_status/);
  assert.match(plan("SELECT json FROM receipts WHERE commit_sha = 'x'"), /idx_receipts_commit/);

  const snap = store.summary();
  assert.ok(snap.TERMINAL_OR_ISOLATED.includes('RETIRED'));
  assert.deepEqual([snap.totalClaims, snap.retiredCount, snap.contestedCount], [3000, 3, 3]);
});

test('store: putClaim is idempotent, and a LANDED, QUARANTINE or RETIRED claim is only rewound with allowAmend', (t) => {
  const store = scratch(t).open();
  const input = { id: 'CL-login', title: 'Login survives an empty token', requiredProbeIds: ['p-login'], scope: ['src/auth'] };
  store.putClaim(input);
  store.transitionClaim('CL-login', 'ARMED');
  const armed = store.getClaim('CL-login');
  const logged = events(store).length;
  assert.deepEqual(store.putClaim(armed), armed, 'the stored claim comes back');
  assert.deepEqual(store.putClaim({ ...input, state: 'ARMED' }), armed, 'the same registration is the same claim, createdAt included');
  assert.deepEqual(store.putClaim({ ...input, state: 'ARMED' }, { allowAmend: true }), armed);
  assert.equal(events(store).length, logged, 'putting what is already stored writes no event');

  for (const terminal of ['LANDED', 'QUARANTINE', 'RETIRED']) {
    const id = `CL-${terminal}`;
    const stored = store.putClaim({ id, state: terminal, repairBudgetRemaining: 0 });
    for (const target of ['OPEN', 'ARMED', 'RACING', 'REPAIR']) {
      assert.throws(() => store.putClaim({ ...stored, state: target }),
        { message: `Cannot rewind terminal claim ${id} from ${terminal} to ${target} without allowAmend` });
    }
    assert.deepEqual(store.getClaim(id), stored, 'a refused rewind changes nothing');
  }
  // What registering a claim again does once it has landed: v3.1 silently sent it back to OPEN.
  store.putClaim({ id: 'CL-again', state: 'LANDED' });
  assert.throws(() => store.putClaim({ id: 'CL-again', requiredProbeIds: ['p-again'] }), /Cannot rewind terminal claim CL-again from LANDED to OPEN without allowAmend/);

  // Not a rewind: a terminal claim can still be annotated.
  assert.equal(store.putClaim({ ...store.getClaim('CL-LANDED'), title: 'renamed' }).title, 'renamed');
  assert.deepEqual(eventsOf(store, 'claim.amended'), []);

  // An amendment is explicit and recorded, and the breaker the old form tripped does not hold it back.
  const slot = { claimId: 'CL-LANDED', role: 'builder', strategy: 'direct' };
  assert.deepEqual([store.claimDispatchSlot(slot).allowed, store.claimDispatchSlot(slot).allowed], [true, false]);
  const reopened = store.putClaim({ ...store.getClaim('CL-LANDED'), state: 'OPEN' }, { allowAmend: true });
  assert.equal(store.getClaim('CL-LANDED').state, 'OPEN');
  assert.equal(store.claimDispatchSlot(slot).allowed, true);
  store.putClaim({ ...reopened, title: 'amended in place' }, { allowAmend: true });
  assert.deepEqual(eventsOf(store, 'claim.amended'), [
    { id: 'CL-LANDED', fromState: 'LANDED', toState: 'OPEN' },
    { id: 'CL-LANDED', fromState: 'OPEN', toState: 'OPEN' },
  ]);
  // allowAmend is not an owner reset: the dispute budget still only goes down.
  assert.throws(() => store.putClaim({ ...store.getClaim('CL-QUARANTINE'), state: 'ARMED', repairBudgetRemaining: 1 }, { allowAmend: true }), /Monotonic budget violation/);
});

test('store: a superseded decision retires exactly the standing claims left without a live goal, and marks NORTH_STAR stale', (t) => {
  const { open, stateDir } = scratch(t);
  let store = open();
  assert.deepEqual(store.getPolicyState(), { policyRevision: 0, northStarDirty: false });
  store.putDecision({ id: 'D-csv', text: 'Exports are CSV.' });
  store.putDecision({ id: 'D-utf8', text: 'Exports are UTF-8.' });
  assert.deepEqual(store.getPolicyState(), { policyRevision: 2, northStarDirty: true });
  store.putDecision({ id: 'D-csv', text: 'Exports are CSV.' });
  assert.equal(store.getPolicyState().policyRevision, 2, 'the same card again is not a policy change');
  assert.throws(() => store.putDecision({ id: 'D-owner', tier: 'owner_directive', sourceWordId: 'w-1', text: 'The owner says so.' }), /Authority violation/);
  assert.equal(store.getPolicyState().policyRevision, 2, 'a refused card leaves the revision alone');

  // NORTH_STAR.md is rendered from a revision: it is clean only if no card arrived since.
  assert.equal(store.markNorthStarClean(1), false);
  assert.equal(store.getPolicyState().northStarDirty, true);
  assert.equal(store.markNorthStarClean(2), true);
  assert.equal(store.getPolicyState().northStarDirty, false);

  const claim = (id, state, goalDecisionIds) => store.putClaim({ id, state, goalDecisionIds });
  claim('CL-landed', 'LANDED', ['D-csv']);
  claim('CL-moot', 'MOOT', ['D-csv']);
  claim('CL-proven', 'PROVEN', ['D-csv']);
  claim('CL-both', 'LANDED', ['D-csv', 'D-utf8']);
  claim('CL-working', 'REPAIR', ['D-csv']);
  claim('CL-quarantined', 'QUARANTINE', ['D-csv']);
  claim('CL-free', 'LANDED', []);
  claim('CL-other', 'LANDED', ['D-utf8']);
  const states = () => Object.fromEntries(store.listClaims().map((c) => [c.id, c.state]));

  store.putDecision({ id: 'D-jsonl', text: 'Exports are JSON lines.', supersedes: 'D-csv' });
  assert.equal(store.getDecision('D-csv').status, 'superseded');
  assert.deepEqual(states(), {
    'CL-landed': 'RETIRED',
    'CL-moot': 'RETIRED',
    'CL-proven': 'RETIRED',
    'CL-both': 'LANDED', // D-utf8 still wants it
    'CL-working': 'REPAIR', // not standing: its own lifecycle decides
    'CL-quarantined': 'QUARANTINE',
    'CL-free': 'LANDED', // serves no decision at all
    'CL-other': 'LANDED',
  });
  assert.deepEqual(store.getPolicyState(), { policyRevision: 3, northStarDirty: true });
  const retired = () => eventsOf(store, 'claim.transition').filter((p) => p.to === 'RETIRED').map((p) => [p.id, p.from, p.cause, p.spendBudget]);
  assert.deepEqual(retired(), [
    ['CL-landed', 'LANDED', 'decision-superseded', false],
    ['CL-moot', 'MOOT', 'decision-superseded', false],
    ['CL-proven', 'PROVEN', 'decision-superseded', false],
  ]);

  // The last live goal goes (a card can also be retired in place): now nothing wants CL-both.
  store.putDecision({ ...store.getDecision('D-utf8'), status: 'superseded' });
  assert.deepEqual([states()['CL-both'], states()['CL-other'], store.summary().retiredCount], ['RETIRED', 'RETIRED', 5]);

  // RETIRED absorbs a late kernel verdict and refuses a silent re-registration; the owner can revive it.
  assert.equal(store.transitionClaim('CL-landed', 'LANDED').state, 'RETIRED');
  assert.equal(retired().length, 5);
  assert.throws(() => store.putClaim({ id: 'CL-landed', goalDecisionIds: ['D-csv'] }), /Cannot rewind terminal claim CL-landed from RETIRED to OPEN/);
  assert.equal(store.transitionClaim('CL-landed', 'ARMED', {}, { caller: 'owner' }).state, 'ARMED');

  // Both the revision and the flag are durable, and a stale render cannot clear a newer card.
  store.close();
  store = open(stateDir);
  assert.deepEqual(store.getPolicyState(), { policyRevision: 4, northStarDirty: true });
  assert.equal(store.markNorthStarClean(3), false);
  assert.equal(store.markNorthStarClean(4), true);
  assert.deepEqual(store.summary().northStarDirty, false);
});

test(`store: the dispatch breaker holds for ${N} attempts across 200 restarts and an A/B oscillation`, (t) => {
  const { open, stateDir } = scratch(t);
  let store = open();
  const restartEvery100 = (i) => {
    if (i % 100 !== 99) return;
    store.close();
    store = open(stateDir);
  };
  const slot = { claimId: 'CL-flaky', role: 'builder', strategy: 'direct', maxAttempts: 4 };
  const granted = [];
  let denied = null;
  for (let i = 0; i < N; i++) {
    const res = store.claimDispatchSlot({ ...slot, fingerprint: `fp-${i % 2}` });
    if (res.allowed) granted.push(res);
    else denied = res;
    restartEvery100(i);
  }
  assert.deepEqual(granted, [1, 2, 3, 4].map((attempts) => ({ allowed: true, epoch: 0, attempts })), 'v3.1 counted in memory: 200 restarts bought 800 dispatches');
  assert.deepEqual(denied, { allowed: false, epoch: 0, attempts: 4, reason: 'epoch-exhausted' });
  // Another strategy for the same claim has its own slot in the same epoch.
  assert.deepEqual(store.claimDispatchSlot({ ...slot, strategy: 'repair', maxAttempts: 1 }), { allowed: true, epoch: 0, attempts: 1 });
  assert.equal(store.claimDispatchSlot({ ...slot, strategy: 'repair', maxAttempts: 1 }).allowed, false);

  // Progress opens a new epoch once per milestone: a base that flips A, B, A, B ... earns two epochs,
  // not 20,000. One dispatch was made in the first before the second began, and four in the second.
  let advanced = 0;
  let allowed = 0;
  for (let i = 0; i < N; i++) {
    if (store.advanceDispatchEpoch({ claimId: 'CL-flaky', milestone: `base:${i % 2 === 0 ? 'A' : 'B'}`, reason: 'rebase' }).advanced) advanced++;
    if (store.claimDispatchSlot(slot).allowed) allowed++;
    restartEvery100(i);
  }
  assert.deepEqual([advanced, allowed], [2, 1 + 4]);
  assert.deepEqual(store.advanceDispatchEpoch({ claimId: 'CL-flaky', milestone: 'base:A' }), { advanced: false, epoch: 2, reason: 'milestone-seen' });

  // The explicit reset (owner retry, recovered adapter, changed requirement) always advances and forgets.
  assert.deepEqual(store.advanceDispatchEpoch({ claimId: 'CL-flaky', milestone: null, reason: 'owner' }), { advanced: true, epoch: 3 });
  assert.deepEqual(store.advanceDispatchEpoch({ claimId: 'CL-flaky', milestone: 'base:A' }), { advanced: true, epoch: 4 });
  assert.deepEqual(store.claimDispatchSlot(slot), { allowed: true, epoch: 4, attempts: 1 });
  assert.deepEqual(eventsOf(store, 'dispatch.epoch_advanced'), [
    { claimId: 'CL-flaky', epoch: 1, milestone: 'base:A', reason: 'rebase' },
    { claimId: 'CL-flaky', epoch: 2, milestone: 'base:B', reason: 'rebase' },
    { claimId: 'CL-flaky', epoch: 3, milestone: null, reason: 'owner' },
    { claimId: 'CL-flaky', epoch: 4, milestone: 'base:A', reason: 'progress' },
  ]);

  // The milestone memory is bounded as well.
  store.tx(() => {
    for (let i = 0; i < 600; i++) store.advanceDispatchEpoch({ claimId: 'CL-wide', milestone: `m-${i}` });
  });
  const [wide] = sql(store, "SELECT epoch, milestones_json FROM dispatch_epochs WHERE claim_id = 'CL-wide' AND role = '*'");
  assert.deepEqual([Number(wide.epoch), JSON.parse(wide.milestones_json).length], [600, 256]);
});

test('store: a blind prober answer is remembered per (claim, base, probes), across restarts, while the claim is worked on', (t) => {
  const { open, stateDir } = scratch(t);
  let store = open();
  store.putClaim({ id: 'CL-1', state: 'ARMED' });
  const key = { claimId: 'CL-1', baseSha: 'a'.repeat(40), probesDigest: 'digest-1' };
  const result = { vendor: 'openai', model: 'scripted', challenges: [{ id: 'ch-1', probe: { id: 'p-edge', command: 'false' } }] };
  assert.equal(store.getProberCache(key), null);
  store.putProberCache({ ...key, result });
  store.close();
  store = open(stateDir);
  assert.deepEqual(store.getProberCache(key), result);
  assert.equal(store.getProberCache({ ...key, baseSha: 'b'.repeat(40) }), null, 'a new base is a new question');
  assert.equal(store.getProberCache({ ...key, probesDigest: 'digest-2' }), null, 'so is a changed probe');

  // Retention keeps the two newest answers of a claim in work, and none of a claim that is done.
  store.putProberCache({ ...key, probesDigest: 'digest-2', result });
  store.putProberCache({ ...key, probesDigest: 'digest-3', result });
  assert.equal(store.compact().proberMemos, 1);
  assert.deepEqual([store.getProberCache(key), store.getProberCache({ ...key, probesDigest: 'digest-3' })], [null, result]);
  store.transitionClaim('CL-1', 'QUARANTINE');
  assert.equal(store.compact().proberMemos, 2);
  assert.equal(count(store, 'prober_memo'), 0);
});

test('store: an attempt is one ledger row however often it is reported, and the per-claim cost only counts what was measured', (t) => {
  const { open, stateDir } = scratch(t);
  let store = open();
  store.putClaim({ id: 'CL-1' });
  store.putClaim({ id: 'CL-2' });
  const numbers = () => {
    const s = store.summary();
    return [s.agentCalls, s.measuredCalls, s.unmeasuredCalls, s.totalTokens, s.tokensPerMeasuredClaim];
  };
  assert.deepEqual(numbers(), [0, 0, 0, 0, null]);
  const call = { claimId: 'CL-1', role: 'builder', vendor: 'anthropic', model: 'm', attemptId: 'CL-1:direct:0:e1a1' };
  // The placeholder is written before the dispatch: a call that dies is unmeasured, not free.
  assert.deepEqual(store.recordTokenUsage({ ...call, tokens: null }), { deduped: false });
  assert.deepEqual(numbers(), [1, 0, 1, 0, null], 'no measured call: there is no per-claim cost, and certainly not 0');
  assert.deepEqual(store.recordTokenUsage({ ...call, tokens: 1200, cacheHitTokens: 300 }), { deduped: false });
  assert.deepEqual(store.recordTokenUsage({ ...call, tokens: 1200, cacheHitTokens: 300 }), { deduped: true }, 'a report that arrives twice counts once');
  assert.deepEqual(store.recordTokenUsage({ ...call, tokens: null }), { deduped: true });
  assert.deepEqual(numbers(), [1, 1, 0, 1200, 1200]);
  assert.deepEqual([store.getClaim('CL-1').tokensUsed, store.getClaim('CL-1').handoffsUsed], [1200, 1]);

  // Calls without an attempt id are separate calls, as before.
  store.recordTokenUsage({ claimId: 'CL-2', role: 'builder', vendor: 'v', model: 'm', tokens: null });
  store.recordTokenUsage({ claimId: 'CL-2', role: 'builder', vendor: 'v', model: 'm', tokens: null });
  assert.deepEqual(numbers(), [3, 1, 2, 1200, 1200], 'CL-2 was never measured, so it is not in the divisor');
  store.recordTokenUsage({ claimId: 'CL-2', role: 'builder', vendor: 'v', model: 'm', tokens: 800 });
  assert.deepEqual(numbers(), [4, 2, 2, 2000, 1000]);
  const snap = store.summary();
  assert.deepEqual([snap.measuredAgentCalls, snap.unmeasuredAgentCalls, snap.tokensPerVerifiedClaim], [2, 2, 0], 'the v3.1 fields are still there');
  store.close();

  // A v3.1 ledger has no attempt_id column: it is added in place and the rows stay.
  const raw = new DatabaseSync(path.join(stateDir, 'warp.sqlite'));
  raw.exec(`
    DROP TABLE token_ledger;
    CREATE TABLE token_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT, claim_id TEXT, role TEXT NOT NULL, vendor TEXT NOT NULL, model TEXT NOT NULL,
      tokens INTEGER, cache_hit_tokens INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER NOT NULL DEFAULT 0, recorded_at TEXT NOT NULL
    );
    INSERT INTO token_ledger (claim_id, role, vendor, model, tokens, recorded_at) VALUES
      ('CL-1', 'builder', 'v', 'm', 500, '2026-01-01T00:00:00Z'), ('CL-1', 'builder', 'v', 'm', NULL, '2026-01-02T00:00:00Z');
  `);
  raw.close();
  store = open(stateDir);
  assert.deepEqual(numbers(), [2, 1, 1, 500, 500]);
  store.recordTokenUsage({ ...call, tokens: 100 });
  assert.deepEqual(store.recordTokenUsage({ ...call, tokens: 100 }), { deduped: true });
  assert.deepEqual(numbers(), [3, 2, 1, 600, 600]);
});

test('store: the settled watermark keeps a compacted journal from handing old admissions back as unpromoted', (t) => {
  const { open, stateDir } = scratch(t);
  let store = open();
  const row = (n) => ({ changeId: `chg-${n}`, claimId: `cl-${n}`, baseSha: 'sha-0', parentSha: `sha-${n - 1}`, integratedSha: `sha-${n}`, treeSha: `tree-${n}` });
  const unpromoted = () => store.listAdmissions({ unpromotedOnly: true }).map((r) => r.changeId);
  store.setVerifiedHead('sha-0', null);
  store.setCandidateHead('sha-0', null);
  for (const n of [1, 2, 3]) store.recordAdmission(row(n));
  store.setCandidateHead('sha-3', 'sha-0');
  assert.deepEqual(unpromoted(), ['chg-1', 'chg-2', 'chg-3']);
  store.setVerifiedHead('sha-3', 'sha-0');
  assert.deepEqual(unpromoted(), []);

  // v3.1 inferred "promoted" from the journal row of the verified head alone. Without that row
  // (retention removed it, or the head was published without one) every old admission came back
  // as pending, and the next tick tried to promote history a second time.
  const raw = new DatabaseSync(store.dbPath);
  raw.exec("DELETE FROM admissions WHERE integrated_sha = 'sha-3'");
  raw.close();
  assert.deepEqual([store.listAdmissions().length, unpromoted()], [2, []]);
  store.setVerifiedHead('sha-published-elsewhere', 'sha-3');
  assert.deepEqual(unpromoted(), []);
  store.close();
  store = open(stateDir);
  assert.deepEqual(unpromoted(), [], 'the watermark is in the store, not in the process');
  const next = store.recordAdmission({ ...row(4), parentSha: 'sha-published-elsewhere' });
  assert.ok(next.seq > 3);
  assert.deepEqual(unpromoted(), ['chg-4']);
});

test(`store: ${N} promotion rounds stay O(1) on disk without anyone calling compact()`, (t) => {
  const { open, stateDir } = scratch(t);
  let store = open();
  for (let p = 0; p < 4; p++) store.putProbe({ id: `p-${p}`, surface: 'cli', command: 'true' });
  store.tx(() => {
    for (let c = 0; c < 50; c++) store.putClaim({ id: `CL-${c}`, state: 'LANDED' });
  });
  const wal = `${store.dbPath}-wal`;
  let maxWal = 0;
  let emptyWalSeen = 0;
  for (let i = 0; i < N; i++) {
    const sha = `sha-${i}`;
    const prev = i === 0 ? null : `sha-${i - 1}`;
    // One round: a change is observed, admitted and promoted.
    store.tx(() => {
      store.putChange({ id: `chg-${i}`, claimId: `CL-${i % 50}`, baseCommit: prev ?? 'root', headCommit: `head-${i}` });
      store.mintAndStoreReceipt({ evidenceKey: `ek-${i}`, commitSha: sha, probeId: `p-${i % 4}`, exitCode: 0 });
      store.setCandidateHead(sha, prev);
      store.recordAdmission({ changeId: `chg-${i}`, claimId: `CL-${i % 50}`, baseSha: prev ?? 'root', parentSha: prev ?? 'root', integratedSha: sha, treeSha: `tree-${i}` });
      store.setVerifiedHead(sha, prev);
    });
    const walBytes = bytes(wal);
    maxWal = Math.max(maxWal, walBytes);
    if (walBytes === 0) emptyWalSeen++;
  }

  // Rows: a 128-wide history window and the few rounds since the last pass, whatever the number of rounds.
  const rows = ['admissions', 'changes', 'receipts'].map((table) => count(store, table));
  assert.ok(rows[0] <= 128 + 32 && rows[1] <= 128 + 32 && rows[2] <= 9 + 32, `admissions, changes, receipts: ${rows}`);
  assert.deepEqual(store.listAdmissions({ unpromotedOnly: true }), [], 'nothing behind the watermark is pending');
  assert.equal(count(store, 'claims'), 50, 'obligations are not history: no claim is dropped');
  assert.ok(bytes(store.dbPath) < 2 * MiB, `database is ${bytes(store.dbPath)} bytes`);

  // Log: the live file and at most two compressed segments, gapless from the oldest one kept.
  const logs = fs.readdirSync(stateDir).filter((name) => name.startsWith('events')).sort();
  assert.deepEqual(logs, ['events.1.jsonl.gz', 'events.2.jsonl.gz', 'events.jsonl']);
  assert.ok(bytes(store.eventsPath) < 2 * MiB + 64 * 1024, `events.jsonl is ${bytes(store.eventsPath)} bytes`);
  const [older, newer, live] = [gunzipEvents(path.join(stateDir, 'events.2.jsonl.gz')), gunzipEvents(path.join(stateDir, 'events.1.jsonl.gz')), events(store)];
  assert.ok(consecutive([...older, ...newer, ...live]), 'rotation neither drops nor reorders a line');
  assert.ok(older[0].seq > 1, 'the segments before those two are gone');

  // WAL: truncated by the periodic pass all along, and by an explicit compact() at once.
  assert.ok(maxWal < 9 * MiB, `the WAL peaked at ${maxWal} bytes`);
  assert.ok(emptyWalSeen >= 100, `the WAL was seen truncated ${emptyWalSeen} times`);
  if (bytes(wal) === 0) store.appendEvent('wal.not.empty', {});
  assert.equal(store.compact().walTruncated, true);
  assert.equal(bytes(wal), 0);
  assert.deepEqual([count(store, 'admissions'), count(store, 'changes'), store.listAdmissions()[0].changeId], [128, 128, `chg-${N - 128}`]);
  assert.ok(count(store, 'receipts') <= 9, 'the head, and the two newest receipts of each of the four probes');

  // A restart sees the same frontier, and the next admission is the only pending one.
  store.close();
  store = open(stateDir);
  assert.deepEqual(store.getFrontier(), { candidateHead: `sha-${N - 1}`, verifiedHead: `sha-${N - 1}` });
  assert.deepEqual(store.listAdmissions({ unpromotedOnly: true }), []);
  store.recordAdmission({ changeId: 'chg-next', claimId: 'CL-0', baseSha: `sha-${N - 1}`, parentSha: `sha-${N - 1}`, integratedSha: 'sha-next', treeSha: 'tree-next' });
  assert.deepEqual(store.listAdmissions({ unpromotedOnly: true }).map((r) => r.changeId), ['chg-next']);
});

test(`store: ${N} failed attempts with no promotion at all stay bounded as well`, (t) => {
  const { open, stateDir } = scratch(t);
  const store = open();
  const witnessDir = path.join(stateDir, 'witness');
  fs.mkdirSync(witnessDir);
  const witnessOf = (i) => path.join(witnessDir, `rcpt-try-${i}.log`);
  const tenMinutesAgo = new Date(Date.now() - 600_000);
  store.setVerifiedHead('sha-v', null);
  store.setCandidateHead('sha-v', null);
  store.putClaim({ id: 'CL-red', state: 'REPAIR', repairBudgetRemaining: 0, lastWitnessPath: witnessOf(0) });
  for (let i = 0; i < N; i++) {
    const logged = i % 20 === 0;
    if (logged) {
      fs.writeFileSync(witnessOf(i), `attempt ${i} is red\n`);
      fs.utimesSync(witnessOf(i), tenMinutesAgo, tenMinutesAgo);
    }
    store.putChange({ id: `chg-${i}`, claimId: 'CL-red', strategy: 'repair', baseCommit: 'sha-v', headCommit: `try-${i}` });
    store.mintAndStoreReceipt({ id: `rcpt-try-${i}`, evidenceKey: `ek-${i}`, commitSha: `try-${i}`, probeId: `p-${i % 3}`, exitCode: 1, witnessPath: logged ? witnessOf(i) : null });
  }
  // 128 kept, plus what was written since the last automatic pass (one every 256 writes).
  assert.ok(count(store, 'changes') <= 128 + 128, `${count(store, 'changes')} changes`);
  assert.ok(count(store, 'receipts') <= 128 + 128 + 6, `${count(store, 'receipts')} receipts`);
  const logs = fs.readdirSync(witnessDir);
  assert.ok(logs.length <= 16, `${logs.length} witness logs`);
  assert.ok(logs.includes('rcpt-try-0.log'), 'the log the open claim points at is pinned');
  assert.ok(store.getChange(`chg-${N - 1}`), 'the newest candidate of the open claim is kept');
  assert.equal(store.getChange('chg-0'), null);
  assert.ok(eventsOf(store, 'store.compacted').length >= 100, 'retention ran by itself, and said so');
  assert.ok(bytes(store.dbPath) < 2 * MiB);
  assert.deepEqual(store.getFrontier(), { candidateHead: 'sha-v', verifiedHead: 'sha-v' });
});

test('store: compact() keeps what the frontier, open work and flaky detection need, and removes the rest', (t) => {
  const { open, stateDir } = scratch(t);
  const store = open();
  const witnessDir = path.join(stateDir, 'witness');
  fs.mkdirSync(witnessDir);
  let ageSeconds = 900; // every log is a second younger than the one written before it
  const witness = (name, { fresh = false } = {}) => {
    const file = path.join(witnessDir, `rcpt-${name}.log`);
    fs.writeFileSync(file, 'x'.repeat(100));
    const at = new Date(Date.now() - (fresh ? 0 : ageSeconds--) * 1000);
    fs.utimesSync(file, at, at);
    return file;
  };
  const receipt = (name, commitSha, probeId) => store.mintAndStoreReceipt({ id: `rcpt-${name}`, evidenceKey: `ek-${name}`, commitSha, probeId, exitCode: 1, witnessPath: witness(name) });
  const logs = () => fs.readdirSync(witnessDir).sort();

  // 140 admissions are behind the verified head, two are still pending.
  store.setVerifiedHead('sha-140', null);
  store.setCandidateHead('sha-142', null);
  store.compact(); // the pass that promotion asked for: nothing to do yet
  store.tx(() => {
    store.putClaim({ id: 'CL-open', state: 'REPAIR', repairBudgetRemaining: 0, lastWitnessPath: witness('open-last') });
    store.putClaim({ id: 'CL-quarantined', state: 'QUARANTINE', repairBudgetRemaining: 0, lastWitnessPath: witness('quarantine-last') });
    store.putClaim({ id: 'CL-done', state: 'LANDED', lastWitnessPath: witness('done-last') });
    store.putChange({ id: 'chg-open', claimId: 'CL-open', baseCommit: 'sha-0', headCommit: 'sha-open' });
    for (let n = 1; n <= 142; n++) {
      store.putChange({ id: `chg-${n}`, claimId: 'CL-done', baseCommit: 'sha-0', headCommit: `head-${n}` });
      store.recordAdmission({ changeId: `chg-${n}`, claimId: 'CL-done', baseSha: 'sha-0', parentSha: `sha-${n - 1}`, integratedSha: `sha-${n}`, treeSha: `tree-${n}` });
    }
    for (let n = 1; n <= 10; n++) store.putChange({ id: `chg-lost-${n}`, claimId: 'CL-done', baseCommit: 'sha-0', headCommit: `lost-${n}` });
    receipt('stale-a1', 'sha-y1', 'p-a');
    receipt('stale-a2', 'sha-y2', 'p-a');
    for (let n = 1; n <= 5; n++) receipt(`b${n}`, `sha-x${n}`, 'p-b');
    receipt('verified', 'sha-140', 'p-a');
    receipt('candidate', 'sha-142', 'p-a');
    receipt('open', 'sha-open', 'p-a');
  });
  witness('orphan');
  witness('young-orphan', { fresh: true });
  fs.writeFileSync(path.join(witnessDir, 'notes.txt'), 'not a receipt log');
  assert.throws(() => store.tx(() => store.compact()), /cannot run inside a transaction/);

  assert.deepEqual(store.compact(), { admissions: 12, changes: 12, receipts: 5, proberMemos: 0, witnessFiles: 7, eventsRotated: false, walTruncated: true });
  assert.equal(bytes(`${store.dbPath}-wal`), 0);
  // Admissions: the 128 newest settled ones and everything pending.
  assert.deepEqual([store.listAdmissions().length, store.listAdmissions()[0].changeId], [130, 'chg-13']);
  assert.deepEqual(store.listAdmissions({ unpromotedOnly: true }).map((r) => r.changeId), ['chg-141', 'chg-142']);
  // Changes: old ones go unless the journal still names them or an open claim would lose its candidate.
  assert.deepEqual(['chg-open', 'chg-1', 'chg-12', 'chg-13', 'chg-142', 'chg-lost-1'].map((id) => Boolean(store.getChange(id))), [true, false, false, true, true, true]);
  // Receipts: both heads, the open claim's candidate, and the two newest of every probe.
  assert.deepEqual(sql(store, 'SELECT id FROM receipts ORDER BY id').map((r) => r.id), ['rcpt-b4', 'rcpt-b5', 'rcpt-candidate', 'rcpt-open', 'rcpt-verified']);
  assert.ok(store.getCachedReceipt('ek-verified'));
  assert.equal(store.getCachedReceipt('ek-b1'), null);
  // Logs: those of surviving receipts and of open or quarantined claims. A fresh orphan may be
  // another process's next receipt, so it is given a minute.
  assert.deepEqual(logs(), ['notes.txt', 'rcpt-b4.log', 'rcpt-b5.log', 'rcpt-candidate.log', 'rcpt-open-last.log', 'rcpt-open.log', 'rcpt-quarantine-last.log', 'rcpt-verified.log', 'rcpt-young-orphan.log']);
  assert.deepEqual(eventsOf(store, 'store.compacted'), [{ admissions: 12, changes: 12, receipts: 5, proberMemos: 0, witnessFiles: 7, eventsRotated: false }]);

  // History logs share a byte budget, oldest out first; what a claim points at is not history.
  const tight = store.compact({ witnessGraceMs: 0, witnessByteBudget: 250 });
  assert.deepEqual([tight.witnessFiles, tight.receipts], [4, 0]);
  assert.deepEqual(logs(), ['notes.txt', 'rcpt-candidate.log', 'rcpt-open-last.log', 'rcpt-open.log', 'rcpt-quarantine-last.log']);
  const again = store.compact({ witnessGraceMs: 0, witnessByteBudget: 250 });
  assert.deepEqual([again.admissions, again.changes, again.receipts, again.witnessFiles], [0, 0, 0, 0]);
  assert.equal(eventsOf(store, 'store.compacted').length, 2, 'a pass that removes nothing is not an event');
});

test('store: events.jsonl is rotated into at most two gzip segments, without losing its order', (t) => {
  const { open, stateDir } = scratch(t);
  let store = open();
  const burst = () => store.tx(() => {
    for (let i = 0; i < 100; i++) store.appendEvent('noise', { i, pad: 'x'.repeat(100) });
  });
  const logs = () => fs.readdirSync(stateDir).filter((name) => name.startsWith('events')).sort();
  const segment = (n) => gunzipEvents(path.join(stateDir, `events.${n}.jsonl.gz`));
  const seqs = (list) => [list[0].seq, list.at(-1).seq];
  const rotate = { maxEventsLines: 40, maxEventsBytes: 4096 };

  burst();
  assert.equal(store.compact().eventsRotated, false, 'a log under the byte limit is left alone');
  assert.equal(store.compact(rotate).eventsRotated, true);
  assert.deepEqual(logs(), ['events.1.jsonl.gz', 'events.jsonl']);
  assert.deepEqual(seqs(segment(1)), [1, 60]);
  assert.deepEqual([seqs(events(store)), events(store).at(-1).type], [[61, 101], 'store.compacted'], 'the 40 newest lines stay, then the rotation itself');

  burst();
  store.compact(rotate);
  const firstSegment = segment(2);
  assert.deepEqual(seqs(firstSegment), [1, 60], 'the older segment moved to .2');
  burst();
  store.compact(rotate);
  assert.deepEqual(logs(), ['events.1.jsonl.gz', 'events.2.jsonl.gz', 'events.jsonl'], 'never a third segment');
  const kept = [...segment(2), ...segment(1), ...events(store)];
  assert.ok(consecutive(kept));
  assert.ok(kept[0].seq > 60, 'the oldest segment was overwritten');

  // The counter is in the database: neither a rotation nor a restart restarts it.
  store.close();
  store = open(stateDir);
  store.appendEvent('after.rotation', {});
  assert.equal(events(store).at(-1).seq, kept.at(-1).seq + 1);
});

test('store: compact() truncates the WAL, and a reader holding a snapshot neither blocks nor fails it', (t) => {
  const store = scratch(t).open();
  const wal = `${store.dbPath}-wal`;
  store.putClaim({ id: 'CL-1' });
  assert.ok(bytes(wal) > 0);
  const reader = new DatabaseSync(store.dbPath);
  const seen = () => Number(reader.prepare('SELECT COUNT(*) AS n FROM claims').get().n);
  reader.exec('BEGIN');
  assert.equal(seen(), 1);
  store.putClaim({ id: 'CL-2' }); // frames the reader's snapshot does not include

  const started = Date.now();
  const blocked = store.compact();
  assert.equal(blocked.walTruncated, false);
  assert.ok(Date.now() - started < 2500, 'it does not sit out the 5 s busy timeout');
  assert.ok(bytes(wal) > 0);
  assert.equal(seen(), 1, 'the reader keeps its snapshot');
  store.putClaim({ id: 'CL-3' }); // and the store keeps writing

  reader.exec('COMMIT');
  reader.close();
  assert.equal(store.compact().walTruncated, true);
  assert.equal(bytes(wal), 0);
  assert.equal(store.listClaims().length, 3);
});

// ---------------------------------------------------------------------------------------------
// Layer 1 · context pack
// ---------------------------------------------------------------------------------------------

test(`pack: ${N} live decisions cost O(B): the prefix is capped at 30%, paged, and byte-stable for 99.8% of the cards`, (t) => {
  const { root, open } = scratch(t);
  const store = open();
  const repoDir = path.join(root, 'plain');
  const source = `${Array.from({ length: 120 }, (_, i) => `export const rule${i} = (x) => x + ${i};`).join('\n')}\n`;
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src/rules.mjs'), source);
  const claim = store.putClaim({ id: 'CL-rules', title: 'rule7 must add seven', scope: ['src'] });
  const tokenBudget = 3000;
  const cap = tokenBudget * 4 * 0.3;
  const card = (i) => ({
    id: `D-${String(i).padStart(5, '0')}`,
    kind: 'invariant',
    text: `Invariant ${i}: module ${i % 97} keeps its public contract stable across releases.`,
    scope: [[], ['src'], ['docs']][i % 3], // a third of the cards is about another part of the tree
    createdAt: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
  });
  const relevant = (n) => Array.from({ length: n }, (_, i) => i).filter((i) => i % 3 !== 2).map((i) => card(i).id);
  const pack = (extra = {}) => compileContextPack({ store, repoDir, claim, tokenBudget, ...extra });
  const shown = (p) => [...p.stablePrefix.matchAll(/^- \[(D-\d+)\]/gm)].map((m) => m[1]);
  let stored = 0;
  const addUpTo = (n) => store.tx(() => {
    for (; stored < n; stored++) store.putDecision(card(stored));
  });

  // While the first page fills, every card in scope changes the prefix. Count them.
  let prefix = pack().stablePrefix;
  let changed = 0;
  while (stored < 96) {
    addUpTo(stored + 1);
    const next = pack().stablePrefix;
    if (next !== prefix) changed++;
    prefix = next;
  }
  const pageSize = shown(pack()).length;
  assert.equal(changed, pageSize, 'cards are appended in (createdAt, id) order: one change per card on the page, none after');

  // From there to 20,000 nothing in the prefix moves: it is cacheable for every later card.
  for (const checkpoint of [97, 1000, 5000, 12_345, N - 1, N]) {
    addUpTo(checkpoint);
    assert.equal(pack().stablePrefix, prefix, `${checkpoint} decisions`);
    if (checkpoint !== 1000) continue;
    // The pager reaches every card in scope exactly once, each page within the cap.
    const walked = [];
    for (let page = 0; ; page++) {
      const p = pack({ options: { decisionPage: page } });
      walked.push(...shown(p));
      assert.ok(p.stablePrefix.length <= cap);
      if (p.decisionsOmitted === 0) break;
      assert.ok(p.dynamicTask.includes(`use --page ${page + 1}]`));
    }
    assert.deepEqual(walked, relevant(1000));
  }
  const stability = 1 - changed / N;
  assert.ok(pageSize <= 40 && stability >= 0.998, `${changed} of ${N} insertions changed the prefix (${(stability * 100).toFixed(2)}% stable)`);

  const all = relevant(N);
  const p = pack();
  assert.ok(p.stablePrefix.startsWith('# WARP CONTEXT\n'), 'the invariant role rules come first');
  assert.ok(p.stablePrefix.length <= cap, `prefix is ${p.stablePrefix.length} chars, cap ${cap}`);
  assert.ok(p.fullPrompt.length <= tokenBudget * 4);
  assert.equal(p.fullPrompt, p.stablePrefix + p.dynamicTask);
  assert.deepEqual(shown(p), all.slice(0, pageSize));
  assert.equal(p.decisionsOmitted, all.length - pageSize);
  assert.ok(p.dynamicTask.includes(`[+${all.length - pageSize} more decisions; use --page 1]`));
  assert.ok(!p.stablePrefix.includes('more decisions'), 'a count that changes with every card is not in the cached part');
  assert.ok(p.dynamicTask.includes(source.trimEnd()), 'the code still fits whole: at least 70% of the budget is not policy');
  assert.deepEqual(p.filesIncluded, ['src/rules.mjs']);
  assert.equal(pack({ role: 'prober' }).stablePrefix, prefix, 'every role shares the prefix');

  const second = pack({ options: { decisionPage: 1 } });
  assert.ok(shown(second).length > 0 && second.stablePrefix.length <= cap);
  assert.deepEqual(shown(second), all.slice(pageSize, pageSize + shown(second).length));
  assert.ok(second.dynamicTask.includes('use --page 2]'));
  const past = pack({ options: { decisionPage: 100_000 } });
  assert.deepEqual([shown(past), past.decisionsOmitted], [[], 0]);

  // The cards a claim serves reach it whatever page the shared prefix is on.
  const serving = pack({ claim: { ...claim, goalDecisionIds: [all.at(-1)] } });
  assert.equal(serving.stablePrefix, prefix);
  assert.ok(serving.dynamicTask.includes(`## Decisions this claim serves\n- [${all.at(-1)}]`));

  // Only a real policy change moves the prefix: a superseded card leaves it.
  store.putDecision({ id: 'D-replacement', text: 'Replaces the first invariant.', supersedes: all[0], createdAt: card(N).createdAt });
  assert.equal(shown(pack())[0], all[1]);
});

test('pack: baseSha pins every file and listing to that commit; a dirty working tree never reaches the prompt', (t) => {
  const { root, repoDir, open, baseSha, commit } = repo(t, {
    'src/calc.mjs': 'export const add = (a, b) => a - b; // committed v1\n',
    'src/gone.mjs': 'export const gone = 1; // committed\n',
  });
  const store = open();
  const claim = store.putClaim({ id: 'CL-add', title: 'add must add', scope: ['src'] });
  const v2 = commit('v2', { 'src/calc.mjs': 'export const add = (a, b) => a + b; // committed v2\n' });
  // Someone is editing the checkout the kernel was started in.
  fs.writeFileSync(path.join(repoDir, 'src/calc.mjs'), 'export const add = () => "UNCOMMITTED-EDIT";\n');
  fs.writeFileSync(path.join(repoDir, 'src/draft.mjs'), 'export const draft = "UNTRACKED-FILE";\n');
  fs.rmSync(path.join(repoDir, 'src/gone.mjs'));
  const at = (extra) => compileContextPack({ store, repoDir, claim, ...extra });

  const pinned = at({ baseSha: v2 });
  assert.equal(pinned.snapshotSha, v2);
  assert.deepEqual(pinned.filesIncluded, ['src/calc.mjs', 'src/gone.mjs'], 'the listing is the commit\'s, deleted and untracked files included and excluded alike');
  assert.ok(pinned.fullPrompt.includes('// committed v2') && pinned.fullPrompt.includes('export const gone = 1; // committed'));
  assert.ok(!pinned.fullPrompt.includes('UNCOMMITTED-EDIT') && !pinned.fullPrompt.includes('UNTRACKED-FILE'));
  assert.ok(pinned.dynamicTask.includes(`Snapshot: ${v2}`));

  const older = at({ snapshotSha: baseSha });
  assert.ok(older.fullPrompt.includes('// committed v1') && !older.fullPrompt.includes('// committed v2'));
  assert.equal(older.stablePrefix, pinned.stablePrefix, 'the commit is volatile, so it is not in the prefix');
  assert.ok(!pinned.stablePrefix.includes(v2));
  assert.equal(at({ baseSha: 'main' }).snapshotSha, v2, 'any ref that names a commit works');

  // A git environment leaked by a hook or an outer `git` command must not redirect the read.
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE, GIT_INDEX_FILE: process.env.GIT_INDEX_FILE };
  Object.assign(process.env, { GIT_DIR: path.join(root, 'nowhere.git'), GIT_WORK_TREE: root, GIT_INDEX_FILE: path.join(root, 'nowhere.index') });
  try {
    assert.equal(at({ baseSha: v2 }).dynamicTask, pinned.dynamicTask);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  // Without a commit (or when asked to), the directory is read as it is, as before.
  for (const dirty of [at({}), at({ baseSha: v2, options: { preferWorktree: true } }), at({ baseSha: 'f'.repeat(40) }), at({ baseSha: '--output=/tmp/x' })]) {
    assert.equal(dirty.snapshotSha, null);
    assert.deepEqual(dirty.filesIncluded, ['src/calc.mjs', 'src/draft.mjs']);
    assert.ok(dirty.fullPrompt.includes('UNCOMMITTED-EDIT') && !dirty.dynamicTask.includes('Snapshot:'));
  }
  const plain = path.join(root, 'not-a-repo');
  fs.mkdirSync(path.join(plain, 'src'), { recursive: true });
  fs.writeFileSync(path.join(plain, 'src/calc.mjs'), 'export const add = "PLAIN-DIRECTORY";\n');
  const fallback = compileContextPack({ store, repoDir: plain, claim, baseSha: v2 });
  assert.deepEqual([fallback.snapshotSha, fallback.fullPrompt.includes('PLAIN-DIRECTORY')], [null, true]);
});

test('pack: a cone larger than the budget gets a line map, the frames both witness streams point at, and the best-matching blocks', (t) => {
  const steps = (name, n) => Array.from({ length: n }, (_, i) => [
    `export function ${name}Step${i}(input) {`,
    `  const scaled = input * ${i + 2};`,
    `  const shifted = scaled + ${i};`,
    '  const bounded = Math.min(shifted, 100000);',
    `  if (bounded > ${i * 10}) {`,
    `    return bounded - ${i};`,
    '  }',
    `  if (bounded < -${i * 10 + 1}) {`,
    `    return bounded + ${i};`,
    '  }',
    '  return shifted - scaled;',
    '}',
    '',
  ]).flat();
  const engineLines = [
    ...steps('engine', 30),
    'export function reconcileLedgerDrift(ledger, snapshot) {',
    '  const drift = ledger.total - snapshot.total;',
    '  return drift === 0 ? ledger : { ...ledger, total: snapshot.total, drift };',
    '}',
    '',
    ...steps('tail', 12),
  ];
  const billingLines = steps('billing', 42);
  const declared = (lines) => lines.filter((line) => line.startsWith('export function ')).length;
  const { repoDir, open, baseSha } = repo(t, { 'src/engine.mjs': engineLines.join('\n'), 'src/billing.mjs': billingLines.join('\n'), 'src/tiny.mjs': 'export const tiny = 1;\n' });
  const store = open();
  const claim = store.putClaim({ id: 'CL-drift', title: 'reconcileLedgerDrift must report the ledger drift against the snapshot', scope: ['src'] });
  // As on a receipt: two streams, an absolute checkout path in one of them, and a file that is gone.
  const failureWitness = {
    stdoutPreview: 'trace: at engineStep20 (/work/checkout-7/src/engine.mjs:122:9)',
    stderrPreview: 'AssertionError: drift\n    at billingStep35 (src/billing.mjs:212:5)\n    at removed (src/nowhere.mjs:3:1)',
  };
  const pack = (tokenBudget, extra = {}) => compileContextPack({ store, repoDir, claim, baseSha, tokenBudget, failureWitness, ...extra });
  const numbered = (lines, from, to) => lines.slice(from - 1, to).map((line, k) => `${from + k}| ${line}`).join('\n');

  const p = pack(2000);
  for (const key of ['role', 'claimId', 'stablePrefix', 'dynamicTask', 'fullPrompt', 'estimatedTokens', 'filesIncluded', 'filesOmitted']) assert.ok(key in p, key);
  assert.ok(p.fullPrompt.length <= 2000 * 4 && p.estimatedTokens <= 2000);
  assert.equal(p.fullPrompt, p.stablePrefix + p.dynamicTask);
  // A file that fits is shown whole and verbatim; the two that do not are not cut off at the top.
  assert.ok(p.dynamicTask.includes('### src/tiny.mjs\n```\nexport const tiny = 1;\n```'));
  assert.ok(!p.dynamicTask.includes('(first '));

  // 1. The line map: every L<n> is the line that declaration is really on.
  const outline = p.dynamicTask.slice(p.dynamicTask.indexOf('## Outline'), p.dynamicTask.indexOf('## Cone files'));
  for (const [file, lines] of [['src/engine.mjs', engineLines], ['src/billing.mjs', billingLines]]) {
    const section = outline.slice(outline.indexOf(`### ${file} (${lines.length - 1} lines)`)).split('\n###')[0];
    const mapped = [...section.matchAll(/^L(\d+): (.+)$/gm)];
    assert.ok(mapped.length >= 10, `${file}: ${mapped.length} declarations mapped`);
    for (const [, line, signature] of mapped) assert.ok(lines[Number(line) - 1].startsWith(signature), `${file} L${line}: ${signature}`);
  }
  // 2. Seven lines either side of each place the failure names, from stdout and from stderr.
  assert.ok(p.dynamicTask.includes(numbered(engineLines, 115, 129)), 'engine.mjs:122 came from stdout, under an absolute path');
  assert.ok(p.dynamicTask.includes(numbered(billingLines, 205, 219)), 'billing.mjs:212 came from stderr');
  assert.ok(!p.fullPrompt.includes('### src/nowhere.mjs'));
  // 3. The block that shares the claim's own words, wherever it is in the file.
  const drift = engineLines.indexOf('export function reconcileLedgerDrift(ledger, snapshot) {') + 1;
  assert.ok(drift > 300);
  assert.ok(p.dynamicTask.includes(numbered(engineLines, drift, drift + 3)));
  const engine = p.coneFiles.find((file) => file.path === 'src/engine.mjs');
  assert.ok(engine.ranges.some(([first, last]) => first <= 115 && last >= 129) && engine.ranges.some(([first, last]) => first <= drift && last >= drift + 3));
  assert.match(p.dynamicTask, new RegExp(`### src/engine\\.mjs \\(lines [\\d, -]+ of ${engineLines.length - 1}\\)`));

  // With more room the line map covers every declaration, and with enough the files are simply whole.
  const roomy = pack(5000);
  assert.equal([...roomy.dynamicTask.matchAll(/^L\d+: export function /gm)].length, declared(engineLines) + declared(billingLines));
  const whole = pack(40_000);
  assert.ok(!whole.dynamicTask.includes('## Outline') && whole.dynamicTask.includes(engineLines.join('\n').trimEnd()));

  // The ceiling is strict at every budget, down to ones that cannot even hold the task.
  for (const tokenBudget of [40, 80, 160, 320, 640, 1280, 2560, 5120, 10_240]) {
    const q = pack(tokenBudget);
    assert.ok(q.fullPrompt.length <= tokenBudget * 4, `${q.fullPrompt.length} chars at a ${tokenBudget} token budget`);
    assert.ok(q.estimatedTokens <= tokenBudget);
  }

  // A frame is shown where the failure is, even in a file outside the claim's own cone.
  const narrow = pack(2000, { claim: { ...claim, scope: ['src/engine.mjs'] } });
  assert.deepEqual(narrow.filesIncluded, ['src/engine.mjs', 'src/billing.mjs']);
  assert.ok(narrow.dynamicTask.includes(numbered(billingLines, 205, 219)));
});

// ---------------------------------------------------------------------------------------------
// Layer 4 · scheduler
// ---------------------------------------------------------------------------------------------

test('scheduler: the dispatch breaker is in the store: an outage costs four calls, and 25 restarts cost none', async (t) => {
  const fx = kernelFixture(t, { 'calc.mjs': 'export const add = (a, b) => a - b;\n' });
  let store = fx.store;
  store.putProbe({ id: 'p-add', surface: 'lib', command: libProbe('calc.mjs', 'm.add(2, 3) === 5') });
  store.putClaim({ id: 'CL-add', requiredProbeIds: ['p-add'], scope: ['calc.mjs'], risk: 0.1 });
  let calls = 0;
  let down = true;
  const runner = createAgentRunner({
    scriptedBuilder: async ({ wtDir }) => {
      calls++;
      if (down) throw new Error('provider is down');
      fs.writeFileSync(path.join(wtDir, 'calc.mjs'), 'export const add = (a, b) => a + b;\n');
      return { vendor: 'local', model: 'scripted', tokensUsed: 100 };
    },
  });
  const run = () => runUntilIdle(fx.run(runner, { maxFreeRetries: 3 }, KERNEL_HOOKS, store));

  const first = await run();
  assert.equal(calls, 4, 'one dispatch and three free retries');
  assert.deepEqual(first.ticks.at(-1).parked, ['CL-add']);
  for (let restart = 0; restart < 25; restart++) {
    store.close();
    store = fx.open();
    const again = await run();
    assert.deepEqual([again.ticks.length, again.ticks[0].executed, again.ticks[0].parked], [1, [], ['CL-add']]);
  }
  assert.equal(calls, 4, 'v3.1 kept the retry count in a Map: every restart bought four more calls');
  const claim = store.getClaim('CL-add');
  assert.deepEqual([claim.state, claim.repairBudgetRemaining], ['ARMED', 1], 'an outage is not the claim\'s fault');
  assert.deepEqual([store.summary().agentCalls, store.summary().unmeasuredCalls], [4, 4], 'each call that died is one unmeasured ledger row');

  // The adapter is back: the explicit reset is what lets the claim out, not the passage of time.
  down = false;
  store.advanceDispatchEpoch({ claimId: 'CL-add', milestone: null, reason: 'adapter-recovered' });
  await run();
  assert.deepEqual([calls, store.getClaim('CL-add').state], [5, 'LANDED']);
});

test('scheduler: builders are briefed from the candidate commit, never from the dirty working tree', async (t) => {
  const fx = kernelFixture(t, { 'calc.mjs': 'export const add = (a, b) => a - b; // committed\n' });
  const { store } = fx;
  store.putProbe({ id: 'p-add', surface: 'lib', command: libProbe('calc.mjs', 'm.add(2, 3) === 5') });
  store.putClaim({ id: 'CL-add', requiredProbeIds: ['p-add'], scope: ['calc.mjs', 'draft.mjs'], risk: 0.1 });
  fs.writeFileSync(path.join(fx.repoDir, 'calc.mjs'), 'export const add = () => "UNCOMMITTED-EDIT";\n');
  fs.writeFileSync(path.join(fx.repoDir, 'draft.mjs'), 'export const draft = "UNTRACKED-FILE";\n');
  const briefs = [];
  const runner = createAgentRunner({
    scriptedBuilder: async ({ wtDir, contextPack }) => {
      briefs.push(contextPack);
      fs.writeFileSync(path.join(wtDir, 'calc.mjs'), 'export const add = (a, b) => a + b;\n');
      return { vendor: 'local', model: 'scripted', tokensUsed: 100 };
    },
  });
  await runUntilIdle(fx.run(runner));
  assert.equal(store.getClaim('CL-add').state, 'LANDED');
  assert.equal(briefs.length, 1);
  assert.equal(briefs[0].snapshotSha, fx.baseSha);
  assert.ok(briefs[0].fullPrompt.includes('a - b; // committed'), 'the code the builder is checked out at');
  assert.ok(!briefs[0].fullPrompt.includes('UNCOMMITTED-EDIT') && !briefs[0].fullPrompt.includes('UNTRACKED-FILE'));
});

const calc = ({ add = 'a + b', sub = 'a - b', mul = 'a * b', neg = '-a' } = {}) => [
  `export const add = (a, b) => ${add};`,
  `export const sub = (a, b) => ${sub};`,
  `export const mul = (a, b) => ${mul};`,
  `export const neg = (a) => ${neg};`,
  '',
].join('\n');
const CALC_PROBES = { add: 'm.add(2, 3) === 5', sub: 'm.sub(5, 3) === 2', mul: 'm.mul(2, 3) === 6', neg: 'm.neg(2) === -2' };
const calcClaim = (store, name) => {
  store.putProbe({ id: `p-${name}`, surface: 'lib', command: libProbe('calc.mjs', CALC_PROBES[name]) });
  return store.putClaim({ id: `CL-${name}`, requiredProbeIds: [`p-${name}`], scope: ['calc.mjs'], risk: 0.1 });
};

test('scheduler: a change that is green for its own claim but breaks a standing one is never promoted', async (t) => {
  const fx = kernelFixture(t, { 'calc.mjs': calc({ sub: 'a + b', mul: 'a + b', neg: 'a' }) });
  const { store } = fx;
  const briefs = { 'CL-sub': [], 'CL-mul': [], 'CL-neg': [] };
  const runner = createAgentRunner({
    scriptedBuilder: async ({ claim, wtDir, contextPack }) => {
      const earlier = briefs[claim.id].push(contextPack.dynamicTask) - 1;
      const next = {
        'CL-sub': calc({ mul: 'a + b', neg: 'a' }),
        // Fixes mul and, on the first attempt, quietly breaks sub, which landed long ago.
        'CL-mul': calc({ sub: earlier === 0 ? 'b - a' : 'a - b', neg: 'a' }),
        // Fixes neg and breaks add, every time.
        'CL-neg': calc({ add: 'a - b' }),
      }[claim.id];
      fs.writeFileSync(path.join(wtDir, 'calc.mjs'), next);
      return { vendor: 'local', model: 'scripted', tokensUsed: 100 };
    },
  });
  const verifiedCalc = () => fx.git('show', `${store.getFrontier().verifiedHead}:calc.mjs`);
  const states = () => ['add', 'sub', 'mul', 'neg'].map((name) => store.getClaim(`CL-${name}`)?.state);

  // Two standing obligations: add was green all along (MOOT), sub is fixed and landed.
  calcClaim(store, 'add');
  calcClaim(store, 'sub');
  await runUntilIdle(fx.run(runner));
  assert.deepEqual(states().slice(0, 2), ['MOOT', 'LANDED']);
  const v1 = store.getFrontier().verifiedHead;

  // v3.1 verified a train against the claims of its own batch only: this change was promoted, and
  // `run --target` published a branch on which the LANDED claim was red.
  calcClaim(store, 'mul');
  const tick = await runKernelTick(fx.run(runner));
  assert.deepEqual([tick.proven, tick.promotedToVerified], [['CL-mul'], []], 'admitted on its own probes, refused by the standing ones');
  assert.deepEqual(store.getFrontier(), { candidateHead: v1, verifiedHead: v1 }, 'and taken out of the candidate head again');
  const rejected = store.getClaim('CL-mul');
  assert.deepEqual([rejected.state, rejected.repairBudgetRemaining], ['REPAIR', 0]);
  assert.match(rejected.lastFailureSummary, /claim CL-sub is red.*p-sub/s);

  await runUntilIdle(fx.run(runner));
  assert.deepEqual(states().slice(0, 3), ['MOOT', 'LANDED', 'LANDED']);
  assert.ok(briefs['CL-mul'].length >= 2 && briefs['CL-mul'].slice(1).every((brief) => brief.includes('claim CL-sub is red')), 'the repair is told what it broke');
  assert.equal(verifiedCalc(), calc({ neg: 'a' }).trimEnd());
  const v2 = store.getFrontier().verifiedHead;

  // A MOOT claim is an obligation too. This change never stops breaking it, so it ends in quarantine.
  calcClaim(store, 'neg');
  const report = await runUntilIdle(fx.run(runner));
  assert.deepEqual(states(), ['MOOT', 'LANDED', 'LANDED', 'QUARANTINE']);
  assert.match(store.getClaim('CL-neg').lastFailureSummary, /claim CL-add is red.*p-add/s, 'the quarantined claim says why');
  assert.deepEqual(store.getFrontier(), { candidateHead: v2, verifiedHead: v2 });
  assert.equal(verifiedCalc(), calc({ neg: 'a' }).trimEnd(), 'add still adds on the verified head');
  assert.deepEqual([report.snapshot.verifiedCount, report.snapshot.mootCount, report.snapshot.quarantinedCount], [2, 1, 1]);
});

test('scheduler: an UNKNOWN standing verdict defers the promotion: nobody is blamed and no budget is spent', async (t) => {
  const fx = kernelFixture(t, { 'calc.mjs': calc({ mul: 'a + b' }) });
  const { store } = fx;
  const runner = createAgentRunner({
    scriptedBuilder: async ({ wtDir }) => {
      fs.writeFileSync(path.join(wtDir, 'calc.mjs'), calc());
      return { vendor: 'local', model: 'scripted', tokensUsed: 100 };
    },
  });
  calcClaim(store, 'add');
  await runUntilIdle(fx.run(runner));
  assert.equal(store.getClaim('CL-add').state, 'MOOT');
  const verified = store.getFrontier().verifiedHead;

  // The standing claim's probe cannot be answered on any new commit (a timeout, a missing tool).
  let outage = true;
  const hooks = {
    ...KERNEL_HOOKS,
    evaluateClaimProbes: async (args) => (outage && args.claim.id === 'CL-add' && args.commitSha !== verified
      ? { passed: false, outcome: 'UNKNOWN', receipts: [], failedProbeIds: [] }
      : probeMod.evaluateClaimProbes(args)),
  };
  calcClaim(store, 'mul');
  const report = await runUntilIdle(fx.run(runner, {}, hooks));
  assert.match(report.ticks.at(-1).promotionError, /Promotion deferred \(infra\).*CL-add/);
  const waiting = store.getClaim('CL-mul');
  assert.deepEqual([waiting.state, waiting.repairBudgetRemaining], ['PROVEN', 1]);
  assert.equal(store.getFrontier().verifiedHead, verified);
  assert.equal(store.listAdmissions({ unpromotedOnly: true }).length, 1, 'the journal keeps the admission');
  const deferred = eventsOf(store, 'promotion.deferred');
  assert.ok(deferred.length >= 1);
  assert.deepEqual([deferred[0].claimIds, deferred[0].cause, deferred[0].spendBudget], [['CL-add'], 'infra', false]);
  assert.deepEqual(eventsOf(store, 'claim.transition').filter((p) => ['REPAIR', 'QUARANTINE'].includes(p.to)), []);

  outage = false;
  await runUntilIdle(fx.run(runner, {}, hooks));
  assert.deepEqual([store.getClaim('CL-mul').state, store.getClaim('CL-mul').repairBudgetRemaining], ['LANDED', 1]);
  assert.notEqual(store.getFrontier().verifiedHead, verified);
});

test('scheduler: promotion asks probe.certifyStanding when the kernel exports it', async (t) => {
  const fx = kernelFixture(t, { 'calc.mjs': calc({ mul: 'a + b' }) });
  const { store } = fx;
  const runner = createAgentRunner({
    scriptedBuilder: async ({ wtDir }) => {
      fs.writeFileSync(path.join(wtDir, 'calc.mjs'), calc());
      return { vendor: 'local', model: 'scripted', tokensUsed: 100 };
    },
  });
  calcClaim(store, 'mul');
  const asked = [];
  const answers = [{ verdict: 'UNKNOWN', unknownClaimIds: ['CL-elsewhere'] }, true];
  const hooks = { ...KERNEL_HOOKS, certifyStanding: async (args) => (asked.push(args), answers[Math.min(asked.length, answers.length) - 1]) };

  const first = await runKernelTick(fx.run(runner, {}, hooks));
  assert.match(first.promotionError, /Promotion deferred \(infra\).*CL-elsewhere/);
  assert.deepEqual([store.getClaim('CL-mul').state, store.getClaim('CL-mul').repairBudgetRemaining], ['PROVEN', 1]);
  const second = await runKernelTick(fx.run(runner, {}, hooks));
  assert.equal(second.promotionError, undefined);
  assert.equal(store.getClaim('CL-mul').state, 'LANDED');
  assert.equal(asked.length, 2);
  const [change] = store.listChangesForClaim('CL-mul');
  assert.deepEqual([asked[1].commitSha, asked[1].changes.map((ch) => ch.id), asked[1].pendingChanges.map((ch) => ch.id)],
    [store.getFrontier().verifiedHead, [change.id], [change.id]]);
});

test('scheduler: the candidate head and PROVEN move together or not at all, and an isolated claim admits nothing', async (t) => {
  const zero = 'export const value = () => 0;\n';
  const fx = kernelFixture(t, { 'a.mjs': zero, 'q.mjs': zero, 'r.mjs': zero });
  const { store } = fx;
  for (const name of ['a', 'q', 'r']) {
    store.putProbe({ id: `p-${name}`, surface: 'lib', command: libProbe(`${name}.mjs`, 'm.value() === 1') });
    store.putClaim({ id: `CL-${name}`, requiredProbeIds: [`p-${name}`], scope: [`${name}.mjs`], risk: 0.1 });
  }
  const runner = createAgentRunner({
    scriptedBuilder: async ({ claim, wtDir }) => {
      const name = claim.id.slice(3);
      // The owner isolates two of the claims while their builders are still running.
      if (name === 'q') store.transitionClaim(claim.id, 'QUARANTINE', {}, { caller: 'owner' });
      if (name === 'r') store.transitionClaim(claim.id, 'RETIRED', {}, { caller: 'owner' });
      fs.writeFileSync(path.join(wtDir, `${name}.mjs`), 'export const value = () => 1;\n');
      return { vendor: 'local', model: 'scripted', tokensUsed: 10 };
    },
  });
  // The journal write of CL-a's admission fails once, after the head was moved in the same transaction.
  let diskFull = true;
  const hooks = {
    ...KERNEL_HOOKS,
    admitToCandidateTrain: (args) => admitToCandidateTrain({
      ...args,
      store: {
        ...args.store,
        recordAdmission: (row) => {
          if (diskFull) throw new Error('disk full');
          return args.store.recordAdmission(row);
        },
      },
    }),
  };
  const states = () => ['a', 'q', 'r'].map((name) => store.getClaim(`CL-${name}`).state);

  const tick = await runKernelTick(fx.run(runner, {}, hooks));
  assert.deepEqual(tick.proven, []);
  assert.match(tick.errors.join('\n'), /CL-a: disk full/);
  assert.deepEqual(store.getFrontier(), { candidateHead: fx.baseSha, verifiedHead: fx.baseSha }, 'the head move was rolled back');
  assert.deepEqual(states(), ['ARMED', 'QUARANTINE', 'RETIRED'], 'and so was PROVEN: the claim is simply retried');
  assert.deepEqual(eventsOf(store, 'claim.transition').filter((p) => p.to === 'PROVEN'), []);
  assert.deepEqual(store.listAdmissions(), [], 'neither isolated claim reached the train, although both candidates were green');
  assert.deepEqual(store.listActiveLeases(), []);

  diskFull = false;
  await runUntilIdle(fx.run(runner, {}, hooks));
  assert.deepEqual(states(), ['LANDED', 'QUARANTINE', 'RETIRED']);
  assert.deepEqual(store.listAdmissions().map((row) => row.claimId), ['CL-a']);
});

test('scheduler: a blind prober is asked once per (claim, base, probes), across retries and a restart', async (t) => {
  const fx = kernelFixture(t, { 'calc.mjs': 'export const add = (a, b) => a - b;\n' });
  let store = fx.store;
  store.putProbe({ id: 'p-add', surface: 'lib', command: libProbe('calc.mjs', 'm.add(2, 3) === 5') });
  store.putClaim({ id: 'CL-add', requiredProbeIds: ['p-add'], scope: ['calc.mjs'], risk: 0.5 });
  let builderDown = true;
  let proberCalls = 0;
  const runner = createAgentRunner({
    scriptedBuilder: async ({ wtDir }) => {
      if (builderDown) throw new Error('Agent timed out after 600000ms');
      fs.writeFileSync(path.join(wtDir, 'calc.mjs'), 'export const add = (a, b) => a + b;\n');
      return { vendor: 'local', model: 'scripted', tokensUsed: 100 };
    },
    scriptedProber: async () => {
      proberCalls++;
      return { challenges: [], tokensUsed: 40 };
    },
  });
  const tick = () => runKernelTick(fx.run(runner, {}, KERNEL_HOOKS, store));

  assert.deepEqual((await tick()).infraRetried, ['CL-add']);
  assert.equal(proberCalls, 1);
  store.close();
  store = fx.open();
  assert.deepEqual((await tick()).infraRetried, ['CL-add']);
  builderDown = false;
  assert.deepEqual((await tick()).proven, ['CL-add']);
  assert.equal(proberCalls, 1, 'v3.1 bought the same answer again on every retry');
  assert.equal(Number(sql(store, "SELECT COUNT(*) AS n FROM token_ledger WHERE role = 'prober'")[0].n), 1);
});

test('scheduler: a rebase onto a new candidate head is progress and opens a new dispatch epoch', async (t) => {
  const fx = kernelFixture(t, { 'pair.mjs': 'export const pair = () => [0, 0];\n' });
  const { store } = fx;
  store.putProbe({ id: 'p-left', surface: 'lib', command: libProbe('pair.mjs', 'm.pair()[0] === 1') });
  store.putProbe({ id: 'p-right', surface: 'lib', command: libProbe('pair.mjs', 'm.pair()[1] === 1') });
  store.putClaim({ id: 'CL-left', requiredProbeIds: ['p-left'], scope: ['pair.mjs'], risk: 0.1 });
  store.putClaim({ id: 'CL-right', requiredProbeIds: ['p-right'], scope: ['pair.mjs'], risk: 0.1 });
  const calls = { 'CL-left': 0, 'CL-right': 0 };
  const runner = createAgentRunner({
    scriptedBuilder: async ({ claim, wtDir }) => {
      calls[claim.id]++;
      // Both builders rewrite the same line of the base they were given.
      const file = path.join(wtDir, 'pair.mjs');
      const [left, right] = JSON.parse(/\[.*\]/.exec(fs.readFileSync(file, 'utf8'))[0]);
      fs.writeFileSync(file, `export const pair = () => [${claim.id === 'CL-left' ? 1 : left}, ${claim.id === 'CL-right' ? 1 : right}];\n`);
      return { vendor: 'local', model: 'scripted', tokensUsed: 10 };
    },
  });
  // One dispatch per epoch: without the new epoch the second claim would be parked for good.
  const config = { maxFreeRetries: 0 };
  const first = await runKernelTick(fx.run(runner, config));
  assert.deepEqual([first.proven, first.rebaseRetried], [['CL-left'], ['CL-right']]);
  const rebases = eventsOf(store, 'dispatch.epoch_advanced').filter((p) => p.reason === 'rebase');
  assert.deepEqual(rebases.map((p) => [p.claimId, p.milestone]), [['CL-right', `base:${store.getFrontier().candidateHead}`]]);

  await runUntilIdle(fx.run(runner, config));
  assert.deepEqual(calls, { 'CL-left': 1, 'CL-right': 2 });
  assert.deepEqual(['CL-left', 'CL-right'].map((id) => [store.getClaim(id).state, store.getClaim(id).repairBudgetRemaining]), [['LANDED', 1], ['LANDED', 1]]);
  assert.equal(fx.git('show', `${store.getFrontier().verifiedHead}:pair.mjs`), 'export const pair = () => [1, 1];');
});

test('scheduler: a repair that turns a red probe green is recorded as progress, once per probe', async (t) => {
  const fx = kernelFixture(t, { 'duo.mjs': 'export const one = () => 0;\nexport const two = () => 0;\n' });
  const { store } = fx;
  store.putProbe({ id: 'p-one', surface: 'lib', command: libProbe('duo.mjs', 'm.one() === 1') });
  store.putProbe({ id: 'p-two', surface: 'lib', command: libProbe('duo.mjs', 'm.two() === 2') });
  store.putClaim({ id: 'CL-duo', requiredProbeIds: ['p-one', 'p-two'], scope: ['duo.mjs'], risk: 0.1 });
  let calls = 0;
  const runner = createAgentRunner({
    scriptedBuilder: async ({ wtDir }) => {
      // The first attempt fixes nothing; the repair gets one() right and two() still wrong.
      const one = ++calls === 1 ? 0 : 1;
      fs.writeFileSync(path.join(wtDir, 'duo.mjs'), `export const one = () => ${one};\nexport const two = () => 0; // attempt ${calls}\n`);
      return { vendor: 'local', model: 'scripted', tokensUsed: 10 };
    },
  });
  await runUntilIdle(fx.run(runner));
  assert.deepEqual([store.getClaim('CL-duo').state, store.getClaim('CL-duo').repairBudgetRemaining], ['QUARANTINE', 0]);
  const progress = eventsOf(store, 'dispatch.epoch_advanced').filter((p) => p.reason === 'progress');
  assert.deepEqual(progress.map((p) => [p.claimId, p.milestone]), [['CL-duo', 'green:p-one']]);
});

// ---------------------------------------------------------------------------------------------
// Layer 5 · the command a coordinator actually runs
// ---------------------------------------------------------------------------------------------

test('cli: `run --target` does not publish a change that breaks a standing claim', (t) => {
  const { root } = scratch(t);
  const proj = path.join(root, 'proj');
  fs.mkdirSync(path.join(proj, '.warp'), { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: proj, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'V32 Test');
  git('config', 'user.email', 'v32@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(proj, 'calc.mjs'), calc({ mul: 'a + b' }));
  git('add', 'calc.mjs');
  git('commit', '-qm', 'base');

  // The only model configured is this script, so no installed agent CLI can be started from here.
  // Its first build fixes mul and breaks add; any later build gets both right.
  const agentLog = path.join(root, 'agent.log');
  const agent = path.join(root, 'agent.mjs');
  fs.writeFileSync(agent, `
    import fs from 'node:fs';
    const prompt = fs.readFileSync(0, 'utf8');
    if (prompt.includes('Blind Adversarial Prober')) {
      console.log('{"challenges":[]}');
      process.exit(0);
    }
    const log = ${JSON.stringify(agentLog)};
    const earlier = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\\n').filter(Boolean).length : 0;
    fs.appendFileSync(log, (prompt.includes('claim CL-ADD is red') ? 'told' : 'blind') + '\\n');
    fs.writeFileSync('calc.mjs', ${JSON.stringify(calc({ add: 'a - b' }))}.replace('a - b;\\nexport const sub', (earlier === 0 ? 'a - b' : 'a + b') + ';\\nexport const sub'));
  `);
  const models = [{ tier: 'strong', vendor: 'custom', model: 'scripted', adapter: 'shell', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(agent)}` }];
  fs.writeFileSync(path.join(proj, '.warp', 'config.json'), JSON.stringify({ models, maxConcurrency: 2 }));
  const env = { ...process.env };
  for (const key of ['NODE_TEST_CONTEXT', 'WARP_AGENT_CMD', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[key];
  const selfLoop = (...args) => execFileSync(SELF_LOOP_BIN, args, { cwd: proj, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] });

  selfLoop('init', '--json');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(proj, '.warp', 'config.json'), 'utf8')).models, models, 'init keeps the configured model');
  for (const [id, name] of [['CL-ADD', 'add'], ['CL-MUL', 'mul']]) {
    selfLoop('fix', '--id', id, '--title', `${name} is correct`, '--probe', libProbe('calc.mjs', CALC_PROBES[name]), '--scope', 'calc.mjs', '--risk', '0.1', '--json');
  }
  const snapshot = JSON.parse(selfLoop('run', '--target', 'main', '--max-ticks', '8'));

  assert.deepEqual([snapshot.verifiedCount, snapshot.mootCount, snapshot.quarantinedCount], [1, 1, 0]);
  assert.equal(snapshot.publication.published, true);
  const builds = fs.readFileSync(agentLog, 'utf8').split('\n').filter(Boolean);
  assert.ok(builds.length >= 2, 'the first build was refused');
  assert.deepEqual([builds[0], ...new Set(builds.slice(1))], ['blind', 'told'], 'and the repair was told which standing claim it broke');
  // Nothing on the published branch ever had the regression in it.
  for (const sha of git('log', '--format=%H', 'main').split('\n')) {
    assert.ok(git('show', `${sha}:calc.mjs`).includes('export const add = (a, b) => a + b;'), `add is broken in ${sha}`);
  }
  assert.equal(git('show', 'main:calc.mjs'), calc().trimEnd());
  assert.equal(fs.readFileSync(path.join(proj, 'calc.mjs'), 'utf8'), calc(), 'the checked-out target follows');
});
