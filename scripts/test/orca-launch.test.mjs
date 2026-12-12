// F-0024, F-0025, P-0028, P-0029, D-0060, D-0068, R-0067-judge-frame-orca, design/orca-launch.md#module-map
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { cancelCall, EXIT, launchCall, readPrepared, recordCall } from "../call.mjs";
import { antigravityAppDirs, antigravityConversationsSince, orcaSessionDirOf } from "../lib/antigravity.mjs";
import { handoffsAttestTree } from "../lib/handoff.mjs";
import { initLoop } from "../lib/init.mjs";
import { launchClaimFile, launchReceiptFile, orcaChatCorrelated, parseOrcaLaunchReceipt, readAttestedVisibility, scopeDigest, settleOrcaVisibility, verifyOrcaVisibility, visibilityReceiptFile, writeAttestedVisibility } from "../lib/orca-launch.mjs";
import { holdCancelClaim, isPreparedRunner, PREPARED_RUNNERS, runnerArgv } from "../lib/paseo.mjs";
import { preparationFile, preparationScope } from "../lib/paseo-child.mjs";
import { git, mkTmp, repo, setup } from "./helpers.mjs";

const VERSION = "1.4.304";
const WORKSPACE = "66666666-6666-4666-8666-666666666666::/fixture/registered-workspace";
const PREAMBLE = ["You are working inside Orca, a multi-agent IDE. You are a dispatched worker.",
  "Coordinator session ID: structured-agent-session-11111111-1111-4111-8111-111111111111",
  "Task ID: task_222222222222", "=== CLI COMMANDS ===", "---", "=== TASK ===", ""].join("\n");
const WORKER = { dispatchId: "ctx_333333333333", taskId: "task_222222222222", runId: "run_444444444444", mode: "terminal",
  terminal: "term_55555555-5555-4555-8555-555555555555", workspace: WORKSPACE };
const CHAT = { outcome: { kind: "structured", sessionId: "77777777-7777-4777-8777-777777777777", handle: "structured-agent-session-77",
  tabId: "structured-agent-session-77" }, worktreeId: WORKSPACE, prompt: { delivery: "submit", outcome: "journaled", messageId: "m-8888" },
operationId: "op-9999" };
const put = (root, rel, text) => { const abs = join(root, rel); mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, text); return abs; };
const readJson = file => JSON.parse(readFileSync(file, "utf8"));
const orcaEnv = { ORCA_APP_VERSION: VERSION, PATH: process.env.PATH };
for (const key of Object.keys(process.env)) if (/^(?:ORCA_|ANTIGRAVITY_)|^GEMINI_HOME$/.test(key)) delete process.env[key];

function withEnv(overrides, fn) {
  const saved = Object.fromEntries(Object.keys(overrides).map(k => [k, process.env[k]]));
  for (const [k, v] of Object.entries(overrides)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  try { return fn(); } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

function fakeExec(reply) {
  const calls = [];
  const execFile = (file, args, options) => { calls.push({ file, args, cwd: options.cwd }); return JSON.stringify({ ok: true, result: reply(args) }); };
  return { calls, execFile };
}

function fakeOrcaCli(t, agent) {
  const dir = mkTmp("orca-cli-", t), trace = join(dir, "trace.jsonl"), state = join(dir, "replies.json");
  const replies = {
    "worker-show": { ...WORKER, state: "completed" },
    show: { orcaSessionId: CHAT.outcome.sessionId, agent, kind: "chat", worktreeId: WORKSPACE, state: "done" },
    list: [],
  };
  writeFileSync(state, JSON.stringify(replies));
  const bin = put(dir, "orca", `#!${process.execPath}
const fs = require("node:fs"), argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ argv, cwd: process.cwd() }) + "\\n");
const reply = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, "utf8"))[argv[1]];
console.log(JSON.stringify(reply ? { ok: true, result: reply } : { ok: false, error: { code: "unexpected", message: argv.join(" ") } }));
if (!reply) process.exitCode = 1;
`);
  chmodSync(bin, 0o755);
  return { bin, calls: () => (existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n").map(l => JSON.parse(l)) : []),
    reply: (verb, value) => writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, "utf8")), [verb]: value })) };
}

function writeAgy(appDir, conv, prompt, { workspace = "/fixture/registered-workspace", at = new Date() } = {}) {
  const file = put(appDir, `brain/${conv}/.system_generated/logs/transcript_full.jsonl`, [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: at.toISOString(), content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: at.toISOString(), model: "fixture-model" },
  ].map(r => JSON.stringify(r)).join("\n") + "\n");
  const db = new DatabaseSync(join(appDir, "conversation_summaries.db"));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, status TEXT)");
    db.prepare("INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?)").run(conv, JSON.stringify([pathToFileURL(workspace).href]), "CASCADE_RUN_STATUS_IDLE");
  } finally { db.close(); }
  return file;
}

