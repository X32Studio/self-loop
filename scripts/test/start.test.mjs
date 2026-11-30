// F-0003, F-0009, F-0021, D-0016, D-0065, D-0066, D-0067, R-0001-judge
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { argv, load } from "../call.mjs";
import { UsageError } from "../lib/args.mjs";
import { git as plumbingGit, gitOk as plumbingGitOk, run as plumbingRun } from "../lib/git-plumbing.mjs";
import { initLoop } from "../lib/init.mjs";
import { cleanEnv, commitAll, CROWDED, git, loopProduct, makeHandoff, ownerStore, repo, ROOMY, selfLoop, temp, writeFiles } from "./helpers.mjs";

const NOW = "2026-11-21T12:00:00.000Z";
const hoursBefore = h => new Date(Date.parse(NOW) - h * 3600_000).toISOString();
const entry = (name, records) => ({ name, records });
const esc = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const snap = (...products) => products.map(p => `${git(p.records, "rev-parse", "HEAD")} ${git(p.records, "status", "--porcelain")}`);
const ledger = records => {
  try { return git(records, "show", "HEAD:metrics/alarms.jsonl").split("\n").filter(Boolean).map(l => JSON.parse(l)); }
  catch { return []; }
};
const activity = (p, time) => {
  const file = join(p.records, "metrics/blueprint.jsonl");
  writeFileSync(file, readFileSync(file, "utf8") + JSON.stringify({ feature: "F-0001", phase: "v1", status: "designing", time, by: "lead", note: "Resumed", evidence: {} }) + "\n");
  git(p.records, "commit", "-qam", "activity");
};

test("start shows every product's committed stall alarms, drops resolved alarms, and writes nothing", () => {
  const lead = loopProduct({ activity: hoursBefore(1) }), idle = loopProduct({ activity: hoursBefore(30) });
  const unattended = loopProduct({ activity: hoursBefore(40), loop: { tick: { onStall: "resume" } } });
  const store = ownerStore([entry("lead", lead.records), entry("idle", idle.records), entry("unattended", unattended.records)]);
  const env = cleanEnv({ SELF_LOOP_OWNER_STORE: store });
  assert.equal(selfLoop(["tick", "--now", NOW], { env }).status, 2);
  assert.equal(ledger(idle.records).length, 1);
  const before = snap(lead, idle, unattended);

  for (const cwd of [lead.product, join(lead.records, "blueprint"), idle.product]) {
    const start = selfLoop(["start", "--now", NOW], { cwd, env });
    assert.equal(start.status, 0, `${cwd}: ${start.stderr}`);
    assert.match(start.stdout, new RegExp(`STALL idle \\(${esc(idle.records)}\\).*since ${esc(hoursBefore(30))}.*alarm raised ${esc(NOW)}.*onStall show`));
    assert.match(start.stdout, new RegExp(`STALL unattended \\(${esc(unattended.records)}\\).*onStall resume: resume unavailable`));
    assert.doesNotMatch(start.stdout, /STALL lead/);
    assert.match(start.stdout, /1 registered product\(s\) quiet/);
  }
  const fromLead = selfLoop(["start", "--now", NOW], { cwd: lead.product, env }).stdout;
  assert.match(fromLead, new RegExp(`This session: lead · ${esc(lead.records)}`));
  assert.match(fromLead, /Phase v1 · loop\/v1 at [0-9a-f]{40}/);
  assert.deepEqual(snap(lead, idle, unattended), before);

  const json = selfLoop(["start", "--now", NOW, "--json"], { cwd: lead.product, env });
  const report = JSON.parse(json.stdout), stalls = Object.fromEntries(report.findings.filter(f => f.kind === "stall").map(f => [f.product, f]));
  assert.deepEqual([json.status, Object.keys(stalls).sort(), stalls.idle.raised, stalls.idle.alarm, report.session.product], [0, ["idle", "unattended"], NOW, ledger(idle.records)[0].key, "lead"]);
  assert.match(stalls.unattended.action, /resume unavailable/);
  assert.deepEqual(snap(lead, idle, unattended), before);

  const lead2 = loopProduct({ activity: hoursBefore(1) }), short = loopProduct({ activity: hoursBefore(3) });
  const env2 = cleanEnv({ SELF_LOOP_OWNER_STORE: ownerStore([entry("lead", lead2.records), entry("short", short.records)]) });
  assert.equal(selfLoop(["tick", "--now", NOW, "--hours", "2"], { env: env2 }).status, 2);
  assert.match(selfLoop(["start", "--now", NOW], { cwd: lead2.product, env: env2 }).stdout, new RegExp(`STALL short .*since ${esc(hoursBefore(3))}.*alarm raised ${esc(NOW)}`));
  activity(short, hoursBefore(0.5));
  const resumed = selfLoop(["start", "--now", NOW], { cwd: lead2.product, env: env2 });
  assert.equal(resumed.status, 0); assert.doesNotMatch(resumed.stdout, /STALL short/); assert.match(resumed.stdout, /2 registered product\(s\) quiet/);
});

