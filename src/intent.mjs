// Layer 1 · Intent ledger: strict owner-origin filter, deterministic NORTH_STAR.md and
// differential compilation of multi-vendor interpretations into decision cards.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLAIM_STATES, DECISION_KINDS, canonicalJson, scopeCovers, sha256 } from './schema.mjs';
import { charterDecision, charterDigest, gateDispatch, isAuthenticOwnerInput, isVacuousCommand, lintCharter, overlap, ownerFrame, readReply, renderCharter } from './negotiator.mjs';
// The owner-origin filter and the in-memory negotiator live in Layer 0 (`self-loop/intent/core`, zero imports);
// `self-loop/intent` serves both: the negotiator for a host without Git, the ledger below for a repo.
export { ENVELOPE_RULES, isAuthenticOwnerInput, sha256Hex, ownerFrame, normalizeAsrText, senseIntent, routeWithAdvisory, overlap, harvestHints, composeProbe,
  lintProbe, isVacuousCommand, charterDigest, lintCharter, renderCharter, charterDecision, readReply, dispatchNeedsCharter, gateDispatch, createNegotiator } from './negotiator.mjs';

/**
 * A directive is `owner_directive` only when it is an explicit owner word and, under an enforced
 * HMAC trust root, that word is MAC'd in the owner ledger; otherwise it is recorded as `derived_policy`.
 */
