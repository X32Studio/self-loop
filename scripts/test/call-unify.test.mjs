// F-0004, F-0006, F-0008, F-0011, F-0012, D-0060, D-0061, D-0066, design/mandatory-control-plane.md#5, design/suite-once.md#2
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { argv, call, cancelCall, EXIT, preparedIn, recordCall } from "../call.mjs";
import { prepareWave, recordWave } from "../lib/dispatch.mjs";
import { appendWords } from "../lib/owner-words.mjs";
import { loadPlan, planCallCommand, snapshot } from "../lib/plan.mjs";
import { hostLoad } from "../lib/registry.mjs";
import { isStalePreparation, resolveChildSession } from "../lib/paseo-child.mjs";
import { lookupSuiteReceipt, suiteGreen, suiteStore } from "../suite-green.mjs";
import { git, isolatedEnv, ownerStore, repo, roomyStore, scripts, setup, temp } from "./helpers.mjs";

process.env.SELF_LOOP_LOAD_DIR = temp("call-unify-load-");

const put = (root, rel, text) => {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
  return abs;
};
const commitAll = (dir, msg) => { git(dir, "add", "-A"); git(dir, "commit", "-qm", msg); return git(dir, "rev-parse", "HEAD"); };
const linesOf = (n, prefix = "export const v") => Array.from({ length: n }, (_, i) => `${prefix}_${i} = ${i};`).join("\n") + "\n";
const runCli = (script, args, opts = {}) => spawnSync(process.execPath, [join(scripts, script), ...args], { encoding: "utf8", ...opts });
const runNext = cfgPath => runCli("loop.mjs", ["next", "--config", cfgPath], {
  env: { ...isolatedEnv(), SELF_LOOP_OWNER_STORE: roomyStore(), SELF_LOOP_LOAD_DIR: temp("cu-next-load-") },
});
const runPush = (product, branch, sha, store) =>
  runCli("gated-push.mjs", ["--repo", product, "--branch", branch, "--sha", sha, "--owner-store", store]);

function withEnv(overrides, fn) {
  const saved = Object.fromEntries(Object.keys(overrides).map(k => [k, process.env[k]]));
  for (const [k, v] of Object.entries(overrides)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  try { return fn(); } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

function appendHandoff(records, row, msg) {
  put(records, row.record, `# ${row.id}\n`);
  const prev = readFileSync(join(records, "metrics/handoffs.jsonl"), "utf8");
  put(records, "metrics/handoffs.jsonl", prev + JSON.stringify(row) + "\n");
  return commitAll(records, msg);
}

function writeCodex(codexHome, sid, prompt, cwd, commands = []) {
  const now = new Date();
  const dir = join(codexHome, "sessions", String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0"));
  mkdirSync(dir, { recursive: true });
  const ts = now.toISOString(), file = join(dir, `rollout-${sid}-${Math.random().toString(16).slice(2)}.jsonl`);
  writeFileSync(file, [
    { timestamp: ts, type: "session_meta", payload: { cwd, id: sid } },
    { timestamp: ts, type: "turn_context", payload: { cwd, model: "gpt-5.4" } },
    { timestamp: ts, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: prompt }] } },
    ...commands.map(c => ({ timestamp: ts, type: "event_msg", payload: { type: "item_completed", item: { type: "CommandExecution", command: ["/bin/sh", "-c", c], cwd: `file://${cwd}`, exit_code: 0 } } })),
    { timestamp: ts, type: "event_msg", payload: { type: "task_complete" } },
  ].map(r => JSON.stringify(r)).join("\n") + "\n");
  return file;
}

function bumpAfter(file, ws) {
  const { preparedAt } = JSON.parse(readFileSync(join(ws, "call.json"), "utf8"));
  const sec = Math.ceil((preparedAt + 1000) / 1000);
  utimesSync(file, sec, sec);
}

