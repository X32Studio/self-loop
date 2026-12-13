// F-0012, F-0015, D-0060
import { gunzipSync } from 'node:zlib';
import { HANDOFF_ID } from './plan-lineage.mjs';

const AUDIT_STEP_RE = /^(?:evidence|sealed\/judge)\/(\d{4})\/([a-z]+(?:-[a-z]+)*)-\d+-audit\.json$/;
const MAX_AUDIT_PARSE_BYTES = 1048576, AUDIT_SLICE_BYTES = 65536, AUDIT_META_KEYS = new Set(['id', 'nonce', 'agent']);

export function indexAuditFiles(files) {
  const byStep = new Map();
  for (const f of files) {
    const m = AUDIT_STEP_RE.exec(f);
    if (!m) continue;
    const key = `${m[1]}/${m[2]}`;
    (byStep.get(key) ?? byStep.set(key, []).get(key)).push(f);
  }
  return byStep;
}

const stepKeyOf = w => Number.isInteger(w.round) && typeof w.step === 'string' && w.step
  ? `${String(w.round).padStart(4, '0')}/${w.step}`
  : (m => m ? `${m[1]}/${m[2]}${m[3]}` : null)(HANDOFF_ID.exec(w.id ?? ''));

function skipJsonString(src, i) {
  for (i++; i < src.length; i++) { if (src[i] === '\\') i++; else if (src[i] === '"') return i + 1; }
  return src.length;
}

function extractTopLevelFields(src) {
  const found = {};
  for (let i = 0, depth = 0; i < src.length && Object.keys(found).length < AUDIT_META_KEYS.size;) {
    const ch = src[i];
    if (ch === '{' || ch === '[') { depth++; i++; continue; }
    if (ch === '}' || ch === ']') { depth--; i++; continue; }
    if (ch !== '"') { i++; continue; }
    const end = skipJsonString(src, i);
    if (depth !== 1) { i = end; continue; }
    let j = end;
    while (j < src.length && /\s/.test(src[j])) j++;
    if (src[j] !== ':') { i = end; continue; }
    let key; try { key = JSON.parse(src.slice(i, end)); } catch { i = end; continue; }
    for (j++; j < src.length && /\s/.test(src[j]); j++);
    if (!AUDIT_META_KEYS.has(key)) { i = j; continue; }
    if (src[j] === '"') { const ve = skipJsonString(src, j); try { found[key] = JSON.parse(src.slice(j, ve)); } catch {} i = ve; }
    else if (src[j] === '{') {
      let d = 0, k = j;
      while (k < src.length) {
        if (src[k] === '"') k = skipJsonString(src, k);
        else if (src[k] === '{') { d++; k++; }
        else if (src[k] === '}') { k++; if (--d === 0) break; }
        else k++;
      }
      if (d === 0) { try { found[key] = JSON.parse(src.slice(j, k)); } catch {} i = k; } else i = j + 1;
    } else {
      const m = /^(?:null|true|false|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(src.slice(j));
      if (m) { try { found[key] = JSON.parse(m[0]); } catch {} i = j + m[0].length; } else i = j;
    }
  }
  return found;
}

function readAuditMeta(state, file) {
  const raw = state.bytes?.(file), buf = raw == null ? null : (Buffer.isBuffer(raw) ? raw : Buffer.from(raw));
  if (!buf) { const txt = state.read(file); if (!txt) return null; try { return JSON.parse(txt); } catch { return null; } }
  if (buf.length <= MAX_AUDIT_PARSE_BYTES) { try { return JSON.parse(buf.toString('utf8')); } catch { return null; } }
  const head = extractTopLevelFields(buf.subarray(0, AUDIT_SLICE_BYTES).toString('utf8'));
  if (head.id !== undefined && head.agent !== undefined) return head;
  const tail = buf.subarray(Math.max(0, buf.length - AUDIT_SLICE_BYTES)).toString('utf8'), close = tail.lastIndexOf(']');
  return close >= 0 ? { ...extractTopLevelFields(`{${tail.slice(close + 1)}`), ...head } : head;
}

export function terminalAttempt(state, w, auditByStep) {
  const key = stepKeyOf(w), candidates = key ? (auditByStep.get(key) ?? []) : [];
  return candidates.some(f => {
    const audit = readAuditMeta(state, f);
    if (!audit || audit.id !== w.id || !audit.agent?.session) return false;
    if (typeof audit.nonce === 'string') return audit.nonce === w.nonce;
    if (audit.nonce !== undefined) return false;
    const log = f.replace(/-audit\.json$/, '.log.gz');
    return state.files.has(log) && gunzipSync(state.bytes(log)).toString('utf8').includes(w.nonce);
  });
}
