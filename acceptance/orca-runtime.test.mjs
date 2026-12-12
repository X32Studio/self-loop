import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, symlinkSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { auditAccess } from "../scripts/audit-access.mjs";
import { json, jsonl, jsonOutput, output, put, skill, status } from "./fixture.mjs";
import { argsFor, handoffs, hostMeasurement, loopWorld, phase } from "./loop-world-fixture.mjs";
import { now, seed, seeded } from "./scenario.mjs";

const readJson = file => JSON.parse(readFileSync(file, "utf8"));
const protocol = readJson(new URL("./fixtures/orca/protocol.json", import.meta.url));
const agent = Object.freeze({ runner: "orca", provider: "antigravity", model: "gemini-2.5-pro", effort: "low" });
const preamble = protocol.workerPreamble.join("\n");
const workerReceiptIds = ({ dispatchId, taskId, runId }) => [dispatchId, taskId, runId];
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const valueOf = (argv, flag) => argv[argv.indexOf(flag) + 1];
const lines = text => text.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
const denied = result => assert.equal(JSON.parse(status(result, 0) || "{}").decision, "deny", output(result));
const allowed = result => assert.deepEqual(JSON.parse(status(result, 0) || "{}"), {}, output(result));
const refused = result => assert.ok(Number.isInteger(result.status) && result.status > 0, output(result));

function runtime(t, { runner = "orca", response = "workerStartTerminal", roleAgent = agent } = {}) {
  const w = loopWorld(t);
  const a = { ...roleAgent, runner };
  const p = phase(w, "orca-product", { files: { "src/example.js": "export const example = 1;\n" }, agents: {
    actor: a, critic: a, judge: a, reviewer: a,
  } });
  w.register([{ name: p.name, records: p.records }]);
  const hostEnv = hostMeasurement(w, { cores: 20, load: 0.2, availableGB: 32, freeGB: 100 });
  const orcaData = join(w.dir, "orca-data");
  const workspaceId = `66666666-6666-4666-8666-666666666666::${p.product}`;
  const responses = JSON.stringify(protocol).replaceAll("/fixture/registered-workspace", p.product);
  const state = put(w.dir, "runtime.json", json({ response }));
  const trace = put(w.dir, "orca.jsonl", "");
  const fake = put(w.bin, "orca", `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require("node:fs");
const argv = process.argv.slice(2), [area, verb] = argv;
const data = ${responses};
const state = JSON.parse(readFileSync(${JSON.stringify(state)}, "utf8"));
appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ argv, cwd: process.cwd(), home: process.env.HOME,
  xdg: process.env.XDG_CONFIG_HOME, orcaData: process.env.ORCA_USER_DATA, inherited: Object.keys(process.env)
    .filter(key => key !== "ORCA_USER_DATA" && /^(ORCA_|ANTIGRAVITY_|GEMINI_HOME$)/.test(key)) }) + "\\n");
const emit = value => console.log(JSON.stringify(value));
const failure = (code, message) => { emit({ ok: false, error: { code, message } }); process.exitCode = 1; };
if (area === "--version") console.log("orca " + data.version);
else if (area === "orchestration" && verb === "worker-start") {
  if (process.cwd() !== ${JSON.stringify(p.product)}) failure("selector_not_found", "No Orca workspace contains the current directory");
  else if (state.response === "no-start") failure("selector_not_found", "No Orca workspace matches the requested selector");
  else if (state.response === "malformed") emit({ ok: true, result: null });
  else emit(data[state.response]);
} else if (area === "orchestration" && verb === "worker-show") emit(data.workerShow);
else if (area === "agent" && verb === "list") emit(data.agentList);
else if (area === "agent" && verb === "installed") emit({ ok: true, result: [{ id: "antigravity", name: "Antigravity" }] });
else if (area === "agent" && verb === "models") emit({ ok: true, result: [{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }] });
else failure("unexpected_command", argv.join(" "));
`);
  chmodSync(fake, 0o755);
  const extraEnv = { ...hostEnv, ORCA_USER_DATA: orcaData };
  const run = (entry, argv, options = {}) => w.run(entry, argv, { ...options, extraEnv: { ...extraEnv, ...options.extraEnv } });
  const call = (argv, options = {}) => run("call.mjs", [p.config, ...argv], options);
  const prepare = (role, opts, cwd = w.outside) =>
    jsonOutput(run("call.mjs", [...argsFor(w, p, role, opts), "--prepare"], { cwd }));
  const launch = (prep, ...argv) => call(["launch", "--ws", prep.ws, ...argv], { cwd: p.product });
  const hook = (entry, argv, payload, env = {}) => {
    const event = put(w.dir, "hook-event.json", json(payload));
    const cmd = [process.execPath, join(skill, "scripts", entry), ...argv].map(shellQuote).join(" ");
    return w.runSuggested(`${cmd} < ${shellQuote(event)}`, { cwd: p.product, extraEnv: { ...extraEnv, ...env } });
  };
  const scoped = ["--harness", "antigravity", "--records", p.records, "--project", p.product];
  const sync = () => run("owner-words.mjs", ["sync", "--records", p.records, "--project", p.product]);
  const words = () => lines(w.runGit(p.records, "show", "HEAD:owner/words.jsonl").stdout);
  return { w, p, run, call, prepare, launch, extraEnv, workspaceId, orcaData, sync, words,
    history: () => lines(readFileSync(trace, "utf8")),
    changeResponse: response => put(w.dir, "runtime.json", json({ response })),
    capture: payload => hook("owner-words.mjs", ["capture", ...scoped], payload),
    stop: payload => hook("word-gate.mjs", scoped, payload),
    start: payload => hook("self-loop.mjs", ["start", "--hook", "antigravity", "--config", p.config], payload),
    guard: (payload, env) => hook("lead-guard.mjs", ["--harness", "antigravity", "--owner-store", w.owner], payload, env),
  };
}