test("start handles unrecorded stalls, outside/no-registry sessions, deleted products, and --owner-store bounds", () => {
  const lead = loopProduct({ activity: hoursBefore(1) }), idle = loopProduct({ activity: hoursBefore(30) });
  const env = cleanEnv({ SELF_LOOP_OWNER_STORE: ownerStore([entry("lead", lead.records), entry("idle", idle.records)]) });
  const before = snap(lead, idle), unrec = selfLoop(["start", "--now", NOW], { cwd: lead.product, env });
  assert.equal(unrec.status, 0); assert.match(unrec.stdout, /STALL idle .*no alarm recorded/); assert.match(unrec.stdout, /heartbeat/);
  assert.deepEqual([snap(lead, idle), ledger(idle.records)], [before, []]);

  const old = loopProduct({ loopJson: false });
  const store2 = ownerStore([entry("idle", idle.records), entry("old", old.records), entry("gone", join(temp(), "deleted"))]);
  const env2 = cleanEnv({ SELF_LOOP_OWNER_STORE: store2 }), outsideDir = temp();
  assert.equal(selfLoop(["tick", "--now", NOW], { env: env2 }).status, 2);
  const outside = selfLoop(["start", "--now", NOW], { cwd: outsideDir, env: env2 });
  assert.equal(outside.status, 0);
  for (const re of [/STALL idle .*alarm raised/, /NO LOOP old/, /MISSING gone/, /--config <loop\.json>/]) assert.match(outside.stdout, re);
  const outJson = JSON.parse(selfLoop(["start", "--now", NOW, "--json"], { cwd: outsideDir, env: env2 }).stdout);
  assert.equal(outJson.session.product, null); assert.match(outJson.session.problem, /--config <loop\.json>/);

  const noStore = cleanEnv({ SELF_LOOP_OWNER_STORE: join(temp(), "nowhere") });
  const alone = selfLoop(["start", "--now", NOW, "--config", join(idle.records, "loop.json")], { cwd: temp(), env: noStore });
  assert.equal(alone.status, 0);
  for (const re of [/no product registry/, /Phase v1 · loop\/v1/, /stall alarm raised/]) assert.match(alone.stdout, re);
  assert.equal(selfLoop(["start", "--now", "yesterday"], { env: env2 }).status, 64);

  rmSync(idle.product, { recursive: true, force: true });
  for (const cwd of [lead.product, idle.records]) assert.match(selfLoop(["start", "--now", NOW], { cwd, env }).stdout, /STALL idle .*alarm raised/);
  assert.match(selfLoop(["start", "--now", NOW], { cwd: idle.records, env }).stdout, /This session: idle[\s\S]*next failed: /);

  const crowded = ownerStore([entry("lead", lead.records)], { bound: CROWDED }), roomy = ownerStore([entry("lead", lead.records)], { bound: ROOMY });
  const hostLine = txt => txt.split("\n").find(l => l.startsWith("Host ")) ?? "";
  const flagged = selfLoop(["start", "--now", NOW, "--owner-store", crowded], { cwd: lead.product, env: cleanEnv({ SELF_LOOP_OWNER_STORE: roomy }) });
  assert.equal(flagged.status, 0); assert.match(flagged.stdout, new RegExp(`owner store ${esc(crowded)}`));
  const fHost = hostLine(flagged.stdout);
  assert.match(fHost, /^Host over\b/); assert.ok(fHost.includes(join(crowded, "products.json")) && fHost.includes("minAvailableMemoryGB"));
  const reversed = selfLoop(["start", "--now", NOW, "--owner-store", roomy], { cwd: lead.product, env: cleanEnv({ SELF_LOOP_OWNER_STORE: crowded }) });
  const rHost = hostLine(reversed.stdout);
  assert.match(rHost, /^Host within\b/); assert.ok(rHost.includes(join(roomy, "products.json")) && rHost.includes("maxLoadRatio, minAvailableMemoryGB"));
});