function planMd(id, packages, { scope = "S5/unify", phase = "S5" } = {}) {
  return [
    `# ${id} Plan`, `scope: ${scope}`, `phase: ${phase}`, "",
    ...packages.flatMap(p => [
      `## ${p.id}`, `role: ${p.role}`, `handoff: ${p.handoff}`, "authority: D-0001",
      `goal: ${p.goal ?? p.id}`, `files: ${(p.files ?? []).join(", ")}`, "interface: fixed", "acceptance: green",
      `needs: ${(p.needs ?? []).join(", ")}`, ...(p.reviews ? [`reviews: ${p.reviews.join(", ")}`] : []), "",
    ]),
  ].join("\n");
}

test("mandatory --plan, --base provenanceBaseline, and 0-turn substantive owner-word guards", async () => {
  const s = await setup({});
  const task = "features: F-0001\nWork.\n";
  for (const role of ["critic", "actor", "judge"]) {
    const refused = call(s.cfg, role, { round: 1, task, dry: true });
    assert.equal(refused.code, EXIT.records, `${role}: ${refused.message}`);
    assert.match(refused.message, /requires --plan PL-NNNN --package <id>/);
  }
  for (const [role, step, t] of [
    ["reviewer", "reviewer-architecture", "features: none\nReview.\n"],
    ["judge", "judge-frame", task], ["judge", "judge-comments", task], ["judge", "judge-comments-prepush", task],
  ]) assert.equal(call(s.cfg, role, { round: 2, step, task: t, dry: true }).code, EXIT.done, step);

  s.cfg.provenanceBaseline = git(s.product, "rev-parse", "loop/s5");
  git(s.product, "checkout", "-q", "loop/s5");
  put(s.product, "README.md", "# Updated lead doc\n");
  const leadOnlySha = commitAll(s.product, "lead doc edit");
  assert.equal(s.run("actor", { round: 1, base: leadOnlySha, dry: true }).code, EXIT.done);

  put(s.product, "src/sneaky.js", "export const sneaky = 1;\n");
  const unattestedSha = commitAll(s.product, "manual code edit");
  for (const role of ["critic", "actor", "judge"]) {
    const res = s.run(role, { round: 1, base: unattestedSha, dry: true });
    assert.equal(res.code, EXIT.records, `${role}: ${res.message}`);
    assert.match(res.message, /provenance verification/);
    assert.match(res.message, /unattested commit/);
  }

  const sW = await setup({});
  appendWords(sW.records, [{ id: "W-1111111111", time: "2026-11-24T00:10:00Z", source: "claude", session: "s1", text: "ok", sha256: "a" }]);
  assert.deepEqual([sW.run("critic", { round: 1, dry: true }).code, sW.run("actor", { round: 1, dry: true }).code], [EXIT.done, EXIT.done]);
  appendWords(sW.records, [{ id: "W-2222222222", time: "2026-11-24T00:20:00Z", source: "claude", session: "s1", text: "Enforce provenance on every push and refuse bypasses", sha256: "b" }]);
  for (const role of ["critic", "actor"]) {
    const refused = sW.run(role, { round: 1, dry: true });
    assert.equal(refused.code, EXIT.records, `${role}: ${refused.message}`);
    assert.match(refused.message, /0-turn grace/);
    assert.match(refused.message, /W-2222222222/);
  }
  assert.equal(sW.run("reviewer", { round: 2, step: "reviewer-distill", dry: true }).code, EXIT.done);
});

