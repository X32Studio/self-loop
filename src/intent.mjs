// Layer 1 · Intent ledger: owner-origin filter, write fences, witness check & deterministic NORTH_STAR.md.
import fs from 'node:fs';
import path from 'node:path';
import { scopeCovers, sha256 } from './schema.mjs';

const OWNER_ROLES = new Set(['owner', 'user', 'human']);
export const ENVELOPE_RULES = [
  ['paseo-agent-envelope', /<paseo-(?:message|system)\b/i],
  ['system-message-envelope', /<SYSTEM_MESSAGE>/],
  ['orca-worker-prompt', /You are working inside Orca, a multi-agent IDE\.\s+You are a dispatched worker/],
  ['orca-terminal-mail', /^\s*─{2,} From: TERM_[0-9A-Fa-f-]+ \(term_/m],
  ['self-loop-child-prompt', /self-loop call R-[\w.-]+\s*·\s*nonce\b/],
  ['machine-role-tag', /<\/?(?:system|assistant|agent|subagent|developer)(?=[\s>/])[^<>]*>/i],
];

const NORTH_STAR_SECTIONS = [
  ['Goals', ['goal']],
  ['Hard Invariants', ['invariant']],
  ['Explicit Non-Goals', ['non-goal']],
  ['Core User Journeys', ['journey']],
  ['Preferences & Threat Model', ['preference', 'threat']],
];
const TIER_RANK = { owner_directive: 0, approved_principle: 1, derived_policy: 2, hypothesis: 3 };
const VACUOUS_COMMAND = /^\s*(?:true|:|exit\s+0|(?:echo|printf)\b[^|;&<>]*)\s*;?\s*$|(?:\|\||;)\s*(?:true|:|exit\s+0)\s*;?\s*$/;
const STOP = new Set('the and for with that this are not but you can all from into its was has true false grep node npm run test echo exit bin src mjs js json cli npx sh bash'.split(' '));
const CJK_STOP = new Set('一下 这个 那个 我们 你们 就是 然后 可以 没有 一个 不要 看看 怎么 什么 还是 现在 一起 直接 问了'.split(' '));

const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim();
const hashId = (prefix, val) => `${prefix}-${sha256(val).slice(0, 10)}`;
const mapGet = (m, k) => (m instanceof Map ? m.get(k) : m != null && Object.hasOwn(m, k) ? m[k] : undefined);
const activeOf = (decisions) => (decisions ?? []).filter((d) => d && (d.status === 'live' || d.status === 'assumed'));
const fencesOf = (d) => (Array.isArray(d.denyWrites) ? d.denyWrites : []);
const lookupProbe = (store) => (typeof store.getProbe === 'function' ? (id) => store.getProbe(id) : null);
const compareDecisions = (a, b) => (TIER_RANK[a.tier] ?? 9) - (TIER_RANK[b.tier] ?? 9) || byCodeUnit(a.id, b.id);
const validProbeIds = (d, probeLookup) => [...(d.probeIds ?? [])].sort(byCodeUnit).filter((id) => typeof probeLookup !== 'function' || Boolean(probeLookup(id)));
const reportIf = (reason, report) => { if (reason) report(reason); };
const isVacuousCommand = (command) => VACUOUS_COMMAND.test(String(command ?? ''));
const cleanOwnerText = (text) => text.replace(/\r\n?/g, '\n').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();

function terms(text) {
  const s = String(text ?? '').normalize('NFKC').toLowerCase();
  const out = new Set();
  for (const m of s.matchAll(/[a-z0-9][a-z0-9_./-]*[a-z0-9]/g)) {
    if (m[0].length >= 3 && !STOP.has(m[0])) out.add(m[0]);
    for (const part of m[0].split(/[/._-]+/)) if (part.length >= 3 && !STOP.has(part) && !/^\d+$/.test(part)) out.add(part);
  }
  for (const run of s.match(/\p{Script=Han}+/gu) ?? []) {
    for (let i = 0; i + 1 < run.length; i++) if (!CJK_STOP.has(run.slice(i, i + 2))) out.add(run.slice(i, i + 2));
  }
  return out;
}

function overlap(a, b) {
  const A = a instanceof Set ? a : terms(a);
  const B = b instanceof Set ? b : terms(b);
  let n = 0;
  for (const t of A) if (B.has(t)) n++;
  return n;
}

export function isAuthenticOwnerInput(rawText, meta = {}) {
  const text = typeof rawText === 'string' ? rawText : '';
  const cleanText = cleanOwnerText(text);
  if (meta?.isSubagent === true) return { ok: false, reason: 'subagent-origin', cleanText };
  if (meta?.role != null && !OWNER_ROLES.has(String(meta.role).toLowerCase())) return { ok: false, reason: 'non-owner-role', cleanText };
  const envelope = ENVELOPE_RULES.find(([, re]) => re.test(text));
  if (envelope) return { ok: false, reason: envelope[0], cleanText };
  return cleanText === '' ? { ok: false, reason: 'empty-input', cleanText } : { ok: true, cleanText };
}

/** Record an authentic owner directive (or derived_policy when `explicitWord` is false). */
export function ingestOwnerDirective(store, { id, wordId, rawText, scope = ['*'], kind = 'goal', probeIds = [], denyWrites = [], supersedes = null, meta = {}, explicitWord = true }) {
  const verdict = isAuthenticOwnerInput(rawText, meta);
  if (!verdict.ok) throw new Error(`Rejected owner directive ${wordId ?? id ?? '(no id)'}: not authentic owner input (${verdict.reason})`);
  return store.putDecision({
    id: id ?? hashId('D', { wordId, text: verdict.cleanText }),
    kind,
    tier: explicitWord ? 'owner_directive' : 'derived_policy',
    status: 'live',
    text: verdict.cleanText,
    sourceWordId: wordId,
    sourceSha256: sha256(rawText),
    scope,
    probeIds,
    denyWrites,
    supersedes,
  }, { caller: 'owner' });
}

/** Pure diff check: live `denyWrites` fences every change; `claim.writeScope` allow-lists that claim alone. */
export function checkWriteFences(store, claim, writes) {
  const hit = (globs, negate) => (globs.length ? writes.filter((f) => globs.some((g) => scopeCovers(g, f)) !== negate) : []);
  const violations = [];
  for (const d of store.listDecisions({ statuses: ['live'] })) {
    const deny = d.denyWrites ?? [];
    const files = hit(deny, false);
    if (files.length) violations.push({ decisionId: d.id, sourceWordId: d.sourceWordId, rule: `deny-writes ${deny.join(',')}`, files });
  }
  const allow = claim?.writeScope ?? [];
  const outside = hit(allow, true);
  if (outside.length) violations.push({ decisionId: null, sourceWordId: null, rule: `write-scope ${allow.join(',')}`, files: outside });
  return violations;
}

export function describeFenceViolation(v) {
  const who = v.decisionId ? `FENCE ${v.decisionId} [${v.sourceWordId ?? 'no-source-word'}]` : 'CLAIM WRITE-SCOPE';
  return `${who} (${v.rule}): ${v.files.length} file(s) written across the boundary: ${v.files.slice(0, 12).join(', ')}${v.files.length > 12 ? ', …' : ''}`;
}

/** Live decisions with usable (registered, non-flaky) probes as synthetic LANDED `decision:<id>` ratchet claims. */
export function buildStandingDecisionClaims(store, verifiedPassMap = null) {
  const claims = [];
  for (const d of store.listDecisions({ statuses: ['live'] })) {
    const requiredProbeIds = [...new Set(d.probeIds ?? [])].filter((id) => {
      const p = store.getProbe(id);
      return p && p.flaky !== true;
    });
    if (!requiredProbeIds.length || (verifiedPassMap && !requiredProbeIds.every((id) => [true, 'PASS'].includes(mapGet(verifiedPassMap, id))))) continue;
    claims.push({ id: `decision:${d.id}`, decisionId: d.id, sourceWordId: d.sourceWordId ?? null, title: `Standing decision ${d.id}`, state: 'LANDED', requiredProbeIds });
  }
  return claims;
}

/** Audit provenance against recorded bytes. Scope coverage is a metric, not a veto. */
export function verifyDecisionLedgerIntegrity(store, { recordedWords = null } = {}) {
  const violations = [];
  const unscopedDecisionIds = [];
  const deadProbeRefs = [];
  let liveCount = 0;
  let scopedOrExecutableCount = 0;
  for (const d of activeOf(store.listDecisions({ statuses: ['live', 'assumed'] }))) {
    if (d.tier === 'owner_directive') {
      const report = (reason) => violations.push({ decisionId: d.id, reason });
      const wordId = d.sourceWordId;
      const verdict = isAuthenticOwnerInput(d.text);
      if (typeof wordId !== 'string' || !wordId.trim()) report('missing-sourceWordId');
      if (!verdict.ok) report(verdict.reason);
      if (typeof d.text === 'string') {
        const digest = sha256(d.text);
        const raw = recordedWords != null ? mapGet(recordedWords, wordId) : undefined;
        const confirmed = store.getConfirmedDecisionTextSha?.(d.id) === digest && d.sourceSha256 != null;
        if (d.sourceSha256 != null && digest !== d.sourceSha256 && !confirmed) report('sourceSha256-mismatch');
        if (recordedWords != null) reportIf(typeof raw !== 'string' ? 'missing-recorded-word' : (confirmed ? d.sourceSha256 : digest) !== sha256(raw) ? 'recorded-word-mismatch' : null, report);
      }
    }
    let executable = fencesOf(d).length > 0;
    for (const probeId of new Set(d.probeIds ?? [])) store.getProbe(probeId) ? (executable = true) : deadProbeRefs.push({ decisionId: d.id, probeId });
    if (d.status !== 'live') continue;
    liveCount++;
    const scoped = d.scope?.some((s) => s.trim()) && !d.scope.includes('*');
    if (!scoped) unscopedDecisionIds.push(d.id);
    if (scoped || executable) scopedOrExecutableCount++;
  }
  return {
    ok: violations.length === 0 && deadProbeRefs.length === 0,
    violations,
    unscopedDecisionIds,
    deadProbeRefs,
    liveCount,
    scopedOrExecutableCount,
    page0ScopedRatio: liveCount ? scopedOrExecutableCount / liveCount : 1,
  };
}

/** Honest witnesses: reject `detached-probe` (shared >= 2 cards, 0 overlap) and, given `trackedFiles`, vacuous commands/fences. */
export function classifyWitnesses(decisions, probeLookup = null, { trackedFiles = null } = {}) {
  const active = activeOf(decisions);
  const fanOut = new Map();
  for (const d of active) for (const id of new Set(d.probeIds ?? [])) fanOut.set(id, (fanOut.get(id) ?? 0) + 1);
  const rawTree = typeof trackedFiles === 'function' ? trackedFiles() : trackedFiles;
  const files = rawTree == null ? null : [...rawTree].map(String);
  return new Map(active.map((d) => {
    const about = `${d.text} ${(d.scope ?? []).filter((s) => s !== '*').join(' ')}`;
    const hollow = [];
    const keep = (id, why) => (why ? !hollow.push({ id, why }) : true);
    const probes = validProbeIds(d, probeLookup).filter((id) => {
      const p = typeof probeLookup === 'function' ? probeLookup(id) : null;
      const surface = `${p?.command ?? ''} ${(p?.reads ?? []).join(' ')}`;
      return keep(id, !p?.command ? null : files && isVacuousCommand(p.command) ? 'vacuous-command'
        : fanOut.get(id) >= 2 && overlap(surface, surface) > 0 && overlap(surface, about) === 0 ? 'detached-probe' : null);
    });
    const fences = fencesOf(d).filter((glob) => keep(glob, files && !files.some((f) => scopeCovers(glob, f)) && overlap(glob, about) === 0 ? 'vacuous-fence' : null));
    return [d.id, { probes, fences, hollow }];
  }));
}

/** Deterministic NORTH_STAR.md rendering: no clock, no input-order dependence. */
export function renderNorthStar(decisions, { probeLookup = null, trackedFiles = null } = {}) {
  const active = activeOf(decisions);
  const witnesses = classifyWitnesses(active, probeLookup, { trackedFiles });
  const lines = ['# NORTH STAR', '', '> Rendered deterministically from live and assumed decision cards. Do not edit by hand.'];
  for (const [title, kinds] of NORTH_STAR_SECTIONS) {
    lines.push('', `## ${title}`);
    const cards = active.filter((d) => kinds.includes(d.kind)).sort(compareDecisions);
    if (!cards.length) { lines.push('- _none recorded_'); continue; }
    for (const d of cards) {
      const tags = [...(kinds.length > 1 ? [d.kind] : []), d.tier, ...(d.status === 'assumed' ? ['ASSUMED, pending owner confirmation'] : [])];
      const { probes: verified, fences, hollow } = witnesses.get(d.id);
      const rawIds = [...(d.probeIds ?? [])].sort(byCodeUnit).filter((id) => !hollow.some((h) => h.id === id));
      const checks = [
        verified.length ? `probes: ${verified.join(', ')}` : rawIds.length ? `unresolved-probes: ${rawIds.join(', ')}` : null,
        fences.length ? `fences: ${fences.join(', ')}` : null,
        hollow.length ? `hollow: ${hollow.map((h) => `${h.id} (${h.why})`).join(', ')}` : null,
      ].filter(Boolean);
      lines.push(`- **${d.id}** ${oneLine(d.text)} [${d.sourceWordId ?? 'no-source-word'}] _(${tags.join(' · ')} · ${checks.length ? checks.join(' · ') : 'unchecked'})_`);
    }
  }
  const live = active.filter((d) => d.status === 'live');
  const unchecked = live.filter((d) => !witnesses.get(d.id).probes.length && !witnesses.get(d.id).fences.length).length;
  lines.push('', '---', `Unchecked Intent Ratio: ${unchecked}/${live.length} (${live.length ? Math.round((unchecked / live.length) * 100) : 0}%)`, '');
  return lines.join('\n');
}

export function syncNorthStarFile(store, stateDir) {
  if (!store || !stateDir) return null;
  fs.mkdirSync(stateDir, { recursive: true });
  const nsPath = path.join(stateDir, 'NORTH_STAR.md');
  const rev = typeof store.getPolicyState === 'function' ? store.getPolicyState().policyRevision : undefined;
  const tmpPath = `${nsPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, renderNorthStar(store.listDecisions(), { probeLookup: lookupProbe(store), trackedFiles: store.trackedFiles ?? null }), 'utf8');
  fs.renameSync(tmpPath, nsPath);
  if (typeof store.markNorthStarClean === 'function') store.markNorthStarClean(rev);
  return nsPath;
}
