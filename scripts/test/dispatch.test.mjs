// P-0012, D-0016, D-0059, D-0063, D-0064, D-0068, design/parallel-dispatch.md#4, design/dispatch.md#file-ownership
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { EXIT } from "../call.mjs";
import { buildImportGraph } from "../lib/arch-facts.mjs";
import {
  analyzeDecoupling, computeDispatchPlan, computeWaves, integrateWave, prepareWave,
  readPlanWindow, recordWave, renderDispatchLines, reviewCoverage, validateDispatchCall,
} from "../lib/dispatch.mjs";
import { validateHandoff } from "../lib/handoff.mjs";
import { isCodeJudge, judgeLineageProblems, loadPlan, parsePlan, readyPlan, snapshot, validatePlan } from "../lib/plan.mjs";
import { openWindow } from "../lib/window.mjs";
import { cleanEnv, commitAll, git, makeHandoff, repo, roomyStore, runNode, selfLoop, setup, temp, writeFiles, writeJsonl } from "./helpers.mjs";

const HOST_OK = { admits: true, over: [], calls: [] };
const paseo = p => ({ runner: "paseo", provider: p, model: "m" });
const put = (root, rel, text) => writeFiles(root, { [rel]: text });
const pkgMd = (id, { role = "actor", handoff = `R-0002-${role}-${id}`, files = "", needs = "", iface = "fixed contract", reviews = null } = {}) => [
  `## ${id}`, "authority: D-0001", `goal: Deliver ${id}`, `files: ${Array.isArray(files) ? files.join(", ") : files}`,
  `interface: ${iface}`, `needs: ${Array.isArray(needs) ? needs.join(", ") : needs}`,
  ...(reviews !== null ? [`reviews: ${Array.isArray(reviews) ? reviews.join(", ") : reviews}`] : []),
  `role: ${role}`, "acceptance: tests pass", `handoff: ${handoff}`, "",
];
const crPkg = (id, needs, extra = {}) => pkgMd(id, { role: "critic", needs, reviews: needs, ...extra });
const jPkg = (id, needs, extra = {}) => pkgMd(id, { role: "judge", handoff: "R-0002-judge", needs, ...extra });
const planMd = (id, packages, { scope = "S5/round-2", phase = "S5", supersedes = null } = {}) =>
  [`# ${id} Plan`, `scope: ${scope}`, `phase: ${phase}`, ...(supersedes ? [`supersedes: ${supersedes}`] : []), "", ...packages.flat()].join("\n");
const baseHandoff = (overrides = {}) => makeHandoff({
  id: "R-0002-actor-a", time: "2026-11-24T09:00:00Z", phase: "S5", round: 2, step: "actor-a", role: "actor",
  agent: { runner: "cmd" }, product: { base: "b".repeat(40), commit: "c".repeat(40) }, record: "rounds/0002-actor-a.md", ...overrides,
});
const seedHandoff = (s, overrides, msg) => {
  const h = baseHandoff(overrides);
  writeFiles(s.records, { [h.record]: `# ${h.id}\n`, "metrics/handoffs.jsonl": `${git(s.records, "show", "HEAD:metrics/handoffs.jsonl")}\n${JSON.stringify(h)}\n` });
  commitAll(s.records, msg);
  return h;
};
const writeTasks = (s, ids) => writeFiles(s.cfg.workDir, Object.fromEntries(ids.map(id => [`tasks/${id}.md`, `features: F-0001\n${id}\n`])));
const addPlan = (s, id, pkgs, opts) => put(s.records, `plans/${id}.md`, planMd(id, pkgs, opts));
const checkCall = (s, state, opts) => validateDispatchCall({ cfg: s.cfg, state, planId: "PL-0001", prepared: [], ...opts });
const dpOf = (s, state, planId, base) => computeDispatchPlan({ state, plan: loadPlan(state, planId), product: s.product, base, host: HOST_OK });
const intCli = (s, planId, extra = []) => selfLoop(["dispatch", "integrate", "--records", s.records, "--plan", planId, ...extra, "--json"]);
const runNext = records => runNode("loop.mjs", ["next", "--config", join(records, "loop.json")], {
  env: cleanEnv({ SELF_LOOP_LOAD_DIR: temp("sl-load-"), SELF_LOOP_OWNER_STORE: roomyStore() }),
});

async function makeWorkspace(productFiles = {}, { agents = {}, scenario = {}, recordFiles = {}, owns = { critic: ["test"], actor: ["src"] } } = {}) {
  const s = await setup(scenario, {
    plans: false, owns,
    recordFiles: { "decisions/D-0001.md": "# D-0001 Dispatch contract\nby: owner\n", "design/api.md": "# API\n\n## v1\n", ...recordFiles },
    ...(Object.keys(agents).length ? { agents } : {}),
  });
  if (Object.keys(productFiles).length) { writeFiles(s.product, productFiles); commitAll(s.product, "product files"); git(s.product, "branch", "-f", "loop/s5", "HEAD"); }
  put(s.records, "loop.json", JSON.stringify(s.cfg, null, 2) + "\n"); commitAll(s.records, "loop config");
  return s;
}