test("optional --session nonce resolution, call.mjs cancel, and prior-round zombie expiry", async () => {
  const paseo = { runner: "paseo", provider: "codex", model: "gpt-5.4", effort: "high" };
  const s = await setup({}, { agents: { critic: paseo, actor: paseo, judge: paseo, reviewer: { runner: "cmd", cmd: ["true"] } } });
  const codexHome = temp("cu-codex-");
  withEnv({ CODEX_HOME: codexHome }, () => {
    const p1 = s.run("critic", { round: 1, prepare: true });
    assert.equal(p1.code, EXIT.done, p1.message);
    const { ws, wt, nonce, prompt } = p1.prepared;
    put(ws, "out/report.md", "# R-0001-critic\n\nDone.\n");

    assert.throws(() => resolveChildSession("codex", nonce, Date.now() - 5000), /no transcript holds nonce/);
    const preparedAt = JSON.parse(readFileSync(join(ws, "call.json"), "utf8")).preparedAt;
    bumpAfter(writeCodex(codexHome, "sess-auto-1", prompt, wt), ws);
    assert.equal(resolveChildSession("codex", nonce, preparedAt).session, "sess-auto-1");
    bumpAfter(writeCodex(codexHome, "sess-auto-2", prompt, wt), ws);
    assert.throws(() => resolveChildSession("codex", nonce, preparedAt), /2 transcripts hold nonce/);

    const recExplicit = recordCall(s.cfg, ws, { session: "sess-auto-1" });
    assert.equal(recExplicit.code, EXIT.done, recExplicit.message);
    assert.deepEqual([
      JSON.parse(readFileSync(join(ws, "call.json"), "utf8")).recorded,
      existsSync(join(ws, "records")),
      JSON.parse(git(s.records, "show", `HEAD:${recExplicit.handoff.audit.file}`)).nonce,
      preparedIn(s.cfg).some(p => p.ws === ws),
    ], [true, false, nonce, false]);

    const p2 = s.run("actor", { round: 1, prepare: true });
    assert.equal(p2.code, EXIT.done, p2.message);
    put(p2.prepared.ws, "out/report.md", "# R-0001-actor\n\nAuto session.\n");
    bumpAfter(writeCodex(codexHome, "sess-auto-actor", p2.prepared.prompt, p2.prepared.wt), p2.prepared.ws);
    const recAuto = recordCall(s.cfg, p2.prepared.ws);
    assert.deepEqual([recAuto.code, recAuto.handoff.agent.session], [EXIT.done, "sess-auto-actor"]);

    const p3 = s.run("actor", { round: 2, prepare: true });
    assert.deepEqual([p3.code, preparedIn(s.cfg).some(p => p.ws === p3.prepared.ws)], [EXIT.done, true]);
    const cancelled = cancelCall(s.cfg, p3.prepared.ws, { reason: "superseded by new plan" });
    assert.deepEqual([
      cancelled.code, cancelled.cancelled.cancelled, existsSync(p3.prepared.wt),
      existsSync(join(p3.prepared.ws, "records")), existsSync(join(p3.prepared.ws, "call.json")),
      preparedIn(s.cfg).some(p => p.ws === p3.prepared.ws), recordCall(s.cfg, p3.prepared.ws).code,
    ], [EXIT.done, true, false, false, true, false, EXIT.records]);

    const configPath = join(s.dir, "loop.json");
    writeFileSync(configPath, JSON.stringify(s.cfg));
    const p4 = s.run("critic", { round: 2, prepare: true });
    assert.equal(p4.code, EXIT.done, p4.message);
    const cliCancel = runCli("call.mjs", [configPath, "cancel", "--ws", p4.prepared.ws, "--reason", "cli cancel"]);
    assert.deepEqual([cliCancel.status, JSON.parse(cliCancel.stdout).cancelled, existsSync(p4.prepared.wt)], [0, true, false]);

    for (const [prep, cur, expected] of [
      [{ round: 1 }, 2, true], [{ round: 2 }, 2, false], [{ round: 1, pid: process.pid }, 2, false],
      [{ round: 2, cancelled: true }, 2, true], [{ round: 2, recorded: true }, 2, true],
    ]) assert.equal(isStalePreparation(prep, cur), expected);

    const zombie = s.run("critic", { round: 3, prepare: true });
    assert.equal(zombie.code, EXIT.done, zombie.message);
    const store = ownerStore([{ name: "test", records: s.records }]);
    assert.equal(hostLoad({ store: { path: store, source: "test" }, cfg: s.cfg }).calls.some(c => c.line.includes(zombie.prepared.ws)), true);
    appendHandoff(s.records, {
      id: "R-0005-reviewer-frame", time: "2026-11-24T10:00:00Z", phase: "S5", round: 5, step: "reviewer-frame", role: "reviewer",
      record: "rounds/0005-reviewer-frame.md", files: ["rounds/0005-reviewer-frame.md"], view: "f".repeat(40), attempt: 1,
      agent: { runner: "claude" }, product: null, audit: { violations: 0 },
    }, "advance round to 5");
    assert.equal(preparedIn(s.cfg).some(p => p.ws === zombie.prepared.ws), false);
    assert.equal(hostLoad({ store: { path: store, source: "test" }, cfg: s.cfg }).calls.some(c => c.line.includes(zombie.prepared.ws)), false);
  });
});