function writeClaude(home, sid, prompt, cwd) {
  const file = put(home, `projects/${cwd.replace(/[/.]/g, "-")}/${sid}.jsonl`, [
    { type: "user", cwd, timestamp: new Date().toISOString(), sessionId: sid, message: { role: "user", content: prompt } },
    { type: "assistant", cwd, timestamp: new Date().toISOString(), sessionId: sid, message: { model: "claude-test", stop_reason: "end_turn", content: [] } },
  ].map(r => JSON.stringify(r)).join("\n") + "\n");
  const sec = Math.ceil(Date.now() / 1000) + 1;
  utimesSync(file, sec, sec);
  return file;
}

function legacyChatReceipt(cfg, ws, cwd) {
  const snapshotPath = preparationFile(cfg, ws), sha256 = text => createHash("sha256").update(text).digest("hex");
  const { launch } = parseOrcaLaunchReceipt("chat", JSON.stringify({ ok: true, result: { ...CHAT, agent: "antigravity" } }),
    { orcaVersion: VERSION, cwd, worktree: "current", provider: "antigravity", at: new Date().toISOString() });
  const body = { version: 1, snapshotSha256: sha256(readFileSync(snapshotPath, "utf8")), scope: scopeDigest(preparationScope(cfg)), launch };
  writeFileSync(launchReceiptFile(snapshotPath), JSON.stringify({ ...body, digest: sha256(JSON.stringify(body)) }));
  writeFileSync(launchClaimFile(snapshotPath), JSON.stringify({ state: "launched", pid: process.pid, surface: "chat" }));
}

async function orcaWorld(agents) {
  const cmd = { runner: "cmd", cmd: ["true"] };
  return setup({}, { agents: { critic: cmd, actor: cmd, judge: cmd, reviewer: cmd, ...agents } });
}

test("the prepared-runner registry admits orca beside paseo and keeps runner argv validation in one place", () => {
  assert.deepEqual([PREPARED_RUNNERS, Object.isFrozen(PREPARED_RUNNERS)], [["paseo", "orca"], true]);
  assert.deepEqual(["paseo", "orca", "t3", "claude", "", null].map(isPreparedRunner), [true, true, false, false, false, false]);
  const opts = { confined: true, cwd: "/wt", addDirs: [], fileTools: ["Read"] };
  assert.equal(runnerArgv({ runner: "orca", provider: "antigravity" }, opts), null);
  for (const [agent, pattern] of [[{ runner: "orca", provider: " " }, /orca runner needs a non-empty provider/], [{ runner: "orca", provider: "x", adapter: "bogus" }, /unknown adapter/]]) {
    assert.throws(() => runnerArgv(agent, opts), error => error.code === EXIT.usage && pattern.test(error.message));
  }
  assert.deepEqual(runnerArgv({ runner: "claude" }, opts)[1].slice(0, 5), ["-p", "--restricted", "--strict-mcp-config", "--tools", "Read"]);
});

