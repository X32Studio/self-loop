// F-0009, D-0016, D-0062, D-0066, D-0068, design/paseo-and-judge-policy.md#1
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import test from "node:test";
import { EXIT, normalize } from "../call.mjs";
import { policyOf } from "../gated-push.mjs";
import { verifyProvenance, verifyWaveGate } from "../lib/provenance.mjs";
import {
  independenceModel, JUDGE_INDEPENDENCE_POLICIES, judgeIndependenceProblem, modelVendor, normalizeModelName,
  observedModelsOf, priorConvergedCommits, unjudgedCoveringActors, validateJudgeIndependence, validateModelVendors,
  vendorOfModel, waveIndependenceProblem,
} from "../lib/vendor.mjs";
import { closeWindow, openWindow, WindowRefusalError } from "../lib/window.mjs";
import { fakeGh, git, green, isolatedEnv, ownerStore, repo, scripts, temp } from "./helpers.mjs";

const agentOf = (runner, model, observedModels = [model], extra = {}) => ({
  runner, model, observedModel: observedModels[0] ?? null, observedModels, ...extra,
});
const ag = (model, observedModels = [model]) => agentOf("paseo:antigravity", model, observedModels);
const bpa = (model, observedModels = [model]) => agentOf("paseo:better-paseo-antigravity", model, observedModels);
const codexAgent = agentOf("paseo:codex", "gpt-5.4");
const chainAncestor = order => (a, b) => { const ia = order.indexOf(a), ib = order.indexOf(b); return ia >= 0 && ib >= 0 && ia <= ib; };
const json = v => JSON.stringify(v, null, 2) + "\n";
const jsonl = (...rows) => rows.map(r => JSON.stringify(r)).join("\n") + "\n";

