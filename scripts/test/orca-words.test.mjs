// F-0024, P-0028, D-0060, D-0062, R-0067-judge-frame-orca
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { antigravitySessionState, antigravityTranscript, checkAntigravityTurnConfirmation } from "../lib/antigravity-words.mjs";
import { childFirstPrompt } from "../lib/owner-words-core.mjs";
import { captureOwnerText, claudeAgentSession, claudeSessionWords, codexSessionWords, committedWords, ownerPrompt, pendingOwnerPrompts } from "../lib/owner-words.mjs";
import { cancelPreparedCall, childPrompt, settlePreparedManifest } from "../lib/paseo-child.mjs";
import { cleanWorkDir } from "../lib/work-hygiene.mjs";
import { isolatedEnv, loopProduct, repo, runNode, sha256, temp, writeJsonl } from "./helpers.mjs";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
const ID = "R-0068-actor-orca-words", NONCE = "0123456789abcdef";
const SYNTHETIC_PREAMBLE = "You are working inside Orca, a multi-agent IDE. You are a dispatched worker.\nTask ID: task_000000000000\n\n";
const BAR = "─".repeat(60);
const SYNTHETIC_MAIL = [
  "──── From: TERM_0000 (term_0000) (worker_done) ────", "Subject: done", "Finished the synthetic task.",
  "[Payload: {\"taskId\":\"task_000000000000\"}]", BAR, "", "[Agent mail. Reply only with what the sender asks.]",
].join("\n");
const user = (step_index, text, extra = {}) => ({ step_index, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE",
  created_at: new Date().toISOString(), content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`, ...extra });
const done = step_index => ({ step_index, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date().toISOString() });

function preparedCall(workDir, text = "Implement the package and report.", role = "actor") {
  const ws = join(workDir, "0068-actor-orca-words-Ab12Cd"), wt = role === "reviewer" ? null : join(ws, "wt");
  mkdirSync(join(ws, "out"), { recursive: true });
  const prompt = childPrompt({ id: ID, nonce: NONCE, wt, ws, text, runner: "orca" });
  writeFileSync(join(ws, "child-prompt.md"), prompt);
  writeFileSync(join(ws, "call.json"), JSON.stringify({ version: 2, id: ID, nonce: NONCE, ws, wt, role, round: 68, step: "actor-orca-words" }));
  mkdirSync(join(workDir, ".prepared"), { recursive: true });
  writeFileSync(join(workDir, ".prepared", `${basename(ws)}.json`), JSON.stringify({ prompt: sha256(prompt) }));
  return { ws, prompt };
}

function agTranscript(appDir, id, cwd, rows) {
  const logs = join(appDir, "brain", id, ".system_generated", "logs"), file = join(logs, "transcript_full.jsonl");
  mkdirSync(logs, { recursive: true });
  writeFileSync(file, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  const db = new DatabaseSync(join(appDir, "conversation_summaries.db"));
  db.exec("CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, status TEXT)");
  db.prepare("INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?)").run(id, JSON.stringify([pathToFileURL(cwd).href]), "CASCADE_RUN_STATUS_IDLE");
  db.close();
  return { conversationId: id, transcriptPath: file, cwd };
}

function hookWorld() {
  const { dir, product, records } = loopProduct(), appDir = temp("orca-words-app-");
  const env = isolatedEnv({ ANTIGRAVITY_APP_DATA_DIR: appDir, GEMINI_HOME: temp("orca-words-g-"), CLAUDE_CONFIG_DIR: temp("orca-words-c-"), CODEX_HOME: temp("orca-words-x-"),
    TMPDIR: temp("orca-words-tmp-") });
  const scoped = ["--harness", "antigravity", "--records", records, "--project", product];
  const run = (script, args, payload) => runNode(script, args, { env, ...(payload ? { input: JSON.stringify(payload) } : {}) });
  const hook = (tx, text, initialNumSteps, invocationNum = 0, extra = {}) => run("owner-words.mjs", ["capture", ...scoped],
    { ...tx, hookEventName: "PreInvocation", invocationNum, initialNumSteps, lastUserInput: text, ...extra });
  const json = result => { assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout || "{}"); };
  return {
    product, records, appDir, env, workDir: join(dir, "work"),
    hook, capture: (...args) => json(hook(...args)),
    stop: tx => json(run("word-gate.mjs", scoped, { ...tx, hookEventName: "Stop", fullyIdle: true, terminationReason: "NO_TOOL_CALL" })),
    start: tx => json(run("self-loop.mjs", ["start", "--hook", "antigravity", "--config", join(records, "loop.json")], { ...tx, hookEventName: "SessionStart" })),
    syncRun: () => run("owner-words.mjs", ["sync", "--records", records, "--project", product]),
    sync: () => json(run("owner-words.mjs", ["sync", "--records", records, "--project", product])),
    mark: id => json(run("owner-words.mjs", ["mark", "--records", records, "--id", id, "--as", "routine", "--note", "Fixture lead handled it"])),
    grants: () => { const file = join(env.HOME, ".self-loop", "force-leases", "audit.jsonl");
      return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)).filter(r => r.event === "mint").length : 0; },
  };
}

test("A6: whole coordinator mail is not an owner word; altered, quoted, concatenated, unknown-kind, truncated mail and plain mentions are", () => {
  const transfers = [SYNTHETIC_MAIL, SYNTHETIC_MAIL.replaceAll("\n", "\r\n") + "\r\n", SYNTHETIC_MAIL.replace("From: TERM_0000", "From: Worker (review) TERM_0000"),
    `Context handoff (compaction):\nSummary.\n\nUser message:\n${SYNTHETIC_MAIL}`];
  for (const text of transfers) assert.deepEqual([ownerPrompt(text), captureOwnerText(text)], [null, null], JSON.stringify(text.slice(0, 40)));
  const human = [`Please look at this.\n${SYNTHETIC_MAIL}`, `${SYNTHETIC_MAIL}\nAnd compare it.`, SYNTHETIC_MAIL.split("\n").map(l => `> ${l}`).join("\n"),
    `${SYNTHETIC_MAIL}\n${SYNTHETIC_MAIL}`, SYNTHETIC_MAIL.replace("(worker_done)", "(unobserved_kind)"), SYNTHETIC_MAIL.slice(0, -1),
    SYNTHETIC_MAIL.replace(BAR, BAR.slice(1)), "Why did the worker_done mail arrive twice?"];
  for (const text of human) assert.equal(captureOwnerText(text), text, JSON.stringify(text.slice(0, 40)));
  const appDir = temp("orca-mail-app-"), cwd = temp("orca-mail-cwd-");
  const tx = agTranscript(appDir, "lead-mail", cwd, [user(0, SYNTHETIC_MAIL), done(1), ...human.map((t, i) => user(i + 2, t))]);
  assert.equal(antigravitySessionState(tx.transcriptPath, { summary: null }).state, "owner", "mail never turns a lead into a child");
  assert.deepEqual(antigravityTranscript(tx.transcriptPath, null, "lead-mail").words.map(w => w.text), human);
});

test("A5: a nonce-proven Orca worker prompt is a child in Antigravity, Claude and Codex readers given its work dir, before and after cancel", () => {
  const workDir = temp("orca-words-work-"), project = temp("orca-words-proj-"), { ws, prompt } = preparedCall(workDir);
  const first = SYNTHETIC_PREAMBLE + prompt, workDirs = [workDir], appDir = temp("orca-words-ag-");
  const ag = text => agTranscript(appDir, `w-${sha256(text).slice(0, 8)}`, project, [user(0, text), done(1)]).transcriptPath;
  const claude = text => writeJsonl(join(temp("orca-words-cl-"), "s.jsonl"), [{ type: "user", cwd: project, sessionId: "s", timestamp: "2026-12-11T00:00:00Z",
    promptId: "p0", message: { role: "user", content: text } }]);
  const codex = text => writeJsonl(join(temp("orca-words-cx-"), "r.jsonl"), [{ type: "session_meta", payload: { id: "x", cwd: project } },
    { type: "event_msg", timestamp: "2026-12-11T00:00:00Z", payload: { type: "user_message", message: text } }]);
  const readers = (text, dirs) => {
    const agFile = ag(text), claudeFile = claude(text);
    return [antigravitySessionState(agFile, { summary: null, workDirs: dirs }).state, antigravityTranscript(agFile, null, "w", { summary: null, workDirs: dirs }).words.length,
      claudeAgentSession(claudeFile, { workDirs: dirs }), claudeSessionWords(claudeFile, [project], { workDirs: dirs }).length,
      codexSessionWords(codex(text), [project], { workDirs: dirs }).length];
  };
  const child = ["confirmed-child", 0, true, 0, 0], owner = ["owner", 1, false, 1, 1];
  assert.deepEqual(readers(first, workDirs), child, "live call");
  assert.deepEqual(readers(first, []), owner, "no work dir means no proof");
  const firstLine = prompt.split("\n")[0];
  const controls = { unknown: prompt.replace(NONCE, "fedcba9876543210"), modified: `${prompt}\nChanged task body.`, quoted: `> ${prompt}`, doubled: `${firstLine}\n${prompt}` };
  for (const [label, text] of Object.entries(controls)) assert.deepEqual(readers(SYNTHETIC_PREAMBLE + text, workDirs), owner, label);
  cancelPreparedCall({ ws, product: project, reason: "Superseded by the fixture" });
  assert.equal(existsSync(join(ws, "child-prompt.md")), false);
  assert.deepEqual(readers(first, workDirs), child, "cancelled and reclaimed call keeps its historical identity");
  assert.deepEqual(readers(SYNTHETIC_PREAMBLE + controls.modified, workDirs), owner, "historical identity still needs the exact body");
});

test("A5: SessionStart, capture, Stop and sync skip a proven Orca worker through the loop's work dir, live and after cancel", () => {
  const w = hookWorld(), { ws, prompt } = preparedCall(w.workDir), first = SYNTHETIC_PREAMBLE + prompt;
  const worker = agTranscript(w.appDir, "orca-worker", w.product, [user(0, first), done(1)]);
  const lead = agTranscript(w.appDir, "orca-lead", w.product, [user(0, "Please plan the next build.")]);
  assert.ok(w.start(lead).injectSteps?.length, "the lead control still receives the start report");
  assert.deepEqual(w.start(worker), {});
  assert.deepEqual(w.capture(worker, first, 1), {});
  assert.deepEqual(w.stop(worker), {});
  assert.deepEqual(pendingOwnerPrompts(w.records, "orca-worker"), []);
  w.sync();
  assert.deepEqual(committedWords(w.records).map(x => x.session), ["orca-lead"]);
  cancelPreparedCall({ ws, product: w.product, reason: "Superseded by the fixture" });
  w.sync();
  assert.deepEqual(committedWords(w.records).map(x => x.session), ["orca-lead"]);
});

test("A6: live capture and Stop ignore whole mail at a lead turn and still block on the owner's next words", () => {
  const w = hookWorld(), rows = [user(0, "Please plan the next build."), done(1), user(2, SYNTHETIC_MAIL)];
  const tx = agTranscript(w.appDir, "orca-lead", w.product, rows.slice(0, 2));
  assert.deepEqual(w.capture(tx, "Please plan the next build.", 1), {});
  w.mark(committedWords(w.records)[0].id);
  agTranscript(w.appDir, "orca-lead", w.product, rows);
  assert.deepEqual(w.capture(tx, SYNTHETIC_MAIL, 3), {});
  assert.deepEqual(w.stop(tx), {});
  assert.deepEqual(committedWords(w.records).map(x => x.text), ["Please plan the next build."]);
  const next = agTranscript(w.appDir, "orca-lead", w.product, [...rows, done(3), user(4, "Hold the release until the review.")]);
  assert.deepEqual(w.capture(next, "Hold the release until the review.", 5), {});
  assert.match(w.stop(next).reason, /not settled/);
});

test("A8: replay classification needs a caught-up transcript, the same latest explicit text and a confirmed word of this session", () => {
  const appDir = temp("orca-replay-app-"), cwd = temp("orca-replay-cwd-"), text = "Keep the release sequencing.";
  const word = (event, session = "s") => ({ event, text, session });
  const check = (rows, initialNumSteps, words = [word("step-0")]) => {
    const { transcriptPath } = agTranscript(appDir, `r-${sha256(JSON.stringify([rows, initialNumSteps])).slice(0, 8)}`, cwd, rows);
    const r = checkAntigravityTurnConfirmation({ transcriptPath, text, initialNumSteps, session: "s", words });
    return [r.confirmed, r.replay];
  };
  assert.deepEqual(check([user(0, text), done(1), done(2)], 4), [false, true], "wakeup after a flushed turn");
  assert.deepEqual(check([user(0, text)], 13), [false, true], "a lagging transcript whose latest explicit step is the confirmed word defers as a replay");
  assert.deepEqual(check([user(0, text), done(1), done(2)], 4, []), [false, false], "unconfirmed step");
  assert.deepEqual(check([user(0, text), done(1), done(2)], 4, [word("step-0", "other")]), [false, false], "word of another session");
  assert.deepEqual(check([user(0, "Something else."), done(1), done(2)], 4), [false, false], "different latest text");
  assert.deepEqual(check([user(0, text), done(1), done(2), user(3, text)], 4, [word("step-0"), word("step-3")]), [true, false], "new explicit step");
});

test("A8: a wakeup replay leaves Stop clear and the delayed identical human turn is recorded by sync and blocks Stop as unsettled", () => {
  const w = hookWorld(), text = "Keep the existing release sequencing.", rows = [user(0, text), done(1), done(2)];
  const tx = agTranscript(w.appDir, "orca-wakeup", w.product, rows);
  assert.deepEqual(w.capture(tx, text, 1), {});
  w.mark(committedWords(w.records)[0].id);
  assert.deepEqual(w.capture(tx, text, 4), {});
  assert.deepEqual([pendingOwnerPrompts(w.records, "orca-wakeup"), w.stop(tx)], [[], {}]);
  const later = agTranscript(w.appDir, "orca-wakeup", w.product, [...rows, user(3, text), done(4)]);
  w.sync();
  assert.deepEqual(committedWords(w.records).map(x => x.event), ["step-0", "step-3"]);
  const blocked = w.stop(later);
  assert.match(blocked.reason, /not settled/);
  assert.doesNotMatch(blocked.reason, /pending transcript confirmation/);
});

test("A8: a replayed /force mints nothing, and a lagged genuine repeat is applied once when its own step reaches the transcript", () => {
  const w = hookWorld(), force = "/force 10m Update the fixture documentation";
  const rows = [user(0, force), done(1)], tx = agTranscript(w.appDir, "orca-force", w.product, rows);
  w.capture(tx, force, 1);
  assert.equal(w.grants(), 1);
  assert.deepEqual(w.capture(tx, force, 3), {});
  assert.deepEqual([w.capture(tx, force, 3, 1), w.grants()], [{}, 1], "no new explicit step yet");
  const repeated = [...rows, user(2, force)];
  agTranscript(w.appDir, "orca-force", w.product, repeated);
  assert.match(w.capture(tx, force, 3, 1).injectSteps[0].systemMessage.systemMessage, /force-lease: active/);
  assert.equal(w.grants(), 2);
  assert.deepEqual([w.capture(tx, force, 3, 2), w.grants()], [{}, 2], "applied once per genuine event");
  agTranscript(w.appDir, "orca-force", w.product, [...repeated, done(3)]);
  assert.deepEqual(w.capture(tx, force, 5), {});
  appendFileSync(tx.transcriptPath, JSON.stringify(user(4, "Now review the docs.")) + "\n");
  assert.deepEqual([w.capture(tx, force, 5, 1), w.grants()], [{}, 2], "a different new turn drops the deferred replay");
});

test("A6: exact mail without origin proof is kept as a recoverable candidate with a diagnostic; explicit human origin is an owner word", () => {
  const w = hookWorld(), rows = [user(0, "Please plan the next build."), done(1), user(2, SYNTHETIC_MAIL)];
  const tx = agTranscript(w.appDir, "orca-paste", w.product, rows);
  const live = w.hook(tx, SYNTHETIC_MAIL, 3);
  assert.deepEqual([live.status, JSON.parse(live.stdout)], [0, {}]);
  const ledger = join(w.records, ".git", "self-loop-owner-mail-filtered.jsonl");
  assert.deepEqual([live.stderr.includes(ledger), live.stderr.trim().split("\n").length], [true, 1]);
  assert.deepEqual(readFileSync(ledger, "utf8").trim().split("\n").map(l => JSON.parse(l)).map(r => [r.kind, r.mailKind, r.session, r.sha256, r.text]),
    [["orca-mail-candidate", "worker_done", "orca-paste", sha256(SYNTHETIC_MAIL), SYNTHETIC_MAIL]]);
  const synced = w.syncRun(), report = JSON.parse(synced.stdout);
  assert.deepEqual([synced.status, report.found, report.filteredMail.count], [0, 1, 1]);
  assert.deepEqual(report.filteredMail.entries.map(m => [m.source, m.session, m.event, m.kind, m.sha256]), [["antigravity", "orca-paste", "step-2", "worker_done", sha256(SYNTHETIC_MAIL)]]);
  assert.deepEqual([synced.stderr.trim().split("\n").length, report.filteredMail.ledger], [1, ledger]);
  const again = w.syncRun();
  assert.deepEqual([again.status, JSON.parse(again.stdout).filteredMail.count, JSON.parse(again.stdout).filteredMail.entries, again.stderr], [0, 1, [], ""]);
  assert.equal(readFileSync(ledger, "utf8").trim().split("\n").length, 2);
  assert.deepEqual(committedWords(w.records).map(x => x.text), ["Please plan the next build."]);
  assert.deepEqual([captureOwnerText(SYNTHETIC_MAIL, { human: true }), captureOwnerText(SYNTHETIC_MAIL, { human: false })], [SYNTHETIC_MAIL, null]);
  const pasted = agTranscript(w.appDir, "orca-human", w.product, [user(0, SYNTHETIC_MAIL, { origin: "human" })]);
  const human = w.hook(pasted, SYNTHETIC_MAIL, 1, 0, { origin: "human" });
  assert.deepEqual([human.status, JSON.parse(human.stdout), human.stderr], [0, {}, ""]);
  assert.deepEqual(committedWords(w.records).filter(x => x.session === "orca-human").map(x => x.text), [SYNTHETIC_MAIL]);
  assert.match(w.stop(pasted).reason, /not settled/);
  assert.deepEqual(antigravityTranscript(pasted.transcriptPath, null, "orca-human").filteredMail, []);
});

test("A8: a lagged wakeup replay over several unflushed planner steps defers without /force or a pending block, then clears", () => {
  const w = hookWorld(), text = "/force 10m Keep the release sequencing", rows = [user(0, text), done(1)];
  const tx = agTranscript(w.appDir, "orca-lag", w.product, rows);
  w.capture(tx, text, 1);
  w.mark(committedWords(w.records)[0].id);
  assert.equal(w.grants(), 1);
  assert.deepEqual(w.capture(tx, text, 6), {});
  assert.deepEqual([w.grants(), pendingOwnerPrompts(w.records, "orca-lag")], [1, []]);
  assert.deepEqual([w.capture(tx, text, 6, 1), w.grants()], [{}, 1], "still lagging: nothing to settle");
  assert.deepEqual(w.stop(tx), {});
  agTranscript(w.appDir, "orca-lag", w.product, [...rows, done(2), done(3), done(4), done(5)]);
  w.sync();
  assert.deepEqual(committedWords(w.records).map(x => x.event), ["step-0"]);
  assert.deepEqual([w.stop(tx), w.grants(), pendingOwnerPrompts(w.records, "orca-lag")], [{}, 1, []]);
  assert.deepEqual(w.capture(tx, text, 6, 1), {}, "the settled wakeup leaves nothing deferred");
  const repeat = agTranscript(w.appDir, "orca-lag", w.product, [...rows, done(2), done(3), done(4), done(5), done(6)]);
  assert.deepEqual(w.capture(repeat, text, 9), {});
  agTranscript(w.appDir, "orca-lag", w.product, [...rows, done(2), done(3), done(4), done(5), done(6), done(7), user(8, text)]);
  const blocked = w.stop(repeat);
  assert.match(blocked.reason, /not settled/);
  assert.doesNotMatch(blocked.reason, /pending transcript confirmation/);
  assert.deepEqual([committedWords(w.records).map(x => x.event), w.grants()], [["step-0", "step-8"], 1]);
});

test("A8: a deferred wakeup whose new explicit step lands truncated becomes a recoverable pending capture until the full row arrives", () => {
  const w = hookWorld(), text = "Keep the deployment window narrow.", rows = [user(0, text), done(1)];
  const tx = agTranscript(w.appDir, "orca-trunc", w.product, rows);
  w.capture(tx, text, 1);
  w.mark(committedWords(w.records)[0].id);
  assert.deepEqual(w.capture(tx, text, 5), {});
  agTranscript(w.appDir, "orca-trunc", w.product, [...rows, done(2), done(3), user(4, "Keep…", { truncated_fields: ["content"] })]);
  assert.deepEqual([w.capture(tx, text, 5, 1), pendingOwnerPrompts(w.records, "orca-trunc").map(p => [p.event, p.text])], [{}, [["step-4", text]]]);
  agTranscript(w.appDir, "orca-trunc", w.product, [...rows, done(2), done(3), user(4, text), done(5)]);
  w.sync();
  assert.deepEqual([pendingOwnerPrompts(w.records, "orca-trunc"), committedWords(w.records).map(x => x.event)], [[], ["step-0", "step-4"]]);
});

function recordedReviewer(workDir, session) {
  const call = preparedCall(workDir, "Review the frame and report.", "reviewer");
  writeFileSync(join(workDir, ".prepared", `${basename(call.ws)}.json.session`), session);
  settlePreparedManifest(call.ws, { recorded: true });
  cleanWorkDir(workDir, { apply: true });
  assert.equal(existsSync(call.ws), false);
  return call;
}

const paseoFrame = body => `<paseo-system version="1" kind="agent-message" source-agent-id="lead">\n${body}\n</paseo-system>`;
const pastes = prompt => ({
  explained: `I found this older request; keep it as context.\n\n${prompt}`, exact: prompt,
  suffix: `${prompt}\n\nPlease compare this older request with today's plan.`,
  roleIntroAndSuffix: `${SYNTHETIC_PREAMBLE}${prompt}\n\nPlease compare this older request with today's plan.`,
});
const OWNER_TURNS = [["conv-owner", "Hold the release until the review."], ["conv-revisit", "Rerun the frame review against the new tip."]];

