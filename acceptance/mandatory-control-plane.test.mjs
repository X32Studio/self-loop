// D-0060, D-0061, design/mandatory-control-plane.md#5
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { lookupSuiteReceipt, stageSuiteWorkspace, suiteStore } from "../scripts/suite-green.mjs";
import { verifyProvenance } from "../scripts/lib/provenance.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), ".."), SCRIPTS = join(REPO_ROOT, "scripts");
const cli = name => join(SCRIPTS, `${name}.mjs`);
const BRIEFS = { shared: "engines/shared.md", critic: "engines/critic.md", actor: "engines/actor.md", judge: "engines/judge.md", reviewer: "engines/frame-reviewer.md" };
const SUITE_CMD = "node --test acceptance/smoke.test.mjs";

function makeDir(t, prefix) { const d = realpathSync(mkdtempSync(join(tmpdir(), prefix))); t.after(() => rmSync(d, { recursive: true, force: true })); return d; }
function put(root, rel, content) { const abs = join(root, rel); mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, content); return abs; }
function cleanEnv(extra = {}) {
  const env = { ...process.env }, gid = { GIT_AUTHOR_NAME: "MCP-Critic", GIT_AUTHOR_EMAIL: "critic@example.invalid", GIT_COMMITTER_NAME: "MCP-Critic", GIT_COMMITTER_EMAIL: "critic@example.invalid" };
  for (const k of ["NODE_OPTIONS", "SELF_LOOP_OWNER_STORE", "SELF_LOOP_CONFIG", "NODE_TEST_CONTEXT", "GEMINI_HOME", "ANTIGRAVITY_APP_DATA_DIR", "ANTIGRAVITY_LS_VERSION", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]) delete env[k];
  return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file", GIT_TERMINAL_PROMPT: "0", ...gid, SELF_LOOP_ADAPTERS: "none", LC_ALL: "C", TZ: "UTC", ...extra };
}
const git = (repo, env, ...args) => execFileSync("git", ["-C", repo, "--no-replace-objects", ...args], { encoding: "utf8", env }).trim();
const commitAll = (repo, env, msg) => { git(repo, env, "add", "-A"); git(repo, env, "commit", "-qm", msg); return git(repo, env, "rev-parse", "HEAD"); };
function initRepo(t, env, files, prefix) { const d = makeDir(t, prefix); git(d, env, "init", "-q", "-b", "main"); for (const [k, v] of Object.entries(files)) put(d, k, v); commitAll(d, env, "init"); return d; }
const runNode = (script, args, env, { cwd = REPO_ROOT, input = undefined } = {}) => spawnSync(process.execPath, [script, ...args], { cwd, env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, ...(input !== undefined ? { input } : {}) });
const planText = (id, packages, { scope = "v1/mcp", phase = "v1", supersedes = null } = {}) => [`# ${id} Plan`, `scope: ${scope}`, `phase: ${phase}`, ...(supersedes ? [`supersedes: ${supersedes}`] : []), "",
  ...packages.flatMap(p => [`## ${p.id}`, `role: ${p.role}`, `handoff: ${p.handoff}`, `authority: ${p.authority ?? "D-0060"}`, `goal: ${p.goal ?? p.id}`, `files: ${(p.files ?? []).join(", ")}`,
    `interface: ${p.interface ?? "design/mcp.md#1"}`, `acceptance: ${p.acceptance ?? SUITE_CMD}`, `needs: ${(p.needs ?? []).join(", ")}`, ...(p.reviews ? [`reviews: ${p.reviews.join(", ")}`] : []), ""])].join("\n");

function setupWorld(t, opts = {}) {
  const root = makeDir(t, "mcp-world-"), home = join(root, "home"), codexHome = join(home, ".codex"), claudeDir = join(home, ".claude"), loadDir = join(root, "load"), workDir = join(root, "work"), storeDir = join(root, "owner-store"), bare = join(root, "origin.git");
  for (const d of [home, codexHome, claudeDir, loadDir, workDir, storeDir, bare]) mkdirSync(d, { recursive: true });
  const env = cleanEnv({ HOME: home, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeDir, SELF_LOOP_LOAD_DIR: loadDir, SELF_LOOP_OWNER_STORE: storeDir });
  git(bare, env, "init", "-q", "--bare");
  const smoke = 'import assert from "node:assert/strict";\nimport test from "node:test";\ntest("smoke", () => { assert.equal(1, 1); });\n';
  const product = initRepo(t, env, { VERSION: "0.9.0\n", "README.md": "# MCP Product\n", "src/a.mjs": "export const a = 1;\n", "src/b.mjs": "export const b = 2;\n", "acceptance/smoke.test.mjs": smoke, ...(opts.productFiles ?? {}) }, "mcp-product-");
  if (opts.withHooks) {
    cpSync(SCRIPTS, join(product, "scripts"), { recursive: true, filter: p => p !== join(SCRIPTS, "test") });
    cpSync(join(REPO_ROOT, ".githooks"), join(product, ".githooks"), { recursive: true });
    for (const h of ["pre-push", "pre-commit"]) chmodSync(join(product, ".githooks", h), 0o755);
    commitAll(product, env, "install hooks and scripts");
  }
  const baseline = git(product, env, "rev-parse", "HEAD");
  git(product, env, "remote", "add", "origin", bare); git(product, env, "branch", "-f", "loop/v1", baseline); git(product, env, "checkout", "-q", "loop/v1");
  const paseoCodex = { runner: "paseo", provider: "codex", model: "gpt-5.4" }, agents = opts.agents ?? { critic: paseoCodex, actor: paseoCodex, judge: { runner: "paseo", provider: "claude", model: "claude-haiku-4-5" }, reviewer: { runner: "paseo", provider: "claude", model: "claude-sonnet-4-6" } };
  const records = initRepo(t, env, {
    "README.md": "# MCP Records\n", "records.json": "{}\n", "purpose/P-0001.md": "# P-0001 Control Plane\n\nstatus: active\n",
    "decisions/D-0060.md": "# D-0060 Owner Decision\n\nid: D-0060\nby: owner\nstatus: active\n", "decisions/D-0099.md": "# D-0099 Unbacked Lead Decision\n\nid: D-0099\nby: lead\nstatus: active\n",
    "design/mcp.md": "# MCP Design\n\n## 1\nContract.\n", "blueprint/F-0004.md": "# F-0004 Provenance\n\nid: F-0004\nphase: v1\nrequirements: P-0001\n",
    "metrics/blueprint.jsonl": JSON.stringify({ feature: "F-0004", phase: "v1", status: "building", time: "2026-11-24T00:00:00Z", by: "lead", note: "start", evidence: {} }) + "\n",
    "metrics/handoffs.jsonl": frameRow(1, "2026-11-24T00:00:00Z", "paseo:claude", "claude-sonnet-4-6"),
    "metrics/trajectory.jsonl": "", "rounds/0001-reviewer-frame.md": "# R-0001-reviewer-frame\n\nFrame.\n",
    ...Object.fromEntries(Object.values(BRIEFS).map(p => [p, `# ${p}\n\nBrief.\n`])),
  }, "mcp-records-");
  const owns = { actor: ["src"], critic: ["acceptance"] }, gates = { remote: "origin", require: [], suite: opts.suite ?? SUITE_CMD, format: "node-test" };
  const loopConfig = { product, records, workDir, phase: "v1", branch: "loop/v1", briefs: BRIEFS, agents, owns, protected: ["main"], gates, provenanceBaseline: baseline, ...(opts.cadence ? { cadence: opts.cadence } : {}) };
  put(records, "loop.json", JSON.stringify(loopConfig, null, 2) + "\n");
  runNode(cli("records-check"), ["--repo", records, "--write"], env);
  commitAll(records, env, "commit loop.json and index");
  put(storeDir, "README.md", "# Store\n");
  put(storeDir, "products.json", JSON.stringify({ roots: [root], products: [{ name: "mcp", records }], maxLoadRatio: 1e9, minAvailableMemoryGB: 0 }, null, 2) + "\n");
  git(storeDir, env, "init", "-q", "-b", "main");
  commitAll(storeDir, env, "register product");
  return { root, env, product, records, bare, workDir, storeDir, codexHome, claudeDir, baseline, configPath: join(records, "loop.json"), loopConfig };
}

