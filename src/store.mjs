import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  KERNEL_MINT,
  normalizeDecision,
  normalizeContract,
  normalizeProbe,
  normalizeClaim,
  normalizeChange,
  normalizeReceipt,
  normalizeChallenge,
} from './schema.mjs';

const PROTECTED_TIERS = new Set(['owner_directive', 'approved_principle']);
const TERMINAL_OR_ISOLATED = new Set(['QUARANTINE', 'LANDED', 'MOOT']);

export function openStore(rootDir) {
  fs.mkdirSync(rootDir, { recursive: true });
  const dbPath = path.join(rootDir, 'warp.sqlite');
  const eventsPath = path.join(rootDir, 'events.jsonl');
  const db = new DatabaseSync(dbPath);
  db.exec(`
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
    CREATE TABLE IF NOT EXISTS token_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      claim_id TEXT,
      role TEXT NOT NULL,
      vendor TEXT NOT NULL,
      model TEXT NOT NULL,
      tokens INTEGER NOT NULL,
      cache_hit_tokens INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      recorded_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS savings_ledger (
      claim_id TEXT PRIMARY KEY,
      saved_by_change_id TEXT NOT NULL,
      estimated_tokens_saved INTEGER NOT NULL,
      recorded_at TEXT NOT NULL
    );
  `);

  let txDepth = 0;
  function tx(fn) {
    const sp = `sp_${++txDepth}`;
    db.exec(txDepth === 1 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
    try {
      const result = fn();
      db.exec(txDepth === 1 ? 'COMMIT' : `RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (err) {
      db.exec(txDepth === 1 ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${sp}`);
      throw err;
    } finally {
      txDepth--;
    }
  }

  function appendEvent(type, payload) {
    const row = JSON.stringify({ seq: Date.now(), at: new Date().toISOString(), type, payload }) + '\n';
    fs.appendFileSync(eventsPath, row, 'utf8');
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
    db.prepare('INSERT INTO contracts (id, hash, json) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET hash=excluded.hash, json=excluded.json')
      .run(c.id, c.hash, JSON.stringify(c));
    appendEvent('contract.put', { id: c.id, hash: c.hash });
    return c;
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
    const p = getProbe(probeId);
    if (!p) return null;
    const updated = { ...p, flaky: true, flakyReason: reason };
    db.prepare('UPDATE probes SET flaky = 1, json = ? WHERE id = ?').run(JSON.stringify(updated), probeId);
    appendEvent('probe.flaky_quarantined', { probeId, reason });
    return updated;
  }

  function putClaim(input) {
    const c = normalizeClaim(input);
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

  function transitionClaim(id, nextState, patch = {}, { caller = 'kernel' } = {}) {
    return tx(() => {
      const cur = getClaim(id);
      if (!cur) throw new Error(`Unknown claim: ${id}`);
      if (cur.state === 'QUARANTINE' && nextState !== 'QUARANTINE' && caller !== 'owner') {
        throw new Error(`Monotonic FSM violation: quarantined claim ${id} cannot re-enter ${nextState} without owner reset`);
      }
      let nextBudget = patch.repairBudgetRemaining ?? cur.repairBudgetRemaining;
      if (nextState === 'REPAIR') {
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
      appendEvent('claim.transition', { id, from: cur.state, to: nextState, repairBudgetRemaining: nextBudget });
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
    if (!['BLOCK', 'NOTE', 'DEDUP'].includes(disposition)) {
      throw new RangeError(`Invalid challenge disposition: ${disposition}`);
    }
    const c = normalizeChallenge(input);
    const record = { ...c, disposition };
    db.prepare('INSERT INTO challenges (id, claim_id, disposition, json) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET disposition=excluded.disposition, json=excluded.json')
      .run(c.id, c.claimId, disposition, JSON.stringify(record));
    appendEvent('challenge.recorded', { id: c.id, claimId: c.claimId, disposition });
    return record;
  }

  function listChallenges(claimId) {
    const rows = claimId
      ? db.prepare('SELECT json FROM challenges WHERE claim_id = ? ORDER BY rowid ASC').all(claimId)
      : db.prepare('SELECT json FROM challenges ORDER BY rowid ASC').all();
    return rows.map((r) => JSON.parse(r.json));
  }

  function acquireLease({ resourceId, workerId, ttlMs = 300_000, nowMs = Date.now() }) {
    return tx(() => {
      const row = db.prepare('SELECT worker_id, generation, expires_at FROM leases WHERE resource_id = ?').get(resourceId);
      if (row && row.expires_at > nowMs && row.worker_id !== workerId) return null;
      const generation = row ? row.generation + 1 : 1;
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
    const res = db.prepare('DELETE FROM leases WHERE resource_id = ? AND worker_id = ? AND generation = ?').run(resourceId, workerId, generation);
    return res.changes > 0;
  }

  function reapExpiredLeases(nowMs = Date.now()) {
    const res = db.prepare('DELETE FROM leases WHERE expires_at <= ?').run(nowMs);
    return res.changes;
  }

  function recordTokenUsage({ claimId = null, role, vendor, model, tokens, cacheHitTokens = 0, durationMs = 0 }) {
    return tx(() => {
      db.prepare(`
        INSERT INTO token_ledger (claim_id, role, vendor, model, tokens, cache_hit_tokens, duration_ms, recorded_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(claimId, role, vendor, model, Math.max(0, Math.floor(tokens)), Math.max(0, Math.floor(cacheHitTokens)), Math.max(0, Math.floor(durationMs)), new Date().toISOString());
      if (claimId) {
        const c = getClaim(claimId);
        if (c) {
          const updated = { ...c, tokensUsed: c.tokensUsed + Math.max(0, Math.floor(tokens)), handoffsUsed: c.handoffsUsed + 1 };
          db.prepare('UPDATE claims SET tokens_used=?, handoffs_used=?, json=? WHERE id=?')
            .run(updated.tokensUsed, updated.handoffsUsed, JSON.stringify(updated), claimId);
        }
      }
    });
  }

  function recordDuplicateSaved(claimId, savedByChangeId, estimatedTokensSaved = 15_000) {
    db.prepare(`
      INSERT INTO savings_ledger (claim_id, saved_by_change_id, estimated_tokens_saved, recorded_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(claim_id) DO UPDATE SET saved_by_change_id=excluded.saved_by_change_id, estimated_tokens_saved=excluded.estimated_tokens_saved
    `).run(claimId, savedByChangeId, Math.max(0, Math.floor(estimatedTokensSaved)), new Date().toISOString());
    appendEvent('claim.collateral_saved', { claimId, savedByChangeId, estimatedTokensSaved });
  }

  function statusSnapshot() {
    const claims = listClaims();
    const byState = {};
    for (const c of claims) byState[c.state] = (byState[c.state] ?? 0) + 1;
    const landed = claims.filter((c) => c.state === 'LANDED' || c.state === 'PROVEN');
    const tokRow = db.prepare('SELECT COALESCE(SUM(tokens),0) AS totalTokens, COALESCE(SUM(cache_hit_tokens),0) AS cacheTokens, COUNT(*) AS calls FROM token_ledger').get();
    const savRow = db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(estimated_tokens_saved),0) AS tokensSaved FROM savings_ledger').get();
    const chalRows = db.prepare('SELECT disposition, COUNT(*) AS cnt FROM challenges GROUP BY disposition').all();
    const challengeStats = Object.fromEntries(chalRows.map((r) => [r.disposition, Number(r.cnt)]));
    const totalTokens = Number(tokRow.totalTokens);
    const cacheTokens = Number(tokRow.cacheTokens);
    return {
      frontier: getFrontier(),
      totalClaims: claims.length,
      byState,
      verifiedCount: landed.length,
      quarantinedCount: byState.QUARANTINE ?? 0,
      mootCount: byState.MOOT ?? 0,
      agentCalls: Number(tokRow.calls),
      totalTokens,
      tokensPerVerifiedClaim: landed.length > 0 ? Math.round(totalTokens / landed.length) : 0,
      avgHandoffsPerVerifiedClaim: landed.length > 0 ? Number((landed.reduce((s, c) => s + c.handoffsUsed, 0) / landed.length).toFixed(2)) : 0,
      promptCacheHitRate: totalTokens > 0 ? Number((cacheTokens / totalTokens).toFixed(3)) : 0,
      duplicateWorkSavedCount: Number(savRow.count),
      estimatedTokensSaved: Number(savRow.tokensSaved),
      nitpickNotesIgnored: challengeStats.NOTE ?? 0,
      blockingChallengesProven: challengeStats.BLOCK ?? 0,
      TERMINAL_OR_ISOLATED: [...TERMINAL_OR_ISOLATED],
    };
  }

  function close() {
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
    acquireLease,
    releaseLease,
    reapExpiredLeases,
    recordTokenUsage,
    recordDuplicateSaved,
    statusSnapshot,
    close,
  };
}
