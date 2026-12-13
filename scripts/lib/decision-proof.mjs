// F-0027, D-0070, D-0031, D-0015
import { authorityCut } from "./authority-cut.mjs";
import { verifyDerivationChain } from "./derivation.mjs";
import { HANDOFFS, parseHandoffs, parseUniqueJSON } from "./handoff.mjs";
import { captureReader, ownerPublications, publishedRows } from "./owner-capture.mjs";
import { sha } from "./owner-words-core.mjs";
import { canonical, parseExactJSON } from "./plan-time-evidence.mjs";
import { recordsSnapshot } from "./records-commit.mjs";

const need = (ok, message) => { if (!ok) throw new Error(message); };
const norm = text => text.trim().replace(/\s+/g, " ").toLowerCase();
const digest = value => sha(canonical(value));
const text = v => typeof v === "string" && v.trim().length > 0;
const line = s => s.replace(/\s+/g, " ").trim();
const headOf = state => state.head ?? state.revision;
const same = (a, b) => canonical(a) === canonical(b);
const numbered = n => String(n).padStart(4, "0");
const closed = item => ["selected", "rejected"].includes(item.status);
const unresolved = index => ({ index, status: "unresolved" });

const absent = v => v === undefined || v === null;
export const ANSWERS = "owner/answers.jsonl";
export const INTENT = "intent";
export const INTENT_BATCHES_PER_REQUIREMENT = 2;
export const OUTCOMES = ["as-recommended", "amended", "other"];
const REQUIREMENT = /^P-\d{4}$/;
const optionsOf = q => (Array.isArray(q?.options) ? q.options.filter(text) : []);

function dependencyProblems(q, index, list) {
  const problems = [];
  const { dependsOn, ifOther } = q ?? {};
  let target = null;
  if (!absent(dependsOn)) {
    if (!Number.isInteger(dependsOn) || dependsOn < 1 || dependsOn > list.length)
      problems.push(`dependsOn ${JSON.stringify(dependsOn)} names no question of this batch (questions are numbered 1 to ${list.length})`);
    else if (dependsOn > index) problems.push(`dependsOn ${dependsOn} is not an earlier question: a question depends only on one asked before it`);
    else target = list[dependsOn - 1];
  }
  if (absent(ifOther)) return problems;
  if (typeof ifOther !== "object" || Array.isArray(ifOther) || !Object.keys(ifOther).length)
    return [...problems, "ifOther maps options of the question depended on to the recommendation that follows each"];
  if (absent(dependsOn)) return [...problems, "ifOther needs dependsOn, the earlier question whose other answers change this recommendation"];
  if (!target) return problems;
  const options = new Set(optionsOf(target).map(norm));
  const keyed = new Set();
  for (const [option, recommendation] of Object.entries(ifOther)) {
    if (!options.has(norm(option))) problems.push(`ifOther key ${JSON.stringify(option)} is not an option of question ${dependsOn}`);
    else if (keyed.has(norm(option))) problems.push(`ifOther names option ${JSON.stringify(option)} of question ${dependsOn} twice`);
    keyed.add(norm(option));
    if (!text(recommendation)) problems.push(`ifOther ${JSON.stringify(option)} needs the recommendation that follows`);
  }
  return problems;
}

function conditional(q, list) {
  if (absent(q.ifOther)) return [];
  const options = list[q.dependsOn - 1].options.map(line);
  const given = new Map(Object.entries(q.ifOther).map(([option, recommendation]) => [norm(option), line(recommendation)]));
  return options.filter(option => given.has(norm(option))).map(option => ({ option, recommendation: given.get(norm(option)) }));
}

