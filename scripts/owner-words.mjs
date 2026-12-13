#!/usr/bin/env node
// F-0002, F-0009, F-0015, F-0019, F-0024, P-0021, D-0052, R-0032-reviewer-architecture, R-0067-judge-frame-orca
import "./lib/unbind-git.mjs";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appendJsonLines, commitRecords, recordsSnapshot } from "./lib/records-commit.mjs";
import { cli, need, parseArgs, UsageError } from "./lib/args.mjs";
import { extractHookDirs, isAntigravityHook, resolveAuthoritativeTranscript, unwrapAntigravityUserText } from "./lib/antigravity.mjs";
import { antigravityHookSession, checkAntigravityTurnConfirmation, deferredTurnState } from "./lib/antigravity-words.mjs";
import { mintForceLease, parseForceDirective, revokeForceLease } from "./lib/force-lease.mjs";
import { appendWords, captureOwnerText, claudeHookSession, CLASSES, committedWords, deferOwnerTurn, deferredOwnerTurn, discardOwnerPrompt,
  findVerbatimQuoteMatches, hasPendingForSession, isRoutineCheckInCandidate, LINKS, MARKS, markProblem, parseWords, pendingOwnerPrompts, projectRoots,
  queueOwnerPrompt, reconcileOwnerPrompts, recordFilteredMail, sameClass, sha, syncPromptSession, transcriptStoreWordsReport, transcriptWordsReport,
  wordClasses, WORDS } from "./lib/owner-words.mjs";
import { isHumanOrigin, screenedMail } from "./lib/owner-words-core.mjs";
import { loadHookStore, matchHookProduct, productState } from "./lib/registry.mjs";
import { appendIntake } from "./lib/owner-intake.mjs";
import { indexOfTree, openWords, ownerTree } from "./records-check.mjs";

export { findVerbatimQuoteMatches, isRoutineCheckInCandidate };

const mailDiagnostic = n => `owner-words: screening filtered ${n} Orca mail-shaped turn(s) without positive origin proof; review filteredMail.entries and record any the owner wrote`;
const agInject = message => JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: message } }] });
const joinNotes = (...notes) => notes.filter(Boolean).join("\n") || null;
const agNotices = (...notes) => joinNotes(...notes) ? agInject(joinNotes(...notes)) : "{}";
export const recordsWorkDirs = records => [productState({ name: null, records: resolve(records) }).cfg?.workDir].filter(Boolean);

function refreshIndex({ records, tree, read, add }) {
  const index = indexOfTree(records, tree());
  if (index !== read("INDEX.md")) add("INDEX.md", index);
}

function parseWordIds(argv) {
  const raw = [];
  let hasIdsFlag = false;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--id" || token === "--ids") {
      if (token === "--ids") hasIdsFlag = true;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) continue;
      i++;
      for (const part of next.split(/[\s,]+/)) if (part) raw.push(part);
    } else if (token.startsWith("--id=") || token.startsWith("--ids=")) {
      const isIds = token.startsWith("--ids=");
      if (isIds) hasIdsFlag = true;
      for (const part of token.slice(isIds ? 6 : 5).split(/[\s,]+/)) if (part) raw.push(part);
    }
  }
  const ids = [...new Set(raw)];
  return { ids, batch: hasIdsFlag || ids.length > 1 };
}

function pendingStepBound(prompt) {
  if (Number.isInteger(prompt.anchorStep)) return prompt.anchorStep;
  if (Number.isInteger(prompt.observedUserStep)) return prompt.observedUserStep;
  return -1;
}

const NONE = { word: null, mail: null };
const turnOf = (source, session, raw, human, event) => {
  const text = raw === null ? null : captureOwnerText(raw, { human }), mail = text === null ? screenedMail(raw, { human }) : null;
  return { word: text === null ? null : { source, session, time: new Date().toISOString(), text, event }, mail: mail && { source, session, event, ...mail } };
};

function hookTurn(input, projects, harness, workDirs) {
  if (isAntigravityHook(input, harness)) {
    if (typeof input?.lastUserInput !== "string" || !antigravityHookSession(input, projects, { workDirs })) return NONE;
    return turnOf("antigravity", input.conversationId, unwrapAntigravityUserText(input.lastUserInput), isHumanOrigin(input), null);
  }
  if (typeof input?.prompt !== "string" || !claudeHookSession(input, projects, { workDirs })) return NONE;
  if (input.promptSource === "system" || input.origin?.kind) return NONE;
  return turnOf("claude", input.session_id, input.prompt, isHumanOrigin(input), input.prompt_id ?? input.promptId ?? input.message_id ?? input.uuid ?? null);
}