test("buildImportGraph, plan reviews/dispatch contract, analyzeDecoupling, and reviewCoverage", async () => {
  const r = repo({
    "src/a.mjs": "export const a = 1;\n", "src/b.mjs": 'import { a } from "./a.mjs";\nexport const b = a + 1;\n',
    "src/c.mjs": 'import { b } from "./b";\nexport { a } from "./a.mjs";\nexport const c = b;\n', "test/a.test.mjs": 'import { a } from "../src/a.mjs";\nconsole.log(a);\n',
  });
  const g = buildImportGraph(r, git(r, "rev-parse", "HEAD"));
  assert.deepEqual([g.files, g.edges], [["src/a.mjs", "src/b.mjs", "src/c.mjs"], [{ from: "src/b.mjs", to: "src/a.mjs" }, { from: "src/c.mjs", to: "src/a.mjs" }, { from: "src/c.mjs", to: "src/b.mjs" }]]);

  const files = {
    "decisions/D-0001.md": "# D-0001\nby: owner\n",
    "plans/PL-0001.md": planMd("PL-0001", [
      pkgMd("a", { files: "src/a.js" }), pkgMd("b", { files: "src/b.js" }),
      pkgMd("c", { role: "critic", files: "test/c.test.js", needs: "a, b", reviews: "a, b" }), pkgMd("j", { role: "judge", handoff: "R-0002-judge", needs: "c" }),
    ]),
  };
  const st = { revision: "a".repeat(40), files: new Set(Object.keys(files)), read: p => files[p] ?? "", bytes: p => files[p] ?? null };
  const p1 = parsePlan(files["plans/PL-0001.md"]);
  assert.deepEqual([p1.packages[2].reviews, validatePlan(p1, st)], [["a", "b"], []]);
  assert.match(validatePlan(parsePlan(planMd("PL-0002", [pkgMd("c", { role: "critic", reviews: "c" })])), st).join("\n"), /itself/);
  assert.match(validatePlan(parsePlan(planMd("PL-0002", [pkgMd("c", { role: "critic", reviews: "ghost" })])), st).join("\n"), /ghost/);
  const rev = reviews => parsePlan(planMd("PL-0002", [
    pkgMd("a", { files: "src/a.js" }), pkgMd("b", { files: "src/b.js" }),
    pkgMd("c", { role: "critic", files: "test/c.test.js", needs: "a, b", reviews }), pkgMd("j", { role: "judge", handoff: "R-0002-judge", needs: "c" }),
  ], { supersedes: "PL-0001" }));
  assert.deepEqual(validatePlan(rev("b, a"), st), []);
  assert.match(validatePlan(rev("a"), st).join("\n"), /new handoff/);
  assert.equal(validateHandoff(baseHandoff({ dispatch: { plan: "PL-0001", package: "a", files: ["src/a.js"] } })).dispatch.package, "a");
  assert.throws(() => validateHandoff(baseHandoff({ dispatch: { plan: "bad", package: "a", files: [] } })), /dispatch/);
  assert.throws(() => validateHandoff(baseHandoff({ dispatch: { plan: "PL-0001", package: "a", files: [""] } })), /dispatch/);

  const s = await makeWorkspace({ "src/a.mjs": "export const a = 1;\n", "src/b.mjs": 'import { a } from "./a.mjs";\nexport const b = a + 1;\n', "src/c.mjs": "export const c = 3;\n" });
  const base = git(s.product, "rev-parse", "loop/s5"), stWs = snapshot(s.records);
  const plan = { id: "PL-0001", scope: "S5/r2", phase: "S5", packages: [
    { id: "a", role: "actor", files: ["src/a.mjs"], interface: "D-0001", needs: [], handoff: "R-0002-actor-a" },
    { id: "b", role: "actor", files: ["src/b.mjs"], interface: "no pointer", needs: [], handoff: "R-0002-actor-b" },
    { id: "c", role: "actor", files: ["src/c.mjs"], interface: "design/api.md#v1", needs: [], handoff: "R-0002-actor-c" },
    { id: "d", role: "actor", files: ["src/c.mjs"], interface: "D-0001", needs: [], handoff: "R-0002-actor-d" },
  ] };
  const kindOf = (res, l, ri) => res.pairs.find(p => p.left === l && p.right === ri)?.kind;
  const dec = analyzeDecoupling({ plan, product: s.product, base, state: stWs });
  assert.deepEqual([kindOf(dec, "a", "b"), kindOf(dec, "a", "c"), kindOf(dec, "c", "d")], ["undeclared-coupled", "decoupled", "write-coupled"]);
  plan.packages[1].interface = "design/api.md#v1";
  assert.equal(kindOf(analyzeDecoupling({ plan, product: s.product, base, state: stWs }), "a", "b"), "interface-coupled");
  plan.packages[1].interface = "D-9999";
  assert.equal(kindOf(analyzeDecoupling({ plan, product: s.product, base, state: stWs }), "a", "b"), "undeclared-coupled");

  const mk = pkgs => ({ id: "PL-0001", packages: pkgs });
  const a = { id: "a", role: "actor", files: ["src/a.js"], needs: [], handoff: "R-0002-actor-a" }, b = { id: "b", role: "actor", files: ["src/b.js"], needs: [], handoff: "R-0002-actor-b" };
  const unified = reviewCoverage(mk([a, b, { id: "c", role: "critic", files: ["test/all.test.js"], needs: ["a", "b"], handoff: "R-0002-critic-c" }]));
  const parallel = reviewCoverage(mk([a, b, { id: "ca", role: "critic", files: ["test/a.test.js"], needs: ["a"], reviews: ["a"], handoff: "R-0002-critic-ca" }, { id: "cb", role: "critic", files: ["test/b.test.js"], needs: ["b"], reviews: ["b"], handoff: "R-0002-critic-cb" }]));
  const partial = reviewCoverage(mk([a, b, { id: "ca", role: "critic", files: ["test/a.test.js"], needs: ["a"], handoff: "R-0002-critic-ca" }]), { window: { mode: "slack" } });
  assert.deepEqual([unified.topology, unified.required, parallel.topology, partial.topology, partial.uncoveredActors, partial.required, reviewCoverage(mk([a])).topology], ["unified", true, "parallel", "partial", ["b"], false, "none"]);
});