test("Orca prepare previews the launch; launch runs from the caller, mirrors the attested receipt once and fails closed on a forged mirror", async t => {
  const s = await orcaWorld({ reviewer: { runner: "orca", provider: "antigravity", model: "fixture-model" } });
  const prep = s.run("reviewer", { round: 1, step: "reviewer-diagnosis", prepare: true });
  assert.equal(prep.code, EXIT.done, prep.message);
  const { ws, launch: preview } = prep.prepared;
  assert.match(prep.message, /launch --ws/);
  assert.deepEqual({ ...preview, argv: preview.argv.slice(0, 3) }, { runner: "orca", surface: "worker", worktree: "current", cwd: process.cwd(), argv: ["orca", "orchestration", "worker-start"] });
  assert.deepEqual([preview.argv[preview.argv.indexOf("--spec-file") + 1], preview.argv.includes("--keep-open"), preview.argv.includes("--prompt")], [join(ws, "child-prompt.md"), true, false]);
  assert.equal(readPrepared(s.cfg, ws).attested, null);

  const caller = mkTmp("orca-caller-", t), exec = fakeExec(() => ({ ...WORKER, agent: "antigravity" }));
  const at = new Date("2026-12-11T10:00:00.000Z");
  const first = launchCall(s.cfg, ws, { cwd: caller, worktree: "review [A]", execFile: exec.execFile, env: orcaEnv, now: () => at });
  assert.equal(first.code, EXIT.done, first.message);
  assert.deepEqual(exec.calls.map(c => [c.cwd, c.args[0], c.args[c.args.indexOf("--worktree") + 1]]), [[caller, "orchestration", "review [A]"]]);
  const manifest = readJson(join(ws, "call.json"));
  assert.deepEqual(manifest.launch, first.launch);
  assert.deepEqual(Object.keys(manifest).at(-1), "launch");
  assert.deepEqual([manifest.launch.surface, manifest.launch.dispatchId, manifest.launch.cwd, manifest.launch.at], ["worker", WORKER.dispatchId, caller, at.toISOString()]);
  assert.deepEqual(readPrepared(s.cfg, ws).attested.launch, manifest.launch);
  assert.deepEqual(readPrepared(s.cfg, ws).binding, `${preparationFile(s.cfg, ws)}.session`);

  const again = launchCall(s.cfg, ws, { cwd: caller, execFile: exec.execFile, env: orcaEnv });
  assert.deepEqual([again.code, exec.calls.length], [EXIT.done, 1]);
  assert.match(again.message, /already launched/);

  writeFileSync(join(ws, "call.json"), `${JSON.stringify({ ...manifest, launch: { ...manifest.launch, dispatchId: "ctx_forged" } }, null, 1)}\n`);
  assert.throws(() => readPrepared(s.cfg, ws), error => error.code === EXIT.records && /not the attested Orca launch/.test(error.message));
  const record = recordCall(s.cfg, ws);
  assert.deepEqual([record.code, /attested Orca launch/.test(record.message)], [EXIT.records, true]);
  writeFileSync(join(ws, "call.json"), `${JSON.stringify({ ...manifest, task: "edited" }, null, 1)}\n`);
  assert.throws(() => readPrepared(s.cfg, ws), /not the attested Orca launch/);
  writeFileSync(join(ws, "call.json"), `${JSON.stringify(manifest, null, 1)}\n`);
  assert.equal(readPrepared(s.cfg, ws).ctx.id, "R-0001-reviewer-diagnosis");
  assert.deepEqual(readdirSync(dirname(preparationFile(s.cfg, ws))).filter(n => n.startsWith(".launched-")), [], "the verification shadow is removed");
});

test("launch refuses non-Orca preparations and confirmed no-starts leave the preparation retryable", async t => {
  const s = await orcaWorld({ reviewer: { runner: "orca", provider: "antigravity" }, critic: { runner: "paseo", provider: "codex" } });
  const paseo = s.run("critic", { round: 1, prepare: true });
  assert.equal(paseo.code, EXIT.done, paseo.message);
  assert.deepEqual([paseo.prepared.launch, paseo.prepared.target.provider, paseo.message.includes(`record --ws ${paseo.prepared.ws}`)], [undefined, "codex", true]);
  assert.equal(launchCall(s.cfg, paseo.prepared.ws, { execFile: () => assert.fail("no Orca for Paseo") }).code, EXIT.usage);

  const { ws } = s.run("reviewer", { round: 1, step: "reviewer-diagnosis", prepare: true }).prepared;
  const refusal = () => { const e = new Error("exit 1"); e.status = 1; e.stdout = JSON.stringify({ ok: false, error: { code: "selector_not_found", message: "No Orca workspace" } }); throw e; };
  const refused = launchCall(s.cfg, ws, { cwd: mkTmp("orca-caller-", t), execFile: refusal, env: orcaEnv });
  assert.equal(refused.code, EXIT.failure);
  assert.match(refused.message, /selector_not_found.*--worktree <selector>/s);
  assert.deepEqual([readJson(join(ws, "call.json")).launch, existsSync(launchClaimFile(preparationFile(s.cfg, ws)))], [undefined, false]);
});

test("cancel serializes with a live launch claim and a cancelled call cannot launch afterwards", async t => {
  const s = await orcaWorld({ reviewer: { runner: "orca", provider: "antigravity" } });
  const { ws } = s.run("reviewer", { round: 1, step: "reviewer-diagnosis", prepare: true }).prepared;
  const claim = launchClaimFile(preparationFile(s.cfg, ws));
  writeFileSync(claim, JSON.stringify({ state: "launching", pid: process.ppid }) + "\n");
  const busy = cancelCall(s.cfg, ws, { reason: "superseded" });
  assert.deepEqual([busy.code, /launch of .* is in progress/.test(busy.message)], [EXIT.gate, true]);
  writeFileSync(claim, "");
  assert.equal(cancelCall(s.cfg, ws, { reason: " " }).code, EXIT.usage);
  assert.ok(existsSync(claim), "an existing claim is never released by cancel");
  writeFileSync(claim, JSON.stringify({ state: "launching", pid: 2 ** 22 + 7 }) + "\n");
  assert.equal(cancelCall(s.cfg, ws, { reason: "superseded" }).code, EXIT.done);

  const fresh = s.run("reviewer", { round: 1, step: "reviewer-second", prepare: true }).prepared.ws;
  const freshClaim = launchClaimFile(preparationFile(s.cfg, fresh));
  assert.equal(cancelCall(s.cfg, fresh, { reason: "" }).code, EXIT.usage);
  assert.equal(existsSync(freshClaim), false, "a refused cancel releases the claim it took");
  assert.equal(cancelCall(s.cfg, fresh, { reason: "superseded" }).code, EXIT.done);
  assert.equal(readJson(freshClaim).state, "cancelled");
  const late = launchCall(s.cfg, fresh, { execFile: () => assert.fail("a cancelled call never starts"), env: orcaEnv });
  assert.match(late.message, /cancelled/);
  assert.equal(holdCancelClaim(mkTmp("no-call-", t), join(mkTmp("no-snap-", t), "x.json"))(), undefined);
});

