// F-0024, P-0028, D-0016, R-0067-judge-frame-orca
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  classifyOrcaCommand, ORCA_LIMITS, ORCA_MAIL_KINDS, orcaAgySessionDirs, orcaBinary, orcaCliVersion, orcaInstalled, orcaLaunchArgv,
  orcaMailEnvelope, orcaModels, orcaPreambleKnown, orcaQuery, orcaTarget, orcaUserDataRoots, parseReply,
} from "../lib/orca.mjs";
import {
  launchClaimFile, launchReceiptFile, parseOrcaLaunchReceipt, readAttestedLaunch, runOrcaLaunch, scopeDigest, verifyOrcaVisibility,
} from "../lib/orca-launch.mjs";
import { isolatedEnv, mkTmp } from "./helpers.mjs";

const BAR = "─";
const FOOTER = BAR.repeat(60);
const TAIL = "[Agent mail. Status never wakes: reply to its message (orca orchestration reply --id <msg>); never send acknowledgements or thanks.]";
const header = (label, handle, kind, badge = "") => `${BAR.repeat(4)} From: ${label} (${handle})${badge} (${kind}) ${BAR.repeat(4)}`;
const mail = ({ label = "TERM_B39C", handle = "term_b39c", kind = "worker_done", badge = "", body = ["Done.", "[Payload: {\"taskId\":\"task_1\"}]"], eol = "\n" } = {}) =>
  [header(label, handle, kind, badge), "Subject: probe ok", ...body, FOOTER, "", TAIL].join(eol);
const root = t => mkTmp("self-loop-orca-", t);
const dir = (...parts) => { const p = join(...parts); mkdirSync(p, { recursive: true }); return p; };
const session = (base, name, mtime = null) => {
  const d = dir(base, "agy-sessions", name, "brain", "conv", ".system_generated", "logs");
  writeFileSync(join(d, "transcript_full.jsonl"), "{}\n");
  if (mtime !== null) for (const p of [join(base, "agy-sessions", name, "brain"), join(base, "agy-sessions", name)]) utimesSync(p, mtime / 1000, mtime / 1000);
  return join(base, "agy-sessions", name);
};
const reply = result => JSON.stringify({ ok: true, result });
const refusal = (code, message = code) => JSON.stringify({ ok: false, error: { code, message } });
const failed = (props) => Object.assign(new Error("orca failed"), props);
function fakeOrca(routes) {
  const calls = [];
  const execFile = (file, args, opts = {}) => {
    calls.push({ file, args, cwd: opts.cwd });
    const key = args.slice(0, 2).join(" ");
    const out = routes[key] ?? routes[args[0]];
    if (out === undefined) throw failed({ status: 1, stdout: refusal("unexpected_command") });
    if (typeof out === "function") return out(args, opts);
    if (out instanceof Error) throw out;
    return out;
  };
  return { execFile, calls, spawned: () => calls.filter(c => ["orchestration worker-start", "agent launch"].includes(c.args.slice(0, 2).join(" "))) };
}
const WORKER_START = { dispatchId: "ctx_1", taskId: "task_1", runId: "run_1", runCreated: true, state: "ready", agent: "antigravity",
  model: "gemini-2.5-pro", effort: "low", mode: "terminal", terminal: "term_1", workspace: "ws-1::/registered", next: "wait" };
const CHAT_LAUNCH = { outcome: { kind: "structured", sessionId: "sess-1", handle: "h-1", tabId: "tab-1" }, worktreeId: "ws-1::/registered",
  receipt: { mode: "structured" }, prompt: { delivery: "submit", outcome: "journaled", messageId: "msg-1" }, operationId: "op-1" };
const CTX = { orcaVersion: "1.4.304", cwd: "/registered", worktree: "current", provider: "antigravity", at: "2026-12-11T00:00:00.000Z" };

test("orcaBinary honours a nonempty ORCA_CLI_COMMAND", () => {
  assert.equal(orcaBinary({}), "orca");
  assert.equal(orcaBinary({ ORCA_CLI_COMMAND: "" }), "orca");
  assert.equal(orcaBinary({ ORCA_CLI_COMMAND: "/opt/orca/bin/orca-dev" }), "/opt/orca/bin/orca-dev");
  assert.ok(ORCA_LIMITS.launchTimeoutMs > ORCA_LIMITS.queryTimeoutMs);
});

