// F-0027, D-0070
import { isDeepStrictEqual } from "node:util";
import { ownerTree } from "../records-check.mjs";
import { authorityCut } from "./authority-cut.mjs";
import { decisionState } from "./decision-proof.mjs";
import { projectTargetWords, verifyDerivationChain } from "./derivation.mjs";
import { publishedRows } from "./owner-capture.mjs";
import { UsageError } from "./args.mjs";
import { JUDGE_FRAME_STEP } from "./cadence.mjs";
import { HANDOFFS, parseHandoffs, parseUniqueJSON, validateHandoff } from "./handoff.mjs";
import { isSubstantiveOwnerWord, MARKS, parseWords, sha, wordClasses, WORDS } from "./owner-words.mjs";
import { appendJsonLines, commitRecords } from "./records-commit.mjs";

export const INTAKE = "owner/intake.jsonl";
const RULING = "self-loop-ruling/v1";
const exactRows = bytes => (bytes?.toString() ?? "").split("\n").filter(Boolean).map(parseUniqueJSON);
const STATUSES = ["received", "needs-facts"];
const strings = value => Array.isArray(value) && value.every(s => typeof s === "string" && s.trim());

export function parseIntake(text) {
  return exactRows(text).map((row, i) => {
    if (!row?.id || !/^[a-f0-9]{64}$/.test(row.wordSha256) || !/^[a-f0-9]{40}$/.test(row.sourceCommit)
        || !row.capturedAt || !Number.isFinite(Date.parse(row.recordedAt)) || !STATUSES.includes(row.status)
        || !strings(row.facts) || !strings(row.openQuestions)) throw new Error(`${INTAKE}:${i + 1}: invalid intake event`);
    return row;
  });
}

const latestById = events => new Map(events.map(event => [event.id, event]));

export function appendIntake(records, ids, { facts = [], openQuestions = [], status = "received", refreshIndex } = {}) {
  if (!ids.length) throw new UsageError("missing --id or --ids");
  if (!STATUSES.includes(status)) throw new UsageError(`--status must be ${STATUSES.join(" or ")}`);
  if (!strings(facts) || !strings(openQuestions)) throw new UsageError("--facts and --open-questions require nonempty comma-separated values");
  const { commit, value } = commitRecords(records, tx => {
    const { head, read, add } = tx;
    const words = latestById(parseWords(read(WORDS)));
    const missing = ids.filter(id => !words.has(id));
    if (missing.length) throw new UsageError(`unknown word ID(s): ${missing.join(", ")}`);
    const old = read(INTAKE), latest = latestById(parseIntake(old));
    const recordedAt = new Date().toISOString(), added = [], skipped = [];
    for (const id of new Set(ids)) {
      const word = words.get(id), prior = latest.get(id);
      if (!word.time || typeof word.text !== "string") throw new Error(`${WORDS}: ${id} lacks capture time or verbatim text`);
      const wordSha256 = sha(word.text), capturedAt = word.time;
      if (prior?.wordSha256 === wordSha256 && prior.capturedAt === capturedAt && prior.status === status
          && isDeepStrictEqual(prior.facts, facts) && isDeepStrictEqual(prior.openQuestions, openQuestions)) skipped.push(id);
      else added.push({ id, wordSha256, capturedAt, recordedAt, sourceCommit: head, facts, openQuestions, status });
    }
    if (added.length) {
      add(INTAKE, appendJsonLines(old, added));
      refreshIndex?.(tx);
    }
    return { message: `owner: record intake for ${added.length} word(s)`, value: { added, skipped } };
  });
  return { ...value, commit };
}

function capturedWords(snap) {
  const artifacts = [], captured = new Set();
  for (const line of snap.read(HANDOFFS).split("\n")) {
    if (!line) continue;
    let h;
    try { h = validateHandoff(JSON.parse(line)); } catch { continue; }
    if (h.role !== "judge" || !JUDGE_FRAME_STEP.test(h.step) || !Array.isArray(h.artifacts)) continue;
    const path = `sealed/judge/${String(h.round).padStart(4, "0")}/${h.step}-${h.attempt}/out/ruling.json`;
    for (const a of h.artifacts) if (a?.schema === RULING && a.path === path) artifacts.push(a);
  }
  snap.preload?.(artifacts.map(a => a.path));
  for (const { path, sha256 } of artifacts) {
    const bytes = snap.bytes(path);
    if (!bytes || sha(bytes) !== sha256) continue;
    let ruling;
    try { ruling = JSON.parse(bytes); } catch { continue; }
    if (ruling?.schema !== RULING || !Array.isArray(ruling.wordAssessments)) continue;
    for (const entry of ruling.wordAssessments) if (entry?.assessment === "captured") captured.add(entry.id);
  }
  return captured;
}

const proofCache = new WeakMap();

function checkProjection(cut, chain) {
  const ids = chain.proposal.sourceWords;
  for (const h of [chain.handoff, chain.judge]) {
    if (!cut.ancestor(cut.activation, h.view)) throw new Error("assessment predates activation");
    const words = exactRows(cut.bytesAt(WORDS, h.view)), intakes = exactRows(cut.bytesAt(INTAKE, h.view));
    const projection = projectTargetWords({ role: h.role, step: h.step, words, intakes, ids });
    if (!projection || projection.projectedWordsDigest !== h.projectedWordsDigest)
      throw new Error("unverified word projection " + h.id);
  }
  if (chain.handoff.projectedWordsDigest !== chain.judge.projectedWordsDigest) throw new Error("word inputs changed");
}