function makePolicyFixture(t, { prefix, slug, featureFile, extraRecords }) {
  const dir = realpathSync(temp(prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mk = (files, d) => { mkdirSync(d, { recursive: true }); return repo(files, d); };
  const product = mk({ "README.md": "# Policy\n", VERSION: "0.1.0\n" }, join(dir, "product"));
  const baseline = git(product, "rev-parse", "HEAD");
  git(product, "remote", "add", "origin", `https://github.com/example/${slug}.git`);
  mkdirSync(join(product, "scripts"), { recursive: true });
  writeFileSync(join(product, featureFile), "export const x = 1;\n");
  git(product, "add", featureFile);
  git(product, "commit", "-qm", "feature");
  const commit = git(product, "rev-parse", "HEAD");
  git(product, "branch", "-f", "loop/v1", commit);
  const tree = git(product, "rev-parse", `${commit}^{tree}`);
  const records = join(dir, "records"), workDir = join(dir, "work"), loadDir = join(dir, "load"), storeDir = join(dir, "store");
  for (const d of [workDir, loadDir, storeDir]) mkdirSync(d, { recursive: true });
  const makeLoop = (ji, agents) => ({
    product, records, workDir, branch: "loop/v1", phase: "v1", briefs: {}, agents,
    protected: ["main"], gates: { remote: "origin", require: ["github-actions/verify"] },
    provenanceBaseline: baseline, ...(ji !== undefined ? { judgeIndependence: ji } : {}),
  });
  mk({ "README.md": "# Records\n", "records.json": "{}\n", ...extraRecords({ product, records, baseline, commit, tree, makeLoop }) }, records);
  const gh = fakeGh({ [`example/${slug}`]: { [commit]: [green()] } });
  t.after(() => rmSync(gh.bin, { recursive: true, force: true }));
  const store = ownerStore([{ name: slug, records }], { dir: storeDir, bound: { maxLoadRatio: 1e9, minAvailableMemoryGB: 0 } });
  const env = isolatedEnv({ SELF_LOOP_OWNER_STORE: store, SELF_LOOP_LOAD_DIR: loadDir, PATH: `${gh.bin}${delimiter}${process.env.PATH}` });
  const run = (script, args) => spawnSync(process.execPath, [join(scripts, script), ...args], { encoding: "utf8", env });
  const commitRec = (file, content, msg) => { writeFileSync(join(records, file), content); git(records, "add", file); git(records, "commit", "-qm", msg); };
  return { dir, product, records, baseline, commit, tree, store, makeLoop, run, commitRec };
}

test("JUDGE_INDEPENDENCE_POLICIES and validateJudgeIndependence fail closed on invalid values", () => {
  assert.deepEqual(JUDGE_INDEPENDENCE_POLICIES, ["vendor", "model", "session"]);
  assert.equal(Object.isFrozen(JUDGE_INDEPENDENCE_POLICIES), true);
  for (const [input, policy] of [[undefined, "vendor"], ["vendor", "vendor"], ["model", "model"], ["session", "session"]])
    assert.deepEqual(validateJudgeIndependence(input), { ok: true, policy, error: null });
  for (const bad of [null, "", "MODEL", "VENDOR", "SESSION", "none", "any", false, true, 0, 1, {}, []]) {
    const res = validateJudgeIndependence(bad);
    assert.deepEqual([res.ok, res.policy], [false, null], JSON.stringify(bad));
    assert.match(res.error, /invalid judgeIndependence/);
  }
});

test("vendorOfModel, observedModelsOf, modelVendor, and independenceModel harden observedModels fail-closed", () => {
  for (const [m, v] of [["gemini-2.5-pro", "google"], ["Claude-Opus-4-6", "anthropic"], ["gpt-5.4", "openai"], ["custom-unknown", null]])
    assert.equal(vendorOfModel(m), v, m);
  assert.deepEqual(observedModelsOf({ observedModels: [" gemini-2.5-flash "] }), ["gemini-2.5-flash"]);
  assert.deepEqual(observedModelsOf({ observedModel: "gpt-5.4" }), ["gpt-5.4"]);
  assert.deepEqual(observedModelsOf({}), []);

  for (const [agent, v, m] of [
    [ag("gemini-2.5-pro"), "google", "gemini-2.5-pro"],
    [ag("gemini-2.5-pro", ["gemini-2.5-pro", "Gemini-2.5-Pro"]), "google", "gemini-2.5-pro"],
    [{ runner: "claude", model: "claude-opus-4-6" }, "anthropic", "claude-opus-4-6"],
    [{ runner: "claude", model: "fixture-actor" }, "anthropic", "fixture-actor"],
    [{ runner: "paseo:codex", observedModel: "gpt-5.4" }, "openai", "gpt-5.4"],
    [{ runner: "t3:codex", observedModel: "gpt-5.4" }, "openai", "gpt-5.4"],
    [{ runner: "t3:claude", model: "claude-opus-4-6" }, "anthropic", "claude-opus-4-6"],
  ]) assert.deepEqual([modelVendor(agent), independenceModel(agent)], [v, m]);

  for (const agent of [
    null, {}, ag("gemini-2.5-pro", []), ag("gemini-2.5-pro", ["gemini-2.5-pro", ""]),
    ag("gemini-2.5-pro", ["gemini-2.5-pro", "   "]), ag("gemini-2.5-pro", ["gemini-2.5-pro", null]),
    ag("gemini-2.5-pro", ["gemini-2.5-pro", "gemini-2.5-flash"]), ag("custom-unknown", ["custom-unknown"]),
    { runner: "paseo:antigravity", model: "gemini-2.5-pro" }, { runner: "paseo:antigravity", observedModels: "gemini-2.5-pro" },
    { runner: "t3:antigravity", model: "gemini-2.5-pro" },
    { runner: "codex", observedModel: "mystery-model-xyz" }, { runner: "claude", observedModel: "mystery-model-xyz" },
  ]) assert.deepEqual([modelVendor(agent), independenceModel(agent)], [null, null], JSON.stringify(agent));
});

test("judgeIndependenceProblem enforces vendor default, model opt-in, case-insensitive overlap, and fail-closed inputs", () => {
  const flash = ag("gemini-2.5-flash"), pro = ag("gemini-2.5-pro"), flashCase = ag("Gemini-2.5-Flash");
  for (const [j, a, pol, expected] of [
    [codexAgent, flash, undefined, null], [codexAgent, flash, "vendor", null], [codexAgent, flash, "model", null],
    [pro, flash, "model", null], [{ runner: "codex", model: "gpt-5.4" }, { runner: "claude", model: "fixture-actor" }, "vendor", null],
    [pro, flash, undefined, /same-vendor judge/], [pro, flash, "vendor", /same-vendor judge/],
    [flash, flash, undefined, /same-vendor judge/], [flashCase, flash, "vendor", /same-vendor judge/],
    [flash, flash, "model", /same-model judge/], [flashCase, flash, "model", /same-model judge/],
    [{ runner: "custom-a", model: "shared-m" }, { runner: "custom-b", model: "Shared-M" }, "vendor", /same-model judge/],
    [ag("gemini-2.5-pro", []), flash, "model", /judge has unknown/],
    [pro, ag("gemini-2.5-flash", []), "model", /actor has unknown/],
    [ag("x", ["gemini-2.5-pro", "gemini-2.5-flash"]), flash, "model", /judge has unknown/],
    [{ runner: "paseo:codex", model: "gpt-5.4", observedModel: null }, flash, "model", /judge has unknown/],
    [pro, { runner: "paseo:claude", model: "claude-opus-4-6", observedModel: null }, "model", /actor has unknown/],
    [{ runner: "codex", observedModel: "mystery-model-xyz" }, flash, "vendor", /judge has unknown/],
    [{ runner: "codex", observedModel: "mystery-model-xyz" }, flash, "model", /judge has unknown/],
    [pro, flash, "none", /invalid judgeIndependence/], [pro, flash, null, /invalid judgeIndependence/],
  ]) {
    const out = judgeIndependenceProblem(j, a, pol);
    if (expected === null) assert.equal(out, null);
    else assert.match(out, expected);
  }
});

test("unjudgedCoveringActors, priorConvergedCommits, and waveIndependenceProblem enforce multi-actor wave coverage", () => {
  const pro = ag("gemini-2.5-pro"), flash = ag("gemini-2.5-flash"), proExp = ag("gemini-2.5-pro-exp");
  const isAncestor = chainAncestor(["c1", "c2", "c3"]);
  const a1 = { id: "R-0002-actor-a", role: "actor", round: 2, agent: pro, product: { commit: "c1" } };
  const a2 = { id: "R-0003-actor-b", role: "actor", round: 3, agent: flash, product: { commit: "c2" } };
  const jOverlap = { id: "R-0004-judge", role: "judge", round: 4, agent: pro, product: { base: "c2", commit: "c2" } };
  const jDistinct = { id: "R-0004-judge", role: "judge", round: 4, agent: proExp, product: { base: "c2", commit: "c2" } };

  assert.deepEqual(unjudgedCoveringActors({ actors: [a1, a2], targetCommit: "c2", isAncestor }).map(a => a.id), ["R-0002-actor-a", "R-0003-actor-b"]);
  assert.deepEqual(unjudgedCoveringActors({ actors: [a1, a2], targetCommit: "c2", priorConvergedCommits: ["c1"], isAncestor }).map(a => a.id), ["R-0003-actor-b"]);
  assert.deepEqual(unjudgedCoveringActors({ actors: [a1], targetCommit: "c2", priorConvergedCommits: ["c1"], isAncestor }).map(a => a.id), ["R-0002-actor-a"]);

  assert.match(waveIndependenceProblem({ judge: jOverlap, actors: [a1, a2], targetCommit: "c2", isAncestor, policy: "model" }), /R-0002-actor-a.*same-model judge/);
  assert.equal(waveIndependenceProblem({ judge: jDistinct, actors: [a1, a2], targetCommit: "c2", isAncestor, policy: "model" }), null);

  const j1Good = { id: "R-0002-judge", role: "judge", round: 2, agent: flash, product: { base: "c1", commit: "c1" } };
  const j1Bad = { id: "R-0002-judge", role: "judge", round: 2, agent: pro, product: { base: "c1", commit: "c1" } };
  const r1 = { round: 2, role: "judge", verdict: "CONVERGED", commit: "c1", suite: "1/0" };
  const r2 = { round: 3, role: "judge", verdict: "CONVERGED", commit: "c2", suite: "1/0" };
  const j2 = { id: "R-0003-judge", role: "judge", round: 3, agent: pro, product: { base: "c2", commit: "c2" } };

  const validPriors = priorConvergedCommits({ rows: [r1, r2], judges: [j1Good, j2], actors: [a1, a2], targetCommit: "c2", targetRuling: r2, isAncestor, policy: "model" });
  assert.deepEqual(validPriors, ["c1"]);
  assert.equal(waveIndependenceProblem({ judge: j2, actors: [a1, a2], targetCommit: "c2", priorConvergedCommits: validPriors, isAncestor, policy: "model" }), null);

  const forgedPriors = priorConvergedCommits({ rows: [r1, r2], judges: [j1Bad, j2], actors: [a1, a2], targetCommit: "c2", targetRuling: r2, isAncestor, policy: "model" });
  assert.deepEqual(forgedPriors, []);
  assert.match(waveIndependenceProblem({ judge: j2, actors: [a1, a2], targetCommit: "c2", priorConvergedCommits: forgedPriors, isAncestor, policy: "model" }), /R-0002-actor-a.*same-model judge/);
});

test("call.mjs normalize and gated-push.mjs policyOf validate judgeIndependence fail-closed", () => {
  const baseCfg = { product: "/tmp/p", records: "/tmp/r", workDir: "/tmp/w", phase: "v1", briefs: {}, agents: {} };
  for (const val of [undefined, "vendor", "model"]) assert.equal(normalize(val ? { ...baseCfg, judgeIndependence: val } : baseCfg).judgeIndependence, val);
  for (const bad of ["none", "", null, "MODEL", false]) {
    assert.throws(() => normalize({ ...baseCfg, judgeIndependence: bad }), err => err.code === EXIT.usage && /invalid judgeIndependence/.test(err.message));
    assert.match(policyOf({ protected: ["main"], gates: { require: [] }, judgeIndependence: bad }).refused ?? "", /invalid judgeIndependence/);
  }
  assert.equal(policyOf({ protected: ["main"], gates: { require: [] }, judgeIndependence: "model" }).refused, undefined);
});

test("judgeIndependence end-to-end across provenance, gated-push, loop next, and window close", t => {
  const flash = ag("gemini-2.5-flash"), pro = ag("gemini-2.5-pro");
  const agents = { actor: flash, critic: codexAgent, judge: pro };
  const fx = makePolicyFixture(t, {
    prefix: "vendor-e2e-", slug: "policy", featureFile: "scripts/a.mjs",
    extraRecords: ({ product, baseline, commit, tree, makeLoop }) => ({
      "loop.json": json(makeLoop("model", agents)),
      "purpose/P-0001.md": "# P-0001 Purpose\n\nstatus: active\n",
      "decisions/D-0062.md": "# D-0062 Policy\n\nid: D-0062\nby: owner\nstatus: active\n",
      "blueprint/F-0009.md": "# F-0009 Policy\n\nid: F-0009\nphase: v1\nrequirements: P-0001\n",
      "metrics/blueprint.jsonl": jsonl({ feature: "F-0009", phase: "v1", status: "done", time: "2026-11-26T02:05:00Z", by: "lead", note: "done", evidence: { round: "R-0003-judge", commit, ci: "evidence/0003/ci.json" } }),
      "plans/PL-0001.md": [
        "# PL-0001 Plan", "scope: policy/v1", "phase: v1", "",
        "## actor", "role: actor", "handoff: R-0002-actor", "authority: D-0062", "goal: Actor", "files: scripts/a.mjs", "interface: D-0062", "acceptance: pass", "needs: ", "",
        "## critic", "role: critic", "handoff: R-0002-critic", "authority: D-0062", "goal: Critic", "files: acceptance/a.test.mjs", "interface: D-0062", "acceptance: pass", "needs: actor", "reviews: actor", "",
        "## judge", "role: judge", "handoff: R-0003-judge", "authority: D-0062", "goal: Judge", "files: ", "interface: D-0062", "acceptance: pass", "needs: critic", "",
      ].join("\n"),
      "rounds/0001-reviewer-frame.md": "# R-0001-reviewer-frame\n\nphase: v1\nrole: reviewer\n",
      "rounds/0002-actor.md": "# R-0002-actor\n", "rounds/0002-critic.md": "# R-0002-critic\n", "rounds/0003-judge.md": "# R-0003-judge\n",
      "sealed/judge/0003/judge-1.md": "# R-0003-judge\n\nVERDICT: CONVERGED\nACCEPTANCE: pass\n",
      "evidence/0003/suite-1.json": JSON.stringify({ repository: product, sha: commit, tree, green: true }),
      "evidence/0003/ci.json": JSON.stringify({ repository: "example/policy", sha: commit, ci: "success", ok: true, missing: [], conclusions: { "github-actions/verify": "success" } }),
      "metrics/handoffs.jsonl": jsonl(
        { id: "R-0001-reviewer-frame", time: "2026-11-26T00:00:00Z", phase: "v1", round: 1, step: "reviewer-frame", role: "reviewer", attempt: 1, agent: codexAgent, view: "a".repeat(40), product: null, audit: { violations: 0 }, record: "rounds/0001-reviewer-frame.md", files: ["rounds/0001-reviewer-frame.md"] },
        { id: "R-0002-actor", time: "2026-11-26T01:00:00Z", phase: "v1", round: 2, step: "actor", role: "actor", attempt: 1, agent: flash, view: "a".repeat(40), product: { base: baseline, commit }, audit: { violations: 0 }, record: "rounds/0002-actor.md", files: ["rounds/0002-actor.md"], dispatch: { plan: "PL-0001", package: "actor", files: ["scripts/a.mjs"] } },
        { id: "R-0002-critic", time: "2026-11-26T01:10:00Z", phase: "v1", round: 2, step: "critic", role: "critic", attempt: 1, agent: codexAgent, view: "a".repeat(40), product: { base: commit, commit }, audit: { violations: 0 }, record: "rounds/0002-critic.md", files: ["rounds/0002-critic.md"], dispatch: { plan: "PL-0001", package: "critic", files: ["acceptance/a.test.mjs"] } },
        { id: "R-0003-judge", time: "2026-11-26T02:00:00Z", phase: "v1", round: 3, step: "judge", role: "judge", attempt: 1, agent: pro, view: "a".repeat(40), product: { base: commit, commit }, audit: { violations: 0 }, record: "rounds/0003-judge.md", files: ["rounds/0003-judge.md", "sealed/judge/0003/judge-1.md"], dispatch: { plan: "PL-0001", package: "judge", files: [] } },
      ),
      "metrics/trajectory.jsonl": jsonl({ round: 3, phase: "v1", role: "judge", area: "policy", verdict: "CONVERGED", commit, suite: "1/0", ci: "success", ciReceipt: "evidence/0003/ci.json", time: "2026-11-26T02:00:00Z" }),
    }),
  });
  assert.equal(spawnSync(process.execPath, [join(scripts, "records-check.mjs"), "--repo", fx.records, "--write"], { encoding: "utf8" }).status, 0);
  git(fx.records, "add", "-A");
  git(fx.records, "commit", "-qm", "init");

  const { event: win } = openWindow(fx.records, { phase: "v1", startRound: 2, horizon: 2, goal: "Model opt-in", invariants: ["Suite green"] });
  assert.equal(verifyProvenance({ repo: fx.product, records: fx.records, sha: fx.commit, branch: "loop/v1" }).ok, true);
  assert.equal(fx.run("gated-push.mjs", ["--verify-only", "--repo", fx.product, "--branch", "loop/v1", "--sha", fx.commit, "--owner-store", fx.store]).status, 0);
  assert.equal(fx.run("window.mjs", ["close", "--records", fx.records, "--id", win.id, "--verdict", "verified", "--commit", fx.commit]).status, 0);
  const nextOk = fx.run("loop.mjs", ["next", "--config", join(fx.records, "loop.json")]);
  assert.equal(nextOk.status, 0, nextOk.stderr);
  assert.match(nextOk.stdout, /satisfied/);
  assert.doesNotMatch(nextOk.stdout, /independence/i);

  fx.commitRec("loop.json", json(fx.makeLoop("vendor", agents)), "set vendor");
  assert.equal(verifyProvenance({ repo: fx.product, records: fx.records, sha: fx.commit, branch: "loop/v1" }).ok, false);
  assert.equal(fx.run("gated-push.mjs", ["--verify-only", "--repo", fx.product, "--branch", "loop/v1", "--sha", fx.commit, "--owner-store", fx.store]).status, 2);
  assert.match(fx.run("loop.mjs", ["next", "--config", join(fx.records, "loop.json")]).stdout, /judge\/actor independence/);
  const { event: win2 } = openWindow(fx.records, { phase: "v1", startRound: 2, horizon: 2, goal: "Vendor default", invariants: ["Suite green"] });
  assert.throws(() => closeWindow(fx.records, { id: win2.id, commit: fx.commit, verdict: "verified" }), WindowRefusalError);

  for (const bad of ["none", "", null, "MODEL", false]) {
    assert.equal(verifyProvenance({ repo: fx.product, records: fx.records, sha: fx.commit, cfg: { provenanceBaseline: null, judgeIndependence: bad } }).ok, false);
    assert.equal(verifyWaveGate({ repo: fx.product, records: fx.records, sha: fx.commit, branch: "loop/v1", cfg: { provenanceBaseline: null, judgeIndependence: bad } }).ok, false);
  }
});

test("baseline-bounded unjudgedCoveringActors, historical vendor priorConvergedCommits, and multi-model Codex/Claude rejection", () => {
  const pro = ag("gemini-2.5-pro"), flash = ag("gemini-2.5-flash");
  const isAncestor = chainAncestor(["b0", "b1", "c1", "c2"]);
  const histActor = { id: "R-0002-actor-hist", role: "actor", round: 2, agent: pro, product: { commit: "b1" } };
  const curActor = { id: "R-0003-actor", role: "actor", round: 3, agent: flash, product: { commit: "c1" } };
  const curActorOverlap = { id: "R-0004-actor-b", role: "actor", round: 4, agent: pro, product: { commit: "c2" } };
  const histVendorJudge = { id: "R-0002-judge", role: "judge", round: 2, agent: { runner: "codex", model: "gpt-5.4" }, product: { base: "b1", commit: "b1" } };
  const curModelJudge = { id: "R-0004-judge", role: "judge", round: 4, agent: pro, product: { base: "c1", commit: "c1" } };
  const rHist = { round: 2, role: "judge", verdict: "CONVERGED", commit: "b1", suite: "1/0" };
  const rCur = { round: 4, role: "judge", verdict: "CONVERGED", commit: "c1", suite: "1/0" };
  const basePriors = { rows: [rHist, rCur], judges: [histVendorJudge, curModelJudge], actors: [histActor, curActor], targetCommit: "c1", targetRuling: rCur, isAncestor, policy: "model", baseline: "b1" };

  assert.deepEqual(unjudgedCoveringActors({ actors: [histActor, curActor], targetCommit: "c1", isAncestor, baseline: "b1" }).map(a => a.id), ["R-0003-actor"]);
  assert.deepEqual(unjudgedCoveringActors({ actors: [histActor, curActor], targetCommit: "b1", isAncestor, baseline: "b1" }).map(a => a.id), ["R-0002-actor-hist"]);
  assert.deepEqual(priorConvergedCommits(basePriors), []);
  assert.deepEqual(priorConvergedCommits({ ...basePriors, rulingPolicies: () => ["vendor"] }), ["b1"]);
  assert.deepEqual(priorConvergedCommits({ ...basePriors, rulingPolicies: () => ["vendor", "model"] }), []);
  for (const badRes of [null, [], [undefined], ["none"], ["vendor", "invalid"]])
    assert.deepEqual(priorConvergedCommits({ ...basePriors, rulingPolicies: () => badRes }), [], JSON.stringify(badRes));
  assert.deepEqual(priorConvergedCommits({ ...basePriors, rows: [{ ...rHist, tip: "c1" }, rCur], policy: "vendor", baseline: undefined, rulingPolicies: () => ["vendor"] }), []);
  assert.deepEqual(priorConvergedCommits({ ...basePriors, targetCommit: "b1", targetRuling: undefined, policy: "vendor", baseline: undefined, rulingPolicies: () => ["vendor"] }), []);
  assert.deepEqual(priorConvergedCommits({ ...basePriors, targetRuling: undefined, targetJudge: histVendorJudge, policy: "vendor", baseline: undefined, rulingPolicies: () => ["vendor"] }), []);
  assert.equal(waveIndependenceProblem({ judge: curModelJudge, actors: [histActor, curActor], targetCommit: "c1", priorConvergedCommits: ["b1"], isAncestor, policy: "model", baseline: "b1" }), null);
  assert.match(waveIndependenceProblem({ judge: curModelJudge, actors: [histActor, curActor, curActorOverlap], targetCommit: "c2", priorConvergedCommits: ["b1"], isAncestor, policy: "model", baseline: "b1" }), /R-0004-actor-b.*same-model judge/);

  const forgedHistJudge = { id: "R-0002-judge", role: "judge", round: 2, agent: pro, product: { base: "b1", commit: "b1" } };
  assert.deepEqual(priorConvergedCommits({ ...basePriors, judges: [forgedHistJudge, curModelJudge], baseline: undefined }), []);

  const codexSwitch = agentOf("paseo:codex", "gpt-5.4", ["gpt-5.4", "gpt-5.4-mini"]);
  const claudeSwitch = agentOf("paseo:claude", "claude-opus-4-6", ["claude-opus-4-6", "claude-sonnet-4-6"]);
  const codexActor = agentOf("paseo:codex", "gpt-5.4-mini");
  for (const pol of ["vendor", "model"]) {
    assert.match(judgeIndependenceProblem(codexSwitch, flash, pol), /judge has unknown/);
    assert.match(judgeIndependenceProblem(claudeSwitch, flash, pol), /judge has unknown/);
    assert.match(judgeIndependenceProblem(pro, codexSwitch, pol), /actor has unknown/);
  }
  assert.equal(judgeIndependenceProblem(codexAgent, codexActor, "model"), null);
  assert.equal(judgeIndependenceProblem(codexAgent, flash, "vendor"), null);
});

test("D-0064 T10: independent no-dispute critic satisfies judgeIndependence across vendor and model policies on protected gated-push without judge", t => {
  const flash = ag("gemini-2.5-flash"), pro = ag("gemini-2.5-pro");
  let mkHandoffs;
  const fx = makePolicyFixture(t, {
    prefix: "vendor-nodispute-", slug: "nodispute", featureFile: "scripts/f.mjs",
    extraRecords: ({ baseline, commit, makeLoop }) => {
      mkHandoffs = criticAgent => jsonl(
        { id: "R-0001-reviewer-frame", time: "2026-11-27T00:00:00Z", phase: "v1", round: 1, step: "reviewer-frame", role: "reviewer", attempt: 1, agent: codexAgent, view: "a".repeat(40), product: null, audit: { violations: 0 }, record: "rounds/0001-reviewer-frame.md", files: ["rounds/0001-reviewer-frame.md"] },
        { id: "R-0002-actor", time: "2026-11-27T01:00:00Z", phase: "v1", round: 2, step: "actor", role: "actor", attempt: 1, agent: flash, view: "a".repeat(40), product: { base: baseline, commit }, audit: { violations: 0 }, record: "rounds/0002-actor.md", files: ["rounds/0002-actor.md"], dispatch: { plan: "PL-0001", package: "actor", files: ["scripts/f.mjs"] } },
        { id: "R-0002-critic", time: "2026-11-27T01:10:00Z", phase: "v1", round: 2, step: "critic", role: "critic", attempt: 1, agent: criticAgent, view: "a".repeat(40), product: { base: commit, commit }, audit: { violations: 0 }, record: "rounds/0002-critic.md", files: ["rounds/0002-critic.md", "sealed/critic/0002/critic-1.md"], dispatch: { plan: "PL-0001", package: "critic", files: [] } },
      );
      return {
        "loop.json": json(makeLoop("model", { actor: flash, critic: pro })),
        "decisions/D-0064.md": "# D-0064\n\nid: D-0064\nby: owner\nstatus: active\n",
        "plans/PL-0001.md": [
          "# PL-0001 Plan", "scope: nodispute/v1", "phase: v1", "",
          "## actor", "role: actor", "handoff: R-0002-actor", "authority: D-0064", "goal: Actor", "files: scripts/f.mjs", "interface: D-0064", "acceptance: pass", "needs: ", "",
          "## critic", "role: critic", "handoff: R-0002-critic", "authority: D-0064", "goal: Critic", "files: ", "interface: D-0064", "acceptance: pass", "needs: actor", "reviews: actor", "",
        ].join("\n"),
        "rounds/0001-reviewer-frame.md": "# R-0001-reviewer-frame\n", "rounds/0002-actor.md": "# R-0002-actor\n", "rounds/0002-critic.md": "# R-0002-critic\n",
        "sealed/critic/0002/critic-1.md": "# R-0002-critic\n\nVERDICT: CONVERGED\nACCEPTANCE: pass\nDISPUTES: none\nOPENED: none\n",
        "metrics/handoffs.jsonl": mkHandoffs(pro), "metrics/trajectory.jsonl": "",
      };
    },
  });
  const suiteFile = join(fx.dir, "suite.json");
  writeFileSync(suiteFile, JSON.stringify({ repository: fx.product, sha: fx.commit, tree: fx.tree, green: true }));
  const push = extra => fx.run("gated-push.mjs", ["--repo", fx.product, "--branch", "main", "--sha", fx.commit, "--owner-store", fx.store, ...extra]);

  assert.equal(verifyProvenance({ repo: fx.product, records: fx.records, sha: fx.commit, branch: "main" }).ok, true);
  assert.equal(push(["--verify-only"]).status, 0);
  const dryModel = push(["--suite-receipt", suiteFile, "--dry-run"]);
  assert.equal(dryModel.status, 0, dryModel.stderr);
  assert.match(dryModel.stdout, /would push/);

  fx.commitRec("loop.json", json(fx.makeLoop("vendor", { actor: flash, critic: pro })), "vendor policy");
  assert.equal(verifyProvenance({ repo: fx.product, records: fx.records, sha: fx.commit, branch: "main" }).ok, false);
  assert.equal(push(["--suite-receipt", suiteFile, "--dry-run"]).status, 2);

  fx.commitRec("metrics/handoffs.jsonl", mkHandoffs(codexAgent), "cross-vendor critic");
  assert.equal(verifyProvenance({ repo: fx.product, records: fx.records, sha: fx.commit, branch: "main" }).ok, true);
  assert.equal(push(["--suite-receipt", suiteFile, "--dry-run"]).status, 0);
});

test("D-0066: paseo:better-paseo-antigravity enforces strict observedModels independence under vendor and model policies", () => {
  const flash = bpa("gemini-2.5-flash"), pro = bpa("gemini-2.5-pro"), proExp = bpa("gemini-2.5-pro-exp");
  assert.deepEqual([modelVendor(flash), independenceModel(flash)], ["google", "gemini-2.5-flash"]);
  assert.equal(modelVendor({ runner: "paseo:codex", model: "gpt-5.4" }), "openai");
  assert.equal(modelVendor({ runner: "paseo:claude", model: "claude-opus-4-6" }), "anthropic");

  assert.equal(judgeIndependenceProblem(pro, flash, "model"), null);
  assert.equal(judgeIndependenceProblem(proExp, flash, "model"), null);
  assert.match(judgeIndependenceProblem(proExp, flash, "vendor"), /same-vendor judge/);
  assert.match(judgeIndependenceProblem(flash, flash, "model"), /same-model judge/);
  assert.match(judgeIndependenceProblem(bpa("Gemini-2.5-Flash"), flash, "model"), /same-model judge/);

  for (const bad of [
    { runner: "paseo:better-paseo-antigravity", model: "gemini-2.5-pro-exp" },
    { runner: "paseo", provider: "better-paseo-antigravity", model: "gemini-2.5-pro-exp" },
    bpa("gemini-2.5-pro-exp", []), bpa("gemini-2.5-pro-exp", ["gemini-2.5-pro-exp", "gemini-2.5-flash"]),
  ]) {
    assert.deepEqual([modelVendor(bad), independenceModel(bad)], [null, null], JSON.stringify(bad));
    assert.match(judgeIndependenceProblem(bad, flash, "model"), /judge has unknown/);
    assert.match(judgeIndependenceProblem(bad, flash, "vendor"), /judge has unknown/);
    assert.match(judgeIndependenceProblem(proExp, bad, "model"), /actor has unknown/);
  }

  const isAncestor = chainAncestor(["c1"]);
  const actorH = { id: "R-0052-actor", role: "actor", round: 52, agent: flash, product: { commit: "c1" } };
  const wave = (role, agent) => waveIndependenceProblem({ judge: { id: `R-0052-${role}`, role, round: 52, agent, product: { base: "c1", commit: "c1" } }, actors: [actorH], targetCommit: "c1", isAncestor, policy: "model" });
  assert.equal(wave("judge", proExp), null);
  assert.equal(wave("critic", pro), null);
  assert.match(wave("judge", flash), /same-model judge/);
  assert.match(wave("judge", { runner: "paseo:better-paseo-antigravity", model: "gemini-2.5-pro-exp" }), /unknown vendor\/model/);
});

test("D-0068: router-prefix stripping, major families, custom modelVendors, session independence, and horizontal sweep", () => {
  for (const [m, v] of [
    ["openrouter/gemini-2.5-pro-exp", "google"], ["openrouter/anthropic/claude-opus-4-6", "anthropic"],
    ["openai/o3-pro", "openai"], ["xai/grok-4", "xai"], ["alibaba/qwen-3-coder", "alibaba"],
    ["deepseek-r1", "deepseek"], ["minimax-m1", "minimax"], ["glm-4.5", "zhipu"],
    ["kimi-k2", "moonshot"], ["moonshot-v1-128k", "moonshot"], ["meta-llama/llama-4-maverick", "meta"],
    ["mistral-large", "mistral"], ["mixtral-8x22b", "mistral"], ["codestral-latest", "mistral"],
    ["openrouter/qwen3-coder", "alibaba"], ["qwen2.5-coder", "alibaba"], ["llama3-70b", "meta"],
    ["glm4-plus", "zhipu"], ["grok3", "xai"], ["claude3", "anthropic"], ["gemini2", "google"],
    ["deepseek-v3", "deepseek"], ["minimax-m3", "minimax"], ["gpt4o", "openai"],
  ]) assert.equal(vendorOfModel(m), v, m);
  for (const nonMatch of ["grokking", "clam", "claudeville", "geminid", "qwench", "llamazing", "router/"])
    assert.equal(vendorOfModel(nonMatch), null, nonMatch);

  const custom = { "acme-": "acme", "acme-v2": "acme-special", "router/priv": "private-co" };
  for (const [m, v] of [["acme-v1", "acme"], ["acme-v2", "acme-special"], ["gateway/acme-v1", "acme"], ["router/priv", "private-co"]])
    assert.equal(vendorOfModel(m, custom), v, m);
  assert.deepEqual([validateModelVendors(custom).ok, validateModelVendors(undefined).ok, validateModelVendors([]).ok, validateModelVendors({ "": "acme" }).ok, validateModelVendors({ "acme-": "" }).ok], [true, true, false, false, false]);

  const actorCustom = agentOf("paseo:pi", "acme-v1");
  const judgeCustom = agentOf("paseo:pi", "beta-v1", ["beta-v1"], { vendor: "beta" });
  assert.deepEqual([modelVendor(actorCustom), modelVendor(actorCustom, { modelVendors: custom }), independenceModel(actorCustom, { modelVendors: custom }), modelVendor(judgeCustom)], [null, "acme", "acme-v1", "beta"]);
  assert.equal(judgeIndependenceProblem(judgeCustom, actorCustom, "vendor", { modelVendors: custom }), null);
  assert.match(judgeIndependenceProblem(actorCustom, actorCustom, "vendor", { modelVendors: custom }), /same-vendor judge/);

  const isAncestor = chainAncestor(["c1"]);
  assert.equal(waveIndependenceProblem({
    judge: { id: "R-0053-judge", role: "judge", round: 53, agent: judgeCustom, product: { base: "c1", commit: "c1" } },
    actors: [{ id: "R-0053-actor", role: "actor", round: 53, agent: actorCustom, product: { commit: "c1" } }],
    targetCommit: "c1", isAncestor, policy: "vendor", modelVendors: custom,
  }), null);

  const actorA = { runner: "paseo:pi", model: "openrouter/gemini-2.5-pro-exp", session: "sess-actor-1" };
  const judgeDiff = { runner: "paseo:pi", model: "openrouter/gemini-2.5-pro-exp", session: "sess-judge-2" };
  const judgeSame = { runner: "paseo:pi", model: "openrouter/gemini-2.5-pro-exp", session: "sess-actor-1" };
  const noSess = { runner: "paseo:pi", model: "openrouter/gemini-2.5-pro-exp" };
  assert.equal(judgeIndependenceProblem(judgeDiff, actorA, "session"), null);
  assert.match(judgeIndependenceProblem(judgeSame, actorA, "session"), /same-session judge/);
  assert.match(judgeIndependenceProblem(noSess, actorA, "session"), /judge.*unknown session/);
  assert.match(judgeIndependenceProblem(judgeDiff, noSess, "session"), /actor.*unknown session/);

  const actorH = { id: "R-0053-actor", role: "actor", round: 53, agent: actorA, product: { commit: "c1" } };
  const sessWave = agent => waveIndependenceProblem({ judge: { id: "R-0053-judge", role: "judge", round: 53, agent, product: { base: "c1", commit: "c1" } }, actors: [actorH], targetCommit: "c1", isAncestor, policy: "session" });
  assert.equal(sessWave(judgeDiff), null);
  assert.match(sessWave(judgeSame), /same-session judge/);
  assert.match(sessWave(noSess), /unknown session/);

  const baseDir = temp("vendor-norm-");
  try {
    assert.equal(normalize({ product: "prod", records: "rec", workDir: "work", phase: "v1", briefs: {}, agents: {}, judgeIndependence: "session", modelVendors: { "custom-": "acme" } }, baseDir).judgeIndependence, "session");
    assert.throws(() => normalize({ product: "prod", records: "rec", workDir: "work", phase: "v1", briefs: {}, agents: {}, modelVendors: ["bad"] }, baseDir), err => err.code === EXIT.usage);
  } finally { rmSync(baseDir, { recursive: true, force: true }); }

  assert.deepEqual([normalizeModelName("openrouter/gemini-2.5-pro-exp"), normalizeModelName("openrouter/google/Gemini-2.5-Pro-Exp"), normalizeModelName("router/")], ["gemini-2.5-pro-exp", "gemini-2.5-pro-exp", ""]);
  const routed = agentOf("paseo:opencode", "openrouter/gemini-2.5-pro-exp"), bare = ag("gemini-2.5-pro-exp");
  assert.match(judgeIndependenceProblem(bare, routed, "model"), /same-model judge/);
  assert.match(judgeIndependenceProblem(routed, bare, "model"), /same-model judge/);
  assert.equal(judgeIndependenceProblem(ag("gemini-2.5-pro"), routed, "model"), null);
  assert.equal(modelVendor({ runner: "paseo:opencode", observedModels: ["openrouter/gemini-2.5-pro-exp", "gemini-2.5-pro-exp"] }), "google");
  assert.equal(policyOf({ protected: ["main"], gates: { require: [] }, modelVendors: { "acme-": "acme" } }).refused, undefined);
  assert.match(policyOf({ protected: ["main"], gates: { require: [] }, modelVendors: ["bad"] }).refused ?? "", /modelVendors/);
  assert.match(policyOf({ protected: ["main"], gates: { require: [] }, modelVendors: { "": "acme" } }).refused ?? "", /modelVendors/);
});