test("orcaUserDataRoots orders, canonicalizes and deduplicates existing roots per platform", t => {
  const base = root(t), home = dir(base, "home"), a = dir(base, "a"), xdg = dir(base, "xdg");
  dir(xdg, "orca"); dir(home, ".config", "orca"); dir(home, "Library", "Application Support", "orca");
  symlinkSync(join(xdg, "orca"), join(base, "alias"));
  const env = { ORCA_USER_DATA: a, ORCA_USER_DATA_PATH: join(base, "alias"), XDG_CONFIG_HOME: xdg };
  assert.deepEqual(orcaUserDataRoots({ env, home, platform: "linux" }), [a, join(xdg, "orca"), join(home, ".config", "orca")]);
  assert.deepEqual(orcaUserDataRoots({ env: {}, home, platform: "darwin" }),
    [join(home, ".config", "orca"), join(home, "Library", "Application Support", "orca")]);
  assert.deepEqual(orcaUserDataRoots({ env: { ORCA_USER_DATA: join(base, "missing"), ORCA_USER_DATA_PATH: "relative", XDG_CONFIG_HOME: "" }, home, platform: "win32" }), []);
  if (process.getuid?.() !== 0) {
    chmodSync(a, 0o000);
    try { assert.deepEqual(orcaUserDataRoots({ env: { ORCA_USER_DATA: a }, home: join(base, "nohome"), platform: "linux" }), []); }
    finally { chmodSync(a, 0o755); }
  }
});

test("orcaAgySessionDirs keeps one level of brain-bearing sessions and bounds stale ones by mtime", t => {
  const base = root(t), data = dir(base, "data"), home = dir(base, "home");
  const fresh = session(data, "7e5aa83919f610c6badf98f2c32046e6");
  dir(data, "agy-sessions", "nobrain", "other");
  dir(data, "agy-sessions", "deep", "nested", "brain");
  writeFileSync(join(data, "agy-sessions", "file"), "x");
  dir(data, "agy-sessions", "fakebrain"); dir(base, "elsewhere");
  symlinkSync(join(base, "elsewhere"), join(data, "agy-sessions", "fakebrain", "brain"));
  symlinkSync(fresh, join(data, "agy-sessions", "alias"));
  const env = { ORCA_USER_DATA: data, ORCA_USER_DATA_PATH: data };
  assert.deepEqual(orcaAgySessionDirs({ env, home, platform: "linux" }), [fresh]);
  const old = Date.now() - 3_600_000;
  const stale = Array.from({ length: 200 }, (_, i) => session(data, `stale${String(i).padStart(3, "0")}`, old));
  for (const s of stale) chmodSync(join(s, "brain", "conv", ".system_generated", "logs", "transcript_full.jsonl"), 0o000);
  assert.equal(orcaAgySessionDirs({ env, home, platform: "linux" }).length, 201);
  assert.deepEqual(orcaAgySessionDirs({ env, home, platform: "linux", minMtimeMs: Date.now() - 60_000 }), [fresh]);
  assert.deepEqual(orcaAgySessionDirs({ env: {}, home, platform: "linux" }), []);
});

test("orcaMailEnvelope accepts whole Orca mail turns in LF or CRLF with one transport newline and TUI divider lines in the body", () => {
  const m = orcaMailEnvelope(mail());
  assert.deepEqual(m, { matched: true, label: "TERM_B39C", handle: "term_b39c", kind: "worker_done", subject: "probe ok",
    body: "Done.\n[Payload: {\"taskId\":\"task_1\"}]" });
  assert.equal(orcaMailEnvelope(mail({ eol: "\r\n" }) + "\r\n")?.kind, "worker_done");
  assert.equal(orcaMailEnvelope(mail() + "\n")?.matched, true);
  assert.equal(orcaMailEnvelope(mail({ label: "Reviewer (west) worker" }))?.label, "Reviewer (west) worker");
  for (const kind of ORCA_MAIL_KINDS) assert.equal(orcaMailEnvelope(mail({ kind }))?.kind, kind);
  assert.equal(orcaMailEnvelope(mail({ body: [] }))?.body, "");
  const live = { label: "TERM_E44C9678-6099-4055-A4D9-9CCF7EF890F3", handle: "term_e44c9678-6099-4055-a4d9-9ccf7ef890f3", kind: "escalation" };
  assert.deepEqual(orcaMailEnvelope(mail({ ...live, badge: " [HIGH]" })), { matched: true, ...live, subject: "probe ok",
    body: "Done.\n[Payload: {\"taskId\":\"task_1\"}]" });
  assert.equal(orcaMailEnvelope(mail({ badge: " [LOW]" }))?.kind, "worker_done");
  const screen = ["Blocked on the review.", BAR.repeat(120), "> ", BAR.repeat(120), "  ? for shortcuts"];
  assert.equal(orcaMailEnvelope(mail({ ...live, body: screen }))?.body, screen.join("\n"));
  for (const width of [1, 59, 61]) assert.equal(orcaMailEnvelope(mail({ body: [BAR.repeat(width)] }))?.kind, "worker_done", width);
});

