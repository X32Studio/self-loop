// F-0027, D-0070
import { isDeepStrictEqual } from "node:util";
import { UsageError } from "./args.mjs";
import { JUDGE_FRAME_STEP } from "./cadence.mjs";
import { HANDOFFS, validateHandoff } from "./handoff.mjs";
import { isSubstantiveOwnerWord, MARKS, parseWords, sha, wordClasses, WORDS } from "./owner-words.mjs";
import { appendJsonLines, commitRecords } from "./records-commit.mjs";

export const INTAKE = "owner/intake.jsonl";
const RULING = "self-loop-ruling/v1";
const STATUSES = ["received", "needs-facts"];
const strings = value => Array.isArray(value) && value.every(s => typeof s === "string" && s.trim());

export function parseIntake(text) {
  return parseWords(text).map((row, i) => {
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

export function ownerWordAccounting(snap, { cited, hasRecord }) {
  const words = parseWords(snap.read(WORDS)), marks = wordClasses(parseWords(snap.read(MARKS)));
  const events = latestById(parseIntake(snap.read(INTAKE)));
  const captured = events.size && snap.bytes ? capturedWords(snap) : new Set();
  const unacknowledged = [], undecided = [], open = [];
  const states = words.map(word => {
    const mark = marks.get(word.id) ?? null, event = events.get(word.id);
    const intake = event && event.capturedAt === word.time && event.wordSha256 === sha(word.text) ? event : null;
    const marked = mark && (mark.as !== "direction" || hasRecord(mark.intervention));
    const priorSettled = mark ? marked : cited.has(word.id);
    const intakeDebt = !intake && !priorSettled;
    const decided = intake ? marked || captured.has(word.id) : priorSettled;
    const decisionDebt = !decided && isSubstantiveOwnerWord(word.text);
    const settled = !intakeDebt && !decisionDebt;
    if (intakeDebt) unacknowledged.push(word);
    if (decisionDebt) undecided.push(word);
    if (!settled) open.push(word);
    return { word, mark, class: mark?.as ?? (settled ? "unclassified" : null), settled, intake };
  });
  return { words, states, unacknowledged, undecided, open };
}
