#!/usr/bin/env node
// D-0015, D-0031, F-0015, I-0005, design/replaced-batches.md#the-record, design/generative-engine-c.md#the-batch
import "./lib/unbind-git.mjs";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cli, need, parseArgs, UsageError } from "./lib/args.mjs";
import { HANDOFFS, parseUniqueJSON } from "./lib/handoff.mjs";
import { recordsSnapshot } from "./lib/records-commit.mjs";
import { authorityCut } from "./lib/authority-cut.mjs";
import {
  ANSWERS, BATCH, batchesFrom, checkEvent, decisionState, INTENT, intentBatches, INTENT_BATCHES_PER_REQUIREMENT,
  OUTCOMES, parseEvents, projectBatch, render, renderOwnerDecision, validate,
} from "./lib/decision-proof.mjs";

export { ANSWERS, batchesFrom, INTENT, intentBatches, INTENT_BATCHES_PER_REQUIREMENT, OUTCOMES, parseEvents, render, validate };

const text = v => typeof v === "string" && v.trim().length > 0;
const norm = s => s.toLowerCase().replace(/\s+/g, " ").trim();
const line = s => s.replace(/\s+/g, " ").trim();
export const ROLE_SENDER_RE = /^R-\d{4}-(?:reviewer|judge)(?:-[a-z0-9-]+)*$/;
const usage = () => "decisions.mjs validate <decisions.json> | send --records R --file F --phase P --from R-NNNN-role"
  + ` | answer --records R --batch B-NNNN (--word W-xxxxxxxxxx [--ruling ID] | --words TEXT) [--outcome ${OUTCOMES.join("|")}]`
  + " | render-decision --records R --batch B-NNNN --item N --word W-xxxxxxxxxx"
  + ` | replace --records R --batch B-NNNN --by B-MMMM [--note "<why>"] | status --records R [--phase P]`;

export function readJson(file) {
  try { return parseUniqueJSON(readFileSync(file, "utf8")); } catch (e) { return { invalid: `${file} is not JSON: ${e.message}` }; }
}

export const parseAnswers = textOfFile => parseEvents(textOfFile).filter(e => !("replacedBy" in e));

const names = (t, id) => new RegExp(`(?<![\\w-])${id}(?![\\w-])`).test(t);

export function replacementProblem({ batch, replacedBy: by }, { exists, textOf }, prior) {
  for (const id of [batch, by]) if (!exists(id)) return `unknown batch ${id}: owner/${id}.md does not exist`;
  if (batch === by) return `${batch} cannot replace itself`;
  if (Number(by.slice(2)) < Number(batch.slice(2))) return `${by} was sent before ${batch}; only a later batch replaces it`;
  if (!prior.some(e => e.batch === by && !("replacedBy" in e))) return `${by} is not answered: ${batch} closes only through the owner's answer to the batch that replaced it`;
  if (prior.some(e => e.batch === batch && !("replacedBy" in e))) return `${batch} is already answered by the owner's words`;
  const earlier = prior.find(e => e.batch === batch && "replacedBy" in e);
  if (earlier) return `${batch} was already replaced by ${earlier.replacedBy}`;
  if (!names(textOf(by), batch)) return `${by} does not name ${batch}: a replacing batch says which batch it replaces`;
  return null;
}

export function replacementProblems(events, batchFiles, state = batchFiles.state) {
  if (state) {
    try {
      if (!authorityCut(state)) return replacementProblems(events, batchFiles, null);
      const candidate = batchFiles.candidate ?? state;
      if (JSON.stringify(parseEvents(candidate.read(ANSWERS))) !== JSON.stringify(events)) return ["answer events differ from candidate"];
      decisionState(state, candidate);
      return [];
    } catch (error) { return [error.message]; }
  }
  return events.flatMap((e, i) => {
    if (!("replacedBy" in e)) return [];
    const problem = replacementProblem(e, batchFiles, events.slice(0, i));
    return problem ? [`${ANSWERS}:${i + 1}: ${problem}`] : [];
  });
}