test("G1 and G2 enforce plan/package binding, superseded refusal, and DAG/batch prerequisites", async () => {
  const s = await makeWorkspace({ "src/a.js": "export const a = 1;\n", "src/b.js": "export const b = 1;\n" }, { scenario: { actor: [{ report: "done\n" }] }, recordFiles: { "owner/B-0001.md": "# B-0001\n\nphase: S5\n" } });
  addPlan(s, "PL-0001", [
    pkgMd("a", { files: "src/a.js" }), pkgMd("b", { files: "src/b.js", needs: "a" }), pkgMd("gated", { files: "src/g.js", needs: "B-0001" }),
    pkgMd("cr", { role: "critic", files: "test/cr.test.js", needs: "a, b, gated", reviews: "a, b, gated" }), pkgMd("j", { role: "judge", handoff: "R-0002-judge", needs: "cr" }),
  ]);
  commitAll(s.records, "PL-0001");
  assert.deepEqual([
    s.run("actor", { round: 2, step: "actor-a", plan: "PL-0001" }).code,
    s.run("actor", { round: 2, step: "actor-a", plan: "PL-9999", package: "a" }).code,
    s.run("actor", { round: 2, step: "actor-wrong", plan: "PL-0001", package: "a" }).code,
  ], [EXIT.usage, EXIT.records, EXIT.records]);
  for (const [step, pkgId, token] of [["actor-b", "b", /G2.*a/], ["actor-gated", "gated", /G2.*B-0001/]]) {
    const r = s.run("actor", { round: 2, step, plan: "PL-0001", package: pkgId });
    assert.equal(r.code, EXIT.records); assert.match(r.message, token);
  }
  addPlan(s, "PL-0002", [pkgMd("a", { files: "src/a.js" }), pkgMd("cr", { role: "critic", handoff: "R-0002-critic-crb", files: "test/cr.test.js", needs: "a", reviews: "a" }), pkgMd("j", { role: "judge", handoff: "R-0002-judge-b", needs: "cr" })], { supersedes: "PL-0001" });
  commitAll(s.records, "supersede");
  const sup = s.run("actor", { round: 2, step: "actor-a", plan: "PL-0001", package: "a" });
  assert.equal(sup.code, EXIT.records); assert.match(sup.message, /superseded/);
});

test("G3 and G4 refuse live writer overlap and undeclared concurrent import coupling while permitting contracted pairs", async () => {
  const s = await makeWorkspace(
    { "src/a.mjs": "export const a = 1;\n", "src/b.mjs": 'import { a } from "./a.mjs";\nexport const b = a;\n', "src/c.mjs": "export const c = 3;\n" },
    { agents: { actor: paseo("codex"), critic: paseo("codex"), judge: paseo("claude"), reviewer: paseo("claude") } },
  );
  addPlan(s, "PL-0001", [
    pkgMd("a", { files: "src/a.mjs", iface: "D-0001" }), pkgMd("b", { files: "src/b.mjs", iface: "uncommitted prose" }), pkgMd("c", { files: "src/c.mjs", iface: "independent" }),
    pkgMd("cr", { role: "critic", files: "test/cr.test.mjs", needs: "a, b, c", reviews: "a, b, c" }), pkgMd("j", { role: "judge", handoff: "R-0002-judge", needs: "cr" }),
  ]);
  addPlan(s, "PL-0009", [pkgMd("dup", { files: "src/a.mjs", iface: "D-0001" }), crPkg("cr", "dup", { handoff: "R-0002-critic-dup", files: "test/dup.test.mjs" }), jPkg("j", "cr", { handoff: "R-0002-judge-dup" })], { scope: "S5/round-2-dup" });
  commitAll(s.records, "PL-0001");

  assert.equal(s.run("actor", { round: 2, step: "actor-a", plan: "PL-0001", package: "a", prepare: true }).code, EXIT.done);
  for (const [opts, token] of [
    [{ round: 2, step: "actor-adhoc", plan: null, package: null, prepare: true }, /--plan/],
    [{ round: 2, step: "actor-dup", plan: "PL-0009", package: "dup", prepare: true }, /G3/],
    [{ round: 2, step: "actor-b", plan: "PL-0001", package: "b", prepare: true }, /G4.*src\/b\.mjs -> src\/a\.mjs/],
  ]) { const r = s.run("actor", opts); assert.equal(r.code, EXIT.records); assert.match(r.message, token); }
  assert.equal(s.run("actor", { round: 2, step: "actor-c", plan: "PL-0001", package: "c", prepare: true }).code, EXIT.done);

  addPlan(s, "PL-0002", [
    pkgMd("a", { files: "src/a.mjs", iface: "D-0001" }), pkgMd("b", { handoff: "R-0002-actor-bb", files: "src/b.mjs", iface: "design/api.md#v1" }), pkgMd("c", { files: "src/c.mjs", iface: "independent" }),
    pkgMd("cr", { role: "critic", files: "test/cr.test.mjs", needs: "a, b, c", reviews: "a, b, c" }), pkgMd("j", { role: "judge", handoff: "R-0002-judge", needs: "cr" }),
  ], { supersedes: "PL-0001" });
  commitAll(s.records, "PL-0002 contracted");
  assert.equal(s.run("actor", { round: 2, step: "actor-bb", plan: "PL-0002", package: "b", prepare: true }).code, EXIT.done);
});

test("G5 confines actor commits to package globs and fails closed on peer-package edits", async () => {
  const s = await makeWorkspace(
    { "src/a.js": "export const a = 1;\n", "src/b.js": "export const b = 1;\n", "src/extra.js": "export const e = 1;\n" },
    { scenario: { actor: [{ report: "a\n", write: { "ws:out/outside.json": JSON.stringify({ discarded: ["src/extra.js"], required: [] }), "src/a.js": "export const a = 2;\n", "src/extra.js": "export const e = 2;\n" } }, { report: "b\n", write: { "src/b.js": "export const b = 2;\n", "src/a.js": "export const a = 99;\n" } }] } },
  );
  addPlan(s, "PL-0001", [pkgMd("a", { files: "src/a.js" }), pkgMd("b", { files: "src/b.js" }), pkgMd("cr", { role: "critic", files: "test/cr.test.js", needs: "a, b", reviews: "a, b" }), pkgMd("j", { role: "judge", handoff: "R-0002-judge", needs: "cr" })]);
  commitAll(s.records, "PL-0001");
  s.cfg.gates = { suite: "grep -q 'e = 1' src/extra.js" };
  const base = git(s.product, "rev-parse", "loop/s5"), ok = s.run("actor", { round: 2, step: "actor-a", plan: "PL-0001", package: "a", base }), cSha = ok.handoff.product.commit;
  assert.deepEqual(
    [ok.code, ok.handoff.dispatch, git(s.product, "show", `${cSha}:src/a.js`), git(s.product, "show", `${cSha}:src/extra.js`), ok.handoff.product.outside.includes("src/extra.js")],
    [EXIT.done, { plan: "PL-0001", package: "a", files: ["src/a.js"] }, "export const a = 2;", "export const e = 1;", true],
  );
  const bad = s.run("actor", { round: 2, step: "actor-b", plan: "PL-0001", package: "b", base });
  assert.equal(bad.code, EXIT.records); assert.match(bad.message, /cross-package/);
  assert.equal(git(s.product, "show", "loop/s5:src/b.js"), "export const b = 1;");
});