const user = (step_index, text) => ({ step_index, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE",
  created_at: now, content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
const done = step_index => ({ step_index, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: now, model: agent.model });

function transcript(app, id, cwd, rows) {
  const file = put(app, `brain/${id}/.system_generated/logs/transcript_full.jsonl`, jsonl(...rows));
  const db = new DatabaseSync(join(app, "conversation_summaries.db"));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, status TEXT)");
    db.prepare("INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?)")
      .run(id, JSON.stringify([pathToFileURL(cwd).href]), "CASCADE_RUN_STATUS_IDLE");
  } finally { db.close(); }
  return { conversationId: id, transcriptPath: file, cwd };
}

const promptOf = prep => readFileSync(join(prep.ws, "child-prompt.md"), "utf8");
const manifestOf = prep => readJson(join(prep.ws, "call.json"));
const spawns = r => r.history().filter(({ argv }) => argv[1] === "worker-start" || argv[1] === "launch");
const complete = "orca orchestration send --type worker_done --subject done --body 'Report ready'";
const modelArgs = ["--agent", agent.provider, "--model", agent.model, "--effort", agent.effort, "--json"];

function requireArgv(argv, verbs, args) {
  assert.deepEqual(argv.slice(0, 2), verbs);
  for (const flag of args.filter(arg => arg.startsWith("--"))) {
    assert.equal(argv.filter(arg => arg === flag).length, 1, `${flag} in ${JSON.stringify(argv)}`);
    const value = args[args.indexOf(flag) + 1];
    if (value && !value.startsWith("--")) assert.equal(valueOf(argv, flag), value, flag);
  }
}

test("ORCA-01/18 A1/A2/A9: each worker role prepares and launches in the caller workspace with a normalized durable receipt", async t => {
  const scenarios = [
    { role: "actor", step: "actor", response: "workerStartTerminal" },
    { role: "critic", step: "critic", response: "workerStartTerminal" },
    { role: "judge", step: "judge-frame", response: "workerStartChat" },
  ];
  for (const { role, step, response } of scenarios) await t.test(role, sub => {
    const r = runtime(sub, { response });
    const prep = r.prepare(role, { step });
    const flags = ["--environment", "local", "--spec-file", join(prep.ws, "child-prompt.md"), "--worktree", "current", "--keep-open", ...modelArgs];
    const { argv, ...preview } = prep.launch;
    assert.deepEqual(preview, { runner: "orca", surface: "worker", cwd: r.w.outside, worktree: "current" });
    assert.equal(argv[0], "orca");
    requireArgv(argv.slice(1), ["orchestration", "worker-start"], flags);
    assert.equal(spawns(r).length, 0);
    status(r.launch(prep), 0);
    const [command] = spawns(r);
    const context = { cwd: r.p.product, home: r.w.home, xdg: join(r.w.home, ".config"), orcaData: r.orcaData, inherited: [] };
    for (const { argv: _, ...actual } of r.history()) assert.deepEqual(actual, context);
    assert.ok(r.history().some(({ argv }) => argv.length === 1 && argv[0] === "--version"));
    assert.notEqual(command.cwd, prep.wt);
    requireArgv(command.argv, ["orchestration", "worker-start"], flags);
    const { dispatchId, taskId, runId, mode, terminal = null } = protocol[response].result;
    assert.deepEqual(manifestOf(prep).launch, { version: 1, runner: "orca", surface: "worker", at: now,
      orcaVersion: protocol.version, cwd: r.p.product, worktree: "current", provider: agent.provider,
      dispatchId, taskId, runId, mode, terminal, workspace: r.workspaceId });
    status(r.launch(prep), 0);
    assert.equal(spawns(r).length, 1);
  });
});