const eventsOf = records => (existsSync(join(records, ANSWERS)) ? parseEvents(readFileSync(join(records, ANSWERS), "utf8")) : []);

function activeSnapshot(records) {
  if (!existsSync(join(records, ".git"))) {
    const loop = join(records, "loop.json");
    if (existsSync(loop) && readJson(loop)?.authorityCut) throw new Error("active records require original Git history");
    return null;
  }
  const snap = recordsSnapshot(records);
  return authorityCut(snap) ? snap : null;
}

function regular(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error("expected a regular file: " + file);
  return Boolean(stat);
}

function ownerDir(records) {
  const dir = join(records, "owner");
  if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === false) throw new Error("expected a regular owner directory");
  return dir;
}

function withDraftAnswers(state) {
  const path = join(ownerDir(state.records), "answers.jsonl");
  const log = regular(path) ? readFileSync(path, "utf8") : "";
  return { files: state.files, read: p => p === ANSWERS ? log : state.read(p) };
}

export function batches(records) {
  const pinned = activeSnapshot(records);
  return pinned ? decisionState(pinned) : draftBatches(records);
}

function draftBatches(records) {
  const dir = join(records, "owner");
  if (!existsSync(dir)) return [];
  return batchesFrom(readdirSync(dir).map(f => `owner/${f}`), path => {
    const file = join(records, path);
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  });
}

export const batchState = b => (b.answers.length ? "answered" : b.replacedBy ? `replaced by ${b.replacedBy}` : "open");

function senderHandoffMissing(records, sender) {
  const file = join(records, HANDOFFS);
  if (!existsSync(file)) return false;
  for (const row of readFileSync(file, "utf8").split("\n")) {
    if (!row.trim()) continue;
    try { if (JSON.parse(row)?.id === sender) return false; } catch {}
  }
  return true;
}

export function send(records, raw, { phase, from, file }) {
  const checked = raw?.invalid ? { questions: [], errors: [raw.invalid] } : validate(raw);
  if (checked.errors.length) return { errors: checked.errors };
  const { questions, kind, requirement } = checked;
  const sender = typeof from === "string" ? line(from) : "";
  const roleSender = ROLE_SENDER_RE.test(sender);
  if (kind === INTENT && !roleSender)
    return { errors: [], refused: `intent batch requires --from matching R-NNNN-(reviewer|judge)* (got ${JSON.stringify(sender)}); consult the Generation Engine before escalating to the owner` };
  const state = activeSnapshot(records);
  const all = state ? decisionState(state) : draftBatches(records);
  const earlier = kind === INTENT ? intentBatches(all, phase, requirement) : [];
  if (earlier.length >= INTENT_BATCHES_PER_REQUIREMENT)
    return { errors: [], refused: `phase ${line(phase)} already holds ${earlier.length} intent batches for ${requirement} (${earlier.join(", ")}): one batch and at most one follow-up per requirement` };
  const id = `B-${String(Math.max(0, ...all.map(b => Number(b.id.slice(2)))) + 1).padStart(4, "0")}`;
  const asked = new Set(all.filter(b => b.phase === line(phase)).flatMap(b => b.questions.map(norm)));
  const repeats = questions.filter(q => asked.has(norm(q.question))).map(q => q.question);
  const senderScreening = state ? [] : !roleSender
    ? [`--from ${JSON.stringify(sender)} does not match a reviewer/judge hand-off (R-NNNN-(reviewer|judge)*); consult the Generation Engine before escalating to the owner`]
    : senderHandoffMissing(records, sender)
      ? [`--from ${sender} has no recorded hand-off in ${HANDOFFS}`]
      : [];
  const options = { phase, from, questions, kind, requirement, ordinal: earlier.length + 1 };
  let body;
  try {
    if (!BATCH.test(id)) throw new Error("batch ID range exhausted");
    if (state && (!roleSender || sender !== from || !line(phase) || phase !== line(phase))) throw new Error("invalid sender or phase");
    if (state && file) regular(file);
    body = state ? projectBatch(state, { ...options, id, raw, bytes: file ? readFileSync(file) : null }).text : render(id, options);
    const dir = ownerDir(records);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, id + ".md"), body, { flag: "wx" });
  } catch (e) { return { errors: [], refused: e.message }; }
  const intent = kind === INTENT ? { requirement, earlier, recorded: existsSync(join(records, "purpose", `${requirement}.md`)) } : null;
  return { errors: [], id, file: `owner/${id}.md`, repeats, intent, senderScreening };
}

