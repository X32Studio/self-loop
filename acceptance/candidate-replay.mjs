import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, readdirSync, existsSync, lstatSync } from 'node:fs';
import { basename, dirname, join, resolve, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';

const candidateRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const requireThat = (ok, code) => { if (!ok) throw new Error(code); };
const rows = bytes => bytes.toString('utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' }, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
const scalar = s => typeof s === 'string' && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(s);
const tupleKey = tuple => JSON.stringify(tuple);
const compare = (a, b) => { for (let i = 0; i < a.length; i++) { if (a[i] === b[i]) continue; if (typeof a[i] === 'number') return a[i] - b[i]; const aa = Array.from(a[i], c => c.codePointAt(0)), bb = Array.from(b[i], c => c.codePointAt(0)); for (let j = 0; j < Math.min(aa.length, bb.length); j++) if (aa[j] !== bb[j]) return aa[j] - bb[j]; return aa.length - bb.length; } return 0; };
export function wordsDigest(tuples) {
  for (const t of tuples) requireThat(Array.isArray(t) && t.length === 4 && ['claude', 'codex'].includes(t[0]) && scalar(t[1]) && t[1].length && Number.isSafeInteger(t[2]) && t[2] >= 0 && /^[a-f0-9]{64}$/.test(t[3]), 'INVALID_IDENTITY');
  return sha('ir/2/words\n' + JSON.stringify([...tuples].sort(compare)));
}
function checkedFile(ref) {
  requireThat(ref && isAbsolute(ref.path) && Number.isSafeInteger(ref.bytes) && ref.bytes >= 0 && /^[a-f0-9]{64}$/.test(ref.sha256), 'INVALID_FILE_REF');
  let bytes;
  try { requireThat(lstatSync(ref.path).isFile(), 'NONREGULAR_INPUT'); bytes = readFileSync(ref.path); }
  catch { throw new Error('UNREADABLE_INPUT'); }
  requireThat(bytes.length === ref.bytes && sha(bytes) === ref.sha256, 'INPUT_DRIFT');
  return bytes;
}
function loadCut(inputPath) {
  requireThat(typeof inputPath === 'string' && inputPath.length > 0, 'SELF_LOOP_REPLAY_INPUT_REQUIRED');
  const raw = readFileSync(inputPath), m = JSON.parse(raw);
  requireThat(m.schema === 'candidate-replay-input/1' && typeof m.synthetic === 'boolean' && ['Spark', 'Mac'].includes(m.environment) && ['BASE', 'DELTA'].includes(m.kind), 'INVALID_MANIFEST');
  requireThat(m.candidate && /^[a-f0-9]{40}$/.test(m.candidate.commit) && /^[a-f0-9]{40}$/.test(m.candidate.tree), 'CANDIDATE_REQUIRED');
  requireThat(Array.isArray(m.projectRoots) && m.projectRoots.length > 0 && m.projectRoots.every(isAbsolute), 'PROJECT_ROOTS_REQUIRED');
  for (const key of ['inventory', 'pending', 'captures', 'sourceBindings', 'expected', 'nonowner']) requireThat(Array.isArray(m[key]), 'MISSING_' + key);
  wordsDigest(m.expected); wordsDigest(m.nonowner);
  const ids = new Set();
  const sources = m.inventory.map(s => {
    requireThat(scalar(s.sourceId) && s.sourceId.length && !ids.has(s.sourceId) && ['claude', 'codex'].includes(s.provider), 'INVALID_INVENTORY'); ids.add(s.sourceId);
    requireThat(s.status === 'readable' && s.reason === null, 'UNREADABLE_SCOPE_REQUIRES_ROOT_LIMIT');
    return checkedFile(s);
  });
  const pendingKeys = new Set();
  const pending = m.pending.map(p => {
    requireThat(/^(?:[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.test(p.key) && !pendingKeys.has(p.key) && ['retained', 'reconciled', 'discarded'].includes(p.expected), 'INVALID_PENDING');
    pendingKeys.add(p.key); const b = checkedFile(p); const v = JSON.parse(b); requireThat(typeof v.text === 'string' && typeof v.session === 'string', 'UNREADABLE_PENDING'); return b;
  });
  const bindings = new Map();
  for (const b of m.sourceBindings) {
    requireThat(scalar(b.id) && b.id.length && ['claude', 'codex'].includes(b.provider) && scalar(b.session) && Number.isSafeInteger(b.sourceRecordOrdinal) && b.sourceRecordOrdinal >= 0, 'INVALID_BINDING');
    const key = JSON.stringify([b.id, b.provider, b.session]); requireThat(!bindings.has(key), 'AMBIGUOUS_BINDING'); bindings.set(key, b.sourceRecordOrdinal);
  }
  const words = checkedFile(m.words), marks = checkedFile(m.marks);
  rows(words); rows(marks);
  return { m, raw, sources, pending, words, marks, bindings };
}
function cutWithParent(inputPath) {
  const cut = loadCut(inputPath), { m } = cut;
  if (m.kind === 'BASE') requireThat(m.parent === null, 'BASE_PARENT');
  else {
    requireThat(m.parent && isAbsolute(m.parent.path) && /^[a-f0-9]{64}$/.test(m.parent.sha256), 'DELTA_PARENT_REQUIRED');
    const base = loadCut(m.parent.path);
    requireThat(sha(base.raw) === m.parent.sha256 && base.m.kind === 'BASE' && base.m.parent === null && base.m.environment === m.environment && JSON.stringify(base.m.candidate) === JSON.stringify(m.candidate), 'DELTA_PARENT_MISMATCH');
    for (const k of ['words', 'marks']) requireThat(cut[k].subarray(0, base[k].length).equals(base[k]), 'DELTA_NOT_APPEND_ONLY');
    for (let i = 0; i < base.m.inventory.length; i++) {
      const j = m.inventory.findIndex(s => s.sourceId === base.m.inventory[i].sourceId && s.provider === base.m.inventory[i].provider);
      requireThat(j >= 0 && cut.sources[j].subarray(0, base.sources[i].length).equals(base.sources[i]), 'DELTA_SOURCE_LOSS');
    }
    for (const p of base.m.pending) requireThat(m.pending.some(q => q.key === p.key && q.sha256 === p.sha256), 'DELTA_PENDING_UNACCOUNTED');
    cut.base = base;
  }
  return cut;
}
export function assertReplayUnchanged(inputPath = process.env.SELF_LOOP_REPLAY_INPUT) {
  const cut = cutWithParent(inputPath);
  return { inputSha256: sha(cut.raw), ledgerSha256: sha(cut.words), marksSha256: sha(cut.marks) };
}
export async function replayCandidate({ inputPath = process.env.SELF_LOOP_REPLAY_INPUT, scratchRoot = tmpdir() } = {}) {
  const cut = cutWithParent(inputPath), { m } = cut;
  requireThat(git(candidateRoot, 'rev-parse', 'HEAD') === m.candidate.commit && git(candidateRoot, 'rev-parse', 'HEAD^{tree}') === m.candidate.tree, 'CANDIDATE_MISMATCH');
  if (!m.synthetic) requireThat(git(candidateRoot, 'status', '--porcelain').length === 0, 'PRODUCTION_REQUIRES_CLEAN_CANDIDATE');
  const temp = mkdtempSync(join(scratchRoot, 'candidate-replay-'));
  try {
    const records = join(temp, 'records'), claudeHome = join(temp, 'claude'), codexHome = join(temp, 'codex');
    mkdirSync(join(records, 'owner'), { recursive: true });
    git(records, 'init', '-q'); git(records, 'config', 'user.name', 'Synthetic replay'); git(records, 'config', 'user.email', 'replay@invalid'); git(records, 'config', 'core.hooksPath', '/dev/null'); git(records, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(records, 'owner/words.jsonl'), cut.words); writeFileSync(join(records, 'owner/word-marks.jsonl'), cut.marks);
    git(records, 'add', 'owner'); git(records, 'commit', '-qm', 'Isolated replay cut');
    const copies = new Map();
    for (let i = 0; i < m.inventory.length; i++) {
      const s = m.inventory[i], dir = s.provider === 'claude' ? join(claudeHome, 'projects', String(i)) : join(codexHome, 'sessions');
      mkdirSync(dir, { recursive: true }); const path = join(dir, s.provider === 'claude' ? basename(s.path) : i + '.jsonl'); writeFileSync(path, cut.sources[i]); copies.set(s.path, path);
    }
    const pendingDir = join(records, '.git/self-loop-owner-pending'); mkdirSync(pendingDir, { recursive: true });
    m.pending.forEach((p, i) => writeFileSync(join(pendingDir, p.key + '.json'), cut.pending[i]));
    const lib = await import('../scripts/lib/owner-words.mjs');
    const { hookWord } = await import('../scripts/owner-words.mjs');
    const captureKeys = [];
    for (const c of m.captures) {
      requireThat(c.input && (c.expectedPendingKey === null || /^[a-f0-9]{64}$/.test(c.expectedPendingKey)), 'INVALID_CAPTURE');
      requireThat(['retained', 'reconciled', 'discarded', 'rejected'].includes(c.expectedDisposition), 'CAPTURE_DISPOSITION_REQUIRED');
      const input = { ...c.input };
      if (input.transcript_path) { requireThat(copies.has(input.transcript_path), 'CAPTURE_OUTSIDE_INVENTORY'); input.transcript_path = copies.get(input.transcript_path); }
      const word = hookWord(input, m.projectRoots, records, {});
      const path = word ? lib.queueOwnerPrompt(records, { ...word, text: input.prompt }) : null;
      requireThat((path ? lib.pendingKey({ path }) : null) === c.expectedPendingKey, 'CAPTURE_KEY_MISMATCH');
      if (path) captureKeys.push(c.expectedPendingKey);
      if (word && input.transcript_path) lib.syncClaudePromptSession(records, m.projectRoots, input);
    }
    const found = lib.transcriptWords(m.projectRoots, { claudeHome, codexHome });
    lib.appendWords(records, found); lib.reconcileOwnerPrompts(records, found);
    const first = readFileSync(join(records, 'owner/words.jsonl'));
    lib.appendWords(records, lib.transcriptWords(m.projectRoots, { claudeHome, codexHome }));
    requireThat(first.equals(readFileSync(join(records, 'owner/words.jsonl'))), 'SYNC_NOT_IDEMPOTENT');
    requireThat(cut.marks.equals(readFileSync(join(records, 'owner/word-marks.jsonl'))), 'MARKS_CHANGED');
    const marks = new Map(rows(cut.marks).map(r => [r.id, r.as]));
    const actual = [], all = [];
    for (const w of rows(first)) {
      const key = JSON.stringify([w.id, w.source, w.session]);
      requireThat(cut.bindings.has(key), 'UNMAPPED_ACTUAL_IDENTITY');
      requireThat(typeof w.text === 'string' && w.sha256 === sha(w.text), 'ACTUAL_TEXT_DIGEST');
      const tuple = [w.source, w.session, cut.bindings.get(key), sha(w.text)]; all.push(tuple);
      if (marks.get(w.id) !== 'not-owner') actual.push(tuple);
    }
    const expectedSet = new Set(m.expected.map(tupleKey)), actualSet = new Set(actual.map(tupleKey)), nonowner = new Set(m.nonowner.map(tupleKey));
    let pendingMismatch = 0;
    for (const p of m.pending) {
      const retained = existsSync(join(pendingDir, p.key + '.json')), discarded = existsSync(join(pendingDir, 'discarded', p.key + '.json'));
      if (!(p.expected === 'retained' ? retained && !discarded : p.expected === 'discarded' ? !retained && discarded : !retained && !discarded)) pendingMismatch++;
    }
    for (const c of m.captures) {
      const key = c.expectedPendingKey;
      const retained = key !== null && existsSync(join(pendingDir, key + '.json'));
      const discarded = key !== null && existsSync(join(pendingDir, 'discarded', key + '.json'));
      if (!(c.expectedDisposition === 'rejected' ? key === null : c.expectedDisposition === 'retained' ? retained && !discarded : c.expectedDisposition === 'discarded' ? !retained && discarded : key !== null && !retained && !discarded)) pendingMismatch++;
    }
    const knownPending = new Set([...m.pending.map(p => p.key), ...captureKeys]);
    for (const f of readdirSync(pendingDir).filter(f => f.endsWith('.json'))) if (!knownPending.has(f.slice(0, -5))) pendingMismatch++;
    const end = assertReplayUnchanged(inputPath);
    requireThat(end.inputSha256 === sha(cut.raw), 'MANIFEST_DRIFT');
    const result = { schema: 'candidate-replay-result/1', synthetic: m.synthetic, environment: m.environment, kind: m.kind,
      inputSha256: sha(cut.raw), ledgerSha256: sha(cut.words), marksSha256: sha(cut.marks),
      expectedSortedDigest: wordsDigest(m.expected), actualSortedDigest: wordsDigest(actual), expectedCount: m.expected.length, actualCount: actual.length,
      missing: [...expectedSet].filter(k => !actualSet.has(k)).length, extra: [...actualSet].filter(k => !expectedSet.has(k)).length,
      markedNonowner: actual.filter(t => nonowner.has(tupleKey(t))).length,
      duplicates: (m.expected.length - expectedSet.size) + (all.length - new Set(all.map(tupleKey)).size), pendingMismatch, unreadable: 0, sourceUnchanged: true, liveWrites: false };
    result.pass = result.expectedSortedDigest === result.actualSortedDigest && ['missing', 'extra', 'markedNonowner', 'duplicates', 'pendingMismatch'].every(k => result[k] === 0);
    return result;
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  test('candidate owner-word replay requires a pinned private input', async () => {
    const result = await replayCandidate();
    assert.equal(result.pass, true, JSON.stringify(result));
    console.log(JSON.stringify(result));
  });
}