test("G6 and G7 drive parallel actors, pipelined and parallel critics, wave integration, and judge join barrier", async () => {
  const s = await makeWorkspace(
    { "src/a.js": "export const a = 1;\n", "src/b.js": "export const b = 1;\n", "src/c.js": "export const c = 1;\n", "test/a.test.js": "export const ta = 1;\n", "test/b.test.js": "export const tb = 1;\n" },
    { scenario: {
      actor: [{ report: "a\n", write: { "src/a.js": "export const a = 10;\n" } }, { report: "b\n", write: { "src/b.js": "export const b = 20;\n" } }, { report: "c\n", write: { "src/c.js": "export const c = 30;\n" } }],
      critic: [{ report: "ca\n", write: { "test/a.test.js": "export const ta = 10;\n" } }, { report: "cb\n", write: { "test/b.test.js": "export const tb = 20;\n" } }],
      judge: [{ report: "VERDICT: CONVERGED\nACCEPTANCE: pass\n", public: "public ok\n" }],
    } },
  );
  addPlan(s, "PL-0001", [
    pkgMd("a", { files: "src/a.js" }), pkgMd("b", { files: "src/b.js" }), pkgMd("c", { files: "src/c.js" }),
    pkgMd("ca", { role: "critic", files: "test/a.test.js", needs: "a", reviews: "a" }), pkgMd("cb", { role: "critic", files: "test/b.test.js", needs: "b, c", reviews: "b, c" }),
    pkgMd("j", { role: "judge", handoff: "R-0002-judge", needs: "ca, cb" }),
  ]);
  writeTasks(s, ["R-0002-actor-a", "R-0002-actor-b", "R-0002-actor-c", "R-0002-critic-ca", "R-0002-critic-cb", "R-0002-judge"]);
  commitAll(s.records, "PL-0001");
  const m0 = git(s.product, "rev-parse", "loop/s5"), next0 = runNext(s.records);
  assert.equal(next0.status, 0, next0.stderr);
  assert.ok(next0.stdout.includes("PL-0001, topology: parallel") && next0.stdout.includes("--plan PL-0001 --package a"));

  const ra = s.run("actor", { round: 2, step: "actor-a", plan: "PL-0001", package: "a", base: m0 });
  assert.equal(ra.code, EXIT.done, ra.message);
  const dpMid = dpOf(s, snapshot(s.records), "PL-0001", ra.handoff.product.commit);
  assert.deepEqual([dpMid.parallelBatch.critics.map(c => c.id), dpMid.parallelBatch.actors.map(a => a.id)], [["ca"], ["b", "c"]]);

  assert.deepEqual([s.run("actor", { round: 2, step: "actor-b", plan: "PL-0001", package: "b", base: m0 }).code, s.run("actor", { round: 2, step: "actor-c", plan: "PL-0001", package: "c", base: m0 }).code], [EXIT.done, EXIT.done]);
  assert.match(runNext(s.records).stdout, /dispatch\.mjs integrate --records/);
  assert.equal(JSON.parse(selfLoop(["dispatch", "analyze", "--records", s.records, "--plan", "PL-0001", "--json"]).stdout).coverage.topology, "parallel");
  assert.equal(JSON.parse(intCli(s, "PL-0001", ["--wave", "0", "--dry-run"]).stdout).disjoint, true);

  const applyCli = intCli(s, "PL-0001", ["--wave", "0", "--apply"]);
  assert.equal(applyCli.status, 0, applyCli.stderr);
  const merged = JSON.parse(applyCli.stdout);
  assert.deepEqual([merged.ok, merged.parents.length, git(s.product, "rev-parse", "loop/s5"), git(s.product, "show", `${merged.commit}:src/c.js`)], [true, 3, merged.commit, "export const c = 30;"]);

  const stMerged = snapshot(s.records), dpMerged = dpOf(s, stMerged, "PL-0001", merged.commit);
  assert.deepEqual([dpMerged.needsIntegration, dpMerged.parallelBatch.critics.map(c => c.id)], [false, ["ca", "cb"]]);
  assert.ok(renderDispatchLines(dpMerged).some(l => l.includes("Parallel critic batch (2, topology parallel)")));
  const g7Unmerged = checkCall(s, stMerged, { packageId: "j", role: "judge", step: "judge", round: 2, base: ra.handoff.product.commit });
  assert.equal(g7Unmerged.ok, false); assert.ok(g7Unmerged.errors.some(e => e.includes("not an ancestor")));

  assert.equal(s.run("critic", { round: 2, step: "critic-ca", plan: "PL-0001", package: "ca", base: merged.commit }).code, EXIT.done);
  const jEarly = s.run("judge", { round: 2, step: "judge", plan: "PL-0001", package: "j", base: merged.commit });
  assert.equal(jEarly.code, EXIT.records); assert.match(jEarly.message, /G7.*cb/);
  assert.equal(s.run("critic", { round: 2, step: "critic-cb", plan: "PL-0001", package: "cb", base: merged.commit }).code, EXIT.done);
  const jMiss = s.run("judge", { round: 2, step: "judge", plan: "PL-0001", package: "j", base: merged.commit });
  assert.equal(jMiss.code, EXIT.records); assert.match(jMiss.message, /G7.*critic (?:ca|cb)/);
  const mergedCritics = JSON.parse(intCli(s, "PL-0001", ["--apply"]).stdout);
  assert.equal(mergedCritics.ok, true);
  const judgeOk = s.run("judge", { round: 2, step: "judge", plan: "PL-0001", package: "j", base: mergedCritics.commit });
  assert.deepEqual([judgeOk.code, judgeOk.handoff.dispatch.package], [EXIT.done, "j"]);
});

