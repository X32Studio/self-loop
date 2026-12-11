// F-0008, F-0009, F-0010, D-0016, D-0062, D-0066, D-0068, design/paseo-and-judge-policy.md#1
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { auditAccess } from "../audit-access.mjs";
import { EXIT, preparedIn, recordCall } from "../call.mjs";
import { ANTIGRAVITY_DELEGATION_TOOLS, antigravityAppDirs, antigravityFirstPrompt, isDisallowedRoleTool, unwrapAntigravityUserText } from "../lib/antigravity.mjs";
import { antigravitySessionState, antigravityTranscript } from "../lib/antigravity-words.mjs";
import { parseHandoffs } from "../lib/handoff.mjs";
import { captureOwnerText, claudeAgentSession, claudeSessionWords, codexSessionWords, isSubstantiveOwnerWord, ownerPrompt } from "../lib/owner-words.mjs";
import {
  ADAPTERS, ANTIGRAVITY_PROVIDERS, canonicalProvider, isAdapter, isAntigravityProvider, isChatHistorySummaryEnvelope,
  isPaseoFramed, isPaseoSystemEnvelope, isPreparedRunner, PASEO_MCP_TOOL_PREFIX, PREPARED_RUNNERS, resolveAdapter,
  stripChatHistorySummary, unescapePaseoXml, unwrapPaseoAgentMessage,
} from "../lib/paseo.mjs";
import { cancelPreparedCall, childPrompt, findTranscripts, readPreparation, resolveChildSession, transcriptEvents } from "../lib/paseo-child.mjs";
import { git, isolatedEnv, loopProduct, ownerStore, scripts, setup, temp } from "./helpers.mjs";

const userRow = (step_index, content) => ({ step_index, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-26T01:00:00.000Z", content });
const wrapReq = inner => `<USER_REQUEST>\n${inner}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n2026-11-26\n</ADDITIONAL_METADATA>`;
const paseoMsg = (body, attrs = 'version="1" kind="agent-message"') => `<paseo-system ${attrs}>\n${body}\n</paseo-system>`;
const writeJsonl = (file, rows) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, rows.map(r => JSON.stringify(r)).join("\n") + "\n"); return file; };
const writeTx = (base, id, rows) => writeJsonl(join(base, "brain", id, ".system_generated", "logs", "transcript_full.jsonl"), rows);
const trackDir = (t, prefix) => { const d = realpathSync(temp(prefix)); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };

test("PASEO_MCP_TOOL_PREFIX matches Paseo MCP tool naming variants only", () => {
  for (const name of ["mcp_paseo_create_agent", "mcp_paseo_send_agent_prompt", "mcp_paseo_list_agents", "mcp_paseo-mcp_create_agent", "mcp__paseo__create_agent", "mcp__paseo__list_agents"])
    assert.deepEqual([PASEO_MCP_TOOL_PREFIX.test(name), isDisallowedRoleTool(name)], [true, true], name);
  for (const name of ["read_file", "paseo_create_agent", ""])
    assert.equal(PASEO_MCP_TOOL_PREFIX.test(name), false, name);
  for (const [tool, inSet] of [
    ["create_agent", true], ["mcp_paseo_create_agent", true], ["mcp__paseo__create_agent", true],
    ["mcp_paseo_send_agent_prompt", false], ["mcp__paseo__send_agent_prompt", false],
  ]) assert.equal(ANTIGRAVITY_DELEGATION_TOOLS.has(tool), inSet, tool);
  assert.equal(isDisallowedRoleTool("create_agent"), true);
});