test("orcaMailEnvelope fails closed on near-miss, quoted, truncated and concatenated mail", () => {
  const whole = mail();
  const lines = whole.split("\n");
  const rejected = {
    unknownKind: mail({ kind: "unobserved_kind" }), leadIn: `Please review this.\n${whole}`, trailing: `${whole}\nAnd compare it.`,
    twoNewlines: `${whole}\n\n`, quoted: lines.map(l => `> ${l}`).join("\n"), noTail: lines.slice(0, -1).join("\n"),
    openTail: whole.slice(0, -1), emptyTail: [...lines.slice(0, -1), "[Agent mail. ]"].join("\n"), concatenated: `${whole}\n${whole}`,
    footerInBody: mail({ body: ["a", FOOTER, "b"] }), headerInBody: mail({ body: [header("x", "y", "status")] }),
    noSubject: [lines[0], "Topic: x", ...lines.slice(2)].join("\n"), noBlank: [...lines.slice(0, -2), lines.at(-1)].join("\n"),
    spacedHandle: mail({ handle: "term 1" }), emptyLabel: mail({ label: " " }), mixedEol: whole.replace("\n", "\r\n"),
    mention: "Please inspect why the worker_done notice arrived twice.", shortFooter: whole.replace(FOOTER, BAR.repeat(59)),
    lowerBadge: mail({ badge: " [high]" }), openBadge: mail({ badge: " [HIGH" }), twoBadges: mail({ badge: " [HIGH] [LOW]" }),
    emptyBadge: mail({ badge: " []" }), unspacedBadge: mail({ badge: "[HIGH]" }), badgeWord: mail({ badge: " [HIGH] urgent" }),
    badgedUnknownKind: mail({ kind: "unobserved_kind", badge: " [HIGH]" }),
  };
  for (const [name, text] of Object.entries(rejected)) assert.equal(orcaMailEnvelope(text), null, name);
  assert.equal(orcaMailEnvelope(null), null);
});

test("orcaPreambleKnown screens the dispatched-worker preamble only", () => {
  const preamble = "You are working inside Orca, a multi-agent IDE. You are a dispatched worker.\nTask ID: task_1\n=== CLI COMMANDS ===\n---\n=== TASK ===\n";
  assert.equal(orcaPreambleKnown(preamble), true);
  assert.equal(orcaPreambleKnown(preamble.replace(/\n/g, "\r\n")), true);
  assert.equal(orcaPreambleKnown(`${preamble}extra prose\n`), false);
  assert.equal(orcaPreambleKnown(`Note: ${preamble}`), false);
  assert.equal(orcaPreambleKnown(""), false);
  assert.equal(orcaPreambleKnown(undefined), false);
});

