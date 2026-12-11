// F-0008, F-0021, D-0016, D-0041, D-0042, D-0060
import "../lib/unbind-git.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const here = dirname(fileURLToPath(import.meta.url));
export const fixtures = join(here, "fixtures"), scripts = join(here, ".."), skill = join(scripts, "..");
process.env.SELF_LOOP_TEST = "1";
export const temp = (name = "self-loop-test-") => realpathSync(mkdtempSync(join(tmpdir(), name)));
export const mkTmp = (name = "self-loop-test-", t = null) => { const dir = temp(name); if (t?.after) t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
export const sha256 = data => createHash("sha256").update(data).digest("hex");
const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
process.env.GIT_AUTHOR_NAME ??= "t"; process.env.GIT_AUTHOR_EMAIL ??= "t@example.invalid";
process.env.GIT_COMMITTER_NAME ??= "t"; process.env.GIT_COMMITTER_EMAIL ??= "t@example.invalid";

export const git = (repoDir, ...argv) => execFileSync("git", ["-C", repoDir, ...argv], { encoding: "utf8", env: ENV }).trim();
export function writeFiles(root, files) {
  for (const [rel, val] of Object.entries(files)) {
    const abs = join(root, rel); mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, typeof val === "string" || Buffer.isBuffer(val) ? val : JSON.stringify(val));
  }
}
export function writeJsonl(file, rows) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  return file;
}
export function commitAll(dir, msg = "commit", extraEnv = null) {
  git(dir, "add", "-A");
  execFileSync("git", ["-C", dir, "-c", "core.hooksPath=/dev/null", "commit", "-qm", msg], { encoding: "utf8", env: extraEnv ? { ...ENV, ...extraEnv } : ENV });
  return git(dir, "rev-parse", "HEAD");
}
export function repo(files = {}, dir = temp()) {
  git(dir, "init", "-q", "-b", "main"); writeFiles(dir, files);
  if (Object.keys(files).length) { git(dir, "add", "-A"); git(dir, "commit", "-q", "-m", "init"); }
  return dir;
}
export function initGitRepo(files = {}, { prefix = "self-loop-repo-", dir = null, bare = false, branch = "main", remote = null, t = null } = {}) {
  const root = dir ?? mkTmp(prefix, t);
  mkdirSync(root, { recursive: true });
  if (bare) { git(root, "init", "-q", "--bare"); return root; }
  git(root, "init", "-q", "-b", branch); writeFiles(root, files);
  if (Object.keys(files).length) commitAll(root, "init");
  if (remote) git(root, "remote", "add", "origin", remote);
  return root;
}
export function makeRecordsRepo(files = {}, { loop = null, storeName = null, dir = null, t = null } = {}) {
  const records = initGitRepo({ "README.md": "# records\n", "records.json": "{}\n", ...files }, { prefix: "self-loop-rec-", dir, t });
  if (loop) { writeFiles(records, { "loop.json": JSON.stringify(loop, null, 2) + "\n" }); commitAll(records, "loop config"); }
  if (!storeName) return records;
  const store = mkTmp("self-loop-store-", t);
  writeFiles(store, { "products.json": JSON.stringify({ products: [{ name: storeName, records }] }) + "\n" });
  return { records, store };
}
export const runNode = (script, args = [], opts = {}) => spawnSync(process.execPath, [join(scripts, script), ...args], { encoding: "utf8", ...opts });
export function makeHandoff(overrides = {}) {
  const round = overrides.round ?? 1, role = overrides.role ?? "actor", step = overrides.step ?? role;
  const pad = String(round).padStart(4, "0"), record = overrides.record ?? `rounds/${pad}-${step}.md`;
  return {
    id: `R-${pad}-${step}`, time: "2026-11-24T01:00:00Z", phase: "v1", round, step, role, attempt: 1,
    agent: { runner: "claude" }, view: "a".repeat(40), product: null, audit: { violations: 0 }, record, files: [record], ...overrides,
  };
}

