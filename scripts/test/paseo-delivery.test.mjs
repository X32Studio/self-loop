import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { antigravitySessionState, antigravityTranscript } from "../lib/antigravity-words.mjs";
import { captureOwnerText } from "../lib/owner-words-core.mjs";
import { EXIT, recordCall } from "../call.mjs";
import { refusal } from "../lead-guard.mjs";
import { hookWord } from "../owner-words.mjs";
import { claudeSessionState, claudeSessionWords, syncPromptSession } from "../lib/owner-words.mjs";
import { repo, setup, writeJsonl } from "./helpers.mjs";
import { childPrompt, transcriptEvents } from "../lib/paseo-child.mjs";

const source = 'source-agent-id="' + randomUUID() + '"';
const send = (body, title = "Test-actor02", server = "") =>
  body + '\n\n<paseo-message kind="agent-message" message-id="' + randomUUID() +
  '" ' + source + server + ' source-agent-title="' + title + '" length="' + body.length + '"/>';
const row = (content, step_index = 0) => ({ type: "USER_INPUT", source: "USER_EXPLICIT", step_index, content });

const legacy = text => '<paseo-system kind="agent-message">\n' + text.replaceAll("&", "&amp;").replaceAll("<", "&lt;") + '\n</paseo-system>';
const protect = text => text + '\n\n<paseo-message kind="user-message" message-id="' + randomUUID() + '" length="' + text.length + '"/>';
const claudeRow = (content, cwd, sessionId = "session") => ({ type: "user", sessionId, cwd, message: { role: "user", content } });

function fixture(t, provider = "better-paseo-antigravity", role = "actor") {
  const root = mkdtempSync(join(tmpdir(), "delivery-")), ws = join(root, "actor");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const logs = join(root, "brain", "session", ".system_generated", "logs");
  const file = join(logs, "transcript_full.jsonl");
  for (const dir of [ws, logs, join(root, ".prepared")]) mkdirSync(dir, { recursive: true });
  const agent = { runner: "paseo", provider };
  const ctx = { id: "R-0012-" + role, nonce: "deca123456789abc", role, ws, wt: join(ws, "wt"), agent };
  for (const dir of [ctx.wt, join(ws, "out")]) mkdirSync(dir);
  const body = childPrompt({ ...ctx, text: "中文 🧭 &amp; &lt; &#39;" }).padEnd(1677, "x") + "\n";
  writeFileSync(join(ws, "child-prompt.md"), body);
  writeFileSync(join(ws, "call.json"), JSON.stringify(ctx));
  function state(content, options = {}, extra = {}) {
    writeFileSync(file, JSON.stringify({ ...row(content), ...extra }) + "\n");
    return antigravitySessionState(file, { workDirs: [root], ...options });
  }
  return { root, ws, file, body, state };
}

test("verbatim delivery binds only the prepared Antigravity child and preserves the original event", t => {
  const { body, file, state } = fixture(t), wire = send(body);
  assert.deepEqual([body.length, wire.length], [1678, 1870]);
  const result = state(wire);
  assert.deepEqual([result.state, result.proof?.active], ["confirmed-child", true], JSON.stringify(result.proof));
  const events = transcriptEvents("R-0012-actor", { runner: "better-paseo-antigravity", file });
  assert.equal(events.firstPrompt, body);
  assert.deepEqual(events.events[0].event, row(wire));
  assert.equal(events.text, JSON.stringify(row(wire)) + "\n");
  assert.deepEqual(antigravityTranscript(file).words, []);
});

test("delivery proof covers the whole body, one framing layer and the bound session", t => {
  const { root, body, state } = fixture(t), wire = send(body, "a &amp; &quot;b&quot;", ' source-server-id="local"');
  const wrap = text => "<USER_REQUEST>\n" + text + "\n</USER_REQUEST>";
  for (const text of [body, legacy(body), "extra\n" + body, legacy("extra\n" + body), wire]) assert.equal(state(wrap(text)).proof?.active, true);
  for (const text of [
    send(body.trimEnd()), send(body + " "), send(body.replaceAll("\n", "\r\n")), send(body.replace("中文", "文字")),
    send("extra\n" + body), "inline " + body, "extra\n" + body.trimEnd(), send(body + "extra"), wire + "\n", wire + "extra",
    wire.replace("1678", "1677"), wire.replace(source, source + " " + source), wire.replace("local", "&invalid;"),
    send(wire), legacy(wire), send(legacy(body)), wire + wire.slice(body.length), wire.slice(0, -1),
    send(body.replace("deca", "1234")), wire.replace(source, 'source-agent-id="bad"'),
  ]) assert.notEqual(state(wrap(text)).proof?.matched, true, text.slice(-210));
  assert.equal(state(wire, {}, { truncated_fields: ["content"] }).unresolved, true);
  assert.notEqual(state(wire, { conversationId: "other" }).proof?.matched, true);
  writeFileSync(join(root, ".prepared", "actor.json.session"), "other");
  assert.notEqual(state(wire).proof?.matched, true);
});