function readerSet(workDirs) {
  const project = temp("orca-words-hist-proj-"), appDir = temp("orca-words-hist-ag-");
  const ag = (session, first, instruction) => agTranscript(appDir, session, project, [user(0, first), done(1), user(2, instruction)]).transcriptPath;
  const claude = (session, first, instruction) => writeJsonl(join(temp("orca-words-hist-cl-"), `${session}.jsonl`), [first, instruction].map((text, i) => ({
    type: "user", cwd: project, sessionId: session, timestamp: `2026-12-11T00:00:0${i}Z`, promptId: `p${i}`, message: { role: "user", content: text } })));
  const codex = (session, first, instruction) => writeJsonl(join(temp("orca-words-hist-cx-"), "r.jsonl"), [{ type: "session_meta", payload: { id: session, cwd: project } },
    ...[first, instruction].map((message, i) => ({ type: "event_msg", timestamp: `2026-12-11T00:00:0${i}Z`, payload: { type: "user_message", message } }))]);
  const agReader = (session, first, instruction = "Continue the review.", dirs = workDirs) => {
    const file = ag(session, first, instruction);
    return [antigravitySessionState(file, { summary: null, workDirs: dirs }).state, antigravityTranscript(file, null, session, { summary: null, workDirs: dirs }).words.map(w => w.text)];
  };
  const readers = (session, first, instruction = "Continue the review.", dirs = workDirs) => {
    const claudeFile = claude(session, first, instruction);
    return [...agReader(session, first, instruction, dirs), claudeAgentSession(claudeFile, { workDirs: dirs }), claudeSessionWords(claudeFile, [project], { workDirs: dirs }).map(w => w.text),
      codexSessionWords(codex(session, first, instruction), [project], { workDirs: dirs }).map(w => w.text)];
  };
  return { agReader, readers };
}