export function s4History() {
  const product = repo({}), commits = new Map();
  for (const { sha, parent, refs, access } of JSON.parse(readFileSync(join(fixtures, "s4-history.json"), "utf8"))) {
    git(product, "read-tree", "--empty");
    if (access) { writeFiles(product, { "src/access.js": access.join("\n") + "\n" }); git(product, "add", "src/access.js"); }
    const replay = git(product, "commit-tree", git(product, "write-tree"), ...(parent ? ["-p", commits.get(parent)] : []), "-m", sha);
    commits.set(sha, replay);
    for (const ref of refs) git(product, "update-ref", ref, replay);
  }
  git(product, "remote", "add", "origin", "https://github.com/example-org/example-app.git");
  return { product, commits };
}
export function grepTree(dir, needle) {
  const hits = [], walk = d => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (readFileSync(p, "utf8").includes(needle)) hits.push(p.slice(dir.length + 1)); } };
  if (existsSync(dir)) walk(dir);
  return hits;
}
export const BRIEFS = { shared: "engines/shared.md", critic: "engines/critic.md", actor: "engines/actor.md", judge: "engines/judge.md", reviewer: "engines/frame-reviewer.md" };
export const green = (name = "verify", app = "github-actions", conclusion = "success", started_at = "2026-11-20T00:00:00Z") => ({ app, name, status: "completed", conclusion, started_at });