test("owner capture and replay retain pasted frames and malformed lookalikes exactly once", t => {
  const { file, body, state } = fixture(t), pasted = send(body);
  const protectedText = protect(pasted);
  const notification = send("Done").replace("agent-message", "agent-notification").replace('" source-agent-id', ':final" source-agent-id').replace(' length=', ' event="finished" length=');
  const human = [pasted.slice(0, -1), send("Update").replace('length="6"', 'length="5"'), "Continue work"];
  const turns = [protectedText, notification, send("Steer"), ...human];
  assert.equal(state(protectedText).state, "owner");
  writeFileSync(file, turns.map((text, i) => JSON.stringify(row(text, i))).join("\n"));
  const expected = [pasted, ...human];
  assert.deepEqual(turns.map(text => captureOwnerText(text)).filter(Boolean), expected);
  assert.deepEqual(antigravityTranscript(file).words.map(w => w.text), expected);
});

test("record validates the complete delivered prompt before binding, then history retains exact proof", async t => {
  const agent = { runner: "paseo", provider: "better-paseo-antigravity", model: "gemini-2.5-flash" };
  const { cfg, run } = await setup({}, { frame: false, agents: { reviewer: agent, actor: agent, critic: agent, judge: agent } });
  const { ws, prompt } = run("reviewer", { step: "reviewer-frame", prepare: true }).prepared;
  const { file } = fixture(t), wire = send(prompt);
  const record = (text, session = "session") => {
    const rows = [row(text), { step_index: 1, type: "PLANNER_RESPONSE", source: "MODEL", model: agent.model, status: "DONE", tool_calls: [] }];
    writeFileSync(file, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
    return recordCall(cfg, ws, { session, transcript: file });
  };
  writeFileSync(join(ws, "out/report.md"), "# Frame\nVERDICT: CONTINUE\n");
  for (const bad of [send("before\n" + prompt), send(prompt + "after"), send(wire), wire + "after", wire.slice(0, -1)])
    assert.equal(record(bad).code, EXIT.records);
  assert.equal(record(wire, "wrong").code, EXIT.records);
  const done = record(wire);
  assert.equal(done.code, EXIT.done, done.message);
  assert.equal(done.handoff.agent.runner, "paseo:" + agent.provider);
  assert.deepEqual(done.handoff.agent.observedModels, [agent.model]);
  rmSync(ws, { recursive: true, force: true });
  const replay = () => antigravitySessionState(file, { workDirs: [cfg.workDir] }).proof;
  assert.deepEqual([replay().matched, replay().active], [true, false]);
  writeFileSync(file, JSON.stringify(row("Context note: check.\n\n" + prompt)));
  assert.deepEqual([replay().matched, replay().active], [true, false]);
  writeFileSync(file, JSON.stringify(row(send(prompt + " "))));
  assert.equal(replay().matched, false);
});

for (const [format, role] of [["antigravity", "actor"], ["claude", "reviewer"], ["claude", "actor"]]) {
  test(`${format} prepared ${role} stays confined and excluded from capture and sync`, t => {
    const { root, ws, file, body } = fixture(t, format, role);
    const cwd = repo({ "docs/guide.md": "Guide" }), records = repo({ "README.md": "Records" }), workDirs = [root];
    const ag = format === "antigravity", first = ag ? "Context note: check the guide.\n\n" + body : send(body);
    const turns = [first, "Continue the assigned work"];
    writeJsonl(file, turns.map((text, i) => ag ? row(text, i) : claudeRow(text, cwd)));
    const input = ag ? { cwd, conversationId: "session", transcriptPath: file } : { cwd, session_id: "session", transcript_path: file };
    const opts = { format, product: cwd, workspaces: workDirs, records, allow: ["docs/"] };
    const hook = (tool_name, tool_input, session_id = "session") => refusal({ ...input, session_id, hook_event_name: "PreToolUse", tool_name, tool_input }, opts);
    const write = file_path => ag ? refusal({ ...input, hookEventName: "PreToolUse", toolCall: {
      name: "write_to_file", argumentsJson: JSON.stringify({ TargetFile: file_path, CodeContent: "ok" }) } }, opts)
      : hook("Write", { file_path, content: "ok" });
    assert.equal(write(join(ws, "out/report.md")), null);
    assert.equal(write(join(ws, "wt/file")) === null, role === "actor");
    for (const path of [join(ws, "call.json"), join(ws, "wt/.git/config"), join(cwd, "docs/guide.md")]) assert.ok(write(path));
    if (role === "reviewer") {
      assert.ok(hook("Read", { file_path: join(cwd, "docs/guide.md") }));
      assert.ok(hook("Bash", { command: "pwd" }));
    }
    for (const prompt of turns)
      assert.equal(hookWord({ ...input, prompt, lastUserInput: prompt }, [cwd], records, {}, format, { workDirs }), null);
    assert.deepEqual(syncPromptSession(format, records, [cwd], input, { workDirs }).words, []);
    if (!ag) assert.ok(hook("Write", { file_path: join(ws, "out/report.md"), content: "ok" }, "other"));
  });
}

test("Claude checks the original user turn and keeps protected human pastes", t => {
  const { root, file, body } = fixture(t, "claude"), wire = send(body), options = { workDirs: [root] };
  for (const first of [body, "Context note: check.\n\n" + body, legacy("extra\n" + body), wire]) {
    writeJsonl(file, [claudeRow(first, root)]);
    assert.equal(claudeSessionState(file, options).proof?.active, true);
  }
  const malformed = "<paseo-message broken>\n" + body;
  for (const [text, expected] of [[protect(wire), [wire]], [protect(body), [body]], [send("extra\n" + body), []],
    [send(body + " "), []], [wire.slice(0, -1), [wire.slice(0, -1)]], [malformed, [malformed]]]) {
    writeJsonl(file, [claudeRow(text, root), claudeRow(wire, root)]);
    assert.notEqual(claudeSessionState(file, options).proof?.matched, true);
    assert.deepEqual(claudeSessionWords(file, [root], options).map(w => w.text), expected);
    assert.deepEqual([captureOwnerText(text)].filter(Boolean), expected);
  }
  writeJsonl(file, [row(wire)]);
  assert.notEqual(antigravitySessionState(file, options).proof?.matched, true);
  const other = fixture(t);
  writeJsonl(other.file, [claudeRow(send(other.body), other.root)]);
  assert.notEqual(claudeSessionState(other.file, { workDirs: [other.root] }).proof?.matched, true);
});

test("Claude discovery ignores marked decoys and record keeps exact events and inactive history", async t => {
  const agent = { runner: "paseo", provider: "claude", model: "claude-sonnet-4-5" };
  const { cfg, run } = await setup({}, { frame: false, agents: { reviewer: agent, actor: agent, critic: agent, judge: agent } });
  const { ws, prompt } = run("reviewer", { step: "reviewer-frame", prepare: true }).prepared;
  const { root } = fixture(t), wire = send(prompt), options = { workDirs: [cfg.workDir] };
  const home = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = root;
  t.after(() => { if (home === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = home; });
  const transcript = (text, session = "session") => writeJsonl(join(root, "projects", "project", session + ".jsonl"), [
    claudeRow(text, cfg.product, session), { type: "assistant", message: { model: agent.model, stop_reason: "end_turn", content: [] } },
  ]);
  writeFileSync(join(ws, "out/report.md"), "# Review\nVERDICT: CONTINUE\n");
  for (const bad of [send("extra\n" + prompt), send(prompt + "extra"), wire + "extra", send(wire), protect(prompt), wire.slice(0, -1)])
    assert.equal(recordCall(cfg, ws, { transcript: transcript(bad, "decoy") }).code, EXIT.records);
  const file = transcript(wire), events = transcriptEvents("review", { runner: "claude", file });
  assert.equal(events.firstPrompt, prompt);
  assert.deepEqual(events.events[0].event, claudeRow(wire, cfg.product));
  assert.ok(events.text.includes(JSON.stringify(claudeRow(wire, cfg.product))));
  assert.equal(recordCall(cfg, ws, { session: "wrong", transcript: file }).code, EXIT.records);
  const done = recordCall(cfg, ws, {});
  assert.equal(done.code, EXIT.done, done.message);
  rmSync(ws, { recursive: true, force: true });
  const replay = path => claudeSessionState(path, options).proof;
  assert.deepEqual([replay(file).matched, replay(file).active], [true, false]);
  assert.equal(replay(transcript(wire, "wrong")).matched, false);
  assert.equal(replay(transcript(send(prompt + " "))).matched, false);
});