test("Orca record needs the attested launch, Orca visibility and a unique worker-preamble linkage; then it records orca:<provider>", async t => {
  const s = await orcaWorld({ actor: { runner: "orca", provider: "claude", model: "claude-test" } });
  const prep = s.run("actor", { round: 1, prepare: true });
  assert.equal(prep.code, EXIT.done, prep.message);
  const { ws, wt, prompt } = prep.prepared;
  assert.equal(prep.prepared.launch.surface, "worker");
  const claudeHome = mkTmp("orca-claude-", t), cli = fakeOrcaCli(t, "claude");
  const env = { CLAUDE_CONFIG_DIR: claudeHome, ORCA_CLI_COMMAND: cli.bin };
  put(ws, "out/report.md", "# Actor\n\nDone.\n");
  put(wt, "src/a.js", "export const a = 2;\n");

  const unlaunched = withEnv(env, () => recordCall(s.cfg, ws));
  assert.equal(unlaunched.code, EXIT.gate);
  assert.match(unlaunched.message, /call\.mjs\b.*\blaunch --ws\b/);
  assert.deepEqual(cli.calls(), []);

  const exec = fakeExec(() => ({ ...WORKER, agent: "claude" }));
  assert.equal(launchCall(s.cfg, ws, { cwd: mkTmp("orca-caller-", t), execFile: exec.execFile, env: orcaEnv }).code, EXIT.done);
  writeClaude(claudeHome, "headless-copy", prompt, wt);
  const unlinked = withEnv(env, () => recordCall(s.cfg, ws));
  assert.equal(unlinked.code, EXIT.failure, unlinked.message);
  const snapshot = preparationFile(s.cfg, ws), seen = readAttestedVisibility(snapshot, readJson(launchReceiptFile(snapshot)).digest);
  assert.deepEqual([seen?.surface, seen?.evidence.dispatchId, existsSync(`${snapshot}.session`), existsSync(wt)], ["worker", WORKER.dispatchId, false, true]);
  assert.deepEqual(cli.calls().map(c => c.argv.slice(0, 4)), [["orchestration", "worker-show", "--dispatch", WORKER.dispatchId], ["agent", "list", "--json"]]);

  writeClaude(claudeHome, "orca-worker", PREAMBLE + prompt, wt);
  cli.reply("worker-show", undefined);
  const recorded = withEnv(env, () => recordCall(s.cfg, ws));
  assert.equal(recorded.code, EXIT.done, recorded.message);
  assert.deepEqual([recorded.handoff.agent.runner, recorded.handoff.agent.session], ["orca:claude", "orca-worker"]);
  const audit = JSON.parse(git(s.records, "show", `HEAD:${recorded.handoff.audit.file}`));
  const receipt = readJson(launchReceiptFile(preparationFile(s.cfg, ws)));
  assert.deepEqual([audit.orca.launch, audit.orca.digest, audit.orca.visibility.dispatchId, audit.orca.visibilityAt], [receipt.launch, receipt.digest, WORKER.dispatchId, seen.at]);
  const settled = readJson(join(ws, "call.json"));
  assert.deepEqual([settled.recorded, /^[0-9a-f]{64}$/.test(settled.promptSha256), existsSync(join(ws, "child-prompt.md"))], [true, true, false]);
  const tree = git(s.product, "rev-parse", `${recorded.handoff.product.commit}^{tree}`);
  assert.deepEqual([handoffsAttestTree(s.records, s.product, tree), handoffsAttestTree(s.records, s.product, "0".repeat(40))], [true, false]);
});