test("G6 refuses conflicting wave integration and G7 respects bounded window slack vs uncovered actor", async () => {
  const s = await makeWorkspace(
    { "src/shared.js": "export const x = 0;\n", "src/a.js": "export const a = 1;\n", "src/b.js": "export const b = 1;\n" },
    { scenario: { actor: [{ report: "a\n", write: { "src/shared.js": "export const x = 1;\n" } }, { report: "b\n", write: { "src/shared.js": "export const x = 2;\n" } }], judge: [{ report: "VERDICT: CONTINUE\n", public: "ok\n" }] } },
  );
  addPlan(s, "PL-0010", [pkgMd("a", { files: "src/shared.js" }), pkgMd("cr", { role: "critic", handoff: "R-0002-critic-a", files: "test/a.test.js", needs: "a", reviews: "a" }), pkgMd("j", { role: "judge", handoff: "R-0002-judge-a", needs: "cr" })], { scope: "S5/round-2-a" });
  addPlan(s, "PL-0011", [pkgMd("b", { files: "src/shared.js" }), pkgMd("cr", { role: "critic", handoff: "R-0002-critic-b", files: "test/b.test.js", needs: "b", reviews: "b" }), pkgMd("j", { role: "judge", handoff: "R-0002-judge-b", needs: "cr" })], { scope: "S5/round-2-b" });
  commitAll(s.records, "actor plans");
  const m0 = git(s.product, "rev-parse", "loop/s5");
  const r1 = s.run("actor", { round: 2, step: "actor-a", plan: "PL-0010", package: "a", base: m0 }), r2 = s.run("actor", { round: 2, step: "actor-b", plan: "PL-0011", package: "b", base: m0 });
  assert.deepEqual([r1.code, r2.code], [EXIT.done, EXIT.done]);

  addPlan(s, "PL-0001", [pkgMd("a", { files: "src/a.js" }), pkgMd("b", { files: "src/b.js" }), pkgMd("j", { role: "judge", handoff: "R-0002-judge", needs: "a, b" })]);
  commitAll(s.records, "PL-0001");
  const stNoWin = snapshot(s.records);
  assert.throws(() => loadPlan(stNoWin, "PL-0001"), /critic coverage/);
  const g7NoC = checkCall(s, stNoWin, { packageId: "j", role: "judge", step: "judge", round: 2, base: r1.handoff.product.commit });
  assert.deepEqual([g7NoC.ok, g7NoC.errors.some(e => e.includes("critic coverage"))], [false, true]);

  openWindow(s.records, { phase: "S5", startRound: 2, horizon: 4, goal: "refactor", invariants: ["green"] });
  const stWin = snapshot(s.records), direct = integrateWave({ cfg: s.cfg, state: stWin, plan: loadPlan(stWin, "PL-0001"), apply: false });
  const conflictCli = intCli(s, "PL-0001", ["--dry-run"]), wavesCli = selfLoop(["dispatch", "waves", "--records", s.records, "--plan", "PL-0001", "--json"]);
  assert.deepEqual([direct.ok, direct.disjoint, conflictCli.status, JSON.parse(conflictCli.stdout).conflicts[0].files[0], wavesCli.status, JSON.parse(wavesCli.stdout).coverage.topology], [false, false, 1, "src/shared.js", 0, "none"]);
  const win = readPlanWindow(stWin, "S5", 2), g7Slack = checkCall(s, stWin, { packageId: "j", role: "judge", step: "judge", round: 2, base: r1.handoff.product.commit, window: win });
  assert.deepEqual([win.mode, g7Slack.errors.some(e => e.includes("critic coverage"))], ["slack", false]);
});

test("D-0063 unit boundaries: handoff-ID waves/coverage/G2 and G5 peerFiles retention across ordered superset globs", async () => {
  const s = await makeWorkspace({ "src/a.js": "export const a = 1;\n", "test/domain.test.js": "export const t = 1;\n" });
  addPlan(s, "PL-0001", [
    pkgMd("c0", { role: "critic", handoff: "R-0002-critic-init", files: "test/**" }), pkgMd("a1", { role: "actor", handoff: "R-0002-actor-fix", files: "src/a.js", needs: "R-0002-critic-init" }),
    pkgMd("c1", { role: "critic", handoff: "R-0002-critic-post", files: "test/domain.test.js", needs: "R-0002-actor-fix", reviews: "a1" }), pkgMd("j", { role: "judge", handoff: "R-0002-judge", needs: "R-0002-critic-post" }),
  ]);
  commitAll(s.records, "PL-0001 unit boundaries");
  const st = snapshot(s.records), pl = loadPlan(st, "PL-0001"), base0 = git(s.product, "rev-parse", "loop/s5"), cov = reviewCoverage(pl);
  assert.deepEqual([Object.fromEntries(computeWaves(pl)), cov.critics.find(c => c.id === "c0")?.targets, cov.criticPairsOverlap], [{ c0: 0, a1: 1, c1: 2, j: 3 }, ["a1"], []]);
  const g2 = checkCall(s, st, { packageId: "a1", role: "actor", step: "actor-fix", round: 2, base: base0 });
  assert.deepEqual([g2.ok, g2.errors.some(e => /G2.*c0.*R-0002-critic-init/.test(e))], [false, true]);
  const g5 = checkCall(s, st, { packageId: "c1", role: "critic", step: "critic-post", round: 2, base: base0 });
  assert.ok(g5.peerFiles.includes("test/**") && g5.peerFiles.includes("src/a.js"));
});

