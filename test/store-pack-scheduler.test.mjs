// Store obligation lifecycle, compaction & commit-pinned context pack guards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { compileContextPack } from '../src/pack.mjs';
import { createTempGitRepoFixture } from './helpers/repo-fixture.mjs';
import { scratch, sql, bytes, events, eventsOf, gunzipEvents, consecutive } from './helpers/store-fixture.mjs';
import { checkPromotions, checkFailedAttempts, checkPrefix } from './helpers/steady-state.mjs';

const N = 400;

function repo(t, files) {
  const { open, stateDir } = scratch(t);
  return { ...createTempGitRepoFixture(t, files), open, stateDir };
}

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

  // An amendment is explicit and recorded.
  const reopened = store.putClaim({ ...store.getClaim('CL-LANDED'), state: 'OPEN' }, { allowAmend: true });
  assert.equal(store.getClaim('CL-LANDED').state, 'OPEN');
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

test(`store: ${N} promotion rounds bound history and truncate the WAL automatically`, t => checkPromotions(t, N));

test(`store: ${N} failed attempts stay bounded without promotion`, t => checkFailedAttempts(t, N));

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

  assert.deepEqual(store.compact(), { admissions: 12, changes: 12, receipts: 5, witnessFiles: 7, eventsRotated: false, walTruncated: true });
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
  assert.deepEqual(eventsOf(store, 'store.compacted'), [{ admissions: 12, changes: 12, receipts: 5, witnessFiles: 7, eventsRotated: false }]);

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

test(`pack: ${N} decisions keep the prefix capped at 30%, paged and stable after the first page fills`, t => checkPrefix(t, N));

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