function appendEvent(records, event) {
  const path = join(ownerDir(records), "answers.jsonl");
  const old = regular(path) ? readFileSync(path, "utf8") : "";
  appendFileSync(path, (old && !old.endsWith("\n") ? "\n" : "") + JSON.stringify(event) + "\n");
}

export function answer(records, id, words, now = new Date(), { outcome, word, ruling } = {}) {
  if (!BATCH.test(id ?? "")) throw new UsageError("--batch must be B-NNNN");
  if ((word !== undefined) === (words !== undefined) || ruling !== undefined && !word)
    throw new UsageError("use exactly one of --word or --words, and --ruling only with --word");
  if (word === undefined && !text(words)) throw new UsageError("the owner's answer is empty; record the owner's words verbatim");
  if (outcome !== undefined && !OUTCOMES.includes(outcome))
    throw new UsageError(`--outcome must be one of ${OUTCOMES.join(", ")} (the lead's reading of the answer), not ${JSON.stringify(outcome)}; nothing written`);
  const state = activeSnapshot(records);
  const base = { batch: id, time: now.toISOString().slice(0, 19) + "Z", ...(outcome === undefined ? {} : { outcome }) };
  if (word !== undefined) {
    if (!state) throw new Error("--word requires activated records and a committed batch");
    const checked = checkEvent(state, withDraftAnswers(state), { ...base, word, ...(ruling ? { ruling } : {}) });
    if (!checked.repeat) appendEvent(records, checked.event);
    return checked.event;
  }
  if (!regular(join(ownerDir(records), id + ".md"))) throw new UsageError(`owner/${id}.md does not exist`);
  const event = { ...base, words };
  if (state) checkEvent(state, withDraftAnswers(state), event);
  else eventsOf(records);
  appendEvent(records, event);
  return event;
}

export function replace(records, id, by, { note = "", now = new Date() } = {}) {
  for (const [flag, value] of [["--batch", id], ["--by", by]]) if (!BATCH.test(value ?? "")) throw new UsageError(`${flag} must be B-NNNN`);
  const state = activeSnapshot(records);
  const event = { batch: id, time: now.toISOString().slice(0, 19) + "Z", replacedBy: by, ...(text(note) ? { note: line(note) } : {}) };
  if (state) {
    try { checkEvent(state, withDraftAnswers(state), event); }
    catch (error) { return { problem: error.message }; }
    appendEvent(records, event);
    return { event };
  }
  const events = eventsOf(records);
  const file = batch => join(records, "owner", `${batch}.md`);
  const problem = replacementProblem(event, { exists: batch => existsSync(file(batch)), textOf: batch => readFileSync(file(batch), "utf8") }, events);
  if (problem) return { problem };
  appendEvent(records, event);
  return { event };
}