test("ancestor-extinguished ci-absent and delta-scoped T3 hotspot blocking work end-to-end in call.mjs and loop.mjs", async () => {
  const s = await setup({}, { cadence: { deliveries: 10, outerGrace: 1 } });
  git(s.product, "checkout", "-q", "loop/s5");
  const c1 = git(s.product, "rev-parse", "HEAD");
  put(s.product, "src/existing-big.js", linesOf(840, "export const b"));
  put(s.product, "src/hotspot.js", linesOf(20, "export const h"));
  put(s.product, "src/clean.js", linesOf(20, "export const c"));
  const c2 = commitAll(s.product, "baseline with existing big file");

  put(s.records, "metrics/trajectory.jsonl", [
    { round: 1, phase: "S5", role: "judge", area: "core", verdict: "CONTINUE", commit: c1, ci: "absent", time: "2026-11-24T01:00:00Z" },
    { round: 2, phase: "S5", role: "judge", area: "core", verdict: "CONTINUE", commit: c2, ci: "success", time: "2026-11-24T02:00:00Z" },
  ].map(r => JSON.stringify(r)).join("\n") + "\n");
  commitAll(s.records, "extinguished ci-absent trajectory");

  assert.equal(s.run("actor", { round: 2, dry: true }).code, EXIT.done);
  const arch = s.run("reviewer", { round: 3, step: "reviewer-architecture", base: c2 });
  assert.equal(arch.code, EXIT.done, arch.message);
  assert.ok(arch.handoff.files.some(f => f.endsWith("arch-facts.json")));

  put(s.product, "src/clean.js", linesOf(25, "export const c"));
  const c3 = commitAll(s.product, "clean edit only");
  appendHandoff(s.records, {
    id: "R-0004-actor", time: "2026-11-24T03:00:00Z", phase: "S5", round: 4, step: "actor", role: "actor",
    attempt: 1, agent: { runner: "claude" }, view: "a".repeat(40), product: { base: c2, commit: c3 },
    audit: { violations: 0 }, record: "rounds/0004-actor.md", files: ["rounds/0004-actor.md"],
  }, "actor delivery 4");
  assert.equal(s.run("actor", { round: 5, base: c3, dry: true }).code, EXIT.done);

  put(s.product, "src/hotspot.js", linesOf(830, "export const h"));
  const c4 = commitAll(s.product, "new hotspot breach");
  put(s.records, "plans/PL-0050.md", planMd("PL-0050", [
    { id: "actor-clean", role: "actor", handoff: "R-0006-actor-clean", files: ["src/clean.js"] },
    { id: "actor-hot", role: "actor", handoff: "R-0006-actor-hot", files: ["src/hotspot.js"] },
    { id: "critic-all", role: "critic", handoff: "R-0006-critic-all", files: ["test/all.test.js"], reviews: ["actor-clean", "actor-hot"] },
    { id: "judge-all", role: "judge", handoff: "R-0006-judge", files: [], needs: ["critic-all"] },
  ], { scope: "S5/delta" }));
  commitAll(s.records, "delta plan");

  const dryPlan = (pkg, label) => call(s.cfg, "actor", { round: 6, step: pkg, plan: "PL-0050", package: pkg, task: `features: F-0001\n${label}.\n`, base: c4, dry: true });
  assert.equal(dryPlan("actor-clean", "Clean").code, EXIT.records);

  const archWs = join(s.cfg.workDir, "0006-reviewer-architecture-live");
  for (const sub of ["purpose", "records", "out", "wt"]) mkdirSync(join(archWs, sub), { recursive: true });
  put(archWs, "call.json", JSON.stringify({
    version: 2, id: "R-0006-reviewer-architecture", phase: "S5", round: 6, step: "reviewer-architecture",
    role: "reviewer", record: "rounds/0006-reviewer-architecture.md", ws: archWs, wt: join(archWs, "wt"), nonce: "0123456789abcdef",
  }));

  assert.equal(dryPlan("actor-clean", "Clean").code, EXIT.done);
  const hotBlocked = dryPlan("actor-hot", "Hot");
  assert.equal(hotBlocked.code, EXIT.records);
  assert.match(hotBlocked.message, /src\/hotspot\.js/);

  const cfgPath = join(s.dir, "loop.json");
  writeFileSync(cfgPath, JSON.stringify(s.cfg));
  const nextOut = runNext(cfgPath);
  assert.equal(nextOut.status, 0, nextOut.stderr);
  assert.doesNotMatch(nextOut.stdout, /ci-absent:S5:1/);
});