export function validate(raw) {
  const list = Array.isArray(raw) ? raw : raw?.questions;
  if (!Array.isArray(list)) return { questions: [], errors: ["decisions must be { \"questions\": [...] }"] };
  const head = Array.isArray(raw) ? {} : raw;
  const intent = head.kind === INTENT;
  const errors = [];
  if (!absent(head.kind) && !intent) errors.push(`kind must be "${INTENT}" or absent, not ${JSON.stringify(head.kind)}`);
  if (intent && !(typeof head.requirement === "string" && REQUIREMENT.test(head.requirement)))
    errors.push(`an intent batch names the requirement it grills as "requirement": "P-NNNN", not ${JSON.stringify(head.requirement ?? null)}`);
  if (!intent && !absent(head.requirement)) errors.push(`"requirement" belongs to an intent batch ("kind": "${INTENT}")`);
  if (!list.length) errors.push("no questions");
  const seen = new Set();
  list.forEach((q, i) => {
    const at = `question ${i + 1}`;
    if (!text(q?.question)) errors.push(`${at}: empty question`);
    else if (seen.has(norm(q.question))) errors.push(`${at}: the same question is asked twice in this batch`);
    else seen.add(norm(q.question));
    const options = optionsOf(q).map(norm);
    if (new Set(options).size < 2) errors.push(`${at}: needs at least two distinct non-empty options`);
    if (options.length !== new Set(options).size) errors.push(`${at}: an option is repeated`);
    if (Array.isArray(q?.options) && q.options.some(o => !text(o))) errors.push(`${at}: an option is empty`);
    if (!text(q?.recommendation)) errors.push(`${at}: empty recommendation`);
    for (const key of ["context", "costOfWaiting"]) if (q?.[key] !== undefined && typeof q[key] !== "string") errors.push(`${at}: ${key} must be text`);
    if (intent && !text(q?.whyAsked)) errors.push(`${at}: an intent question needs whyAsked: why the records, the code and first principles cannot settle it`);
    else if (!absent(q?.whyAsked) && typeof q.whyAsked !== "string") errors.push(`${at}: whyAsked must be text`);
    for (const problem of dependencyProblems(q, i, list)) errors.push(`${at}: ${problem}`);
  });
  if (errors.length) return { questions: [], errors };
  return {
    errors, kind: intent ? INTENT : null, requirement: intent ? head.requirement : null,
    questions: list.map(q => ({ question: line(q.question), options: q.options.map(line), recommendation: line(q.recommendation),
      context: text(q.context) ? line(q.context) : "", costOfWaiting: text(q.costOfWaiting) ? line(q.costOfWaiting) : "",
      whyAsked: text(q.whyAsked) ? line(q.whyAsked) : "", dependsOn: absent(q.dependsOn) ? null : q.dependsOn, ifOther: conditional(q, list) })),
  };
}

export function render(id, { phase, from, questions, kind = null, requirement = null, ordinal = 1, sourceCommit, sourceDigest, questionDigest }) {
  const intent = kind === INTENT;
  const lines = [`# ${id} Owner batch`, "", `phase: ${line(phase)}`, `from: ${line(from)}`, ...(intent ? [`kind: ${INTENT}`, `requirement: ${requirement}`] : []),
    ...(sourceCommit ? [`source-commit: ${sourceCommit}`, `source-digest: ${sourceDigest}`, `question-digest: ${questionDigest}`] : []), "",
    sourceCommit ? `Reply "${id}: 1. <exact option>" or "${id}: all as recommended". Record the captured reply with \`decisions.mjs answer --records <records> --batch ${id} --word W-xxxxxxxxxx\`.` :
    `Each question carries the loop's recommendation; answering "as recommended" is enough. The answer is recorded verbatim with \`node scripts/decisions.mjs answer --records <records> --batch ${id} --words "<the owner's words>"\`.`, ""];
  if (intent) lines.push(`Intent batch ${ordinal} of at most ${INTENT_BATCHES_PER_REQUIREMENT} for ${requirement} in this phase. Question numbers and dependsOn are one-based (1 is the first question). The questions come in dependency order; where an earlier answer changes a recommendation, the question says which recommendation follows.`, "");
  questions.forEach((q, i) => {
    lines.push(`### ${i + 1}. ${q.question}`);
    if (q.context) lines.push(`Context: ${q.context}`);
    if (q.whyAsked) lines.push(`Why asked: ${q.whyAsked}`);
    if (q.dependsOn) lines.push(`Depends on: question ${q.dependsOn}`);
    lines.push(`Options: ${q.options.join(" / ")}`, `Recommendation: ${q.recommendation}`);
    for (const { option, recommendation } of q.ifOther ?? []) lines.push(`If question ${q.dependsOn} is answered "${option}": ${recommendation}`);
    if (q.costOfWaiting) lines.push(`Cost of waiting: ${q.costOfWaiting}`);
    lines.push("");
  });
  return lines.join("\n");
}