export function fakeGh(served = {}) {
  const bin = temp("self-loop-gh-"), data = join(bin, "runs.json"), log = join(bin, "queries");
  const serve = runs => writeFileSync(data, JSON.stringify(runs));
  serve(served);
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require("node:fs");
const m = /^repos\\/([^/]+\\/[^/]+)\\/commits\\/([0-9a-f]{40})\\/check-runs\\?/.exec(process.argv.find(a => a.startsWith("repos/")) ?? "");
if (process.argv[2] !== "api" || !m) process.exit(78);
appendFileSync(${JSON.stringify(log)}, m[1] + " " + m[2] + "\\n");
const runs = JSON.parse(readFileSync(${JSON.stringify(data)}, "utf8"))[m[1]]?.[m[2]];
if (!Array.isArray(runs)) process.exit(1);
for (const r of runs) console.log(JSON.stringify(r));
`, { mode: 0o755 });
  const queries = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
  return { bin, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, serve, queries };
}

export function fakeAws(initialState = {}) {
  const bin = temp("self-loop-aws-"), data = join(bin, "state.json"), log = join(bin, "calls.jsonl");
  const serve = nextState => writeFileSync(data, JSON.stringify(nextState));
  serve(initialState);
  writeFileSync(join(bin, "aws"), `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require("node:fs");
const argv = process.argv.slice(2);
const keys = ["AWS_REGION","AWS_DEFAULT_REGION","AWS_PROFILE","AWS_IGNORE_CONFIGURED_ENDPOINT_URLS","AWS_CLI_AUTO_PROMPT","AWS_PAGER"];
const snap = Object.fromEntries(keys.map(k => [k, process.env[k]]));
snap.endpointKeys = Object.keys(process.env).filter(k => /^AWS_ENDPOINT_URL/i.test(k));
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, env: snap }) + "\\n");
const state = JSON.parse(readFileSync(${JSON.stringify(data)}, "utf8"));
const fail = (s, m) => { process.stderr.write(m + "\\n"); process.exit(s); };
const out = v => { process.stdout.write((typeof v === "string" ? v : JSON.stringify(v)) + "\\n"); process.exit(0); };
const maybeFail = e => { if (e) fail(e.status ?? 254, e.stderr ?? "ServiceException"); };
function parseFlags(tokens, allowed) {
  const flags = {};
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i], eq = t.indexOf("="), name = eq >= 0 ? t.slice(0, eq) : t;
    if (!t.startsWith("--")) fail(252, "Unknown positional argument: " + t);
    if (!allowed.has(name)) fail(252, "Unknown options: " + name);
    if (name === "--no-paginate") { if (eq >= 0) fail(252, "Flag takes no value: " + name); flags[name] = true; }
    else if (eq >= 0) flags[name] = t.slice(eq + 1);
    else if (i + 1 >= tokens.length) fail(252, "Missing value for " + name);
    else flags[name] = tokens[++i];
  }
  return flags;
}
if (argv[0] === "configure" && argv[1] === "get" && argv[2] === "region") {
  const f = parseFlags(argv.slice(3), new Set(["--profile"]));
  const region = state.profiles?.[f["--profile"] ?? process.env.AWS_PROFILE ?? "default"]?.region;
  if (!region) process.exit(1); out(region);
}
if (argv[0] === "sts" && argv[1] === "get-caller-identity") {
  parseFlags(argv.slice(2), new Set(["--region", "--profile", "--output"])); maybeFail(state.stsError);
  if (state.stsRaw !== undefined) { process.stdout.write(String(state.stsRaw)); process.exit(0); }
  const account = state.account ?? "123456789012";
  out({ UserId: "AIDAEXAMPLE0000000000", Account: account, Arn: "arn:aws:iam::" + account + ":user/ci" });
}
if (argv[0] === "codebuild" && argv[1] === "list-builds-for-project") {
  const f = parseFlags(argv.slice(2), new Set(["--project-name","--max-items","--starting-token","--no-paginate","--sort-order","--region","--profile","--output"]));
  if (f["--no-paginate"] && (f["--max-items"] !== undefined || f["--starting-token"] !== undefined)) fail(252, "Cannot specify --no-paginate with --max-items or --starting-token");
  const project = f["--project-name"]; if (!project) fail(252, "Missing --project-name");
  const proj = state.projects?.[project]; maybeFail(state.listError);
  if (proj?.listRaw !== undefined) { process.stdout.write(String(proj.listRaw)); process.exit(0); }
  if (proj === null) fail(254, "An error occurred (ResourceNotFoundException) when calling the ListBuildsForProject operation");
  if (!proj) out({ ids: [] });
  const total = proj.pages ? proj.pages.reduce((n, p) => n + (p.ids?.length ?? 0), 0) : (proj.ids?.length ?? 0);
  if (f["--sort-order"] !== undefined && total > 100) fail(254, "An error occurred (InvalidInputException) when calling the ListBuildsForProject operation: --sort-order is not supported for >100 builds");
  if (proj.pages) { const idx = f["--starting-token"] ? Number(String(f["--starting-token"]).replace(/^page_/, "")) : 0; out(proj.pages[idx] ?? { ids: [] }); }
  const allIds = proj.ids ?? [];
  if (f["--max-items"] === undefined && !f["--no-paginate"]) out({ ids: allIds });
  if (f["--no-paginate"]) out({ ids: allIds.slice(0, 100), ...(allIds.length > 100 ? { NextToken: "tok_100" } : {}) });
  const max = Number(f["--max-items"]), off = f["--starting-token"] ? Number(String(f["--starting-token"]).replace(/^tok_/, "")) : 0;
  if (!Number.isInteger(max) || max <= 0) fail(252, "Invalid --max-items");
  if (!Number.isInteger(off) || off < 0) fail(252, "Invalid --starting-token");
  out({ ids: allIds.slice(off, off + max), ...(off + max < allIds.length ? { NextToken: "tok_" + (off + max) } : {}) });
}
if (argv[0] === "codebuild" && argv[1] === "batch-get-builds") {
  const f = parseFlags(argv.slice(2), new Set(["--cli-input-json", "--region", "--profile", "--output"]));
  if (!f["--cli-input-json"]) fail(252, "Missing --cli-input-json");
  let input; try { input = JSON.parse(f["--cli-input-json"]); } catch { fail(252, "Invalid JSON for --cli-input-json"); }
  if (!Array.isArray(input?.ids) || !input.ids.length || input.ids.length > 100) fail(252, "Invalid ids in --cli-input-json");
  const all = state.builds ?? {}, omit = new Set(state.omitIds ?? []), builds = [], buildsNotFound = [];
  for (const id of input.ids) { if (omit.has(id)) continue; if (Object.hasOwn(all, id)) builds.push(all[id]); else buildsNotFound.push(id); }
  if (Array.isArray(state.extraBuilds)) builds.push(...state.extraBuilds);
  out({ builds, buildsNotFound });
}
fail(252, "Unsupported aws command: " + argv.join(" "));
`, { mode: 0o755 });
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : []);
  return { bin, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, serve, calls, clearCalls: () => writeFileSync(log, "") };
}

export const redOn = name => {
  const line = readFileSync(join(fixtures, "v0.2-red", "probes.log"), "utf8").split("\n").find(l => l.startsWith(`${name} `));
  if (!line) throw new Error(`no red evidence for ${name}`);
  return JSON.parse(line.slice(name.length + 1));
};
const pad4 = n => String(n).padStart(4, "0");
const globOf = list => (list ?? []).map(p => `${p.replace(/\/$/, "")}/**`).join(", ");
const renderPlan = (id, scope, phase, packages) => [
  `# ${id} Test plan`, `scope: ${scope}`, `phase: ${phase}`, "",
  ...packages.flatMap(p => [
    `## ${p.id}`, `role: ${p.role}`, `handoff: ${p.handoff}`, "authority: D-0001", `goal: Test ${p.id}`,
    `files: ${p.files ?? ""}`, "interface: fixed", "acceptance: pass", `needs: ${p.needs ?? ""}`,
    ...(p.reviews ? [`reviews: ${p.reviews}`] : []), "",
  ]),
].join("\n");
export async function setup(scenario = {}, overrides = {}) {
  const [{ call, normalize, preparedIn }, { gitOk, regularFiles }, { HANDOFFS, hasPhaseFrame, idOf, parseHandoffs },
    { plansFrom, snapshot }, { commitRecords }, { BLUEPRINT, inspectBlueprint, renderBlueprint }, { ownerAlarms }] = await Promise.all([
    import("../call.mjs"), import("../lib/git-plumbing.mjs"), import("../lib/handoff.mjs"), import("../lib/plan.mjs"),
    import("../lib/records-commit.mjs"), import("../lib/blueprint.mjs"), import("../lib/blueprint-alarms.mjs"),
  ]);
  const product = repo({ "src/a.js": "export const a = 1;\n", "test/a.test.js": "// cases\n", "docs/PURPOSE.md": "# Purpose\n\nBooks survive a restart.\n" });
  git(product, "branch", "loop/s5"); git(product, "remote", "add", "origin", "https://github.com/example/product.git");
  const sealed = repo({ "case-07.mjs": "export default { expects: 'SEALED_CASE_07' }\n" });
  const initPhase = overrides.phase ?? "S5", owns = overrides.owns ?? { critic: ["test"], actor: ["src"] }, extraRecords = overrides.recordFiles ?? {};
  const files = {
    "README.md": "# loop records\n", "purpose/P-0001.md": "# P-0001 Test purpose\n",
    "decisions/D-0001.md": "# D-0001 Test decision\n\nid: D-0001\nby: owner\nstatus: active\n",
    "blueprint/F-0001.md": `# F-0001 Test feature\n\nid: F-0001\nphase: ${initPhase}\nrequirements: P-0001\n`,
    ...Object.fromEntries(Object.values(BRIEFS).map(p => [p, `# ${p}\n\nBrief text.\n`])),
    ...(overrides.plans !== false && !Object.keys(extraRecords).some(k => k.startsWith("plans/")) ? {
      "plans/PL-0001.md": renderPlan("PL-0001", "helper/r1", initPhase, [
        { id: "critic", role: "critic", handoff: "R-0001-critic", files: globOf(owns.critic), reviews: "actor" },
        { id: "actor", role: "actor", handoff: "R-0001-actor", files: globOf(owns.actor) },
        { id: "judge-cov", role: "judge", handoff: "R-0001-judge-cov", files: "" },
      ]),
      "plans/PL-0002.md": renderPlan("PL-0002", "helper/r1-judge", initPhase, [{ id: "judge", role: "judge", handoff: "R-0001-judge", files: "" }]),
    } : {}),
    ...extraRecords,
  };
  if (overrides.frame !== false) {
    const rec = "rounds/0001-reviewer-frame.md";
    files[rec] = "# R-0001-reviewer-frame\n";
    files["metrics/handoffs.jsonl"] = JSON.stringify(makeHandoff({
      id: "R-0001-reviewer-frame", time: "2026-11-20T00:00:00Z", phase: initPhase, round: 1,
      step: "reviewer-frame", role: "reviewer", record: rec, files: [rec], view: "f".repeat(40),
    })) + "\n";
  }
  const bp = inspectBlueprint(product, { files: Object.keys(files).sort(), read: p => files[p] });
  files[BLUEPRINT] ??= renderBlueprint(bp, ownerAlarms(bp).map(a => a.detail));
  const records = repo(files), dir = temp("self-loop-run-"), scenarioFile = join(dir, "scenario.json");
  writeFileSync(scenarioFile, JSON.stringify(scenario));
  const agent = () => ({ runner: "cmd", cmd: [process.execPath, join(here, "fake-agent.mjs"), scenarioFile] });
  const { recordFiles, frame, plans, ...rest } = overrides;
  const cfg = normalize({
    product, branch: "loop/s5", records, phase: initPhase, workDir: join(dir, "work"), briefs: BRIEFS, sealed: [sealed],
    purpose: ["docs/PURPOSE.md"], owns, protected: ["main"], commitPrefix: "loop(s5)",
    agents: { critic: agent(), actor: agent(), judge: agent(), reviewer: agent() }, ...rest,
  }, dir);
  const logs = [];
  const ensurePlan = (role, round, step) => {
    if (role === "reviewer" || (role === "judge" && /^judge-(?:frame|comments)(?:-[a-z]+)*$/.test(step)) || process.env.SELF_LOOP_TEST !== "1") return {};
    if (!Number.isInteger(round) || round < 1 || (step !== role && !new RegExp(`^${role}(-[a-z]+)+$`).test(step))) return {};
    if (gitOk(cfg.records, "cat-file", "-e", `HEAD:${HANDOFFS}`) && !gitOk(cfg.records, "diff", "--quiet", "HEAD", "--", HANDOFFS)) return {};
    const head = git(cfg.records, "rev-parse", "HEAD"), paths = new Set(regularFiles(cfg.records, head).map(f => f.path));
    const handoffs = paths.has(HANDOFFS) ? parseHandoffs(git(cfg.records, "show", `${head}:${HANDOFFS}`)) : [];
    if (!hasPhaseFrame(handoffs, cfg.phase, p => paths.has(p))) return {};
    const wanted = idOf(round, step), all = plansFrom(snapshot(cfg.records, "HEAD"));
    for (const p of all.filter(x => x.phase === cfg.phase && !all.some(q => q.supersedes === x.id))) {
      const hit = p.packages.find(pkg => pkg.role === role && pkg.handoff === wanted);
      if (hit) return { plan: p.id, package: hit.id };
    }
    const planId = `PL-${pad4(Math.max(9, ...all.map(p => Number(p.id.slice(3))).filter(Number.isFinite)) + 1)}`;
    const liveSame = preparedIn(cfg).some(w => w.liveWorkspace && w.role === role);
    const scopeFiles = liveSame ? "" : role === "actor" ? globOf(cfg.owns.actor) : role === "critic" ? globOf(cfg.owns.critic) : "";
    const pkgs = role === "actor" ? [
      { id: step, role: "actor", handoff: wanted, files: scopeFiles },
      { id: `${step}-cr`, role: "critic", handoff: `R-${pad4(round)}-critic-${step.replace(/[^a-z]/g, "")}cov`, files: "", reviews: step },
      { id: `${step}-jg`, role: "judge", handoff: `R-${pad4(round)}-judge-${step.replace(/[^a-z]/g, "")}cov`, files: "" },
    ] : [{ id: step, role, handoff: wanted, files: scopeFiles }];
    commitRecords(cfg.records, ({ files: fset, add }) => {
      if (!fset.has("decisions/D-0001.md")) add("decisions/D-0001.md", "# D-0001 Test decision\n\nid: D-0001\nby: owner\nstatus: active\n");
      add(`plans/${planId}.md`, renderPlan(planId, `helper/${cfg.phase}/${round}/${step}`, cfg.phase, pkgs));
      return { message: `helper plan ${planId}` };
    });
    return { plan: planId, package: step };
  };
  const run = (role, opts = {}) => {
    const round = opts.round ?? 1, step = opts.step ?? role;
    const auto = opts.plan === undefined && opts.package === undefined && opts.pkg === undefined ? ensurePlan(role, round, step) : {};
    return call(cfg, role, { round, step, task: `Task for the ${role}.\nfeatures: ${role === "reviewer" ? "none" : "F-0001"}\n`, ...auto, ...opts }, { log: m => logs.push(m) });
  };
  return {
    cfg, product, records, sealed, dir, scenarioFile, logs, run,
    counts: () => (existsSync(`${scenarioFile}.counts.json`) ? JSON.parse(readFileSync(`${scenarioFile}.counts.json`, "utf8")) : {}),
    prompt: (role, n) => readFileSync(`${scenarioFile}.${role}.${n}.prompt`, "utf8"),
    scenarioSet: s => writeFileSync(scenarioFile, JSON.stringify(s)),
  };
}
const CLEAR_ENV = ["SELF_LOOP_OWNER_STORE", "SELF_LOOP_CONFIG", "NODE_TEST_CONTEXT", "GEMINI_HOME", "ANTIGRAVITY_APP_DATA_DIR", "ANTIGRAVITY_LS_VERSION",
  "ANTIGRAVITY_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CONFIG_HOME", "ORCA_USER_DATA", "ORCA_USER_DATA_PATH", "ORCA_AGENT_SESSION_ID",
  "ORCA_STRUCTURED_SESSION", "ORCA_CLI_COMMAND", "ORCA_ENVIRONMENT", "ORCA_PAIRING_CODE", "ORCA_APP_VERSION", "ORCA_VERSION"];
export function isolatedEnv(extra = {}) {
  const env = { ...process.env, HOME: temp("self-loop-home-") };
  for (const k of CLEAR_ENV) delete env[k];
  return { ...env, ...extra };
}
export const cleanEnv = isolatedEnv;
export const selfLoop = (args, { cwd = process.cwd(), env = isolatedEnv() } = {}) => runNode("self-loop.mjs", args, { cwd, env });
export function loopProduct({ phase = "v1", activity = null, loop = {}, loopJson = true, dir = temp("self-loop-product-") } = {}) {
  const product = join(dir, "product"), records = join(dir, "records");
  mkdirSync(product, { recursive: true }); mkdirSync(records, { recursive: true });
  repo({ "src/a.js": "export const a = 1;\n" }, product); git(product, "branch", "loop/v1");
  const files = {
    "README.md": "# records\n", "records.json": "{}\n", "purpose/P-0001.md": "# P-0001 Purpose\n",
    "blueprint/F-0001.md": `# F-0001 Feature\n\nid: F-0001\nphase: ${phase}\nrequirements: P-0001\n`,
  };
  if (activity) files["metrics/blueprint.jsonl"] = JSON.stringify({ feature: "F-0001", phase, status: "building", time: activity, by: "lead", note: "Work started", evidence: {} }) + "\n";
  if (loopJson) files["loop.json"] = JSON.stringify({
    product, branch: "loop/v1", records: ".", workDir: join(dir, "work"), phase, briefs: BRIEFS,
    agents: { critic: { runner: "codex" }, actor: { runner: "claude" }, judge: { runner: "codex" }, reviewer: { runner: "claude" } }, ...loop,
  }, null, 2) + "\n";
  repo(files, records);
  return { dir, product, records };
}
export const ownerStore = (products, { roots = [], dir = temp("self-loop-owner-"), bound = {} } = {}) =>
  repo({ "README.md": "# Owner store\n", "products.json": JSON.stringify({ products, roots, ...bound }, null, 2) + "\n" }, dir);
export const ROOMY = { maxLoadRatio: 1e9, minAvailableMemoryGB: 0 };
export const CROWDED = { minAvailableMemoryGB: 1e9 };
export const roomyStore = () => ownerStore([], { bound: ROOMY });