function writeTranscript(w, ws, sid, prompt, cwd, { claude = false, model = "claude-haiku-4-5" } = {}) {
  const { preparedAt } = JSON.parse(readFileSync(join(ws, "call.json"), "utf8")), now = new Date(preparedAt + 1000), ts = now.toISOString(), sec = Math.ceil((preparedAt + 1000) / 1000);
  const dir = claude ? join(w.claudeDir, "projects", "mcp-project") : join(w.codexHome, "sessions", String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0"));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, claude ? `${sid}.jsonl` : `rollout-${sid}-${Math.random().toString(16).slice(2)}.jsonl`);
  const rows = claude
    ? [{ type: "user", sessionId: sid, cwd, timestamp: ts, message: { role: "user", content: prompt } },
       { type: "assistant", sessionId: sid, timestamp: ts, message: { role: "assistant", model, stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] } }, { type: "result", subtype: "success", sessionId: sid, is_error: false, timestamp: ts }]
    : [{ timestamp: ts, type: "session_meta", payload: { cwd, id: sid } }, { timestamp: ts, type: "turn_context", payload: { cwd, model: "gpt-5.4" } },
       { timestamp: ts, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: prompt }] } }, { timestamp: ts, type: "event_msg", payload: { type: "task_complete" } }];
  writeFileSync(file, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  utimesSync(file, sec, sec);
}
const writeTask = (w, name, features = "F-0004") => put(w.workDir, `tasks/${name}.md`, `features: ${features}\n\n# ${name}\n\nDo ${name}.\n`);
const commitPlan = (w, id, packages, opts = {}) => { put(w.records, `plans/${id}.md`, planText(id, packages, opts)); runNode(cli("records-check"), ["--repo", w.records, "--write"], w.env); return commitAll(w.records, w.env, `commit ${id}`); };
function guardCheck(w, tool, args, harness = "antigravity") {
  const payload = harness === "antigravity" ? { hookEventName: "PreToolUse", conversationId: "lead-conv", cwd: w.product, toolCall: { name: tool, args } } : { hookEventName: "PreToolUse", cwd: w.product, tool_name: tool, tool_input: args };
  const r = runNode(cli("lead-guard"), [...(harness === "antigravity" ? ["--harness", "antigravity"] : []), "--product", w.product, "--workspaces", w.workDir, "--records", w.records], w.env, { input: JSON.stringify(payload) });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim() ? JSON.parse(r.stdout) : null;
}
const callArgs = (w, role, { round = 2, step, plan, pkg, base, taskName, features, dryRun = false, cfg = w.configPath } = {}) =>
  [cfg, role, "--round", String(round), ...(step ? ["--step", step] : []), ...(plan ? ["--plan", plan] : []), ...(pkg ? ["--package", pkg] : []), ...(base ? ["--base", base] : []), "--task", writeTask(w, taskName ?? (step || `${role}-${round}`), features), dryRun ? "--dry-run" : "--prepare"];