const CHILD = ["confirmed-child", [], true, [], []], ownerOf = words => ["owner", words, false, words, words];

test("A5: after a recorded reviewer is cleaned, every reader follows childFirstPrompt: its own session is a child, pastes in other chats keep the owner's words", () => {
  const workDir = temp("orca-words-hist-"), { prompt } = recordedReviewer(workDir, "conv-child"), workDirs = [workDir];
  const { agReader, readers } = readerSet(workDirs), placements = { ...pastes(prompt), preamble: SYNTHETIC_PREAMBLE + prompt };
  for (const first of [prompt, SYNTHETIC_PREAMBLE + prompt]) {
    assert.deepEqual(readers("conv-child", first), CHILD, first.slice(0, 20));
    assert.equal(childFirstPrompt(first, workDirs, "conv-child", "claude").child, true);
  }
  assert.deepEqual(agReader("conv-child", paseoFrame(prompt)), ["confirmed-child", []], "framed conv-child");
  for (const [session, instruction] of OWNER_TURNS) {
    for (const [label, first] of Object.entries(placements)) {
      assert.deepEqual(readers(session, first, instruction), ownerOf([first, instruction]), `${label} ${session}`);
      assert.deepEqual(childFirstPrompt(first, workDirs, session, "antigravity").child, false, `${label} ${session}`);
    }
    assert.deepEqual(agReader(session, paseoFrame(prompt), instruction), ["owner", [instruction]], `framed ${session}`);
  }
  const structural = { unknown: prompt.replace(NONCE, "fedcba9876543210"), delegated: `Act as the critic sub-agent for this task.\n\n${prompt}`,
    role: `Act as the reviewer.\n\n${prompt.replace(NONCE, "fedcba9876543210")}` };
  for (const [label, first] of Object.entries(structural)) assert.deepEqual(readers("conv-owner", first), CHILD, label);
  assert.deepEqual(childFirstPrompt(structural.delegated, workDirs, "conv-owner", "codex"), { child: true, proof: { matched: false, active: false, reason: "historical-session-mismatch" } });
  const relay = "[lead → lead] Compare the release notes.";
  assert.deepEqual(["antigravity", "claude", "codex"].map(h => childFirstPrompt(relay, workDirs, "conv-owner", h).child), [false, true, true], "lead markers are a transcript-harness screen");
  assert.deepEqual(readers("conv-owner", prompt, "Continue the review.", []), CHILD, "no work dir keeps structural screening");
});

