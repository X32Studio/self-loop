import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  KERNEL_MINT,
  CLAIM_STATES,
  normalizeDecision,
  normalizeContract,
  normalizeProbe,
  normalizeClaim,
  normalizeChange,
  normalizeReceipt,
  normalizeChallenge,
} from './schema.mjs';

// v3.1 seam: `CONTESTED` is declared by schema.mjs once both tracks are merged. Adding it here is a
// no-op after the merge and keeps this module usable against a v3.0 schema until then.
if (!CLAIM_STATES.has('CONTESTED')) CLAIM_STATES.add('CONTESTED');

const PROTECTED_TIERS = new Set(['owner_directive', 'approved_principle']);
const TERMINAL_OR_ISOLATED = new Set(['QUARANTINE', 'LANDED', 'MOOT', 'CONTESTED']);
const CHALLENGE_DISPOSITIONS = new Set(['BLOCK', 'NOTE', 'DEDUP', 'CONTESTED']);
const DEFAULT_BUSY_TIMEOUT_MS = 5000;

const TOKEN_LEDGER_COLUMNS = `
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      claim_id TEXT,
      role TEXT NOT NULL,
      vendor TEXT NOT NULL,
      model TEXT NOT NULL,
      tokens INTEGER,
      cache_hit_tokens INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      recorded_at TEXT NOT NULL`;

function isBusyError(err) {
  return (Number(err?.errcode) & 0xff) === 5 || /database is locked|SQLITE_BUSY/i.test(String(err?.message ?? ''));
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function requireText(value, name) {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`Invalid admission.${name}: expected non-empty string`);
  return value.trim();
}