test("D-0065..D-0068: initLoop presets, arbitrary providers/adapters/models, and invalid flag rejection", () => {
  const env = cleanEnv();
  const expectedModels = { actor: { model: "gemini-2.5-flash", effort: "high" }, critic: { model: "gemini-2.5-pro", effort: "xhigh" }, judge: { model: "gemini-2.5-pro-exp", effort: "high" }, reviewer: { model: "gemini-2.5-pro-exp", effort: "high" } };
  for (const [opts, runner, provider] of [
    [{ harness: "paseo" }, "paseo", "better-paseo-antigravity"], [{ provider: "better-paseo-antigravity" }, "paseo", "better-paseo-antigravity"],
    [{ harness: "paseo", provider: "better-paseo-antigravity" }, "paseo", "better-paseo-antigravity"],
  ]) {
    const product = repo({ "src/a.js": "export const a = 1;\n" }), res = initLoop({ cwd: product, env, ...opts }), raw = JSON.parse(readFileSync(res.config, "utf8"));
    assert.deepEqual([raw.judgeIndependence, load(res.config).judgeIndependence], ["model", "model"]);
    for (const [role, spec] of Object.entries(expectedModels)) {
      assert.deepEqual(raw.agents[role], { runner, provider, ...spec }, `${role} ${JSON.stringify(opts)}`);
      assert.equal(argv(raw.agents[role], { confined: role === "reviewer", cwd: product, addDirs: [] }), null);
    }
  }
  const baseCfg = JSON.parse(readFileSync(initLoop({ cwd: repo({ "src/a.js": "1\n" }), env }).config, "utf8"));
  assert.equal("judgeIndependence" in baseCfg, false);
  assert.deepEqual(baseCfg.agents, { critic: { runner: "codex" }, actor: { runner: "claude" }, judge: { runner: "codex" }, reviewer: { runner: "claude" } });

  const invalidProd = repo({ "src/a.js": "1\n" });
  for (const bad of [{ harness: "unknown" }, { runner: "unknown" }, { harness: "paseo", runner: "claude" }, { provider: "   " }, { adapter: "bogus" }, { independence: "none" }, { runner: "claude", provider: "pi" }]) {
    assert.throws(() => initLoop({ cwd: invalidProd, env, ...bad }), UsageError, JSON.stringify(bad));
  }
  assert.deepEqual([existsSync(join(invalidProd, ".self-loop")), existsSync(join(invalidProd, ".gitignore"))], [false, false]);

  const prodPi = repo({ "src/a.js": "1\n" }), cfgPi = JSON.parse(readFileSync(initLoop({ cwd: prodPi, env, harness: "paseo", provider: "pi", model: "openrouter/gemini-2.5-pro-exp" }).config, "utf8"));
  assert.equal("judgeIndependence" in cfgPi, false);
  for (const role of ["critic", "actor", "judge", "reviewer"]) {
    assert.deepEqual(cfgPi.agents[role], { runner: "paseo", provider: "pi", model: "openrouter/gemini-2.5-pro-exp" });
    assert.equal(argv(cfgPi.agents[role], { confined: role === "reviewer", cwd: prodPi, addDirs: [] }), null);
  }
  const prodCli = repo({ "src/a.js": "1\n" }), cliInit = selfLoop([
    "init", "--harness", "paseo", "--provider", "opencode", "--adapter", "generic",
    "--actor-model", "openrouter/gemini-2.5-flash", "--critic-model", "xai/grok-4",
    "--judge-model", "anthropic/claude-opus-4-6", "--reviewer-model", "deepseek-r1", "--independence", "session", "--json",
  ], { cwd: prodCli, env });
  const parsed = JSON.parse(cliInit.stdout), cfgCli = JSON.parse(readFileSync(parsed.config, "utf8"));
  assert.deepEqual([cliInit.status, cfgCli.judgeIndependence, load(parsed.config).judgeIndependence], [0, "session", "session"]);
  assert.deepEqual(cfgCli.agents, {
    critic: { runner: "paseo", provider: "opencode", adapter: "generic", model: "xai/grok-4" },
    actor: { runner: "paseo", provider: "opencode", adapter: "generic", model: "openrouter/gemini-2.5-flash" },
    judge: { runner: "paseo", provider: "opencode", adapter: "generic", model: "anthropic/claude-opus-4-6" },
    reviewer: { runner: "paseo", provider: "opencode", adapter: "generic", model: "deepseek-r1" },
  });
  const prodRunner = repo({ "src/a.js": "1\n" });
  assert.equal(selfLoop(["init", "--runner", "claude", "--model", "claude-opus-4-6", "--independence", "model"], { cwd: prodRunner, env }).status, 0);
  const cfgRunner = JSON.parse(readFileSync(join(prodRunner, ".self-loop", "loop.json"), "utf8"));
  assert.equal(cfgRunner.judgeIndependence, "model");
  for (const role of ["critic", "actor", "judge", "reviewer"]) assert.deepEqual(cfgRunner.agents[role], { runner: "claude", model: "claude-opus-4-6" });
});

