// F-0009, D-0060
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { auditAccess } from "../audit-access.mjs";
import { productCode } from "../lead-guard.mjs";
import { antigravityAppDirs, decodeToolCallArgs, extractHookDirs, geminiHome, isAntigravityHook, PRE_TOOL_USE_PASSTHROUGH, unwrapAntigravityUserText } from "../lib/antigravity.mjs";
import { antigravityTranscript, latestAntigravityUserStep } from "../lib/antigravity-words.mjs";
import { ANTIGRAVITY_TEMPLATE, HooksError, renderAntigravityHooks } from "../lib/hooks.mjs";
import { claudeSessionWords, claudeSlug, codexSessionWords, committedWords, pendingOwnerPrompts, transcriptWordsReport } from "../lib/owner-words.mjs";
import { cleanEnv, git, loopProduct, ownerStore, repo, runNode, scripts, temp, writeJsonl } from "./helpers.mjs";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
const wrapEnvelope = (body, { metadata = true, settings = false } = {}) => [
  `<USER_REQUEST>\n${body}\n</USER_REQUEST>`,
  metadata ? "<ADDITIONAL_METADATA>\nlocal time: 2026-11-23\n</ADDITIONAL_METADATA>" : null,
  settings ? "<USER_SETTINGS_CHANGE>\nModel Selection changed\n</USER_SETTINGS_CHANGE>" : null,
].filter(Boolean).join("\n");

