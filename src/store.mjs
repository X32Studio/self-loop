import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import {
  FEEDBACK_KINDS,
  FEEDBACK_STATUSES,
  KERNEL_MINT,
  SETTLED_CLAIM_STATES,
  TERMINAL_OR_ISOLATED_STATES,
  canonicalJson,
  normalizeDecision,
  normalizeContract,
  normalizeProbe,
  normalizeClaim as schemaClaim,
  scrubFeedbackText,
  sha256,
  normalizeChange,
  normalizeReceipt,
  normalizeChallenge,
} from './schema.mjs';

const PROTECTED_TIERS = new Set(['owner_directive', 'approved_principle']);
const TERMINAL_OR_ISOLATED = TERMINAL_OR_ISOLATED_STATES;
// `putClaim` may not take a claim out of the first set into the second: that is a rewind, and a
// rewind is either a kernel transition or an explicit amendment, never a side effect of a put.
const REWIND_GUARDED = new Set(['LANDED', 'QUARANTINE', 'RETIRED']);
const REWIND_TARGETS = new Set(['OPEN', 'ARMED', 'RACING', 'REPAIR']);
const STANDING_STATES = ['LANDED', 'MOOT', 'PROVEN']; // obligations that a superseded decision can retire
const ACTIVE_STATES = ['OPEN', 'ARMED', 'RACING', 'REPAIR', 'PROVEN', 'CONTESTED']; // never compacted away
const CHALLENGE_DISPOSITIONS = new Set(['BLOCK', 'NOTE', 'DEDUP', 'CONTESTED']);
const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const COMPACT_EVERY_WRITES = 256;
const RECEIPT_SWEEP_INTERVAL = 32; // rowids span short-lived CLI handles
const RECEIPTS_PER_COMMIT_PROBE = 4;
const COMPACT_MIN_WRITES = 32; // promotions closer together than this share one retention pass
const HISTORY_WINDOW = 128; // settled admissions and losing changes kept for diagnosis
const MAX_MILESTONES = 256;
// SQLite checkpoints by itself and keeps the WAL near 4 MiB; a reader that blocked it lets the file grow.
const AUTO_WAL_TRUNCATE_BYTES = 8 * 1024 * 1024;
const CLAIM_SLOT = '*'; // the dispatch_epochs row (role and strategy) that carries a claim's epoch

const TOKEN_LEDGER_COLUMNS = `
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      claim_id TEXT,
      role TEXT NOT NULL,
      vendor TEXT NOT NULL,
      model TEXT NOT NULL,
      tokens INTEGER,
      cache_hit_tokens INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      recorded_at TEXT NOT NULL,
      attempt_id TEXT`;

const marks = (list) => list.map(() => '?').join(',');
const parseRow = (row) => JSON.parse(row.json);