test("D-0067: git-plumbing defaults GIT_TERMINAL_PROMPT=0 across run, git, and gitOk while allowing explicit override", () => {
  const saved = process.env.GIT_TERMINAL_PROMPT; delete process.env.GIT_TERMINAL_PROMPT;
  try {
    assert.equal(plumbingRun(process.execPath, ["-e", "process.stdout.write(process.env.GIT_TERMINAL_PROMPT ?? '')"], { encoding: "utf8" }), "0");
    assert.deepEqual(JSON.parse(plumbingRun(process.execPath, ["-e", "process.stdout.write(JSON.stringify([process.env.GIT_TERMINAL_PROMPT, process.env.ONLY_TEST]))"], { encoding: "utf8", env: { PATH: process.env.PATH, ONLY_TEST: "yes" } })), ["0", "yes"]);
    assert.equal(plumbingRun(process.execPath, ["-e", "process.stdout.write(process.env.GIT_TERMINAL_PROMPT ?? '')"], { encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "1" } }), "1");
    const r = repo({ "a.txt": "1\n" });
    assert.equal(plumbingGit(r, "-c", 'alias.promptcheck=!printf "%s" "$GIT_TERMINAL_PROMPT"', "promptcheck"), "0");
    assert.equal(plumbingGitOk(r, "-c", 'alias.promptok=!test "$GIT_TERMINAL_PROMPT" = "0"', "promptok"), true);
  } finally {
    if (saved === undefined) delete process.env.GIT_TERMINAL_PROMPT; else process.env.GIT_TERMINAL_PROMPT = saved;
  }
});