export function statusLine(b) {
  const intent = b.kind === INTENT ? `  intent ${b.requirement}` : "";
  const outcome = b.answers.length ? `  outcome ${b.answers.map(a => a.outcome ?? "none").join(", ")}` : "";
  const items = b.items ? "  items " + b.items.map(i => i.index + "=" + i.status).join(", ") : "";
  return `${b.id} ${batchState(b)}  phase ${b.phase}  from ${b.from}  ${b.questions.length} question(s)${intent}${outcome}${items}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) cli(() => {
  const args = parseArgs(process.argv.slice(2));
  const [command, file] = args._;
  const allowed = {
    send: ["records", "file", "phase", "from"], answer: ["records", "batch", "word", "words", "ruling", "outcome"],
    "render-decision": ["records", "batch", "item", "word"], replace: ["records", "batch", "by", "note"],
  };
  if (Object.hasOwn(allowed, command)) {
    const flags = process.argv.slice(3).filter(s => s.startsWith("--")).map(s => s.slice(2));
    if (args._.length !== 1 || flags.some(k => !allowed[command].includes(k)) || new Set(flags).size !== flags.length)
      throw new UsageError(usage());
  }
  try {
    if (command === "validate") {
      if (!file) throw new UsageError("decisions.mjs validate <decisions.json>");
      const raw = readJson(file);
      const checked = raw?.invalid ? { questions: [], errors: [raw.invalid] } : validate(raw);
      for (const e of checked.errors) console.log(`not sendable: ${e}`);
      if (checked.errors.length) return 1;
      console.log(`sendable: ${checked.questions.length} question(s)${checked.kind === INTENT ? `; intent batch for ${checked.requirement}; dependsOn uses one-based question numbers` : ""}`);
      checked.questions.forEach((q, i) => {
        if (q.dependsOn) console.log(`question ${i + 1} depends on question ${q.dependsOn} (${checked.questions[q.dependsOn - 1].question}); ${q.ifOther.length} conditional recommendation(s)`);
      });
      return 0;
    }
    if (command === "send") {
      need(args, "records", "file", "phase", "from");
      const r = send(args.records, readJson(args.file), { phase: args.phase, from: args.from, file: args.file });
      for (const e of r.errors) console.log(`not sendable: ${e}`);
      if (r.errors.length) return 1;
      if (r.refused) {
        console.error(`refused: ${r.refused}; nothing written`);
        return 2;
      }
      for (const s of r.senderScreening ?? []) console.error(`screening: ${s}`);
      for (const q of r.repeats) console.log(`screening: already asked in phase ${args.phase}: ${q}`);
      if (r.intent?.earlier.length) console.log(`screening: follow-up intent batch for ${r.intent.requirement} after ${r.intent.earlier.join(", ")}; no further intent batch for it in phase ${args.phase}`);
      if (r.intent && !r.intent.recorded) console.log(`screening: ${r.intent.requirement} has no record purpose/${r.intent.requirement}.md in the records`);
      console.log(`wrote ${r.file}; commit it by explicit path`);
      return 0;
    }
    if (command === "answer") {
      need(args, "records", "batch");
      for (const k of ["word", "ruling"]) if (k in args) need(args, k);
      const event = answer(args.records, args.batch, args.words, new Date(), args);
      console.log(JSON.stringify(event));
      if (!event.outcome) console.error(`screening: no --outcome; the precision of the loop's recommendations counts only answers that carry one (${OUTCOMES.join(", ")})`);
      return 0;
    }
    if (command === "render-decision") {
      need(args, "records", "batch", "word", "item");
      if (!BATCH.test(args.batch) || !/^[1-9]\d*$/.test(args.item) || !/^W-[a-f0-9]{10}$/.test(args.word)) throw new UsageError(usage());
      const { text } = renderOwnerDecision(recordsSnapshot(args.records), { ...args, item: Number(args.item) });
      process.stdout.write(text);
      return 0;
    }
    if (command === "replace") {
      need(args, "records", "batch", "by");
      const r = replace(args.records, args.batch, args.by, { note: args.note ?? "" });
      if (r.problem) {
        console.error(`refused: ${r.problem}; nothing written`);
        return 2;
      }
      console.log(JSON.stringify(r.event));
      return 0;
    }
    if (command === "status") {
      need(args, "records");
      const list = batches(args.records).filter(b => !args.phase || b.phase === args.phase);
      for (const b of list) console.log(statusLine(b));
      if (!list.length) console.log("no batches");
      return 0;
    }
    throw new UsageError(usage());
  } catch (error) {
    if (error instanceof UsageError) throw error;
    console.error("refused: " + error.message);
    return 2;
  }
});