test("classifyOrcaCommand recognizes spawn, completion, read and unknown verbs behind shell wrappers", () => {
  const cases = [
    ["orca orchestration worker-start --spec-file /w/child-prompt.md --worktree current --agent claude --json", "spawn"],
    ["orca agent launch --agent=codex --surface chat --prompt hi", "spawn"],
    ["orca worktree create --agent claude feature", "spawn"],
    ["orca worktree create --agent= feature", "spawn"],
    ["orca worktree create feature", "unknown"],
    ["FOO=1 env -u HOME -i BAR=2 -- command exec /usr/local/bin/orca agent launch --agent claude", "spawn"],
    ["orca agent launch --prompt --help --agent claude", "spawn"],
    ["exec -a lead -c orca orchestration worker-start --agent claude", "spawn"],
    ["command -p -- orca agent launch --agent claude", "spawn"],
    ["command -v orca", "none"],
    ["orca agent launch --help", "read"],
    ["orca orchestration worker-start -h", "read"],
    ["orca orchestration send --type worker_done --subject done", "complete"],
    ["orca orchestration send --type=escalation", "complete"],
    ["orca orchestration send --type status --subject s", "unknown"],
    ["orca orchestration send --subject s", "unknown"],
    ["orca orchestration ask --question q", "complete"],
    ["orca orchestration check --terminal t", "complete"],
    ["orca orchestration reply --id m", "complete"],
    ["orca orchestration task-update --note n", "complete"],
    ["orca agent show orca_session_id:1 --json", "read"],
    ["orca agent --json list", "read"],
    ["orca orchestration worker-show --dispatch ctx_1 --json", "read"],
    ["orca worktree current --json", "read"],
    ["orca status --json", "read"],
    ["orca", "read"],
    ["orca orchestration teleport", "unknown"],
    ["orca mystery", "unknown"],
    ["echo orca agent launch", "none"],
    ["orcas agent launch", "none"],
    ["", "none"],
  ];
  for (const [line, kind] of cases) assert.equal(classifyOrcaCommand(line.split(" ").filter(Boolean), { env: {} }).kind, kind, line);
  assert.deepEqual(classifyOrcaCommand("orca orchestration worker-start --spec-file /w/c.md --worktree=current --agent claude".split(" "), { env: {} }),
    { kind: "spawn", group: "orchestration", verb: "worker-start", agent: "claude", specFile: "/w/c.md", prompt: null, worktree: "current" });
  assert.equal(classifyOrcaCommand(["orca-dev", "agent", "launch"], { env: { ORCA_CLI_COMMAND: "/opt/bin/orca-dev" } }).kind, "spawn");
  assert.equal(classifyOrcaCommand(["orca-dev", "agent", "launch"], { env: {} }).kind, "none");
  assert.equal(classifyOrcaCommand([{ value: "orca" }, { value: "agent" }, { value: "wait" }], { env: {} }).kind, "read");
  assert.equal(classifyOrcaCommand(["orca", "orchestration", "send", "--type", "worker_done"], { env: {} }).type, "worker_done");
});

test("orcaLaunchArgv launches every role, reviewer included, through worker-start --keep-open", () => {
  const worker = { role: "critic", ws: "/work/R-0001", agent: { provider: "claude", model: "opus", effort: "high" } };
  assert.deepEqual(orcaLaunchArgv(worker, { env: {} }), { runner: "orca", surface: "worker", worktree: "current", argv: ["orca", "orchestration",
    "worker-start", "--environment", "local", "--spec-file", "/work/R-0001/child-prompt.md", "--worktree", "current", "--agent", "claude",
    "--model", "opus", "--effort", "high", "--keep-open", "--json"] });
  const reviewer = { role: "reviewer", ws: "/work/R-0002", target: { provider: "antigravity" } };
  assert.deepEqual(orcaLaunchArgv(reviewer, { worktree: "review [A]", env: { ORCA_CLI_COMMAND: "/b/orca" } }),
    { runner: "orca", surface: "worker", worktree: "review [A]", argv: ["/b/orca", "orchestration", "worker-start", "--environment", "local",
      "--spec-file", "/work/R-0002/child-prompt.md", "--worktree", "review [A]", "--agent", "antigravity", "--keep-open", "--json"] });
  for (const role of ["actor", "critic", "judge", "reviewer"]) assert.equal(orcaLaunchArgv({ ...worker, role }, { env: {} }).argv.includes("--keep-open"), true, role);
  assert.deepEqual(orcaTarget({ provider: "codex" }), { provider: "codex", model: null, effort: null });
  assert.throws(() => orcaLaunchArgv({ ...reviewer, ws: null }, { env: {} }), /absolute/);
  assert.throws(() => orcaLaunchArgv({ ...worker, role: "lead" }, { env: {} }), /no Orca launch surface/);
  assert.throws(() => orcaLaunchArgv({ ...worker, ws: "relative" }, { env: {} }), /absolute/);
  assert.throws(() => orcaLaunchArgv({ role: "actor", ws: "/w" }, { env: {} }), /provider/);
});