const userStep = (step_index, content, extra = {}) => ({ step_index, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-23T01:00:00Z", content, ...extra });
const agEnv = (appDir, extra = {}) => cleanEnv({ ANTIGRAVITY_APP_DATA_DIR: appDir, GEMINI_HOME: temp("g-"), CLAUDE_CONFIG_DIR: temp("c-"), CODEX_HOME: temp("x-"), ...extra });
const captureAg = (records, project, payload, env) => runNode("owner-words.mjs", ["capture", "--harness", "antigravity", "--records", records, "--project", project], { input: JSON.stringify(payload), env });
const syncWords = (records, project, env) => runNode("owner-words.mjs", ["sync", "--records", records, "--project", project], { env });
const startHook = (extraArgs, payload, env, cwd) => runNode("self-loop.mjs", ["start", "--hook", "antigravity", ...extraArgs], { input: JSON.stringify(payload), env, ...(cwd ? { cwd } : {}) });
const preInv = (conversationId, cwd, transcriptPath, lastUserInput, extra = {}) => ({ hookEventName: "PreInvocation", conversationId, cwd, lastUserInput, transcriptPath, ...extra });
const injectedMsg = res => JSON.parse(res.stdout).injectSteps[0].systemMessage.systemMessage;
const assertEmpty = res => assert.deepEqual(JSON.parse(res.stdout), {});
const assertPending = res => assert.match(injectedMsg(res), /pending transcript confirmation/);

function createSummaryDb(appDir, entries) {
  mkdirSync(appDir, { recursive: true });
  const dbPath = join(appDir, "conversation_summaries.db"), db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, status TEXT, parent_conversation_id TEXT DEFAULT '', nesting_depth INTEGER DEFAULT 0, killed INTEGER DEFAULT 0, not_fully_idle INTEGER DEFAULT 0)");
  const insert = db.prepare("INSERT OR REPLACE INTO conversation_summaries (conversation_id, workspace_uris, status, parent_conversation_id, nesting_depth, killed, not_fully_idle) VALUES (?, ?, ?, ?, ?, ?, ?)");
  for (const e of entries) insert.run(e.id, JSON.stringify((e.workspaces ?? []).map(w => pathToFileURL(w).href)), e.status ?? "CASCADE_RUN_STATUS_IDLE", e.parent ?? "", e.depth ?? 0, e.killed ?? 0, e.notFullyIdle ?? 0);
  db.close();
  return dbPath;
}
function writeAgConversation(appDir, id, rows, { full = true, compact = false } = {}) {
  const logs = join(appDir, "brain", id, ".system_generated", "logs");
  let file = null;
  if (full) file = writeJsonl(join(logs, "transcript_full.jsonl"), rows);
  if (compact) file = writeJsonl(join(logs, "transcript.jsonl"), rows);
  return file;
}

test("AG-GUARD-01 & 02 (R4, R5, D-0060): Antigravity tool spellings, passthrough, malformed JSON, timeout deny, and crash passthrough", () => {
  const product = repo({ "src/a.js": "x\n", "docs/GUIDE.md": "g\n" }), workspaces = temp("ag-wt-"), wt = join(workspaces, "0001-actor", "wt");
  writeFileSync(join(product, ".git", "info", "exclude"), "/.agents/hooks.json\n");
  mkdirSync(dirname(wt), { recursive: true }); git(product, "worktree", "add", "-q", "--detach", wt);
  const preTool = (name, args, extra = {}) => ({ hookEventName: "PreToolUse", conversationId: "c1", cwd: product, toolCall: { name, args }, ...extra });
  const runGuard = (payload, extraOpts = {}) => runNode("lead-guard.mjs", ["--harness", "antigravity", "--product", product, "--workspaces", workspaces], {
    input: typeof payload === "string" ? payload : JSON.stringify(payload), cwd: temp("hook-dir-"), ...extraOpts,
  });

  for (const [name, args] of [
    ["write_file", { Path: "docs/GUIDE.md" }], ["write_file", { Path: join(workspaces, "tasks/R-0001-actor.md") }],
    ["write_file", { Path: "src/a.js" }], ["edit_file", { Path: "src/a.js" }], ["write_to_file", { TargetFile: "src/new.js" }],
    ["replace_file_content", { AbsolutePath: join(product, "src/a.js") }], ["write_file", { Path: join(wt, "src/a.js") }],
    ["run_command", { CommandLine: "git push origin loop/v1" }], ["shell_exec", { command: "git push origin main" }],
  ]) {
    const res = runGuard(preTool(name, args)), out = JSON.parse(res.stdout);
    assert.deepEqual([res.status, out.decision], [0, "deny"], name); assert.match(out.reason, /^lead-guard:/, name);
  }

  assert.equal(PRE_TOOL_USE_PASSTHROUGH, "");
  for (const payload of [
    { hookEventName: "PreToolUse", conversationId: "c1", workspacePaths: [product], toolCall: { name: "write_file", args: { Path: "VERSION" } } },
    preTool("edit_file", { Path: ".agents/hooks.json" }), preTool("write_file", { Path: join(temp("ag-diff-"), "patch.diff") }),
    preTool("run_command", { CommandLine: "node scripts/gated-push.mjs --repo ." }), preTool("read_file", { Path: "src/a.js" }),
    preTool("mcp_paseo_list_agents", {}),
  ]) {
    const res = runGuard(payload);
    assert.deepEqual([res.status, res.stdout], [0, PRE_TOOL_USE_PASSTHROUGH]); assert.doesNotMatch(res.stdout, /"decision"\s*:\s*"allow"/);
  }

  const malformed = runGuard("{bad json"), malOut = JSON.parse(malformed.stdout), crash = runNode("lead-guard.mjs", ["--harness", "antigravity"], { input: "{}" });
  assert.deepEqual([malformed.status, malOut.decision, crash.status, crash.stdout], [0, "deny", 0, PRE_TOOL_USE_PASSTHROUGH]);
  assert.match(malOut.reason, /malformed hook JSON/); assert.match(malformed.stderr, /lead-guard:/); assert.match(crash.stderr, /lead-guard:/);

  const slowBin = temp("slow-git-"); writeFileSync(join(slowBin, "git"), "#!/bin/sh\nsleep 5\n", { mode: 0o755 });
  const slowEnv = { ...process.env, PATH: `${slowBin}:${process.env.PATH}` }, origPath = process.env.PATH;
  process.env.PATH = slowEnv.PATH;
  try { assert.equal(productCode(product, "src/a.js", { timeoutMs: 80 }), "git timed out resolving src/a.js"); } finally { process.env.PATH = origPath; }
  const timedOut = runGuard(preTool("edit_file", { Path: "src/a.js" }), { env: slowEnv }), toJson = JSON.parse(timedOut.stdout);
  assert.deepEqual([timedOut.status, toJson.decision], [0, "deny"]); assert.match(toJson.reason, /timed out/); assert.match(toJson.reason, /src\/a\.js/);
});

test("AG-HOOK-LIFE-01: 0-based PreInvocation fast path, SessionStart empty-cwd, child skip, Stop guards & counter key", () => {
  const project = temp("ag-proj-"), records = repo({ "README.md": "# records\n" }), appDir = temp("ag-app-");
  const convId = "conv-lead-1", ownerMsg = "请确保 Antigravity 适配器全链路稳定。";
  const transcript = writeAgConversation(appDir, convId, [userStep(0, wrapEnvelope(ownerMsg))]);
  const env = cleanEnv({ TMPDIR: join(records, ".git") }), cap = p => captureAg(records, project, p, env);

  assertEmpty(cap(preInv(convId, project, transcript, ownerMsg, { invocationNum: 0, initialNumSteps: 1 })));
  const commitsAfter0 = git(records, "rev-list", "--count", "HEAD");
  assert.equal(committedWords(records).length, 1);
  for (const [invocationNum, initialNumSteps] of [[1, 6], [2, 8]]) assertEmpty(cap(preInv(convId, project, transcript, ownerMsg, { invocationNum, initialNumSteps })));
  assert.equal(git(records, "rev-list", "--count", "HEAD"), commitsAfter0);

  const pendingConv = "conv-pending-0based", pendingFile = join(appDir, "brain", pendingConv, ".system_generated", "logs", "transcript_full.jsonl");
  assertPending(cap(preInv(pendingConv, project, pendingFile, "flush later", { invocationNum: 0, initialNumSteps: 1 })));
  assert.equal(pendingOwnerPrompts(records, pendingConv).length, 1);
  assertEmpty(cap(preInv(pendingConv, project, pendingFile, "flush later", { invocationNum: 1, initialNumSteps: 6 })));
  assert.equal(pendingOwnerPrompts(records, pendingConv).length, 1);
  writeAgConversation(appDir, pendingConv, [userStep(0, wrapEnvelope("flush later"), { created_at: new Date().toISOString() })]);
  assertEmpty(cap(preInv(pendingConv, project, pendingFile, "flush later", { invocationNum: 2, initialNumSteps: 8 })));
  assert.equal(pendingOwnerPrompts(records, pendingConv).length, 0);

  assertEmpty(startHook([], { hookEventName: "SessionStart", conversationId: convId }, env, project));
  const childId = "conv-child-1", childFile = writeAgConversation(appDir, childId, [userStep(0, wrapEnvelope("Act as the actor sub-agent for this task.\n\nself-loop call R-0001-actor"))]);
  assertEmpty(startHook([], { hookEventName: "SessionStart", conversationId: childId, cwd: project, transcriptPath: childFile }, env));
  assertEmpty(cap(preInv(childId, project, childFile, wrapEnvelope("follow-up"), { invocationNum: 0, initialNumSteps: 1 })));
  assert.equal(committedWords(records).length, 2);

  const runStop = extra => runNode("word-gate.mjs", ["--harness", "antigravity", "--records", records, "--project", project, "--max-blocks", "2"], {
    input: JSON.stringify({ hookEventName: "Stop", conversationId: convId, cwd: project, transcriptPath: transcript, terminationReason: "NO_TOOL_CALL", ...extra }), env,
  });
  for (const extra of [{ fullyIdle: false }, { continuationActive: true }, { terminationReason: "USER_CANCELED" }, { terminationReason: "ERROR" }, { conversationId: childId, transcriptPath: childFile }]) assertEmpty(runStop(extra));
  const stopJson = JSON.parse(runStop({ fullyIdle: true, continuationActive: false }).stdout), gateDir = join(records, ".git", "self-loop-word-gate");
  assert.deepEqual([stopJson.decision, readdirSync(gateDir).includes(`${convId}.json`), existsSync(join(gateDir, "undefined.json"))], ["continue", true, false]);
  assert.match(stopJson.reason, /W-[0-9a-f]{10}/);
});

test("AG-WORD-01 & 02: tail-anchored unwrap preserves quoted tags, fails closed, and DELEGATED_NOTICE yields 0 words across harnesses", () => {
  for (const body of [
    "  Preserve leading & trailing spaces  ", "Quote <ADDITIONAL_METADATA>x</ADDITIONAL_METADATA> in body", "Quote <USER_SETTINGS_CHANGE>m</USER_SETTINGS_CHANGE> in body",
    "Quote <runtime_info>r</runtime_info> in body", "Quote <user_request>inner</user_request> and </user_request>", "Quote </USER_REQUEST> in body",
  ]) {
    assert.equal(unwrapAntigravityUserText(wrapEnvelope(body, { metadata: true, settings: true })), body);
    assert.equal(unwrapAntigravityUserText(wrapEnvelope(body, { metadata: true, settings: false })), body);
  }
  assert.equal(unwrapAntigravityUserText("<USER_REQUEST>\nmissing close tag"), null);

  const dir = temp("ag-notices-"), project = "/work/example-app";
  const allMsgs = [
    "Real owner request",
    "Delegated task node:delegated-task:abc (Review) in child thread thread:delegated-task:abc [completed]:\ndone",
    "Delegated task node:delegated-task:def (Actor) in child thread thread:delegated-task:def [completed]. Use task_status with taskId to read result.",
    "Delegated task thread:delegated-task:ghi [failed]. Use task_status to inspect.",
    "Delegated task node:delegated-task:jkl [cancelled]. Use task_status.", "Delegated task node:delegated-task:mno [interrupted]. Use task_status.",
  ];
  const agFile = writeAgConversation(dir, "conv-notices", allMsgs.map((m, i) => userStep(i, wrapEnvelope(m))));
  const claudeFile = writeJsonl(join(dir, "claude.jsonl"), allMsgs.map(content => ({ type: "user", cwd: project, sessionId: "c1", timestamp: "2026-11-23T01:00:00Z", message: { role: "user", content } })));
  const codexFile = writeJsonl(join(dir, "codex.jsonl"), [
    { type: "session_meta", payload: { id: "x1", cwd: project } },
    ...allMsgs.map(text => ({ type: "response_item", timestamp: "2026-11-23T01:00:00Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } })),
  ]);
  for (const words of [antigravityTranscript(agFile, [project], "conv-notices").words, claudeSessionWords(claudeFile, [project]), codexSessionWords(codexFile, [project])])
    assert.deepEqual(words.map(w => w.text), ["Real owner request"]);
});

test("AG-WORD-03 & 05 (N6, N1): compact middle-truncation pending/reconcile and distinct step-N IDs", () => {
  const project = temp("ag-trunc-proj-"), records = repo({ "README.md": "# records\n" }), appDir = temp("ag-trunc-app-");
  const convId = "conv-trunc", fullText = "Alpha section with constraints and Omega conclusion.", ts = "2026-11-23T02:00:00Z", env = agEnv(appDir);
  createSummaryDb(appDir, [{ id: convId, workspaces: [project] }]);
  const compactFile = writeAgConversation(appDir, convId, [userStep(0, wrapEnvelope("Alpha...Omega."), { created_at: ts, truncated_fields: ["content"] })], { full: false, compact: true });

  assertPending(captureAg(records, project, preInv(convId, project, compactFile, wrapEnvelope(fullText), { invocationNum: 0, initialNumSteps: 1 }), env));
  assert.deepEqual([committedWords(records), pendingOwnerPrompts(records, convId).length], [[], 1]);
  const syncCompact = syncWords(records, project, env);
  assert.deepEqual([syncCompact.status, JSON.parse(syncCompact.stdout).antigravity.skipped, committedWords(records)], [1, 1, []]);
  writeAgConversation(appDir, convId, [userStep(0, wrapEnvelope(fullText), { created_at: ts })], { full: true });
  const syncFull = syncWords(records, project, env);
  assert.deepEqual([syncFull.status, JSON.parse(syncFull.stdout).pending, committedWords(records).map(w => [w.source, w.event, w.text])], [0, [], [["antigravity", "step-0", fullText]]]);

  const repProj = temp("ag-rep-proj-"), repRec = repo({ "README.md": "# records\n" }), repApp = temp("ag-rep-app-"), repConv = "conv-repeat", repEnv = agEnv(repApp);
  createSummaryDb(repApp, [{ id: repConv, workspaces: [repProj] }]);
  const rows = [
    userStep(0, wrapEnvelope("继续"), { created_at: "2026-11-23T03:00:00Z" }),
    userStep(10, wrapEnvelope("not-echo"), { created_at: "2026-11-23T03:00:22Z" }),
    userStep(12, wrapEnvelope("继续"), { created_at: "2026-11-23T03:01:00Z" }),
  ];
  const file = writeAgConversation(repApp, repConv, [rows[0]]), capRep = (invocationNum, initialNumSteps) => captureAg(repRec, repProj, preInv(repConv, repProj, file, "继续", { invocationNum, initialNumSteps }), repEnv);
  assertEmpty(capRep(0, 1)); assertEmpty(capRep(0, 13));
  const nowMs = Math.floor(Date.now() / 1_000) * 1_000, freshRow0 = userStep(0, wrapEnvelope("继续"), { created_at: new Date(nowMs - 1_000).toISOString() });
  writeAgConversation(repApp, repConv, [freshRow0]);
  assertEmpty(capRep(1, 13));
  assert.deepEqual([committedWords(repRec).map(w => w.event), pendingOwnerPrompts(repRec, repConv).length], [["step-0"], 0]);

  writeAgConversation(repApp, repConv, [freshRow0, rows[1], userStep(12, wrapEnvelope("继续"), { created_at: new Date(nowMs).toISOString() })]);
  assert.deepEqual([syncWords(repRec, repProj, repEnv).status, pendingOwnerPrompts(repRec, repConv).length], [0, 0]);
  const words = committedWords(repRec);
  assert.deepEqual(words.map(w => [w.event, w.text]), [["step-0", "继续"], ["step-10", "not-echo"], ["step-12", "继续"]]);
  assert.notEqual(words[0].id, words[2].id);
});

test("AG-WORD-04 (A10, R8): DB failures, missing row, sqlite unavailable, and broken step-0 isolate Claude/Codex and exit 1", () => {
  const project = temp("ag-iso-proj-"), claudeHome = temp("ag-iso-claude-"), codexHome = temp("ag-iso-codex-");
  writeJsonl(join(claudeHome, "projects", claudeSlug(project), "s1.jsonl"), [{ type: "user", cwd: project, sessionId: "s1", timestamp: "2026-11-23T01:00:00Z", promptId: "p1", message: { role: "user", content: "claude survives" } }]);
  writeJsonl(join(codexHome, "archived_sessions", "r1.jsonl"), [
    { type: "session_meta", payload: { id: "x1", cwd: project } },
    { type: "response_item", timestamp: "2026-11-23T01:00:01Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "codex survives" }] } },
  ]);

  const assertIsoSync = (appDir, reasonRe) => {
    const records = repo({ "README.md": "# records\n" }), res = syncWords(records, project, agEnv(appDir, { CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome })), json = JSON.parse(res.stdout);
    assert.equal(res.status, 1);
    if (reasonRe) assert.match(json.antigravity.reason, reasonRe); else assert.equal(json.antigravity.skipped, 1);
    assert.deepEqual(committedWords(records).map(w => w.text), ["claude survives", "codex survives"]);
  };
  const seedIso = (prefix, id, rows, dbEntries) => {
    const d = temp(prefix), dbPath = dbEntries ? createSummaryDb(d, dbEntries) : null;
    writeAgConversation(d, id, rows);
    return { d, dbPath };
  };
  assertIsoSync(seedIso("ag-missing-db-", "c-missing", [userStep(0, wrapEnvelope("hi"))], null).d, /missing/);
  const { d: missingRow } = seedIso("ag-missing-row-", "c-orphan", [userStep(0, wrapEnvelope("hi"))], [{ id: "other", workspaces: [project] }]);
  assertIsoSync(missingRow, /missing conversation_summaries\.db row/);
  assertIsoSync(seedIso("ag-broken-step0-", "c-broken", [userStep(0, "<USER_REQUEST>\nunclosed"), userStep(2, wrapEnvelope("later"))], [{ id: "c-broken", workspaces: [project] }]).d, /unparseable first prompt/);

  const { d: lockedDir, dbPath: lockedDbPath } = seedIso("ag-locked-", "c-locked", [userStep(0, wrapEnvelope("hi"))], [{ id: "c-locked", workspaces: [project] }]);
  const locker = new DatabaseSync(lockedDbPath); locker.exec("BEGIN EXCLUSIVE");
  try {
    const rep = transcriptWordsReport([project], { claudeHome, codexHome, env: cleanEnv({ ANTIGRAVITY_APP_DATA_DIR: lockedDir, GEMINI_HOME: temp("g-") }) });
    assert.deepEqual([rep.antigravity.skipped, rep.words.map(w => w.text)], [1, ["claude survives", "codex survives"]]); assert.match(rep.antigravity.reason, /locked|busy/i);
  } finally { locker.exec("ROLLBACK"); locker.close(); }

  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    const { d: roDir, dbPath: roDbPath } = seedIso("ag-ro-", "c-ro", [userStep(0, wrapEnvelope("hi"))], [{ id: "c-ro", workspaces: [project] }]);
    const w = new DatabaseSync(roDbPath); w.exec("PRAGMA journal_mode=WAL"); w.close();
    chmodSync(roDir, 0o555);
    try { assertIsoSync(roDir, null); } finally { chmodSync(roDir, 0o755); }
  }
  const sq = transcriptWordsReport([project], {
    claudeHome, codexHome, env: cleanEnv({ ANTIGRAVITY_APP_DATA_DIR: missingRow, GEMINI_HOME: temp("g-") }),
    sqliteLoader: () => { throw new Error("ERR_UNKNOWN_BUILTIN_MODULE"); },
  });
  assert.deepEqual([sq.antigravity.skipped, sq.words.map(w => w.text)], [1, ["claude survives", "codex survives"]]); assert.match(sq.antigravity.reason, /node:sqlite unavailable/);
});

test("AG-AUDIT-01..05 (A5, A6, A7, R6): compact decode, delegation/Paseo MCP denial, path screening, strict GENERIC pairing, CANCELED/RUNNING", () => {
  const ws = temp("ag-audit-ws-"), sealed = temp("ag-audit-sealed-"), sealedFile = join(sealed, "case.mjs");
  const audit = (evs, forbidden = [sealed]) => auditAccess([ws], evs.map(event => ({ id: "r", event })), { tools: null, forbidden, cwd: ws });
  const pr = (tool_calls, extra = {}) => ({ type: "PLANNER_RESPONSE", status: "DONE", ...extra, ...(tool_calls ? { tool_calls } : {}) });
  const turn = (tool_calls, genericStatus = "DONE", extra = {}) => [pr(tool_calls, extra), { type: "GENERIC", status: genericStatus }, pr()];

  const compactAudit = audit(turn([{ name: "read_file", args: { Path: JSON.stringify(sealedFile) } }], "DONE", { truncated_fields: ["tool_calls"] }));
  assert.deepEqual([compactAudit.violations.length, compactAudit.violations[0].path, compactAudit.flags.some(f => f.path === "(insufficient evidence)")], [1, sealedFile, true]);

  for (const name of [
    "invoke_subagent", "run_workflow", "define_subagent", "swarm", "send_message", "browser_subagent",
    "create_agent", "mcp_paseo_create_agent", "mcp_paseo_send_agent_prompt", "mcp_paseo_list_agents", "mcp__paseo__create_agent",
  ]) assert.ok(audit(turn([{ name, args: {} }])).violations.some(v => v.tool === name), name);

  assert.deepEqual(audit([
    pr([{ name: "custom_preview", args: { path: join(ws, "ok.html") } }, { name: "read_file", args: { Path: join(ws, "ok.html") } }]),
    { type: "GENERIC", status: "DONE" }, { type: "GENERIC", status: "DONE" }, pr(),
  ]).violations, []);

  for (const [name, args] of [
    ["html_preview", { path: join(sealed, "x.html") }],
    ["html_preview", { html: `<iframe src="${pathToFileURL(sealedFile).href}"></iframe>` }],
    ["html_preview", { html: `<style>body{background:url(${pathToFileURL(sealedFile).href});}</style>` }],
    ["preview_act", { paths: [join(sealed, "a")] }], ["project_create", { workspaceRoot: sealed }],
    ["custom_read", { url: pathToFileURL(sealedFile).href }],
    ["custom_read", { payload: { resources: [{ uri: pathToFileURL(sealedFile).href }] } }],
  ]) assert.ok(audit(turn([{ name, args }])).violations.some(v => v.path.includes(sealed)), name);

  const parenSealed = join(temp("ag-audit-paren-"), "sealed(cases)"), parenFile = join(parenSealed, "case.mjs");
  for (const html of [`<iframe src="${pathToFileURL(parenFile).href}"></iframe>`, `<style>div{background:url(${pathToFileURL(parenFile).href});}</style>`])
    assert.ok(audit(turn([{ name: "html_preview", args: { html } }]), [parenSealed]).violations.some(v => v.path === parenFile));
  assert.deepEqual(audit(turn([{ name: "html_preview", args: { html: '<div class="ok"><a href="https://example.com">safe</a></div>' } }])).violations, []);

  for (const args of [{ path: '"/sealed/long\n<truncated 123 bytes>' }, { html: '"<iframe src=\\"file:///sealed/case.mjs\n<truncated 123 bytes>' }]) {
    const a = audit(turn([{ name: "html_preview", args }], "DONE", { truncated_fields: ["tool_calls"] }));
    assert.deepEqual([a.violations.length, a.violations[0].tool, a.flags.some(f => f.path === "(insufficient evidence)")], [1, "html_preview", true]);
  }

  const shifted = audit([pr([{ name: "ask_question", args: {} }, { name: "read_file", args: { Path: sealedFile } }, { name: "read_file", args: { Path: join(ws, "ok.txt") } }]), { type: "GENERIC", status: "DONE" }, { type: "GENERIC", status: "ERROR" }, pr()]);
  const denied = audit(turn([{ name: "read_file", args: { Path: sealedFile } }], "ERROR"));
  const tailDenied = audit([pr([{ name: "read_file", args: { Path: sealedFile } }]), { type: "GENERIC", status: "ERROR" }]);
  assert.deepEqual([shifted.violations.length, shifted.denied.length, shifted.flags.some(f => f.path === "(insufficient evidence)")], [1, 0, true]);
  assert.deepEqual([denied.violations.length, denied.denied.length, tailDenied.violations.length, tailDenied.denied.length, tailDenied.flags.some(f => f.path === "(insufficient evidence)")], [0, 1, 1, 0, true]);
  for (const status of ["CANCELED", "RUNNING"]) {
    const a = audit(turn([{ name: "read_file", args: { Path: sealedFile } }], status));
    assert.deepEqual([a.violations.length, a.denied.length], [1, 0], status);
  }
});

test("R7, B5, decodeToolCallArgs, extractHookDirs, and --owner-store multi-product hooks", () => {
  const fakeHome = temp("r7-home-"), expected = join(fakeHome, ".gemini"), appDir = join(expected, "antigravity-acp");
  const env0 = { HOME: fakeHome, GEMINI_HOME: "", ANTIGRAVITY_APP_DATA_DIR: "" };
  mkdirSync(join(appDir, "brain"), { recursive: true });
  assert.deepEqual([geminiHome(env0), antigravityAppDirs({ env: env0 })], [expected, [appDir]]);

  const customTpl = join(temp("b5-tpl-"), "hooks.json"), tpl = JSON.parse(readFileSync(ANTIGRAVITY_TEMPLATE, "utf8"));
  tpl["self-loop"].SessionStart[0].timeout = 22; tpl["self-loop"].SessionStart[0].command += " --hours 6";
  writeFileSync(customTpl, JSON.stringify(tpl, null, 2));
  const dirSp = join(temp("b5 space's-"), "prod"), rendered = renderAntigravityHooks({
    cfg: { product: dirSp, records: join(dirSp, "rec"), workDir: join(dirSp, "work") }, scriptsDir: join(dirSp, "scripts"), templatePath: customTpl,
  });
  assert.equal(rendered["self-loop"].SessionStart[0].timeout, 22);
  assert.match(rendered["self-loop"].SessionStart[0].command, /--hours 6$/);
  assert.match(rendered["self-loop"].PreToolUse[0].hooks[0].command, /b5 space'\\''s-|b5 space'"'"'s-/);

  for (const [input, exp] of [
    [undefined, { ok: true, present: false, args: {}, error: null }], [{ name: "preview_status" }, { ok: true, present: false, args: {}, error: null }],
    [{ name: "write_file", argumentsJson: '{"Path":"src/a.js"}' }, { ok: true, present: true, args: { Path: "src/a.js" }, error: null }],
    [{ name: "write_file", args: {}, argumentsJson: '{"Path":"src/a.js"}' }, { ok: true, present: true, args: { Path: "src/a.js" }, error: null }],
    [{ name: "write_file", args: { Path: "a" }, arguments: '{"Path":"a"}' }, { ok: true, present: true, args: { Path: "a" }, error: null }],
  ]) assert.deepEqual(decodeToolCallArgs(input), exp);
  assert.equal(decodeToolCallArgs({ name: "write_file", args: { Path: "a" }, argumentsJson: '{"Path":"b"}' }).ok, false);
  for (const bad of [null, "bad", []]) assert.equal(decodeToolCallArgs(bad).ok, false);
  for (const bad of ["", "{bad", "null", "[]", "123", '"s"', null, []]) assert.equal(decodeToolCallArgs({ name: "read_file", argumentsJson: bad }).ok, false, JSON.stringify(bad));
  const p = temp("ag-uri-");
  assert.deepEqual([isAntigravityHook({ toolCall: null }), isAntigravityHook({ toolCall: "bad" }), extractHookDirs({ cwd: p, workspacePaths: [pathToFileURL(p).href, "/tmp/other"] })], [true, true, [p, "/tmp/other"]]);

  const a = loopProduct(), b = loopProduct(), bWt = temp("ag-ss-b-wt-");
  git(b.product, "worktree", "add", "-q", "--detach", bWt);
  const store = ownerStore([{ name: "alpha", records: a.records }, { name: "beta", records: b.records }]);
  const mp = renderAntigravityHooks({ ownerStore: store, scriptsDir: scripts })["self-loop"];
  for (const cmd of [mp.SessionStart[0].command, mp.PreInvocation[0].command, mp.PreToolUse[0].hooks[0].command, mp.Stop[0].command]) assert.match(cmd, /--owner-store/);
  const hybrid = renderAntigravityHooks({ cfg: { product: a.product, records: a.records, workDir: join(a.dir, "work") }, ownerStore: store, scriptsDir: scripts })["self-loop"];
  assert.match(hybrid.SessionStart[0].command, /--owner-store/); assert.match(hybrid.PreToolUse[0].hooks[0].command, /--product/);
  assert.throws(() => renderAntigravityHooks({ ownerStore: temp("broken-store-"), scriptsDir: scripts }), HooksError);

  const env = cleanEnv({ GEMINI_HOME: temp("ag-ss-g-") });
  for (const [args, payload, re] of [
    [["--owner-store", ""], { hookEventName: "SessionStart", conversationId: "s-empty", cwd: a.product }, /--owner-store requires/],
    [["--config", join(a.records, "loop.json")], { hookEventName: "SessionStart", conversationId: "s-cfg", cwd: temp("ag-ss-unreg-") }, /Phase v1 · loop\/v1/],
    [["--owner-store", store], { hookEventName: "SessionStart", conversationId: "s-wt", workspacePaths: [pathToFileURL(bWt).href] }, /This session: beta · /],
  ]) { const res = startHook(args, payload, env); assert.equal(res.status, 0); assert.match(injectedMsg(res), re); }
});

test("F-0015 (AG-WORD-06): PreInvocation deduplicates repeated steps against active pending only without breaking distinct turns", () => {
  const project = temp("ag-dedup-proj-"), records = repo({ "README.md": "# records\n" }), appDir = temp("ag-dedup-app-");
  const env = cleanEnv({ ANTIGRAVITY_APP_DATA_DIR: appDir, GEMINI_HOME: temp("g-") }), cap = p => captureAg(records, project, p, env);
  const convCompact = "conv-dedup-compact", longPrompt = "Implement full production hardening across all five operational dimensions.";
  const compactFile = writeAgConversation(appDir, convCompact, [userStep(0, wrapEnvelope("Implement...dimensions."), { truncated_fields: ["content"] })], { full: false, compact: true });
  assert.deepEqual([latestAntigravityUserStep(compactFile), latestAntigravityUserStep(join(appDir, "missing.jsonl"))], [0, null]);

  assertPending(cap(preInv(convCompact, project, compactFile, wrapEnvelope(longPrompt), { initialNumSteps: 1 })));
  assert.equal(pendingOwnerPrompts(records, convCompact).length, 1);
  for (const initialNumSteps of [5, 9, 14]) {
    assertEmpty(cap(preInv(convCompact, project, compactFile, wrapEnvelope(longPrompt), { initialNumSteps })));
    assert.equal(pendingOwnerPrompts(records, convCompact).length, 1);
  }
  writeAgConversation(appDir, convCompact, [userStep(0, wrapEnvelope("Implement...dimensions."), { truncated_fields: ["content"] }), userStep(15, wrapEnvelope("Implement...dimensions."), { truncated_fields: ["content"] })], { full: false, compact: true });
  assert.equal(latestAntigravityUserStep(compactFile), 15);
  assertPending(cap(preInv(convCompact, project, compactFile, wrapEnvelope(longPrompt), { initialNumSteps: 16 })));
  assert.equal(pendingOwnerPrompts(records, convCompact).length, 2);

  const convMissing = "conv-dedup-missing", missingFile = join(appDir, "brain", convMissing, ".system_generated", "logs", "transcript_full.jsonl");
  assertPending(cap(preInv(convMissing, project, missingFile, "pending while missing", { initialNumSteps: 1 })));
  assertEmpty(cap(preInv(convMissing, project, missingFile, "pending while missing", { initialNumSteps: 7 })));
  assert.equal(pendingOwnerPrompts(records, convMissing).length, 1);
});