test("F-0015: clean/prune/records gc/compact, hooks install --records, next --full, and read-only start hygiene screening", () => {
  const lead = loopProduct({ activity: hoursBefore(1) }), env = cleanEnv(), cfgPath = join(lead.records, "loop.json"), staleWs = join(load(cfgPath).workDir, "0001-actor-done");
  writeFiles(staleWs, { "call.json": JSON.stringify({ version: 2, id: "R-0001-actor", phase: "v1", role: "actor", round: 1, step: "actor", record: "rounds/0001-actor.md", nonce: "0123456789abcdef", ws: staleWs, wt: join(staleWs, "wt"), recorded: true }) + "\n" });
  writeFiles(lead.records, { "evidence/0001/actor-1/out/old.txt": "old-evidence\n", "rounds/0010-actor.md": "# R-0010-actor\n" });
  commitAll(lead.records, "seed old evidence");
  const startBefore = snap(lead), startJson = selfLoop(["start", "--now", NOW, "--config", cfgPath, "--json"], { cwd: lead.product, env });
  const parsed = JSON.parse(startJson.stdout);
  assert.deepEqual([startJson.status, parsed.session.error, typeof parsed.session.next, parsed.session.hygiene.healthy], [0, null, "string", false]);
  assert.ok(parsed.session.hygiene.findings.some(f => f.includes("hooks install --records")));
  assert.deepEqual([existsSync(join(lead.records, ".githooks", "pre-commit")), existsSync(staleWs), snap(lead)], [false, true, startBefore]);

  assert.deepEqual([JSON.parse(selfLoop(["hooks", "install", "--records", lead.records, "--dry-run", "--json"], { cwd: lead.product, env }).stdout).dryRun, existsSync(join(lead.records, ".githooks", "pre-commit"))], [true, false]);
  const hookInst = JSON.parse(selfLoop(["hooks", "install", "--records", lead.records, "--json"], { cwd: lead.product, env }).stdout);
  assert.deepEqual([hookInst.changed, existsSync(join(lead.records, ".githooks", "pre-commit")), git(lead.records, "config", "--local", "--get", "core.hooksPath")], [true, true, ".githooks"]);

  for (const args of [["clean"], ["prune"], ["records", "gc"], ["records", "compact"]]) {
    const out = JSON.parse(selfLoop([...args, "--config", cfgPath, "--json"], { cwd: lead.product, env }).stdout);
    assert.deepEqual([out.apply, out.recordsResult.prunedFiles.length, out.work.candidates.length, existsSync(staleWs)], [false, 1, 1, true]);
  }
  const res = JSON.parse(selfLoop(["clean", "--config", cfgPath, "--apply", "--json"], { cwd: lead.product, env }).stdout);
  assert.deepEqual([res.apply, res.recordsResult.prunedFiles.length, res.work.removed.length, existsSync(staleWs), existsSync(join(lead.records, "evidence/0001/actor-1/out/old.txt"))], [true, 1, 1, false, false]);
  assert.match(res.recordsResult.tombstonePath, /^prune\/PR-0001\.md$/);
  assert.match(selfLoop(["next", "--config", cfgPath, "--full"], { cwd: lead.product, env }).stdout, /Prose comments at [0-9a-f]{40}: 0/);
});