test("orcaInstalled, orcaModels and orcaCliVersion read structured inventory through an injected executor", () => {
  const ok = fakeOrca({ "agent installed": reply([{ id: "antigravity" }, { id: "claude" }]), "agent models": reply({ models: [{ id: "gemini-2.5-pro" }, "opus"] }),
    status: reply({ runtime: { appVersion: "1.4.304" } }) });
  assert.deepEqual(orcaInstalled({ execFile: ok.execFile, env: {} }), { ok: true, agents: ["antigravity", "claude"], error: null });
  assert.deepEqual(orcaModels("antigravity", { execFile: ok.execFile, env: {} }), { ok: true, models: ["gemini-2.5-pro", "opus"], error: null });
  assert.deepEqual(ok.calls.map(c => c.args), [["agent", "installed", "--json"], ["agent", "models", "--agent", "antigravity", "--json"]]);
  assert.equal(orcaCliVersion({ execFile: ok.execFile, env: {} }), "1.4.304");
  assert.equal(orcaCliVersion({ execFile: ok.execFile, env: { ORCA_VERSION: "2.0.0", ORCA_APP_VERSION: "2.1.0" } }), "2.1.0");
  const old = fakeOrca({ "--version": "orca 1.4.300\n" });
  assert.equal(orcaCliVersion({ execFile: old.execFile, env: {} }), "1.4.300");
  const gone = fakeOrca({ "agent installed": failed({ code: "ENOENT" }), "agent models": failed({ status: 1, stdout: refusal("unknown_agent", "no such agent") }) });
  assert.equal(orcaInstalled({ execFile: gone.execFile, env: {} }).ok, false);
  assert.deepEqual(orcaModels("x", { execFile: gone.execFile, env: {} }), { ok: false, models: [], error: "no such agent" });
  assert.equal(orcaModels("", { execFile: gone.execFile, env: {} }).ok, false);
  assert.equal(orcaCliVersion({ execFile: gone.execFile, env: {} }), null);
  assert.equal(orcaQuery(["status"], { execFile: () => "not json", env: {} }).code, "malformed");
  assert.equal(orcaInstalled({ execFile: () => reply({}), env: {} }).ok, false);
  assert.equal(parseReply("[1]"), null);
});

test("parseOrcaLaunchReceipt normalizes worker and chat replies and rejects every malformed variant", () => {
  const worker = parseOrcaLaunchReceipt("worker", reply(WORKER_START), CTX);
  assert.deepEqual(worker, { ok: true, launch: { version: 1, runner: "orca", surface: "worker", ...CTX, dispatchId: "ctx_1", taskId: "task_1",
    runId: "run_1", mode: "terminal", terminal: "term_1", workspace: "ws-1::/registered" } });
  assert.ok(!Object.hasOwn(worker.launch, "sessionId"));
  const { terminal, ...chatMode } = WORKER_START;
  assert.equal(parseOrcaLaunchReceipt("worker", reply({ ...chatMode, mode: "chat" }), CTX).launch.terminal, null);
  assert.deepEqual(parseOrcaLaunchReceipt("chat", reply(CHAT_LAUNCH), CTX).launch, { version: 1, runner: "orca", surface: "chat", ...CTX,
    sessionId: "sess-1", handle: "h-1", tabId: "tab-1", worktreeId: "ws-1::/registered", operationId: "op-1", messageId: "msg-1" });
  const bad = {
    terminalless: ["worker", reply({ ...chatMode, mode: "terminal" })], mode: ["worker", reply({ ...WORKER_START, mode: "headless" })],
    provider: ["worker", reply({ ...WORKER_START, agent: "codex" })], noRun: ["worker", reply({ ...WORKER_START, runId: "" })],
    unstructured: ["chat", reply({ ...CHAT_LAUNCH, outcome: { ...CHAT_LAUNCH.outcome, kind: "terminal" } })],
    unjournaled: ["chat", reply({ ...CHAT_LAUNCH, prompt: { ...CHAT_LAUNCH.prompt, outcome: "queued" } })],
    nullResult: ["worker", reply(null)], text: ["chat", "started"], surface: ["tab", reply(WORKER_START)],
  };
  for (const [name, [surface, raw]] of Object.entries(bad)) assert.equal(parseOrcaLaunchReceipt(surface, raw, CTX).ok, false, name);
  assert.equal(parseOrcaLaunchReceipt("worker", reply(WORKER_START), { ...CTX, at: "yesterday" }).ok, false);
  assert.deepEqual(parseOrcaLaunchReceipt("worker", refusal("selector_not_found", "No Orca workspace"), CTX),
    { ok: false, code: "selector_not_found", reason: "No Orca workspace", refused: true });
});