test("ORCA-02 A1/A2: a kept-open Reviewer worker records from its native task preamble", t => {
  const r = runtime(t);
  const prep = r.prepare("reviewer", { step: "reviewer-diagnosis" });
  const spec = join(prep.ws, "child-prompt.md"), selector = "review worktree [A]";
  assert.equal(prep.wt, null);
  assert.equal(prep.launch.surface, "worker");
  status(r.launch(prep, "--worktree", selector), 0);
  const [command] = spawns(r);
  assert.equal(command.cwd, r.p.product);
  requireArgv(command.argv, ["orchestration", "worker-start"],
    ["--environment", "local", "--worktree", selector, "--spec-file", spec, "--keep-open", ...modelArgs]);
  const receipt = manifestOf(prep).launch;
  assert.equal(receipt.surface, "worker");
  assert.deepEqual(workerReceiptIds(receipt), workerReceiptIds(protocol.workerStartTerminal.result));
  assert.ok(!command.argv.includes("--prompt"));
  const app = join(r.orcaData, "agy-sessions", "reviewer"), id = "native-reviewer";
  const completion = { ...done(1), tool_calls: [shell({}, complete).toolCall] };
  const result = { step_index: 2, type: "GENERIC", status: "DONE", created_at: now };
  transcript(app, id, r.p.product, [user(0, preamble + readFileSync(spec, "utf8")), completion, result, done(3)]);
  put(prep.ws, "out/report.md", "VERDICT: CONTINUE\n");
  jsonOutput(r.call(["record", "--ws", prep.ws]));
  const handoff = lines(r.w.git(r.p.records, "show", `HEAD:${handoffs}`)).at(-1);
  assert.deepEqual([handoff.agent.runner, handoff.agent.session, handoff.audit.violations], ["orca:antigravity", id, 0]);
});

test("ORCA-03 A2: competing launches share one spawn; malformed replies never create visibility receipts", async t => {
  const r = runtime(t, { response: "no-start", roleAgent: { provider: agent.provider } });
  const prep = r.prepare("reviewer", { step: "reviewer-diagnosis" });
  refused(r.launch(prep));
  assert.ok(!manifestOf(prep).launch);
  r.changeResponse("workerStartTerminal");
  const args = [r.p.config, "launch", "--ws", prep.ws];
  const results = await Promise.all([1, 2].map(() => r.w.runAsync(args, { entry: "call.mjs", cwd: r.p.product, extraEnv: r.extraEnv })));
  assert.ok(results.some(result => result.status === 0), results.map(output).join("\n"));
  assert.equal(spawns(r).length, 2, "one failed no-start and one acknowledged spawn");
  for (const flag of ["--model", "--effort"]) assert.ok(!spawns(r)[1].argv.includes(flag), flag);
  const { surface, ...receipt } = manifestOf(prep).launch;
  assert.equal(surface, "worker");
  assert.deepEqual(workerReceiptIds(receipt), workerReceiptIds(protocol.workerStartTerminal.result));
  const malformed = r.prepare("reviewer", { step: "reviewer-diagnosis-malformed" });
  r.changeResponse("malformed");
  refused(r.launch(malformed));
  assert.ok(!manifestOf(malformed).launch);
  r.launch(malformed);
  assert.equal(spawns(r).length, 3, "an uncertain launch must retain its single-start claim");
});