test("R49-2/R50-1/R50-2 critic causal base, stale-critic J1/J2 lineage, and no-change actor G7 ancestry", async () => {
  const s = await makeWorkspace(
    { "src/a.js": "export const a = 1;\n", "test/a.test.js": "export const t = 1;\n", "README.md": "# r\n" },
    { scenario: { critic: [{ report: "init\n", write: { "test/a.test.js": "export const t = 2;\n" } }, { report: "no-diff post\n" }], actor: [{ report: "fix\n", write: { "src/a.js": "export const a = 2;\n" } }, { report: "no-diff actor\n" }] } },
  );
  addPlan(s, "PL-0001", [
    pkgMd("c0", { role: "critic", handoff: "R-0002-critic-init", files: "test/a.test.js", reviews: "a1" }), pkgMd("a1", { role: "actor", handoff: "R-0002-actor-fix", files: "src/a.js", needs: "c0" }),
    pkgMd("c1", { role: "critic", handoff: "R-0002-critic-post", files: "test/a.test.js", needs: "a1", reviews: "a1" }), pkgMd("jf", { role: "judge", handoff: "R-0002-judge-frame" }), pkgMd("j", { role: "judge", handoff: "R-0002-judge", needs: "c1" }),
  ]);
  writeTasks(s, ["R-0002-critic-init", "R-0002-actor-fix", "R-0002-critic-post", "R-0002-judge-frame", "R-0002-judge"]);
  commitAll(s.records, "PL-0001 lineage");
  const base0 = git(s.product, "rev-parse", "loop/s5"), rC0 = s.run("critic", { round: 2, step: "critic-init", plan: "PL-0001", package: "c0", base: base0 });
  const rA1 = s.run("actor", { round: 2, step: "actor-fix", plan: "PL-0001", package: "a1", base: rC0.handoff.product.commit }), actorSha = rA1.handoff.product.commit;
  assert.deepEqual([rC0.code, rA1.code], [EXIT.done, EXIT.done]);
  const staleCall = s.run("critic", { round: 2, step: "critic-post", plan: "PL-0001", package: "c1", base: rC0.handoff.product.commit });
  assert.equal(staleCall.code, EXIT.records); assert.match(staleCall.message, new RegExp(`G2.*${actorSha.slice(0, 12)}`));

  git(s.product, "checkout", "-q", "--detach", rC0.handoff.product.commit); put(s.product, "README.md", "# off-branch\n");
  const docSha = commitAll(s.product, "doc branch"); git(s.product, "branch", "-f", "loop/s5", docSha);
  const stPin = snapshot(s.records), plPin = loadPlan(stPin, "PL-0001"), dpPin = dpOf(s, stPin, "PL-0001", docSha);
  assert.match(dpPin.parallelBatch.critics[0].command, new RegExp(`--base ${actorSha}`));
  assert.match(dpPin.packages.find(p => p.id === "c1").dispatchCommand, new RegExp(`--base ${actorSha}`));

  git(s.product, "checkout", "-q", "--detach", rC0.handoff.product.commit); put(s.product, "test/a.test.js", "export const t = 3;\n");
  const criticSha = commitAll(s.product, "stale critic"); git(s.product, "checkout", "-q", "main");
  const staleH = seedHandoff(s, {
    id: "R-0002-critic-post", step: "critic-post", role: "critic", product: { base: rC0.handoff.product.commit, commit: criticSha },
    record: "rounds/0002-critic-post.md", files: ["rounds/0002-critic-post.md"], dispatch: { plan: "PL-0001", package: "c1", files: ["test/a.test.js"] },
  }, "seed stale critic");

  const st = snapshot(s.records), pl = loadPlan(st, "PL-0001");
  assert.deepEqual([isCodeJudge(pl.packages.find(p => p.id === "jf")), isCodeJudge(pl.packages.find(p => p.id === "j"))], [false, true]);
  const probs = judgeLineageProblems(pl, { repo: s.product, handoffs: [rC0.handoff, rA1.handoff, staleH], base: actorSha });
  assert.deepEqual([probs.map(p => p.kind).sort(), probs.every(p => p.id === "c1")], [["lineage", "merge"], true]);
  const mergedStale = integrateWave({ cfg: s.cfg, state: st, plan: pl, apply: true });
  assert.equal(mergedStale.ok, true, mergedStale.message);
  assert.deepEqual(judgeLineageProblems(pl, { repo: s.product, handoffs: [rC0.handoff, rA1.handoff, staleH], base: mergedStale.commit }).map(p => [p.kind, p.id]), [["lineage", "c1"]]);
  const g7Code = checkCall(s, st, { packageId: "j", role: "judge", step: "judge", round: 2, base: mergedStale.commit });
  assert.deepEqual([g7Code.ok, g7Code.errors.some(e => /G7.*c1.*stale base/.test(e)), checkCall(s, st, { packageId: "jf", role: "judge", step: "judge-frame", round: 2, base: actorSha }).ok], [false, true, true]);
  const ready = readyPlan(st, pl, { host: HOST_OK, base: mergedStale.commit });
  assert.deepEqual([ready.packages.find(p => p.id === "jf").status, ready.packages.find(p => p.id === "j").status, ready.packages.find(p => p.id === "j").idle], ["ready", "waiting", false]);
  const dp = dpOf(s, st, "PL-0001", actorSha);
  assert.deepEqual([dp.needsIntegration, dp.unmergedWriters.some(w => w.id === "c1" && w.commit === criticSha), dp.judgeBlockedReasons.some(r => r.includes(criticSha.slice(0, 12))) && dp.judgeBlockedReasons.some(r => r.includes("stale base"))], [true, true, true]);

  addPlan(s, "PL-0002", [pkgMd("a2", { handoff: "R-0003-actor-nodiff", files: "src/a.js" }), crPkg("c2", "a2", { handoff: "R-0003-critic-nodiff" }), jPkg("j2", "c2", { handoff: "R-0003-judge" })], { scope: "S5/round-3" });
  writeTasks(s, ["R-0003-actor-nodiff", "R-0003-critic-nodiff", "R-0003-judge"]); commitAll(s.records, "PL-0002 no-change");
  const rA2 = s.run("actor", { round: 3, step: "actor-nodiff", plan: "PL-0002", package: "a2", base: mergedStale.commit });
  const rC2 = s.run("critic", { round: 3, step: "critic-nodiff", plan: "PL-0002", package: "c2", base: mergedStale.commit });
  assert.deepEqual([rA2.code, rC2.code, rA2.handoff.product.commit], [EXIT.done, EXIT.done, mergedStale.commit]);
  const st2 = snapshot(s.records), g7Older = checkCall(s, st2, { planId: "PL-0002", packageId: "j2", role: "judge", step: "judge", round: 3, base: base0 });
  const g7Ok = checkCall(s, st2, { planId: "PL-0002", packageId: "j2", role: "judge", step: "judge", round: 3, base: mergedStale.commit });
  assert.deepEqual([g7Older.ok, g7Older.errors.some(e => e.includes(mergedStale.commit.slice(0, 12))), g7Ok.ok, prepareWave({ cfg: s.cfg, state: stPin, plan: plPin, base: docSha, host: HOST_OK }).ok], [false, true, true, false]);
});