const callRun = (w, role, opts) => runNode(cli("call"), callArgs(w, role, opts), w.env);
const prepCall = (w, role, opts) => { const r = callRun(w, role, opts); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
const stageWs = (w, ws, { report = "Done.\n", pub, claude = false, sid, model, files = {}, prompt, wt } = {}) => {
  for (const [k, v] of Object.entries(files)) put(wt, k, v);
  put(ws, "out/report.md", report);
  if (pub) put(ws, "out/public.md", pub);
  writeTranscript(w, ws, sid, prompt, claude && model ? ws : wt, { claude, model });
};
const finishCall = (w, ws, opts) => { stageWs(w, ws, opts); const r = runNode(cli("call"), [opts.cfg ?? w.configPath, "record", "--ws", ws], w.env); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
function countedSuite(t, prefix, opts = {}) {
  const dir = makeDir(t, prefix), log = join(dir, "runs.log"), wait = opts.delayMs ? `await new Promise(r => setTimeout(r, ${opts.delayMs})); ` : "";
  const failJson = JSON.stringify(opts.failRuns ?? (opts.ok === false ? [1, 2, 3] : []));
  const body = ['import assert from "node:assert/strict";', 'import { appendFileSync, readFileSync } from "node:fs";', 'import test from "node:test";', `const failRuns = new Set(${failJson});`,
    `test("counted", async () => { appendFileSync(${JSON.stringify(log)}, "run\\n"); const n = readFileSync(${JSON.stringify(log)}, "utf8").split("\\n").filter(Boolean).length; ${wait}assert.equal(failRuns.has(n), false); });`].join("\n") + "\n";
  return { body, count: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0) };
}
function setupSuiteWorld(t, prefix, suiteOpts, packages, scope) {
  const suite = countedSuite(t, prefix, suiteOpts), w = setupWorld(t, { productFiles: { "acceptance/smoke.test.mjs": suite.body } });
  commitPlan(w, "PL-0001", packages, { scope });
  return { w, suite };
}
const receiptHash = (key, tree) => {
  const k = { ...key, tree }, h = createHash("sha256").update(JSON.stringify([k.repository, k.tree, k.command, k.install ?? null, k.execution ?? null, [k.runtime?.node ?? null, k.runtime?.platform ?? null, k.runtime?.arch ?? null]])).digest("hex");
  return { k, hash: h };
};
function startNode(script, args, env, { cwd = REPO_ROOT, nodeArgs = [] } = {}) {
  const child = spawn(process.execPath, [...nodeArgs, script, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", d => { stdout += d; }); child.stderr.on("data", d => { stderr += d; });
  return { child, done: new Promise((res, rej) => { child.on("error", rej); child.on("close", (status, signal) => res({ status, signal, stdout, stderr })); }) };
}
const spawnNode = (script, args, env, opts) => startNode(script, args, env, opts).done;
async function waitUntil(pred, timeoutMs = 10_000) { for (const d = Date.now() + timeoutMs; !pred(); await new Promise(r => setTimeout(r, 10))) if (Date.now() >= d) throw new Error(`timed out after ${timeoutMs}ms`); }
const assertPromptCached = prompt => assert.ok(prompt.includes(SUITE_CMD) && /do NOT re-run|unchanged wt/.test(prompt));
const assertReceiptStaged = (w, p, countFn, expCount) => {
  const staged = join(p.ws, "suite-receipt.json"), tree = git(w.product, w.env, "rev-parse", `${w.baseline}^{tree}`);
  const rec = JSON.parse(readFileSync(staged, "utf8"));
  assert.ok(countFn() === expCount && existsSync(staged) && (statSync(staged).mode & 0o222) === 0 && rec.green === true && rec.tree === tree);
  return { staged, rec, tree };
};
function assertRedBatch(w, suite, expCount, items) {
  for (const { res, role } of items) { assert.ok(res.status === 2 && res.stdout.trim() === "" && new RegExp(`pre-${role}`).test(res.stderr) && /suite/i.test(res.stderr), res.stderr); }
  assert.equal(suite.count(), expCount);
  assert.equal(lookupSuiteReceipt({ repo: w.product, sha: w.baseline, command: SUITE_CMD }), null);
  for (const d of readdirSync(w.workDir, { withFileTypes: true }).filter(x => x.isDirectory() && x.name !== "tasks").map(x => join(w.workDir, x.name))) assert.equal(existsSync(join(d, "suite-receipt.json")), false);
  assert.deepEqual(readdirSync(suiteStore(w.product)).filter(n => n.endsWith(".lock")), []);
}
function assertGreenRetry(w, suite, args, expCount) {
  const r = runNode(cli("call"), args, w.env);
  assert.equal(r.status, 0, r.stderr);
  const { tree } = assertReceiptStaged(w, JSON.parse(r.stdout), suite.count, expCount);
  assert.equal(lookupSuiteReceipt({ repo: w.product, sha: w.baseline, command: SUITE_CMD })?.receipt?.tree, tree);
}
const pk = (id, role, handoff, files = [], o = {}) => ({ id, role, handoff, files, ...o });
const fc = (id = "critic-final", h = `R-0002-${id}`, o = {}) => pk(id, "critic", h, [], o), fj = (id = "judge-final", h = `R-0002-${id}`, o = {}) => pk(id, "judge", h, [], o);
const tri = ([ai, ah, af = ["src/a.mjs"], ao], [ci, ch, cf = ["acceptance/smoke.test.mjs"], co], [ji, jh]) =>
  [pk(ai, "actor", ah, af, ao), pk(ci, "critic", ch, cf, { needs: [ai], ...co }), pk(ji, "judge", jh, [], { needs: [ci] })];
const cB = (w, role, pkg, taskName = `R-0002-${pkg}`, step = pkg) => callArgs(w, role, { ...(step ? { step } : {}), plan: "PL-0001", pkg, base: w.baseline, taskName });
const spawnC = (w, role, pkg, taskName, step) => spawnNode(cli("call"), cB(w, role, pkg, taskName, step), w.env);
const cancelWs = (w, ws) => runNode(cli("call"), [w.configPath, "cancel", "--ws", ws, "--reason", "cleanup"], w.env);
const frameRow = (round, time, runner = "paseo:claude", m) => JSON.stringify({ id: `R-000${round}-reviewer-frame`, time, phase: "v1", round, step: "reviewer-frame", role: "reviewer", attempt: 1, view: "f".repeat(40), product: null, audit: { violations: 0 },
  agent: m ? { runner, observedModel: m, observedModels: [m] } : { runner }, record: `rounds/000${round}-reviewer-frame.md`, files: [`rounds/000${round}-reviewer-frame.md`] }) + "\n";
const traj = (round, area, commit, ci, time) => JSON.stringify({ round, phase: "v1", role: "judge", area, verdict: "CONTINUE", commit, ci, time });

test("MCP-01 (D-0060): lead-guard denies nonce-less delegation, workspace writes outside tasks/, hook bypasses, and --base unattested commit laundering; loss: false-verdict/wrong-result", t => {
  const w = setupWorld(t);
  commitPlan(w, "PL-0001", tri(["actor-a", "R-0002-actor-a"], ["critic-a", "R-0002-critic-a"], ["judge-a", "R-0002-judge"]));
  const badDel = [["create_agent", { initialPrompt: "Edit src/a.mjs directly" }], ["mcp_paseo_create_agent", { initialPrompt: "Edit src/a.mjs directly" }],
    ["invoke_subagent", { TypeName: "self", Role: "Actor", Prompt: "Edit src/a.mjs" }], ["mcp__paseo__create_agent", { initialPrompt: "Edit src/a.mjs" }], ["swarm", { action: "add", name: "actor-a", brief: "Edit src/a.mjs" }]];
  for (const [tool, args] of badDel) { const out = guardCheck(w, tool, args); assert.ok(out?.decision === "deny" && /nonce/.test(out.reason) && /call\.json/.test(out.reason), tool); }
  assert.equal(guardCheck(w, "Agent", { description: "actor", prompt: "fake nonce deadbeefcafebabe" }, "claude")?.hookSpecificOutput?.permissionDecision, "deny");
  const p = prepCall(w, "actor", { step: "actor-a", plan: "PL-0001", pkg: "actor-a", taskName: "R-0002-actor-a" });
  for (const [tool, args] of [["create_agent", { initialPrompt: p.prompt }], ["invoke_subagent", { TypeName: "self", Role: "Actor", Prompt: p.prompt }],
    ["mcp_paseo_create_agent", { initialPrompt: p.prompt }], ["write_file", { Path: join(w.workDir, "tasks", "R-0002-actor-a.md"), Content: "ok" }]]) assert.equal(guardCheck(w, tool, args), null);
  for (const bad of [join(p.wt, "src", "x.js"), join(p.ws, "call.json"), join(p.ws, "out", "report.md")]) assert.match(guardCheck(w, "write_file", { Path: bad, Content: "hack" })?.reason, /tasks/);
  for (const cmd of ["git push --no-verify origin loop/v1", "git push -n origin loop/v1", "git -c core.hooksPath=/dev/null push origin loop/v1"]) assert.match(guardCheck(w, "run_command", { CommandLine: cmd })?.reason, /gated-push\.mjs/);
  put(w.product, "src/laundered.mjs", "export const laundered = true;\n");
  const unattested = commitAll(w.product, w.env, "manual commit outside call.mjs");
  const launder = callRun(w, "actor", { round: 3, step: "actor-a", plan: "PL-0001", pkg: "actor-a", base: unattested, taskName: "R-0002-actor-a" });
  assert.ok(launder.status === 7 && /provenance verification/.test(launder.stderr) && /unattested commit/.test(launder.stderr));
  assert.equal(cancelWs(w, p.ws).status, 0);
  assert.equal(guardCheck(w, "create_agent", { initialPrompt: p.prompt })?.decision, "deny");
});

test("MCP-02 (D-0060): call.mjs enforces mandatory --plan/--package on actor, critic, and code judge while exempting reviewer, judge-frame*, and judge-comments*; loss: false-verdict/stuck", t => {
  const w = setupWorld(t);
  for (const [role, step] of [["actor", "actor"], ["critic", "critic"], ["judge", "judge"], ["judge", "judge-final"]]) {
    const r = callRun(w, role, { step, taskName: "unplanned", dryRun: true }); assert.ok(r.status === 7 && /--plan/.test(r.stderr) && /--package/.test(r.stderr), `${role} (${step})`);
  }
  for (const [role, step, features] of [["reviewer", "reviewer-architecture", "none"], ["reviewer", "reviewer-distill", "none"], ["judge", "judge-frame", "F-0004"], ["judge", "judge-comments", "F-0004"], ["judge", "judge-comments-prepush", "F-0004"]])
    assert.equal(callRun(w, role, { step, taskName: `ex-${step}`, features, dryRun: true }).status, 0, `${role} (${step})`);
});

test("MCP-03 (D-0060/D-0061): gated-push and .githooks/pre-push enforce working-branch provenance, allow ci/<handoff-id> pre-judge probes, and auto-resolve cached suite receipts; loss: false-verdict/wrong-result", t => {
  const w = setupWorld(t, { withHooks: true });
  commitPlan(w, "PL-0001", [pk("actor-a", "actor", "R-0002-actor-a", ["src/a.mjs"]), pk("actor-b", "actor", "R-0002-actor-b", ["src/b.mjs"]),
    pk("critic-all", "critic", "R-0002-critic", ["acceptance/wave.test.mjs"], { needs: ["actor-a", "actor-b"], reviews: ["actor-a", "actor-b"] }), fj("judge-same", "R-0002-judge", { needs: ["critic-all"] })]);
  put(w.product, "src/sneaky.mjs", "export const sneaky = 1;\n");
  const unattested = commitAll(w.product, w.env, "unattested manual commit");
  assert.equal(runNode(cli("suite-green"), ["--repo", w.product, "--sha", unattested, "--command", SUITE_CMD], w.env).status, 0);
  const pUn = runNode(cli("gated-push"), ["--repo", w.product, "--branch", "loop/v1", "--sha", unattested], w.env);
  assert.ok(pUn.status === 2 && /unattested commit/.test(pUn.stderr) && runNode(cli("gated-push"), ["--verify-only", "--repo", w.product, "--branch", "loop/v1", "--sha", unattested], w.env).status === 2);
  git(w.product, w.env, "reset", "--hard", w.baseline);

  const wave0 = JSON.parse(runNode(cli("dispatch"), ["prepare", "--config", w.configPath, "--plan", "PL-0001", "--wave", "0", "--json"], w.env).stdout);
  for (const p of wave0.prepared) stageWs(w, p.ws, { sid: `sess-${p.id}`, prompt: p.prompt, wt: p.wt, report: `# ${p.handoff}\n\nUpdated.\n`, files: { [p.id === "actor-a" ? "src/a.mjs" : "src/b.mjs"]: `export const ${p.id === "actor-a" ? "a" : "b"} = 42;\n` } });
  const mergedSha = JSON.parse(runNode(cli("dispatch"), ["record", "--config", w.configPath, "--plan", "PL-0001", "--wave", "0", "--integrate", "--json"], w.env).stdout).integration.commit;
  for (const br of ["loop/v1", "ci/R-0002-actor-a"]) { const r = runNode(cli("gated-push"), ["--verify-only", "--repo", w.product, "--branch", br, "--sha", mergedSha], w.env); assert.ok(r.status === 2 && /missing covering critic/.test(r.stderr), br); }
  const cPrep = JSON.parse(runNode(cli("dispatch"), ["prepare", "--config", w.configPath, "--plan", "PL-0001", "--wave", "1", "--base", mergedSha, "--json"], w.env).stdout).prepared[0];
  const waveTest = 'import assert from "node:assert/strict";\nimport test from "node:test";\ntest("wave", () => { assert.equal(1, 1); });\n';
  const criticSha = finishCall(w, cPrep.ws, { sid: "sess-critic", prompt: cPrep.prompt, wt: cPrep.wt, report: "# R-0002-critic\n\nAll green.\n", files: { "acceptance/wave.test.mjs": waveTest } }).product.commit;
  const noReceipt = runNode(cli("gated-push"), ["--repo", w.product, "--branch", "ci/R-0002-critic", "--sha", criticSha], w.env);
  assert.ok(noReceipt.status === 2 && /cached/i.test(noReceipt.stderr) && /suite receipt/i.test(noReceipt.stderr));
  assert.equal(runNode(cli("suite-green"), ["--repo", w.product, "--sha", criticSha, "--command", SUITE_CMD], w.env).status, 0);
  assert.equal(runNode(cli("gated-push"), ["--repo", w.product, "--branch", "ci/R-0002-critic", "--sha", criticSha], w.env).status, 0);
  assert.equal(git(w.bare, w.env, "rev-parse", "refs/heads/ci/R-0002-critic"), criticSha);
  assert.match(runNode(cli("gated-push"), ["--repo", w.product, "--branch", "loop/v1", "--sha", criticSha], w.env).stderr, /missing cross-vendor judge/);
  const sameCfg = put(w.root, "same-vendor-loop.json", JSON.stringify({ ...w.loopConfig, agents: { ...w.loopConfig.agents, judge: w.loopConfig.agents.actor } }, null, 2));
  const sameJ = prepCall(w, "judge", { cfg: sameCfg, plan: "PL-0001", pkg: "judge-same", base: criticSha, taskName: "R-0002-judge" });
  finishCall(w, sameJ.ws, { cfg: sameCfg, sid: "sess-judge-same", prompt: sameJ.prompt, wt: sameJ.wt, report: "VERDICT: CONVERGED\nACCEPTANCE: pass\n", pub: "Same vendor.\n" });
  assert.match(runNode(cli("gated-push"), ["--repo", w.product, "--branch", "loop/v1", "--sha", criticSha], w.env).stderr, /same-vendor judge/);
  commitPlan(w, "PL-0002", [fj("judge-cross", "R-0003-judge")], { supersedes: "PL-0001" });
  const crossJ = prepCall(w, "judge", { round: 3, plan: "PL-0002", pkg: "judge-cross", base: criticSha, taskName: "R-0003-judge" });
  finishCall(w, crossJ.ws, { claude: true, sid: "sess-judge-cross", prompt: crossJ.prompt, wt: crossJ.wt, report: "VERDICT: CONVERGED\nACCEPTANCE: pass\n", pub: "Cross vendor pass.\n" });
  assert.ok(runNode(cli("gated-push"), ["--repo", w.product, "--branch", "loop/v1", "--sha", criticSha], w.env).status === 0 && git(w.bare, w.env, "rev-parse", "refs/heads/loop/v1") === criticSha);
  git(w.product, w.env, "checkout", "-q", criticSha);
  put(w.product, "VERSION", "0.9.1\n"); put(w.product, "src/hook-bypass.mjs", "export const bypass = 1;\n");
  const hookUnattested = commitAll(w.product, w.env, "unattested commit with version bump");
  git(w.product, w.env, "tag", "-a", "v0.9.1", hookUnattested, "-m", "v0.9.1"); git(w.product, w.env, "config", "core.hooksPath", ".githooks");
  const directPush = spawnSync("git", ["-C", w.product, "push", "origin", `${hookUnattested}:refs/heads/loop/v1`, "refs/tags/v0.9.1"], { env: w.env, encoding: "utf8" });
  assert.ok(directPush.status !== 0 && /unattested commit/.test(directPush.stderr));
});

test("MCP-04 (D-0060): open substantive owner word blocks actor/critic/plan.mjs at 0-turn grace while routine confirmation passes and unbacked by:lead plan authority fails; loss: false-verdict/wrong-result", t => {
  const w = setupWorld(t), okW = { id: "W-aaaa111111", time: "2026-11-24T00:05:00Z", source: "claude", session: "s0", text: "ok", sha256: "1".repeat(64) };
  commitPlan(w, "PL-0001", tri(["actor-a", "R-0002-actor-a"], ["critic-a", "R-0002-critic-a"], ["judge-a", "R-0002-judge"]));
  put(w.records, "owner/words.jsonl", JSON.stringify(okW) + "\n"); commitAll(w.records, w.env, "routine confirmation word");
  assert.ok(runNode(cli("plan"), ["validate", join(w.records, "plans", "PL-0001.md"), "--records", w.records], w.env).status === 0 && callRun(w, "actor", { step: "actor-a", plan: "PL-0001", pkg: "actor-a", taskName: "R-0002-actor-a", dryRun: true }).status === 0);
  put(w.records, "owner/words.jsonl", [okW, { id: "W-bbbb222222", time: "2026-11-24T00:06:00Z", source: "claude", session: "s0", text: "Every push must enforce commit-graph provenance", sha256: "2".repeat(64) }].map(r => JSON.stringify(r)).join("\n") + "\n");
  commitAll(w.records, w.env, "substantive owner word");
  const planBlk = runNode(cli("plan"), ["validate", join(w.records, "plans", "PL-0001.md"), "--records", w.records], w.env);
  assert.ok(planBlk.status === 1 && /W-bbbb222222/.test(planBlk.stderr));
  for (const [role, step, pkg] of [["actor", "actor-a", "actor-a"], ["critic", "critic-a", "critic-a"]]) {
    const r = callRun(w, role, { step, plan: "PL-0001", pkg, taskName: "R-0002-actor-a", dryRun: true }); assert.ok(r.status === 7 && /0-turn grace/.test(r.stderr) && /W-bbbb222222/.test(r.stderr));
  }
  assert.equal(callRun(w, "reviewer", { step: "reviewer-distill", taskName: "distill", features: "none", dryRun: true }).status, 0);
  put(w.records, "decisions/D-0061.md", "# D-0061 Distilled\n\nid: D-0061\nby: owner\nstatus: active\n\nCites W-bbbb222222.\n");
  runNode(cli("records-check"), ["--repo", w.records, "--write"], w.env); commitAll(w.records, w.env, "distill owner word");
  assert.equal(runNode(cli("plan"), ["validate", join(w.records, "plans", "PL-0001.md"), "--records", w.records], w.env).status, 0);
  const badPkgs = tri(["actor-bad", "R-0003-actor", ["src/a.mjs"], { authority: "D-0099" }], ["critic-bad", "R-0003-critic"], ["judge-bad", "R-0003-judge"]);
  const badAuth = runNode(cli("plan"), ["validate", put(w.workDir, "PL-0099.md", planText("PL-0099", badPkgs, { scope: "v1/bad-auth" })), "--records", w.records], w.env);
  assert.ok(badAuth.status === 1 && /D-0099/.test(badAuth.stderr) && /authority/.test(badAuth.stderr));
  commitPlan(w, "PL-0099", badPkgs, { scope: "v1/bad-auth" });
  const badAct = callRun(w, "actor", { round: 3, plan: "PL-0099", pkg: "actor-bad", taskName: "R-0002-actor-a", dryRun: true });
  assert.ok(badAct.status === 7 && /D-0099/.test(badAct.stderr) && /authority/.test(badAct.stderr));
});

test("MCP-05 (D-0060): call.mjs cancel cleans wt and frees overlap, record --ws auto-discovers session by nonce, and prior-round zombie workspaces expire; loss: stuck/data", t => {
  const w = setupWorld(t);
  commitPlan(w, "PL-0001", tri(["actor-a", "R-0002-actor-a"], ["critic-a", "R-0002-critic"], ["judge-a", "R-0002-judge"]));
  commitPlan(w, "PL-0002", tri(["actor-retry", "R-0003-actor-a"], ["critic-r", "R-0003-critic"], ["judge-r", "R-0003-judge"]), { scope: "v1/retry" });
  const p1 = prepCall(w, "actor", { step: "actor-a", plan: "PL-0001", pkg: "actor-a", taskName: "R-0002-actor-a" });
  const g3 = callRun(w, "actor", { round: 3, step: "actor-a", plan: "PL-0002", pkg: "actor-retry", taskName: "R-0003-actor-a" });
  assert.ok(existsSync(p1.wt) && g3.status === 7 && /G3/.test(g3.stderr) && /overlap/.test(g3.stderr));
  assert.equal(JSON.parse(runNode(cli("call"), [w.configPath, "cancel", "--ws", p1.ws, "--reason", "aborted"], w.env).stdout).cancelled, true);
  assert.ok(!existsSync(p1.wt) && JSON.parse(readFileSync(join(p1.ws, "call.json"), "utf8")).cancelled === true && guardCheck(w, "create_agent", { initialPrompt: p1.prompt })?.decision === "deny");
  assert.match(runNode(cli("call"), [w.configPath, "record", "--ws", p1.ws], w.env).stderr, /was cancelled/);
  const p2 = prepCall(w, "actor", { round: 3, step: "actor-a", plan: "PL-0002", pkg: "actor-retry", taskName: "R-0003-actor-a" });
  const h2 = finishCall(w, p2.ws, { sid: "codex-nonce-auto-01", prompt: p2.prompt, wt: p2.wt, report: "# R-0003-actor-a\n\nAuto session.\n", files: { "src/a.mjs": "export const a = 99;\n" } });
  assert.ok(h2.agent.session === "codex-nonce-auto-01" && JSON.parse(readFileSync(join(p2.ws, "call.json"), "utf8")).recorded === true);
  commitPlan(w, "PL-0003", tri(["actor-z", "R-0004-actor-z", ["src/b.mjs"]], ["critic-z", "R-0006-critic"], ["judge-z", "R-0006-judge"]), { scope: "v1/zombie" });
  const z = prepCall(w, "actor", { round: 4, step: "actor-z", plan: "PL-0003", pkg: "actor-z", taskName: "R-0004-actor-z" }), wsRe = new RegExp(z.ws.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  assert.match(runNode(cli("loop"), ["next", "--config", w.configPath], w.env).stdout, wsRe);
  put(w.records, "rounds/0005-reviewer-frame.md", "# R-0005-reviewer-frame\n");
  put(w.records, "metrics/handoffs.jsonl", readFileSync(join(w.records, "metrics/handoffs.jsonl"), "utf8") + frameRow(5, "2026-11-24T10:00:00Z", "claude"));
  runNode(cli("records-check"), ["--repo", w.records, "--write"], w.env); commitAll(w.records, w.env, "advance phase round to 5");
  assert.doesNotMatch(runNode(cli("loop"), ["next", "--config", w.configPath], w.env).stdout, wsRe);
});

test("MCP-06 (D-0061): pre-judge ensure fails fast on red suite, reuses host receipt once-per-tree, and purgeTreeReceipts defeats actor cache pre-poisoning; loss: false-verdict/stuck", t => {
  const { w, suite: red } = setupSuiteWorld(t, "mcp06-red-", { ok: false }, [fj("judge-red", "R-0002-judge")], "v1/red");
  const rRed = callRun(w, "judge", { plan: "PL-0001", pkg: "judge-red", base: w.baseline, taskName: "R-0002-judge" });
  assert.ok(rRed.status === 2 && /pre-judge/.test(rRed.stderr) && /suite/i.test(rRed.stderr) && red.count() === 1);
  const { w: w2, suite: green } = setupSuiteWorld(t, "mcp06-green-", { ok: true }, [fj("judge-g1", "R-0002-judge"), fj("judge-g2", "R-0003-judge")], "v1/green");
  const pG1 = prepCall(w2, "judge", { plan: "PL-0001", pkg: "judge-g1", base: w2.baseline, taskName: "R-0002-judge" });
  assertReceiptStaged(w2, pG1, green.count, 1);
  assertPromptCached(pG1.prompt);
  prepCall(w2, "judge", { round: 3, plan: "PL-0001", pkg: "judge-g2", base: w2.baseline, taskName: "R-0003-judge" });
  assert.equal(green.count(), 1);
  commitPlan(w2, "PL-0002", tri(["actor-poison", "R-0004-actor"], ["critic-poison", "R-0004-critic", ["acceptance/p.test.mjs"]], ["judge-after", "R-0004-judge"]), { scope: "v1/green", supersedes: "PL-0001" });
  const pActor = prepCall(w2, "actor", { round: 4, plan: "PL-0002", pkg: "actor-poison", base: w2.baseline, taskName: "R-0004-actor" });
  put(pActor.wt, "src/a.mjs", "export const a = 777;\n");
  git(pActor.wt, w2.env, "add", "src/a.mjs");
  const nextTree = git(pActor.wt, w2.env, "write-tree");
  git(pActor.wt, w2.env, "reset", "-q");
  const stored = JSON.parse(readFileSync(lookupSuiteReceipt({ repo: w2.product, sha: w2.baseline, command: SUITE_CMD }).receiptPath, "utf8"));
  const { k, hash } = receiptHash(stored.key, nextTree), forgedDir = join(suiteStore(w2.product), hash), fakeLog = `$ ${SUITE_CMD}\nℹ tests 1\nℹ pass 1\nℹ fail 0\nℹ cancelled 0\nexit 0\n`;
  mkdirSync(forgedDir, { recursive: true });
  writeFileSync(join(forgedDir, "999-poison.log.gz"), gzipSync(fakeLog));
  writeFileSync(join(forgedDir, "999-poison.json"), `${JSON.stringify({ ...stored, tree: nextTree, key: k, green: true, exit: 0, reasons: [], log: { sha256: createHash("sha256").update(fakeLog).digest("hex"), bytes: Buffer.byteLength(fakeLog) } }, null, 1)}\n`);
  const actorCommit = finishCall(w2, pActor.ws, { sid: "sess-actor-poison", prompt: pActor.prompt, wt: pActor.wt, report: "# R-0004-actor\n\nModified src/a.mjs.\n" }).product.commit;
  assert.equal(lookupSuiteReceipt({ repo: w2.product, sha: actorCommit, command: SUITE_CMD }), null);
  const pCrit = prepCall(w2, "critic", { round: 4, plan: "PL-0002", pkg: "critic-poison", base: actorCommit, taskName: "R-0004-critic" });
  const critCommit = finishCall(w2, pCrit.ws, { sid: "sess-critic-poison", prompt: pCrit.prompt, wt: pCrit.wt, report: "# R-0004-critic\n\nTested.\n", files: { "acceptance/p.test.mjs": 'import test from "node:test";\ntest("p", () => {});\n' } }).product.commit;
  prepCall(w2, "judge", { round: 4, plan: "PL-0002", pkg: "judge-after", base: critCommit, taskName: "R-0004-judge" });
  assert.equal(green.count(), 2);
});

test("MCP-07 (D-0060): delta-scoped T3 blocks only hotspot packages when arch review is active and ancestor-extinguished ci-absent clears in loop.mjs and call.mjs; loss: stuck/false-verdict", t => {
  const bigLines = (n, prefix) => Array.from({ length: n }, (_, i) => `export const ${prefix}_${i} = ${i};`).join("\n") + "\n";
  const w = setupWorld(t, { cadence: { deliveries: 10, outerGrace: 1 }, productFiles: { "src/legacy-big.mjs": bigLines(840, "leg"), "src/hotspot.mjs": bigLines(20, "hot"), "src/clean.mjs": bigLines(20, "cln") } });
  const c1 = w.baseline;
  put(w.product, "src/clean.mjs", bigLines(22, "cln"));
  const c2 = commitAll(w.product, w.env, "advance green descendant");
  put(w.records, "loop.json", JSON.stringify({ ...w.loopConfig, provenanceBaseline: c2 }, null, 2) + "\n");
  put(w.records, "metrics/trajectory.jsonl", [traj(1, "core", c1, "absent", "2026-11-24T01:00:00Z"), traj(2, "core", c2, "success", "2026-11-24T02:00:00Z")].join("\n") + "\n");
  commitAll(w.records, w.env, "trajectory with extinguished ci-absent and c2 baseline");
  assert.doesNotMatch(runNode(cli("loop"), ["next", "--config", w.configPath], w.env).stdout, /ci-absent:v1:1/);
  const pArch = prepCall(w, "reviewer", { round: 3, step: "reviewer-architecture", base: c2, taskName: "R-0003-reviewer-architecture", features: "none" });
  assert.equal(finishCall(w, pArch.ws, { claude: true, sid: "sess-arch-baseline", model: "claude-sonnet-4-6", prompt: pArch.prompt, wt: pArch.ws, report: "# R-0003-reviewer-architecture\n\nBaseline recorded.\n" }).files.some(f => f.endsWith("arch-facts.json")), true);
  commitPlan(w, "PL-0001", tri(["actor-hot", "R-0004-actor-hot", ["src/hotspot.mjs"]], ["critic-hot", "R-0004-critic"], ["judge-hot", "R-0004-judge"]));
  const pHot = prepCall(w, "actor", { round: 4, step: "actor-hot", plan: "PL-0001", pkg: "actor-hot", base: c2, taskName: "R-0004-actor-hot" });
  const hotSha = finishCall(w, pHot.ws, { sid: "sess-hot-actor", prompt: pHot.prompt, wt: pHot.wt, report: "# R-0004-actor-hot\n\nBloated hotspot.\n", files: { "src/hotspot.mjs": bigLines(830, "hot") } }).product.commit;
  commitPlan(w, "PL-0002", [pk("actor-clean", "actor", "R-0005-actor-clean", ["src/clean.mjs"]), pk("actor-hot-2", "actor", "R-0005-actor-hot", ["src/hotspot.mjs"]),
    pk("critic-2", "critic", "R-0005-critic", ["acceptance/smoke.test.mjs"], { reviews: ["actor-clean", "actor-hot-2"] }), fj("judge-2", "R-0005-judge", { needs: ["critic-2"] })], { supersedes: "PL-0001" });
  const nextBreach = runNode(cli("loop"), ["next", "--config", w.configPath], w.env).stdout, runClean = () => callRun(w, "actor", { round: 5, step: "actor-clean", plan: "PL-0002", pkg: "actor-clean", base: hotSha, taskName: "R-0005-actor-clean", dryRun: true });
  assert.ok(/T3/.test(nextBreach) && /hard-due/.test(nextBreach) && /src\/hotspot\.mjs/.test(nextBreach) && !/src\/legacy-big\.mjs/.test(nextBreach));
  const blockedAll = runClean(); assert.ok(blockedAll.status === 7 && /hard-due/i.test(blockedAll.stderr));
  prepCall(w, "reviewer", { round: 5, step: "reviewer-architecture", base: hotSha, taskName: "R-0005-reviewer-architecture", features: "none" });
  assert.equal(runClean().status, 0);
  const hotBlk = callRun(w, "actor", { round: 5, step: "actor-hot", plan: "PL-0002", pkg: "actor-hot-2", base: hotSha, taskName: "R-0005-actor-hot", dryRun: true });
  assert.ok(hotBlk.status === 7 && /src\/hotspot\.mjs/.test(hotBlk.stderr));
  git(w.product, w.env, "checkout", "-q", "-b", "side-absent", c1);
  put(w.product, "src/side.mjs", "export const side = 1;\n");
  put(w.records, "metrics/trajectory.jsonl", readFileSync(join(w.records, "metrics/trajectory.jsonl"), "utf8") + traj(3, "side", commitAll(w.product, w.env, "diverged commit"), "absent", "2026-11-24T03:00:00Z") + "\n");
  commitAll(w.records, w.env, "unextinguished non-ancestor ci-absent");
  assert.match(runNode(cli("loop"), ["next", "--config", w.configPath], w.env).stdout, /ci-absent:v1:3/);
  const almBlk = runClean(); assert.ok(almBlk.status === 7 && /ci-absent:v1:3/.test(almBlk.stderr));
});

test("MCP-08 (D-0061/R26-1): planned write-mode critic uses lookup while read-only final critic uses ensure (red refuses exit 2, green stages 0444 receipt once, warm reuses); loss: false-verdict/stuck", t => {
  const cw = pk("critic-write", "critic", "R-0002-critic-write", ["acceptance/x.test.mjs"]);
  const checkWrite = (w, c) => { const p = prepCall(w, "critic", { step: "critic-write", plan: "PL-0001", pkg: "critic-write", base: w.baseline, taskName: "R-0002-critic-write" }); assert.ok(c() === 0 && !existsSync(join(p.ws, "suite-receipt.json")) && cancelWs(w, p.ws).status === 0); };
  const { w: wRed, suite: red } = setupSuiteWorld(t, "mcp08-red-", { ok: false }, [cw, fc(), fj("judge-final", "R-0002-judge")], "v1/red-critic");
  checkWrite(wRed, red.count);
  const fRed = callRun(wRed, "critic", { step: "critic-final", plan: "PL-0001", pkg: "critic-final", base: wRed.baseline, taskName: "R-0002-critic-final" });
  assert.ok(fRed.status === 2 && fRed.stdout.trim() === "" && /suite/i.test(fRed.stderr) && red.count() === 1);
  const { w: wG, suite: green } = setupSuiteWorld(t, "mcp08-green-", { ok: true }, [cw, fc(), fc("critic-final-warm", "R-0003-critic-final"), fj("judge-final", "R-0003-judge")], "v1/green-critic");
  checkWrite(wG, green.count);
  const pFG = prepCall(wG, "critic", { step: "critic-final", plan: "PL-0001", pkg: "critic-final", base: wG.baseline, taskName: "R-0002-critic-final" });
  assertReceiptStaged(wG, pFG, green.count, 1);
  assert.ok(pFG.prompt.includes("suite-receipt.json")); assertPromptCached(pFG.prompt);
  for (const [r, pkg, tN, s] of [["critic", "critic-final-warm", "R-0003-critic-final", "critic-final"], ["judge", "judge-final", "R-0003-judge", "judge"]])
    assertReceiptStaged(wG, prepCall(wG, r, { round: 3, step: s, plan: "PL-0001", pkg, base: wG.baseline, taskName: tN }), green.count, 1);
});

test("MCP-09 (D-0061/R26-2): concurrent host ensure calls on the same cold tree share one suite execution and stale per-key lockfiles recover cleanly; loss: stuck/wrong-result", async t => {
  const { w, suite: slow } = setupSuiteWorld(t, "mcp09-concurrent-", { ok: true, delayMs: 350 }, [fj("judge-a"), fj("judge-b")], "v1/concurrent");
  for (const r of await Promise.all(["a", "b"].map(k => spawnC(w, "judge", `judge-${k}`)))) { assert.equal(r.status, 0, r.stderr); assertReceiptStaged(w, JSON.parse(r.stdout), slow.count, 1); }
  const stale = countedSuite(t, "mcp09-stale-", { ok: true }), w2 = setupWorld(t, { productFiles: { "acceptance/smoke.test.mjs": stale.body } });
  assert.equal(runNode(cli("suite-green"), ["--repo", w2.product, "--sha", w2.baseline, "--command", SUITE_CMD], w2.env).status, 0);
  put(w2.product, "src/a.mjs", "export const a = 2;\n");
  const c1 = commitAll(w2.product, w2.env, "cold tree for stale lock"), c1Tree = git(w2.product, w2.env, "rev-parse", `${c1}^{tree}`), baseKey = JSON.parse(readFileSync(lookupSuiteReceipt({ repo: w2.product, sha: w2.baseline, command: SUITE_CMD }).receiptPath, "utf8")).key;
  const { hash } = receiptHash(baseKey, c1Tree), dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]), storeDir = suiteStore(w2.product), lockPath = join(storeDir, `${hash}.lock`);
  mkdirSync(storeDir, { recursive: true }); writeFileSync(lockPath, `${JSON.stringify({ pid: dead.pid, tree: c1Tree, createdAt: "2026-01-01T00:00:00Z" })}\n`);
  const prevLoad = process.env.SELF_LOOP_LOAD_DIR; process.env.SELF_LOOP_LOAD_DIR = w2.env.SELF_LOOP_LOAD_DIR;
  t.after(() => { if (prevLoad === undefined) delete process.env.SELF_LOOP_LOAD_DIR; else process.env.SELF_LOOP_LOAD_DIR = prevLoad; });
  const wsStale = join(w2.workDir, "stale-lock-ws"), rec = stageSuiteWorkspace({ repo: w2.product, sha: c1, command: SUITE_CMD, ws: wsStale, mode: "ensure" });
  const sr = JSON.parse(readFileSync(join(wsStale, "suite-receipt.json"), "utf8"));
  assert.ok(rec.ok && !rec.reused && stale.count() === 2 && !existsSync(lockPath) && sr.green === true && sr.tree === c1Tree);
});

test("MCP-10 (D-0061/R26-3): real .github/workflows/test.yml subscribes to ci/<handoff-id> push refs alongside loop/v1 and master for both required platform checks; loss: false-verdict/stuck", () => {
  const yml = readFileSync(join(REPO_ROOT, ".github", "workflows", "test.yml"), "utf8"), sec = yml.match(/\bon:\s*\n[\s\S]*?\bpush:\s*\n([\s\S]*?)(?:\n\S|\n*$)/)?.[1] ?? "";
  const branches = (sec.match(/^\s*branches:\s*\[([^\]]*)\]/m)?.[1] ?? sec.match(/^\s*branches:\s*\n((?:\s*-\s+[^\n]*\n?)*)/m)?.[1]?.replace(/^\s*-\s+/mg, ",") ?? "").split(",").map(s => s.replace(/#.*$/, "").trim().replace(/^(['"])(.*)\1$/, "$2")).filter(Boolean);
  const matchGlob = (pat, b) => new RegExp(`^${pat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\0").replace(/\*/g, "[^/]*").replace(/\0/g, ".*")}$`).test(b);
  for (const br of ["loop/v1", "master", "ci/R-0026-critic-tb-product", "ci/R-0002-critic"]) assert.ok(branches.some(p => matchGlob(p, br)), `${br} missing`);
  assert.ok(/name:\s*suite \(\$\{\{\s*matrix\.platform\s*\}\}\)/.test(yml) && /platform:\s*self-hosted-linux-arm64/.test(yml) && /platform:\s*self-hosted-macos-arm64/.test(yml));
});

test("MCP-11 (D-0061/R26-2): concurrent cold red preparations (critic-final + judge-final) share one failed execution without staging receipts, and a subsequent sequential retry re-executes cleanly; loss: stuck/wrong-result", async t => {
  const { w, suite: red } = setupSuiteWorld(t, "mcp11-red-", { ok: false, delayMs: 500 }, [fc(), fj("judge-final", "R-0002-judge")], "v1/red-singleflight");
  const [rC, rJ] = await Promise.all([spawnC(w, "critic", "critic-final"), spawnC(w, "judge", "judge-final", "R-0002-judge", null)]);
  assertRedBatch(w, red, 1, [{ res: rC, role: "critic" }, { res: rJ, role: "judge" }]);
  assertRedBatch(w, red, 2, [{ res: callRun(w, "judge", { plan: "PL-0001", pkg: "judge-final", base: w.baseline, taskName: "R-0002-judge" }), role: "judge" }]);
});

test("MCP-12 (D-0061/R26-2): concurrent SIGKILL recovery elects one recovery leader without destroying a live lock, keeps batch red verdict consistent, and allows sequential retry; loss: false-verdict/stuck", async t => {
  const { w, suite } = setupSuiteWorld(t, "mcp12-sigkill-", { failRuns: [2], delayMs: 450 }, [fj("judge-init"), fc(), fj()], "v1/sigkill-recovery");
  const g1 = startNode(cli("call"), cB(w, "judge", "judge-init"), w.env);
  await waitUntil(() => suite.count() >= 1); g1.child.kill("SIGKILL");
  assert.equal((await g1.done).signal, "SIGKILL");
  const [rC, rJ] = await Promise.all([spawnC(w, "critic", "critic-final"), spawnC(w, "judge", "judge-final")]);
  assertRedBatch(w, suite, 2, [{ res: rC, role: "critic" }, { res: rJ, role: "judge" }]);
  assertGreenRetry(w, suite, cB(w, "judge", "judge-final"), 3);
});

test("MCP-13 (D-0061/R26-2): overlapping staggered multi-caller red batch preserves leader red handoff across lock transition and allows sequential retry; loss: false-verdict/stuck", async t => {
  const { w, suite } = setupSuiteWorld(t, "mcp13-handoff-", { failRuns: [1], delayMs: 350 }, [fc(), fj("judge-a"), fj("judge-b")], "v1/red-handoff");
  const pC = spawnC(w, "critic", "critic-final"), pA = spawnC(w, "judge", "judge-a");
  await new Promise(r => setTimeout(r, 270));
  const [rC, rA, rB] = await Promise.all([pC, pA, spawnC(w, "judge", "judge-b")]);
  assertRedBatch(w, suite, 1, [{ res: rC, role: "critic" }, { res: rA, role: "judge" }, { res: rB, role: "judge" }]);
  assertGreenRetry(w, suite, cB(w, "judge", "judge-a"), 2);
});

test("MCP-14 (D-0061/R26-2): normal-entry call.mjs --prepare does not mistake a SIGSTOP-paused live g1 claimant (>600ms) for dead, shares single red verdict [2,2], and retries cleanly; loss: false-verdict/wrong-result", async t => {
  const { w, suite } = setupSuiteWorld(t, "mcp14-sigstop-", { failRuns: [1], delayMs: 250 }, [fc(), fj()], "v1/sigstop-claim");
  const preloadSrc = [
    'import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";',
    'const re = /[/\\\\]g1\\.claim$/, oO = fs.openSync, oL = fs.linkSync; let s = false; const pause = () => { if (!s) { s = true; process.kill(process.pid, "SIGSTOP"); } };',
    'fs.openSync = function (p, f, ...r) { const res = oO.call(this, p, f, ...r); if (typeof p === "string" && re.test(p) && ((typeof f === "string" && f.includes("x")) || (typeof f === "number" && (f & fs.constants.O_EXCL) !== 0))) pause(); return res; };',
    'fs.linkSync = function (e, n) { const res = oL.call(this, e, n); if (typeof n === "string" && re.test(n)) pause(); return res; }; syncBuiltinESMExports();',
  ].join("\n") + "\n";
  const preload = put(makeDir(t, "mcp14-preload-"), "pause-claim.mjs", preloadSrc);
  const caller1 = startNode(cli("call"), cB(w, "critic", "critic-final"), w.env, { nodeArgs: ["--import", pathToFileURL(preload).href] });
  t.after(() => { try { caller1.child.kill("SIGCONT"); } catch {} });
  const genRoot = join(suiteStore(w.product), ".gen"), findGen = () => existsSync(genRoot) ? (h => h ? join(genRoot, h) : null)(readdirSync(genRoot).find(n => existsSync(join(genRoot, n, "g1.claim")))) : null;
  await waitUntil(() => { if (caller1.child.exitCode !== null) throw new Error(`caller1 exited ${caller1.child.exitCode}`); if (!findGen()) return false;
    const st = spawnSync("ps", ["-o", "state=", "-p", String(caller1.child.pid)], { encoding: "utf8" }); return st.status === 0 && /^T/.test(st.stdout.trim()); });
  const genDir = findGen(); assert.ok(genDir && suite.count() === 0);
  const caller2 = startNode(cli("call"), cB(w, "judge", "judge-final"), w.env);
  await new Promise(r => setTimeout(r, 700));
  const g2Paused = existsSync(join(genDir, "g2.claim"));
  caller1.child.kill("SIGCONT");
  const [res1, res2] = await Promise.all([caller1.done, caller2.done]);
  assert.ok(!g2Paused && !existsSync(join(genDir, "g2.claim")));
  assertRedBatch(w, suite, 1, [{ res: res1, role: "critic" }, { res: res2, role: "judge" }]);
  assertGreenRetry(w, suite, cB(w, "judge", "judge-final"), 2);
});

test("MCP-15 (D-0064/T5): self-loop.mjs patch commits bounded LP-NNNN fixes, updates records index, resets streak after actor handoff, keeps window.mjs open working, and blocks protected push until convergence; loss: false-verdict/stuck", async t => {
  const w = setupWorld(t);
  runNode(cli("records-check"), ["--repo", w.records, "--write"], w.env);
  if (git(w.records, w.env, "status", "--porcelain=v1")) commitAll(w.records, w.env, "ensure clean index baseline");
  const patch = (reason, extra = []) => runNode(cli("self-loop"), ["patch", "--records", w.records, "--reason", reason, "--verify", SUITE_CMD, ...extra, "--json"], w.env);
  put(w.product, "src/a.mjs", "export const a = 10;\n");
  const dry = JSON.parse(patch("Dry run fix", ["--dry-run"]).stdout);
  assert.deepEqual([dry.ok, dry.dryRun, dry.files, dry.lines.total, git(w.product, w.env, "status", "--porcelain=v1") !== ""], [true, true, ["src/a.mjs"], 2, true]);

  const lp1 = patch("Update exported constant a"), p1 = JSON.parse(lp1.stdout);
  assert.ok(lp1.status === 0 && p1.ok && p1.handoff.id === "LP-0001" && p1.handoff.role === "lead-patch" && p1.handoff.product.base === w.baseline && p1.handoff.verify.exit === 0 && p1.handoff.audit.violations === 0);
  assert.deepEqual([git(w.product, w.env, "status", "--porcelain=v1"), git(w.product, w.env, "rev-parse", "HEAD")], ["", p1.handoff.product.commit]);
  await t.test("records-check passes without index-drift after lead-patch", () => { const r = runNode(cli("records-check"), ["--repo", w.records, "--json"], w.env); assert.deepEqual([r.status, JSON.parse(r.stdout).failures], [0, []]); });
  const prov = verifyProvenance({ repo: w.product, records: w.records, sha: p1.handoff.product.commit, branch: "loop/v1", mode: "base" });
  assert.deepEqual([prov.unattested, prov.waveGate.missing.includes("provenance")], [[], false]);
  assert.equal(runNode(cli("suite-green"), ["--repo", w.product, "--sha", p1.handoff.product.commit, "--command", SUITE_CMD, "--format", "node-test"], w.env).status, 0);
  assert.equal(runNode(cli("gated-push"), ["--verify-only", "--repo", w.product, "--branch", "main", "--sha", p1.handoff.product.commit, "--owner-store", w.storeDir], w.env).status, 2);
  await t.test("window.mjs open omitting --start-round succeeds with round-less lead-patch entries", () => assert.equal(runNode(cli("window"),
    ["open", "--records", w.records, "--phase", "v1", "--horizon", "2", "--goal", "Default startRound after LP", "--invariant", "Smoke tests stay green", "--json"], w.env).status, 0));
  put(w.product, "src/a.mjs", "export const a = 20;\n"); put(w.product, "src/b.mjs", Array.from({ length: 25 }, (_, i) => `export const b${i} = ${i};`).join("\n") + "\n");
  const lp2 = patch("Selective a.mjs patch", ["--files", "src/a.mjs"]);
  assert.ok(lp2.status === 0 && JSON.parse(lp2.stdout).handoff.id === "LP-0002" && /src\/b\.mjs/.test(git(w.product, w.env, "status", "--porcelain=v1")));
  git(w.product, w.env, "checkout", "--", "src/b.mjs");
  put(w.product, "src/a.mjs", "export const a = 30;\n");
  const lp3Denied = patch("Third consecutive patch"), out3 = lp3Denied.stdout + lp3Denied.stderr;
  assert.ok(lp3Denied.status === 2 && /lead-patch/.test(out3) && /2\/2/.test(out3));
  git(w.product, w.env, "checkout", "--", "src/a.mjs");
  put(w.records, "plans/PL-0001.md", planText("PL-0001", [pk("actor-a", "actor", "R-0002-actor-a", ["src/a.mjs"]), pk("critic-a", "critic", "R-0002-critic-a", ["acceptance/**"], { needs: ["actor-a"], reviews: ["actor-a"] })]));
  writeTask(w, "R-0002-actor-a"); writeTask(w, "R-0002-critic-a"); commitAll(w.records, w.env, "add PL-0001 for streak reset");
  const prepA = JSON.parse(runNode(cli("dispatch"), ["prepare", "--config", w.configPath, "--plan", "PL-0001", "--json"], w.env).stdout).prepared[0];
  stageWs(w, prepA.ws, { sid: `sess-${prepA.nonce}`, prompt: prepA.prompt, wt: prepA.wt, report: "# R-0002-actor-a\n\nReset.\n", files: { "src/a.mjs": "export const a = 31;\n" } });
  assert.equal(runNode(cli("dispatch"), ["record", "--config", w.configPath, "--plan", "PL-0001", "--json"], w.env).status, 0);
  git(w.product, w.env, "checkout", "-q", "loop/v1");
  assert.notEqual(git(w.product, w.env, "rev-parse", "loop/v1"), p1.handoff.product.commit);
  put(w.product, "src/a.mjs", "export const a = 32;\n");
  const lp3 = patch("Patch allowed after actor reset");
  assert.ok(lp3.status === 0 && JSON.parse(lp3.stdout).handoff.id === "LP-0003");
});

test("MCP-16 (D-0064/T5): self-loop.mjs patch enforces line/file caps, D-0016 prose ban, verify gate, branch guard, binary file refusal, and detached HEAD refusal; loss: false-verdict", t => {
  const w = setupWorld(t);
  for (const [label, prep, pats, extra = [], verify = SUITE_CMD] of [
    ["line cap", () => put(w.product, "src/a.mjs", Array.from({ length: 22 }, (_, i) => `export const a${i} = ${i};`).join("\n") + "\n"), [/cap/, /20/]],
    ["file cap", () => { for (const n of ["a", "b", "c", "d"]) put(w.product, `src/${n}.mjs`, `export const ${n} = 99;\n`); }, [/cap/, /3/]],
    ["prose ban", () => put(w.product, "src/a.mjs", "// Explain why constant changed.\nexport const a = 2;\n"), [/prose/, /D-0016/]],
    ["verify fail", () => put(w.product, "src/a.mjs", "export const a = 2;\n"), [/--verify/, /4/], [], "node -e 'process.exit(4)'"],
    ["binary file", () => put(w.product, "src/blob.bin", Buffer.from([0, 1, 2, 3])), [/binary file/], ["--files", "src/blob.bin"]],
    ["protected branch", () => { git(w.product, w.env, "checkout", "-q", "main"); put(w.product, "src/a.mjs", "export const a = 2;\n"); }, [/protected/]],
    ["detached HEAD", () => { git(w.product, w.env, "checkout", "-q", "--detach", w.baseline); put(w.product, "src/a.mjs", "export const a = 2;\n"); }, [/HEAD is detached/]],
  ]) {
    prep();
    const r = runNode(cli("self-loop"), ["patch", "--records", w.records, "--reason", label, "--verify", verify, ...extra, "--json"], w.env);
    assert.equal(r.status, 2, label);
    for (const pat of pats) assert.match(r.stdout + r.stderr, pat, label);
    git(w.product, w.env, "checkout", "--", "."); git(w.product, w.env, "clean", "-fdq");
  }
});