test("ORCA-04 A3: headless native transcript and a launch receipt copied from another preparation cannot create an Orca hand-off", t => {
  const r = runtime(t);
  const visible = r.prepare("reviewer", { step: "reviewer-diagnosis" });
  const headless = r.prepare("reviewer", { step: "reviewer-diagnosis-headless" });
  status(r.launch(visible), 0);
  const app = join(r.w.home, ".gemini", "antigravity-cli");
  const tx = transcript(app, "native-headless", r.p.product, [user(0, promptOf(headless)), done(1)]);
  put(headless.ws, "out/report.md", "VERDICT: CONTINUE\n");
  const record = () => r.call(["record", "--ws", headless.ws, "--session", tx.conversationId, "--transcript", tx.transcriptPath]);
  refused(record());
  put(headless.ws, "call.json", json({ ...manifestOf(headless), launch: manifestOf(visible).launch }));
  refused(record());
  assert.doesNotMatch(r.w.git(r.p.records, "show", `HEAD:${handoffs}`), /orca:/);
  assert.ok(existsSync(join(headless.ws, "out", "report.md")));
});

test("ORCA-05 A3/A4: visible dispatch and matching prompt copies without native linkage stay unrecorded", t => {
  const r = runtime(t);
  const prep = r.prepare("actor");
  status(r.launch(prep), 0);
  put(prep.ws, "out/report.md", "Actor report.\n");
  const draw = seeded(seed);
  for (let i = 0; i < 24; i++) {
    const stale = join(r.orcaData, "agy-sessions", `stale-${i}-${draw(1_000_000)}`);
    transcript(stale, `stale-${i}`, r.p.product, [user(0, preamble + promptOf(prep)), done(1)]);
    const old = new Date(Date.parse(now) - 60_001 - draw(120_000));
    utimesSync(stale, old, old);
  }
  const opened = put(r.w.dir, "stale-opens.log", "");
  const observer = put(r.w.dir, "observe-transcripts.mjs", `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
for (const method of ["openSync", "readFileSync", "createReadStream"]) {
  const original = fs[method];
  fs[method] = (file, ...args) => {
    if (/\\/agy-sessions\\/stale-[^/]+\\/.*transcript_full\\.jsonl$/.test(String(file))) fs.appendFileSync(${JSON.stringify(opened)}, String(file) + "\\n");
    return original(file, ...args);
  };
}
syncBuiltinESMExports();
`);
  const command = [process.execPath, "--import", observer, join(skill, "scripts/call.mjs"), r.p.config, "record", "--ws", prep.ws];
  const record = () => r.w.runSuggested(command.map(shellQuote).join(" "), { extraEnv: r.extraEnv });
  refused(record());
  assert.equal(readFileSync(opened, "utf8"), "", "stale transcript bodies must stay unopened");
  for (const id of ["native-copy-one", "native-copy-two"]) {
    transcript(join(r.orcaData, "agy-sessions", id + "-app"), id, r.p.product, [user(0, preamble + promptOf(prep)), done(1)]);
  }
  refused(record());
  assert.equal(readFileSync(opened, "utf8"), "", "stale bodies stay unopened when recent candidates exist");
  assert.ok(r.history().some(({ cwd, argv }) => cwd === r.p.product && argv[1] === "worker-show"
    && valueOf(argv, "--dispatch") === protocol.workerShow.result.dispatchId), "resolve the attested dispatch in its launch context");
  assert.doesNotMatch(r.w.git(r.p.records, "show", `HEAD:${handoffs}`), /orca:/);
  assert.ok(existsSync(prep.wt));
});