test("Orca record links the live 1.4.304 worker preamble task line and refuses another or decorated task ID", async t => {
  const s = await orcaWorld({ actor: { runner: "orca", provider: "claude", model: "claude-test" } });
  const { ws, wt, prompt } = s.run("actor", { round: 1, prepare: true }).prepared;
  const claudeHome = mkTmp("orca-claude-", t), cli = fakeOrcaCli(t, "claude"), env = { CLAUDE_CONFIG_DIR: claudeHome, ORCA_CLI_COMMAND: cli.bin };
  put(ws, "out/report.md", "# Actor\n\nDone.\n");
  assert.equal(launchCall(s.cfg, ws, { cwd: mkTmp("orca-caller-", t), execFile: fakeExec(() => ({ ...WORKER, agent: "claude" })).execFile, env: orcaEnv }).code, EXIT.done);
  const live = line => PREAMBLE.replace("Coordinator session ID: structured-agent-session-11111111-1111-4111-8111-111111111111",
    "Your coordinator's Orca session ID is: orca_session_id:11111111-1111-4111-8111-111111111111").replace(`Task ID: ${WORKER.taskId}`, line);
  writeClaude(claudeHome, "other-task", live("Your task ID is: task_999999999999") + prompt, wt);
  writeClaude(claudeHome, "decorated-task", live(`Your task ID is: ${WORKER.taskId} (retry)`) + prompt, wt);
  const refused = withEnv(env, () => recordCall(s.cfg, ws));
  assert.equal(refused.code, EXIT.failure, refused.message);
  writeClaude(claudeHome, "orca-live-worker", live(`Your task ID is: ${WORKER.taskId}`) + prompt, wt);
  const recorded = withEnv(env, () => recordCall(s.cfg, ws));
  assert.equal(recorded.code, EXIT.done, recorded.message);
  assert.deepEqual([recorded.handoff.agent.runner, recorded.handoff.agent.session], ["orca:claude", "orca-live-worker"]);
});

test("Orca Antigravity discovery keeps exact root, conversation and transcript triples and never reopens a stale restored root", t => {
  const home = mkTmp("orca-ag-home-", t), data = mkTmp("orca-ag-data-", t);
  const legacy = join(home, ".gemini", "antigravity-cli"), old = new Date(Date.now() - 3_600_000);
  const legacyFile = put(legacy, "brain/native-legacy/.system_generated/logs/transcript.jsonl", "{}\n");
  const session = (name, conv, age) => {
    const dir = join(data, "agy-sessions", name), file = put(dir, `brain/${conv}/.system_generated/logs/transcript_full.jsonl`, "{}\n");
    if (age) for (const p of [join(dir, "brain", conv), join(dir, "brain"), dir]) utimesSync(p, age, age);
    return { dir, file };
  };
  const fresh = session("fresh", "native-shared"), stale = session("stale", "native-shared", old);
  mkdirSync(join(data, "agy-sessions", "no-brain"), { recursive: true });
  const env = { HOME: home, ORCA_USER_DATA: data }, cutoff = Date.now() - 60_000;
  assert.deepEqual(antigravityAppDirs({ env, home }), [legacy, fresh.dir, stale.dir]);
  assert.deepEqual(antigravityAppDirs({ env, home, orcaSessions: false }), [legacy]);
  assert.deepEqual(antigravityAppDirs({ env: { ...env, ANTIGRAVITY_APP_DATA_DIR: fresh.dir }, home }), [fresh.dir, legacy, stale.dir]);
  assert.deepEqual(antigravityAppDirs({ env, home, minMtimeMs: cutoff }), [legacy, fresh.dir]);
  assert.deepEqual(antigravityConversationsSince(cutoff, { env, home }), [
    { appDir: legacy, session: "native-legacy", file: legacyFile }, { appDir: fresh.dir, session: "native-shared", file: fresh.file }]);
  utimesSync(join(legacy, "brain", "native-legacy"), old, old);
  assert.deepEqual(antigravityConversationsSince(cutoff, { env, home }).map(c => c.file), [fresh.file]);
  assert.equal(orcaSessionDirOf(fresh.file, { env, home }), fresh.dir);
  assert.equal(orcaSessionDirOf(legacyFile, { env, home }), null);
});

test("ORCA-CERT-02: automatic record links the active Orca root even when a stale restored root holds the same conversation and prompt", async t => {
  const s = await orcaWorld({ actor: { runner: "orca", provider: "antigravity", model: "fixture-model" } });
  const { ws, wt } = s.run("actor", { round: 1, prepare: true }).prepared;
  const home = mkTmp("orca-ag-home-", t), data = mkTmp("orca-ag-data-", t), cli = fakeOrcaCli(t, "antigravity");
  assert.equal(launchCall(s.cfg, ws, { cwd: mkTmp("orca-caller-", t), execFile: fakeExec(() => ({ ...WORKER, agent: "antigravity" })).execFile, env: orcaEnv }).code, EXIT.done);
  put(ws, "out/report.md", "# Actor\n\nDone.\n");
  const text = PREAMBLE + readFileSync(join(ws, "child-prompt.md"), "utf8"), old = new Date(Date.now() - 3_600_000);
  const stale = join(data, "agy-sessions", "restored");
  writeAgy(stale, "native-shared", text, { workspace: wt, at: old });
  for (const p of ["brain/native-shared/.system_generated/logs", "brain/native-shared/.system_generated", "brain/native-shared", "brain", ""]) utimesSync(join(stale, p), old, old);
  const active = writeAgy(join(data, "agy-sessions", "active"), "native-shared", text, { workspace: wt });
  const recorded = withEnv({ HOME: home, ORCA_USER_DATA: data, ORCA_CLI_COMMAND: cli.bin }, () => recordCall(s.cfg, ws));
  assert.equal(recorded.code, EXIT.done, recorded.message);
  const audit = JSON.parse(git(s.records, "show", `HEAD:${recorded.handoff.audit.file}`));
  assert.deepEqual([recorded.handoff.agent.session, audit.orca.visibility.dispatchId, readFileSync(`${preparationFile(s.cfg, ws)}.session`, "utf8")],
    ["native-shared", WORKER.dispatchId, "native-shared"]);
  assert.ok(existsSync(active));
});

