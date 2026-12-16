// Layer 1 · Intent ledger: strict owner-origin filter, deterministic NORTH_STAR.md and
// differential compilation of multi-vendor interpretations into decision cards.
import fs from 'node:fs';
import path from 'node:path';
import { CLAIM_STATES, DECISION_KINDS, scopeCovers, sha256 } from './schema.mjs';

// Envelopes that only machines produce. Each one was observed verbatim in recorded "owner" words
// that were in fact agent-to-agent traffic.
const ENVELOPE_RULES = [
  ['paseo-agent-envelope', /<paseo-(?:message|system)\b/i],
  ['system-message-envelope', /<SYSTEM_MESSAGE>/],
  ['orca-worker-prompt', /You are working inside Orca, a multi-agent IDE\.\s+You are a dispatched worker/],
  ['orca-terminal-mail', /^\s*─{2,} From: TERM_[0-9A-Fa-f-]+ \(term_/m],
  ['self-loop-child-prompt', /self-loop call R-[\w.-]+\s*·\s*nonce\b/],
];

export function isAuthenticOwnerInput(rawText, meta = {}) {
  const text = typeof rawText === 'string' ? rawText : '';
  // Harness-injected reminder blocks are not the owner's words; drop them from the clean text.
  const cleanText = text.replace(/\r\n?/g, '\n').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  if (meta?.isSubagent === true) return { ok: false, reason: 'subagent-origin', cleanText };
  for (const [reason, pattern] of ENVELOPE_RULES) {
    if (pattern.test(text)) return { ok: false, reason, cleanText };
  }
  if (cleanText === '') return { ok: false, reason: 'empty-input', cleanText };
  return { ok: true, cleanText };
}

export function ingestOwnerDirective(store, { id, wordId, rawText, scope = ['*'], kind = 'goal', probeIds = [], denyWrites = [], supersedes = null, meta = {} }) {
  const verdict = isAuthenticOwnerInput(rawText, meta);
  if (!verdict.ok) {
    throw new Error(`Rejected owner directive ${wordId ?? id ?? '(no id)'}: not authentic owner input (${verdict.reason})`);
  }
  return store.putDecision(
    {
      id: id ?? `D-${sha256({ wordId, text: verdict.cleanText }).slice(0, 10)}`,
      kind,
      tier: 'owner_directive',
      status: 'live',
      text: verdict.cleanText,
      sourceWordId: wordId,
      sourceSha256: sha256(rawText),
      scope,
      probeIds,
      denyWrites,
      supersedes,
    },
    { caller: 'owner' },
  );
}

/**
 * Boundaries that are certain enough to be code. A live decision's `denyWrites` fences every
 * change; a claim's `writeScope` is an allow-list for that claim alone. Pure function of the diff.
 */
export function checkWriteFences(store, claim, writes) {
  const violations = [];
  for (const d of store.listDecisions({ statuses: ['live'] })) {
    const deny = d.denyWrites ?? [];
    const files = deny.length ? writes.filter((file) => deny.some((glob) => scopeCovers(glob, file))) : [];
    if (files.length) violations.push({ decisionId: d.id, sourceWordId: d.sourceWordId, rule: `deny-writes ${deny.join(',')}`, files });
  }
  const allow = claim?.writeScope ?? [];
  const outside = allow.length ? writes.filter((file) => !allow.some((glob) => scopeCovers(glob, file))) : [];
  if (outside.length) violations.push({ decisionId: null, sourceWordId: null, rule: `write-scope ${allow.join(',')}`, files: outside });
  return violations;
}

export function describeFenceViolation(v) {
  const who = v.decisionId ? `FENCE ${v.decisionId} [${v.sourceWordId ?? 'no-source-word'}]` : 'CLAIM WRITE-SCOPE';
  return `${who} (${v.rule}): ${v.files.length} file(s) written across the boundary: ${v.files.slice(0, 12).join(', ')}${v.files.length > 12 ? ', …' : ''}`;
}

/**
 * The decision ratchet, as claims a train can certify. A live decision whose probes are green on
 * Verified Head is a standing obligation of every later promotion, cited by a claim or not: it is
 * returned as a synthetic LANDED claim `decision:<id>`, so a regression is observed, attributed and
 * evicted like the regression of any other standing claim.
 * `verifiedPassMap` (a Map or object: probe id -> `true` or `'PASS'` as observed on Verified Head)
 * selects the decisions that are held. Without it every live decision with a usable probe is
 * returned: the probes a caller has to observe before it can ask again. An unregistered probe cannot
 * run and a flaky one witnesses nothing, so neither binds; a decision's other probes still do.
 */
export function buildStandingDecisionClaims(store, verifiedPassMap = null) {
  const verdictOn = (id) => (verifiedPassMap instanceof Map ? verifiedPassMap.get(id) : verifiedPassMap[id]);
  const claims = [];
  for (const d of store.listDecisions({ statuses: ['live'] })) {
    const requiredProbeIds = [...new Set(d.probeIds ?? [])].filter((id) => {
      const probe = store.getProbe(id);
      return probe && probe.flaky !== true;
    });
    if (requiredProbeIds.length === 0) continue;
    if (verifiedPassMap && !requiredProbeIds.every((id) => verdictOn(id) === true || verdictOn(id) === 'PASS')) continue;
    claims.push({
      id: `decision:${d.id}`,
      decisionId: d.id,
      sourceWordId: d.sourceWordId ?? null,
      title: `Standing decision ${d.id}`,
      state: 'LANDED',
      requiredProbeIds,
    });
  }
  return claims;
}

const NORTH_STAR_SECTIONS = [
  ['Goals', ['goal']],
  ['Hard Invariants', ['invariant']],
  ['Explicit Non-Goals', ['non-goal']],
  ['Core User Journeys', ['journey']],
  ['Preferences & Threat Model', ['preference', 'threat']],
];
const TIER_RANK = { owner_directive: 0, approved_principle: 1, derived_policy: 2, hypothesis: 3 };

function byCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareDecisions(a, b) {
  return (TIER_RANK[a.tier] ?? 9) - (TIER_RANK[b.tier] ?? 9) || byCodeUnit(a.id, b.id);
}

function oneLine(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

// ---- What makes a decision executable: a probe that can run, or a fence the kernel enforces. ----

/** The card's probe ids that name a registered probe (all of them when nothing can look them up). */
function validProbeIds(d, probeLookup) {
  const ids = [...(d.probeIds ?? [])].sort(byCodeUnit);
  return typeof probeLookup === 'function' ? ids.filter((id) => Boolean(probeLookup(id))) : ids;
}

/** `denyWrites` is checked on every admitted change (`checkWriteFences`), so it needs no probe. */
function fencesOf(d) {
  return Array.isArray(d.denyWrites) ? d.denyWrites : [];
}

function isExecutable(d, probeLookup) {
  return validProbeIds(d, probeLookup).length > 0 || fencesOf(d).length > 0;
}

/** Audit provenance against the exact recorded bytes. Scope coverage is a metric, not a veto. */
export function verifyDecisionLedgerIntegrity(store, { recordedWords = null } = {}) {
  const violations = [];
  const unscopedDecisionIds = [];
  const deadProbeRefs = [];
  let liveCount = 0;
  let scopedOrExecutableCount = 0;
  const active = store.listDecisions({ statuses: ['live', 'assumed'] });
  for (const d of active) {
    if (d.status !== 'live' && d.status !== 'assumed') continue;
    if (d.tier === 'owner_directive') {
      const report = reason => violations.push({ decisionId: d.id, reason });
      const wordId = d.sourceWordId;
      if (typeof wordId !== 'string' || !wordId.trim()) report('missing-sourceWordId');
      const verdict = isAuthenticOwnerInput(d.text);
      if (!verdict.ok) report(verdict.reason);
      if (typeof d.text === 'string') {
        const digest = sha256(d.text);
        if (d.sourceSha256 != null && digest !== d.sourceSha256) report('sourceSha256-mismatch');
        if (recordedWords != null) {
          const raw = recordedWords instanceof Map ? recordedWords.get(wordId)
            : Object.hasOwn(recordedWords, wordId) ? recordedWords[wordId] : undefined;
          if (typeof raw !== 'string') report('missing-recorded-word');
          else if (digest !== sha256(raw)) report('recorded-word-mismatch');
        }
      }
    }
    let executable = fencesOf(d).length > 0;
    for (const probeId of new Set(d.probeIds ?? [])) {
      if (store.getProbe(probeId)) executable = true;
      else deadProbeRefs.push({ decisionId: d.id, probeId });
    }
    if (d.status !== 'live') continue;
    liveCount++;
    const scoped = d.scope?.some(s => s.trim()) && !d.scope.includes('*');
    if (!scoped) unscopedDecisionIds.push(d.id);
    if (scoped || executable) scopedOrExecutableCount++;
  }
  return {
    ok: violations.length === 0 && deadProbeRefs.length === 0,
    violations, unscopedDecisionIds, deadProbeRefs, liveCount, scopedOrExecutableCount,
    page0ScopedRatio: liveCount ? scopedOrExecutableCount / liveCount : 1,
  };
}

const HARD_KINDS = new Set(['invariant', 'non-goal']);

/**
 * Quantity 2, the intent channel: how much of what the owner decided is enforced by something that
 * runs. Counts only, read from the store as it is: no clock, no order dependence.
 *   executable   a live decision with a registered probe or a write fence
 *   unchecked    a live decision with neither: prose that a builder may or may not honor
 *   hard         an invariant or a non-goal; an unchecked one is a boundary nothing defends
 *   assumed      a hypothesis still waiting for one owner bit (`resolveIntentQuestion`)
 */
export function measureIntentBitrate(store) {
  const decisions = store.listDecisions() ?? [];
  const contracts = store.listContracts?.() ?? [];
  const probeLookup = typeof store.getProbe === 'function' ? (id) => store.getProbe(id) : null;
  const live = decisions.filter((d) => d && d.status === 'live');
  const probeBacked = live.filter((d) => validProbeIds(d, probeLookup).length > 0);
  const fenceBacked = live.filter((d) => fencesOf(d).length > 0);
  const unchecked = live.filter((d) => !isExecutable(d, probeLookup));
  const executableDecisions = live.length - unchecked.length;
  return {
    liveDecisions: live.length,
    assumedDecisions: decisions.filter((d) => d && d.status === 'assumed').length,
    probeBackedDecisions: probeBacked.length,
    fenceBackedDecisions: fenceBacked.length,
    executableDecisions,
    uncheckedDecisions: unchecked.length,
    uncheckedHardDecisions: unchecked.filter((d) => HARD_KINDS.has(d.kind)).length,
    executableIntentRatio: live.length > 0 ? Number((executableDecisions / live.length).toFixed(4)) : 1,
    pinnedContracts: contracts.length,
    frozenContracts: contracts.filter((c) => c && c.frozen !== false).length,
  };
}

/** Pure function of the decision set: no clock, no input-order dependence. */
export function renderNorthStar(decisions, { probeLookup = null } = {}) {
  const active = (decisions ?? []).filter((d) => d && (d.status === 'live' || d.status === 'assumed'));
  const lines = [
    '# NORTH STAR',
    '',
    '> Rendered deterministically from live and assumed decision cards. Do not edit by hand.',
  ];
  const validProbesOf = (d) => validProbeIds(d, probeLookup);
  for (const [title, kinds] of NORTH_STAR_SECTIONS) {
    lines.push('', `## ${title}`);
    const cards = active.filter((d) => kinds.includes(d.kind)).sort(compareDecisions);
    if (cards.length === 0) {
      lines.push('- _none recorded_');
      continue;
    }
    for (const d of cards) {
      const tags = [d.tier];
      if (kinds.length > 1) tags.unshift(d.kind);
      if (d.status === 'assumed') tags.push('ASSUMED, pending owner confirmation');
      const verifiedIds = validProbesOf(d);
      const rawIds = [...(d.probeIds ?? [])].sort(byCodeUnit);
      const fences = fencesOf(d);
      // A fence is named beside whatever the probes say; alone, it is what checks the card.
      const checks = [];
      if (verifiedIds.length > 0) checks.push(`probes: ${verifiedIds.join(', ')}`);
      else if (rawIds.length > 0) checks.push(`unresolved-probes: ${rawIds.join(', ')}`);
      if (fences.length > 0) checks.push(`fences: ${fences.join(', ')}`);
      const probes = checks.length > 0 ? checks.join(' · ') : 'unchecked';
      lines.push(`- **${d.id}** ${oneLine(d.text)} [${d.sourceWordId ?? 'no-source-word'}] _(${tags.join(' · ')} · ${probes})_`);
    }
  }
  const live = active.filter((d) => d.status === 'live');
  const unchecked = live.filter((d) => !isExecutable(d, probeLookup)).length;
  const percent = live.length > 0 ? Math.round((unchecked / live.length) * 100) : 0;
  lines.push('', '---', `Unchecked Intent Ratio: ${unchecked}/${live.length} (${percent}%)`, '');
  return lines.join('\n');
}

export function syncNorthStarFile(store, stateDir) {
  if (!store || !stateDir) return null;
  fs.mkdirSync(stateDir, { recursive: true });
  const nsPath = path.join(stateDir, 'NORTH_STAR.md');
  const content = renderNorthStar(store.listDecisions(), {
    probeLookup: typeof store.getProbe === 'function' ? (id) => store.getProbe(id) : null,
  });
  const tmpPath = `${nsPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, nsPath);
  if (typeof store.markNorthStarClean === 'function') store.markNorthStarClean();
  return nsPath;
}

const POLARITY_ALIASES = new Map([
  ['+', '+'], ['positive', '+'], ['affirm', '+'], ['require', '+'], ['must', '+'], ['yes', '+'], ['allow', '+'], ['for', '+'],
  ['-', '-'], ['negative', '-'], ['forbid', '-'], ['deny', '-'], ['must-not', '-'], ['no', '-'], ['against', '-'],
]);

function normalizeToken(value) {
  return String(value).normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, ' ').trim();
}

function hasStance(card) {
  return (card.polarity !== undefined && card.polarity !== null && String(card.polarity).trim() !== '')
    || (card.option !== undefined && card.option !== null);
}

function stanceOf(card, explicit) {
  if (!explicit) return `text|${normalizeToken(card.text)}`;
  const raw = card.polarity === undefined || card.polarity === null ? '' : String(card.polarity).trim().toLowerCase();
  const polarity = raw === '' ? '+' : POLARITY_ALIASES.get(raw) ?? raw;
  return `${polarity}|${card.option === undefined || card.option === null ? '' : normalizeToken(card.option)}`;
}

function optionLabel(position, explicit) {
  const text = oneLine(position.card.text);
  return explicit && hasStance(position.card) && position.card.polarity ? `(${String(position.card.polarity).trim()}) ${text}` : text;
}

/**
 * Differential intent compilation. For every `(kind, key)`:
 *   - one stance shared by >= 2 distinct vendors            -> live `derived_policy` (admitted)
 *   - vendors hold different stances                        -> the majority/first stance is stored as an
 *     `assumed` hypothesis so execution continues, and one concrete A/B question is raised
 *   - a single vendor alone                                 -> `assumed` hypothesis, no question
 * A stance is the card's polarity (and optional `option`) when any card of the group declares one,
 * otherwise its normalized text. Questions are ranked by `impactScore = divergence * blastRadius`.
 */
export function reconcileInterpretations(store, { wordId, rawText, interpretations }) {
  const origin = isAuthenticOwnerInput(rawText);
  if (!origin.ok) {
    throw new Error(`Refusing to derive policy from ${wordId ?? 'input'}: not authentic owner input (${origin.reason})`);
  }
  if (typeof wordId !== 'string' || wordId.trim() === '') throw new TypeError('reconcileInterpretations requires wordId');

  const groups = new Map();
  const rejected = [];
  for (const interpretation of interpretations ?? []) {
    const vendor = String(interpretation?.vendor ?? '').trim();
    for (const card of interpretation?.cards ?? []) {
      const kind = String(card?.kind ?? '').trim();
      const key = String(card?.key ?? '').trim();
      const text = typeof card?.text === 'string' ? card.text.trim() : '';
      if (!vendor || !key || !text || !DECISION_KINDS.has(kind)) {
        rejected.push({ vendor, card, reason: !vendor ? 'missing-vendor' : !key ? 'missing-key' : !text ? 'missing-text' : 'unsupported-kind' });
        continue;
      }
      const groupKey = `${kind}\0${key}`;
      if (!groups.has(groupKey)) groups.set(groupKey, { kind, key, byVendor: new Map() });
      const group = groups.get(groupKey);
      if (!group.byVendor.has(vendor)) group.byVendor.set(vendor, { ...card, kind, key, text });
    }
  }

  const sourceSha256 = sha256(rawText);
  const plans = [];
  const questions = [];
  for (const group of groups.values()) {
    const cards = [...group.byVendor.entries()];
    const explicit = cards.some(([, card]) => hasStance(card));
    const positions = [];
    for (const [vendor, card] of cards) {
      const stance = stanceOf(card, explicit);
      let position = positions.find((p) => p.stance === stance);
      if (!position) positions.push((position = { stance, card, vendors: [], order: positions.length }));
      position.vendors.push(vendor);
    }
    positions.sort((a, b) => b.vendors.length - a.vendors.length || a.order - b.order);
    const top = positions[0];
    const conflict = positions.length > 1;
    const id = `D-${sha256({ wordId, kind: group.kind, key: group.key }).slice(0, 10)}`;
    const scope = [...new Set(top.vendors.flatMap((v) => group.byVendor.get(v).scope ?? []))].map(String).sort(byCodeUnit);
    const admit = !conflict && top.vendors.length >= 2;
    plans.push({
      admit,
      decision: {
        id,
        kind: group.kind,
        tier: admit ? 'derived_policy' : 'hypothesis',
        status: admit ? 'live' : 'assumed',
        text: top.card.text,
        sourceWordId: wordId,
        sourceSha256,
        scope: scope.length > 0 ? scope : ['*'],
        probeIds: [],
      },
    });
    if (conflict) {
      const blastRadius = Math.max(...cards.map(([, card]) => (Number.isFinite(card.blastRadius) && card.blastRadius > 0 ? Number(card.blastRadius) : 1)));
      const divergence = 1 - top.vendors.length / cards.length;
      const runnerUp = positions[1];
      questions.push({
        id: `Q-${sha256({ wordId, kind: group.kind, key: group.key }).slice(0, 10)}`,
        question: `[${wordId}] "${group.key}" (${group.kind}): interpreters disagree. Which did you mean, A or B?`,
        optionA: optionLabel(top, explicit),
        optionB: optionLabel(runnerUp, explicit),
        impactScore: Number((divergence * blastRadius).toFixed(4)),
        key: group.key,
        kind: group.kind,
        wordId,
        assumedDecisionId: id,
        vendorsA: [...top.vendors],
        vendorsB: [...runnerUp.vendors],
      });
    }
  }
  questions.sort((a, b) => b.impactScore - a.impactScore || byCodeUnit(a.id, b.id));

  const admitted = [];
  const assumed = [];
  store.tx(() => {
    for (const plan of plans) {
      const stored = store.putDecision(plan.decision, { caller: 'agent' });
      (plan.admit ? admitted : assumed).push(stored);
    }
  });
  return { admitted, assumed, questions, rejected };
}

const RESOLUTIONS = new Map([
  ['confirm', 'confirm'], ['a', 'confirm'],
  ['override', 'override'], ['b', 'override'],
  ['reject', 'reject'],
]);

// Stricter than the store's own rule, which retires standing claims only and leaves work in flight
// to its lifecycle: an owner who turns a branch down ends the spending on it, whatever state it is in.
function retireOrphanedWork(store, decisionId) {
  if (typeof store.listClaims !== 'function') return;
  const states = [...CLAIM_STATES].filter((state) => state !== 'RETIRED');
  for (const claim of store.listClaims({ states })) {
    const goals = claim.goalDecisionIds ?? [];
    if (!goals.includes(decisionId)) continue;
    if (!goals.every((id) => store.getDecision(id)?.status === 'superseded')) continue; // another goal still wants it
    store.transitionClaim(claim.id, 'RETIRED', {}, { caller: 'owner', spendBudget: false, cause: 'decision-superseded' });
  }
}

/**
 * One owner bit on an open question. `reconcileInterpretations` keeps work moving on an `assumed`
 * hypothesis and raises an A/B question about it; the owner's answer turns the outcome into policy:
 *   confirm | A    the hypothesis becomes a live owner directive in place, so the claims that were
 *                  built on it keep the goal they serve
 *   override | B   a new live owner directive (`optionText`, else the owner's own words) supersedes it
 *   reject         a live owner non-goal supersedes it: the branch is not wanted at all
 * Superseding retires every claim all of whose goals are now superseded. `probeIds` and `denyWrites`
 * bind the resolved card to something that runs; left out, a confirmed card keeps its own.
 * One transaction, and the same answer given twice changes nothing.
 */
export function resolveIntentQuestion(store, {
  decisionId, wordId, rawText, choice = 'confirm', optionText = null, probeIds = undefined, denyWrites = undefined, meta = {},
} = {}) {
  const verdict = isAuthenticOwnerInput(rawText, meta);
  if (!verdict.ok) {
    throw new Error(`Rejected answer ${wordId ?? '(no word)'} to ${decisionId ?? '(no decision)'}: not authentic owner input (${verdict.reason})`);
  }
  if (typeof decisionId !== 'string' || decisionId.trim() === '') throw new TypeError('resolveIntentQuestion requires decisionId');
  if (typeof wordId !== 'string' || wordId.trim() === '') throw new TypeError('resolveIntentQuestion requires wordId');
  const resolution = RESOLUTIONS.get(String(choice).trim().toLowerCase());
  if (!resolution) throw new RangeError(`Unsupported choice: ${choice} (expected confirm | A | override | B | reject)`);

  const id = decisionId.trim();
  const word = wordId.trim();
  const answer = { tier: 'owner_directive', status: 'live', sourceWordId: word, sourceSha256: sha256(rawText) };
  const atomically = typeof store.tx === 'function' ? (fn) => store.tx(fn) : (fn) => fn();
  return atomically(() => {
    const target = store.getDecision(id);
    if (!target) throw new Error(`Unknown decision: ${id}`);

    if (resolution === 'confirm') {
      if (target.status === 'superseded') {
        throw new Error(`Decision ${id} is superseded and cannot be confirmed: record a new directive instead`);
      }
      const resolvedDecision = store.putDecision({
        ...target,
        ...answer,
        ...(probeIds == null ? {} : { probeIds }),
        ...(denyWrites == null ? {} : { denyWrites }),
      }, { caller: 'owner' });
      return { resolvedDecision, supersededId: null };
    }

    // One word answering one question yields one card, so a replayed answer lands on the same id.
    const successorId = `D-${sha256({ wordId: word, resolves: id, choice: resolution }).slice(0, 10)}`;
    if (target.status === 'superseded' && store.getDecision(successorId)?.supersedes !== id) {
      throw new Error(`Decision ${id} is already superseded: the question is closed`);
    }
    const option = typeof optionText === 'string' && optionText.trim() !== '' ? optionText.trim() : null;
    const resolvedDecision = store.putDecision({
      ...answer,
      id: successorId,
      kind: resolution === 'reject' ? 'non-goal' : target.kind,
      text: option ?? (resolution === 'reject' ? `Rejected by the owner: ${oneLine(target.text)}` : verdict.cleanText),
      scope: target.scope ?? [],
      probeIds: probeIds ?? [],
      denyWrites: denyWrites ?? [],
      supersedes: id,
    }, { caller: 'owner' });
    retireOrphanedWork(store, id);
    return { resolvedDecision, supersededId: id };
  });
}