export const hookWord = (input, projects, _records, _env = process.env, harness = null, { workDirs = [] } = {}) => hookTurn(input, projects, harness, workDirs).word;

function keepFilteredMail(records, mail) {
  if (!mail) return;
  const { file } = recordFilteredMail(records, [mail]);
  console.error(`owner-words: screening filtered an Orca mail-shaped turn (${mail.kind}) without positive origin proof; the candidate is kept in ${file}`);
}

function reportFilteredMail(records, found) {
  const { file, fresh } = recordFilteredMail(records, found);
  return { count: found.length, ledger: file, entries: fresh };
}

const timedGrant = text => { const directive = parseForceDirective(text); return directive?.action === "grant" && directive.mode === "ttl" ? directive : null; };
const unexpiredGrant = held => Date.now() - Date.parse(held?.time ?? "") < (timedGrant(held?.text)?.ttlMs ?? 0);

export function settleDeferredTurn(records, session, transcriptPath, { holdTimedGrant = false } = {}) {
  const deferred = deferredOwnerTurn(records, session);
  if (!deferred || deferred.confirmedEvent) return deferred ? { deferred, state: "turn", event: deferred.confirmedEvent, text: deferred.text } : null;
  const settled = deferredTurnState(transcriptPath, deferred.anchorStep);
  if (settled.truncated) queueOwnerPrompt(records, { ...deferred, event: settled.event });
  const confirmed = settled.state === "turn" && settled.text === deferred.text;
  if (holdTimedGrant && confirmed && timedGrant(deferred.text)) deferOwnerTurn(records, session, { ...deferred, confirmedEvent: settled.event });
  else if (settled.state !== "waiting") deferOwnerTurn(records, session, null);
  return { deferred, ...settled };
}

function applyForceHook(prompt, harness, records, env = process.env) {
  const directive = parseForceDirective(prompt.text);
  if (directive?.action === "grant") {
    const lease = mintForceLease({
      sessionId: prompt.session,
      harness,
      mode: directive.mode,
      ttlMs: directive.ttlMs,
      promptText: prompt.text,
      records,
      reason: directive.reason,
      env,
    });
    return `force-lease: active (${directive.mode}, expires ${lease.expiresAt}) — lead-guard product-edit bypass granted for this owner-authorized turn; direct git push and lease-dir protection remain enforced`;
  }
  if (directive?.action === "revoke") {
    revokeForceLease(prompt.session, { reason: "owner-off", env });
    return "force-lease: revoked for session";
  }
  revokeForceLease(prompt.session, { mode: "turn", reason: "new-non-force-prompt", env });
  return null;
}

function applyHeldGrant(records, session, env) {
  const held = typeof session === "string" && session ? deferredOwnerTurn(records, session) : null;
  if (!held?.confirmedEvent) return { held: null, notice: null };
  deferOwnerTurn(records, session, null);
  return { held, notice: unexpiredGrant(held) ? applyForceHook(held, "antigravity", records, env) : null };
}

function resolveDeferredTurn(input, records, env) {
  const { held, notice } = applyHeldGrant(records, input.conversationId, env);
  if (held) return agNotices(notice);
  const settled = settleDeferredTurn(records, input.conversationId, input.transcriptPath);
  return agNotices(settled?.state === "turn" && settled.text === settled.deferred.text ? applyForceHook(settled.deferred, "antigravity", records, env) : null);
}