test("ORCA-06 A3/A10: plan and batch prepare expose the sanctioned launch; batch record rejects an unlaunched transcript", t => {
  const r = runtime(t);
  argsFor(r.w, r.p, "actor");
  put(r.p.workDir, "tasks/R-0002-actor.md", "features: F-0003\nGoal: Deliver the actor fixture\nInterface: fixed\nAcceptance: pass\n");
  const plan = "PL-0010", flags = ["--config", r.p.config, "--plan", plan, "--json"];
  const ready = jsonOutput(r.run("plan.mjs", ["ready", "--records", r.p.records, "--plan", plan, "--json"]));
  assert.match(ready.packages.find(p => p.id === "actor").command ?? "", /--prepare/, JSON.stringify(ready.packages));
  const batch = jsonOutput(r.run("dispatch.mjs", ["prepare", ...flags], { cwd: r.p.product }));
  const prep = batch.prepared.find(item => item.role === "actor");
  assert.equal(prep.launch.runner, "orca");
  const next = r.run("loop.mjs", ["next", "--config", r.p.config, "--full"], { cwd: r.p.product });
  assert.match(status(next, 0), /call\.mjs[^\n]*\blaunch\b/);
  transcript(join(r.w.home, ".gemini", "antigravity-cli"), "native-batch", prep.wt, [user(0, preamble + promptOf(prep)), done(1)]);
  put(prep.ws, "out/report.md", "Actor report.\n");
  refused(r.call(["record", "--ws", prep.ws], { cwd: r.p.product }));
  const data = JSON.parse(r.run("dispatch.mjs", ["record", ...flags], { cwd: r.p.product }).stdout);
  assert.deepEqual(data.recorded, []);
  assert.match(JSON.stringify([data.pending, data.errors]), /launch|visibility/i);
  assert.doesNotMatch(r.w.git(r.p.records, "show", `HEAD:${handoffs}`), /orca:/);
});

test("ORCA-07 A4: owner sync finds distinct legacy, Orca environment and XDG session roots once each", t => {
  const r = runtime(t);
  const alternate = join(r.w.dir, "alternate-orca-data");
  const cases = [
    [join(r.w.home, ".gemini", "antigravity-cli"), "native-gemini"],
    [join(r.orcaData, "agy-sessions", "789ecbbe8c8d2676201f873f3660e1c0"), "native-orca"],
    [join(alternate, "agy-sessions", "unrelated-to-pane"), "native-alternate"],
    [join(r.w.home, ".config", "orca", "agy-sessions", "xdg-session"), "native-xdg"],
  ];
  for (const [app, id] of cases) {
    transcript(app, id, r.p.product, [user(0, `Please record the distinct operator instruction from ${id}.`)]);
    utimesSync(app, new Date(0), new Date(0));
  }
  symlinkSync(cases[1][0], join(alternate, "agy-sessions", "duplicate"), "dir");
  symlinkSync(alternate, join(r.w.dir, "alternate-link"), "dir");
  const sync = () => r.run("owner-words.mjs", ["sync", "--records", r.p.records, "--project", r.p.product],
    { extraEnv: { ORCA_USER_DATA_PATH: join(r.w.dir, "alternate-link") } });
  status(sync(), 0);
  assert.deepEqual(r.words().map(word => word.session).sort(), cases.map(([, id]) => id).sort());
  assert.equal(jsonOutput(sync()).added, 0);
});

const tool = (tx, name, args) => ({ ...tx, hookEventName: "PreToolUse", toolCall: { name, argumentsJson: JSON.stringify(args) } });
const write = (tx, target) => tool(tx, "write_to_file", { TargetFile: target, CodeContent: "Fixture output.\n" });
const shell = (tx, command) => tool(tx, "run_command", { CommandLine: command });
const invocation = (tx, text, initialNumSteps) => ({ ...tx, hookEventName: "PreInvocation", invocationNum: 0,
  initialNumSteps, lastUserInput: text });
const stopEvent = tx => ({ ...tx, hookEventName: "Stop", fullyIdle: true, terminationReason: "NO_TOOL_CALL" });

test("ORCA-08 A5: a real Orca worker prompt gives live scoped authority shared by the four hooks and historical sync", t => {
  const r = runtime(t);
  const prep = r.prepare("actor");
  status(r.launch(prep), 0);
  const app = join(r.w.home, ".gemini", "antigravity-cli"), body = promptOf(prep);
  const wrapped = preamble + body, tx = transcript(app, "native-worker", r.p.product, [user(0, wrapped), done(1)]);
  const reportPath = join(prep.ws, "out", "report.md");
  const worktreePath = join(prep.wt, "src", "example.js");
  allowed(r.guard(write(tx, reportPath)));
  allowed(r.guard(write(tx, worktreePath)));
  denied(r.guard(write(tx, join(r.p.product, "src", "example.js"))));
  assert.deepEqual(jsonOutput(r.start({ ...tx, hookEventName: "SessionStart" })), {});
  assert.deepEqual(jsonOutput(r.capture(invocation(tx, wrapped, 1))), {});
  assert.deepEqual(jsonOutput(r.stop(stopEvent(tx))), {});
  status(r.sync(), 0);
  assert.deepEqual(r.words(), []);
  status(r.call(["cancel", "--ws", prep.ws, "--reason", "Actor task superseded"]), 0);
  denied(r.guard(write(tx, reportPath)));
  status(r.sync(), 0);
  assert.deepEqual(r.words(), []);
});