async function reviewerChat(t) {
  const s = await orcaWorld({ reviewer: { runner: "orca", provider: "antigravity", model: "fixture-model" } });
  const { ws } = s.run("reviewer", { round: 1, step: "reviewer-diagnosis", prepare: true }).prepared;
  const home = mkTmp("orca-ag-home-", t), data = mkTmp("orca-ag-data-", t), cli = fakeOrcaCli(t, "antigravity");
  const caller = mkTmp("orca-caller-", t);
  legacyChatReceipt(s.cfg, ws, caller);
  assert.equal(launchCall(s.cfg, ws, { cwd: caller, execFile: () => assert.fail("a legacy chat receipt never relaunches"), env: orcaEnv }).code, EXIT.done);
  put(ws, "out/report.md", "# Review\n\nDone.\n");
  const env = { HOME: home, ORCA_USER_DATA: data, ORCA_CLI_COMMAND: cli.bin }, snapshot = preparationFile(s.cfg, ws);
  const show = extra => cli.reply("show", { orcaSessionId: CHAT.outcome.sessionId, kind: "chat", places: [{ orcaSessionId: "other-pane", agent: "antigravity", worktreeId: "other::/x" },
    { orcaSessionId: CHAT.outcome.sessionId, kind: "chat", agent: "antigravity", state: "done", worktreeId: WORKSPACE, paneKey: "workspace:pane", ...extra }] });
  return { s, ws, data, cli, env, snapshot, show, attested: readPrepared(s.cfg, ws).attested, prompt: readFileSync(join(ws, "child-prompt.md"), "utf8"),
    record: (opts = {}) => withEnv(env, () => recordCall(s.cfg, ws, opts)), bound: () => (existsSync(`${snapshot}.session`) ? readFileSync(`${snapshot}.session`, "utf8") : null) };
}

test("ORCA-CERT-01 and A3: reviewer chat linkage needs the Orca workspace, a post-launch first input and positive native correlation; visibility survives a dropped row", async t => {
  const { s, data, cli, env, snapshot, show, attested, prompt, record, bound } = await reviewerChat(t);
  const launchAt = Date.parse(attested.launch.at);
  writeAgy(join(data, "agy-sessions", "wrong-workspace"), "native-wrong", prompt, { workspace: "/elsewhere/workspace" });
  writeAgy(join(data, "agy-sessions", "pre-launch"), "native-early", prompt, { at: new Date(launchAt - 3_600_000) });
  writeAgy(join(env.HOME, ".gemini", "antigravity-cli"), "native-legacy", prompt);
  const refused = record();
  assert.deepEqual([refused.code, bound(), existsSync(visibilityReceiptFile(snapshot))], [EXIT.failure, null, true]);
  const persisted = readAttestedVisibility(snapshot, attested.digest);
  assert.deepEqual([persisted.surface, persisted.orcaSessionId, readAttestedVisibility(snapshot, "0".repeat(64))], ["chat", CHAT.outcome.sessionId, null]);
  writeAttestedVisibility(snapshot, { digest: "f".repeat(64) }, persisted);
  assert.equal(readAttestedVisibility(snapshot, attested.digest), null);
  writeAttestedVisibility(snapshot, attested, persisted, () => new Date(persisted.at));
  assert.deepEqual(readAttestedVisibility(snapshot, attested.digest), persisted);

  const right = writeAgy(join(data, "agy-sessions", "review-pane"), "native-review", prompt);
  const facts = { session: "native-review", file: right, events: [{ event: { type: "USER_INPUT", created_at: new Date().toISOString() } }] };
  withEnv(env, () => {
    assert.deepEqual([undefined, "native-review", "native-other"].map(b => orcaChatCorrelated(attested.launch, persisted, { ...facts, bound: b ?? null })), [false, true, false]);
    assert.deepEqual([true, false].map(explicit => orcaChatCorrelated(attested.launch, persisted, { ...facts, explicit })), [true, false]);
    for (const [k, v] of [["nativeConversationId", "native-other"], ["appDataDir", data], ["transcriptPath", join(data, "x.jsonl")]])
      assert.equal(orcaChatCorrelated(attested.launch, { evidence: { [k]: v } }, facts), false, k);
    assert.equal(orcaChatCorrelated(attested.launch, { evidence: { nativeConversationId: "native-review", transcriptPath: right } }, facts), true);
    assert.equal(orcaChatCorrelated(attested.launch, { evidence: { appDataDir: join(data, "agy-sessions", "review-pane") } }, facts), true);
    const mismatch = settleOrcaVisibility(snapshot, attested, { execFile: fakeExec(() => ({ orcaSessionId: CHAT.outcome.sessionId, agent: "antigravity", worktreeId: "other::/x" })).execFile });
    assert.deepEqual([mismatch.ok, mismatch.contradicted, mismatch.code], [false, true, "visibility-mismatch"]);
  });

  const unlocated = record();
  assert.deepEqual([unlocated.code, bound(), /--session <native-id> --transcript <path>/.test(unlocated.message)], [EXIT.failure, null, true]);
  show({ nativeConversationId: "native-review", transcriptPath: right });
  const seen = withEnv(env, () => settleOrcaVisibility(snapshot, attested));
  assert.deepEqual([seen.ok, seen.evidence.paneKey, seen.evidence.nativeConversationId], [true, "workspace:pane", "native-review"]);
  cli.reply("show", undefined);
  const recorded = record();
  assert.equal(recorded.code, EXIT.done, recorded.message);
  const audit = JSON.parse(git(s.records, "show", `HEAD:${recorded.handoff.audit.file}`));
  assert.deepEqual([recorded.handoff.agent.session, audit.orca.visibility.orcaSessionId, audit.orca.visibility.transcriptPath, bound()],
    ["native-review", CHAT.outcome.sessionId, right, "native-review"]);
});