function prepared(t, role = "actor") {
  const base = root(t), ws = dir(base, "work", "R-0001-actor"), caller = dir(base, "registered");
  const snapshotPath = join(dir(base, "work", ".prepared"), "R-0001-actor.json");
  writeFileSync(snapshotPath, JSON.stringify({ manifest: "m", task: "t", prompt: "p", scope: ["/records", "/product", "v1"] }));
  const prep = { role, ws, agent: { provider: "antigravity", model: "gemini-2.5-pro", effort: "low" } };
  return { base, ws, caller, snapshotPath, prep, at: new Date("2026-12-11T00:00:00Z") };
}
const launchWith = (p, orca, extra = {}) => runOrcaLaunch({ prep: p.prep, snapshotPath: p.snapshotPath,
  cwd: p.caller, execFile: orca.execFile, env: { ORCA_APP_VERSION: "1.4.304" }, now: () => p.at, ...extra });

test("runOrcaLaunch spawns once from the caller cwd and persists a receipt bound to the preparation", t => {
  const p = prepared(t), orca = fakeOrca({ "orchestration worker-start": reply(WORKER_START) });
  const first = launchWith(p, orca);
  assert.equal(first.ok, true);
  assert.equal(first.alreadyLaunched, false);
  assert.deepEqual(first.launch, { version: 1, runner: "orca", surface: "worker", at: "2026-12-11T00:00:00.000Z", orcaVersion: "1.4.304", cwd: p.caller,
    worktree: "current", provider: "antigravity", dispatchId: "ctx_1", taskId: "task_1", runId: "run_1", mode: "terminal", terminal: "term_1",
    workspace: "ws-1::/registered" });
  assert.equal(orca.spawned()[0].cwd, p.caller);
  assert.ok(orca.spawned()[0].args.includes(join(p.ws, "child-prompt.md")));
  const second = launchWith(p, orca);
  assert.deepEqual([second.ok, second.alreadyLaunched, orca.spawned().length], [true, true, 1]);
  const expectedScopeDigest = scopeDigest(["/records", "/product", "v1"]);
  assert.equal(readAttestedLaunch(p.snapshotPath, { expectedScopeDigest }).ok, true);
  assert.equal(readAttestedLaunch(p.snapshotPath, { expectedScopeDigest: scopeDigest(["/other"]) }).code, "scope");
  assert.equal(JSON.parse(readFileSync(launchClaimFile(p.snapshotPath), "utf8")).state, "launched");
});

test("readAttestedLaunch refuses absent, copied, edited and corrupt receipts", t => {
  const p = prepared(t), orca = fakeOrca({ "orchestration worker-start": reply(WORKER_START) });
  assert.equal(readAttestedLaunch(p.snapshotPath).code, "absent");
  launchWith(p, orca);
  const other = join(p.base, "work", ".prepared", "R-0002-actor.json");
  writeFileSync(other, JSON.stringify({ manifest: "other" }));
  writeFileSync(launchReceiptFile(other), readFileSync(launchReceiptFile(p.snapshotPath)));
  assert.equal(readAttestedLaunch(other).code, "foreign");
  assert.equal(launchWith({ ...p, snapshotPath: other }, orca).ok, false);
  const saved = JSON.parse(readFileSync(launchReceiptFile(p.snapshotPath), "utf8"));
  writeFileSync(launchReceiptFile(p.snapshotPath), JSON.stringify({ ...saved, launch: { ...saved.launch, dispatchId: "ctx_forged" } }));
  assert.equal(readAttestedLaunch(p.snapshotPath).code, "tampered");
  writeFileSync(launchReceiptFile(p.snapshotPath), "{");
  assert.equal(readAttestedLaunch(p.snapshotPath).code, "corrupt");
  writeFileSync(launchReceiptFile(p.snapshotPath), JSON.stringify(saved));
  assert.equal(readAttestedLaunch(p.snapshotPath).ok, true);
  rmSync(p.snapshotPath);
  assert.equal(readAttestedLaunch(p.snapshotPath).code, "unprepared");
  assert.equal(orca.spawned().length, 1);
});

test("runOrcaLaunch releases the claim on confirmed no-start and retries cleanly", t => {
  const p = prepared(t, "reviewer");
  let response = failed({ status: 1, stdout: refusal("selector_not_found", "No Orca workspace contains the current directory") });
  const orca = fakeOrca({ "orchestration worker-start": () => { if (response instanceof Error) throw response; return response; } });
  const refused = launchWith(p, orca, { worktree: "nope" });
  assert.deepEqual([refused.ok, refused.pending, refused.code], [false, false, "selector_not_found"]);
  assert.match(refused.recovery, /--worktree/);
  assert.equal(readAttestedLaunch(p.snapshotPath).code, "absent");
  response = failed({ code: "ENOENT" });
  assert.equal(launchWith(p, orca).code, "orca_missing");
  response = reply(WORKER_START);
  const ok = launchWith(p, orca);
  assert.deepEqual([ok.launch.surface, ok.launch.dispatchId], ["worker", "ctx_1"]);
  assert.deepEqual(orca.spawned().at(-1).args.slice(-2), ["--keep-open", "--json"]);
  assert.equal(orca.spawned().length, 3);
  assert.equal(launchWith(p, fakeOrca({}), { env: {} }).alreadyLaunched, true);
});