test("ORCA-09 A5: unknown, modified, quoted and doubled Orca worker prompts do not grant child writes", t => {
  const r = runtime(t);
  const prep = r.prepare("actor");
  const body = promptOf(prep), firstLine = body.split("\n")[0];
  assert.match(firstLine, / · nonce [\da-f]{16}$/);
  const unknown = prep.nonce === "0000000000000000" ? "1111111111111111" : "0000000000000000";
  const controls = {
    unknown: body.replace(prep.nonce, unknown), modified: `${body}\nChanged task body.`,
    quoted: `> ${body}`, doubled: `${firstLine}\n${body}`,
  };
  for (const [id, text] of Object.entries(controls)) {
    const tx = transcript(join(r.w.home, ".gemini", "antigravity-cli"), id, r.p.product, [user(0, preamble + text)]);
    const refusal = r.guard(write(tx, join(prep.ws, "out", "report.md")));
    assert.equal(JSON.parse(status(refusal, 0) || "{}").decision, "deny", `${id}: ${output(refusal)}`);
  }
});

test("ORCA-10 A6: live capture and sync discard full mail but retain altered mail and later owner turns", t => {
  const r = runtime(t, { runner: "paseo" });
  const app = join(r.w.home, ".gemini", "antigravity-cli"), id = "native-coordinator";
  const mail = protocol.workerDone.join("\n"), c = protocol.mailControls;
  const human = [c.leadIn + mail, mail + c.tail, mail.split("\n").map(line => `> ${line}`).join("\n"),
    mail + "\n" + mail, mail.replace("(worker_done)", `(${c.unknownKind})`), mail.slice(0, -1), c.bareMention];
  const footer = "─".repeat(60);
  const escalation = mail.replace("(worker_done)", "(escalation)").replace(footer, `${footer.repeat(2)}\n${footer}`);
  human.push(escalation.replace(footer.repeat(2), footer));
  const transfers = [mail, escalation, mail.replaceAll("\n", "\r\n") + "\r\n", mail.replace("From: TERM", "From: Worker (review) TERM")];
  const rows = [];
  for (const text of [...transfers, ...human]) {
    rows.push(user(rows.length, text));
    const tx = transcript(app, id, r.p.product, rows);
    const capture = jsonOutput(r.capture(invocation(tx, text, rows.length)));
    assert.doesNotMatch(JSON.stringify(capture), /pending transcript confirmation/);
  }
  assert.deepEqual(r.words().map(word => word.text), human, "live capture");
  const replayId = "native-coordinator-replay";
  transcript(app, replayId, r.p.product, rows);
  status(r.sync(), 0);
  assert.deepEqual(r.words().filter(word => word.session === replayId).map(word => word.text), human, "offline sync");
  const tx = transcript(app, id, r.p.product, rows);
  assert.ok(jsonOutput(r.start({ ...tx, hookEventName: "SessionStart" })).injectSteps?.length);
});

test("ORCA-11 A7: lead uses the attesting launch wrapper while reads, literals and help remain usable", t => {
  const r = runtime(t, { runner: "paseo" });
  const lead = { cwd: r.p.product, conversationId: "native-lead" };
  const env = { ORCA_CLI_COMMAND: join(r.w.bin, "orca-local") };
  const rawSpawns = ["orca orchestration worker-start --environment local", "'orca' agent launch --agent antigravity",
    "cd . && orca worktree create example --agent=antigravity", "env MODE=local orca-local agent launch --agent antigravity"];
  for (const command of rawSpawns) {
    denied(r.guard(shell(lead, command), env));
  }
  for (const command of ["orca agent show example --json", "orca agent read example", "orca agent wait example",
    "orca agent list --json", "orca orchestration worker-show --dispatch example", "orca agent launch --help",
    "orca agent list --filter 'launch'", "printf '%s' 'orca agent launch'",
    `node ${shellQuote(join(skill, "scripts/call.mjs"))} ${shellQuote(r.p.config)} launch --ws /tmp/prepared`]) {
    allowed(r.guard(shell(lead, command), env));
  }
});