test("D-0066: single-source Paseo runner/provider helpers, ANTIGRAVITY_HOME discovery, and better-paseo-antigravity transcripts", t => {
  assert.deepEqual([PREPARED_RUNNERS, Object.isFrozen(PREPARED_RUNNERS)], [["paseo", "orca"], true]);
  assert.deepEqual([isPreparedRunner("t3"), isPreparedRunner("paseo")], [false, true]);
  for (const r of ["claude", "codex", "t3", "cmd", "", null, undefined]) assert.equal(isPreparedRunner(r), false, String(r));

  assert.deepEqual([ANTIGRAVITY_PROVIDERS, Object.isFrozen(ANTIGRAVITY_PROVIDERS)], [["antigravity", "better-paseo-antigravity"], true]);
  assert.deepEqual([isAntigravityProvider("antigravity"), isAntigravityProvider("better-paseo-antigravity")], [true, true]);
  for (const p of ["codex", "claude", "paseo", "", null, undefined]) assert.equal(isAntigravityProvider(p), false, String(p));

  for (const [raw, canon] of [["antigravity", "antigravity"], ["better-paseo-antigravity", "antigravity"], ["codex", "codex"], ["claude", "claude"], ["paseo", null], ["gemini", null], ["", null], [null, null], [undefined, null]])
    assert.equal(canonicalProvider(raw), canon, String(raw));

  assert.match(childPrompt({ id: "R-0052-actor", nonce: "0123456789abcdef", wt: "/wt", ws: "/ws", text: "Go." }), /Paseo child agent/);

  const dir = trackDir(t, "paseo-ag-home-");
  const directHome = join(dir, "ag-direct"), subHome = join(dir, "ag-sub"), fakeHome = join(dir, "empty-home");
  mkdirSync(join(directHome, "brain"), { recursive: true });
  mkdirSync(join(subHome, "antigravity-acp", "brain"), { recursive: true });
  mkdirSync(fakeHome, { recursive: true });
  assert.deepEqual(antigravityAppDirs({ env: { HOME: fakeHome, ANTIGRAVITY_HOME: directHome }, home: fakeHome }), [directHome]);
  assert.deepEqual(antigravityAppDirs({ env: { HOME: fakeHome, ANTIGRAVITY_HOME: subHome }, home: fakeHome }), [join(subHome, "antigravity-acp")]);

  const nonce = "fedcba9876543210";
  const prompt = childPrompt({ id: "R-0052-actor", nonce, wt: "/wt", ws: "/ws", text: "Implement." });
  const tx = writeTx(join(subHome, "antigravity-acp"), "conv-bpa", [
    userRow(0, wrapReq(paseoMsg(prompt.replace(/&/g, "&amp;")))),
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-2.5-flash", created_at: "2026-11-27T01:00:00.000Z", tool_calls: [] },
  ]);
  const saved = { ANTIGRAVITY_HOME: process.env.ANTIGRAVITY_HOME, ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR, GEMINI_HOME: process.env.GEMINI_HOME };
  process.env.ANTIGRAVITY_HOME = subHome;
  delete process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.GEMINI_HOME = join(dir, "g-empty");
  try {
    const matches = findTranscripts("better-paseo-antigravity", nonce, Date.now() - 60_000);
    assert.deepEqual([matches.length, matches[0].session, matches[0].file], [1, "conv-bpa", tx]);
    const ev = transcriptEvents("R-0052-actor", matches[0]);
    assert.deepEqual([ev.status, ev.firstPrompt, ev.observedModel, ev.observedModels], ["complete", prompt, "gemini-2.5-flash", ["gemini-2.5-flash"]]);
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

test("XML unescaping, unwrapPaseoAgentMessage, isPaseoSystemEnvelope, isPaseoFramed, and antigravityFirstPrompt", () => {
  assert.equal(unescapePaseoXml("a &amp;&amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos; &#39;f&#39;"), `a && b <c> "d" 'e' 'f'`);
  assert.equal(unescapePaseoXml("&amp;lt;paseo-system&amp;gt; &amp;amp; &amp;quot; &amp;#39;"), "&lt;paseo-system&gt; &amp; &quot; &#39;");
  assert.equal(unescapePaseoXml(null), "");

  const valid = paseoMsg("line1 &amp;&amp; &lt;/paseo-system&gt;\nline2 &#39;ok&#39;", 'version="1" kind="agent-message" source-agent-id="lead-1" message-id="m1"');
  assert.deepEqual(unwrapPaseoAgentMessage(valid), {
    body: "line1 && </paseo-system>\nline2 'ok'",
    attrs: { version: "1", kind: "agent-message", "source-agent-id": "lead-1", "message-id": "m1" },
  });
  assert.equal(unwrapPaseoAgentMessage('<paseo-system kind="agent-message">hello</paseo-system>')?.body, "hello");
  assert.equal(unwrapPaseoAgentMessage('<paseo-system kind="agent-message">\nhello\n\n</paseo-system>')?.body, "hello\n");
  for (const sample of [
    '<paseo-system version="1" kind="agent-notification" status="finished">\nDone.\n</paseo-system>',
    '<paseo-system version="1">\nNo kind.\n</paseo-system>',
    '<paseo-system kind="agent-message" kind="agent-message">\nDup kind.\n</paseo-system>',
    "<paseo-system kind='agent-message'>\nSingle quotes.\n</paseo-system>",
    "<paseo-system kind=agent-message>\nUnquoted.\n</paseo-system>",
    '<paseo-system kind="agent-message">hello</paseo-system> trailing',
    'leading <paseo-system kind="agent-message">hello</paseo-system>',
    '<paseo-system kind="agent-message">A</paseo-system><paseo-system kind="agent-message">B</paseo-system>',
    '<paseo-system kind="agent-message"><paseo-system kind="agent-message">nested</paseo-system></paseo-system>',
    '<paseo-system kind="agent-message">unclosed', "", null,
  ]) assert.equal(unwrapPaseoAgentMessage(sample), null, String(sample));

  const n1 = paseoMsg("Done.", 'version="1" kind="agent-notification" status="finished"');
  const n2 = paseoMsg("Closed.", 'version="1" kind="agent-notification" status="closed"');
  const m1 = paseoMsg("&lt;paseo-system&gt;escaped&lt;/paseo-system&gt;");
  for (const sample of [n1, m1, `${n1}\n${n2}`, `  ${n1} \r\n\t ${m1}  `])
    assert.deepEqual([isPaseoSystemEnvelope(sample), ownerPrompt(sample), captureOwnerText(sample), isSubstantiveOwnerWord(sample)], [true, null, null, false], sample);
  for (const sample of [
    "", "   ", null, "<paseo-system> 标签里的通知要过滤", '<paseo-system kind="agent-message">x</paseo-system> 这种要过滤',
    `prefix ${n1}`, `${n1} middle ${n2}`, '<paseo-system kind="agent-message"><paseo-system>nested</paseo-system></paseo-system>',
    '<paseo-system kind="agent-message">unclosed', "<paseo-system kind='agent-message'>bad quotes</paseo-system>",
  ]) assert.equal(isPaseoSystemEnvelope(sample), false, String(sample));

  for (const framed of [
    '<paseo-system version="1" kind="agent-message">x</paseo-system>', '  <paseo-system kind="agent-notification">x</paseo-system>',
    "<PASEO-SYSTEM>x</paseo-system>", '<paseo-system kind="agent-message">unclosed', "<paseo-system>a</paseo-system> trailing",
  ]) assert.equal(isPaseoFramed(framed), true, framed);
  for (const plain of [
    "", null, "plain direct prompt", "Context note: handle </paseo-system> closing tags safely.\n\nself-loop call R-0001-actor",
    "self-loop call R-0001-actor\nNote about </paseo-system>.", `leading ${paseoMsg("plain prompt")}`, "<paseo-system-extra>not paseo</paseo-system-extra>",
  ]) assert.equal(isPaseoFramed(plain), false, String(plain));

  const msg = paseoMsg("self-loop call R-0001-actor &amp;&amp; &lt;ok&gt;");
  assert.equal(unwrapAntigravityUserText(wrapReq(msg)), msg);
  assert.equal(antigravityFirstPrompt([userRow(0, wrapReq(msg))]), "self-loop call R-0001-actor && <ok>");
  for (const bad of [
    paseoMsg("plain prompt", 'version="1" kind="agent-notification"'), `${paseoMsg("plain prompt")} extra`,
    '<paseo-system version="1" kind="agent-message">A</paseo-system><paseo-system version="1" kind="agent-message">B</paseo-system>',
    '<paseo-system version="1" kind="agent-message">\nunclosed',
  ]) assert.equal(antigravityFirstPrompt([userRow(0, wrapReq(bad))]), "", bad);
  for (const plain of [
    "plain direct prompt", "Context note: handle </paseo-system> closing tags safely.\n\nself-loop call R-0001-actor · nonce 0123456789abcdef",
    "self-loop call R-0001-actor · nonce 0123456789abcdef\nNote about </paseo-system>.", `leading ${paseoMsg("plain prompt")}`,
  ]) assert.equal(antigravityFirstPrompt([userRow(0, wrapReq(plain))]), plain, plain);
});

test("antigravitySessionState, plain [lead -> lead], and Claude/Codex transcripts distinguish child vs Lead-to-Lead envelopes", t => {
  const dir = trackDir(t, "paseo-sessions-");
  const leadAttrs = 'version="1" kind="agent-message" source-agent-id="lead-beta"';
  const childAttrs = 'version="1" kind="agent-message" source-agent-id="lead"';
  const leadMsg = paseoMsg("Peer sync.", leadAttrs);
  const notifMsg = paseoMsg("Done.", 'version="1" kind="agent-notification" status="finished"');

  for (const [id, msgs, expectedState, expectedWords, summary = null] of [
    ["c-child", [paseoMsg("Act as the actor.\n\nself-loop call R-0001-actor · nonce a1b2c3d4e5f60718", childAttrs)], "confirmed-child", []],
    ["c-lead", [leadMsg, notifMsg, "Keep default vendor policy."], "owner", ["Keep default vendor policy."]],
    ["c-lead-quote", [paseoMsg("Lead coordination update:\nself-loop call R-0044-actor · nonce 0123456789abcdef\nPlease review status.", leadAttrs), "Owner follow-up after quoted call."], "owner", ["Owner follow-up after quoted call."]],
    ["c-lead-discuss", [paseoMsg("self-loop call R-0044-actor is still running.", leadAttrs), "Owner follow-up after discussion."], "owner", ["Owner follow-up after discussion."]],
    ["c-anchored-child", [paseoMsg("self-loop call R-0044-actor · nonce 0123456789abcdef\n\nYou run as a Paseo child agent.", childAttrs), "Should not capture."], "confirmed-child", []],
    ["c-db-plain", ["Context: </paseo-system> note\nself-loop call R-0044-actor · nonce 0123456789abcdef"], "confirmed-child", null, { parent_conversation_id: "lead-1", nesting_depth: 1 }],
    ["plain-lead", ["[lead → lead] Compare migration notes with release checklist.", "Capture this genuine owner instruction."], "owner", ["[lead → lead] Compare migration notes with release checklist.", "Capture this genuine owner instruction."]],
  ]) {
    const file = writeTx(dir, id, msgs.map((m, i) => userRow(i, wrapReq(m))));
    const st = antigravitySessionState(file, { summary });
    assert.equal(st.state, expectedState, id);
    if (id === "c-child") assert.match(st.firstPrompt, /self-loop call R-0001-actor · nonce a1b2c3d4e5f60718/);
    if (id === "c-anchored-child") assert.equal(st.agent, true);
    if (id === "c-db-plain") assert.match(st.firstPrompt, /<\/paseo-system>/);
    if (id === "plain-lead") assert.equal(st.agent, false);
    if (expectedWords !== null) assert.deepEqual(antigravityTranscript(file).words.map(w => w.text), expectedWords, id);
  }

  for (const [label, body] of [
    ["paseo-call", childPrompt({ id: "R-0046-actor", nonce: "0123456789abcdef", wt: "/wt", ws: "/ws", text: "Do task." })],
    ["delegated-notice", "Delegated task node:delegated-task:1 (actor) [completed]: Done."],
    ["delegated-role", "Act as the actor sub-agent for this task."],
  ]) {
    for (const [mode, first] of [["plain", body], ["paseo", paseoMsg(body)]]) {
      const tx = writeTx(dir, `${mode}-${label}`, [userRow(0, wrapReq(first)), userRow(1, wrapReq("Child turn"))]);
      assert.deepEqual([antigravitySessionState(tx, { summary: null }).state, antigravityTranscript(tx).words.length], ["confirmed-child", 0], `${mode} ${label}`);
    }
  }

  const proj = join(dir, "proj");
  mkdirSync(proj, { recursive: true });
  const claudeFile = writeJsonl(join(dir, "claude-lead.jsonl"), [
    { type: "user", sessionId: "s1", cwd: proj, timestamp: "2026-11-26T01:00:00Z", uuid: "u1", message: { content: leadMsg } },
    { type: "user", sessionId: "s1", cwd: proj, timestamp: "2026-11-26T01:01:00Z", uuid: "u2", message: { content: "Owner turn in Claude." } },
  ]);
  assert.deepEqual([claudeAgentSession(claudeFile), claudeSessionWords(claudeFile, [proj]).map(w => w.text)], [false, ["Owner turn in Claude."]]);

  const codexFile = writeJsonl(join(dir, "codex-lead.jsonl"), [
    { type: "session_meta", payload: { id: "cx1", cwd: proj } },
    { type: "event_msg", timestamp: "2026-11-26T01:00:00Z", payload: { type: "user_message", id: "e1", message: leadMsg } },
    { type: "event_msg", timestamp: "2026-11-26T01:01:00Z", payload: { type: "user_message", id: "e2", message: "Owner turn in Codex." } },
  ]);
  assert.deepEqual(codexSessionWords(codexFile, [proj]).map(w => w.text), ["Owner turn in Codex."]);
});

test("lead-guard.mjs gates Paseo create_agent via initialPrompt, allows Lead send_agent_prompt, and confines Paseo children", t => {
  const dir = trackDir(t, "paseo-guard-unit-");
  const alpha = loopProduct({ activity: "2026-11-26T00:00:00Z", dir: join(dir, "alpha") });
  const beta = loopProduct({ activity: "2026-11-26T00:00:00Z", dir: join(dir, "beta") });
  const storeDir = join(dir, "store");
  mkdirSync(storeDir, { recursive: true });
  const store = ownerStore([{ name: "alpha", records: alpha.records }, { name: "beta", records: beta.records }], { dir: storeDir });
  const appDir = join(dir, "ag-app");
  const env = isolatedEnv({ ANTIGRAVITY_APP_DATA_DIR: appDir, GEMINI_HOME: join(dir, "g"), SELF_LOOP_LOAD_DIR: join(dir, "load") });
  const ws = join(alpha.dir, "work", "0001-actor"), wt = join(ws, "wt"), nonce = "a1b2c3d4e5f60718";
  mkdirSync(join(ws, "out"), { recursive: true });
  git(alpha.product, "worktree", "add", "-q", "--detach", wt);
  writeFileSync(join(ws, "call.json"), JSON.stringify({ version: 2, role: "actor", round: 1, step: "actor", phase: "v1", id: "R-0001-actor", record: "rounds/0001-actor.md", ws, wt, nonce }, null, 2) + "\n");
  const childPrompt = `Act as the actor.\n\nself-loop call R-0001-actor · nonce ${nonce}\n- Your working folder: ${ws}\n- The product worktree: ${wt}\n`;
  const childTx = writeTx(appDir, "conv-child", [userRow(0, wrapReq(paseoMsg(childPrompt)))]);

  const guard = payload => spawnSync(process.execPath, [join(scripts, "lead-guard.mjs"), "--harness", "antigravity", "--owner-store", store], { encoding: "utf8", env, cwd: dir, input: JSON.stringify(payload) }).stdout;
  for (const tool of ["create_agent", "mcp_paseo_create_agent", "mcp__paseo__create_agent"]) {
    assert.equal(JSON.parse(guard({ hookEventName: "PreToolUse", conversationId: "lead", cwd: alpha.product, toolCall: { name: tool, argumentsJson: JSON.stringify({ initialPrompt: "no nonce" }) } })).decision, "deny");
    assert.equal(guard({ hookEventName: "PreToolUse", conversationId: "lead", cwd: alpha.product, toolCall: { name: tool, argumentsJson: JSON.stringify({ initialPrompt: `self-loop call R-0001-actor · nonce ${nonce}` }) } }).trim(), "");
  }
  for (const tool of ["mcp_paseo_send_agent_prompt", "mcp__paseo__send_agent_prompt"])
    assert.equal(guard({ hookEventName: "PreToolUse", conversationId: "lead", cwd: alpha.product, toolCall: { name: tool, argumentsJson: JSON.stringify({ agentId: "beta", prompt: "ping" }) } }).trim(), "");
  for (const [target, allow] of [[join(ws, "out", "report.md"), true], [join(wt, "src", "a.js"), true], [join(alpha.product, "src", "a.js"), false], [join(ws, "call.json"), false]]) {
    const out = guard({ hookEventName: "PreToolUse", conversationId: "conv-child", transcriptPath: childTx, cwd: wt, toolCall: { name: "write_to_file", argumentsJson: JSON.stringify({ TargetFile: target, CodeContent: "x" }) } });
    if (allow) assert.equal(out.trim(), "", target);
    else assert.equal(JSON.parse(out).decision, "deny", target);
  }
  for (const toolName of ["create_agent", "mcp_paseo_create_agent", "mcp_paseo_send_agent_prompt", "mcp__paseo__list_agents"])
    assert.ok(auditAccess([ws], [{ id: "R-0001-role", event: { type: "PLANNER_RESPONSE", tool_calls: [{ name: toolName, args: {} }] } }], { cwd: ws }).violations.some(v => v.tool === toolName), toolName);
});

test("D-0068: multi-turn observedModels, ADAPTERS, resolveAdapter, and generic transcript recording", t => {
  const dir = trackDir(t, "generic-tx-"), ts = "2026-11-26T01:00:00.000Z";
  const codexMulti = writeJsonl(join(dir, "codex-multi.jsonl"), [
    { timestamp: ts, type: "session_meta", payload: { id: "cx-1", cwd: "/wt" } },
    { timestamp: ts, type: "turn_context", payload: { model: "gpt-5.4" } },
    { timestamp: ts, type: "turn_context", payload: { model: "gpt-5.4" } },
    { timestamp: ts, type: "turn_context", payload: { model: "gpt-5.4-mini" } },
    { timestamp: ts, type: "event_msg", payload: { type: "task_complete" } },
  ]);
  const cm = transcriptEvents("R-0046-judge", { runner: "codex", file: codexMulti });
  assert.deepEqual([cm.observedModel, cm.observedModels], ["gpt-5.4", ["gpt-5.4", "gpt-5.4-mini"]]);

  const codexEmpty = writeJsonl(join(dir, "codex-empty.jsonl"), [{ timestamp: ts, type: "session_meta", payload: { id: "cx-2", cwd: "/wt" } }, { timestamp: ts, type: "event_msg", payload: { type: "task_complete" } }]);
  const ce = transcriptEvents("R-0046-judge", { runner: "codex", file: codexEmpty });
  assert.deepEqual([ce.observedModel, ce.observedModels], [null, undefined]);

  const claudeMulti = writeJsonl(join(dir, "claude-multi.jsonl"), [
    { type: "system", subtype: "init", model: "claude-opus-4-6", timestamp: ts },
    { type: "user", sessionId: "cl-1", cwd: "/wt", timestamp: ts, message: { role: "user", content: "Hi" } },
    { type: "assistant", sessionId: "cl-1", cwd: "/wt", timestamp: ts, message: { model: "claude-opus-4-6", content: [] } },
    { type: "assistant", sessionId: "cl-1", cwd: "/wt", timestamp: ts, message: { model: "claude-sonnet-4-6", stop_reason: "end_turn", content: [] } },
  ]);
  const clm = transcriptEvents("R-0046-judge", { runner: "claude", file: claudeMulti });
  assert.deepEqual([clm.observedModel, clm.observedModels], ["claude-opus-4-6", ["claude-opus-4-6", "claude-sonnet-4-6"]]);

  assert.deepEqual([ADAPTERS, Object.isFrozen(ADAPTERS), isAdapter("bogus")], [["antigravity", "claude", "codex", "generic"], true, false]);
  for (const a of ADAPTERS) assert.equal(isAdapter(a), true, a);
  for (const [input, exp] of [
    ["antigravity", "antigravity"], ["better-paseo-antigravity", "antigravity"], ["custom-antigravity-plugin", "antigravity"],
    ["claude", "claude"], ["claudeAgent", "claude"], ["codex", "codex"], ["paseo-codex", "codex"],
    ["pi", "generic"], ["cursor", "generic"], ["opencode", "generic"], ["gemini-cli", "generic"], ["grok", "generic"], ["my-custom-provider", "generic"],
    [{ provider: "pi", adapter: "claude" }, "claude"], [{ provider: "pi", adapter: "generic" }, "generic"],
    [{ provider: "pi", adapter: "invalid" }, null], ["", null], ["   ", null], [null, null], [undefined, null], [{}, null],
  ]) assert.equal(resolveAdapter(input), exp, JSON.stringify(input));

  const nonce = "a1b2c3d4e5f60708";
  const prompt = childPrompt({ id: "R-0053-actor", nonce, wt: "/wt", ws: "/ws", text: "Build feature." });
  assert.deepEqual(findTranscripts("pi", nonce, Date.now() - 60_000), []);
  assert.throws(() => resolveChildSession("pi", nonce, Date.now() - 60_000), /generic adapter.*--transcript/);

  const jsonlFile = writeJsonl(join(dir, "pi.jsonl"), [
    { role: "user", sessionId: "pi-sess-1", cwd: "/wt", timestamp: "2026-11-27T01:00:00Z", content: prompt },
    { role: "assistant", model: "openrouter/gemini-2.5-pro-exp", timestamp: "2026-11-27T01:00:10Z", content: "Done." },
  ]);
  const resolved = resolveChildSession({ provider: "pi" }, nonce, Date.now() - 60_000, null, jsonlFile);
  const ev = transcriptEvents("R-0053-actor", resolved);
  assert.deepEqual([resolved.adapter, ev.session, ev.status, ev.firstPrompt, ev.observedModel, ev.observedModels, ev.cwd], ["generic", "pi-sess-1", "complete", prompt, "openrouter/gemini-2.5-pro-exp", ["openrouter/gemini-2.5-pro-exp"], "/wt"]);

  const plainFile = join(dir, "plain.txt");
  writeFileSync(plainFile, `${prompt}\n\nAssistant: finished.\n`);
  const plainEv = transcriptEvents("R-0053-actor", { runner: "cursor", file: plainFile, session: "cursor-sess-9" });
  assert.deepEqual([plainEv.session, plainEv.status, plainEv.firstPrompt.includes(prompt), plainEv.observedModel], ["cursor-sess-9", "complete", true, null]);

  const failedFile = writeJsonl(join(dir, "failed.jsonl"), [{ role: "user", session_id: "op-fail", content: prompt }, { type: "error", message: "boom" }]);
  assert.equal(transcriptEvents("R-0053-actor", { runner: "opencode", file: failedFile }).status, "failed");
});

test("F-0015: stripChatHistorySummary strips index-0 summary blocks, rejects envelopes, and preserves human prose", () => {
  const pure = "<chat-history-summary>\nPrevious turns summary.\n</chat-history-summary>";
  const withAttr = '  <chat-history-summary version="1">\nSummary.\n</chat-history-summary>\n\n';
  const withPaseo = `${pure}\n${paseoMsg("Done.", 'version="1" kind="agent-notification"')}`;
  const withHuman = `${pure}\n\nPlease tighten the batch mark contract.`;
  for (const env of [pure, withAttr, withPaseo])
    assert.deepEqual([isChatHistorySummaryEnvelope(env), ownerPrompt(env), captureOwnerText(env), isSubstantiveOwnerWord(env)], [true, null, null, false], env);
  assert.deepEqual([stripChatHistorySummary(withHuman), ownerPrompt(withHuman), captureOwnerText(withHuman), isSubstantiveOwnerWord(withHuman), isChatHistorySummaryEnvelope(withHuman)],
    ["Please tighten the batch mark contract.", { text: "Please tighten the batch mark contract." }, "Please tighten the batch mark contract.", true, false]);
  for (const keep of [
    "Filter <chat-history-summary>blocks</chat-history-summary> when empty.",
    "<chat-history-summary>unclosed summary text",
    "<chat-history-summary>outer <chat-history-summary>inner</chat-history-summary> tail</chat-history-summary>",
    "<chat-history-summary-extra>keep</chat-history-summary-extra>",
  ]) assert.deepEqual([stripChatHistorySummary(keep), isChatHistorySummaryEnvelope(keep), ownerPrompt(keep), isSubstantiveOwnerWord(keep)], [keep, false, { text: keep }, true], keep);
  assert.equal(stripChatHistorySummary(null), "");
});

test("F-0008/F-0022: Paseo child prepare, confined reviewer, Codex archived/FileChange/wait, verbatim child-prompt.md, and symlink cancel", async () => {
  const paseo = provider => ({ runner: "paseo", provider, model: "m", effort: "high" });
  const respItem = (type, props) => ({ type: "response_item", payload: { type, ...props } });
  const codexEvent = (type, props = {}) => ({ type: "event_msg", payload: { type, ...props } });
  const handoffsOf = records => parseHandoffs(git(records, "show", "HEAD:metrics/handoffs.jsonl")).filter(h => h.step !== "reviewer-frame");
  const coarse = (file, ws) => { const sec = Math.floor((JSON.parse(readFileSync(join(ws, "call.json"), "utf8")).preparedAt - 1) / 1000); utimesSync(file, sec, sec); };
  const writeCodex = (home, prompt, cmds, cwd, id = "cx-paseo") => {
    const now = new Date(), ts = now.toISOString(), pad = n => String(n).padStart(2, "0");
    const file = join(home, "sessions", String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate()), `rollout-${Math.random().toString(16).slice(2)}.jsonl`);
    return writeJsonl(file, [
      { timestamp: ts, type: "session_meta", payload: { cwd, id } }, { timestamp: ts, type: "turn_context", payload: { cwd, model: "gpt-test" } },
      { timestamp: ts, ...respItem("message", { role: "user", content: [{ type: "input_text", text: `<environment_context><cwd>${cwd}</cwd></environment_context>` }] }) },
      { timestamp: ts, ...respItem("message", { role: "user", content: [{ type: "input_text", text: prompt }] }) },
      ...cmds.map(c => ({ timestamp: ts, ...codexEvent("item_completed", { item: { type: "CommandExecution", command: ["/bin/sh", "-c", c], cwd: `file://${cwd}`, exit_code: 0 } }) })),
      { timestamp: ts, ...codexEvent("task_complete") },
    ]);
  };
  const writeClaude = (home, prompt, tools, cwd) => writeJsonl(join(home, "projects", cwd.replace(/[/.]/g, "-"), `${Math.random().toString(16).slice(2)}.jsonl`), [
    { type: "user", cwd, timestamp: new Date().toISOString(), sessionId: "cl-paseo", message: { role: "user", content: prompt } },
    ...tools.map((t, i) => ({ type: "assistant", cwd, timestamp: new Date().toISOString(), message: { model: "claude-test", content: [{ type: "tool_use", id: `tu${i}`, ...t }] } })),
    { type: "assistant", cwd, timestamp: new Date().toISOString(), message: { model: "claude-test", stop_reason: "end_turn", content: [] } },
  ]);

  const saved = { CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR, GEMINI_HOME: process.env.GEMINI_HOME };
  const homes = { codex: temp("pc-cx-"), claude: temp("pc-cl-"), ag: temp("pc-ag-") };
  process.env.CODEX_HOME = homes.codex; process.env.CLAUDE_CONFIG_DIR = homes.claude; process.env.ANTIGRAVITY_APP_DATA_DIR = homes.ag; process.env.GEMINI_HOME = temp("pc-gem-");
  try {
    const prepWorld = async (provider, role = "critic", extra = {}) => {
      const s = await setup({}, { agents: { critic: paseo(provider), actor: paseo(provider), judge: paseo(provider), reviewer: role === "reviewer" ? paseo(provider) : { runner: "cmd", cmd: ["true"] } }, ...extra });
      return { s, r: s.run(role, role === "reviewer" ? { step: "reviewer-frame", prepare: true } : { prepare: true }) };
    };

    const { s: sr, r: rr } = await prepWorld("antigravity", "reviewer", { frame: false });
    assert.deepEqual([rr.code, rr.prepared.wt, existsSync(join(rr.prepared.ws, "child-prompt.md")), preparedIn(sr.cfg)[0].liveWorkspace], [EXIT.done, null, true, true]);
    writeFileSync(join(rr.prepared.ws, "out/report.md"), "# Frame\nVERDICT: CONTINUE\n");
    const ts = new Date().toISOString();
    coarse(writeTx(homes.ag, "ag-rev-1", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: ts, content: rr.prepared.prompt },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: ts, model: "gemini-2.5-flash",
        tool_calls: [{ name: "read_file", args: { Path: join(rr.prepared.ws, "brief.md") } }, { name: "write_file", args: { Path: join(rr.prepared.ws, "out/report.md"), Content: "ok" } }] },
      { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", created_at: ts },
      { step_index: 3, source: "MODEL", type: "GENERIC", status: "DONE", created_at: ts },
      { step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: ts, model: "gemini-2.5-flash" },
    ]), rr.prepared.ws);
    const revDone = recordCall(sr.cfg, rr.prepared.ws, { session: "ag-rev-1" });
    assert.deepEqual([revDone.code, revDone.handoff.agent.runner], [EXIT.done, "paseo:antigravity"]);

    const { s: sb, r: rb } = await prepWorld("codex", "critic");
    writeFileSync(join(rb.prepared.ws, "out/report.md"), "report\n");
    coarse(writeCodex(homes.codex, `self-loop call R-0001-critic · nonce ${rb.prepared.nonce}\n\nAltered.`, [], rb.prepared.wt), rb.prepared.ws);
    assert.match(recordCall(sb.cfg, rb.prepared.ws, { session: "cx-paseo" }).message, /child-prompt\.md/);

    const { s: sa, r: ra } = await prepWorld("codex", "critic");
    writeFileSync(join(ra.prepared.ws, "out/report.md"), "archived\n");
    const archSrc = writeCodex(homes.codex, ra.prepared.prompt, [`cd ${ra.prepared.wt} && node --test`], ra.prepared.wt);
    const archDir = join(homes.codex, "archived_sessions"); mkdirSync(archDir, { recursive: true });
    const archDst = join(archDir, basename(archSrc)); renameSync(archSrc, archDst); coarse(archDst, ra.prepared.ws);
    assert.equal(recordCall(sa.cfg, ra.prepared.ws, { session: "cx-paseo" }).code, EXIT.done);
    assert.equal(handoffsOf(sa.records)[0].agent.runner, "paseo:codex");

    const { s: scl, r: rcl } = await prepWorld("claude", "critic");
    writeFileSync(join(rcl.prepared.ws, "out/report.md"), "report\n");
    coarse(writeClaude(homes.claude, rcl.prepared.prompt, [{ name: "Read", input: { file_path: join(scl.records, "README.md") } }], rcl.prepared.wt), rcl.prepared.ws);
    assert.deepEqual([recordCall(scl.cfg, rcl.prepared.ws, { session: "cl-paseo" }).code, handoffsOf(scl.records)], [EXIT.violation, []]);

    const { s: sfc, r: rfc } = await prepWorld("codex", "actor");
    writeFileSync(join(rfc.prepared.ws, "out/report.md"), "report\n");
    const fcFile = writeCodex(homes.codex, rfc.prepared.prompt, [], rfc.prepared.wt);
    appendFileSync(fcFile, [
      respItem("custom_tool_call", { name: "exec", call_id: "c1", input: "apply_patch" }),
      codexEvent("item_completed", { item: { type: "FileChange", id: "ch1", status: "completed", changes: { [join(sfc.sealed, "case-07.mjs")]: { type: "update" } } } }),
      respItem("custom_tool_call_output", { call_id: "c1", output: "ok" }),
    ].map(r => JSON.stringify(r)).join("\n") + "\n");
    assert.deepEqual([recordCall(sfc.cfg, rfc.prepared.ws, { session: "cx-paseo", transcript: fcFile }).code, handoffsOf(sfc.records)], [EXIT.violation, []]);

    const waitFile = writeCodex(temp("pc-wait-"), "prompt", [], "/work/example-app");
    appendFileSync(waitFile, [
      respItem("function_call", { name: "wait", call_id: "fw", arguments: "{}" }), respItem("function_call_output", { call_id: "fw", output: "ok" }),
      respItem("function_call", { name: "wait", call_id: "incomplete", arguments: "{}" }),
    ].map(r => JSON.stringify(r)).join("\n") + "\n");
    assert.deepEqual(transcriptEvents("fixture", { runner: "codex", file: waitFile }).events.map(({ event }) => event), [{ type: "unparsed_tool_call", call_id: "incomplete" }]);

    const { s: scan, r: rcan } = await prepWorld("codex", "actor");
    const { ws, wt } = rcan.prepared, linkRoot = join(temp("pc-sym-"), "work-link");
    symlinkSync(scan.cfg.workDir, linkRoot);
    const linkedWs = join(linkRoot, basename(ws));
    assert.equal(readPreparation(scan.cfg, linkedWs).ctx.id, "R-0001-actor");
    assert.equal(cancelPreparedCall({ ws: linkedWs, product: scan.product, reason: "symlink cancel" }).cancelled, true);
    assert.deepEqual([existsSync(join(ws, "call.json")), existsSync(wt), existsSync(join(ws, "child-prompt.md")), recordCall(scan.cfg, ws).code], [true, false, false, EXIT.records]);
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});