export function openStore(rootDir, { busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS } = {}) {
  fs.mkdirSync(rootDir, { recursive: true });
  const dbPath = path.join(rootDir, 'warp.sqlite');
  const eventsPath = path.join(rootDir, 'events.jsonl');
  const busyMs = Math.max(0, Math.floor(Number(busyTimeoutMs) || 0));
  const db = new DatabaseSync(dbPath);

  // SQLite waits `busy_timeout` on an ordinary lock, but answers BUSY at once while another
  // process is switching the journal mode or recovering the WAL. Retry those inside the same window.
  function retryBusy(fn) {
    const deadline = Date.now() + busyMs;
    for (let attempt = 0; ; attempt++) {
      try {
        return fn();
      } catch (err) {
        if (!isBusyError(err) || Date.now() >= deadline) throw err;
        sleepSync(Math.min(40, 2 + attempt * 2));
      }
    }
  }

  // The timeout must be in force before the first statement that can take a lock (the WAL switch).
  db.exec(`PRAGMA busy_timeout = ${busyMs};`);
  retryBusy(() => db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS decisions (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      tier TEXT NOT NULL,
      status TEXT NOT NULL,
      supersedes TEXT,
      json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS contracts (
      id TEXT PRIMARY KEY,
      hash TEXT NOT NULL,
      json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS probes (
      id TEXT PRIMARY KEY,
      surface TEXT NOT NULL,
      holdout INTEGER NOT NULL,
      flaky INTEGER NOT NULL DEFAULT 0,
      json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS claims (
      id TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      cluster TEXT,
      repair_budget INTEGER NOT NULL,
      tokens_used INTEGER NOT NULL DEFAULT 0,
      handoffs_used INTEGER NOT NULL DEFAULT 0,
      json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS changes (
      id TEXT PRIMARY KEY,
      claim_id TEXT NOT NULL,
      head_commit TEXT NOT NULL,
      json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS receipts (
      id TEXT PRIMARY KEY,
      evidence_key TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      probe_id TEXT NOT NULL,
      passed INTEGER NOT NULL,
      json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_receipts_evkey ON receipts(evidence_key);
    CREATE INDEX IF NOT EXISTS idx_receipts_commit ON receipts(commit_sha);

    CREATE TABLE IF NOT EXISTS challenges (
      id TEXT PRIMARY KEY,
      claim_id TEXT NOT NULL,
      disposition TEXT NOT NULL,
      json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS leases (
      resource_id TEXT PRIMARY KEY,
      worker_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS token_ledger (${TOKEN_LEDGER_COLUMNS}
    );
    CREATE TABLE IF NOT EXISTS savings_ledger (
      claim_id TEXT PRIMARY KEY,
      saved_by_change_id TEXT NOT NULL,
      estimated_tokens_saved INTEGER NOT NULL,
      recorded_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admissions (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      change_id TEXT NOT NULL,
      claim_id TEXT NOT NULL,
      base_sha TEXT NOT NULL,
      parent_sha TEXT NOT NULL,
      integrated_sha TEXT NOT NULL,
      tree_sha TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_admissions_integrated ON admissions(integrated_sha);
  `));

  // A v3.0 store declared `tokens INTEGER NOT NULL`; an unmeasured call must be storable as NULL.
  const tokensIsNotNull = () =>
    Number(db.prepare('PRAGMA table_info(token_ledger)').all().find((col) => col.name === 'tokens')?.notnull) === 1;
  if (tokensIsNotNull()) {
    retryBusy(() => db.exec('BEGIN IMMEDIATE'));
    try {
      if (tokensIsNotNull()) {
        db.exec(`
          ALTER TABLE token_ledger RENAME TO token_ledger_v30;
          CREATE TABLE token_ledger (${TOKEN_LEDGER_COLUMNS}
          );
          INSERT INTO token_ledger (id, claim_id, role, vendor, model, tokens, cache_hit_tokens, duration_ms, recorded_at)
            SELECT id, claim_id, role, vendor, model, tokens, cache_hit_tokens, duration_ms, recorded_at FROM token_ledger_v30;
          DROP TABLE token_ledger_v30;
        `);
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* nothing left to roll back */ }
      throw err;
    }
  }

  let txDepth = 0;
  let pendingEvents = []; // appended inside the open transaction; dropped if it rolls back
  let outbox = []; // committed and numbered, not yet written to events.jsonl

  function tx(fn) {
    const outer = txDepth === 0;
    const sp = `sp_${txDepth + 1}`;
    // Begin before touching txDepth: a BEGIN that fails (database locked) must leave no trace.
    if (outer) retryBusy(() => db.exec('BEGIN IMMEDIATE'));
    else db.exec(`SAVEPOINT ${sp}`);
    txDepth++;
    const mark = pendingEvents.length;
    let result;
    try {
      result = fn();
      if (outer) {
        const sealed = sealEvents();
        db.exec('COMMIT');
        outbox.push(...sealed);
      } else {
        db.exec(`RELEASE SAVEPOINT ${sp}`);
      }
    } catch (err) {
      pendingEvents.length = mark;
      try {
        db.exec(outer ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`);
      } catch { /* SQLite already rolled the transaction back */ }
      throw err;
    } finally {
      txDepth--;
    }
    if (outer) flushEvents();
    return result;
  }

  // A v3.0 log used Date.now() as `seq`; continue above its last line so the order stays monotonic.
  function lastLoggedSeq() {
    try {
      const size = fs.statSync(eventsPath).size;
      const length = Math.min(size, 65536);
      const fd = fs.openSync(eventsPath, 'r');
      try {
        const buf = Buffer.alloc(length);
        fs.readSync(fd, buf, 0, length, size - length);
        const last = buf.toString('utf8').trimEnd().split('\n').at(-1);
        const seq = JSON.parse(last).seq;
        return Number.isSafeInteger(seq) && seq > 0 ? seq : 0;
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return 0;
    }
  }

  // Runs inside the outermost transaction, so the counter commits or rolls back with the data.
  function sealEvents() {
    if (pendingEvents.length === 0) return [];
    const row = db.prepare("SELECT value FROM meta WHERE key = 'event_seq'").get();
    let seq = row ? Number(row.value) : lastLoggedSeq();
    const sealed = pendingEvents.map((event) => ({ seq: ++seq, at: event.at, type: event.type, payload: event.payload }));
    db.prepare("INSERT INTO meta (key, value) VALUES ('event_seq', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(seq));
    pendingEvents = [];
    return sealed;
  }

  function flushEvents() {
    if (outbox.length === 0) return;
    try {
      fs.appendFileSync(eventsPath, outbox.map((event) => JSON.stringify(event) + '\n').join(''), 'utf8');
      outbox = [];
    } catch {
      // The transaction is committed; a log write error must not make it look failed. The rows stay
      // queued for the next flush, and a gap in `seq` shows any that never reached the file.
    }
  }

  function appendEvent(type, payload) {
    if (txDepth === 0) {
      tx(() => appendEvent(type, payload));
      return;
    }
    pendingEvents.push({ at: new Date().toISOString(), type, payload });
  }

  function getMeta(key, fallback = null) {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? row.value : fallback;
  }

  function setMetaCas(key, nextVal, expectedVal) {
    return tx(() => {
      const cur = getMeta(key, null);
      if (expectedVal !== undefined && cur !== expectedVal) {
        throw new Error(`CAS mismatch on ${key}: expected ${expectedVal}, actual ${cur}`);
      }
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, nextVal);
      appendEvent('frontier.cas', { key, from: cur, to: nextVal });
      return nextVal;
    });
  }

  function getFrontier() {
    return {
      candidateHead: getMeta('candidate_head', null),
      verifiedHead: getMeta('verified_head', null),
    };
  }

  function putDecision(input, { caller = 'agent' } = {}) {
    const d = normalizeDecision(input);
    return tx(() => {
      const existing = getDecision(d.id);
      if (existing && PROTECTED_TIERS.has(existing.tier) && caller !== 'owner') {
        throw new Error(`Authority violation: ${caller} cannot overwrite ${existing.tier} decision ${d.id}`);
      }
      if (PROTECTED_TIERS.has(d.tier) && caller !== 'owner') {
        throw new Error(`Authority violation: ${caller} cannot mint ${d.tier} decision ${d.id}`);
      }
      if (d.supersedes) {
        const prev = getDecision(d.supersedes);
        if (prev) {
          if (PROTECTED_TIERS.has(prev.tier) && caller !== 'owner') {
            throw new Error(`Authority violation: ${caller} cannot supersede ${prev.tier} decision ${prev.id}`);
          }
          const sup = { ...prev, status: 'superseded' };
          db.prepare('UPDATE decisions SET status = ?, json = ? WHERE id = ?').run('superseded', JSON.stringify(sup), prev.id);
        }
      }
      db.prepare(`
        INSERT INTO decisions (id, kind, tier, status, supersedes, json)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, tier=excluded.tier, status=excluded.status, supersedes=excluded.supersedes, json=excluded.json
      `).run(d.id, d.kind, d.tier, d.status, d.supersedes, JSON.stringify(d));
      appendEvent('decision.put', { id: d.id, tier: d.tier, status: d.status, caller });
      return d;
    });
  }

  function getDecision(id) {
    const row = db.prepare('SELECT json FROM decisions WHERE id = ?').get(id);
    return row ? JSON.parse(row.json) : null;
  }

  function listDecisions({ status, scope, tier } = {}) {
    const rows = db.prepare('SELECT json FROM decisions ORDER BY rowid ASC').all();
    return rows
      .map((r) => JSON.parse(r.json))
      .filter((d) => (!status || d.status === status) && (!tier || d.tier === tier))
      .filter((d) => !scope || d.scope.length === 0 || d.scope.some((s) => scope.includes(s) || s === '*'));
  }

  function putContract(input) {
    const c = normalizeContract(input);
    return tx(() => {
      db.prepare('INSERT INTO contracts (id, hash, json) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET hash=excluded.hash, json=excluded.json')
        .run(c.id, c.hash, JSON.stringify(c));
      appendEvent('contract.put', { id: c.id, hash: c.hash });
      return c;
    });
  }

  function getContract(id) {
    const row = db.prepare('SELECT json FROM contracts WHERE id = ?').get(id);
    return row ? JSON.parse(row.json) : null;
  }

  function listContracts() {
    return db.prepare('SELECT json FROM contracts ORDER BY rowid ASC').all().map((r) => JSON.parse(r.json));
  }

  function putProbe(input) {
    const p = normalizeProbe(input);
    db.prepare('INSERT INTO probes (id, surface, holdout, flaky, json) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET surface=excluded.surface, holdout=excluded.holdout, flaky=excluded.flaky, json=excluded.json')
      .run(p.id, p.surface, p.holdout ? 1 : 0, p.flaky ? 1 : 0, JSON.stringify(p));
    return p;
  }

  function getProbe(id) {
    const row = db.prepare('SELECT json FROM probes WHERE id = ?').get(id);
    return row ? JSON.parse(row.json) : null;
  }

  function listProbes({ includeHoldout = true, includeFlaky = false } = {}) {
    return db.prepare('SELECT json FROM probes ORDER BY rowid ASC').all()
      .map((r) => JSON.parse(r.json))
      .filter((p) => (includeHoldout || !p.holdout) && (includeFlaky || !p.flaky));
  }

  function markProbeFlaky(probeId, reason = '') {
    return tx(() => {
      const p = getProbe(probeId);
      if (!p) return null;
      const updated = { ...p, flaky: true, flakyReason: reason };
      db.prepare('UPDATE probes SET flaky = 1, json = ? WHERE id = ?').run(JSON.stringify(updated), probeId);
      appendEvent('probe.flaky_quarantined', { probeId, reason });
      return updated;
    });
  }

  function putClaim(input) {
    const c = normalizeClaim(input);
    // The budget check and the write are one unit, so a concurrent writer cannot slip between them.
    return tx(() => {
      const existing = getClaim(c.id);
      if (existing && c.repairBudgetRemaining > existing.repairBudgetRemaining) {
        throw new Error(`Monotonic budget violation on ${c.id}: cannot replenish repairBudgetRemaining (${existing.repairBudgetRemaining} -> ${c.repairBudgetRemaining})`);
      }
      db.prepare(`
        INSERT INTO claims (id, state, cluster, repair_budget, tokens_used, handoffs_used, json)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET state=excluded.state, cluster=excluded.cluster, repair_budget=excluded.repair_budget, tokens_used=excluded.tokens_used, handoffs_used=excluded.handoffs_used, json=excluded.json
      `).run(c.id, c.state, c.rootCauseCluster, c.repairBudgetRemaining, c.tokensUsed, c.handoffsUsed, JSON.stringify(c));
      return c;
    });
  }

  function getClaim(id) {
    const row = db.prepare('SELECT json FROM claims WHERE id = ?').get(id);
    return row ? JSON.parse(row.json) : null;
  }

  function listClaims({ state, cluster } = {}) {
    return db.prepare('SELECT json FROM claims ORDER BY rowid ASC').all()
      .map((r) => JSON.parse(r.json))
      .filter((c) => (!state || c.state === state) && (!cluster || c.rootCauseCluster === cluster));
  }

  /**
   * `spendBudget` (default true) is what makes REPAIR cost the single dispute budget. Pass
   * `spendBudget: false` with `cause: 'rebase' | 'infra'` when the claim is sent back for a reason
   * that is not a red probe: the budget is neither required nor decremented.
   */
  function transitionClaim(id, nextState, patch = {}, { caller = 'kernel', spendBudget = true, cause } = {}) {
    return tx(() => {
      const cur = getClaim(id);
      if (!cur) throw new Error(`Unknown claim: ${id}`);
      if (cur.state === 'QUARANTINE' && nextState !== 'QUARANTINE' && caller !== 'owner') {
        throw new Error(`Monotonic FSM violation: quarantined claim ${id} cannot re-enter ${nextState} without owner reset`);
      }
      let nextBudget = patch.repairBudgetRemaining ?? cur.repairBudgetRemaining;
      const charged = nextState === 'REPAIR' && spendBudget !== false;
      if (charged) {
        if (cur.repairBudgetRemaining <= 0) {
          throw new Error(`Dispute budget exhausted on ${id}: must transition to QUARANTINE, not REPAIR`);
        }
        nextBudget = cur.repairBudgetRemaining - 1;
      }
      if (nextBudget > cur.repairBudgetRemaining && caller !== 'owner') {
        throw new Error(`Monotonic budget violation on ${id}: budget cannot increase`);
      }
      const updated = normalizeClaim({ ...cur, ...patch, state: nextState, repairBudgetRemaining: nextBudget });
      db.prepare('UPDATE claims SET state=?, cluster=?, repair_budget=?, tokens_used=?, handoffs_used=?, json=? WHERE id=?')
        .run(updated.state, updated.rootCauseCluster, updated.repairBudgetRemaining, updated.tokensUsed, updated.handoffsUsed, JSON.stringify(updated), id);
      const event = { id, from: cur.state, to: nextState, repairBudgetRemaining: nextBudget };
      const why = cause ?? (charged ? 'probe-red' : null);
      if (why) event.cause = why;
      if (spendBudget === false) event.spendBudget = false;
      appendEvent('claim.transition', event);
      return updated;
    });
  }

  function putChange(input) {
    const ch = normalizeChange(input);
    db.prepare('INSERT INTO changes (id, claim_id, head_commit, json) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET head_commit=excluded.head_commit, json=excluded.json')
      .run(ch.id, ch.claimId, ch.headCommit, JSON.stringify(ch));
    return ch;
  }

  function getChange(id) {
    const row = db.prepare('SELECT json FROM changes WHERE id = ?').get(id);
    return row ? JSON.parse(row.json) : null;
  }

  function listChangesForClaim(claimId) {
    return db.prepare('SELECT json FROM changes WHERE claim_id = ? ORDER BY rowid ASC').all(claimId).map((r) => JSON.parse(r.json));
  }

  function mintAndStoreReceipt(input) {
    const r = normalizeReceipt(input, KERNEL_MINT);
    db.prepare('INSERT INTO receipts (id, evidence_key, commit_sha, probe_id, passed, json) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET passed=excluded.passed, json=excluded.json')
      .run(r.id, r.evidenceKey, r.commitSha, r.probeId, r.passed ? 1 : 0, JSON.stringify(r));
    return r;
  }

  function getCachedReceipt(evidenceKey) {
    const row = db.prepare('SELECT json FROM receipts WHERE evidence_key = ? ORDER BY rowid DESC LIMIT 1').get(evidenceKey);
    return row ? JSON.parse(row.json) : null;
  }

  function listReceiptsForCommit(commitSha) {
    return db.prepare('SELECT json FROM receipts WHERE commit_sha = ? ORDER BY rowid ASC').all(commitSha).map((r) => JSON.parse(r.json));
  }

  function putChallenge(input, disposition) {
    if (!CHALLENGE_DISPOSITIONS.has(disposition)) {
      throw new RangeError(`Invalid challenge disposition: ${disposition}`);
    }
    const c = normalizeChallenge(input);
    const record = { ...c, disposition };
    return tx(() => {
      db.prepare('INSERT INTO challenges (id, claim_id, disposition, json) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET disposition=excluded.disposition, json=excluded.json')
        .run(c.id, c.claimId, disposition, JSON.stringify(record));
      appendEvent('challenge.recorded', { id: c.id, claimId: c.claimId, disposition });
      return record;
    });
  }

  function listChallenges(claimId) {
    const rows = claimId
      ? db.prepare('SELECT json FROM challenges WHERE claim_id = ? ORDER BY rowid ASC').all(claimId)
      : db.prepare('SELECT json FROM challenges ORDER BY rowid ASC').all();
    return rows.map((r) => JSON.parse(r.json));
  }

  // ---- Admissions journal: the ordered record of what the candidate head is made of. ----

  function toAdmission(row) {
    return {
      seq: Number(row.seq),
      changeId: row.change_id,
      claimId: row.claim_id,
      baseSha: row.base_sha,
      parentSha: row.parent_sha,
      integratedSha: row.integrated_sha,
      treeSha: row.tree_sha,
    };
  }

  function insertAdmission(input) {
    const a = {
      changeId: requireText(input?.changeId, 'changeId'),
      claimId: requireText(input?.claimId, 'claimId'),
      baseSha: requireText(input?.baseSha, 'baseSha'),
      parentSha: requireText(input?.parentSha, 'parentSha'),
      integratedSha: requireText(input?.integratedSha, 'integratedSha'),
      treeSha: requireText(input?.treeSha, 'treeSha'),
    };
    const res = db.prepare(`
      INSERT INTO admissions (change_id, claim_id, base_sha, parent_sha, integrated_sha, tree_sha, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(a.changeId, a.claimId, a.baseSha, a.parentSha, a.integratedSha, a.treeSha, new Date().toISOString());
    return { seq: Number(res.lastInsertRowid), ...a };
  }

  /** Call inside the transaction that moves `candidate_head`, so the journal and the head agree. */
  function recordAdmission(input) {
    return tx(() => {
      const admission = insertAdmission(input);
      appendEvent('admission.recorded', admission);
      return admission;
    });
  }

  function promotedSeq(verifiedHead) {
    if (!verifiedHead) return 0;
    const row = db.prepare('SELECT MAX(seq) AS seq FROM admissions WHERE integrated_sha = ?').get(verifiedHead);
    return row?.seq ? Number(row.seq) : 0;
  }

  /** `unpromotedOnly`: the admissions after the one that produced the verified head (all, if none did). */
  function listAdmissions({ afterSeq = 0, unpromotedOnly = false } = {}) {
    const floor = Math.max(Number(afterSeq) || 0, unpromotedOnly ? promotedSeq(getMeta('verified_head', null)) : 0);
    return db.prepare('SELECT * FROM admissions WHERE seq > ? ORDER BY seq ASC').all(floor).map(toAdmission);
  }

  /**
   * Promotion evicted something: replace every admission after `verifiedHead` with the surviving
   * chain and move the candidate head onto it, as one compare-and-swap.
   */
  function replaceAdmissionsAfter({ verifiedHead = null, survivors = [], newCandidateHead, expectedCandidateHead } = {}) {
    return tx(() => {
      const current = getMeta('candidate_head', null);
      if (expectedCandidateHead !== undefined && current !== expectedCandidateHead) {
        throw new Error(`CAS mismatch on candidate_head: expected ${expectedCandidateHead}, actual ${current}`);
      }
      const removed = Number(db.prepare('DELETE FROM admissions WHERE seq > ?').run(promotedSeq(verifiedHead)).changes);
      const rows = survivors.map(insertAdmission);
      if (newCandidateHead && newCandidateHead !== current) setMetaCas('candidate_head', newCandidateHead, current);
      appendEvent('admissions.replaced', {
        verifiedHead,
        removed,
        survivorChangeIds: rows.map((row) => row.changeId),
        candidateHead: newCandidateHead ?? current,
      });
      return rows;
    });
  }

  // ---- Leases: a row is never deleted, so `generation` only ever grows and a stale holder's ----
  // ---- (resource, generation) pair can never match a later lease (no ABA).                  ----

  function toLease(resourceId, row) {
    return {
      leaseId: `${resourceId}@${row.generation}`,
      resourceId,
      workerId: row.worker_id,
      generation: Number(row.generation),
      expiresAt: Number(row.expires_at),
    };
  }

  function acquireLease({ resourceId, workerId, ttlMs = 300_000, nowMs = Date.now() }) {
    return tx(() => {
      const row = db.prepare('SELECT worker_id, generation, expires_at FROM leases WHERE resource_id = ?').get(resourceId);
      if (row && row.expires_at > nowMs && row.worker_id !== workerId) return null;
      const generation = row ? Number(row.generation) + 1 : 1;
      const expiresAt = nowMs + ttlMs;
      db.prepare(`
        INSERT INTO leases (resource_id, worker_id, generation, expires_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(resource_id) DO UPDATE SET worker_id=excluded.worker_id, generation=excluded.generation, expires_at=excluded.expires_at
      `).run(resourceId, workerId, generation, expiresAt);
      return { leaseId: `${resourceId}@${generation}`, resourceId, workerId, generation, expiresAt };
    });
  }

  function releaseLease(resourceId, workerId, generation) {
    const res = db.prepare("UPDATE leases SET expires_at = 0, worker_id = '' WHERE resource_id = ? AND worker_id = ? AND generation = ? AND expires_at > 0")
      .run(resourceId, workerId, generation);
    return res.changes > 0;
  }

  function reapExpiredLeases(nowMs = Date.now()) {
    const res = db.prepare("UPDATE leases SET expires_at = 0, worker_id = '' WHERE expires_at > 0 AND expires_at <= ?").run(nowMs);
    return Number(res.changes);
  }

  function getLease(resourceId) {
    const row = db.prepare('SELECT worker_id, generation, expires_at FROM leases WHERE resource_id = ?').get(resourceId);
    return row ? toLease(resourceId, row) : null;
  }

  /** Leases still held at `nowMs` (released and expired rows are kept only for their generation). */
  function listActiveLeases(nowMs = Date.now()) {
    return db.prepare('SELECT resource_id, worker_id, generation, expires_at FROM leases WHERE expires_at > ? ORDER BY resource_id ASC')
      .all(nowMs).map((row) => toLease(row.resource_id, row));
  }

  /** A crash leaves claims RACING with nobody working on them; send those back to ARMED, free of charge. */
  function reapOrphanedRacingClaims(nowMs = Date.now()) {
    return tx(() => {
      const reaped = [];
      for (const claim of listClaims({ state: 'RACING' })) {
        const lease = getLease(`claim:${claim.id}`);
        if (lease && lease.expiresAt > nowMs) continue;
        transitionClaim(claim.id, 'ARMED', {}, { spendBudget: false, cause: 'infra' });
        reaped.push(claim.id);
      }
      return reaped;
    });
  }

  /** `tokens: null` records an agent call whose usage was not measured; it is never estimated. */
  function recordTokenUsage({ claimId = null, role, vendor, model, tokens = null, cacheHitTokens = 0, durationMs = 0 }) {
    const whole = (n) => (Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0);
    const measured = typeof tokens === 'number' && Number.isFinite(tokens) ? Math.max(0, Math.floor(tokens)) : null;
    return tx(() => {
      db.prepare(`
        INSERT INTO token_ledger (claim_id, role, vendor, model, tokens, cache_hit_tokens, duration_ms, recorded_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(claimId, role, vendor, model, measured, whole(cacheHitTokens), whole(durationMs), new Date().toISOString());
      if (claimId) {
        const c = getClaim(claimId);
        if (c) {
          const updated = { ...c, tokensUsed: c.tokensUsed + (measured ?? 0), handoffsUsed: c.handoffsUsed + 1 };
          db.prepare('UPDATE claims SET tokens_used=?, handoffs_used=?, json=? WHERE id=?')
            .run(updated.tokensUsed, updated.handoffsUsed, JSON.stringify(updated), claimId);
        }
      }
    });
  }

  function recordDuplicateSaved(claimId, savedByChangeId, estimatedTokensSaved = 15_000) {
    return tx(() => {
      db.prepare(`
        INSERT INTO savings_ledger (claim_id, saved_by_change_id, estimated_tokens_saved, recorded_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(claim_id) DO UPDATE SET saved_by_change_id=excluded.saved_by_change_id, estimated_tokens_saved=excluded.estimated_tokens_saved
      `).run(claimId, savedByChangeId, Math.max(0, Math.floor(estimatedTokensSaved)), new Date().toISOString());
      appendEvent('claim.collateral_saved', { claimId, savedByChangeId, estimatedTokensSaved });
    });
  }

  // Which change proved a claim that never got a change of its own (collateral fix, check-before-dispatch).
  function listSavings() {
    return db.prepare('SELECT claim_id, saved_by_change_id, estimated_tokens_saved FROM savings_ledger ORDER BY recorded_at ASC, claim_id ASC').all()
      .map((r) => ({ claimId: r.claim_id, savedByChangeId: r.saved_by_change_id, estimatedTokensSaved: Number(r.estimated_tokens_saved) }));
  }

  function statusSnapshot() {
    const claims = listClaims();
    const byState = {};
    for (const c of claims) byState[c.state] = (byState[c.state] ?? 0) + 1;
    // Verified means on the verified head. PROVEN is only admitted to the candidate head.
    const landed = claims.filter((c) => c.state === 'LANDED');
    const tokRow = db.prepare(`
      SELECT COALESCE(SUM(tokens),0) AS totalTokens,
             COALESCE(SUM(CASE WHEN tokens IS NOT NULL THEN cache_hit_tokens ELSE 0 END),0) AS cacheTokens,
             COUNT(*) AS calls,
             COALESCE(SUM(CASE WHEN tokens IS NULL THEN 1 ELSE 0 END),0) AS unmeasured
      FROM token_ledger
    `).get();
    const savRow = db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(estimated_tokens_saved),0) AS tokensSaved FROM savings_ledger').get();
    const chalRows = db.prepare('SELECT disposition, COUNT(*) AS cnt FROM challenges GROUP BY disposition').all();
    const challengeStats = Object.fromEntries(chalRows.map((r) => [r.disposition, Number(r.cnt)]));
    const totalTokens = Number(tokRow.totalTokens);
    const cacheTokens = Number(tokRow.cacheTokens);
    const agentCalls = Number(tokRow.calls);
    const unmeasuredAgentCalls = Number(tokRow.unmeasured);
    return {
      frontier: getFrontier(),
      totalClaims: claims.length,
      byState,
      verifiedCount: landed.length,
      provenCount: byState.PROVEN ?? 0,
      contestedCount: byState.CONTESTED ?? 0,
      quarantinedCount: byState.QUARANTINE ?? 0,
      mootCount: byState.MOOT ?? 0,
      agentCalls,
      measuredAgentCalls: agentCalls - unmeasuredAgentCalls,
      unmeasuredAgentCalls,
      totalTokens,
      tokensPerVerifiedClaim: landed.length > 0 ? Math.round(totalTokens / landed.length) : 0,
      avgHandoffsPerVerifiedClaim: landed.length > 0 ? Number((landed.reduce((s, c) => s + c.handoffsUsed, 0) / landed.length).toFixed(2)) : 0,
      promptCacheHitRate: totalTokens > 0 ? Number((cacheTokens / totalTokens).toFixed(3)) : 0,
      duplicateWorkSavedCount: Number(savRow.count),
      estimatedTokensSaved: Number(savRow.tokensSaved),
      nitpickNotesIgnored: challengeStats.NOTE ?? 0,
      blockingChallengesProven: challengeStats.BLOCK ?? 0,
      contestedChallenges: challengeStats.CONTESTED ?? 0,
      TERMINAL_OR_ISOLATED: [...TERMINAL_OR_ISOLATED],
    };
  }

  function close() {
    flushEvents();
    db.close();
  }

  return {
    rootDir,
    dbPath,
    eventsPath,
    tx,
    appendEvent,
    getFrontier,
    setCandidateHead: (sha, expected) => setMetaCas('candidate_head', sha, expected),
    setVerifiedHead: (sha, expected) => setMetaCas('verified_head', sha, expected),
    putDecision,
    getDecision,
    listDecisions,
    putContract,
    getContract,
    listContracts,
    putProbe,
    getProbe,
    listProbes,
    markProbeFlaky,
    putClaim,
    getClaim,
    listClaims,
    transitionClaim,
    putChange,
    getChange,
    listChangesForClaim,
    mintAndStoreReceipt,
    getCachedReceipt,
    listReceiptsForCommit,
    putChallenge,
    listChallenges,
    recordAdmission,
    listAdmissions,
    replaceAdmissionsAfter,
    acquireLease,
    releaseLease,
    reapExpiredLeases,
    getLease,
    listActiveLeases,
    reapOrphanedRacingClaims,
    recordTokenUsage,
    recordDuplicateSaved,
    listSavings,
    statusSnapshot,
    close,
  };
}