export function wordEvidence(state, cut) {
  if (proofCache.has(cut)) return proofCache.get(cut);
  const chains = [], invalid = [];
  const handoffs = parseHandoffs(cut.bytesAt(HANDOFFS)?.toString() ?? "");
  for (const h of handoffs) {
    if (!JUDGE_FRAME_STEP.test(h.step) || !h.artifacts?.some(a => a.schema === RULING || a.path.endsWith("/out/ruling.json"))) continue;
    try {
      if (cut.ancestor(cut.handoff(h.id).commit, cut.records)) continue;
      const chain = verifyDerivationChain(state, { ruling: h.id });
      if (!chain.proposal.sourceWords.length || !chain.proposal.wordScopes && !chain.ruling.wordAssessments.length) continue;
      checkProjection(cut, chain);
      chains.push(chain);
    } catch {
      invalid.push(h.id);
    }
  }
  const result = { chains, invalid };
  proofCache.set(cut, result);
  return result;
}

function assessmentSettles(chain, id, batches) {
  const { proposal, ruling, claims, proposalHandoff, rulingHandoff } = chain;
  if (proposal.wordScopes || !proposal.sourceWords.includes(id)
      || !ruling.wordAssessments.some(w => w.id === id && w.assessment === "captured")) return false;
  const from = b => b.from === proposalHandoff || b.from === rulingHandoff;
  const required = batches.filter(from);
  if (required.some(b => !b.answered)) return false;
  if ([chain.judge, chain.handoff].some(h => h.artifacts.some(a => a.schema === "self-loop-decisions/v1")
      && !required.some(b => b.from === h.id))) return false;
  if (proposal.answerItems) {
    const mappings = Array.isArray(proposal.answerItems) ? proposal.answerItems : [proposal.answerItems];
    if (!mappings.some(m => m?.word === id) || !mappings.filter(m => m?.word === id).every(m => batches.some(b => b.id === m.batch && b.answered
        && b.verifiedAnswers?.some(e => e.word === id && e.ruling === rulingHandoff)))) return false;
  }
  if (!proposal.claims.length) return Boolean(proposal.noChangeReason);
  const relevant = proposal.claims.filter(c => c.sourceRefs.includes(id));
  return relevant.length > 0 && relevant.every(c => claims.includes(c)
    && c.openValueQuestions.every(q => required.some(b => b.questions.includes(q))));
}

function verifiedSettlements(snap, cut, words) {
  const settled = new Set();
  if (cut.records && cut.prefixLength(WORDS)) {
    const prior = ownerTree(snap.records, cut.records);
    for (const s of prior.states) if (s.settled) settled.add(s.word.id);
  }
  const captures = publishedRows(snap, cut, WORDS).map(row => parseUniqueJSON(row.line));
  if (new Set(captures.map(w => w.id)).size !== words.length || !isDeepStrictEqual(captures, words))
    throw new Error("ambiguous owner captures");
  const { chains } = wordEvidence(snap, cut);
  const assessments = chains.filter(c => c.ruling.wordAssessments.length);
  const batches = assessments.length || snap.files.has("owner/answers.jsonl") ? decisionState(snap) : [];
  for (const w of words) {
    const related = batches.filter(b => b.verifiedAnswers?.some(a => a.word === w.id));
    if (related.some(b => !b.answered)) continue;
    if (related.some(b => b.verifiedAnswers.some(a => a.word === w.id
        && a.items.some(i => ["selected", "rejected", "withdrawn"].includes(i.status))))
        || assessments.some(c => assessmentSettles(c, w.id, batches))) settled.add(w.id);
  }
  return settled;
}

export function ownerWordAccounting(snap, { cited, hasRecord }) {
  const words = parseWords(snap.read(WORDS)), marks = wordClasses(parseWords(snap.read(MARKS)));
  const events = latestById(parseIntake(snap.read(INTAKE)));
  const cut = words.length && snap.records && (snap.head || snap.revision) ? authorityCut(snap) : null;
  const captured = cut ? verifiedSettlements(snap, cut, words)
    : events.size && snap.bytes ? capturedWords(snap) : new Set();
  const unacknowledged = [], undecided = [], open = [];
  const states = words.map(word => {
    const mark = marks.get(word.id) ?? null, event = events.get(word.id);
    const intake = event && event.capturedAt === word.time && event.wordSha256 === sha(word.text) ? event : null;
    const marked = mark && (mark.as !== "direction" || hasRecord(mark.intervention));
    const priorSettled = mark ? marked : cited.has(word.id);
    const intakeDebt = !intake && !priorSettled;
    const decided = cut ? captured.has(word.id) : intake ? marked || captured.has(word.id) : priorSettled;
    const decisionDebt = !decided && isSubstantiveOwnerWord(word.text);
    const settled = !intakeDebt && !decisionDebt;
    if (intakeDebt) unacknowledged.push(word);
    if (decisionDebt) undecided.push(word);
    if (!settled) open.push(word);
    return { word, mark, class: mark?.as ?? (settled ? "unclassified" : null), settled, intake };
  });
  return { words, states, unacknowledged, undecided, open };
}