test("ORCA-12 A7: the tool guard and native audit confine Reviewer shell use", t => {
  const r = runtime(t);
  const worker = r.prepare("actor"), reviewer = r.prepare("reviewer", { step: "reviewer-diagnosis" });
  for (const prep of [worker, reviewer]) status(r.launch(prep), 0);
  const app = join(r.w.home, ".gemini", "antigravity-cli");
  const native = (prep, id) => transcript(app, id, r.p.product, [user(0, preamble + promptOf(prep))]);
  const child = native(worker, "native-worker"), review = native(reviewer, "native-review");
  const paseo = runtime(t, { runner: "paseo" }), paseoPrep = paseo.prepare("reviewer", { step: "reviewer-diagnosis" });
  const paseoReview = transcript(join(paseo.w.home, ".gemini", "antigravity-cli"), "paseo-review", paseo.p.product,
    [user(0, promptOf(paseoPrep))]);
  const ag = (tx, command) => [{ id: tx.conversationId, event: { ...done(1), tool_calls: [shell(tx, command).toolCall] } }];
  const codex = command => [{ id: "codex", event: { type: "item.completed", item: { type: "command_execution", command } } }];
  const childAudit = command => auditAccess([worker.ws, worker.wt], ag(child, command), { tools: null, cwd: worker.wt });
  const opts = { cwd: reviewer.ws, allowOrcaCompleteOnly: true };
  for (const command of ["orca orchestration worker-start", "orca agent launch", "orca worktree create example --agent antigravity",
    `node call.mjs ${shellQuote(r.p.config)} launch --ws ${shellQuote(worker.ws)}`]) {
    denied(r.guard(shell(child, command)));
    assert.ok(childAudit(command).violations.length > 0, command);
  }
  for (const command of ["orca agent list", complete, "orca orchestration send --type escalation",
    "orca orchestration ask --question 'Which file?'", "orca orchestration check --terminal fixture",
    "orca orchestration reply --id fixture", "orca orchestration task-update --note ready"]) {
    allowed(r.guard(shell(child, command)));
    assert.deepEqual(childAudit(command).violations, [], command);
    denied(paseo.guard(shell(paseoReview, command)));
    assert.ok(auditAccess([paseoPrep.ws], ag(paseoReview, command), { cwd: paseoPrep.ws }).violations.length > 0, command);
    if (command === "orca agent list") continue;
    allowed(r.guard(shell(review, command)));
    assert.deepEqual(auditAccess([reviewer.ws], ag(review, command), opts).violations, [], command);
  }
  for (const command of ["orca agent list", "orca orchestration worker-start", `${complete} && ls`, `${complete} > /tmp/x`,
    'orca orchestration send --type worker_done --body "$(cat brief.md)"', complete.replace("orca", shellQuote(join(reviewer.ws, "out", "orca"))),
    `LD_PRELOAD=example.so ${complete}`, "ls", "cat brief.md"]) {
    denied(r.guard(shell(review, command)));
    for (const events of [ag(review, command), codex(command)]) {
      assert.ok(auditAccess([reviewer.ws], events, opts).violations.length > 0, command);
    }
  }
  assert.deepEqual(auditAccess([reviewer.ws], codex(complete), opts).violations, []);
});

test("ORCA-13 A8: a stale wakeup leaves Stop clear and a delayed identical human turn is recovered after restart", t => {
  const r = runtime(t, { runner: "paseo" });
  const app = join(r.w.home, ".gemini", "antigravity-cli"), id = "native-wakeup";
  const text = "Please keep the existing release sequencing for the next build.";
  const rows = [user(0, text), done(1), done(2)];
  let tx = transcript(app, id, r.p.product, rows);
  status(r.capture(invocation(tx, text, 1)), 0);
  assert.equal(r.words().length, 1);
  const mark = () => r.run("owner-words.mjs", ["mark", "--records", r.p.records, "--id", r.words()[0].id,
    "--as", "routine", "--note", "Handled by the fixture lead"]);
  status(mark(), 0);
  status(r.capture(invocation(tx, text, 4)), 0);
  assert.deepEqual(jsonOutput(r.stop(stopEvent(tx))), {});
  assert.equal(r.words().length, 1);
  status(r.capture(invocation(tx, text, 4)), 0);
  tx = transcript(app, id, r.p.product, [...rows, user(3, text), done(4)]);
  status(r.sync(), 0);
  assert.deepEqual(r.words().map(word => [word.event, word.text]), [["step-0", text], ["step-3", text]]);
  const stop = jsonOutput(r.stop(stopEvent(tx)));
  assert.match(stop.reason, /not settled/);
  assert.doesNotMatch(stop.reason, /pending transcript confirmation/);
});