test("P-0024 & F-0020: bounded pending-comment output, init MONO/drawio ownership, and self-loop doc-align", () => {
  const lead = loopProduct({ activity: hoursBefore(1) }), cfgPath = join(lead.records, "loop.json");
  git(lead.product, "checkout", "-q", "loop/v1");
  writeFiles(lead.product, Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`q${String(i).padStart(2, "0")}.sql`, "/* a /* b */ SELECT 1;\n"])));
  commitAll(lead.product, "add pending sql comments");
  const env = cleanEnv({ SELF_LOOP_OWNER_STORE: ownerStore([entry("lead", lead.records)], { bound: ROOMY }) });
  for (const args of [["next", "--config", cfgPath], ["start", "--now", NOW]]) {
    const def = selfLoop(args, { cwd: lead.product, env }), exp = selfLoop([...args, "--full"], { cwd: lead.product, env });
    assert.deepEqual([def.status, exp.status], [0, 0]);
    assert.doesNotMatch(def.stdout, /"contract"\s*:\s*"comment-admission-v2"|"status"\s*:\s*"pending"/);
    assert.match(def.stdout, /15 pending across 15 file\(s\)/); assert.match(def.stdout, /loop\.mjs next --full/);
    assert.ok(Buffer.byteLength(def.stdout.replace(/\/[^\s"'`:,)]+/g, "<p>"), "utf8") <= 4096);
    assert.ok(Buffer.byteLength(def.stdout, "utf8") < Buffer.byteLength(exp.stdout, "utf8") - 2000);
    assert.match(exp.stdout, /"contract":"comment-admission-v2"/); assert.match(exp.stdout, /"status":"pending"/);
  }
  const initCfg = JSON.parse(readFileSync(initLoop({ cwd: repo({ "src/a.js": "1\n" }), env }).config, "utf8"));
  assert.ok(initCfg.owns.actor.includes("docs/MONO.md") && initCfg.owns.actor.includes("docs/architecture.drawio"));

  const dLead = loopProduct({ activity: hoursBefore(1) }), dCfg = join(dLead.records, "loop.json"), sha = git(dLead.product, "rev-parse", "HEAD");
  const ciPath = "evidence/0001/ci-1/receipt.json", sealedPath = "sealed/judge/0001/judge-1.md";
  writeFiles(dLead.records, {
    [ciPath]: JSON.stringify({ sha, ok: true, ci: "success", repository: "org/repo", missing: [], conclusions: { "github/test": "success" } }) + "\n",
    "evidence/0001/actor-1/out/old.txt": "expired\n", "rounds/0010-actor.md": "# R-0010-actor\n",
    "rounds/0001-judge.md": "# R-0001-judge\n\n## Public report (verbatim, out/public.md)\n\nVERDICT: CONVERGED\nACCEPTANCE: pass\n",
    [sealedPath]: "# R-0001-judge\n\n## Report (verbatim)\n\nVERDICT: CONVERGED\nACCEPTANCE: pass\n",
    "metrics/handoffs.jsonl": JSON.stringify(makeHandoff({
      id: "R-0001-judge", time: NOW, phase: "v1", round: 1, step: "judge", role: "judge", view: sha, features: ["F-0001"],
      agent: { runner: "codex" }, product: { base: sha, commit: sha }, record: "rounds/0001-judge.md", files: ["rounds/0001-judge.md", sealedPath],
    })) + "\n",
    "metrics/trajectory.jsonl": JSON.stringify({ time: NOW, round: 1, phase: "v1", area: "core", role: "judge", model: "codex", verdict: "CONVERGED", opened: "-", closed: "-", suite: "10/0", owner: "0", commit: sha, ci: "success", ciReceipt: ciPath }) + "\n",
  });
  commitAll(dLead.records, "seed converged feature");
  const dry = JSON.parse(selfLoop(["doc-align", "--config", dCfg, "--json"], { cwd: dLead.product, env: cleanEnv() }).stdout);
  assert.deepEqual([dry.apply, dry.recordsResult.prunedFiles.length, dry.blueprint.events.length, dry.blueprint.events[0].feature, dry.blueprint.events[0].status], [false, 1, 1, "F-0001", "done"]);
  const app = JSON.parse(selfLoop(["doc-align", "--config", dCfg, "--apply", "--json"], { cwd: dLead.product, env: cleanEnv() }).stdout);
  assert.deepEqual([app.apply, app.recordsResult.prunedFiles.length, app.blueprint.events.length, Boolean(app.blueprint.commit), existsSync(join(dLead.records, "BLUEPRINT.md"))], [true, 1, 1, true, true]);
  assert.match(readFileSync(join(dLead.records, "metrics", "blueprint.jsonl"), "utf8"), /"status":"done"/);
});