test("A5: a cleaned cancelled call without a bound native session stays a child in every reader and any chat, exact paste included", () => {
  const workDir = temp("orca-words-unbound-"), { ws, prompt } = preparedCall(workDir), { agReader, readers } = readerSet([workDir]);
  cancelPreparedCall({ ws, product: temp("orca-words-unbound-proj-"), reason: "Superseded by the fixture" });
  cleanWorkDir(workDir, { apply: true });
  for (const [session] of OWNER_TURNS) {
    for (const first of [prompt, SYNTHETIC_PREAMBLE + prompt]) assert.deepEqual(readers(session, first), CHILD, `${session} ${first.slice(0, 20)}`);
    assert.deepEqual(agReader(session, paseoFrame(prompt)), ["confirmed-child", []], `framed ${session}`);
  }
});

test("A5: SessionStart, live capture, sync and Stop keep later owner turns in a separate chat opened with any paste, and skip the reviewer's own chat", () => {
  const w = hookWorld(), { prompt } = recordedReviewer(w.workDir, "conv-child"), sessionWords = s => committedWords(w.records).filter(x => x.session === s).map(x => x.text);
  const child = agTranscript(w.appDir, "conv-child", w.product, [user(0, prompt), done(1), user(2, "Continue the review.")]);
  assert.deepEqual([w.start(child), w.capture(child, "Continue the review.", 3), w.stop(child)], [{}, {}, {}]);
  const placements = { ...pastes(prompt), preamble: SYNTHETIC_PREAMBLE + prompt, framed: paseoFrame(prompt) };
  const cases = Object.entries(placements).flatMap(([label, pasted]) => OWNER_TURNS.map(([session, instruction]) =>
    ({ session: `${session}-${label}`, pasted, instruction, kept: label === "framed" ? [] : [pasted] })));
  for (const c of cases) agTranscript(w.appDir, c.session, w.product, [user(0, c.pasted), done(1), user(2, c.instruction)]);
  w.sync();
  for (const c of cases) {
    assert.deepEqual(sessionWords(c.session), [...c.kept, c.instruction], `sync ${c.session}`);
    const later = `${c.instruction} Then report back.`, rows = [user(0, c.pasted), done(1), user(2, c.instruction), done(3), user(4, later)];
    const tx = agTranscript(w.appDir, c.session, w.product, rows);
    assert.deepEqual(w.capture(tx, later, 5), {});
    assert.deepEqual(sessionWords(c.session), [...c.kept, c.instruction, later], `capture ${c.session}`);
    const last = `Hold ${c.session} until the owner replies.`;
    agTranscript(w.appDir, c.session, w.product, [...rows, done(5), user(6, last)]);
    assert.match(w.stop(tx).reason, /not settled/);
    assert.equal(sessionWords(c.session).at(-1), last, `Stop ${c.session}`);
    assert.ok(Array.isArray(w.start(tx).injectSteps), `SessionStart ${c.session}`);
  }
  assert.deepEqual(sessionWords("conv-child"), []);
});