test("ORCA-17 A8: replay of the preceding force directive does not renew a lease", t => {
  const r = runtime(t, { runner: "paseo" });
  const text = "/force 10m Update the fixture documentation";
  const tx = transcript(join(r.w.home, ".gemini", "antigravity-cli"), "native-force", r.p.product, [user(0, text), done(1)]);
  const audit = join(r.w.home, ".self-loop", "force-leases", "audit.jsonl");
  const grants = () => lines(readFileSync(audit, "utf8")).filter(row => row.event === "mint").length;
  status(r.capture(invocation(tx, text, 1)), 0);
  assert.equal(grants(), 1);
  status(r.capture(invocation(tx, text, 3)), 0);
  assert.equal(grants(), 1);
});

test("ORCA-14 A9: install, check and uninstall leave the Orca-owned hook settings intact", t => {
  const r = runtime(t, { runner: "paseo" });
  put(r.w.home, ".agents/skills/self-loop/SKILL.md", "# Isolated skill marker\n");
  const foreign = { SessionStart: [{ type: "command", command: "orca-status session-start" }] };
  const file = put(r.p.product, ".agents/hooks.json", json({ "orca-status": foreign }));
  const hooks = action => r.run("self-loop.mjs", ["hooks", action, "--harness", "antigravity", "--scope", "workspace", "--config", r.p.config]);
  for (const action of ["install", "check", "uninstall"]) {
    status(hooks(action), 0);
    assert.deepEqual(readJson(file)["orca-status"], foreign);
  }
  assert.ok(!readJson(file)["self-loop"]);
});

test("ORCA-15 A9/A10: init consults the offline inventory, refuses absent models transactionally, and keeps unconfigured defaults unset", t => {
  const r = runtime(t, { runner: "paseo" });
  const records = join(r.w.dir, "new-records");
  const args = ["init", "--product", r.p.product, "--records", records, "--harness", "orca", "--provider", agent.provider, "--json"];
  const init = model => r.run("self-loop.mjs", [...args, "--actor-model", model], { cwd: r.p.product });
  const failed = init("missing-model");
  refused(failed);
  assert.match(output(failed), /missing-model/);
  assert.ok(!existsSync(join(records, "loop.json")));
  const { config } = jsonOutput(init(agent.model));
  const cfg = readJson(config);
  assert.equal(cfg.agents.actor.runner, "orca");
  assert.equal(cfg.agents.actor.provider, agent.provider);
  assert.equal(cfg.agents.actor.model, agent.model);
  assert.equal(cfg.agents.critic?.model, undefined);
  assert.equal(cfg.judgeIndependence, undefined);
  for (const verb of ["installed", "models"]) assert.ok(r.history().some(({ argv }) => argv[0] === "agent" && argv[1] === verb && argv.includes("--json")), verb);
});

test("ORCA-16 A9/A10: Paseo prepare and record still use native identity without invoking Orca", t => {
  const r = runtime(t, { runner: "paseo" });
  const prep = r.prepare("reviewer", { step: "reviewer-diagnosis" });
  const id = "native-paseo-reviewer";
  const tx = transcript(join(r.w.home, ".gemini", "antigravity-cli"), id, r.p.product, [user(0, promptOf(prep)), done(1)]);
  put(prep.ws, "out/report.md", "VERDICT: CONTINUE\n");
  jsonOutput(r.call(["record", "--ws", prep.ws, "--session", id, "--transcript", tx.transcriptPath]));
  const handoff = lines(r.w.git(r.p.records, "show", `HEAD:${handoffs}`)).at(-1);
  assert.equal(handoff.agent.runner, "paseo:antigravity");
  assert.equal(handoff.agent.session, id);
  assert.deepEqual(r.history(), []);
});