export const BATCH = /^B-\d{4}$/;

export function parseEvents(textOfFile) {
  return textOfFile.split("\n").filter(Boolean).map((l, i) => {
    let a;
    try { a = parseUniqueJSON(l); } catch { throw new Error(`${ANSWERS}:${i + 1} is not JSON`); }
    if (!BATCH.test(a?.batch ?? "") || !text(a?.time)) throw new Error(`${ANSWERS}:${i + 1} needs batch B-NNNN, time and the owner's words`);
    if ("replacedBy" in a) {
      if ("words" in a || "outcome" in a || !BATCH.test(a.replacedBy ?? "") || ("note" in a && typeof a.note !== "string"))
        throw new Error(`${ANSWERS}:${i + 1}: a replacement names replacedBy B-NNNN, carries no words or outcome and at most a text note`);
    } else if (!text(a?.words)) throw new Error(`${ANSWERS}:${i + 1} needs batch B-NNNN, time and the owner's words`);
    else if ("outcome" in a && !OUTCOMES.includes(a.outcome))
      throw new Error(`${ANSWERS}:${i + 1}: outcome ${JSON.stringify(a.outcome)} is not one of ${OUTCOMES.join(", ")}`);
    return a;
  });
}

const field = (t, key) => t.split("\n").find(l => l.startsWith(`${key}: `))?.slice(key.length + 2) ?? null;