test("A3-reviewer-linkage: a manual second chat in the same worktree with the exact prompt is never bound without a runtime locator or an explicit pair", async t => {
  const { data, show, prompt, record, bound } = await reviewerChat(t);
  show({});
  const manual = writeAgy(join(data, "agy-sessions", "manual-tab"), "native-manual", prompt);
  writeAgy(join(data, "agy-sessions", "governed-tab"), "native-governed", prompt);
  assert.deepEqual([record().code, bound()], [EXIT.failure, null]);
  show({ nativeConversationId: "native-governed" });
  assert.deepEqual([record({ session: "native-manual", transcript: manual }).code, bound()], [EXIT.records, null]);
  const recorded = record();
  assert.equal(recorded.code, EXIT.done, recorded.message);
  assert.deepEqual([recorded.handoff.agent.session, bound()], ["native-governed", "native-governed"]);
});

test("A4-known-locator: exact runtime locators reach a restored Reviewer root whose old mtime is outside automatic discovery", async t => {
  const { data, show, prompt, record, bound } = await reviewerChat(t);
  const root = join(data, "agy-sessions", "restored"), old = new Date(Date.now() - 3_600_000);
  const file = writeAgy(root, "native-restored", prompt);
  for (const p of ["brain/native-restored/.system_generated/logs", "brain/native-restored/.system_generated", "brain/native-restored", "brain", ""]) utimesSync(join(root, p), old, old);
  show({});
  assert.deepEqual([record().code, bound()], [EXIT.failure, null]);
  show({ nativeConversationId: "native-restored", transcriptPath: file, appDataDir: root });
  const recorded = record();
  assert.equal(recorded.code, EXIT.done, recorded.message);
  assert.deepEqual([recorded.handoff.agent.session, bound()], ["native-restored", "native-restored"]);
});