test("PLB-18 off-branch no-change actor integrates alongside diverged actor while on-branch no-change reports no commits", async () => {
  const s = await makeWorkspace({ "src/a.js": "export const a = 1;\n", "src/b.js": "export const b = 1;\n", "README.md": "# r\n" }, { scenario: { actor: [{ report: "on\n" }, { report: "off\n" }, { report: "b\n", write: { "src/b.js": "export const b = 2;\n" } }] } });
  const olderSha = git(s.product, "rev-parse", "loop/s5");
  addPlan(s, "PL-0001", [pkgMd("on", { handoff: "R-0002-actor-on", files: "src/a.js" }), crPkg("co", "on", { handoff: "R-0002-critic-co" }), jPkg("jo", "co", { handoff: "R-0002-judge-jo" })]);
  addPlan(s, "PL-0002", [
    pkgMd("a", { handoff: "R-0003-actor-a", files: "src/a.js" }), pkgMd("b", { handoff: "R-0003-actor-b", files: "src/b.js" }),
    crPkg("c", "a, b", { handoff: "R-0003-critic-c" }), jPkg("j", "c", { handoff: "R-0003-judge" }),
  ], { scope: "S5/round-3" });
  commitAll(s.records, "PL-0001 and PL-0002");
  assert.equal(s.run("actor", { round: 2, step: "actor-on", plan: "PL-0001", package: "on", base: olderSha }).code, EXIT.done);
  const st0 = snapshot(s.records), pl0 = loadPlan(st0, "PL-0001");
  assert.deepEqual([dpOf(s, st0, "PL-0001", olderSha).needsIntegration, /no landed/.test(integrateWave({ cfg: s.cfg, state: st0, plan: pl0, apply: true }).message)], [false, true]);
  git(s.product, "checkout", "-q", "--detach", olderSha); put(s.product, "README.md", "# off-branch\n");
  const newerSha = commitAll(s.product, "off-branch newer"); git(s.product, "checkout", "-q", "main");
  const rA = s.run("actor", { round: 3, step: "actor-a", plan: "PL-0002", package: "a", base: newerSha }), rB = s.run("actor", { round: 3, step: "actor-b", plan: "PL-0002", package: "b", base: olderSha });
  assert.deepEqual([rA.code, rB.code, rA.handoff.product.commit], [EXIT.done, EXIT.done, newerSha]);
  const st2 = snapshot(s.records), pl2 = loadPlan(st2, "PL-0002"), dp = dpOf(s, st2, "PL-0002", rB.handoff.product.commit), merged = integrateWave({ cfg: s.cfg, state: st2, plan: pl2, apply: true });
  assert.deepEqual(
    [dp.needsIntegration, dp.unmergedWriters.map(w => w.id), merged.ok,
      git(s.product, "merge-base", "--is-ancestor", newerSha, merged.commit),
      git(s.product, "merge-base", "--is-ancestor", rB.handoff.product.commit, merged.commit),
      dpOf(s, st2, "PL-0002", merged.commit).needsIntegration],
    [true, ["a"], true, "", "", false],
  );
});

test("R51-1/R51-2/D-0064 T10: ready command runs verbatim, Judge waits on pending Critic across ready/waves/prepare/G7, and Actor+Critic needs no Judge", async () => {
  const makePendingCritic = async () => {
    const ws = await makeWorkspace({ "src/a.js": "export const a = 1;\n", "test/a.test.js": "export const t = 1;\n" }, { agents: { actor: paseo("claude"), critic: paseo("codex"), judge: paseo("codex"), reviewer: paseo("claude") } });
    addPlan(ws, "PL-0001", [pkgMd("a1", { handoff: "R-0002-actor-a", files: "src/a.js" }), pkgMd("c1", { role: "critic", handoff: "R-0002-critic-post", files: "", needs: "a1", reviews: "a1" }), pkgMd("j", { role: "judge", handoff: "R-0002-judge", needs: "a1" })]);
    writeTasks(ws, ["R-0002-actor-a", "R-0002-critic-post", "R-0002-judge"]);
    const base = git(ws.product, "rev-parse", "loop/s5");
    seedHandoff(ws, { id: "R-0002-actor-a", step: "actor-a", role: "actor", product: { base, commit: base }, record: "rounds/0002-actor-a.md", files: ["rounds/0002-actor-a.md"], dispatch: { plan: "PL-0001", package: "a1", files: ["src/a.js"] } }, "actor done");
    return { ws, base };
  };
  const { ws: s, base: base0 } = await makePendingCritic();
  const a1Pkg = pkgMd("a1", { handoff: "R-0002-actor-a", files: "src/a.js" }), c1Pkg = pkgMd("c1", { role: "critic", handoff: "R-0002-critic-post", files: "", needs: "a1", reviews: "a1" });
  assert.deepEqual(validatePlan(parsePlan(planMd("PL-0009", [a1Pkg, c1Pkg], { scope: "S5/round-9" })), snapshot(s.records)), []);
  assert.match(validatePlan(parsePlan(planMd("PL-0009", [a1Pkg], { scope: "S5/round-9" })), snapshot(s.records)).join("\n"), /critic coverage/);

  const st1 = snapshot(s.records), pl1 = loadPlan(st1, "PL-0001"), ready1 = readyPlan(st1, pl1, { host: HOST_OK, base: base0 }), dp1 = dpOf(s, st1, "PL-0001", base0);
  const cRow = ready1.packages.find(p => p.id === "c1"), jRow = ready1.packages.find(p => p.id === "j"), jWave = dp1.packages.find(p => p.id === "j");
  assert.deepEqual([cRow.status, cRow.command, jRow.status, jRow.idle, jRow.command, jWave.status, jWave.idle, jWave.dispatchCommand], ["ready", dp1.packages.find(p => p.id === "c1").dispatchCommand, "waiting", false, undefined, "waiting", false, undefined]);
  assert.match(cRow.command, /--plan PL-0001 --package c1/);
  assert.ok(jRow.holds.some(h => h.kind === "critic" && h.release.includes("R-0002-critic-post")) && dp1.judgeBlockedReasons.some(r => r.includes("R-0002-critic-post")));
  const verbatim = spawnSync("sh", ["-c", cRow.command], { encoding: "utf8", env: cleanEnv({ SELF_LOOP_TEST: "1", SELF_LOOP_OWNER_STORE: roomyStore(), SELF_LOOP_LOAD_DIR: temp("sl-load-") }) });
  assert.deepEqual([verbatim.status, JSON.parse(verbatim.stdout).id], [0, "R-0002-critic-post"]);
  assert.equal(checkCall(s, st1, { packageId: "j", role: "judge", step: "judge", round: 2, base: base0 }).ok, false);

  const { ws: s2, base: base2 } = await makePendingCritic(), st2 = snapshot(s2.records);
  const prepC = prepareWave({ cfg: s2.cfg, state: st2, plan: loadPlan(st2, "PL-0001"), readyBase: base2, host: HOST_OK });
  assert.deepEqual([prepC.ok, prepC.errors, prepC.prepared.map(p => p.id)], [true, [], ["c1"]]);
  seedHandoff(s2, { id: "R-0002-critic-post", step: "critic-post", role: "critic", product: { base: base2, commit: base2 }, record: "rounds/0002-critic-post.md", files: ["rounds/0002-critic-post.md"], dispatch: { plan: "PL-0001", package: "c1", files: [] } }, "critic done");
  const st3 = snapshot(s2.records), prepJ = prepareWave({ cfg: s2.cfg, state: st3, plan: loadPlan(st3, "PL-0001"), readyBase: base2, host: HOST_OK });
  assert.deepEqual([prepJ.ok, prepJ.errors, prepJ.prepared.map(p => p.id)], [true, [], ["j"]]);
});