function isBusyError(err) {
  return (Number(err?.errcode) & 0xff) === 5 || /database is locked|SQLITE_BUSY/i.test(String(err?.message ?? ''));
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// SQLite waits `busy_timeout` on an ordinary lock, but answers BUSY at once while another
// process is switching the journal mode or recovering the WAL. Retry those inside the same window.
function retryBusyWithTimeout(fn, busyMs) {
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

function requireText(value, name) {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`Invalid admission.${name}: expected non-empty string`);
  return value.trim();
}

// Older schema versions drop these fields on every FSM transition.
function normalizeClaim(input) {
  const claim = schemaClaim(input);
  const retire = input.retire ?? input.retires ?? input.retireTargets;
  for (const key of ['subtract', 'retire', 'bad', 'minTokens', 'mutate', 'allowClone']) {
    const value = key === 'retire' ? retire : input[key];
    if (!(key in claim) && value !== undefined) claim[key] = value;
  }
  return claim;
}

export function openStore(rootDir, { busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS } = {}) {
  fs.mkdirSync(rootDir, { recursive: true });
  const dbPath = path.join(rootDir, 'warp.sqlite');
  const eventsPath = path.join(rootDir, 'events.jsonl');
  const busyMs = Math.max(0, Math.floor(Number(busyTimeoutMs) || 0));
  const db = new DatabaseSync(dbPath);

  const retryBusy = (fn) => retryBusyWithTimeout(fn, busyMs);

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
    CREATE TABLE IF NOT EXISTS probe_rent (
      probe_id TEXT PRIMARY KEY,
      runs INTEGER NOT NULL DEFAULT 0,
      total_ms INTEGER NOT NULL DEFAULT 0,
      catches INTEGER NOT NULL DEFAULT 0,
      unique_kills INTEGER NOT NULL DEFAULT 0,
      consecutive_green_promotes INTEGER NOT NULL DEFAULT 0,
      last_red_at TEXT,
      updated_at TEXT NOT NULL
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
      cleanup_seal TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_admissions_integrated ON admissions(integrated_sha);
    CREATE INDEX IF NOT EXISTS idx_claims_state ON claims(state);
    CREATE INDEX IF NOT EXISTS idx_decisions_status ON decisions(status);

    CREATE TABLE IF NOT EXISTS dispatch_epochs (
      claim_id TEXT NOT NULL,
      role TEXT NOT NULL,
      strategy TEXT NOT NULL,
      epoch INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      milestones_json TEXT NOT NULL DEFAULT '[]',
      last_fingerprint TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (claim_id, role, strategy)
    );
    CREATE TABLE IF NOT EXISTS prober_memo (
      claim_id TEXT NOT NULL,
      base_sha TEXT NOT NULL,
      probes_digest TEXT NOT NULL,
      json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (claim_id, base_sha, probes_digest)
    );
    CREATE TABLE IF NOT EXISTS oracle_telemetry (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      receipts INTEGER NOT NULL DEFAULT 0,
      pass INTEGER NOT NULL DEFAULT 0,
      fail INTEGER NOT NULL DEFAULT 0,
      unknown INTEGER NOT NULL DEFAULT 0,
      probe_ms INTEGER NOT NULL DEFAULT 0,
      admissions INTEGER NOT NULL DEFAULT 0,
      zero_retest INTEGER NOT NULL DEFAULT 0
    );
    CREATE TRIGGER IF NOT EXISTS receipts_minted AFTER INSERT ON receipts BEGIN
      UPDATE oracle_telemetry SET
        receipts = receipts + 1,
        pass = pass + (IFNULL(json_extract(NEW.json, '$.verdict'), '') = 'PASS'),
        fail = fail + (IFNULL(json_extract(NEW.json, '$.verdict'), '') = 'FAIL'),
        unknown = unknown + (IFNULL(json_extract(NEW.json, '$.verdict'), '') = 'UNKNOWN'),
        probe_ms = probe_ms + IFNULL(json_extract(NEW.json, '$.durationMs'), 0)
      WHERE id = 1;
    END;
  `));
  // Oracle telemetry is one row of lifetime counters. It is created once, from whatever an older
  // store still retains; an existing row is only read here, so opening a store stays lock-free.
  if (!db.prepare('SELECT 1 FROM oracle_telemetry WHERE id = 1').get()) {
    retryBusy(() => db.exec(`
      INSERT OR IGNORE INTO oracle_telemetry (id, receipts, pass, fail, unknown, probe_ms, admissions)
      SELECT 1, COUNT(*), COALESCE(SUM(verdict = 'PASS'), 0), COALESCE(SUM(verdict = 'FAIL'), 0), COALESCE(SUM(verdict = 'UNKNOWN'), 0),
             COALESCE(SUM(ms), 0), (SELECT COUNT(*) FROM admissions)
      FROM (SELECT IFNULL(json_extract(json, '$.verdict'), '') AS verdict, json_extract(json, '$.durationMs') AS ms FROM receipts)
    `));
  }

  // Ledger drift from older stores, repaired once under the write lock so racing processes agree.
  // v3.0 declared `tokens INTEGER NOT NULL` (an unmeasured call must be storable as NULL); v3.1 had
  // no `attempt_id` to deduplicate a report on.
  const ledgerDrift = () => {
    const columns = db.prepare('PRAGMA table_info(token_ledger)').all();
    return {
      noCleanupSeal: !db.prepare('PRAGMA table_info(admissions)').all().some(col => col.name === 'cleanup_seal'),
      tokensNotNull: Number(columns.find((col) => col.name === 'tokens')?.notnull) === 1,
      noAttemptId: !columns.some((col) => col.name === 'attempt_id'),
    };
  };
  if (Object.values(ledgerDrift()).some(Boolean)) {
    retryBusy(() => db.exec('BEGIN IMMEDIATE'));
    try {
      const drift = ledgerDrift();
      if (drift.noCleanupSeal) db.exec('ALTER TABLE admissions ADD COLUMN cleanup_seal TEXT');
      if (drift.tokensNotNull) {
        db.exec(`
          ALTER TABLE token_ledger RENAME TO token_ledger_v30;
          CREATE TABLE token_ledger (${TOKEN_LEDGER_COLUMNS}
          );
          INSERT INTO token_ledger (id, claim_id, role, vendor, model, tokens, cache_hit_tokens, duration_ms, recorded_at)
            SELECT id, claim_id, role, vendor, model, tokens, cache_hit_tokens, duration_ms, recorded_at FROM token_ledger_v30;
          DROP TABLE token_ledger_v30;
        `);
      } else if (drift.noAttemptId) {
        db.exec('ALTER TABLE token_ledger ADD COLUMN attempt_id TEXT');
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* nothing left to roll back */ }
      throw err;
    }
  }
  retryBusy(() => db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_token_ledger_attempt ON token_ledger(attempt_id) WHERE attempt_id IS NOT NULL'));

  let txDepth = 0;
  let pendingEvents = []; // appended inside the open transaction; dropped if it rolls back
  let outbox = []; // committed and numbered, not yet written to events.jsonl
  let writes = 0; // by this handle
  let compactDue = false; // set by a promotion and by every COMPACT_EVERY_WRITES-th write
  let receiptSweepDue = false;
  let fullPassDue = false;
  let compactedAt = 0; // value of `writes` at the last pass
  let compacting = false;
  const unreported = { admissions: 0, changes: 0, receipts: 0, proberMemos: 0, witnessFiles: 0 }; // trimmed since the last store.compacted

  // Retention is automatic, so a store that only ever fails (no promotion at all) stays bounded too.
  function noteWrite() {
    if (++writes % COMPACT_EVERY_WRITES === 0) compactDue = fullPassDue = true;
    if ((!compactDue && !receiptSweepDue) || txDepth > 0 || compacting) return;
    if (!fullPassDue && !receiptSweepDue && writes - compactedAt < COMPACT_MIN_WRITES) return; // stays due
    // A promotion or receipt sweep only trims rows. The log line and the WAL checkpoint belong to the
    // periodic pass, unless a blocked checkpoint let the WAL grow far beyond its usual size.
    const options = fullPassDue ? {} : { report: false, walTruncateMinBytes: AUTO_WAL_TRUNCATE_BYTES };
    fullPassDue = false;
    try {
      compact(options);
    } catch {
      compactDue = true; // maintenance must never fail the write that happened to trigger it; a later one retries
    }
  }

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
    if (outer) {
      flushEvents();
      noteWrite();
    }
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
    setMeta('event_seq', seq);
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

  function setMeta(key, value) {
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
  }

  const getWaveEntropyHistory = () => JSON.parse(getMeta('wave_entropy_history', '[]'));
  const getEntropyAnchor = () => JSON.parse(getMeta('entropy_anchor', 'null'));

  function checkEntropyRow(row) {
    if (Buffer.byteLength(JSON.stringify(row)) > 8192) throw new RangeError('Entropy record too large');
    return row;
  }

  function authorizeGrowth(decisionId) {
    const id = typeof decisionId === 'string' ? decisionId.trim() : decisionId;
    const decision = id && getDecision(id);
    if (decision?.status !== 'live' || decision.tier !== 'owner_directive') {
      throw new Error('Growth requires a live owner_directive decision');
    }
    return decision;
  }

  function setEntropyAnchor(sha, { decisionId = null, nonTestTokens = null, growthSinceAnchor = 0 } = {}) {
    return tx(() => {
      const old = getEntropyAnchor();
      // A caller-supplied zero cannot erase debt recorded before the ring rolled over.
      if (old?.nonTestTokens != null) nonTestTokens ??= old.nonTestTokens + old.growthSinceAnchor;
      const increased = old?.nonTestTokens != null && nonTestTokens > old.nonTestTokens;
      if (decisionId || increased || old?.growthSinceAnchor > 0 || growthSinceAnchor > 0) authorizeGrowth(decisionId);
      const anchor = checkEntropyRow({ sha: requireText(sha, 'anchor'), nonTestTokens, growthSinceAnchor: 0, decisionId });
      const history = getWaveEntropyHistory();
      const latest = history.at(-1);
      if (decisionId && latest?.headSha === sha) {
        checkEntropyRow(Object.assign(latest, { decisionId, growthSinceAnchor: 0 }));
        setMeta('wave_entropy_history', JSON.stringify(history));
      }
      setMeta('entropy_anchor', JSON.stringify(anchor));
      return anchor;
    });
  }

  function recordWaveEntropy(entry) {
    return tx(() => {
      const baseSha = entry.baseSha ?? entry.base ?? null;
      const headSha = entry.headSha ?? entry.head ?? entry.sha;
      const anchor = getEntropyAnchor() ?? { sha: baseSha, nonTestTokens: entry.baseNonTestTokens ?? null, growthSinceAnchor: 0 };
      const measured = entry.nonTestTokens != null && anchor.nonTestTokens != null
        ? entry.nonTestTokens - anchor.nonTestTokens - anchor.growthSinceAnchor : null;
      const netSrcTokens = entry.netNonTestTokens ?? entry.netSrcTokens ?? entry.nonTestDelta ?? measured ?? 0;
      const netTestTokens = entry.netTestTokens ?? 0;
      if (![netSrcTokens, netTestTokens].every(Number.isSafeInteger) || (measured != null && measured !== netSrcTokens)) {
        throw new TypeError('Invalid entropy delta');
      }
      const growth = anchor.growthSinceAnchor + netSrcTokens;
      if (!Number.isSafeInteger(growth)) throw new RangeError('Entropy counter overflow');
      const decisionId = entry.decisionId ?? null;
      if (decisionId != null) authorizeGrowth(decisionId);
      const advance = headSha && (growth <= 0 || decisionId);
      const next = advance ? {
        sha: headSha, growthSinceAnchor: 0, decisionId,
        nonTestTokens: entry.nonTestTokens ?? (anchor.nonTestTokens == null ? null : anchor.nonTestTokens + growth),
      } : { ...anchor, growthSinceAnchor: growth };
      setMeta('entropy_anchor', JSON.stringify(checkEntropyRow(next)));
      const history = getWaveEntropyHistory().slice(-31);
      const files = entry.dualTrackFiles ?? entry.hotFiles ?? entry.additiveFiles ?? [];
      const highlighted = files.slice(0, 32).map(f => typeof f === 'string' ? f : f.file);
      history.push(checkEntropyRow({
        baseSha, headSha, netSrcTokens, netTestTokens, growthSinceAnchor: next.growthSinceAnchor,
        dualTrackFiles: highlighted.filter(f => typeof f === 'string' && Buffer.byteLength(f) <= 200),
        regexDelta: entry.regexDelta ?? entry.regexes ?? 0, decisionId,
      }));
      setMeta('wave_entropy_history', JSON.stringify(history));
      return history;
    });
  }

  // Active work never ages out. Keep only recent settlement receipts and a rolling
  // digest of all resolutions. Refuse overflow instead of evicting an open finding.
  const findings = () => JSON.parse(getMeta('audit_findings', '{"active":[],"verified":[],"digest":null}'));
  function listAuditFindings({ status } = {}) {
    const { active, verified } = findings();
    return [...active, ...verified].filter(row => !status || row.status === status);
  }

  function upsertAuditFinding(input) {
    return tx(() => {
      const data = findings();
      const id = requireText(input.id, 'finding');
      const previous = data.active.find(row => row.id === id);
      const claimId = input.claimId ?? previous?.claimId ?? null;
      const status = input.status ?? (claimId ? 'CLAIMED' : 'OPEN');
      if (status !== (claimId ? 'CLAIMED' : 'OPEN') || (previous?.claimId && claimId !== previous.claimId)
          || data.verified.some(row => row.id === id)) throw new Error('Invalid finding transition');
      const row = { ...previous, ...input, id, status, claimId };
      if (Buffer.byteLength(JSON.stringify(row)) > 4096 || (!previous && data.active.length >= 256)) {
        throw new RangeError('Audit finding capacity exceeded');
      }
      if (previous) Object.assign(previous, row);
      else data.active.push(row);
      setMeta('audit_findings', JSON.stringify(data));
      return row;
    });
  }

  function settleAuditFinding(id, { claimId, verifiedSha = getFrontier().verifiedHead } = {}) {
    return tx(() => {
      const data = findings();
      const row = data.active.find(item => item.id === id);
      if (row?.status !== 'CLAIMED' || (claimId && claimId !== row.claimId)) throw new Error('Expected a claimed audit finding');
      const receipt = checkEntropyRow({ id, claimId: row.claimId, status: 'VERIFIED', verifiedSha });
      data.active.splice(data.active.indexOf(row), 1);
      data.verified = [...data.verified.slice(-15), receipt];
      data.digest = sha256([data.digest, row, receipt]);
      setMeta('audit_findings', JSON.stringify(data));
      return receipt;
    });
  }

  function setMetaCas(key, nextVal, expectedVal) {
    return tx(() => {
      const cur = getMeta(key, null);
      if (expectedVal !== undefined && cur !== expectedVal) {
        throw new Error(`CAS mismatch on ${key}: expected ${expectedVal}, actual ${cur}`);
      }
      setMeta(key, nextVal);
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

  // One-shot handoff from a full train certification to its verified-head CAS on
  // this handle. No setup or receipt from here is reused by a later certification.
  let certification = null;
  const definitions = probes => canonicalJson(Object.fromEntries(probes.map(p => [p.id, p])));
  function beginCertification(sha) {
    const current = { sha, rows: [] };
    certification = current;
    return rows => {
      current.rows = rows.map(({ claim, probes }) => ({
        id: claim.id, definition: canonicalJson(claim), probes: definitions(probes),
      }));
    };
  }

  function setVerifiedHead(sha, expected) {
    const certified = certification;
    certification = null;
    return tx(() => {
      const head = setMetaCas('verified_head', sha, expected);
      setMeta('settled_admission_seq', settledSeq());
      // The tip trial already observed these collateral claims. Settle only unchanged
      // obligations here. Prefix trials and edits still go through provisional settlement.
      if (certified?.rows.length && certified.sha === sha && getFrontier().candidateHead === sha) {
        const pending = new Set(listAdmissions({ unpromotedOnly: true }).map(row => row.claimId));
        for (const { id, definition, probes } of certified.rows) {
          const claim = getClaim(id);
          if (pending.has(id) || canonicalJson(claim) !== definition) continue;
          // Cleanup can land only through the train's sealed admission.
          if (claim.subtract || claim.consolidate || claim.retire?.length) continue;
          if (definitions(claim.requiredProbeIds.map(getProbe).filter(Boolean)) !== probes) continue;
          transitionClaim(claim.id, claim.state === 'MOOT' ? 'MOOT' : 'LANDED', { provisionalAt: null });
        }
      }
      compactDue = true;
      return head;
    });
  }

  function getPolicyState() {
    return { policyRevision: Number(getMeta('policy_revision', 0)), northStarDirty: getMeta('north_star_dirty', '0') === '1' };
  }

  /** Call once NORTH_STAR.md is rendered from revision `rev`; a decision put since then keeps it dirty. */
  function markNorthStarClean(rev) {
    return tx(() => {
      if (Number(rev) !== getPolicyState().policyRevision) return false;
      setMeta('north_star_dirty', '0');
      return true;
    });
  }

  // A standing claim whose every goal decision is superseded serves nothing that is still wanted.
  function retireOrphanedClaims(decisionId) {
    const linked = db.prepare(`
      SELECT json FROM claims
      WHERE state IN (${marks(STANDING_STATES)})
        AND EXISTS (SELECT 1 FROM json_each(claims.json, '$.goalDecisionIds') WHERE value = ?)
      ORDER BY rowid ASC
    `).all(...STANDING_STATES, decisionId).map(parseRow);
    for (const claim of linked) {
      if (!claim.goalDecisionIds.every((id) => getDecision(id)?.status === 'superseded')) continue;
      transitionClaim(claim.id, 'RETIRED', {}, { spendBudget: false, cause: 'decision-superseded' });
    }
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
      // A card that is put again keeps its place in the (createdAt, id) order packs are rendered in.
      if (existing && input.createdAt == null) d.createdAt = existing.createdAt;
      const superseded = [];
      const prev = d.supersedes ? getDecision(d.supersedes) : null;
      if (prev) {
        if (PROTECTED_TIERS.has(prev.tier) && caller !== 'owner') {
          throw new Error(`Authority violation: ${caller} cannot supersede ${prev.tier} decision ${prev.id}`);
        }
        if (prev.status !== 'superseded') {
          db.prepare('UPDATE decisions SET status = ?, json = ? WHERE id = ?').run('superseded', JSON.stringify({ ...prev, status: 'superseded' }), prev.id);
          superseded.push(prev.id);
        }
      }
      // Putting the same card twice is not a policy change: no revision, no event, nothing to re-render.
      if (existing && superseded.length === 0 && canonicalJson(existing) === canonicalJson(d)) return existing;
      db.prepare(`
        INSERT INTO decisions (id, kind, tier, status, supersedes, json)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, tier=excluded.tier, status=excluded.status, supersedes=excluded.supersedes, json=excluded.json
      `).run(d.id, d.kind, d.tier, d.status, d.supersedes, JSON.stringify(d));
      if (d.status === 'superseded' && existing && existing.status !== 'superseded') superseded.push(d.id);
      for (const id of superseded) retireOrphanedClaims(id);
      // The revision and the dirty flag commit with the card, so a reader can tell a stale NORTH_STAR.md.
      const policyRevision = getPolicyState().policyRevision + 1;
      setMeta('policy_revision', policyRevision);
      setMeta('north_star_dirty', '1');
      appendEvent('decision.put', { id: d.id, tier: d.tier, status: d.status, caller, policyRevision });
      return d;
    });
  }

  function getDecision(id) {
    const row = db.prepare('SELECT json FROM decisions WHERE id = ?').get(id);
    return row ? JSON.parse(row.json) : null;
  }

  // Filters run in SQL on indexed columns, so a selective query never parses the rows it rejects.
  function selectJson(table, filters) {
    const where = [];
    const args = [];
    for (const [column, value] of Object.entries(filters)) {
      if (value === undefined || value === null || value === '') continue;
      const list = Array.isArray(value) ? value : [value];
      where.push(`${column} IN (${marks(list)})`);
      args.push(...list);
    }
    return db.prepare(`SELECT json FROM ${table}${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY rowid ASC`)
      .all(...args).map(parseRow);
  }

  function listDecisions({ status, statuses, kind, tier, scope } = {}) {
    return selectJson('decisions', { status: statuses ?? status, kind, tier })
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

  // The oracle of a probe: what it runs and what it reads. Tier and flakiness are bookkeeping.
  const ORACLE_FIELDS = ['command', 'cwd', 'reads', 'pinnedOracleSha', 'pinnedPaths', 'ratchet', 'holdout', 'surface', 'twinCassette'];
  const oracleOf = (p) => canonicalJson(Object.fromEntries(ORACLE_FIELDS.map((k) => [k, p?.[k] ?? null])));
  const probeOf = (input) => {
    const nextInput = typeof input?.ratchet === 'number' && Number.isFinite(input.ratchet)
      ? { ...input, ratchet: { direction: 'down', target: input.ratchet } }
      : input;
    return normalizeProbe(nextInput);
  };

  /** Is `probeId` the oracle of a settled claim (LANDED/MOOT, PROVEN on request) or a live decision? */
  function isProbeBound(probeId, { includeProven = false } = {}) {
    const states = includeProven ? [...STANDING_STATES] : ['LANDED', 'MOOT'];
    const claimIds = db.prepare(`SELECT id FROM claims WHERE state IN (${marks(states)})
      AND EXISTS (SELECT 1 FROM json_each(claims.json, '$.requiredProbeIds') WHERE value = ?) ORDER BY rowid ASC`)
      .all(...states, probeId).map((r) => r.id);
    const decisionIds = db.prepare(`SELECT id FROM decisions WHERE status = 'live'
      AND EXISTS (SELECT 1 FROM json_each(decisions.json, '$.probeIds') WHERE value = ?) ORDER BY rowid ASC`)
      .all(probeId).map((r) => r.id);
    return { bound: claimIds.length > 0 || decisionIds.length > 0, claimIds, decisionIds };
  }

  /** A bound probe is append-only: its oracle changes only through `supersedeProbe` (or `allowSupersede`). */
  function putProbe(input, { allowSupersede = false } = {}) {
    const hasExplicitTier = input?.tier != null;
    const p = probeOf(input);
    return tx(() => {
      const existing = getProbe(p.id);
      if (existing && !allowSupersede && oracleOf(existing) !== oracleOf(p) && isProbeBound(p.id).bound) {
        throw new Error('probe-immutable: probe ' + p.id + ' is bound and cannot be rewritten in place; use --supersedes');
      }
      if (existing?.readsUnsound && canonicalJson(existing.reads) === canonicalJson(p.reads)) p.readsUnsound = true;
      // Registration without an explicit tier must not undo a concurrent demotion or late red,
      // and re-registering a superseded probe must never clear supersededBy or reactivate it.
      const row = db.prepare(`
        INSERT INTO probes (id, surface, holdout, flaky, json) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET surface=excluded.surface, holdout=excluded.holdout, flaky=excluded.flaky,
          json=CASE
            WHEN json_extract(probes.json, '$.supersededBy') IS NOT NULL AND json_extract(excluded.json, '$.supersededBy') IS NULL
              THEN json_set(excluded.json, '$.supersededBy', json_extract(probes.json, '$.supersededBy'), '$.tier', 'demoted')
            WHEN ? = 0 AND json_extract(probes.json, '$.tier') IS NOT NULL
              THEN json_set(excluded.json, '$.tier', json_extract(probes.json, '$.tier'))
            ELSE excluded.json
          END
        RETURNING json
      `).get(p.id, p.surface, p.holdout ? 1 : 0, p.flaky ? 1 : 0, JSON.stringify(p), hasExplicitTier ? 1 : 0);
      noteWrite();
      return parseRow(row);
    });
  }

  // Rewrites the probe list of every live decision; the cards change, so NORTH_STAR.md is stale.
  function rewriteDecisionProbes(map, cause) {
    const updated = [];
    for (const d of listDecisions({ statuses: ['live'] })) {
      const probeIds = [...new Set(d.probeIds.flatMap(map))];
      if (canonicalJson(probeIds) === canonicalJson(d.probeIds)) continue;
      db.prepare('UPDATE decisions SET json = ? WHERE id = ?').run(JSON.stringify({ ...d, probeIds }), d.id);
      updated.push(d.id);
    }
    if (updated.length) {
      const policyRevision = getPolicyState().policyRevision + 1;
      setMeta('policy_revision', policyRevision);
      setMeta('north_star_dirty', '1');
      appendEvent('decision.probes_rewritten', { decisionIds: updated, cause, policyRevision });
    }
    return updated;
  }

  /** Replace bound probe `oldId` by a new one: live decisions and unsettled claims follow, the old one is demoted. */
  function supersedeProbe({ oldId, newProbe, wordId = null }) {
    return tx(() => {
      const oldProbe = getProbe(oldId);
      if (!oldProbe) throw new Error(`Unknown probe: ${oldId}`);
      const next = probeOf({ ...newProbe, supersedes: oldId });
      if (next.id === oldId) throw new Error(`supersedeProbe: ${oldId} cannot supersede itself`);
      const stored = putProbe(next, { allowSupersede: true });
      const swap = (id) => (id === oldId ? [stored.id] : [id]);
      const updatedDecisionIds = rewriteDecisionProbes(swap, `probe-superseded:${oldId}`);
      for (const c of listClaims().filter((cl) => !SETTLED_CLAIM_STATES.has(cl.state) || Boolean(cl.provisionalAt))) {
        if (c.requiredProbeIds.includes(oldId)) putClaim({ ...c, requiredProbeIds: [...new Set(c.requiredProbeIds.flatMap(swap))] });
      }
      putProbe({ ...oldProbe, tier: 'demoted', supersededBy: stored.id }, { allowSupersede: true });
      appendEvent('probe.superseded', { oldId, newId: stored.id, wordId, decisionIds: updatedDecisionIds });
      return { oldProbe, newProbe: stored, updatedDecisionIds };
    });
  }

  const probeWatermarks = () => JSON.parse(getMeta('probe_watermarks', '{}'));
  function getProbeWatermark(probeId) {
    const v = probeWatermarks()[probeId];
    return typeof v === 'number' ? v : null;
  }
  function setProbeWatermark(probeId, value) {
    const v = Number(value);
    if (!Number.isFinite(v)) throw new RangeError(`Probe watermark must be a finite number: ${value}`);
    return tx(() => {
      setMeta('probe_watermarks', JSON.stringify({ ...probeWatermarks(), [requireText(probeId, 'probeId')]: v }));
      return v;
    });
  }

  /** Retire claims (exact ids or `prefix*`) whether or not a goal holds them, and unbind and demote probes. */
  function retireClaimsAndProbes({ id, wordId = null, claimIds = [], probeIds = [], files = [], sealed = false } = {}) {
    return tx(() => {
      const match = (cid) => claimIds.some((pat) => (pat.endsWith('*') ? cid.startsWith(pat.slice(0, -1)) : cid === pat));
      const matched = listClaims().filter((c) => match(c.id));
      for (const c of matched) {
        if (c.state !== 'RETIRED') transitionClaim(c.id, 'RETIRED', {}, { caller: 'owner', spendBudget: false, cause: 'retired' });
      }
      const drop = new Set(probeIds);
      rewriteDecisionProbes((pid) => (drop.has(pid) ? [] : [pid]), 'probe-retired');
      for (const pid of drop) if (getProbe(pid)) setProbeTier.run('demoted', pid);
      const record = { id: id || 'RET-' + Date.now(), wordId, claimIds: matched.map((c) => c.id), probeIds: [...probeIds], files: [...files], sealed: Boolean(sealed), createdAt: new Date().toISOString() };
      setMeta('sealed_retirements', JSON.stringify([...listRetirements(), record]));
      appendEvent('retirement.recorded', { id: record.id, wordId, claimIds: record.claimIds, probeIds: record.probeIds });
      return record;
    });
  }
  const listRetirements = () => JSON.parse(getMeta('sealed_retirements', '[]'));

  function getProbe(id) {
    const row = db.prepare('SELECT json FROM probes WHERE id = ?').get(id);
    return row ? JSON.parse(row.json) : null;
  }

  function listProbes({ includeHoldout = true, includeFlaky = false } = {}) {
    return db.prepare('SELECT json FROM probes ORDER BY rowid ASC').all()
      .map((r) => JSON.parse(r.json))
      .filter((p) => (includeHoldout || !p.holdout) && (includeFlaky || !p.flaky));
  }

  const upsertRent = db.prepare(`
    INSERT INTO probe_rent (probe_id, runs, total_ms, catches, unique_kills,
      consecutive_green_promotes, last_red_at, updated_at)
    VALUES (?, ?, ?, ?, coalesce(?, 0), ?, ?, ?)
    ON CONFLICT(probe_id) DO UPDATE SET
      runs = runs + excluded.runs,
      total_ms = total_ms + excluded.total_ms,
      catches = catches + excluded.catches,
      unique_kills = coalesce(?, unique_kills),
      consecutive_green_promotes = CASE WHEN excluded.catches THEN 0
        ELSE consecutive_green_promotes + excluded.consecutive_green_promotes END,
      last_red_at = coalesce(excluded.last_red_at, last_red_at),
      updated_at = excluded.updated_at
  `);
  const setProbeTier = db.prepare("UPDATE probes SET json = json_set(json, '$.tier', ?) WHERE id = ?");

  function recordProbeRent({ probeId, durationMs = 0, caught = false, uniqueKills = null, promotedGreen = false }) {
    return tx(() => {
      const now = new Date().toISOString();
      const kills = typeof uniqueKills === 'number' ? uniqueKills : null;
      // A promotion credits a streak without counting the underlying observation twice.
      upsertRent.run(probeId, Number(durationMs >= 0 && !promotedGreen), Math.max(0, Math.round(durationMs)),
        Number(caught), kills, Number(promotedGreen && !caught), caught ? now : null, now, kills);
      const probeRow = getProbe(probeId);
      if (caught && probeRow?.tier === 'demoted' && !probeRow.supersededBy) setProbeTier.run('active', probeId);
      return getProbeRent(probeId);
    });
  }

  function getProbeRent(probeId) {
    return db.prepare('SELECT * FROM probe_rent WHERE probe_id = ?').get(probeId) ?? null;
  }

  function listProbeRents() {
    return db.prepare('SELECT * FROM probe_rent ORDER BY probe_id').all();
  }

  function demoteZeroRentProbes({ minGreenPromotes = 5, dryRun = false } = {}) {
    const select = () => {
      const bound = new Set(listDecisions({ statuses: ['live'] }).flatMap(d => d.probeIds));
      const rents = new Map(listProbeRents().map(r => [r.probe_id, r]));
      return listProbes().filter(p => {
        const r = rents.get(p.id);
        return (p.tier ?? 'active') === 'active' && !bound.has(p.id) &&
          r?.catches === 0 && r.unique_kills === 0 && r.consecutive_green_promotes >= minGreenPromotes;
      }).map(p => p.id);
    };
    if (dryRun) return { demotedProbeIds: [], candidates: select() };
    return tx(() => {
      const candidates = select();
      for (const probeId of candidates) {
        setProbeTier.run('demoted', probeId);
        appendEvent('probe.demoted', { probeId });
      }
      return { demotedProbeIds: [...candidates], candidates };
    });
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

  function markProbeReadsUnsound(probeId, detail = {}) {
    return tx(() => {
      const p = getProbe(probeId);
      if (!p) return null;
      const updated = { ...p, readsUnsound: true };
      db.prepare('UPDATE probes SET json = ? WHERE id = ?').run(JSON.stringify(updated), probeId);
      appendEvent('probe.reads_underdeclared', { probeId, ...detail });
      return updated;
    });
  }

  /**
   * Registering a claim is idempotent and never rewinds one: putting what is already stored writes
   * nothing, and taking a LANDED, QUARANTINE or RETIRED claim back to work needs `allowAmend`.
   */
  function putClaim(input, { allowAmend = false } = {}) {
    const c = normalizeClaim(input);
    // The checks and the write are one unit, so a concurrent writer cannot slip between them.
    return tx(() => {
      const existing = getClaim(c.id);
      if (existing) {
        if (input.createdAt == null) c.createdAt = existing.createdAt;
        if (canonicalJson(normalizeClaim(existing)) === canonicalJson(c)) return existing;
        if (c.repairBudgetRemaining > existing.repairBudgetRemaining) {
          throw new Error(`Monotonic budget violation on ${c.id}: cannot replenish repairBudgetRemaining (${existing.repairBudgetRemaining} -> ${c.repairBudgetRemaining})`);
        }
      }
      const rewind = Boolean(existing) && REWIND_GUARDED.has(existing.state) && REWIND_TARGETS.has(c.state);
      if (rewind && !allowAmend) {
        throw new Error(`Cannot rewind terminal claim ${c.id} from ${existing.state} to ${c.state} without allowAmend`);
      }
      db.prepare(`
        INSERT INTO claims (id, state, cluster, repair_budget, tokens_used, handoffs_used, json)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET state=excluded.state, cluster=excluded.cluster, repair_budget=excluded.repair_budget, tokens_used=excluded.tokens_used, handoffs_used=excluded.handoffs_used, json=excluded.json
      `).run(c.id, c.state, c.rootCauseCluster, c.repairBudgetRemaining, c.tokensUsed, c.handoffsUsed, JSON.stringify(c));
      if (existing && allowAmend) appendEvent('claim.amended', { id: c.id, fromState: existing.state, toState: c.state });
      // Reopened work is new work: a breaker tripped by the claim's old form must not hold it back.
      if (rewind) advanceDispatchEpoch({ claimId: c.id, reason: 'amend' });
      return c;
    });
  }

  function getClaim(id) {
    const row = db.prepare('SELECT json FROM claims WHERE id = ?').get(id);
    return row ? JSON.parse(row.json) : null;
  }

  function listClaims({ state, states, cluster } = {}) {
    return selectJson('claims', { state: states ?? state, cluster });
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
      // RETIRED absorbs: a kernel verdict that arrives late (its change is promoted, or evicted) is
      // about a goal nobody holds any more, and must neither fail that promotion nor revive the claim.
      if (cur.state === 'RETIRED' && nextState !== 'RETIRED' && caller !== 'owner') return cur;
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
      // An owner who sends an isolated claim back to work also lifts the breaker its old attempts tripped.
      if (caller === 'owner' && REWIND_GUARDED.has(cur.state) && REWIND_TARGETS.has(nextState)) advanceDispatchEpoch({ claimId: id, reason: 'owner' });
      return updated;
    });
  }

  function putChange(input) {
    const ch = normalizeChange(input);
    db.prepare('INSERT INTO changes (id, claim_id, head_commit, json) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET head_commit=excluded.head_commit, json=excluded.json')
      .run(ch.id, ch.claimId, ch.headCommit, JSON.stringify(ch));
    noteWrite();
    return ch;
  }

  function getChange(id) {
    const row = db.prepare('SELECT json FROM changes WHERE id = ?').get(id);
    return row ? JSON.parse(row.json) : null;
  }

  function listChangesForClaim(claimId) {
    return db.prepare('SELECT json FROM changes WHERE claim_id = ? ORDER BY rowid ASC').all(claimId).map((r) => JSON.parse(r.json));
  }

  const putReceipt = db.prepare('INSERT INTO receipts (id, evidence_key, commit_sha, probe_id, passed, json) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET passed=excluded.passed, json=excluded.json');
  function mintAndStoreReceipt(input) {
    const r = normalizeReceipt(input, KERNEL_MINT);
    const { lastInsertRowid } = putReceipt.run(r.id, r.evidenceKey, r.commitSha, r.probeId, r.passed ? 1 : 0, JSON.stringify(r));
    // Short-lived handles (one CLI call each) never reach the per-handle write count: go by row id too.
    if (Number(lastInsertRowid) % RECEIPT_SWEEP_INTERVAL === 0) receiptSweepDue = true;
    if (Number(lastInsertRowid) % COMPACT_EVERY_WRITES === 0) compactDue = fullPassDue = true;
    noteWrite();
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
      ...(row.cleanup_seal && { cleanupSeal: row.cleanup_seal }),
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
      ...(input.cleanupSeal && { cleanupSeal: input.cleanupSeal }),
    };
    const res = db.prepare(`
      INSERT INTO admissions (change_id, claim_id, base_sha, parent_sha, integrated_sha, tree_sha, cleanup_seal, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(a.changeId, a.claimId, a.baseSha, a.parentSha, a.integratedSha, a.treeSha, a.cleanupSeal ?? null, new Date().toISOString());
    return { seq: Number(res.lastInsertRowid), ...a };
  }

  /** Call inside the transaction that moves `candidate_head`, so the journal and the head agree. */
  function recordAdmission(input) {
    return tx(() => {
      const admission = insertAdmission(input);
      db.prepare('UPDATE oracle_telemetry SET admissions = admissions + 1 WHERE id = 1').run();
      appendEvent('admission.recorded', admission);
      return admission;
    });
  }

  /** An admission the train landed on the OCC fast path: merged and admitted without re-running a probe. */
  function recordZeroRetest() {
    db.prepare('UPDATE oracle_telemetry SET zero_retest = zero_retest + 1 WHERE id = 1').run();
  }

  function promotedSeq(verifiedHead) {
    if (!verifiedHead) return 0;
    const row = db.prepare('SELECT MAX(seq) AS seq FROM admissions WHERE integrated_sha = ?').get(verifiedHead);
    return row?.seq ? Number(row.seq) : 0;
  }

  // Every admission at or below this seq is behind the verified head. The persisted watermark keeps
  // that true when the journal row the verified head was inferred from is gone (compacted away, or
  // the head was published without one): an old admission must never come back as unpromoted.
  function settledSeq() {
    return Math.max(promotedSeq(getMeta('verified_head', null)), Number(getMeta('settled_admission_seq', 0)) || 0);
  }

  /** `unpromotedOnly`: the admissions after the one that produced the verified head (all, if none did). */
  function listAdmissions({ afterSeq = 0, unpromotedOnly = false } = {}) {
    const floor = Math.max(Number(afterSeq) || 0, unpromotedOnly ? settledSeq() : 0);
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
      setMeta('settled_admission_seq', settledSeq()); // the verified head may now be one of the survivors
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
    noteWrite();
    return res.changes > 0;
  }

  function reapExpiredLeases(nowMs = Date.now()) {
    const res = db.prepare("UPDATE leases SET expires_at = 0, worker_id = '' WHERE expires_at > 0 AND expires_at <= ?").run(nowMs);
    noteWrite();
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

  // ---- Dispatch epochs: a persistent circuit breaker. A (claim, role, strategy) slot buys at most ----
  // ---- `maxAttempts` dispatches per epoch, however often the process restarts, and only progress ----
  // ---- opens a new epoch. The claim's epoch and the milestones behind it live on the CLAIM_SLOT row. ----

  function epochRow(claimId, role, strategy) {
    return db.prepare('SELECT epoch, attempts, milestones_json FROM dispatch_epochs WHERE claim_id = ? AND role = ? AND strategy = ?')
      .get(claimId, role, strategy);
  }

  function saveEpochRow(claimId, role, strategy, { epoch, attempts = 0, milestones = [], fingerprint = null }) {
    db.prepare(`
      INSERT INTO dispatch_epochs (claim_id, role, strategy, epoch, attempts, milestones_json, last_fingerprint, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(claim_id, role, strategy) DO UPDATE SET epoch=excluded.epoch, attempts=excluded.attempts,
        milestones_json=excluded.milestones_json, last_fingerprint=excluded.last_fingerprint, updated_at=excluded.updated_at
    `).run(claimId, role, strategy, epoch, attempts, JSON.stringify(milestones), fingerprint, new Date().toISOString());
  }

  /** Check and take in one step. `fingerprint` (what the dispatch was built from) is kept for diagnosis only. */
  function claimDispatchSlot({ claimId, role, strategy, fingerprint = null, maxAttempts = 1 }) {
    return tx(() => {
      const epoch = Number(epochRow(claimId, CLAIM_SLOT, CLAIM_SLOT)?.epoch ?? 0);
      const slot = epochRow(claimId, role, strategy);
      // Attempts counted in an earlier epoch are history, not a debt.
      const used = slot && Number(slot.epoch) === epoch ? Number(slot.attempts) : 0;
      if (used >= maxAttempts) return { allowed: false, epoch, attempts: used, reason: 'epoch-exhausted' };
      saveEpochRow(claimId, role, strategy, { epoch, attempts: used + 1, fingerprint });
      return { allowed: true, epoch, attempts: used + 1 };
    });
  }

  /**
   * A milestone opens a new epoch the first time it is reached and never again, so a claim that
   * alternates between two states (A, B, A, ...) stops earning attempts. `milestone: null` is the
   * explicit reset (a changed requirement or probe, an owner retry, a recovered adapter): it always
   * advances and forgets the milestones.
   */
  function advanceDispatchEpoch({ claimId, milestone = null, reason = 'progress' }) {
    return tx(() => {
      const row = epochRow(claimId, CLAIM_SLOT, CLAIM_SLOT);
      const epoch = Number(row?.epoch ?? 0);
      const seen = row ? JSON.parse(row.milestones_json) : [];
      const key = milestone === null ? null : String(milestone);
      if (key !== null && seen.includes(key)) return { advanced: false, epoch, reason: 'milestone-seen' };
      saveEpochRow(claimId, CLAIM_SLOT, CLAIM_SLOT, { epoch: epoch + 1, milestones: key === null ? [] : [...seen, key].slice(-MAX_MILESTONES) });
      appendEvent('dispatch.epoch_advanced', { claimId, epoch: epoch + 1, milestone: key, reason });
      return { advanced: true, epoch: epoch + 1 };
    });
  }

  /** What a blind prober answered for exactly these inputs; the same question is not bought twice. */
  function getProberCache({ claimId, baseSha, probesDigest }) {
    const row = db.prepare('SELECT json FROM prober_memo WHERE claim_id = ? AND base_sha = ? AND probes_digest = ?').get(claimId, baseSha, probesDigest);
    return row ? JSON.parse(row.json) : null;
  }

  function putProberCache({ claimId, baseSha, probesDigest, result }) {
    db.prepare(`
      INSERT INTO prober_memo (claim_id, base_sha, probes_digest, json, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(claim_id, base_sha, probes_digest) DO UPDATE SET json=excluded.json, updated_at=excluded.updated_at
    `).run(claimId, baseSha, probesDigest, JSON.stringify(result ?? null), new Date().toISOString());
    noteWrite();
    return result ?? null;
  }

  /**
   * `tokens: null` records an agent call whose usage was not measured; it is never estimated.
   * `attemptId` makes the call one ledger row: a placeholder written before the dispatch is filled
   * in by the report that follows, and a report that arrives twice counts once.
   */
  function recordTokenUsage({ claimId = null, role, vendor, model, tokens = null, cacheHitTokens = 0, durationMs = 0, attemptId = null }) {
    const whole = (n) => (Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0);
    const measured = typeof tokens === 'number' && Number.isFinite(tokens) ? Math.max(0, Math.floor(tokens)) : null;
    return tx(() => {
      const prior = attemptId ? db.prepare('SELECT id, tokens FROM token_ledger WHERE attempt_id = ?').get(attemptId) : null;
      if (prior && (prior.tokens !== null || measured === null)) return { deduped: true };
      if (prior) {
        db.prepare('UPDATE token_ledger SET vendor=?, model=?, tokens=?, cache_hit_tokens=?, duration_ms=? WHERE id=?')
          .run(vendor, model, measured, whole(cacheHitTokens), whole(durationMs), prior.id);
      } else {
        db.prepare(`
          INSERT INTO token_ledger (claim_id, role, vendor, model, tokens, cache_hit_tokens, duration_ms, recorded_at, attempt_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(claimId, role, vendor, model, measured, whole(cacheHitTokens), whole(durationMs), new Date().toISOString(), attemptId);
      }
      const c = claimId ? getClaim(claimId) : null;
      if (c) {
        // The handoff was counted with the placeholder; only the tokens are new.
        const updated = { ...c, tokensUsed: c.tokensUsed + (measured ?? 0), handoffsUsed: c.handoffsUsed + (prior ? 0 : 1) };
        db.prepare('UPDATE claims SET tokens_used=?, handoffs_used=?, json=? WHERE id=?')
          .run(updated.tokensUsed, updated.handoffsUsed, JSON.stringify(updated), claimId);
      }
      return { deduped: false };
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
    const byState = Object.fromEntries(db.prepare('SELECT state, COUNT(*) AS n FROM claims GROUP BY state').all().map((r) => [r.state, Number(r.n)]));
    // Verified means on the verified head. PROVEN is only admitted to the candidate head.
    const landed = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(handoffs_used), 0) AS handoffs FROM claims WHERE state = 'LANDED'").get();
    const landedCount = Number(landed.n);
    const tokRow = db.prepare(`
      SELECT COALESCE(SUM(tokens),0) AS totalTokens,
             COALESCE(SUM(CASE WHEN tokens IS NOT NULL THEN cache_hit_tokens ELSE 0 END),0) AS cacheTokens,
             COUNT(*) AS calls,
             COALESCE(SUM(CASE WHEN tokens IS NULL THEN 1 ELSE 0 END),0) AS unmeasured,
             COUNT(DISTINCT CASE WHEN tokens IS NOT NULL THEN claim_id END) AS measuredClaims
      FROM token_ledger
    `).get();
    const savRow = db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(estimated_tokens_saved),0) AS tokensSaved FROM savings_ledger').get();
    const chalRows = db.prepare('SELECT disposition, COUNT(*) AS cnt FROM challenges GROUP BY disposition').all();
    const challengeStats = Object.fromEntries(chalRows.map((r) => [r.disposition, Number(r.cnt)]));
    const totalTokens = Number(tokRow.totalTokens);
    const cacheTokens = Number(tokRow.cacheTokens);
    const agentCalls = Number(tokRow.calls);
    const unmeasuredCalls = Number(tokRow.unmeasured);
    const measuredCalls = agentCalls - unmeasuredCalls;
    const measuredClaims = Number(tokRow.measuredClaims);
    return {
      frontier: getFrontier(),
      ...getPolicyState(),
      totalClaims: Object.values(byState).reduce((sum, n) => sum + n, 0),
      byState,
      verifiedCount: landedCount,
      provenCount: byState.PROVEN ?? 0,
      contestedCount: byState.CONTESTED ?? 0,
      quarantinedCount: byState.QUARANTINE ?? 0,
      mootCount: byState.MOOT ?? 0,
      retiredCount: byState.RETIRED ?? 0,
      agentCalls,
      measuredCalls,
      unmeasuredCalls,
      measuredAgentCalls: measuredCalls,
      unmeasuredAgentCalls: unmeasuredCalls,
      totalTokens,
      // `totalTokens` only sums what was measured, so the honest per-claim cost divides by the claims
      // that were measured; there is no such number while nothing was.
      tokensPerMeasuredClaim: measuredCalls > 0 && measuredClaims > 0 ? Math.round(totalTokens / measuredClaims) : null,
      tokensPerVerifiedClaim: landedCount > 0 ? Math.round(totalTokens / landedCount) : 0,
      avgHandoffsPerVerifiedClaim: landedCount > 0 ? Number((Number(landed.handoffs) / landedCount).toFixed(2)) : 0,
      promptCacheHitRate: totalTokens > 0 ? Number((cacheTokens / totalTokens).toFixed(3)) : 0,
      duplicateWorkSavedCount: Number(savRow.count),
      estimatedTokensSaved: Number(savRow.tokensSaved),
      nitpickNotesIgnored: challengeStats.NOTE ?? 0,
      blockingChallengesProven: challengeStats.BLOCK ?? 0,
      contestedChallenges: challengeStats.CONTESTED ?? 0,
      TERMINAL_OR_ISOLATED: [...TERMINAL_OR_ISOLATED],
    };
  }

  /**
   * Quantity 1, verification throughput. Lifetime counters: a trigger counts each receipt in the
   * statement that mints it and `recordAdmission` each admission in its transaction, so retention
   * (a few receipts per probe) never erases what the oracle did. A survivor that a promotion
   * re-journals is not a new admission. Only the median is read from the receipts still retained.
   */
  function oracleMetrics() {
    const t = db.prepare('SELECT * FROM oracle_telemetry WHERE id = 1').get() ?? {};
    const ms = db.prepare("SELECT IFNULL(json_extract(json, '$.durationMs'), 0) AS ms FROM receipts ORDER BY ms ASC").all().map((row) => Number(row.ms));
    const mid = ms.length >> 1;
    return {
      totalReceipts: Number(t.receipts ?? 0),
      passReceipts: Number(t.pass ?? 0),
      failReceipts: Number(t.fail ?? 0),
      unknownReceipts: Number(t.unknown ?? 0),
      flakyProbes: Number(db.prepare('SELECT COUNT(*) AS n FROM probes WHERE flaky = 1').get().n),
      medianProbeMs: ms.length === 0 ? 0 : ms.length % 2 ? ms[mid] : Math.round((ms[mid - 1] + ms[mid]) / 2),
      totalProbeMs: Number(t.probe_ms ?? 0),
      totalAdmissions: Number(t.admissions ?? 0),
      zeroRetestAdmissions: Number(t.zero_retest ?? 0),
    };
  }

  // ---- Retention: everything that grows with the number of rounds is cut back to what the ----
  // ---- frontier, the open work and a short history window still need.                      ----

  function rotateEvents(maxLines, maxBytes) {
    let size = 0;
    try {
      size = fs.statSync(eventsPath).size;
    } catch {
      return false;
    }
    if (size <= maxBytes) return false;
    const lines = fs.readFileSync(eventsPath, 'utf8').split('\n').filter(Boolean);
    const keep = Math.max(1, Math.floor(maxLines));
    if (lines.length <= keep) return false;
    // Two gzip segments at most: the older one is overwritten, so the log's disk use is bounded.
    const segment = (n) => path.join(rootDir, `events.${n}.jsonl.gz`);
    if (fs.existsSync(segment(1))) fs.renameSync(segment(1), segment(2));
    fs.writeFileSync(segment(1), zlib.gzipSync(`${lines.slice(0, lines.length - keep).join('\n')}\n`));
    fs.writeFileSync(`${eventsPath}.tmp`, `${lines.slice(lines.length - keep).join('\n')}\n`);
    fs.renameSync(`${eventsPath}.tmp`, eventsPath);
    return true;
  }

  // Unreferenced logs go; logs kept only as history go oldest-first once they exceed the byte budget.
  function pruneWitnessFiles({ pinned, referenced, witnessByteBudget, witnessGraceMs }) {
    const witnessDir = path.join(rootDir, 'witness');
    let names = [];
    try {
      names = fs.readdirSync(witnessDir).filter((name) => /^rcpt-.*\.log$/.test(name));
    } catch {
      return 0;
    }
    const now = Date.now();
    const history = [];
    let removed = 0;
    const unlink = (file) => {
      try {
        fs.unlinkSync(file);
        removed++;
      } catch { /* already gone */ }
    };
    for (const name of names) {
      if (pinned.has(name)) continue;
      const file = path.join(witnessDir, name);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat) continue;
      if (referenced.has(name)) history.push({ file, size: stat.size, mtimeMs: stat.mtimeMs });
      // A log is written just before its receipt: a young orphan may belong to another process's next row.
      else if (now - stat.mtimeMs >= witnessGraceMs) unlink(file);
    }
    let bytes = history.reduce((sum, entry) => sum + entry.size, 0);
    for (const entry of history.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
      if (bytes <= witnessByteBudget) break;
      unlink(entry.file);
      bytes -= entry.size;
    }
    return removed;
  }

  /**
   * Runs after a promotion or receipt sweep and in full every COMPACT_EVERY_WRITES writes.
   * Kept: recent receipts on both heads and open candidates, the newest
   * `maxReceiptsPerProbe` of every probe, and their deterministic comparators; unpromoted
   * admissions and their changes; the latest change of every open claim; a HISTORY_WINDOW of
   * settled admissions and losing changes. `store.compacted` reports what was trimmed since the
   * last report, so the quiet passes after promotions are accounted for too.
   */
  function compact({
    maxReceiptsPerProbe = 2, maxEventsLines = 2000, maxEventsBytes = 2 * 1024 * 1024,
    witnessByteBudget = 4 * 1024 * 1024, witnessGraceMs = 60_000, walTruncateMinBytes = 0, report = true,
  } = {}) {
    if (txDepth > 0) throw new Error('compact() cannot run inside a transaction');
    if (compacting) return null;
    compacting = true;
    receiptSweepDue = false;
    compactDue = false;
    compactedAt = writes;
    const stats = { admissions: 0, changes: 0, receipts: 0, proberMemos: 0, witnessFiles: 0, eventsRotated: false, walTruncated: false };
    try {
      const deleted = (sql, ...args) => Number(db.prepare(sql).run(...args).changes);
      const baseName = (file) => path.basename(String(file));
      let pinned;
      let referenced;
      tx(() => {
        const { verifiedHead, candidateHead } = getFrontier();
        const heads = [verifiedHead ?? '', candidateHead ?? ''];
        const settled = settledSeq();
        if (settled !== Number(getMeta('settled_admission_seq', 0))) setMeta('settled_admission_seq', settled);
        const cut = db.prepare('SELECT seq FROM admissions WHERE seq <= ? ORDER BY seq DESC LIMIT 1 OFFSET ?').get(settled, HISTORY_WINDOW);
        // The rows the heads are inferred from stay, whatever their age.
        if (cut) stats.admissions = deleted('DELETE FROM admissions WHERE seq <= ? AND integrated_sha NOT IN (?, ?)', cut.seq, ...heads);
        stats.changes = deleted(`
          DELETE FROM changes
          WHERE rowid NOT IN (SELECT rowid FROM changes ORDER BY rowid DESC LIMIT ?)
            AND id NOT IN (SELECT change_id FROM admissions)
            AND rowid NOT IN (
              SELECT MAX(ch.rowid) FROM changes ch JOIN claims cl ON cl.id = ch.claim_id
              WHERE cl.state IN (${marks(ACTIVE_STATES)}) GROUP BY ch.claim_id)
        `, HISTORY_WINDOW, ...ACTIVE_STATES);
        // Restrict comparator retention to live pairs, or every historical commit would
        // survive forever. UNKNOWN must never displace a real PASS or FAIL.
        const witnessHolders = [...ACTIVE_STATES, 'QUARANTINE'];
        stats.receipts = deleted(`
          WITH ranked AS (
            SELECT rowid AS seq, commit_sha, probe_id, json_extract(json, '$.verdict') AS verdict,
              ROW_NUMBER() OVER (PARTITION BY probe_id ORDER BY rowid DESC) AS recent,
              ROW_NUMBER() OVER (PARTITION BY commit_sha, probe_id ORDER BY rowid DESC) AS local
            FROM receipts
          ), live AS (
            SELECT seq, commit_sha, probe_id FROM ranked
            WHERE local <= ? AND (recent <= ? OR commit_sha IN (?, ?) OR commit_sha IN (
              SELECT ch.head_commit FROM changes ch JOIN claims cl ON cl.id = ch.claim_id
              WHERE cl.state IN (${marks(ACTIVE_STATES)})))
          ), keep AS (
            SELECT seq FROM live
            UNION ALL
            SELECT MAX(seq) FROM ranked WHERE verdict IN ('PASS', 'FAIL')
              AND (commit_sha, probe_id) IN (SELECT commit_sha, probe_id FROM live)
              GROUP BY commit_sha, probe_id, verdict
            UNION ALL
            SELECT rowid FROM receipts WHERE json_extract(json, '$.witnessPath') IN (
              SELECT json_extract(json, '$.lastWitnessPath') FROM claims
              WHERE state IN (${marks(witnessHolders)}) AND json_extract(json, '$.lastWitnessPath') <> '')
          )
          DELETE FROM receipts WHERE rowid NOT IN (
            SELECT seq FROM keep
            UNION ALL
            -- Never turn a historical comparator or pin into a stale cache hit.
            SELECT MAX(rowid) FROM receipts WHERE evidence_key IN (
              SELECT evidence_key FROM receipts WHERE rowid IN (SELECT seq FROM keep))
            GROUP BY evidence_key
          )
        `, RECEIPTS_PER_COMMIT_PROBE, Math.max(1, Math.floor(maxReceiptsPerProbe)), ...heads, ...ACTIVE_STATES, ...witnessHolders);
        // A memo answers one (claim, base, probes) question; only claims still being worked on ask again.
        stats.proberMemos = deleted(`
          DELETE FROM prober_memo
          WHERE claim_id NOT IN (SELECT id FROM claims WHERE state IN (${marks([...REWIND_TARGETS])}))
             OR rowid NOT IN (
              SELECT rowid FROM (SELECT rowid, ROW_NUMBER() OVER (PARTITION BY claim_id ORDER BY rowid DESC) AS nth FROM prober_memo)
              WHERE nth <= 2)
        `, ...REWIND_TARGETS);
        // Decide what the witness directory still owes, in the same snapshot as the deletes above.
        pinned = new Set(db.prepare(`SELECT json_extract(json, '$.lastWitnessPath') AS file FROM claims WHERE state IN (${marks(witnessHolders)})`)
          .all(...witnessHolders).filter((row) => row.file).map((row) => baseName(row.file)));
        referenced = new Set(db.prepare("SELECT json_extract(json, '$.witnessPath') AS file FROM receipts").all()
          .filter((row) => row.file).map((row) => baseName(row.file)));
      });
      stats.witnessFiles = pruneWitnessFiles({ pinned, referenced, witnessByteBudget, witnessGraceMs });
      stats.eventsRotated = rotateEvents(maxEventsLines, maxEventsBytes);
      for (const key of Object.keys(unreported)) unreported[key] += stats[key];
      if (stats.eventsRotated || (report && Object.values(unreported).some((n) => n > 0))) {
        appendEvent('store.compacted', { ...unreported, eventsRotated: stats.eventsRotated });
        for (const key of Object.keys(unreported)) unreported[key] = 0;
      }
      const walBytes = fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false })?.size ?? 0;
      if (walBytes > 0 && walBytes >= walTruncateMinBytes) {
        try {
          // A reader holding a snapshot blocks a TRUNCATE checkpoint: do not wait for it, do not fail on it.
          db.exec('PRAGMA busy_timeout = 0');
          stats.walTruncated = Number(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy) === 0;
        } catch {
          // someone else is writing; the next compaction truncates
        } finally {
          db.exec(`PRAGMA busy_timeout = ${busyMs}`);
        }
      }
      return stats;
    } finally {
      compacting = false;
    }
  }

  // ---- Intent ledger, bounded and O(1) per call: one meta row holds the owner-word watermark (a word
  // seals once), ONE pending charter draft (a new one replaces it), at most 8 sealed charters in flight
  // and a 32-entry history ring. A sealed charter retires on its own once every claim it serves is
  // settled or its card is superseded, so no number of rounds ever fills the store. ----
  const intentState = () => JSON.parse(getMeta('intent_state', '{"watermark":0,"active":[],"history":[]}'));
  // Readers share one parse of the row as long as its bytes are unchanged; writers parse their own copy.
  let intentMemo = ['', null];
  const intentView = () => { const raw = getMeta('intent_state', null); if (raw !== intentMemo[0]) intentMemo = [raw, raw ? JSON.parse(raw) : intentState()]; return intentMemo[1]; };
  const isSealed = (c) => c.status === 'sealed' || c.status === 'assumed';
  function retireSettled(s) {
    const retired = (c, why) => s.history.push({ id: c.id, status: why, digest: c.sealedDigest ?? c.presentedDigest ?? null, decisionId: c.decisionId ?? null, sealWordId: c.sealWordId ?? null });
    s.active = s.active.filter((c) => {
      const card = isSealed(c) && c.decisionId ? getDecision(c.decisionId) : null;
      const claims = isSealed(c) ? (c.claims ?? []).map(getClaim) : [];
      const why = card?.status === 'superseded' ? 'revoked' : claims.length && claims.every((cl) => cl && SETTLED_CLAIM_STATES.has(cl.state)) ? 'settled' : null;
      if (why) retired(c, why);
      return !why;
    });
    while (s.active.filter(isSealed).length > 8) retired(s.active.splice(s.active.findIndex(isSealed), 1)[0], 'evicted');
    s.history = s.history.slice(-32);
    return s;
  }
  // The saved object becomes the readers' memo: no writer touches it again, and a rolled-back row no longer matches it.
  const saveIntent = (s) => { const raw = JSON.stringify(retireSettled(s)); setMeta('intent_state', raw); intentMemo = [raw, s]; return s; };
  const putIntentCharter = (charter) => tx(() => {
    const s = intentState();
    for (const c of s.active.filter((c) => c.id === charter.id || (!isSealed(charter) && !isSealed(c)))) {
      if (c.id !== charter.id) s.history.push({ id: c.id, status: 'replaced', digest: c.presentedDigest ?? null });
    }
    s.active = s.active.filter((c) => c.id !== charter.id && (isSealed(charter) || isSealed(c)));
    s.active.push(structuredClone(charter)); // the caller's object never aliases the readers' memo
    saveIntent(s);
    return charter;
  });
  const getIntentCharter = (id) => { const s = intentView(); return structuredClone(s.active.find((c) => c.id === id) ?? s.history.findLast((c) => c.id === id) ?? null); };
  const listIntentCharters = ({ status, statuses } = {}) => { const s = intentView(); const want = statuses ?? (status ? [status] : null);
    return structuredClone([...s.history, ...s.active].filter((c) => !want || want.includes(c.status))); };
  // The watermark only rises; `trustedAtMs` is when it last did (the last trusted owner word, for the batch gate).
  const advanceIntentWatermark = (seq, atMs = Date.now()) => tx(() => { const s = intentState(); if (!(Number(seq) > s.watermark)) return false;
    Object.assign(s, { watermark: Number(seq), trustedAtMs: atMs ?? s.trustedAtMs }); const raw = JSON.stringify(s); setMeta('intent_state', raw); intentMemo = [raw, s]; return true; });
  // A confirmed hypothesis keeps its text and quotes the answer: the text it was confirmed with is kept here, not on the card.
  const recordConfirmedDecisionText = (decisionId, textSha256) => setMeta(`confirmed_text:${decisionId}`, String(textSha256));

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
    getIntentWatermark: () => intentView().watermark,
    getIntentTrustedAtMs: () => intentView().trustedAtMs ?? 0,
    advanceIntentWatermark,
    getIntentCharter,
    listIntentCharters,
    putIntentCharter,
    retireSettledCharters: () => tx(() => saveIntent(intentState()).active.length),
    recordConfirmedDecisionText,
    getConfirmedDecisionTextSha: (decisionId) => getMeta(`confirmed_text:${decisionId}`, null),
    getWaveEntropyHistory,
    recordWaveEntropy,
    authorizeGrowth,
    getEntropyAnchor,
    setEntropyAnchor,
    upsertAuditFinding,
    listAuditFindings,
    settleAuditFinding,
    setCandidateHead: (sha, expected) => setMetaCas('candidate_head', sha, expected),
    setVerifiedHead,
    beginCertification,
    getPolicyState,
    markNorthStarClean,
    putDecision,
    getDecision,
    listDecisions,
    putContract,
    getContract,
    listContracts,
    putProbe,
    getProbe,
    listProbes,
    isProbeBound,
    supersedeProbe,
    getProbeWatermark,
    setProbeWatermark,
    retireClaimsAndProbes,
    listRetirements,
    recordProbeRent,
    getProbeRent,
    listProbeRents,
    demoteZeroRentProbes,
    markProbeFlaky,
    markProbeReadsUnsound,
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
    recordZeroRetest,
    listAdmissions,
    replaceAdmissionsAfter,
    acquireLease,
    releaseLease,
    reapExpiredLeases,
    getLease,
    listActiveLeases,
    reapOrphanedRacingClaims,
    claimDispatchSlot,
    advanceDispatchEpoch,
    getProberCache,
    putProberCache,
    recordTokenUsage,
    recordDuplicateSaved,
    listSavings,
    statusSnapshot,
    summary: statusSnapshot,
    oracleMetrics,
    compact,
    close,
  };
}

// ---- ACID SQLite durable cross-repo upstream feedback inbox (fail-closed) ----

export function resolveFeedbackStorePath(stateDir, cfg = null, dir = null) {
  const explicitDir = dir || process.env.SELF_LOOP_FEEDBACK_DIR || cfg?.feedback?.dir;
  const resolvedDir = explicitDir || path.join(stateDir, 'feedback');
  return path.join(path.resolve(resolvedDir), 'feedback.sqlite');
}

function openFeedbackDb(file, { write = false, busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS } = {}) {
  const busyMs = Math.max(0, Math.floor(Number(busyTimeoutMs) || 0));
  if (write) fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA busy_timeout = ${busyMs};`);
    if (write) {
      retryBusyWithTimeout(() => db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS feedback_events (
          id TEXT PRIMARY KEY,
          fingerprint TEXT UNIQUE NOT NULL,
          kind TEXT NOT NULL,
          status TEXT NOT NULL,
          json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_feedback_status ON feedback_events (status);
      `), busyMs);
    }
    return { db, busyMs };
  } catch (err) {
    try { db.close(); } catch { /* ignore close failure while surfacing original error */ }
    throw err;
  }
}

function withFeedbackWriteTx(db, busyMs, fn) {
  return retryBusyWithTimeout(() => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* preserve original error */ }
      throw err;
    }
  }, busyMs);
}

export function recordFeedbackEvent({
  repoDir, stateDir, cfg = null, dir = null, kind, operation = '', reason = '', title, summary = '',
  kernelVersion = null, upstreamIssueUrl = null,
}) {
  if (!FEEDBACK_KINDS.has(kind)) {
    throw new RangeError(`Invalid feedback kind: ${String(kind)} (expected one of ${[...FEEDBACK_KINDS].join(', ')})`);
  }
  const safeKind = kind;
  const safeOp = scrubFeedbackText(operation);
  const safeReason = scrubFeedbackText(reason);
  const rawTitle = String(title ?? '').trim();
  if (!rawTitle) throw new TypeError('feedback.title must be a non-empty string');
  const cleanTitle = scrubFeedbackText(rawTitle);
  const cleanSummary = scrubFeedbackText(summary);
  const titleNormalized = cleanTitle.toLowerCase().replace(/\s+/g, ' ');
  const fingerprint = sha256([safeKind, safeOp, safeReason, titleNormalized]);
  const file = resolveFeedbackStorePath(stateDir, cfg, dir);
  const now = new Date().toISOString();
  const repoLabel = repoDir ? `${path.basename(path.resolve(repoDir))}-${sha256(path.resolve(repoDir)).slice(0, 6)}` : 'unknown';
  const { db, busyMs } = openFeedbackDb(file, { write: true });
  try {
    return withFeedbackWriteTx(db, busyMs, () => {
      const row = db.prepare('SELECT json FROM feedback_events WHERE fingerprint = ?').get(fingerprint);
      if (row) {
        const existing = JSON.parse(row.json);
        existing.occurrences = (existing.occurrences ?? 1) + 1;
        existing.lastSeenAt = now;
        if (cleanSummary && !existing.summary) existing.summary = cleanSummary;
        if (kernelVersion) existing.kernelVersion = kernelVersion;
        if (upstreamIssueUrl) existing.upstreamIssueUrl = upstreamIssueUrl;
        if (!Array.isArray(existing.affectedRepos)) existing.affectedRepos = [];
        if (!existing.affectedRepos.includes(repoLabel)) existing.affectedRepos.push(repoLabel);
        if (existing.status === 'resolved') {
          existing.status = 'open';
          existing.recurrencesAfterFix = (existing.recurrencesAfterFix ?? 0) + 1;
        }
        db.prepare('UPDATE feedback_events SET status = ?, json = ? WHERE id = ?')
          .run(existing.status, JSON.stringify(existing), existing.id);
        return existing;
      }
      const entry = {
        id: `FB-${fingerprint.slice(0, 10)}`,
        fingerprint,
        kind: safeKind,
        operation: safeOp,
        reason: safeReason,
        title: cleanTitle,
        summary: cleanSummary,
        kernelVersion: kernelVersion ?? null,
        status: 'open',
        occurrences: 1,
        recurrencesAfterFix: 0,
        affectedRepos: [repoLabel],
        linkedClaimId: null,
        upstreamIssueUrl: upstreamIssueUrl ?? null,
        firstSeenAt: now,
        lastSeenAt: now,
      };
      db.prepare('INSERT INTO feedback_events (id, fingerprint, kind, status, json) VALUES (?, ?, ?, ?, ?)')
        .run(entry.id, entry.fingerprint, entry.kind, entry.status, JSON.stringify(entry));
      return entry;
    });
  } finally {
    db.close();
  }
}

export function listFeedbackEvents({ stateDir, cfg = null, dir = null, status = 'all' } = {}) {
  const filterStatus = status === undefined || status === null || status === 'all' ? null : status;
  if (filterStatus !== null && !FEEDBACK_STATUSES.includes(filterStatus)) {
    throw new RangeError(`Invalid feedback status: ${String(status)} (expected one of ${FEEDBACK_STATUSES.join(', ')}, all)`);
  }
  const file = resolveFeedbackStorePath(stateDir, cfg, dir);
  if (!fs.existsSync(file)) return [];
  const { db, busyMs } = openFeedbackDb(file, { write: false });
  try {
    return retryBusyWithTimeout(() => {
      const rows = filterStatus !== null
        ? db.prepare('SELECT json FROM feedback_events WHERE status = ? ORDER BY rowid ASC').all(filterStatus)
        : db.prepare('SELECT json FROM feedback_events ORDER BY rowid ASC').all();
      return rows.map((row) => JSON.parse(row.json));
    }, busyMs);
  } finally {
    db.close();
  }
}

export function updateFeedbackEvent({ stateDir, cfg = null, dir = null, id, patch = {} }) {
  if (patch.status !== undefined && !FEEDBACK_STATUSES.includes(patch.status)) {
    throw new RangeError(`Invalid feedback status: ${String(patch.status)} (expected one of ${FEEDBACK_STATUSES.join(', ')})`);
  }
  const file = resolveFeedbackStorePath(stateDir, cfg, dir);
  if (!fs.existsSync(file)) return null;
  const { db, busyMs } = openFeedbackDb(file, { write: true });
  try {
    return withFeedbackWriteTx(db, busyMs, () => {
      const row = db.prepare('SELECT json FROM feedback_events WHERE id = ?').get(id);
      if (!row) return null;
      const entry = JSON.parse(row.json);
      if (patch.status !== undefined) entry.status = patch.status;
      if (patch.linkedClaimId !== undefined) entry.linkedClaimId = patch.linkedClaimId;
      if (patch.upstreamIssueUrl !== undefined) entry.upstreamIssueUrl = patch.upstreamIssueUrl;
      if (patch.note !== undefined) entry.resolutionNote = scrubFeedbackText(patch.note);
      entry.lastSeenAt = new Date().toISOString();
      db.prepare('UPDATE feedback_events SET status = ?, json = ? WHERE id = ?')
        .run(entry.status, JSON.stringify(entry), entry.id);
      return entry;
    });
  } finally {
    db.close();
  }
}