test("stageSuiteWorkspace pre-judge ensure/red refusal, lookup, purgeTreeReceipts pre-poisoning defense, duplicateSuiteRuns audit, and gated-push auto-receipt", async () => {
  const counterFile = join(temp("cu-suite-count-"), "runs.log"), paseo = { runner: "paseo", provider: "codex", model: "gpt-5.4" };
  const s = await setup({}, {
    agents: { critic: paseo, actor: paseo, judge: paseo, reviewer: { runner: "cmd", cmd: ["true"] } },
    gates: { require: [], suite: "node --test test/suite.test.mjs", format: "node-test" },
  });
  const makeTestBody = ok => [
    'import assert from "node:assert/strict"; import { appendFileSync } from "node:fs"; import test from "node:test";',
    `test("counted", () => { appendFileSync(${JSON.stringify(counterFile)}, "run\\n"); assert.equal(${ok ? "1, 1" : "1, 2"}); });\n`,
  ].join("\n");
  const runCount = () => (existsSync(counterFile) ? readFileSync(counterFile, "utf8").split("\n").filter(Boolean).length : 0);

  git(s.product, "checkout", "-q", "loop/s5");
  put(s.product, "test/suite.test.mjs", makeTestBody(false));
  const redSha = commitAll(s.product, "red suite");

  const redJudge = s.run("judge", { round: 1, base: redSha, prepare: true });
  assert.deepEqual([redJudge.code, runCount()], [EXIT.gate, 1]);
  assert.match(redJudge.message, /suite gate/);

  put(s.product, "test/suite.test.mjs", makeTestBody(true));
  const greenSha = commitAll(s.product, "green suite");
  const greenTree = git(s.product, "--no-replace-objects", "rev-parse", `${greenSha}^{tree}`);

  const actorCold = s.run("actor", { round: 1, base: greenSha, prepare: true });
  assert.deepEqual([actorCold.code, existsSync(join(actorCold.prepared.ws, "suite-receipt.json")), runCount()], [EXIT.done, false, 1]);
  assert.equal(cancelCall(s.cfg, actorCold.prepared.ws, { reason: "cold lookup checked" }).code, EXIT.done);

  const codexHome = temp("cu-suite-codex-");
  withEnv({ CODEX_HOME: codexHome }, () => {
    const judgePrep = s.run("judge", { round: 1, base: greenSha, prepare: true });
    assert.equal(judgePrep.code, EXIT.done, judgePrep.message);
    const stagedPath = join(judgePrep.prepared.ws, "suite-receipt.json");
    assert.deepEqual([existsSync(stagedPath), statSync(stagedPath).mode & 0o222, JSON.parse(readFileSync(stagedPath, "utf8")).tree, runCount()], [true, 0, greenTree, 2]);
    assert.match(judgePrep.prepared.prompt, /do NOT re-run `node --test test\/suite\.test\.mjs`/);

    put(judgePrep.prepared.ws, "out/report.md", "VERDICT: CONVERGED\nACCEPTANCE: pass\n");
    put(judgePrep.prepared.ws, "out/public.md", "Green.\n");
    bumpAfter(writeCodex(codexHome, "judge-dup-sess", judgePrep.prepared.prompt, judgePrep.prepared.wt, ["node --test test/suite.test.mjs"]), judgePrep.prepared.ws);
    const judgeRec = recordCall(s.cfg, judgePrep.prepared.ws);
    assert.equal(judgeRec.code, EXIT.done, judgeRec.message);
    assert.equal(JSON.parse(git(s.records, "show", `HEAD:${judgeRec.handoff.audit.file}`)).duplicateSuiteRuns.length, 1);

    const actorWarm = s.run("actor", { round: 2, base: greenSha, prepare: true });
    assert.deepEqual([actorWarm.code, existsSync(join(actorWarm.prepared.ws, "suite-receipt.json")), runCount()], [EXIT.done, true, 2]);

    put(actorWarm.prepared.wt, "src/a.js", "export const a = 42;\n");
    git(actorWarm.prepared.wt, "add", "src/a.js");
    const nextTree = git(actorWarm.prepared.wt, "write-tree");
    git(actorWarm.prepared.wt, "reset", "-q");
    const stored = JSON.parse(readFileSync(lookupSuiteReceipt({ repo: s.product, sha: greenSha, command: "node --test test/suite.test.mjs" }).receiptPath, "utf8"));
    const forgedKey = { ...stored.key, tree: nextTree };
    const forgedHash = createHash("sha256").update(JSON.stringify([
      forgedKey.repository, forgedKey.tree, forgedKey.command, forgedKey.install ?? null, forgedKey.execution ?? null,
      [forgedKey.runtime?.node ?? null, forgedKey.runtime?.platform ?? null, forgedKey.runtime?.arch ?? null],
    ])).digest("hex");
    const forgedDir = join(suiteStore(s.product), forgedHash);
    mkdirSync(forgedDir, { recursive: true });
    const fakeLog = "$ node --test test/suite.test.mjs\nℹ tests 1\nℹ pass 1\nℹ fail 0\nℹ cancelled 0\nexit 0\n";
    writeFileSync(join(forgedDir, "999-poison.log.gz"), gzipSync(fakeLog));
    writeFileSync(join(forgedDir, "999-poison.json"), `${JSON.stringify({
      ...stored, tree: nextTree, key: forgedKey, green: true, exit: 0, reasons: [],
      log: { sha256: createHash("sha256").update(fakeLog).digest("hex"), bytes: Buffer.byteLength(fakeLog) },
    }, null, 1)}\n`);

    put(actorWarm.prepared.ws, "out/report.md", "# R-0002-actor\n\nUpdated a.js.\n");
    bumpAfter(writeCodex(codexHome, "actor-poison-sess", actorWarm.prepared.prompt, actorWarm.prepared.wt), actorWarm.prepared.ws);
    const actorRec = recordCall(s.cfg, actorWarm.prepared.ws);
    assert.equal(actorRec.code, EXIT.done, actorRec.message);
    const newSha = actorRec.handoff.product.commit;
    assert.notEqual(newSha, greenSha);
    assert.equal(lookupSuiteReceipt({ repo: s.product, sha: newSha, command: "node --test test/suite.test.mjs" }), null);

    const bare = temp("cu-bare-");
    git(bare, "init", "-q", "--bare");
    git(s.product, "remote", "set-url", "origin", bare);
    put(s.records, "loop.json", JSON.stringify({
      product: s.product, records: s.records, workDir: s.cfg.workDir, phase: "S5", branch: "loop/s5",
      briefs: s.cfg.briefs, agents: s.cfg.agents, protected: ["main"],
      gates: { remote: "origin", require: [], suite: "node --test test/suite.test.mjs" },
    }, null, 2) + "\n");
    commitAll(s.records, "commit loop.json");
    const store = ownerStore([{ name: "unify", records: s.records }]);

    const missPush = runPush(s.product, "work", newSha, store);
    assert.equal(missPush.status, 2);
    assert.match(missPush.stderr, /suite receipt/);

    assert.equal(suiteGreen({ repo: s.product, sha: newSha, command: "node --test test/suite.test.mjs", format: "node-test" }).green, true);
    const hitPush = runPush(s.product, "work", newSha, store);
    assert.deepEqual([hitPush.status, git(bare, "rev-parse", "refs/heads/work")], [0, newSha]);

    const noSuiteRec = repo({
      "records.json": "{}\n",
      "loop.json": JSON.stringify({
        product: s.product, records: ".", workDir: temp("cu-nosuite-work-"), phase: "S5",
        briefs: {}, agents: {}, protected: ["main"], gates: { remote: "origin", require: [] },
      }, null, 2) + "\n",
    });
    const noSuitePush = runPush(s.product, "work", newSha, ownerStore([{ name: "nosuite", records: noSuiteRec }]));
    assert.equal(noSuitePush.status, 2);
    assert.match(noSuitePush.stderr, /has no gates\.suite/);
  });
});