test("verifyOrcaVisibility follows a --keep-open worker's handedOnTo chain to its retained terminal and refuses every broken hop", () => {
  const launch = parseOrcaLaunchReceipt("worker", JSON.stringify({ ok: true, result: { ...WORKER, agent: "claude" } }),
    { orcaVersion: VERSION, cwd: "/fixture/caller", worktree: "current", provider: "claude", at: "2026-12-12T00:00:00.000Z" }).launch;
  const { terminal, mode, ...settled } = WORKER, ids = Array.from({ length: 18 }, (_, i) => `ctx_follow_${i + 1}`);
  const initial = { ...settled, state: "succeeded", stage: "settled", liveness: "unverifiable", handedOnTo: ids[0] };
  const hop = (i, extra = {}) => ({ dispatchId: ids[i], taskId: `task_follow_${i}`, runId: WORKER.runId, followUpOf: i ? ids[i - 1] : WORKER.dispatchId,
    state: "succeeded", stage: "settled", liveness: "live", terminal, terminalState: "retained", workspace: WORKSPACE, ...extra });
  const relay = (i, extra = {}) => hop(i, { terminal: undefined, handedOnTo: ids[i + 1], ...extra });
  const verify = (rows, { down = null, first = initial } = {}) => {
    const byId = new Map([[WORKER.dispatchId, first], ...rows.map((r, i) => [ids[i], r])]);
    const execFile = (file, args) => {
      if (args[1] !== "worker-show") return JSON.stringify({ ok: true, result: [] });
      if (args[3] === down) throw Object.assign(new Error("spawn orca ENOENT"), { code: "ENOENT" });
      if (!byId.has(args[3])) throw Object.assign(new Error("orca failed"), { status: 1, stdout: JSON.stringify({ ok: false, error: { code: "not_found", message: `no dispatch ${args[3]}` } }) });
      return JSON.stringify({ ok: true, result: byId.get(args[3]) });
    };
    return verifyOrcaVisibility(launch, { execFile, env: {} });
  };
  const chain = n => [...ids.slice(0, n - 1).map((_, i) => relay(i)), hop(n - 1)];
  for (const n of [1, 2, 16]) {
    const seen = verify(chain(n));
    assert.deepEqual([seen.ok, seen.state, seen.evidence.dispatchId, seen.evidence.terminal, seen.evidence.handedOnTo], [true, "succeeded", WORKER.dispatchId, terminal, ids[n - 1]], `${n} hops`);
  }
  assert.equal(verify([], { first: { ...initial, terminal, handedOnTo: undefined } }).evidence.handedOnTo, undefined);
  for (const [field, rows] of [["followUpOf", [hop(0, { followUpOf: "ctx_elsewhere" })]], ["terminal", [relay(0), hop(1, { terminal: "term_other" })]],
    ["workspace", [hop(0, { workspace: "other::/x" })]], ["runId", [relay(0), hop(1, { runId: "run_other" })]], ["dispatchId", [hop(0, { dispatchId: "ctx_other" })]],
    ["handedOnTo", [relay(0, { handedOnTo: WORKER.dispatchId })]], ["handedOnTo", [relay(0), relay(1, { handedOnTo: ids[0] })]], ["handedOnTo", chain(17)]]) {
    const seen = verify(rows);
    assert.deepEqual([seen.ok, seen.contradicted, seen.code, seen.reason], [false, true, "visibility-mismatch", `Orca reports different ${field}`], field);
  }
  const missing = verify([relay(0)]), down = verify(chain(2), { down: ids[1] });
  assert.deepEqual([missing.ok, missing.pending, missing.code, missing.recovery.includes(`--dispatch ${ids[1]}`)], [false, false, "visibility-missing", true]);
  assert.deepEqual([down.ok, down.pending, down.code], [false, true, "visibility-unavailable"]);
});

test("init --harness orca validates providers and explicit models against the Orca inventory before writing anything", t => {
  const product = repo({ "src/a.js": "export const a = 1;\n" }, mkTmp("orca-init-product-", t));
  const queries = [];
  const orcaExec = (file, args) => {
    queries.push(args.slice(0, 2).join(" "));
    const result = args[1] === "installed" ? { agents: [{ id: "antigravity" }, { id: "claude" }] } : [{ id: "fixture-model" }];
    return JSON.stringify({ ok: true, result });
  };
  const init = (extra, records = join(mkTmp("orca-init-", t), "records")) =>
    [records, () => initLoop({ product, records, harness: "orca", env: { HOME: mkTmp("orca-init-home-", t) }, orcaExec, ...extra })];
  for (const [extra, pattern] of [[{ provider: "missing" }, /not an installed Orca agent \(installed: antigravity, claude\)/],
    [{ provider: "antigravity", criticModel: "absent" }, /model "absent" is not offered by Orca agent antigravity/],
    [{}, /--harness orca needs --provider/]]) {
    const [records, run] = init(extra);
    assert.throws(run, pattern);
    assert.equal(existsSync(join(records, "loop.json")), false);
  }
  const [records, run] = init({ provider: "antigravity", actorModel: "fixture-model" });
  run();
  const cfg = readJson(join(records, "loop.json"));
  assert.deepEqual(cfg.agents.actor, { runner: "orca", provider: "antigravity", model: "fixture-model" });
  assert.deepEqual(cfg.agents.critic, { runner: "orca", provider: "antigravity" });
  assert.equal(cfg.judgeIndependence, undefined);
  assert.ok(queries.includes("agent installed") && queries.includes("agent models"));
  const offline = () => initLoop({ product, records: join(mkTmp("orca-init-", t), "r"), harness: "orca", provider: "claude", env: {}, orcaExec: () => { throw new Error("spawn orca ENOENT"); } });
  assert.throws(offline, /cannot read the installed Orca agents/);
});