test("runOrcaLaunch retains the claim when Orca may have started and never spawns twice", t => {
  for (const outcome of [failed({ signal: "SIGTERM", code: "ETIMEDOUT" }), failed({ status: 1, stdout: "" }), reply(null), reply({ ...WORKER_START, taskId: 7 })]) {
    const p = prepared(t);
    const orca = fakeOrca({ "orchestration worker-start": () => { if (outcome instanceof Error) throw outcome; return outcome; } });
    const first = launchWith(p, orca);
    assert.deepEqual([first.ok, first.pending, first.code], [false, true, "launch-uncertain"]);
    assert.match(first.recovery, /\borca orchestration worker-list --json\b/);
    const again = launchWith(p, orca);
    assert.deepEqual([again.code, orca.spawned().length], ["launch-uncertain", 1]);
    assert.equal(readAttestedLaunch(p.snapshotPath).code, "absent");
  }
  const p = prepared(t), orca = fakeOrca({ "orchestration worker-start": reply(WORKER_START) });
  writeFileSync(launchClaimFile(p.snapshotPath), JSON.stringify({ state: "launching", pid: process.ppid }));
  assert.equal(launchWith(p, orca).code, "launch-in-progress");
  assert.equal(launchWith(p, orca, { env: {}, execFile: fakeOrca({}).execFile }).code, "launch-in-progress");
  rmSync(launchClaimFile(p.snapshotPath));
  assert.equal(launchWith(p, fakeOrca({}), { env: {} }).code, "orca_missing");
  assert.equal(launchWith({ ...p, prep: { ...p.prep, role: "lead" } }, orca).code, "invalid-preparation");
  assert.equal(launchWith({ ...p, snapshotPath: join(p.base, "none.json") }, orca).code, "unprepared");
  assert.equal(orca.spawned().length, 0);
});

const workerLaunch = parseOrcaLaunchReceipt("worker", reply(WORKER_START), CTX).launch;
const chatLaunch = parseOrcaLaunchReceipt("chat", reply(CHAT_LAUNCH), CTX).launch;
const SHOW = { dispatchId: "ctx_1", taskId: "task_1", runId: "run_1", state: "completed", stage: "done", liveness: "exited", mode: "terminal",
  terminal: "term_1", workspace: "ws-1::/registered" };
const ROW = { orcaSessionId: "orca-9", kind: "terminal", agent: "antigravity", workspace: "ws-1::/registered", title: "worker-task_1" };

test("verifyOrcaVisibility corroborates chat sessions by ID, provider and worktree from the launch cwd", () => {
  const show = { orcaSessionId: "sess-1", kind: "chat", agent: "antigravity", state: "done", worktreeId: "ws-1::/registered" };
  const orca = fakeOrca({ "agent show": reply(show) });
  const seen = verifyOrcaVisibility(chatLaunch, { execFile: orca.execFile, env: {}, cwd: "/ignored" });
  assert.deepEqual([seen.ok, seen.surface, seen.state, seen.orcaSessionId], [true, "chat", "done", "sess-1"]);
  assert.deepEqual(orca.calls[0], { file: "orca", args: ["agent", "show", "orca_session_id:sess-1", "--json"], cwd: "/registered" });
  const wrong = verifyOrcaVisibility(chatLaunch, { execFile: fakeOrca({ "agent show": reply({ ...show, agent: "claude" }) }).execFile, env: {} });
  assert.deepEqual([wrong.ok, wrong.pending, wrong.code], [false, false, "visibility-mismatch"]);
  const missing = verifyOrcaVisibility(chatLaunch, { execFile: fakeOrca({ "agent show": failed({ status: 1, stdout: refusal("not_found") }) }).execFile, env: {} });
  assert.deepEqual([missing.ok, missing.pending, missing.code], [false, false, "visibility-missing"]);
  assert.match(missing.recovery, /orca agent show orca_session_id:sess-1/);
  const down = verifyOrcaVisibility(chatLaunch, { execFile: fakeOrca({ "agent show": failed({ code: "ENOENT" }) }).execFile, env: {} });
  assert.deepEqual([down.pending, down.code], [true, "visibility-unavailable"]);
  assert.equal(verifyOrcaVisibility({ ...chatLaunch, sessionId: "" }, { execFile: orca.execFile, env: {} }).code, "launch-invalid");
});