function batchHeader(file, t) {
  return { id: file.slice(6, -3), file, phase: field(t, "phase"), from: field(t, "from"), kind: field(t, "kind"),
    requirement: field(t, "requirement"), questions: [...t.matchAll(/^### \d+\. (.+)$/gm)].map(m => m[1].trim()),
    answered: false, answers: [], replacedBy: null };
}

export function batchesFrom(files, read, state) {
  if (state) return decisionState(state);
  if (files?.read) return decisionState(files);
  const active = files.includes("loop.json") && parseUniqueJSON(read("loop.json") || "{}")?.authorityCut;
  if (active) throw new Error("pass the pinned records snapshot to batchesFrom(state) for active authority");
  const events = parseEvents(read(ANSWERS));
  return files.filter(path => /^owner\/B-\d{4}\.md$/.test(path)).sort().map(file => {
    const b = batchHeader(file, read(file));
    b.answers = events.filter(e => e.batch === b.id && !("replacedBy" in e));
    b.replacedBy = events.find(e => e.batch === b.id && "replacedBy" in e)?.replacedBy ?? null;
    b.answered = b.answers.length > 0 || b.replacedBy !== null;
    return b;
  });
}

export const intentBatches = (all, phase, requirement) =>
  all.filter(b => b.phase === line(phase) && b.kind === INTENT && b.requirement === requirement).map(b => b.id);

const senderIndex = new WeakMap();

function sender(cut, from, phase, at) {
  if (!senderIndex.has(cut)) {
    const senders = parseHandoffs(cut.bytesAt(HANDOFFS)?.toString() ?? "")
      .filter(h => h.artifacts?.some(a => a.schema === "self-loop-decisions/v1"));
    cut.preload(senders.flatMap(h => [h.record, h.audit.file, ...h.artifacts.filter(a => a.schema === "self-loop-decisions/v1").map(a => a.path)].filter(Boolean)));
    senderIndex.set(cut, new Map(senders.map(h => [h.id, h])));
  }
  const live = senderIndex.get(cut).get(from);
  need(live, "no committed sender " + from);
  const { handoff: h, commit, parent } = cut.handoff(from);
  const { filesCompacted, ...row } = live;
  if (filesCompacted) {
    need(cut.bytesAt("prune/" + filesCompacted.tombstone + ".md") && filesCompacted.count === h.files.length
      && filesCompacted.sha256 === sha(JSON.stringify([...h.files].sort())) && row.files.every(p => h.files.includes(p)),
    "invalid hand-off compaction");
    row.files = h.files;
  }
  need(same(row, h) && ["reviewer", "judge"].includes(h.role) && h.step.split("-")[0] === h.role
    && h.phase === phase && h.exit === 0 && cut.ancestor(commit, at) && cut.ancestor(h.view, parent),
  "expected the original successful same-phase reviewer or judge hand-off " + from);
  const [ref] = h.artifacts?.filter(a => a.schema === "self-loop-decisions/v1") ?? [];
  need(ref && h.files.includes(ref.path) && [ref.path, h.record].every(p => cut.firstPublication(p)?.commit === commit),
    "missing original decisions.json or role record for " + from);
  cut.original(h.record, commit);
  if (!cut.ancestor(commit, cut.records)) {
    const file = ref.path.replace(/\/out\/decisions\.json$/, "-audit.json");
    need(cut.ancestor(cut.activation, commit) && h.audit.file === file && h.files.includes(file)
      && cut.firstPublication(file)?.commit === commit, "missing original sender audit");
    const audit = parseExactJSON(cut.original(file, commit));
    need(audit.id === h.id && audit.role === h.role && audit.attempt === h.attempt && audit.exit === 0
      && Array.isArray(audit.violations) && !audit.violations.length && !audit.truncatedCounts?.violations
      && same(audit.agent, h.agent), "mismatched sender audit");
  }
  const bytes = cut.original(ref.path, commit);
  need(sha(bytes) === ref.sha256, "decisions.json digest mismatch for " + from);
  const checked = validate(parseExactJSON(bytes));
  need(!checked.errors.length, "invalid committed decisions.json for " + from);
  const { questions, kind, requirement } = checked;
  return { phase, from, questions, kind, requirement, bytes, sourceCommit: commit, sourceDigest: ref.sha256,
    questionDigest: digest({ kind, requirement, questions }) };
}

export function projectBatch(state, { id, from, phase, ordinal, at = headOf(state), bytes, raw }) {
  const source = sender(authorityCut(state), from, phase, at);
  if (bytes) need(source.bytes.equals(bytes), "use the exact committed decisions.json bytes");
  if (raw) need(same(parseExactJSON(source.bytes), raw), "questions differ from committed decisions.json");
  need(!source.kind || ordinal <= INTENT_BATCHES_PER_REQUIREMENT, "intent batch limit exceeded");
  const text = render(id, { ...source, ordinal });
  return { text, batchDigest: sha(text), questionDigest: source.questionDigest, definitions: source.questions };
}

function direct(batch, words) {
  const match = /^B-(\d{4})\s*[:：]\s*([^\r\n]+)$/u.exec(words.trim());
  const items = batch.definitions.map((_, i) => unresolved(i + 1));
  if (!match) return items;
  need("B-" + match[1] === batch.id, "capture explicitly names another batch");
  const text = match[2].trim(), found = [];
  const numberedChoice = /^(?:Q|item\s+)?([1-9]\d*)\s*[:=.、]\s*(.+)$/i.exec(text);
  const all = /^(?:all[- ]+)?as[- ]recommended[.!]?$/i.test(text);
  for (const [i, q] of batch.definitions.entries()) {
    const key = q.dependsOn && items[q.dependsOn - 1].option;
    const recommendation = q.ifOther.find(r => r.option === key)?.recommendation ?? q.recommendation;
    if (all && (!q.dependsOn || key) && q.options.includes(recommendation))
      items[i] = { index: i + 1, status: "selected", option: recommendation };
    for (const option of q.options) if (text === option || (Number(numberedChoice?.[1]) === i + 1 && numberedChoice[2].trim() === option))
      found.push({ index: i + 1, status: "selected", option });
  }
  if (all && found.length) return batch.definitions.map((_, i) => unresolved(i + 1));
  if (found.length === 1) items[found[0].index - 1] = found[0];
  return items;
}

function mapped(state, cut, batch, capture, ruling, at) {
  const chain = verifyDerivationChain(state, { ruling });
  const { word, wordSha256, sourceCommit } = capture;
  const { proposal, handoff, judge, claims } = chain;
  need(handoff.phase === batch.phase && judge.phase === batch.phase && cut.ancestor(sourceCommit, handoff.view)
    && cut.ancestor(cut.handoff(ruling).commit, at) && proposal.sourceWords.includes(word)
    && chain.ruling.wordAssessments.some(w => w.id === word && w.assessment === "captured"), "unverified mapping source or ruling");
  const rows = Array.isArray(proposal.answerItems) ? proposal.answerItems : [proposal.answerItems];
  const matches = rows.filter(row => row?.batch === batch.id && row.word === word);
  const [mapping] = matches;
  need(matches.length === 1 && mapping.wordSha256 === wordSha256 && mapping.batchDigest === batch.batchDigest
    && Array.isArray(mapping.items) && mapping.items.length, "missing or ambiguous answerItems binding");
  const seen = new Set();
  return mapping.items.map(item => {
    const { index, claimId, option, status = "selected", supersedes } = item ?? {};
    const q = batch.definitions[index - 1];
    need(Number.isInteger(index) && q && !seen.has(index) && claims.some(c => c.claimId === claimId && c.sourceRefs.includes(word))
      && Object.keys(item).every(k => ["index", "claimId", "status", "option", "supersedes"].includes(k))
      && (status === "selected" ? q.options.includes(option) : ["withdrawn", "rejected", "unresolved"].includes(status) && option === undefined)
      && (supersedes === undefined || /^W-[a-f0-9]{10}$/.test(supersedes)), "invalid or unadmitted answer item " + index);
    seen.add(index);
    return { index, claimId, status, ...(option === undefined ? {} : { option }), ...(supersedes ? { supersedes } : {}) };
  }).sort((a, b) => a.index - b.index);
}

function answerProof(context, batch, word, ruling, at) {
  const { state, cut } = context;
  need(batch?.definitions && batch.commit, "expected a committed, provenance-bound batch");
  context.capture ??= captureReader(state, cut);
  const capture = context.capture(word, batch, at);
  const explicit = direct(batch, capture.words);
  const items = ruling ? mapped(state, cut, batch, capture, ruling, at) : explicit;
  for (const choice of explicit) if (choice.status === "selected")
    need(items.some(item => item.index === choice.index && item.option === choice.option), "mapping contradicts explicit selection");
  return { batch: batch.id, batchDigest: batch.batchDigest, ...capture, items, ...(ruling ? { ruling } : {}) };
}

function settle(batch, event) {
  const byIndex = new Map(event.items.map(item => [item.index, item]));
  const wasAnswered = batch.answered;
  for (const [i, q] of batch.definitions.entries()) {
    const index = i + 1, next = byIndex.get(index), prior = batch.items[i];
    const dependency = q.dependsOn ? batch.items[q.dependsOn - 1] : null;
    const key = dependency?.option;
    const changed = prior.dependsOnOption && prior.dependsOnOption !== key;
    if (changed) batch.items[i] = unresolved(index);
    if (!next || next.status === "unresolved") continue;
    if (next.supersedes) need(prior.word === next.supersedes && prior.word !== event.word, "supersedes must name the effective prior word for item " + index);
    if (closed(prior) && (next.status === "selected" || next.status === "rejected")) {
      if (prior.option === next.option && prior.status === next.status && !next.supersedes && !changed) continue;
      need(next.supersedes === prior.word, "a conflicting revision must explicitly supersede " + prior.word);
    }
    if (dependency && next.status === "selected" && !key) continue;
    batch.items[i] = { ...next, word: event.word, ...(key ? { dependsOnOption: key } : {}),
      ...(event.ruling ? { ruling: event.ruling } : {}) };
  }
  batch.verifiedAnswers.push(event);
  batch.answered = batch.items.every(closed);
  if (!batch.answered) batch.settledAt = null;
  else if (!wasAnswered) batch.settledAt = event.time;
  batch.answers = batch.answered ? batch.verifiedAnswers.filter(a => a.items.some(item => item.status !== "unresolved")) : [];
}

function replacement(batches, event, cut, at) {
  const original = batches.find(b => b.id === event.batch), later = batches.find(b => b.id === event.replacedBy);
  need(original && later && original.id < later.id && !original.answered && !original.replacedBy
    && later.answered && !later.replacedBy && later.commit && cut.ancestor(later.commit, at)
    && original.commit !== later.commit && cut.ancestor(original.commit, later.commit), "expected a later answered replacement for " + event.batch);
  const named = new RegExp("(?<![\\w-])" + original.id + "(?![\\w-])");
  need(later.definitions?.some(q => [q.question, q.context, q.whyAsked].some(value => named.test(value)))
    && original.questions.length && original.questions.every((question, i) => {
      const old = original.definitions?.[i];
      return later.definitions.some(q => norm(q.question) === norm(question) && (!old || old.options.every(o => q.options.includes(o))));
    }), "replacement must name and cover every earlier question");
  original.replacedBy = later.id;
  original.superseded = true;
  original.answered = true;
}

function loadBatches(state, cut, candidate) {
  const files = [...candidate.files].filter(p => /^owner\/B-\d{4}\.md$/.test(p)).sort();
  const batches = [];
  const historical = [...ownerPublications(state, cut).keys()].filter(p => p.startsWith("owner/"));
  need(historical.every(file => files.includes(file)), "missing original owner batch");
  cut.preload(files);
  for (const file of files) {
    const text = candidate.read(file);
    const batch = batchHeader(file, text);
    const first = cut.firstPublication(file);
    need(candidate !== state || first, "uncommitted owner batch " + file);
    need(!first || cut.original(file).equals(Buffer.from(text)), "changed batch " + file);
    batch.commit = first?.commit;
    if (!cut.hasRecord(file)) {
      const previous = batches.at(-1);
      need(batch.id === "B-" + numbered(Number(previous?.id.slice(2) ?? 0) + 1)
        && (!first || !previous || cut.ancestor(previous.commit, first.commit)), "invalid historical batch allocation " + batch.id);
      const ordinal = intentBatches(batches, batch.phase, batch.requirement).length + 1;
      const proof = projectBatch(state, { ...batch, ordinal, at: first?.parent ?? headOf(state) });
      need(proof.text === text, "batch differs from committed questions " + batch.id);
      Object.assign(batch, proof, { items: proof.definitions.map((_, i) => unresolved(i + 1)), verifiedAnswers: [] });
    }
    batches.push(batch);
  }
  return batches;
}

function replay(state, candidate, pending) {
  const cut = authorityCut(state);
  if (!cut) return batchesFrom([...candidate.files], candidate.read);
  const context = { state, cut };
  const batches = loadBatches(state, cut, candidate);
  const rows = publishedRows(state, cut, ANSWERS);
  const committed = cut.bytesAt(ANSWERS)?.toString() ?? "";
  const log = candidate.read(ANSWERS);
  need(log.startsWith(committed) && (!committed || committed.endsWith("\n") || log.length === committed.length || log[committed.length] === "\n"),
    "answers must preserve the committed prefix");
  need(candidate !== state || log === committed, "expected original committed answer log");
  const events = parseEvents(log);
  if (pending) events.push(pending);
  const applied = new Set();
  for (const [i, e] of events.entries()) {
    const at = rows[i]?.parent ?? headOf(state);
    const batch = batches.find(b => b.id === e.batch);
    need(batch, "unknown batch " + e.batch);
    if (rows[i]?.inPrefix) {
      if (e.replacedBy) batch.replacedBy = e.replacedBy;
      else batch.answers.push(e);
      batch.answered = true;
    } else if (e.replacedBy) {
      need(Object.keys(e).every(k => ["batch", "time", "replacedBy", "note"].includes(k)), "invalid replacement fields");
      replacement(batches, e, cut, at);
    } else if ("word" in e) {
      const expected = answerProof(context, batch, e.word, e.ruling, at);
      if (e === pending) {
        const repeat = batch.verifiedAnswers.find(a => a.word === e.word && a.ruling === e.ruling);
        if (repeat) return { event: repeat, repeat: true };
        Object.assign(e, expected);
      }
      const { time, outcome, ...proof } = e;
      need(!batch.replacedBy && same(proof, expected), "answer differs from original evidence");
      const key = digest(proof);
      if (!applied.has(key)) settle(batch, e);
      applied.add(key);
    } else need(Object.keys(e).every(k => ["batch", "time", "words", "outcome"].includes(k)), "invalid observation fields");
  }
  for (const b of batches) if (b.replacedBy && !batches.find(other => other.id === b.replacedBy)?.answered) {
    b.replacedBy = null;
    b.answered = b.answers.length > 0;
  }
  return pending ? { event: pending } : batches;
}

export function decisionState(state, candidate = state) {
  return replay(state, candidate);
}

export function checkEvent(state, candidate, event) {
  return replay(state, candidate, { ...event });
}

function decisionNumbers(state, cut) {
  const files = [...ownerPublications(state, cut).keys()].filter(p => p.startsWith("decisions/"));
  const next = Math.max(0, ...files.map(path => Number(path.slice(-7, -3)))) + 1;
  return { files, next };
}

export function renderOwnerDecision(state, { batch, item, word }) {
  const b = decisionState(state).find(b => b.id === batch);
  const selection = b?.items?.[item - 1];
  need(Number.isInteger(item) && item > 0 && selection?.status === "selected" && selection.word === word && !b.superseded,
    "no effective positive selection for this batch, item and word");
  const source = b.verifiedAnswers.find(a => a.word === word && a.ruling === selection.ruling);
  const body = canonical({ batch, batchDigest: b.batchDigest, questionDigest: b.questionDigest, item,
    question: b.questions[item - 1], option: selection.option, word, wordSha256: source.wordSha256, sourceCommit: source.sourceCommit,
    ...(selection.ruling ? { ruling: selection.ruling, claimId: selection.claimId } : {}) });
  function project(id) {
    return { path: "decisions/" + id + ".md", text: "# " + id + " Owner decision\n\nid: " + id + "\nby: owner (" + batch + ")\n\n" + body + "\n" };
  }
  const cut = authorityCut(state), { files, next } = decisionNumbers(state, cut);
  cut.preload(files);
  const prior = files.filter(p => {
    const first = cut.firstPublication(p);
    const expected = Buffer.from(project(p.slice(-9, -3)).text);
    return cut.bytesAt(p, first.commit)?.equals(expected) || cut.bytesAt(p)?.equals(expected);
  });
  need(prior.length < 2, "ambiguous prior owner decision");
  if (prior.length) {
    const [path] = prior, first = cut.firstPublication(path);
    const before = { ...recordsSnapshot(state.records, first.parent), product: state.product };
    const expected = renderOwnerDecision(before, { batch, item, word });
    need(expected.path === path && cut.original(path).equals(Buffer.from(expected.text)), "invalid original owner decision");
    return expected;
  }
  need(next <= 9999, "decision ID range exhausted");
  return project("D-" + numbered(next));
}