test("D-0066 & D-0068: Paseo better-paseo-antigravity and arbitrary generic providers across prepare, record, dispatch, and loop next", async () => {
  const opts = { confined: false, cwd: ".", addDirs: [] };
  for (const agent of [
    { runner: "paseo", provider: "better-paseo-antigravity", model: "gemini-2.5-flash" },
    { runner: "paseo", provider: "pi", model: "openrouter/gemini-2.5-pro-exp" },
    { runner: "paseo", provider: "opencode", adapter: "generic", model: "xai/grok-4" },
  ]) assert.equal(argv(agent, opts), null);
  assert.throws(() => argv({ runner: "paseo", provider: "   " }, opts), /non-empty provider/);
  assert.throws(() => argv({ runner: "paseo", provider: "pi", adapter: "bogus" }, opts), /unknown adapter/);
  assert.throws(() => argv({ runner: "t3", provider: "codex" }, opts), /unknown runner t3/);

  const paseoAg = model => ({ runner: "paseo", provider: "better-paseo-antigravity", model, effort: "high" });
  const s = await setup({}, {
    agents: { actor: paseoAg("gemini-2.5-flash"), critic: paseoAg("gemini-2.5-pro"), judge: paseoAg("gemini-2.5-pro-exp"), reviewer: { runner: "paseo", provider: "codex", model: "gpt-5.4" } },
    judgeIndependence: "model",
  });
  const revRefused = s.run("reviewer", { round: 1, step: "reviewer-diagnosis", prepare: true });
  assert.equal(revRefused.code, EXIT.usage);
  assert.match(revRefused.message, /paseo:codex/);

  const agHome = temp("cu-paseo-ag-");
  const writePaseoTx = (convId, prompt, model, ws) => {
    const file = join(agHome, "antigravity-acp", "brain", convId, ".system_generated", "logs", "transcript_full.jsonl");
    const escaped = prompt.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"), ts = new Date().toISOString();
    put(agHome, join("antigravity-acp", "brain", convId, ".system_generated", "logs", "transcript_full.jsonl"), [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: ts, content: `<USER_REQUEST>\n<paseo-system version="1" kind="agent-message" source-agent-id="lead">\n${escaped}\n</paseo-system>\n</USER_REQUEST>` },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", model, created_at: ts, tool_calls: [] },
    ].map(r => JSON.stringify(r)).join("\n") + "\n");
    bumpAfter(file, ws);
    return file;
  };
  withEnv({ ANTIGRAVITY_HOME: agHome, ANTIGRAVITY_APP_DATA_DIR: undefined, GEMINI_HOME: temp("cu-paseo-gem-") }, () => {
    const prep = s.run("actor", { round: 1, prepare: true });
    assert.deepEqual([prep.code, prep.prepared.target.provider], [EXIT.done, "better-paseo-antigravity"]);
    assert.match(prep.prepared.prompt, /Paseo child agent/);
    assert.match(prep.prepared.paseoHint, /create_agent in the current Paseo workspace.*Omit workspaceId.*Do not call create_workspace/);
    assert.equal(prep.prepared.launch, undefined);
    put(prep.prepared.ws, "out/report.md", "# R-0001-actor\n\nDone via Paseo.\n");
    put(prep.prepared.wt, "src/paseo.js", "export const ok = true;\n");
    writePaseoTx("conv-paseo-actor-1", prep.prepared.prompt, "gemini-2.5-flash", prep.prepared.ws);
    const rec = recordCall(s.cfg, prep.prepared.ws);
    assert.deepEqual([rec.code, rec.handoff.agent.runner, rec.handoff.agent.observedModel, rec.handoff.agent.observedModels], [EXIT.done, "paseo:better-paseo-antigravity", "gemini-2.5-flash", ["gemini-2.5-flash"]]);

    put(s.records, "plans/PL-0066.md", planMd("PL-0066", [
      { id: "actor-paseo", role: "actor", handoff: "R-0002-actor-paseo", files: ["src/wave.js"] },
      { id: "critic-paseo", role: "critic", handoff: "R-0002-critic-paseo", files: ["test/wave.test.js"], needs: ["actor-paseo"], reviews: ["actor-paseo"] },
    ], { scope: "S5/paseo", phase: "S5" }));
    const cfgPath = join(s.records, "loop.json");
    s.cfg.configFile = cfgPath;
    writeFileSync(cfgPath, JSON.stringify({ ...s.cfg, records: "." }, null, 2) + "\n");
    commitAll(s.records, "commit paseo plan");

    const st = snapshot(s.records, "HEAD"), pl = loadPlan(st, "PL-0066");
    const cmd = planCallCommand(s.cfg, "PL-0066", pl.packages[0]);
    assert.match(cmd, /--prepare/);
    assert.match(cmd, /--plan PL-0066 --package actor-paseo/);

    const pw = prepareWave({ cfg: s.cfg, state: st, plan: pl, host: { admits: true, over: [], calls: [] } });
    assert.deepEqual([pw.ok, pw.prepared.length], [true, 1]);
    assert.match(pw.prepared[0].prompt, /Paseo child agent/);
    assert.equal(pw.prepared[0].paseoHint, prep.prepared.paseoHint);
    assert.notEqual(pw.prepared[0].ws, prep.prepared.ws);
    put(pw.prepared[0].ws, "out/report.md", "# R-0002-actor-paseo\n\nWave done.\n");
    put(pw.prepared[0].wt, "src/wave.js", "export const wave = 1;\n");
    writePaseoTx("conv-paseo-wave-2", pw.prepared[0].prompt, "gemini-2.5-flash", pw.prepared[0].ws);

    const rw = recordWave({ cfg: s.cfg, state: st, plan: pl });
    assert.deepEqual([rw.ok, rw.recorded.length, rw.recorded[0].handoffRecord.agent.runner, rw.recorded[0].handoffRecord.agent.observedModels], [true, 1, "paseo:better-paseo-antigravity", ["gemini-2.5-flash"]]);
    const nextPaseo = runNext(cfgPath);
    assert.equal(nextPaseo.status, 0, nextPaseo.stderr);
    assert.match(nextPaseo.stdout, /call\.mjs .* --prepare/);
  });

  const sGen = await setup({}, {
    agents: {
      actor: { runner: "paseo", provider: "pi", model: "openrouter/gemini-2.5-pro-exp", vendor: "google" },
      critic: { runner: "paseo", provider: "opencode", adapter: "generic", model: "xai/grok-4" },
      judge: { runner: "paseo", provider: "pi", model: "openrouter/gemini-2.5-pro-exp" },
      reviewer: { runner: "paseo", provider: "pi", model: "openrouter/gemini-2.5-pro-exp" },
    },
    judgeIndependence: "session",
  });
  const prepG = sGen.run("actor", { round: 1, prepare: true });
  assert.deepEqual([prepG.code, prepG.prepared.target.provider, prepG.prepared.target.model], [EXIT.done, "pi", "openrouter/gemini-2.5-pro-exp"]);
  put(prepG.prepared.ws, "out/report.md", "# R-0001-actor\n\nGeneric provider done.\n");
  put(prepG.prepared.wt, "src/generic.js", "export const generic = true;\n");

  const missingTx = recordCall(sGen.cfg, prepG.prepared.ws);
  assert.equal(missingTx.code, EXIT.failure);
  assert.match(missingTx.message, /generic adapter.*--transcript/);

  const txFile = join(prepG.prepared.ws, "pi-transcript.jsonl");
  writeFileSync(txFile, [{ role: "user", content: prepG.prepared.prompt }, { role: "assistant", model: "openrouter/gemini-2.5-pro-exp", content: "Done." }].map(r => JSON.stringify(r)).join("\n") + "\n");
  const recG = recordCall(sGen.cfg, prepG.prepared.ws, { transcript: txFile, session: "pi-sess-42" });
  assert.deepEqual([recG.code, recG.handoff.agent.runner, recG.handoff.agent.session, recG.handoff.agent.vendor, recG.handoff.agent.observedModels], [EXIT.done, "paseo:pi", "pi-sess-42", "google", ["openrouter/gemini-2.5-pro-exp"]]);
});
