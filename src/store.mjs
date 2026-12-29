import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import {
  FEEDBACK_KINDS, FEEDBACK_STATUSES, KERNEL_MINT, SETTLED_CLAIM_STATES, TERMINAL_OR_ISOLATED_STATES,
  canonicalJson, normalizeDecision, normalizeContract, normalizeProbe, normalizeClaim,
  scrubFeedbackText, sha256, normalizeChange, normalizeReceipt, normalizeChallenge,
} from './schema.mjs';

const PROTECTED_TIERS = new Set(['owner_directive', 'approved_principle']);
const REWIND_GUARDED = new Set(['LANDED', 'QUARANTINE', 'RETIRED']);
const REWIND_TARGETS = new Set(['OPEN', 'ARMED', 'RACING', 'REPAIR']);
const STANDING_STATES = ['LANDED', 'MOOT', 'PROVEN'];
const ACTIVE_STATES = ['OPEN', 'ARMED', 'RACING', 'REPAIR', 'PROVEN', 'CONTESTED'];
const CHALLENGE_DISPOSITIONS = new Set(['BLOCK', 'NOTE', 'DEDUP', 'CONTESTED']);
const ADMISSION_FIELDS = ['changeId', 'claimId', 'baseSha', 'parentSha', 'integratedSha', 'treeSha'];
const ORACLE_FIELDS = ['command', 'cwd', 'reads', 'pinnedOracleSha', 'pinnedPaths', 'ratchet', 'holdout', 'surface'];
const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const COMPACT_EVERY_WRITES = 256;
const RECEIPT_SWEEP_INTERVAL = 32;
const RECEIPTS_PER_COMMIT_PROBE = 4;
const COMPACT_MIN_WRITES = 32;
const HISTORY_WINDOW = 128;
const AUTO_WAL_TRUNCATE_BYTES = 8 * 1024 * 1024;
const TOKEN_LEDGER_COLUMNS = `id INTEGER PRIMARY KEY AUTOINCREMENT, claim_id TEXT, role TEXT NOT NULL, vendor TEXT NOT NULL,
  model TEXT NOT NULL, tokens INTEGER, cache_hit_tokens INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER NOT NULL DEFAULT 0,
  recorded_at TEXT NOT NULL, attempt_id TEXT`;

const marks = (list) => list.map(() => '?').join(',');
const parseRow = (row) => JSON.parse(row.json);
const normalizeBusyMs = (ms) => Math.max(0, Math.floor(Number(ms) || 0));
const isBusyError = (err) => (Number(err?.errcode) & 0xff) === 5 || /database is locked|SQLITE_BUSY/i.test(String(err?.message ?? ''));
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const wholeNonNeg = (n) => (Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0);
const oracleOf = (p) => canonicalJson(Object.fromEntries(ORACLE_FIELDS.map((k) => [k, p?.[k] ?? null])));
const definitions = (probes) => canonicalJson(Object.fromEntries(probes.map((p) => [p.id, p])));
const probeOf = (input) => normalizeProbe(
  typeof input?.ratchet === 'number' && Number.isFinite(input.ratchet)
    ? { ...input, ratchet: { direction: 'down', target: input.ratchet } }
    : input,
);

// SQLite returns BUSY immediately during WAL mode switches or recovery; retry within the busy window.
function retryBusyWithTimeout(fn, busyMs) {
  const deadline = Date.now() + busyMs;
  for (let attempt = 0; ; attempt++) {
    try { return fn(); }
    catch (err) {
      if (!isBusyError(err) || Date.now() >= deadline) throw err;
      sleepSync(Math.min(40, 2 + attempt * 2));
    }
  }
}

function runImmediateTx(db, busyMs, fn) {
  return retryBusyWithTimeout(() => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (err) { try { db.exec('ROLLBACK'); } catch { /* already rolled back */ } throw err; }
  }, busyMs);
}

function openWalDb(file, busyMs, ddl = '', { write = true, foreignKeys = false } = {}) {
  if (write) fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA busy_timeout = ${busyMs};`);
    if (write) retryBusyWithTimeout(() => db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; ${foreignKeys ? 'PRAGMA foreign_keys = ON;' : ''} ${ddl}`), busyMs);
    return db;
  } catch (err) {
    try { db.close(); } catch { /* preserve original error */ }
    throw err;
  }
}

function selectJsonRows(db, table, filters = {}) {
  const where = [], args = [];
  for (const [col, val] of Object.entries(filters)) {
    if (val === undefined || val === null || val === '') continue;
    const list = Array.isArray(val) ? val : [val];
    where.push(`${col} IN (${marks(list)})`);
    args.push(...list);
  }
  return db.prepare(`SELECT json FROM ${table}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY rowid ASC`).all(...args).map(parseRow);
}

function requireText(value, name) {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`Invalid admission.${name}: expected non-empty string`);
  return value.trim();
}

function checkRowSize(row, maxBytes = 8192, message = 'Entropy record too large') {
  if (Buffer.byteLength(JSON.stringify(row)) > maxBytes) throw new RangeError(message);
  return row;
}

const SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS decisions (id TEXT PRIMARY KEY, kind TEXT NOT NULL, tier TEXT NOT NULL, status TEXT NOT NULL, supersedes TEXT, json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS contracts (id TEXT PRIMARY KEY, hash TEXT NOT NULL, json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS probes (id TEXT PRIMARY KEY, surface TEXT NOT NULL, holdout INTEGER NOT NULL, flaky INTEGER NOT NULL DEFAULT 0, json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS claims (id TEXT PRIMARY KEY, state TEXT NOT NULL, cluster TEXT, repair_budget INTEGER NOT NULL, tokens_used INTEGER NOT NULL DEFAULT 0, handoffs_used INTEGER NOT NULL DEFAULT 0, json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS changes (id TEXT PRIMARY KEY, claim_id TEXT NOT NULL, head_commit TEXT NOT NULL, json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, evidence_key TEXT NOT NULL, commit_sha TEXT NOT NULL, probe_id TEXT NOT NULL, passed INTEGER NOT NULL, json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS challenges (id TEXT PRIMARY KEY, claim_id TEXT NOT NULL, disposition TEXT NOT NULL, json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS token_ledger (${TOKEN_LEDGER_COLUMNS});
  CREATE TABLE IF NOT EXISTS savings_ledger (claim_id TEXT PRIMARY KEY, saved_by_change_id TEXT NOT NULL, estimated_tokens_saved INTEGER NOT NULL, recorded_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS admissions (seq INTEGER PRIMARY KEY AUTOINCREMENT, change_id TEXT NOT NULL, claim_id TEXT NOT NULL, base_sha TEXT NOT NULL, parent_sha TEXT NOT NULL, integrated_sha TEXT NOT NULL, tree_sha TEXT NOT NULL, cleanup_seal TEXT, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS oracle_telemetry (id INTEGER PRIMARY KEY CHECK (id = 1), receipts INTEGER NOT NULL DEFAULT 0, pass INTEGER NOT NULL DEFAULT 0, fail INTEGER NOT NULL DEFAULT 0, unknown INTEGER NOT NULL DEFAULT 0, probe_ms INTEGER NOT NULL DEFAULT 0, admissions INTEGER NOT NULL DEFAULT 0, zero_retest INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX IF NOT EXISTS idx_receipts_evkey ON receipts(evidence_key);
  CREATE INDEX IF NOT EXISTS idx_receipts_commit ON receipts(commit_sha);
  CREATE INDEX IF NOT EXISTS idx_admissions_integrated ON admissions(integrated_sha);
  CREATE INDEX IF NOT EXISTS idx_claims_state ON claims(state);
  CREATE INDEX IF NOT EXISTS idx_decisions_status ON decisions(status);
  CREATE TRIGGER IF NOT EXISTS receipts_minted AFTER INSERT ON receipts BEGIN
    UPDATE oracle_telemetry SET
      receipts = receipts + 1,
      pass = pass + (IFNULL(json_extract(NEW.json, '$.verdict'), '') = 'PASS'),
      fail = fail + (IFNULL(json_extract(NEW.json, '$.verdict'), '') = 'FAIL'),
      unknown = unknown + (IFNULL(json_extract(NEW.json, '$.verdict'), '') = 'UNKNOWN'),
      probe_ms = probe_ms + IFNULL(json_extract(NEW.json, '$.durationMs'), 0)
    WHERE id = 1;
  END;
`;

export function openStore(rootDir, { busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS } = {}) {
  const dbPath = path.join(rootDir, 'warp.sqlite');
  const eventsPath = path.join(rootDir, 'events.jsonl');
  const busyMs = normalizeBusyMs(busyTimeoutMs);
  const retryBusy = (fn) => retryBusyWithTimeout(fn, busyMs);
  const db = openWalDb(dbPath, busyMs, SCHEMA_DDL, { write: true, foreignKeys: true });

  if (!db.prepare('SELECT 1 FROM oracle_telemetry WHERE id = 1').get()) {
    retryBusy(() => db.exec(`
      INSERT OR IGNORE INTO oracle_telemetry (id, receipts, pass, fail, unknown, probe_ms, admissions)
      SELECT 1, COUNT(*), COALESCE(SUM(verdict = 'PASS'), 0), COALESCE(SUM(verdict = 'FAIL'), 0),
             COALESCE(SUM(verdict = 'UNKNOWN'), 0), COALESCE(SUM(ms), 0), (SELECT COUNT(*) FROM admissions)
      FROM (SELECT IFNULL(json_extract(json, '$.verdict'), '') AS verdict, json_extract(json, '$.durationMs') AS ms FROM receipts)
    `));
  }

  // Repair legacy v3.x schema drift once under write lock so racing openers agree.
  const colInfo = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().find((c) => c.name === col);
  const ensureColumn = (table, col, type) => { if (!colInfo(table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`); };
  if (!colInfo('admissions', 'cleanup_seal') || Number(colInfo('token_ledger', 'tokens')?.notnull) === 1 || !colInfo('token_ledger', 'attempt_id')) {
    runImmediateTx(db, busyMs, () => {
      ensureColumn('admissions', 'cleanup_seal', 'TEXT');
      if (Number(colInfo('token_ledger', 'tokens')?.notnull) === 1) {
        db.exec(`ALTER TABLE token_ledger RENAME TO token_ledger_v30;
          CREATE TABLE token_ledger (${TOKEN_LEDGER_COLUMNS});
          INSERT INTO token_ledger (id, claim_id, role, vendor, model, tokens, cache_hit_tokens, duration_ms, recorded_at)
            SELECT id, claim_id, role, vendor, model, tokens, cache_hit_tokens, duration_ms, recorded_at FROM token_ledger_v30;
          DROP TABLE token_ledger_v30;`);
      } else {
        ensureColumn('token_ledger', 'attempt_id', 'TEXT');
      }
    });
  }
  retryBusy(() => db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_token_ledger_attempt ON token_ledger(attempt_id) WHERE attempt_id IS NOT NULL'));

  const upsertStmt = (table, cols, updateCols = cols.slice(1)) => db.prepare(
    `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${marks(cols)}) ON CONFLICT(${cols[0]}) DO UPDATE SET ${updateCols.map((c) => `${c}=excluded.${c}`).join(', ')}`,
  );
  const stmts = {
    setMeta: upsertStmt('meta', ['key', 'value']),
    getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
    putDecision: upsertStmt('decisions', ['id', 'kind', 'tier', 'status', 'supersedes', 'json']),
    putContract: upsertStmt('contracts', ['id', 'hash', 'json']),
    putClaim: upsertStmt('claims', ['id', 'state', 'cluster', 'repair_budget', 'tokens_used', 'handoffs_used', 'json']),
    putChange: upsertStmt('changes', ['id', 'claim_id', 'head_commit', 'json'], ['head_commit', 'json']),
    putReceipt: upsertStmt('receipts', ['id', 'evidence_key', 'commit_sha', 'probe_id', 'passed', 'json'], ['passed', 'json']),
    putChallenge: upsertStmt('challenges', ['id', 'claim_id', 'disposition', 'json'], ['disposition', 'json']),
    putSavings: upsertStmt('savings_ledger', ['claim_id', 'saved_by_change_id', 'estimated_tokens_saved', 'recorded_at'], ['saved_by_change_id', 'estimated_tokens_saved']),
    setProbeTier: db.prepare("UPDATE probes SET json = json_set(json, '$.tier', ?) WHERE id = ?"),
  };

  const getMeta = (key, fallback = null) => stmts.getMeta.get(key)?.value ?? fallback;
  const setMeta = (key, value) => stmts.setMeta.run(key, String(value));
  const getMetaJson = (key, fallback) => JSON.parse(getMeta(key, fallback));
  const setMetaJson = (key, value) => setMeta(key, JSON.stringify(value));
  const getMetaInt = (key, fallback = 0) => Number(getMeta(key, fallback)) || 0;
  const getJson = (table, id, key = 'id') => {
    const row = db.prepare(`SELECT json FROM ${table} WHERE ${key} = ?`).get(id);
    return row ? parseRow(row) : null;
  };
  const selectJson = (table, filters = {}) => selectJsonRows(db, table, filters);
  const linkedByJson = (table, selectCol, stateCol, states, jsonPath, value) => db.prepare(
    `SELECT ${selectCol} FROM ${table} WHERE ${stateCol} IN (${marks(states)}) AND EXISTS (SELECT 1 FROM json_each(${table}.json, '${jsonPath}') WHERE value = ?) ORDER BY rowid ASC`,
  ).all(...states, value);
  const saveClaim = (c) => stmts.putClaim.run(c.id, c.state, c.rootCauseCluster, c.repairBudgetRemaining, c.tokensUsed, c.handoffsUsed, JSON.stringify(c));

  let txDepth = 0, pendingEvents = [], outbox = [], writes = 0, compactedAt = 0;
  let compactDue = false, receiptSweepDue = false, fullPassDue = false, compacting = false, certification = null;
  const unreported = { admissions: 0, changes: 0, receipts: 0, witnessFiles: 0 };

  function noteWrite() {
    if (++writes % COMPACT_EVERY_WRITES === 0) compactDue = fullPassDue = true;
    if ((!compactDue && !receiptSweepDue) || txDepth > 0 || compacting) return;
    if (!fullPassDue && !receiptSweepDue && writes - compactedAt < COMPACT_MIN_WRITES) return;
    const options = fullPassDue ? {} : { report: false, walTruncateMinBytes: AUTO_WAL_TRUNCATE_BYTES };
    fullPassDue = false;
    try { compact(options); } catch { compactDue = true; }
  }

  function tx(fn) {
    const outer = txDepth === 0, sp = `sp_${txDepth + 1}`;
    if (outer) retryBusy(() => db.exec('BEGIN IMMEDIATE'));
    else db.exec(`SAVEPOINT ${sp}`);
    txDepth++;
    const mark = pendingEvents.length;
    let result;
    try {
      result = fn();
      if (outer) { const sealed = sealEvents(); db.exec('COMMIT'); outbox.push(...sealed); }
      else db.exec(`RELEASE SAVEPOINT ${sp}`);
    } catch (err) {
      pendingEvents.length = mark;
      try { db.exec(outer ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`); } catch { /* already rolled back */ }
      throw err;
    } finally { txDepth--; }
    if (outer) { flushEvents(); noteWrite(); }
    return result;
  }

  function lastLoggedSeq() {
    try {
      const size = fs.statSync(eventsPath).size, length = Math.min(size, 65536), fd = fs.openSync(eventsPath, 'r');
      try {
        const buf = Buffer.alloc(length);
        fs.readSync(fd, buf, 0, length, size - length);
        const seq = JSON.parse(buf.toString('utf8').trimEnd().split('\n').at(-1)).seq;
        return Number.isSafeInteger(seq) && seq > 0 ? seq : 0;
      } finally { fs.closeSync(fd); }
    } catch { return 0; }
  }

  function sealEvents() {
    if (!pendingEvents.length) return [];
    const raw = getMeta('event_seq', null);
    let seq = raw !== null ? Number(raw) : lastLoggedSeq();
    const sealed = pendingEvents.map((e) => ({ seq: ++seq, at: e.at, type: e.type, payload: e.payload }));
    setMeta('event_seq', seq);
    pendingEvents = [];
    return sealed;
  }

  function flushEvents() {
    if (!outbox.length) return;
    try { fs.appendFileSync(eventsPath, outbox.map((e) => JSON.stringify(e) + '\n').join(''), 'utf8'); outbox = []; }
    catch { /* retain queued events for the next flush */ }
  }

  function appendEvent(type, payload) {
    if (txDepth === 0) { tx(() => appendEvent(type, payload)); return; }
    pendingEvents.push({ at: new Date().toISOString(), type, payload });
  }

  // ---- Entropy & audit findings ----

  const getWaveEntropyHistory = () => getMetaJson('wave_entropy_history', '[]');
  const getEntropyAnchor = () => getMetaJson('entropy_anchor', 'null');
  const getDecision = (id) => getJson('decisions', id);
  const getContract = (id) => getJson('contracts', id);
  const getProbe = (id) => getJson('probes', id);
  const getClaim = (id) => getJson('claims', id);
  const getChange = (id) => getJson('changes', id);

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
      if (old?.nonTestTokens != null) nonTestTokens ??= old.nonTestTokens + old.growthSinceAnchor;
      const increased = old?.nonTestTokens != null && nonTestTokens > old.nonTestTokens;
      if (decisionId || increased || old?.growthSinceAnchor > 0 || growthSinceAnchor > 0) authorizeGrowth(decisionId);
      const anchor = checkRowSize({ sha: requireText(sha, 'anchor'), nonTestTokens, growthSinceAnchor: 0, decisionId });
      const history = getWaveEntropyHistory();
      const latest = history.at(-1);
      if (decisionId && latest?.headSha === sha) {
        checkRowSize(Object.assign(latest, { decisionId, growthSinceAnchor: 0 }));
        setMetaJson('wave_entropy_history', history);
      }
      setMetaJson('entropy_anchor', anchor);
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
      const next = headSha && (growth <= 0 || decisionId)
        ? { sha: headSha, growthSinceAnchor: 0, decisionId, nonTestTokens: entry.nonTestTokens ?? (anchor.nonTestTokens == null ? null : anchor.nonTestTokens + growth) }
        : { ...anchor, growthSinceAnchor: growth };
      setMetaJson('entropy_anchor', checkRowSize(next));
      const dualTrackFiles = (entry.dualTrackFiles ?? entry.hotFiles ?? entry.additiveFiles ?? [])
        .slice(0, 32).map((f) => (typeof f === 'string' ? f : f.file))
        .filter((f) => typeof f === 'string' && Buffer.byteLength(f) <= 200);
      const history = [...getWaveEntropyHistory().slice(-31), checkRowSize({
        baseSha, headSha, netSrcTokens, netTestTokens, growthSinceAnchor: next.growthSinceAnchor,
        dualTrackFiles, regexDelta: entry.regexDelta ?? entry.regexes ?? 0, decisionId,
      })];
      setMetaJson('wave_entropy_history', history);
      return history;
    });
  }

  // ---- Frontier, certification & policy ----

  function setMetaCas(key, nextVal, expectedVal) {
    return tx(() => {
      const cur = getMeta(key, null);
      if (expectedVal !== undefined && cur !== expectedVal) throw new Error(`CAS mismatch on ${key}: expected ${expectedVal}, actual ${cur}`);
      setMeta(key, nextVal);
      appendEvent('frontier.cas', { key, from: cur, to: nextVal });
      return nextVal;
    });
  }

  const getFrontier = () => ({ candidateHead: getMeta('candidate_head', null), verifiedHead: getMeta('verified_head', null) });
  function beginCertification(sha) {
    const current = { sha, rows: [] };
    certification = current;
    return (rows) => { current.rows = rows.map(({ claim, probes }) => ({ id: claim.id, definition: canonicalJson(claim), probes: definitions(probes) })); };
  }

  function setVerifiedHead(sha, expected) {
    const certified = certification;
    certification = null;
    return tx(() => {
      const head = setMetaCas('verified_head', sha, expected);
      setMeta('settled_admission_seq', settledSeq());
      if (certified?.rows.length && certified.sha === sha && getFrontier().candidateHead === sha) {
        const pending = new Set(listAdmissions({ unpromotedOnly: true }).map((row) => row.claimId));
        for (const { id, definition, probes } of certified.rows) {
          const claim = getClaim(id);
          if (pending.has(id) || canonicalJson(claim) !== definition) continue;
          if (claim.subtract || claim.consolidate || claim.retire?.length) continue;
          if (definitions(claim.requiredProbeIds.map(getProbe).filter(Boolean)) !== probes) continue;
          transitionClaim(claim.id, claim.state === 'MOOT' ? 'MOOT' : 'LANDED', { provisionalAt: null });
        }
      }
      compactDue = true;
      return head;
    });
  }

  const getPolicyState = () => ({ policyRevision: Number(getMeta('policy_revision', 0)), northStarDirty: getMeta('north_star_dirty', '0') === '1' });
  function bumpPolicyRevision() {
    const policyRevision = getPolicyState().policyRevision + 1;
    setMeta('policy_revision', policyRevision);
    setMeta('north_star_dirty', '1');
    return policyRevision;
  }
  const markNorthStarClean = (rev) => tx(() => {
    if (Number(rev) !== getPolicyState().policyRevision) return false;
    setMeta('north_star_dirty', '0');
    return true;
  });

  // ---- Decisions & contracts ----

  function retireOrphanedClaims(decisionId) {
    for (const claim of linkedByJson('claims', 'json', 'state', STANDING_STATES, '$.goalDecisionIds', decisionId).map(parseRow)) {
      if (claim.goalDecisionIds.every((id) => getDecision(id)?.status === 'superseded')) {
        transitionClaim(claim.id, 'RETIRED', {}, { spendBudget: false, cause: 'decision-superseded' });
      }
    }
  }

  function putDecision(input, { caller = 'agent' } = {}) {
    const d = normalizeDecision(input);
    return tx(() => {
      const existing = getDecision(d.id);
      const guard = (tier, verb, id) => {
        if (PROTECTED_TIERS.has(tier) && caller !== 'owner') throw new Error(`Authority violation: ${caller} cannot ${verb} ${tier} decision ${id}`);
      };
      if (existing) guard(existing.tier, 'overwrite', d.id);
      guard(d.tier, 'mint', d.id);
      if (existing && input.createdAt == null) d.createdAt = existing.createdAt;
      const superseded = [];
      const prev = d.supersedes ? getDecision(d.supersedes) : null;
      if (prev) {
        guard(prev.tier, 'supersede', prev.id);
        if (prev.status !== 'superseded') {
          db.prepare('UPDATE decisions SET status = ?, json = ? WHERE id = ?').run('superseded', JSON.stringify({ ...prev, status: 'superseded' }), prev.id);
          superseded.push(prev.id);
        }
      }
      if (existing && !superseded.length && canonicalJson(existing) === canonicalJson(d)) return existing;
      stmts.putDecision.run(d.id, d.kind, d.tier, d.status, d.supersedes, JSON.stringify(d));
      if (d.status === 'superseded' && existing && existing.status !== 'superseded') superseded.push(d.id);
      for (const id of superseded) retireOrphanedClaims(id);
      appendEvent('decision.put', { id: d.id, tier: d.tier, status: d.status, caller, policyRevision: bumpPolicyRevision() });
      return d;
    });
  }

  const listDecisions = ({ status, statuses, kind, tier, scope } = {}) => selectJson('decisions', { status: statuses ?? status, kind, tier })
    .filter((d) => !scope || d.scope.length === 0 || d.scope.some((s) => scope.includes(s) || s === '*'));
  const putContract = (input) => {
    const c = normalizeContract(input);
    return tx(() => { stmts.putContract.run(c.id, c.hash, JSON.stringify(c)); appendEvent('contract.put', { id: c.id, hash: c.hash }); return c; });
  };
  const listContracts = () => selectJson('contracts');

  // ---- Probes, watermarks & retirements ----

  function isProbeBound(probeId, { includeProven = false } = {}) {
    const claimIds = linkedByJson('claims', 'id', 'state', includeProven ? [...STANDING_STATES] : ['LANDED', 'MOOT'], '$.requiredProbeIds', probeId).map((r) => r.id);
    const decisionIds = linkedByJson('decisions', 'id', 'status', ['live'], '$.probeIds', probeId).map((r) => r.id);
    return { bound: claimIds.length > 0 || decisionIds.length > 0, claimIds, decisionIds };
  }

  function putProbe(input, { allowSupersede = false } = {}) {
    const hasExplicitTier = input?.tier != null;
    const p = probeOf(input);
    return tx(() => {
      const existing = getProbe(p.id);
      if (existing && !allowSupersede && oracleOf(existing) !== oracleOf(p) && isProbeBound(p.id).bound) {
        throw new Error(`probe-immutable: probe ${p.id} is bound and cannot be rewritten in place; use --supersedes`);
      }
      if (existing?.readsUnsound && canonicalJson(existing.reads) === canonicalJson(p.reads)) p.readsUnsound = true;
      // Preserve existing supersededBy/demoted and explicit-less tier across concurrent updates.
      const row = db.prepare(`INSERT INTO probes (id, surface, holdout, flaky, json) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET surface=excluded.surface, holdout=excluded.holdout, flaky=excluded.flaky,
          json=CASE
            WHEN json_extract(probes.json, '$.supersededBy') IS NOT NULL AND json_extract(excluded.json, '$.supersededBy') IS NULL
              THEN json_set(excluded.json, '$.supersededBy', json_extract(probes.json, '$.supersededBy'), '$.tier', 'demoted')
            WHEN ? = 0 AND json_extract(probes.json, '$.tier') IS NOT NULL
              THEN json_set(excluded.json, '$.tier', json_extract(probes.json, '$.tier'))
            ELSE excluded.json
          END RETURNING json`).get(p.id, p.surface, p.holdout ? 1 : 0, p.flaky ? 1 : 0, JSON.stringify(p), hasExplicitTier ? 1 : 0);
      noteWrite();
      return parseRow(row);
    });
  }

  function rewriteDecisionProbes(map, cause) {
    const updated = [];
    for (const d of listDecisions({ statuses: ['live', 'assumed'] })) {
      const probeIds = [...new Set(d.probeIds.flatMap(map))];
      if (canonicalJson(probeIds) === canonicalJson(d.probeIds)) continue;
      db.prepare('UPDATE decisions SET json = ? WHERE id = ?').run(JSON.stringify({ ...d, probeIds }), d.id);
      updated.push(d.id);
    }
    if (updated.length) appendEvent('decision.probes_rewritten', { decisionIds: updated, cause, policyRevision: bumpPolicyRevision() });
    return updated;
  }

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

  const probeWatermarks = () => getMetaJson('probe_watermarks', '{}');
  const getProbeWatermark = (probeId) => (typeof probeWatermarks()[probeId] === 'number' ? probeWatermarks()[probeId] : null);
  function setProbeWatermark(probeId, value) {
    const v = Number(value);
    if (!Number.isFinite(v)) throw new RangeError(`Probe watermark must be a finite number: ${value}`);
    return tx(() => { setMetaJson('probe_watermarks', { ...probeWatermarks(), [requireText(probeId, 'probeId')]: v }); return v; });
  }

  const listRetirements = () => getMetaJson('sealed_retirements', '[]');
  function retireClaimsAndProbes({ id, wordId = null, claimIds = [], probeIds = [], files = [], sealed = false } = {}) {
    return tx(() => {
      const match = (pats, target) => pats.some((pat) => (pat.endsWith('*') ? target.startsWith(pat.slice(0, -1)) : target === pat));
      const matched = listClaims().filter((c) => match(claimIds, c.id));
      for (const c of matched) if (c.state !== 'RETIRED') transitionClaim(c.id, 'RETIRED', {}, { caller: 'owner', spendBudget: false, cause: 'retired' });
      const allProbes = probeIds.length ? selectJson('probes') : [];
      const drop = new Set(allProbes.filter((p) => match(probeIds, p.id)).map((p) => p.id));
      const dropAny = (pid) => drop.has(pid) || match(probeIds, pid);
      if (probeIds.length) {
        const ancestorChain = (pid) => {
          const chain = [];
          let cur = getProbe(pid);
          const seen = new Set();
          while (cur && !seen.has(cur.id)) {
            seen.add(cur.id);
            chain.push(cur.id);
            const prev = cur.supersedes ? getProbe(cur.supersedes) : null;
            if (!prev || prev.supersededBy !== cur.id) break;
            cur = prev;
          }
          return chain;
        };
        for (const c of listClaims()) {
          if (c.state === 'RETIRED') continue;
          if (!SETTLED_CLAIM_STATES.has(c.state) && c.state !== 'QUARANTINE') {
            const held = c.requiredProbeIds.flatMap(ancestorChain).find(dropAny);
            if (held) throw new Error(`probe-bound: cannot retire probe ${held} while active claim ${c.id} (${c.state}) requires it; retire or amend ${c.id} first`);
            continue;
          }
          if (!c.requiredProbeIds.some(dropAny)) continue;
          const nextIds = [...new Set(c.requiredProbeIds.flatMap((pid) => {
            if (!dropAny(pid)) return [pid];
            let cur = getProbe(pid)?.supersededBy ?? null;
            const seen = new Set([pid]);
            while (cur && !seen.has(cur) && dropAny(cur)) { seen.add(cur); cur = getProbe(cur)?.supersededBy ?? null; }
            return cur && !dropAny(cur) && getProbe(cur) ? [cur] : [];
          }))];
          if (nextIds.length || c.state === 'QUARANTINE') putClaim({ ...c, requiredProbeIds: nextIds }, { allowAmend: true });
          else transitionClaim(c.id, 'RETIRED', {}, { caller: 'owner', spendBudget: false, cause: 'probe-retired' });
        }
        rewriteDecisionProbes((pid) => (dropAny(pid) ? [] : [pid]), 'probe-retired');
        const updProbe = db.prepare('UPDATE probes SET json = ? WHERE id = ?');
        for (const p of allProbes) {
          if (!drop.has(p.id) && p.supersedes && dropAny(p.supersedes)) updProbe.run(JSON.stringify({ ...p, supersedes: null }), p.id);
        }
        const marks = { ...probeWatermarks() };
        let marksChanged = false;
        const delReceipts = db.prepare('DELETE FROM receipts WHERE probe_id = ?');
        const delProbe = db.prepare('DELETE FROM probes WHERE id = ?');
        for (const pid of drop) {
          delReceipts.run(pid);
          delProbe.run(pid);
          if (Object.hasOwn(marks, pid)) { delete marks[pid]; marksChanged = true; }
        }
        if (marksChanged) setMetaJson('probe_watermarks', marks);
      }
      const record = { id: id || `RET-${Date.now()}`, wordId, claimIds: matched.map((c) => c.id), probeIds: [...drop], files: [...files], sealed: Boolean(sealed), createdAt: new Date().toISOString() };
      setMetaJson('sealed_retirements', [...listRetirements(), record]);
      appendEvent('retirement.recorded', { id: record.id, wordId, claimIds: record.claimIds, probeIds: record.probeIds });
      return record;
    });
  }

  const listProbes = ({ includeHoldout = true, includeFlaky = false } = {}) => selectJson('probes').filter((p) => (includeHoldout || !p.holdout) && (includeFlaky || !p.flaky));
  function patchProbe(probeId, patch, eventType, eventPayload, setFlaky = false) {
    return tx(() => {
      const p = getProbe(probeId);
      if (!p) return null;
      const updated = { ...p, ...patch };
      db.prepare('UPDATE probes SET flaky = CASE WHEN ? THEN 1 ELSE flaky END, json = ? WHERE id = ?').run(setFlaky ? 1 : 0, JSON.stringify(updated), probeId);
      appendEvent(eventType, { probeId, ...eventPayload });
      return updated;
    });
  }
  const markProbeFlaky = (probeId, reason = '') => patchProbe(probeId, { flaky: true, flakyReason: reason }, 'probe.flaky_quarantined', { reason }, true);
  const markProbeReadsUnsound = (probeId, detail = {}) => patchProbe(probeId, { readsUnsound: true }, 'probe.reads_underdeclared', detail);

  // ---- Claims, changes, receipts & challenges ----

  function putClaim(input, { allowAmend = false } = {}) {
    const c = normalizeClaim(input);
    return tx(() => {
      const existing = getClaim(c.id);
      if (existing) {
        if (input.createdAt == null) c.createdAt = existing.createdAt;
        if (canonicalJson(normalizeClaim(existing)) === canonicalJson(c)) return existing;
        if (c.repairBudgetRemaining > existing.repairBudgetRemaining) {
          throw new Error(`Monotonic budget violation on ${c.id}: cannot replenish repairBudgetRemaining (${existing.repairBudgetRemaining} -> ${c.repairBudgetRemaining})`);
        }
      }
      if (existing && REWIND_GUARDED.has(existing.state) && REWIND_TARGETS.has(c.state) && !allowAmend) {
        throw new Error(`Cannot rewind terminal claim ${c.id} from ${existing.state} to ${c.state} without allowAmend`);
      }
      saveClaim(c);
      if (existing && allowAmend) appendEvent('claim.amended', { id: c.id, fromState: existing.state, toState: c.state });
      return c;
    });
  }
  const listClaims = ({ state, states, cluster } = {}) => selectJson('claims', { state: states ?? state, cluster });

  function transitionClaim(id, nextState, patch = {}, { caller = 'kernel', spendBudget = true, cause } = {}) {
    return tx(() => {
      const cur = getClaim(id);
      if (!cur) throw new Error(`Unknown claim: ${id}`);
      if (cur.state === 'QUARANTINE' && nextState !== 'QUARANTINE' && caller !== 'owner') {
        throw new Error(`Monotonic FSM violation: quarantined claim ${id} cannot re-enter ${nextState} without owner reset`);
      }
      if (cur.state === 'RETIRED' && nextState !== 'RETIRED' && caller !== 'owner') return cur;
      let nextBudget = patch.repairBudgetRemaining ?? cur.repairBudgetRemaining;
      const charged = nextState === 'REPAIR' && spendBudget !== false;
      if (charged) {
        if (cur.repairBudgetRemaining <= 0) throw new Error(`Dispute budget exhausted on ${id}: must transition to QUARANTINE, not REPAIR`);
        nextBudget = cur.repairBudgetRemaining - 1;
      }
      if (nextBudget > cur.repairBudgetRemaining && caller !== 'owner') throw new Error(`Monotonic budget violation on ${id}: budget cannot increase`);
      const updated = normalizeClaim({ ...cur, ...patch, state: nextState, repairBudgetRemaining: nextBudget });
      saveClaim(updated);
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
    stmts.putChange.run(ch.id, ch.claimId, ch.headCommit, JSON.stringify(ch));
    noteWrite();
    return ch;
  }
  const listChangesForClaim = (claimId) => selectJson('changes', { claim_id: claimId });

  function mintAndStoreReceipt(input) {
    const r = normalizeReceipt(input, KERNEL_MINT);
    const { lastInsertRowid } = stmts.putReceipt.run(r.id, r.evidenceKey, r.commitSha, r.probeId, r.passed ? 1 : 0, JSON.stringify(r));
    if (Number(lastInsertRowid) % RECEIPT_SWEEP_INTERVAL === 0) receiptSweepDue = true;
    if (Number(lastInsertRowid) % COMPACT_EVERY_WRITES === 0) compactDue = fullPassDue = true;
    noteWrite();
    return r;
  }
  const getCachedReceipt = (evidenceKey) => {
    const row = db.prepare('SELECT json FROM receipts WHERE evidence_key = ? ORDER BY rowid DESC LIMIT 1').get(evidenceKey);
    return row ? parseRow(row) : null;
  };
  const listReceiptsForCommit = (commitSha) => selectJson('receipts', { commit_sha: commitSha });

  function putChallenge(input, disposition) {
    if (!CHALLENGE_DISPOSITIONS.has(disposition)) throw new RangeError(`Invalid challenge disposition: ${disposition}`);
    const record = { ...normalizeChallenge(input), disposition };
    return tx(() => {
      stmts.putChallenge.run(record.id, record.claimId, disposition, JSON.stringify(record));
      appendEvent('challenge.recorded', { id: record.id, claimId: record.claimId, disposition });
      return record;
    });
  }
  const listChallenges = (claimId) => selectJson('challenges', claimId ? { claim_id: claimId } : {});

  // ---- Admissions journal ----

  const toAdmission = (row) => ({
    seq: Number(row.seq), changeId: row.change_id, claimId: row.claim_id, baseSha: row.base_sha,
    parentSha: row.parent_sha, integratedSha: row.integrated_sha, treeSha: row.tree_sha,
    ...(row.cleanup_seal && { cleanupSeal: row.cleanup_seal }),
  });

  function insertAdmission(input) {
    const a = Object.fromEntries(ADMISSION_FIELDS.map((k) => [k, requireText(input?.[k], k)]));
    if (input.cleanupSeal) a.cleanupSeal = input.cleanupSeal;
    const res = db.prepare('INSERT INTO admissions (change_id, claim_id, base_sha, parent_sha, integrated_sha, tree_sha, cleanup_seal, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(a.changeId, a.claimId, a.baseSha, a.parentSha, a.integratedSha, a.treeSha, a.cleanupSeal ?? null, new Date().toISOString());
    return { seq: Number(res.lastInsertRowid), ...a };
  }

  const recordAdmission = (input) => tx(() => {
    const admission = insertAdmission(input);
    db.prepare('UPDATE oracle_telemetry SET admissions = admissions + 1 WHERE id = 1').run();
    appendEvent('admission.recorded', admission);
    return admission;
  });
  const recordZeroRetest = () => db.prepare('UPDATE oracle_telemetry SET zero_retest = zero_retest + 1 WHERE id = 1').run();
  const promotedSeq = (verifiedHead) => verifiedHead ? Number(db.prepare('SELECT MAX(seq) AS seq FROM admissions WHERE integrated_sha = ?').get(verifiedHead)?.seq ?? 0) : 0;
  // Persist watermark so compacted-away or externally published verified heads never re-expose old admissions.
  const settledSeq = () => Math.max(promotedSeq(getMeta('verified_head', null)), getMetaInt('settled_admission_seq', 0));
  const listAdmissions = ({ afterSeq = 0, unpromotedOnly = false } = {}) => db.prepare('SELECT * FROM admissions WHERE seq > ? ORDER BY seq ASC')
    .all(Math.max(Number(afterSeq) || 0, unpromotedOnly ? settledSeq() : 0)).map(toAdmission);

  function replaceAdmissionsAfter({ verifiedHead = null, survivors = [], newCandidateHead, expectedCandidateHead } = {}) {
    return tx(() => {
      const current = getMeta('candidate_head', null);
      if (expectedCandidateHead !== undefined && current !== expectedCandidateHead) throw new Error(`CAS mismatch on candidate_head: expected ${expectedCandidateHead}, actual ${current}`);
      const removed = Number(db.prepare('DELETE FROM admissions WHERE seq > ?').run(promotedSeq(verifiedHead)).changes);
      const rows = survivors.map(insertAdmission);
      if (newCandidateHead && newCandidateHead !== current) setMetaCas('candidate_head', newCandidateHead, current);
      setMeta('settled_admission_seq', settledSeq());
      appendEvent('admissions.replaced', { verifiedHead, removed, survivorChangeIds: rows.map((r) => r.changeId), candidateHead: newCandidateHead ?? current });
      return rows;
    });
  }

  // ---- Token ledger, savings & snapshots ----

  function recordTokenUsage({ claimId = null, role, vendor, model, tokens = null, cacheHitTokens = 0, durationMs = 0, attemptId = null }) {
    const measured = typeof tokens === 'number' && Number.isFinite(tokens) ? Math.max(0, Math.floor(tokens)) : null;
    return tx(() => {
      const prior = attemptId ? db.prepare('SELECT id, tokens FROM token_ledger WHERE attempt_id = ?').get(attemptId) : null;
      if (prior && (prior.tokens !== null || measured === null)) return { deduped: true };
      if (prior) {
        db.prepare('UPDATE token_ledger SET vendor=?, model=?, tokens=?, cache_hit_tokens=?, duration_ms=? WHERE id=?')
          .run(vendor, model, measured, wholeNonNeg(cacheHitTokens), wholeNonNeg(durationMs), prior.id);
      } else {
        db.prepare('INSERT INTO token_ledger (claim_id, role, vendor, model, tokens, cache_hit_tokens, duration_ms, recorded_at, attempt_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(claimId, role, vendor, model, measured, wholeNonNeg(cacheHitTokens), wholeNonNeg(durationMs), new Date().toISOString(), attemptId);
      }
      const c = claimId ? getClaim(claimId) : null;
      if (c) saveClaim({ ...c, tokensUsed: c.tokensUsed + (measured ?? 0), handoffsUsed: c.handoffsUsed + (prior ? 0 : 1) });
      return { deduped: false };
    });
  }

  const recordDuplicateSaved = (claimId, savedByChangeId, estimatedTokensSaved = 15_000) => tx(() => {
    stmts.putSavings.run(claimId, savedByChangeId, wholeNonNeg(estimatedTokensSaved), new Date().toISOString());
    appendEvent('claim.collateral_saved', { claimId, savedByChangeId, estimatedTokensSaved });
  });
  const listSavings = () => db.prepare('SELECT claim_id, saved_by_change_id, estimated_tokens_saved FROM savings_ledger ORDER BY recorded_at ASC, claim_id ASC')
    .all().map((r) => ({ claimId: r.claim_id, savedByChangeId: r.saved_by_change_id, estimatedTokensSaved: Number(r.estimated_tokens_saved) }));

  function statusSnapshot() {
    const byState = Object.fromEntries(db.prepare('SELECT state, COUNT(*) AS n FROM claims GROUP BY state').all().map((r) => [r.state, Number(r.n)]));
    const landed = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(handoffs_used), 0) AS handoffs FROM claims WHERE state = 'LANDED'").get();
    const landedCount = Number(landed.n);
    const tok = db.prepare(`SELECT COALESCE(SUM(tokens),0) AS total, COALESCE(SUM(CASE WHEN tokens IS NOT NULL THEN cache_hit_tokens ELSE 0 END),0) AS cache,
      COUNT(*) AS calls, COALESCE(SUM(CASE WHEN tokens IS NULL THEN 1 ELSE 0 END),0) AS unmeasured,
      COUNT(DISTINCT CASE WHEN tokens IS NOT NULL THEN claim_id END) AS measuredClaims FROM token_ledger`).get();
    const sav = db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(estimated_tokens_saved),0) AS tokensSaved FROM savings_ledger').get();
    const chal = Object.fromEntries(db.prepare('SELECT disposition, COUNT(*) AS cnt FROM challenges GROUP BY disposition').all().map((r) => [r.disposition, Number(r.cnt)]));
    const totalTokens = Number(tok.total), agentCalls = Number(tok.calls), unmeasuredCalls = Number(tok.unmeasured), measuredCalls = agentCalls - unmeasuredCalls;
    return {
      frontier: getFrontier(), ...getPolicyState(),
      totalClaims: Object.values(byState).reduce((sum, n) => sum + n, 0), byState,
      verifiedCount: landedCount, provenCount: byState.PROVEN ?? 0, contestedCount: byState.CONTESTED ?? 0,
      quarantinedCount: byState.QUARANTINE ?? 0, mootCount: byState.MOOT ?? 0, retiredCount: byState.RETIRED ?? 0,
      agentCalls, measuredCalls, unmeasuredCalls, measuredAgentCalls: measuredCalls, unmeasuredAgentCalls: unmeasuredCalls, totalTokens,
      tokensPerMeasuredClaim: measuredCalls > 0 && Number(tok.measuredClaims) > 0 ? Math.round(totalTokens / Number(tok.measuredClaims)) : null,
      tokensPerVerifiedClaim: landedCount > 0 ? Math.round(totalTokens / landedCount) : 0,
      avgHandoffsPerVerifiedClaim: landedCount > 0 ? Number((Number(landed.handoffs) / landedCount).toFixed(2)) : 0,
      promptCacheHitRate: totalTokens > 0 ? Number((Number(tok.cache) / totalTokens).toFixed(3)) : 0,
      duplicateWorkSavedCount: Number(sav.count), estimatedTokensSaved: Number(sav.tokensSaved),
      nitpickNotesIgnored: chal.NOTE ?? 0, blockingChallengesProven: chal.BLOCK ?? 0, contestedChallenges: chal.CONTESTED ?? 0,
      TERMINAL_OR_ISOLATED: [...TERMINAL_OR_ISOLATED_STATES],
    };
  }

  function oracleMetrics() {
    const t = db.prepare('SELECT * FROM oracle_telemetry WHERE id = 1').get() ?? {};
    const ms = db.prepare("SELECT IFNULL(json_extract(json, '$.durationMs'), 0) AS ms FROM receipts ORDER BY ms ASC").all().map((r) => Number(r.ms));
    const mid = ms.length >> 1;
    return {
      totalReceipts: Number(t.receipts ?? 0), passReceipts: Number(t.pass ?? 0), failReceipts: Number(t.fail ?? 0), unknownReceipts: Number(t.unknown ?? 0),
      flakyProbes: Number(db.prepare('SELECT COUNT(*) AS n FROM probes WHERE flaky = 1').get().n),
      medianProbeMs: ms.length === 0 ? 0 : ms.length % 2 ? ms[mid] : Math.round((ms[mid - 1] + ms[mid]) / 2),
      totalProbeMs: Number(t.probe_ms ?? 0), totalAdmissions: Number(t.admissions ?? 0), zeroRetestAdmissions: Number(t.zero_retest ?? 0),
    };
  }

  // ---- Retention: event log rotation, witness pruning & compaction ----

  function rotateEvents(maxLines, maxBytes) {
    let size = 0;
    try { size = fs.statSync(eventsPath).size; } catch { return false; }
    if (size <= maxBytes) return false;
    const lines = fs.readFileSync(eventsPath, 'utf8').split('\n').filter(Boolean);
    const keep = Math.max(1, Math.floor(maxLines));
    if (lines.length <= keep) return false;
    const seg = (n) => path.join(rootDir, `events.${n}.jsonl.gz`);
    if (fs.existsSync(seg(1))) fs.renameSync(seg(1), seg(2));
    fs.writeFileSync(seg(1), zlib.gzipSync(`${lines.slice(0, lines.length - keep).join('\n')}\n`));
    fs.writeFileSync(`${eventsPath}.tmp`, `${lines.slice(lines.length - keep).join('\n')}\n`);
    fs.renameSync(`${eventsPath}.tmp`, eventsPath);
    return true;
  }

  function pruneWitnessFiles({ pinned, referenced, witnessByteBudget, witnessGraceMs }) {
    const witnessDir = path.join(rootDir, 'witness');
    let names = [];
    try { names = fs.readdirSync(witnessDir).filter((n) => /^rcpt-.*\.log$/.test(n)); } catch { return 0; }
    const now = Date.now(), history = [];
    let removed = 0;
    const unlink = (file) => { try { fs.unlinkSync(file); removed++; } catch { /* already gone */ } };
    for (const name of names) {
      if (pinned.has(name)) continue;
      const file = path.join(witnessDir, name), stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat) continue;
      if (referenced.has(name)) history.push({ file, size: stat.size, mtimeMs: stat.mtimeMs });
      else if (now - stat.mtimeMs >= witnessGraceMs) unlink(file);
    }
    let bytes = history.reduce((sum, e) => sum + e.size, 0);
    for (const entry of history.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
      if (bytes <= witnessByteBudget) break;
      unlink(entry.file);
      bytes -= entry.size;
    }
    return removed;
  }

  function compact({
    maxReceiptsPerProbe = 2, maxEventsLines = 2000, maxEventsBytes = 2 * 1024 * 1024,
    witnessByteBudget = 4 * 1024 * 1024, witnessGraceMs = 60_000, walTruncateMinBytes = 0, report = true,
  } = {}) {
    if (txDepth > 0) throw new Error('compact() cannot run inside a transaction');
    if (compacting) return null;
    compacting = true; receiptSweepDue = false; compactDue = false; compactedAt = writes;
    const stats = { admissions: 0, changes: 0, receipts: 0, witnessFiles: 0, eventsRotated: false, walTruncated: false };
    try {
      const deleted = (query, ...args) => Number(db.prepare(query).run(...args).changes);
      const witnessNames = (query, ...args) => new Set(db.prepare(query).all(...args).filter((r) => r.file).map((r) => path.basename(String(r.file))));
      let pinned, referenced;
      tx(() => {
        const { verifiedHead, candidateHead } = getFrontier(), heads = [verifiedHead ?? '', candidateHead ?? ''];
        const settled = settledSeq();
        if (settled !== getMetaInt('settled_admission_seq', 0)) setMeta('settled_admission_seq', settled);
        const cut = db.prepare('SELECT seq FROM admissions WHERE seq <= ? ORDER BY seq DESC LIMIT 1 OFFSET ?').get(settled, HISTORY_WINDOW);
        if (cut) stats.admissions = deleted('DELETE FROM admissions WHERE seq <= ? AND integrated_sha NOT IN (?, ?)', cut.seq, ...heads);
        stats.changes = deleted(`DELETE FROM changes WHERE rowid NOT IN (SELECT rowid FROM changes ORDER BY rowid DESC LIMIT ?)
          AND id NOT IN (SELECT change_id FROM admissions)
          AND rowid NOT IN (SELECT MAX(ch.rowid) FROM changes ch JOIN claims cl ON cl.id = ch.claim_id WHERE cl.state IN (${marks(ACTIVE_STATES)}) GROUP BY ch.claim_id)`, HISTORY_WINDOW, ...ACTIVE_STATES);
        const holders = [...ACTIVE_STATES, 'QUARANTINE'];
        stats.receipts = deleted(`WITH ranked AS (
            SELECT rowid AS seq, commit_sha, probe_id, json_extract(json, '$.verdict') AS verdict,
              ROW_NUMBER() OVER (PARTITION BY probe_id ORDER BY rowid DESC) AS recent,
              ROW_NUMBER() OVER (PARTITION BY commit_sha, probe_id ORDER BY rowid DESC) AS local FROM receipts
          ), live AS (
            SELECT seq, commit_sha, probe_id FROM ranked
            WHERE local <= ? AND (recent <= ? OR commit_sha IN (?, ?) OR commit_sha IN (
              SELECT ch.head_commit FROM changes ch JOIN claims cl ON cl.id = ch.claim_id WHERE cl.state IN (${marks(ACTIVE_STATES)})))
          ), keep AS (
            SELECT seq FROM live
            UNION ALL SELECT MAX(seq) FROM ranked WHERE verdict IN ('PASS', 'FAIL')
              AND (commit_sha, probe_id) IN (SELECT commit_sha, probe_id FROM live) GROUP BY commit_sha, probe_id, verdict
            UNION ALL SELECT rowid FROM receipts WHERE json_extract(json, '$.witnessPath') IN (
              SELECT json_extract(json, '$.lastWitnessPath') FROM claims WHERE state IN (${marks(holders)}) AND json_extract(json, '$.lastWitnessPath') <> '')
          )
          DELETE FROM receipts WHERE rowid NOT IN (
            SELECT seq FROM keep UNION ALL SELECT MAX(rowid) FROM receipts WHERE evidence_key IN (
              SELECT evidence_key FROM receipts WHERE rowid IN (SELECT seq FROM keep)) GROUP BY evidence_key)`,
        RECEIPTS_PER_COMMIT_PROBE, Math.max(1, Math.floor(maxReceiptsPerProbe)), ...heads, ...ACTIVE_STATES, ...holders);
        pinned = witnessNames(`SELECT json_extract(json, '$.lastWitnessPath') AS file FROM claims WHERE state IN (${marks(holders)})`, ...holders);
        referenced = witnessNames("SELECT json_extract(json, '$.witnessPath') AS file FROM receipts");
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
        try { db.exec('PRAGMA busy_timeout = 0'); stats.walTruncated = Number(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy) === 0; }
        catch { /* next compaction truncates */ } finally { db.exec(`PRAGMA busy_timeout = ${busyMs}`); }
      }
      return stats;
    } finally { compacting = false; }
  }

  const close = () => { flushEvents(); db.close(); };

  return {
    rootDir, dbPath, eventsPath, tx, appendEvent, close, compact,
    getFrontier, setCandidateHead: (sha, expected) => setMetaCas('candidate_head', sha, expected),
    setVerifiedHead, beginCertification, getPolicyState, markNorthStarClean,
    recordConfirmedDecisionText: (decisionId, textSha256) => setMeta(`confirmed_text:${decisionId}`, String(textSha256)),
    getConfirmedDecisionTextSha: (decisionId) => getMeta(`confirmed_text:${decisionId}`, null),
    getWaveEntropyHistory, recordWaveEntropy, authorizeGrowth, getEntropyAnchor, setEntropyAnchor,
    putDecision, getDecision, listDecisions,
    putContract, getContract, listContracts,
    putProbe, getProbe, listProbes, isProbeBound, supersedeProbe,
    getProbeWatermark, setProbeWatermark, retireClaimsAndProbes, listRetirements,
    markProbeFlaky, markProbeReadsUnsound,
    putClaim, getClaim, listClaims, transitionClaim,
    putChange, getChange, listChangesForClaim,
    mintAndStoreReceipt, getCachedReceipt, listReceiptsForCommit,
    putChallenge, listChallenges,
    recordAdmission, recordZeroRetest, listAdmissions, replaceAdmissionsAfter,
    recordTokenUsage, recordDuplicateSaved, listSavings,
    statusSnapshot, summary: statusSnapshot, oracleMetrics,
  };
}

// ---- ACID SQLite cross-repo upstream feedback inbox (fail-closed) ----

const FEEDBACK_DDL = `CREATE TABLE IF NOT EXISTS feedback_events (
  id TEXT PRIMARY KEY, fingerprint TEXT UNIQUE NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, json TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_feedback_status ON feedback_events (status);`;

function resolveFeedbackStorePath(stateDir, cfg = null, dir = null) {
  return path.join(path.resolve(dir || process.env.SELF_LOOP_FEEDBACK_DIR || cfg?.feedback?.dir || path.join(stateDir, 'feedback')), 'feedback.sqlite');
}
function validateFeedbackStatus(status, allowAll = false) {
  if (!FEEDBACK_STATUSES.includes(status)) throw new RangeError(`Invalid feedback status: ${String(status)} (expected one of ${FEEDBACK_STATUSES.join(', ')}${allowAll ? ', all' : ''})`);
}
function withFeedbackDb({ stateDir, cfg = null, dir = null, write = false, requireExists = false, busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS }, fn) {
  const file = resolveFeedbackStorePath(stateDir, cfg, dir);
  if (requireExists && !fs.existsSync(file)) return null;
  const busyMs = normalizeBusyMs(busyTimeoutMs), db = openWalDb(file, busyMs, FEEDBACK_DDL, { write });
  try { return write ? runImmediateTx(db, busyMs, () => fn(db)) : retryBusyWithTimeout(() => fn(db), busyMs); }
  finally { try { db.close(); } catch { /* preserve original error */ } }
}
const saveFeedbackRow = (db, entry) => db.prepare('UPDATE feedback_events SET status = ?, json = ? WHERE id = ?').run(entry.status, JSON.stringify(entry), entry.id);

export function recordFeedbackEvent({
  repoDir, stateDir, cfg = null, dir = null, kind, operation = '', reason = '', title, summary = '',
  kernelVersion = null, upstreamIssueUrl = null,
}) {
  if (!FEEDBACK_KINDS.has(kind)) throw new RangeError(`Invalid feedback kind: ${String(kind)} (expected one of ${[...FEEDBACK_KINDS].join(', ')})`);
  const safeOp = scrubFeedbackText(operation), safeReason = scrubFeedbackText(reason);
  const rawTitle = String(title ?? '').trim();
  if (!rawTitle) throw new TypeError('feedback.title must be a non-empty string');
  const cleanTitle = scrubFeedbackText(rawTitle), cleanSummary = scrubFeedbackText(summary);
  const fingerprint = sha256([kind, safeOp, safeReason, cleanTitle.toLowerCase().replace(/\s+/g, ' ')]);
  const now = new Date().toISOString();
  const repoLabel = repoDir ? `${path.basename(path.resolve(repoDir))}-${sha256(path.resolve(repoDir)).slice(0, 6)}` : 'unknown';

  return withFeedbackDb({ stateDir, cfg, dir, write: true }, (db) => {
    const row = db.prepare('SELECT json FROM feedback_events WHERE fingerprint = ?').get(fingerprint);
    if (row) {
      const existing = parseRow(row);
      const repos = Array.isArray(existing.affectedRepos) ? existing.affectedRepos : [];
      if (!repos.includes(repoLabel)) repos.push(repoLabel);
      const reopened = existing.status === 'resolved';
      Object.assign(existing, {
        occurrences: (existing.occurrences ?? 1) + 1, lastSeenAt: now, summary: existing.summary || cleanSummary,
        kernelVersion: kernelVersion || existing.kernelVersion, upstreamIssueUrl: upstreamIssueUrl || existing.upstreamIssueUrl,
        affectedRepos: repos, status: reopened ? 'open' : existing.status,
        recurrencesAfterFix: (existing.recurrencesAfterFix ?? 0) + (reopened ? 1 : 0),
      });
      saveFeedbackRow(db, existing);
      return existing;
    }
    const entry = {
      id: `FB-${fingerprint.slice(0, 10)}`, fingerprint, kind, operation: safeOp, reason: safeReason,
      title: cleanTitle, summary: cleanSummary, kernelVersion: kernelVersion ?? null, status: 'open',
      occurrences: 1, recurrencesAfterFix: 0, affectedRepos: [repoLabel], linkedClaimId: null,
      upstreamIssueUrl: upstreamIssueUrl ?? null, firstSeenAt: now, lastSeenAt: now,
    };
    db.prepare('INSERT INTO feedback_events (id, fingerprint, kind, status, json) VALUES (?, ?, ?, ?, ?)')
      .run(entry.id, entry.fingerprint, entry.kind, entry.status, JSON.stringify(entry));
    return entry;
  });
}

export function listFeedbackEvents({ stateDir, cfg = null, dir = null, status = 'all' } = {}) {
  const filterStatus = status === undefined || status === null || status === 'all' ? null : status;
  if (filterStatus !== null) validateFeedbackStatus(filterStatus, true);
  return withFeedbackDb({ stateDir, cfg, dir, write: false, requireExists: true }, (db) => (
    selectJsonRows(db, 'feedback_events', filterStatus !== null ? { status: filterStatus } : {})
  )) ?? [];
}

export function updateFeedbackEvent({ stateDir, cfg = null, dir = null, id, patch = {} }) {
  if (patch.status !== undefined) validateFeedbackStatus(patch.status, false);
  return withFeedbackDb({ stateDir, cfg, dir, write: true, requireExists: true }, (db) => {
    const row = db.prepare('SELECT json FROM feedback_events WHERE id = ?').get(id);
    if (!row) return null;
    const entry = parseRow(row);
    for (const key of ['status', 'linkedClaimId', 'upstreamIssueUrl']) if (patch[key] !== undefined) entry[key] = patch[key];
    if (patch.note !== undefined) entry.resolutionNote = scrubFeedbackText(patch.note);
    entry.lastSeenAt = new Date().toISOString();
    saveFeedbackRow(db, entry);
    return entry;
  });
}