function captureAntigravity(input, { projects, records, workDirs = [], env = process.env }) {
  const invocationNum = typeof input?.invocationNum === "number" ? input.invocationNum : null;
  const scope = { workDirs };
  if (invocationNum !== null && invocationNum > 0) {
    const deferred = deferredOwnerTurn(records, input?.conversationId);
    if (!deferred && !hasPendingForSession(records, input?.conversationId)) return "{}";
    if (!antigravityHookSession(input, projects, scope)) return "{}";
    const actual = input.transcriptPath ? resolveAuthoritativeTranscript(input.transcriptPath) : null;
    if (actual && existsSync(actual)) syncPromptSession("antigravity", records, projects, input, scope);
    return deferred ? resolveDeferredTurn(input, records, env) : "{}";
  }
  const { held, notice: heldNotice } = applyHeldGrant(records, input?.conversationId, env);
  if (typeof input?.conversationId === "string" && input.conversationId) deferOwnerTurn(records, input.conversationId, null);
  const { word: prompt, mail } = hookTurn(input, projects, "antigravity", workDirs);
  keepFilteredMail(records, mail);
  if (!prompt) return agNotices(heldNotice);
  const actual = input.transcriptPath ? resolveAuthoritativeTranscript(input.transcriptPath) : null;
  const synced = actual && existsSync(actual) ? syncPromptSession("antigravity", records, projects, input, scope) : { words: [], echoes: [] };
  const { confirmed, replay, event, latestUserStep } = checkAntigravityTurnConfirmation({
    transcriptPath: actual, text: prompt.text, initialNumSteps: input.initialNumSteps, session: prompt.session, words: synced.words, echoes: synced.echoes,
  });
  if (replay) {
    deferOwnerTurn(records, prompt.session, { ...prompt, anchorStep: input.initialNumSteps - 1 });
    return agNotices(heldNotice);
  }
  const sameHeldEvent = held && held.text === prompt.text && event === held.confirmedEvent;
  const forceNotice = sameHeldEvent ? heldNotice : joinNotes(heldNotice, applyForceHook(prompt, "antigravity", records, env));
  if (confirmed) return agNotices(forceNotice);
  const activePending = pendingOwnerPrompts(records, prompt.session);
  if (activePending.length) {
    const latest = activePending.reduce((a, b) => {
      const sa = pendingStepBound(a), sb = pendingStepBound(b);
      if (sa !== sb) return sb > sa ? b : a;
      return String(b.time ?? "") >= String(a.time ?? "") ? b : a;
    });
    if (latest.text === prompt.text && (latestUserStep === null || latestUserStep <= pendingStepBound(latest)))
      return agNotices(forceNotice);
  }
  const anchorStep = Number.isInteger(input.initialNumSteps) && input.initialNumSteps >= 1 ? input.initialNumSteps - 1 : null;
  const pendingEvent = event ?? (anchorStep !== null ? `step-${anchorStep}` : null);
  const key = sha(JSON.stringify(["antigravity", prompt.session, input.initialNumSteps ?? "turn", sha(prompt.text)]));
  queueOwnerPrompt(records, {
    ...prompt,
    event: pendingEvent,
    ...(anchorStep !== null ? { anchorStep } : Number.isInteger(latestUserStep) ? { observedUserStep: latestUserStep } : {}),
    pendingKey: key,
  });
  const pendingNotice = "owner-words: prompt saved pending transcript confirmation; run owner-words.mjs sync if it is still pending after the turn";
  return agInject(forceNotice ? `${forceNotice}\n${pendingNotice}` : pendingNotice);
}