function stopFirstRepeat(force) {
  const w = hookWorld(), rows = [user(0, force), done(1)], tx = agTranscript(w.appDir, "orca-stop-first", w.product, rows);
  w.capture(tx, force, 1);
  w.mark(committedWords(w.records)[0].id);
  assert.deepEqual([w.capture(tx, force, 3), w.grants()], [{}, 1], "the identical repeat is deferred while the transcript lags");
  agTranscript(w.appDir, "orca-stop-first", w.product, [...rows, user(2, force)]);
  assert.match(w.stop(tx).reason, /not settled/);
  assert.deepEqual(committedWords(w.records).map(x => x.event), ["step-0", "step-2"]);
  assert.equal(w.grants(), 1, "Stop records the new word and leaves minting to the host capture");
  return { w, tx };
}

test("A8: a timed /force repeat that Stop sees first is applied once by the next PreInvocation, continuation or new turn", () => {
  const force = "/force 10m Update the fixture documentation", active = r => r.injectSteps[0].systemMessage.systemMessage;
  const cont = stopFirstRepeat(force);
  assert.match(active(cont.w.capture(cont.tx, force, 3, 1)), /force-lease: active/);
  assert.deepEqual([cont.w.capture(cont.tx, force, 3, 2), cont.w.grants()], [{}, 2]);
  const next = stopFirstRepeat(force);
  agTranscript(next.w.appDir, "orca-stop-first", next.w.product, [user(0, force), done(1), user(2, force), done(3)]);
  assert.match(active(next.w.capture(next.tx, force, 3)), /force-lease: active/);
  assert.deepEqual([next.w.capture(next.tx, force, 3, 1), next.w.grants()], [{}, 2]);
  const other = stopFirstRepeat(force);
  assert.match(active(other.w.capture(other.tx, "Now review the docs.", 4)), /force-lease: active/);
  assert.equal(other.w.grants(), 2, "a different next turn still applies the confirmed grant once");
  const turn = stopFirstRepeat("/force Update the fixture documentation");
  assert.deepEqual([turn.w.capture(turn.tx, "/force Update the fixture documentation", 3, 1), turn.w.grants()], [{}, 1], "a turn-scoped grant ends at Stop");
});