export function ingestOwnerDirective(store, { id, wordId, rawText, scope = ['*'], kind = 'goal', probeIds = [], denyWrites = [], supersedes = null, meta = {}, trust = null, explicitWord = true }) {
  const verdict = isAuthenticOwnerInput(rawText, meta);
  if (!verdict.ok) {
    throw new Error(`Rejected owner directive ${wordId ?? id ?? '(no id)'}: not authentic owner input (${verdict.reason})`);
  }
  const unverified = trust?.enforced && trust.tier !== 'host-signed' && !verifyOwnerWordInLedger({ wordId, keyPath: trust.keyPath, ledgerPath: trust.ledgerPath }).ok;
  const tier = unverified || !explicitWord ? 'derived_policy' : 'owner_directive';
  return store.putDecision(
    {
      id: id ?? `D-${sha256({ wordId, text: verdict.cleanText }).slice(0, 10)}`,
      kind,
      tier,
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

function compareDecisions(a, b) {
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
        // A confirmed hypothesis keeps its text and quotes the answer: its text is pinned at confirmation.
        const confirmed = store.getConfirmedDecisionTextSha?.(d.id) === digest && d.sourceSha256 != null;
        if (d.sourceSha256 != null && digest !== d.sourceSha256 && !confirmed) report('sourceSha256-mismatch');
        if (recordedWords != null) {
          const raw = recordedWords instanceof Map ? recordedWords.get(wordId)
            : Object.hasOwn(recordedWords, wordId) ? recordedWords[wordId] : undefined;
          if (typeof raw !== 'string') report('missing-recorded-word');
          else if ((confirmed ? d.sourceSha256 : digest) !== sha256(raw)) report('recorded-word-mismatch');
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

/** Honest witnesses: a probe or fence counts only if it could tell the card's world from another. `detached-probe`: shared by
 * >= 2 active cards and sharing no term with this one. Tree-aware (`trackedFiles` given; else commands and fences are taken at
 * their word): `vacuous-command` cannot fail (`true`, `:`, `exit 0`, bare echo, `|| true`); `vacuous-fence` covers no tracked
 * file and nothing the card is about (`nowhere/**`). */
export function classifyWitnesses(decisions, probeLookup = null, { trackedFiles = null } = {}) {
  const active = (decisions ?? []).filter((d) => d && (d.status === 'live' || d.status === 'assumed'));
  const fanOut = new Map();
  for (const d of active) for (const id of new Set(d.probeIds ?? [])) fanOut.set(id, (fanOut.get(id) ?? 0) + 1);
  const files = ((t) => (t == null ? null : [...t].map(String)))(typeof trackedFiles === 'function' ? trackedFiles() : trackedFiles);
  return new Map(active.map((d) => {
    const [about, hollow] = [`${d.text} ${(d.scope ?? []).filter((s) => s !== '*').join(' ')}`, []];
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

/**
 * Quantity 2, the intent channel: how much of what the owner decided is enforced by something that
 * runs and could fail. Counts only, read from the store as it is: no clock, no order dependence.
 *   executable   a live decision with an honest probe or write fence (`classifyWitnesses`)
 *   unchecked    a live decision with neither: prose that a builder may or may not honor
 *   hard         an invariant or a non-goal; an unchecked one is a boundary nothing defends
 *   assumed      a hypothesis still waiting for one owner bit (`resolveIntentQuestion`)
 */
export function measureIntentBitrate(store, { trackedFiles = store.trackedFiles ?? null } = {}) {
  const decisions = store.listDecisions() ?? [];
  const contracts = store.listContracts?.() ?? [];
  const probeLookup = typeof store.getProbe === 'function' ? (id) => store.getProbe(id) : null;
  const witnesses = classifyWitnesses(decisions, probeLookup, { trackedFiles });
  const live = decisions.filter((d) => d && d.status === 'live');
  const [probeBacked, fenceBacked] = ['probes', 'fences'].map((k) => live.filter((d) => witnesses.get(d.id)[k].length > 0));
  const unchecked = live.filter((d) => !probeBacked.includes(d) && !fenceBacked.includes(d));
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
export function renderNorthStar(decisions, { probeLookup = null, trackedFiles = null } = {}) {
  const active = (decisions ?? []).filter((d) => d && (d.status === 'live' || d.status === 'assumed'));
  const witnesses = classifyWitnesses(active, probeLookup, { trackedFiles });
  const lines = [
    '# NORTH STAR',
    '',
    '> Rendered deterministically from live and assumed decision cards. Do not edit by hand.',
  ];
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
      const { probes: verifiedIds, fences, hollow } = witnesses.get(d.id);
      const rawIds = [...(d.probeIds ?? [])].sort(byCodeUnit).filter((id) => !hollow.some((h) => h.id === id));
      // A fence is named beside whatever the probes say; alone, it is what checks the card.
      const checks = [];
      if (verifiedIds.length > 0) checks.push(`probes: ${verifiedIds.join(', ')}`);
      else if (rawIds.length > 0) checks.push(`unresolved-probes: ${rawIds.join(', ')}`);
      if (fences.length > 0) checks.push(`fences: ${fences.join(', ')}`);
      if (hollow.length > 0) checks.push(`hollow: ${hollow.map((h) => `${h.id} (${h.why})`).join(', ')}`);
      const probes = checks.length > 0 ? checks.join(' · ') : 'unchecked';
      lines.push(`- **${d.id}** ${oneLine(d.text)} [${d.sourceWordId ?? 'no-source-word'}] _(${tags.join(' · ')} · ${probes})_`);
    }
  }
  const live = active.filter((d) => d.status === 'live');
  const unchecked = live.filter((d) => !witnesses.get(d.id).probes.length && !witnesses.get(d.id).fences.length).length;
  const percent = live.length > 0 ? Math.round((unchecked / live.length) * 100) : 0;
  lines.push('', '---', `Unchecked Intent Ratio: ${unchecked}/${live.length} (${percent}%)`, '');
  return lines.join('\n');
}

export function syncNorthStarFile(store, stateDir) {
  if (!store || !stateDir) return null;
  fs.mkdirSync(stateDir, { recursive: true });
  const nsPath = path.join(stateDir, 'NORTH_STAR.md');
  // Pin the revision before reading the cards: a decision put during the render keeps the file dirty.
  const rev = typeof store.getPolicyState === 'function' ? store.getPolicyState().policyRevision : undefined;
  const content = renderNorthStar(store.listDecisions(), {
    probeLookup: typeof store.getProbe === 'function' ? (id) => store.getProbe(id) : null, trackedFiles: store.trackedFiles ?? null,
  });
  const tmpPath = `${nsPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, nsPath);
  if (typeof store.markNorthStarClean === 'function') store.markNorthStarClean(rev);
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
      store.recordConfirmedDecisionText?.(id, sha256(resolvedDecision.text));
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

// ---- Three-tier trust root for Path Y: who may seal the 定音单 that lets a wave run.
//   host-signed    an Ed25519 key pinned for the repo (`.git/warp-owner.pub`) signs `ownerFrame(challenge, word)`
//   hmac-same-uid  a UserPromptSubmit hook MACs each owner word with a 0600 key no agent prompt can mint
//   unenrolled     neither, and no `config.intent.gate === 'enforce'`: the gate reports and never blocks ----
const homeKeyPath = () => path.join(os.userInfo().homedir, '.config', 'self-loop', 'owner.key');
// Once the passwd home holds a key, an environment override (any same-uid agent can set one) is ignored.
const defaultKeyPath = () => (fs.existsSync(homeKeyPath()) || !process.env.SELF_LOOP_OWNER_KEY ? homeKeyPath() : process.env.SELF_LOOP_OWNER_KEY);
const trustPaths = ({ keyPath = defaultKeyPath(), ledgerPath = null } = {}) => ({ keyPath, ledgerPath: ledgerPath ?? path.join(path.dirname(keyPath), 'owner-words.jsonl') });
const realDir = (dir) => { try { return fs.realpathSync(dir); } catch { return path.resolve(dir); } };
const readTail = (file, from, size) => { const [fd, buf] = [fs.openSync(file, 'r'), Buffer.alloc(size - from)]; fs.readSync(fd, buf, 0, buf.length, from); fs.closeSync(fd); return buf.toString('utf8'); };
function ownerKey(keyPath, create = false) {
  if (create && !fs.existsSync(keyPath)) {
    fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(keyPath, crypto.randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  }
  return fs.existsSync(keyPath) ? fs.readFileSync(keyPath, 'utf8').trim() : null;
}
const macOf = (key, word) => crypto.createHmac('sha256', key).update(canonicalJson({ ...word, mac: undefined })).digest('hex');
const macOk = (key, w) => /^[0-9a-f]{64}$/.test(w?.mac ?? '') && crypto.timingSafeEqual(Buffer.from(w.mac), Buffer.from(macOf(key, w)));
const HOST_KEYS = new Map(); // `${path}:${mtimeMs}` -> parsed key: a replaced key file is read again
const hostSigned = (publicKeyPath, frame, signature) => {
  try {
    const at = `${publicKeyPath}:${fs.statSync(publicKeyPath).mtimeMs}`;
    if (!HOST_KEYS.has(at)) HOST_KEYS.set(at, crypto.createPublicKey(fs.readFileSync(publicKeyPath)));
    return crypto.verify(null, Buffer.from(frame), HOST_KEYS.get(at), Buffer.from(String(signature), 'base64'));
  } catch { return false; }
};

// The ledger is tailed from the byte offset read last; the newest 256 words are held (older ones can no longer seal).
const LEDGER_TAILS = new Map();
function ownerWords(ledgerPath) {
  const size = fs.existsSync(ledgerPath) ? fs.statSync(ledgerPath).size : 0;
  let tail = LEDGER_TAILS.get(ledgerPath);
  if (!tail || size < tail.offset) LEDGER_TAILS.set(ledgerPath, (tail = { offset: 0, rest: '', words: [], lastSeq: 0 }));
  if (size > tail.offset) {
    const lines = (tail.rest + readTail(ledgerPath, tail.offset, size)).split('\n');
    [tail.rest, tail.offset] = [lines.pop(), size];
    for (const line of lines) {
      try { const w = JSON.parse(line); tail.words.push(w); tail.lastSeq = Math.max(tail.lastSeq, Number(w.seq) || 0); } catch { /* a torn line is no word */ }
    }
    tail.words = tail.words.slice(-256);
  }
  return tail;
}

// The #codes of what the owner is answering: the assistant turns since their previous prompt.
function answeredCodes(input, raw) {
  let [text, self] = [String(input.prevAssistant ?? ''), false];
  if (!text && input.transcript_path && fs.existsSync(input.transcript_path)) {
    const size = fs.statSync(input.transcript_path).size;
    for (const line of readTail(input.transcript_path, Math.max(0, size - (1 << 18)), size).split('\n').reverse()) {
      let e = null;
      try { e = JSON.parse(line); } catch { continue; }
      if (e?.type === 'user' && typeof e.message?.content === 'string') { if (!self && e.message.content === raw) { self = true; continue; } break; }
      if (e?.type === 'assistant') text += JSON.stringify(e.message?.content ?? '');
    }
  }
  return [...new Set([...text.matchAll(/#([0-9a-f]{6})(?![0-9a-f])/g)].map((m) => m[1]))];
}

/** UserPromptSubmit hook: append the owner's word, MAC'd, with the #codes it answers. Machine traffic is not recorded. */
export function recordOwnerPromptHook(input = {}, { now = Date.now(), ...options } = {}) {
  const { keyPath, ledgerPath } = trustPaths(options);
  const raw = String(input.prompt ?? '');
  const verdict = isAuthenticOwnerInput(raw, input.meta ?? {});
  if (!verdict.ok) return { ok: false, recorded: false, reason: verdict.reason };
  const key = ownerKey(keyPath, true);
  const seq = ownerWords(ledgerPath).lastSeq + 1;
  const word = { id: `OW-${seq}`, seq, timeMs: now, cwd: realDir(input.cwd ?? process.cwd()), text: verdict.cleanText, sha256: sha256(raw), codes: answeredCodes(input, raw) };
  fs.appendFileSync(ledgerPath, `${JSON.stringify({ ...word, mac: macOf(key, word) })}\n`, { mode: 0o600 });
  return { ok: true, recorded: true, word };
}

/** Is `wordId` (an `OW-<seq>` id or its seq) an owner word recorded in the ledger under a valid MAC? */
export function verifyOwnerWordInLedger({ wordId, keyPath, ledgerPath } = {}) {
  const paths = trustPaths({ keyPath: keyPath ?? undefined, ledgerPath });
  const key = ownerKey(paths.keyPath);
  if (!key) return { ok: false, reason: 'no-owner-key' };
  if (wordId == null || wordId === '') return { ok: false, reason: 'no-word-id' };
  const want = String(wordId);
  const lines = fs.existsSync(paths.ledgerPath) ? fs.readFileSync(paths.ledgerPath, 'utf8').split('\n') : [];
  const same = lines.map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter((w) => w && typeof w === 'object' && (w.id === want || (w.seq != null && [String(w.seq), `OW-${w.seq}`].includes(want))));
  if (!same.length) return { ok: false, reason: 'unknown-word' };
  const word = same.find((w) => macOk(key, w));
  return word ? { ok: true, word } : { ok: false, reason: 'mac-mismatch' };
}

/** HMAC tier: does owner word `wordId` seal `charter`? MAC'd, spoken after presentation (ms, not s), answering its #code, unconsumed, wholly affirmative. */
export function verifyOwnerLedgerSeal(charter, { wordId, watermark = 0, ...options } = {}) {
  const { keyPath, ledgerPath } = trustPaths(options);
  const key = ownerKey(keyPath);
  const same = key ? ownerWords(ledgerPath).words.filter((w) => w.id === wordId) : [];
  const [word, code] = [same.find((w) => macOk(key, w)), String(charter?.presentedDigest ?? '').slice(0, 6)];
  const why = !key ? 'no-owner-key' : !same.length ? 'unknown-word' : !word ? 'mac-mismatch'
    : !(Number(word.timeMs) > Number(charter.presentedAtMs)) ? 'replay:word-precedes-presentation'
    : !(word.codes ?? []).includes(code) && !String(word.text).includes(`#${code}`) ? 'code-not-answered'
    : !(Number(word.seq) > watermark) ? 'replay:word-already-consumed' : !isAuthenticOwnerInput(word.text).ok ? 'forged-word' : null;
  const reading = why ? null : readReply(word.text);
  if (why || !['affirm', 'fast-pass'].includes(reading)) return { ok: false, reason: why ?? `not-affirmative:${reading}` };
  return { ok: true, status: reading === 'affirm' ? 'sealed' : 'assumed', word };
}

/** Which trust root guards this repo; an enforced tier makes `gatePathY` block. */
export function detectTrustTier({ repoDir = '.', config = {}, publicKeyPath = null, ...options } = {}) {
  const paths = trustPaths(options);
  const [pub, key, root] = [publicKeyPath ?? config?.intent?.publicKey ?? path.join(repoDir, '.git', 'warp-owner.pub'), ownerKey(paths.keyPath), realDir(repoDir)];
  const words = key ? ownerWords(paths.ledgerPath).words.filter((w) => macOk(key, w)) : [];
  // An owned repo: one MAC'd owner word was spoken inside it.
  const owned = words.filter((w) => { const rel = path.relative(root, String(w.cwd)); return !rel.startsWith('..') && !path.isAbsolute(rel); });
  const base = { ...paths, lastWordAtMs: Number(owned.at(-1)?.timeMs ?? 0) };
  if (fs.existsSync(pub)) return { tier: 'host-signed', enforced: true, publicKeyPath: pub, ...base };
  return (key && owned.length) || config?.intent?.gate === 'enforce' ? { tier: 'hmac-same-uid', enforced: true, ...base } : { tier: 'unenrolled', enforced: false, ...base };
}

const CHARTER_KEYS = ['scene', 'fence', 'verify', 'claims', 'probeIds', 'denyWrites', 'supersedes', 'scope'];
/** Lint a 定音单 and present it from the store (ONE pending slot). `#code` and `presentedAtMs` bind what may answer it. */
export function draftStoreCharter(store, input = {}, { utterance = null, answers = [], hints = [], now = Date.now() } = {}) {
  const c = Object.fromEntries(CHARTER_KEYS.filter((k) => input[k] != null).map((k) => [k, Array.isArray(input[k]) ? input[k].map(String) : input[k]]));
  const lint = lintCharter(c, { utterance, answers, hints });
  if (!lint.ok) return { ok: false, reason: `charter-lint: ${lint.problems.join(', ')}`, problems: lint.problems };
  const id = String(input.id ?? `C-${lint.digest.slice(0, 8)}`);
  const prior = store.getIntentCharter(id);
  if (prior && !['presented', 'replaced'].includes(prior.status)) return { ok: false, reason: `charter-draft: ${id} is ${prior.status}; draft it under a new id` };
  const charter = { ...c, id, status: 'presented', presentedDigest: lint.digest, code: lint.digest.slice(0, 6), presentedAtMs: now, presentedSeq: store.getIntentWatermark() };
  store.putIntentCharter(charter);
  return { ok: true, charterId: id, digest: lint.digest, code: charter.code, presentedSeq: charter.presentedSeq, text: renderCharter(charter) };
}

/**
 * Seal a presented 定音单 on one owner word, verified by the repo's trust tier. Sealed mints a live
 * `approved_principle` card; fast-passed (or unenrolled) an `assumed` hypothesis. Either is linked to the
 * claims it serves, so rejecting the card (`resolveIntentQuestion`, `reject`) retires the wave.
 */
export function sealStoreCharter(store, { charterId, wordId = null, word = null, trust = { tier: 'unenrolled' }, now = Date.now() } = {}) {
  return store.tx(() => {
    const [ch, watermark] = [store.getIntentCharter(charterId), store.getIntentWatermark()];
    const deny = (reason) => ({ ok: false, reason, charterId });
    if (ch?.status !== 'presented') return deny(ch ? `charter-${ch.status}: present it first` : 'unknown-charter');
    if (charterDigest(ch) !== ch.presentedDigest) return deny('charter-changed-after-presentation');
    let verdict = trust.tier === 'hmac-same-uid' ? verifyOwnerLedgerSeal(ch, { wordId, watermark, keyPath: trust.keyPath, ledgerPath: trust.ledgerPath }) : null;
    if (!verdict) {
      const w = { seq: Number(word?.seq ?? watermark + 1), wordId: word?.wordId ?? wordId, role: word?.role ?? 'owner', text: String(word?.text ?? '') };
      const reading = readReply(w.text);
      const why = !isAuthenticOwnerInput(w.text, { role: w.role }).ok ? 'forged-word'
        : trust.tier === 'host-signed' && !hostSigned(trust.publicKeyPath, ownerFrame({ charterId: ch.id, digest: ch.presentedDigest, presentedSeq: ch.presentedSeq }, w), word?.signature) ? 'host-signature-refused'
          : !(w.seq > ch.presentedSeq) ? 'replay:word-precedes-presentation' : !(w.seq > watermark) ? 'replay:word-already-consumed'
            : !['affirm', 'fast-pass'].includes(reading) ? `not-affirmative:${reading}` : null;
      verdict = why ? { ok: false, reason: why }
        : { ok: true, status: reading === 'affirm' && trust.tier === 'host-signed' ? 'sealed' : 'assumed', word: { ...w, id: w.wordId ?? `HW-${w.seq}`, sha256: sha256(w.text) } };
    }
    if (!verdict.ok) return deny(verdict.reason);
    // Only a trusted seal is a trusted owner word: an unenrolled one never resets the batch an enforced gate counts.
    if (!store.advanceIntentWatermark(verdict.word.seq, trust.tier === 'unenrolled' ? null : now)) return deny('replay:word-already-consumed');
    const sealed = { ...ch, status: verdict.status, sealedDigest: ch.presentedDigest, sealWordId: verdict.word.id, sealWordSha256: verdict.word.sha256, sealSeq: verdict.word.seq, sealedAtMs: now, trustTier: trust.tier };
    const card = store.putDecision(charterDecision(sealed), { caller: 'owner' });
    for (const claim of (ch.claims ?? []).map((id) => store.getClaim(id)).filter(Boolean)) {
      if (!claim.goalDecisionIds.includes(card.id)) store.putClaim({ ...claim, goalDecisionIds: [...claim.goalDecisionIds, card.id] });
    }
    store.putIntentCharter({ ...sealed, decisionId: card.id });
    return { ok: true, status: sealed.status, charterId: ch.id, decisionId: card.id, trustTier: trust.tier, seq: sealed.sealSeq };
  });
}

const SETTLED = new Set(['LANDED', 'RETIRED', 'MOOT', 'QUARANTINE']);
/**
 * The Y gate against the store. Unenrolled: reports, never blocks. Enforced: the plan and every claim opened
 * since the last trusted owner word (a seal, or a MAC'd word) and not serving a sealed charter are ONE batch,
 * so a wave split into single claims across `wave`, `fix`, `claim add`, `dispatch` or `admit --solo` still needs a charter.
 */
export function gatePathY(store, plan = {}, { trust = { tier: 'unenrolled' }, charterId = null } = {}) {
  if (!trust.enforced) return { ok: true, enforced: false, trustTier: 'unenrolled', status: 'unsealed' };
  const since = Math.max(store.getIntentTrustedAtMs?.() ?? 0, trust.lastWordAtMs ?? 0);
  const sealed = store.listIntentCharters({ statuses: ['sealed', 'assumed'] }).filter((c) => c.trustTier !== 'unenrolled' && store.getDecision(c.decisionId)?.status !== 'superseded');
  const covered = new Set(sealed.map((c) => c.decisionId));
  const listed = Array.isArray(plan.claims) ? plan.claims : Array.from({ length: Number(plan.claims) || 0 }, (_, i) => ({ id: `planned:${i + 1}` }));
  const ids = new Set(listed.map((c) => String(c?.id ?? c)));
  const batch = store.listClaims({ states: [...CLAIM_STATES].filter((st) => !SETTLED.has(st)) })
    .filter((c) => !ids.has(c.id) && Date.parse(c.createdAt) > since && !(c.goalDecisionIds ?? []).some((id) => covered.has(id)));
  const ch = charterId ? store.getIntentCharter(charterId) : sealed.at(-1) ?? null;
  const usable = ch && !sealed.some((c) => c.id === ch.id) && ['sealed', 'assumed'].includes(ch.status) ? { ...ch, status: ch.trustTier === 'unenrolled' ? 'unenrolled' : 'revoked' } : ch;
  return { ...gateDispatch({ ...plan, claims: [...listed, ...batch] }, usable), enforced: true, trustTier: trust.tier, batch: batch.map((c) => c.id) };
}