test("verifyOrcaVisibility accepts a terminal dispatch without a session and resolves sessions only by corroborated rows", () => {
  const listed = fakeOrca({ "orchestration worker-show": reply(SHOW), "agent list": reply([ROW, { ...ROW, orcaSessionId: "other", workspace: "ws-2::/x" }]) });
  const seen = verifyOrcaVisibility(workerLaunch, { execFile: listed.execFile, env: {} });
  assert.deepEqual([seen.ok, seen.state, seen.orcaSessionId, seen.evidence.terminal], [true, "completed", "orca-9", "term_1"]);
  assert.deepEqual(listed.calls[0].args, ["orchestration", "worker-show", "--dispatch", "ctx_1", "--json"]);
  const unlisted = fakeOrca({ "orchestration worker-show": reply(SHOW), "agent list": failed({ code: "ENOENT" }) });
  assert.deepEqual([verifyOrcaVisibility(workerLaunch, { execFile: unlisted.execFile, env: {} }).ok, verifyOrcaVisibility(workerLaunch, { execFile: unlisted.execFile, env: {} }).orcaSessionId], [true, null]);
  const titleOnly = fakeOrca({ "orchestration worker-show": reply(SHOW), "agent list": reply([{ ...ROW, agent: "claude" }]) });
  assert.equal(verifyOrcaVisibility(workerLaunch, { execFile: titleOnly.execFile, env: {} }).orcaSessionId, null);
  const ambiguous = fakeOrca({ "orchestration worker-show": reply(SHOW), "agent list": reply({ agents: [ROW, { ...ROW, orcaSessionId: "dup" }] }) });
  assert.equal(verifyOrcaVisibility(workerLaunch, { execFile: ambiguous.execFile, env: {} }).orcaSessionId, null);
  for (const change of [{ terminal: "term_2" }, { taskId: "task_9" }, { dispatchId: "ctx_9" }, { workspace: "ws-2::/x" }, { terminal: undefined }]) {
    const r = verifyOrcaVisibility(workerLaunch, { execFile: fakeOrca({ "orchestration worker-show": reply({ ...SHOW, ...change }) }).execFile, env: {} });
    assert.deepEqual([r.ok, r.code], [false, "visibility-mismatch"], JSON.stringify(change));
  }
  const chatWorker = { ...workerLaunch, mode: "chat", terminal: null };
  const pending = verifyOrcaVisibility(chatWorker, { execFile: fakeOrca({ "orchestration worker-show": reply({ ...SHOW, mode: "chat", terminal: null }), "agent list": reply([]) }).execFile, env: {} });
  assert.deepEqual([pending.ok, pending.pending, pending.code], [false, true, "worker-chat-unresolved"]);
  const resolved = verifyOrcaVisibility(chatWorker, { execFile: fakeOrca({ "orchestration worker-show": reply({ ...SHOW, mode: "chat", terminal: null }),
    "agent list": reply([{ ...ROW, kind: "chat", dispatchId: "ctx_1" }]) }).execFile, env: {} });
  assert.deepEqual([resolved.ok, resolved.orcaSessionId], [true, "orca-9"]);
});

test("isolatedEnv scrubs inherited Orca, Antigravity and XDG overrides", () => {
  const keys = ["ORCA_USER_DATA", "ORCA_USER_DATA_PATH", "ORCA_AGENT_SESSION_ID", "ORCA_STRUCTURED_SESSION", "ORCA_CLI_COMMAND", "ORCA_ENVIRONMENT",
    "ORCA_PAIRING_CODE", "ORCA_APP_VERSION", "ORCA_VERSION", "ANTIGRAVITY_APP_DATA_DIR", "ANTIGRAVITY_HOME", "GEMINI_HOME", "XDG_CONFIG_HOME"];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  try {
    for (const k of keys) process.env[k] = "/inherited";
    const env = isolatedEnv({ ORCA_USER_DATA: "/injected" });
    assert.deepEqual(keys.filter(k => env[k] !== undefined), ["ORCA_USER_DATA"]);
    assert.equal(env.ORCA_USER_DATA, "/injected");
  } finally {
    for (const k of keys) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});