function runCaptureScoped(input, isAg, projects, records, workDirs) {
  if (isAg) { console.log(captureAntigravity(input, { projects, records, workDirs })); return; }
  const { word: prompt, mail } = hookTurn(input, projects, null, workDirs);
  keepFilteredMail(records, mail);
  if (!prompt) return;
  const forceNotice = applyForceHook(prompt, "claude", records);
  const queued = queueOwnerPrompt(records, { ...prompt, text: input.prompt });
  const { pending, words } = input.transcript_path ? syncPromptSession("claude", records, projects, input, { workDirs }) : { pending: [queued], words: [] };
  if (forceNotice) console.log(forceNotice);
  if (queued && pending.includes(queued) && !words.some(word => word.text === prompt.text))
    console.log("owner-words: prompt saved pending transcript confirmation; run owner-words.mjs sync if it is still pending after the turn");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  if (command === "capture") {
    const harnessFlag = args.harness || null;
    let isAg = harnessFlag === "antigravity";
    try {
      const hasOwnerStore = "owner-store" in args;
      if (hasOwnerStore && "records" in args) throw new UsageError("--owner-store and --records exclude each other");
      const input = JSON.parse(readFileSync(0, "utf8") || "{}");
      isAg = isAntigravityHook(input, harnessFlag);
      if (hasOwnerStore) {
        const hookDirs = isAg ? extractHookDirs(input) : (typeof input?.cwd === "string" && input.cwd ? [input.cwd] : []);
        if (!hookDirs.length) { if (isAg) console.log("{}"); }
        else {
          const loaded = loadHookStore(args["owner-store"]);
          if (!loaded.ok) throw new Error(loaded.error);
          const routed = matchHookProduct(hookDirs, loaded.products);
          if (routed.status === "skip") { if (isAg) console.log("{}"); }
          else if (routed.status === "ambiguous") throw new Error(routed.error);
          else runCaptureScoped(input, isAg, routed.projects, routed.product.records, loaded.workspaces);
        }
      } else {
        need(args, "records", "project");
        runCaptureScoped(input, isAg, projectRoots(args.project), args.records, recordsWorkDirs(args.records));
      }
    } catch (e) {
      const firstLine = String(e?.message ?? e).split("\n")[0];
      const msg = `owner-words: the owner's message was NOT recorded (${firstLine}); run owner-words.mjs sync`;
      if (isAg) { console.error(msg); console.log(agInject(msg)); }
      else console.log(msg);
    }
    process.exitCode = 0;
  } else cli(async () => {
    if (command === "sync" && "owner-store" in args) {
      if ("records" in args) throw new UsageError("--owner-store and --records exclude each other");
      const loaded = loadHookStore(args["owner-store"]);
      if (!loaded.ok) throw new UsageError(loaded.error);
      const synced = transcriptStoreWordsReport(loaded.products, { routeProduct: matchHookProduct });
      let mailNotes = 0;
      const reports = loaded.products.map(p => {
        const bucket = synced.byProduct.get(p.name);
        const { added, commit } = appendWords(p.records, bucket.words, { message: "owner: record the owner's words from the session transcripts" });
        const pending = reconcileOwnerPrompts(p.records, bucket.words), filteredMail = reportFilteredMail(p.records, bucket.filteredMail);
        mailNotes += filteredMail.entries.length;
        return {
          product: p.name,
          records: p.records,
          found: bucket.words.length,
          added,
          recorded: committedWords(p.records).length,
          commit,
          pending,
          antigravity: bucket.antigravity,
          unresolved: bucket.unresolved,
          filteredMail,
        };
      });
      console.log(JSON.stringify(reports));
      if (mailNotes) console.error(mailDiagnostic(mailNotes));
      for (const item of synced.unresolved) {
        const target = item.session ? `${item.source} session ${item.session}` : item.source;
        console.error(`owner-words: ${item.status} ${target}: ${item.reason}`);
      }
      return synced.unresolved.length || synced.antigravity.skipped > 0 ? 1 : 0;
    }
    need(args, "records");
    if (command === "sync") {
      need(args, "project");
      const { words, antigravity, filteredMail: found } = transcriptWordsReport(projectRoots(args.project), { workDirs: recordsWorkDirs(args.records) });
      const { added, commit } = appendWords(args.records, words, { message: "owner: record the owner's words from the session transcripts" });
      const pending = reconcileOwnerPrompts(args.records, words), filteredMail = reportFilteredMail(args.records, found);
      console.log(JSON.stringify({ found: words.length, added, recorded: committedWords(args.records).length, commit, pending, antigravity, filteredMail }));
      if (filteredMail.entries.length) console.error(mailDiagnostic(filteredMail.entries.length));
      if (antigravity.skipped > 0) {
        console.error(`owner-words: skipped ${antigravity.skipped} Antigravity item(s): ${antigravity.reason}`);
        return 1;
      }
      return 0;
    }
    if (command === "intake") {
      const allowed = new Set(["--records", "--id", "--ids", "--facts", "--open-questions", "--status", "--json"]);
      for (const flag of rest) if (flag.startsWith("--") && !allowed.has(flag) && !/^--ids?=/.test(flag))
        throw new UsageError(`unsupported intake flag ${flag}`);
      if (args._.length || args.json) throw new UsageError("unexpected intake arguments");
      const list = value => value?.split(",").map(item => item.trim());
      const { ids } = parseWordIds(rest);
      const result = appendIntake(args.records, ids, {
        refreshIndex, facts: list(args.facts), openQuestions: list(args["open-questions"]), status: args.status,
      });
      console.log(JSON.stringify(result));
      return 0;
    }
    if (command === "open") {
      const snap = recordsSnapshot(args.records, "HEAD", { commit: true });
      const { open, states, unacknowledged, undecided } = ownerTree(snap);
      const marks = new Map(states.filter(s => s.mark).map(s => [s.word.id, s.mark]));
      const waiting = w => marks.get(w.id)?.as === "direction" ? `  (direction: ${marks.get(w.id).intervention} not recorded)` : "";
      const quoteMatches = findVerbatimQuoteMatches(snap, unacknowledged);
      const routineCandidates = open.filter(w => !marks.has(w.id) && isRoutineCheckInCandidate(w.text)).map(w => w.id);
      const routineHint = routineCandidates.length
        ? `Hint (routine check-ins): node scripts/owner-words.mjs mark --records ${args.records} --ids ${routineCandidates.join(",")} --as routine --note "status check-in"`
        : null;
      if (args.json !== undefined) {
        console.log(JSON.stringify(args.hints !== undefined ? { open, quoteMatches, routineCandidates, routineHint, unacknowledged, undecided } : open, null, 1));
      } else {
        const intake = new Set(unacknowledged), decision = new Set(undecided);
        const debt = w => [intake.has(w) && "intake", decision.has(w) && "decision"].filter(Boolean).join(" + ");
        for (const w of open) console.log(`${w.id}  [${debt(w)} debt]  ${w.time}  ${w.text.replace(/\s+/g, " ").slice(0, 160)}${waiting(w)}`);
        for (const m of quoteMatches) console.log(`[quote-match] ${m.wordId} quoted in ${m.recordId} (${m.path}) without citation -> add "words: ${m.wordId}"`);
        if (routineHint) console.log(routineHint);
      }
      console.error(`${open.length} open word(s), ${unacknowledged.length} unacknowledged, ${undecided.length} undecided`);
      return open.length ? 2 : 0;
    }
    if (command === "pending") {
      need(args, "discard", "note");
      if (!args.note.trim()) throw new UsageError("--note must give the reason for discarding the capture");
      if (!discardOwnerPrompt(args.records, args.discard, args.note)) throw new UsageError("--discard must name an existing pending capture key");
      console.log(JSON.stringify({ discarded: args.discard }));
      return 0;
    }
    if (command === "mark") {
      const { ids, batch } = parseWordIds(rest);
      if (!ids.length) throw new UsageError("missing --id");
      need(args, "as");
      const link = LINKS[args.as];
      if (!CLASSES.includes(args.as)) throw new UsageError(`--as must be ${CLASSES.join(", ")}`);
      if (!link) need(args, "note");
      if (args.note !== undefined && !args.note.trim()) throw new UsageError("--note must give the reason");
      const now = new Date().toISOString();
      const extraLinks = Object.fromEntries(Object.values(LINKS).filter(l => l !== link && args[l.flag] !== undefined).map(l => [l.flag, args[l.flag]]));
      const makeMark = id => ({
        id, as: args.as, ...(link ? { [link.flag]: args[link.flag] } : {}), ...extraLinks,
        ...(args.note ? { note: args.note } : {}), time: now,
      });
      const problem = markProblem(makeMark(ids[0]));
      if (problem) throw new UsageError(problem);
      const { value: result } = commitRecords(args.records, tx => {
        const { read, add, files } = tx;
        const known = new Set(parseWords(read(WORDS)).map(w => w.id));
        const missing = ids.filter(id => !known.has(id));
        if (missing.length) throw new UsageError(batch ? `unknown word ID(s): ${missing.join(", ")}` : `${missing[0]} is not a recorded word`);
        if (args.as === "answer" && !files.has(`owner/${args.batch}.md`)) throw new UsageError(`${args.batch} is not a sent batch (owner/${args.batch}.md)`);
        const old = read(MARKS), active = wordClasses(parseWords(old));
        const marked = [], skipped = [];
        for (const id of ids) {
          const mark = makeMark(id), current = active.get(id);
          if (sameClass(current, mark)) {
            if (!batch) throw new UsageError(`${id} is already marked ${current.as}${link ? ` ${current[link.flag]}` : ""}`);
            skipped.push(id);
          } else marked.push(mark);
        }
        if (marked.length) {
          add(MARKS, appendJsonLines(old, marked));
          if (!files.has(MARKS) && files.has("INDEX.md")) refreshIndex(tx);
        }
        const message = marked.length === 1 ? `owner: mark a word (${MARKS})` : `owner: mark ${marked.length} word(s) (${MARKS})`;
        return { message, value: { marked, skipped } };
      });
      console.log(JSON.stringify(batch ? result : result.marked[0]));
      const stillOpen = new Set(openWords(args.records).map(w => w.id));
      for (const m of result.marked) {
        if (stillOpen.has(m.id)) console.error(`${m.id} stays open until its intervention ${m.intervention} is committed`);
      }
      return 0;
    }
    if (command === "metrics") {
      const { metricsLines, phaseMetrics } = await import("./lib/owner-metrics.mjs");
      const metrics = phaseMetrics(args.records, args.phase);
      if (args.json !== undefined) console.log(JSON.stringify(metrics, null, 1));
      else for (const line of metricsLines(metrics)) console.log(line);
      return 0;
    }
    throw new UsageError("command must be capture, sync, intake, open, pending, mark or metrics");
  });
}