test("D-0068: recordWave honors explicit agent.adapter when provider name does not imply adapter", async () => {
  const codexHome = temp("disp-custom-adapter-"), prevCodex = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  try {
    const s = await makeWorkspace({ "src/custom.js": "export const c = 1;\n" }, { agents: { actor: { runner: "paseo", provider: "custom-router", adapter: "codex", model: "gpt-5.4" }, critic: { runner: "cmd", cmd: ["true"] }, judge: { runner: "cmd", cmd: ["true"] } } });
    addPlan(s, "PL-0001", [pkgMd("a1", { handoff: "R-0002-actor-a", files: "src/custom.js" }), pkgMd("c1", { role: "critic", handoff: "R-0002-critic-a", files: "", needs: "a1", reviews: "a1" })]);
    put(s.cfg.workDir, "tasks/R-0002-actor-a.md", "features: F-0001\nEdit custom.js\n"); commitAll(s.records, "PL-0001 custom adapter");
    const st = snapshot(s.records), pl = loadPlan(st, "PL-0001"), prepRes = prepareWave({ cfg: s.cfg, state: st, plan: pl, wave: 0, host: HOST_OK });
    assert.equal(prepRes.ok, true, JSON.stringify(prepRes.errors));
    const prep = prepRes.prepared[0];
    put(prep.wt, "src/custom.js", "export const c = 2;\n"); put(prep.ws, "out/report.md", "Done.\n");
    const { preparedAt } = JSON.parse(readFileSync(join(prep.ws, "call.json"), "utf8")), now = new Date(preparedAt + 1000), pad = n => String(n).padStart(2, "0");
    const roll = writeJsonl(join(codexHome, "sessions", String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate()), `rollout-${prep.nonce}.jsonl`), [
      { timestamp: now.toISOString(), type: "session_meta", payload: { cwd: prep.wt, id: "cx-custom-1" } },
      { timestamp: now.toISOString(), type: "turn_context", payload: { cwd: prep.wt, model: "gpt-5.4" } },
      { timestamp: now.toISOString(), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: prep.prompt }] } },
      { timestamp: now.toISOString(), type: "event_msg", payload: { type: "task_complete" } },
    ]);
    const sec = Math.ceil((preparedAt + 1000) / 1000); utimesSync(roll, sec, sec);
    const rec = recordWave({ cfg: s.cfg, state: st, plan: pl, wave: 0 });
    assert.deepEqual([rec.ok, rec.recorded.length, rec.recorded[0]?.session], [true, 1, "cx-custom-1"]);
  } finally {
    if (prevCodex === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevCodex;
  }
});

test("prepareWave preserves a supplied task byte for byte and materializes only missing prior tasks", async () => {
  const s = await makeWorkspace({}, { agents: { critic: paseo("codex") } });
  addPlan(s, "PL-0001", [crPkg("left", []), crPkg("right", [])]);
  commitAll(s.records, "prior plan");
  const supplied = "features: F-0001\r\nUse  literal spacing.\r\n";
  put(s.cfg.workDir, "tasks/R-0002-critic-left.md", supplied);
  const state = snapshot(s.records), plan = loadPlan(state, "PL-0001");
  const ready = readyPlan(state, plan, { host: HOST_OK });
  assert.deepEqual(ready.packages.map(p => p.holds.map(h => h.kind)), [[], ["task"]]);
  assert.match(ready.packages[0].command, /--task /);
  const result = prepareWave({ cfg: s.cfg, state, plan, host: HOST_OK });
  assert.deepEqual(result.errors, []);
  assert.equal(result.prepared.length, 2);
  for (const p of result.prepared) {
    const text = readFileSync(p.taskFile, "utf8");
    assert.equal(readFileSync(join(p.ws, "task.md"), "utf8"), text);
    if (p.id === "left") assert.equal(text, supplied);
    else assert.match(text, /goal: Deliver right/);
  }
});
