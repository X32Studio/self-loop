// F-0012, F-0021
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { loadPlan, parsePlan, readyPlan, releaseOf, snapshot, validatePlan } from "../lib/plan.mjs";
import { loadForecastHistory, projectPlanTime, validatePlanTime } from "../lib/plan-time.mjs";
import { reconcilePlans } from "../loop.mjs";
import { commitAll, git, initGitRepo, makeHandoff, mkTmp, sha256, writeFiles } from "./helpers.mjs";

const at = s => new Date(Date.parse("2026-11-22T00:00:00Z") + s * 1000).toISOString();

function fixture(t) {
  const repo = initGitRepo({ "decisions/D-0001.md": "# D-0001\nby: owner\nApproved minimum and time agreement" }, { prefix: "time-model-", t });
  const write = (path, value) => writeFiles(repo, { [path]: value });
  const commit = () => commitAll(repo, "fixture");
  const ref = (path, commitSha = git(repo, "rev-parse", "HEAD")) => ({ repository: repo, commit: commitSha, path, sha256: sha256(snapshot(repo, commitSha).bytes(path)) });
  const authority = ref("decisions/D-0001.md");
  const mkPkg = (id, extra = {}) => ({ id, authority: ["D-0001"], goal: id, files: [], needs: [], role: "actor", handoff: `R-0001-actor-${id}`, interface: "fixed", acceptance: "fixed", ...extra });
  const plan = {
    id: "PL-0001", scope: "phase/scope", phase: "v1",
    packages: [
      mkPkg("a"), mkPkg("b", { needs: ["a"] }), mkPkg("c"),
      mkPkg("cr", { role: "critic", handoff: "R-0001-critic-cr", needs: ["a", "b", "c"], reviews: ["a", "b", "c"] }),
      mkPkg("j", { role: "judge", handoff: "R-0001-judge", needs: ["cr"] }),
    ],
    time: {
      schema: "plan-time/v2", rootPlan: "PL-0001",
      baseline: {
        previousRoot: null, startedAt: at(0), startRefs: [authority], deadline: { at: at(100), authorityRefs: [authority] },
        minimum: { outcome: "usable release", criteriaRefs: [authority], authorityRefs: [authority] }, promises: [],
      },
    },
  };
  write("plans/PL-0001.md", plan);
  const base = commit();
  const est = (lo, hi) => ({ asOf: at(0), remaining: { lowSeconds: lo, highSeconds: hi }, availableAfter: { lowSeconds: 0, highSeconds: 0 }, basisRefs: [authority], assumptions: ["independent capacity available"], unknowns: [] });
  const observation = () => ({
    schema: "plan-forecast/v1", rootRef: ref("plans/PL-0001.md", base), planRef: ref("plans/PL-0001.md", base), parents: [], promisesAdded: [],
    outlook: {
      asOf: at(0), observation: { observedAt: at(0), recordedAt: at(0), evidenceRefs: [authority] }, basedOn: base, inputs: [authority], releasePackages: ["b", "c"],
      reserve: { remaining: { lowSeconds: 1, highSeconds: 2 }, covers: ["review"], basisRefs: [authority], assumptions: [] },
      checkpointAt: at(5), change: { reason: "initial outlook", authorityRefs: [authority], deferredPackages: [] }, outcome: { state: "active", evidenceRefs: [], deliveredAt: null },
    },
    estimates: { a: est(5, 6), b: est(2, 3), c: est(3, 4) },
  });
  const publish = o => { const bytes = JSON.stringify(o), path = `forecasts/FO-${sha256(bytes)}.json`; write(path, bytes); commit(); return path; };
  const completeA = (sec = 1) => {
    const record = "rounds/0001-actor-a.md";
    write(record, "# completed a");
    write("metrics/handoffs.jsonl", JSON.stringify(makeHandoff({ id: "R-0001-actor-a", time: at(sec), phase: "v1", round: 1, step: "actor-a", role: "actor", agent: { runner: "test" }, view: base, record, files: [record] })) + "\n");
    commit();
  };
  const refresh = (parents, sec) => {
    const o = observation();
    o.outlook.basedOn = git(repo, "rev-parse", "HEAD"); o.parents = parents.map(p => ref(p));
    o.outlook.asOf = o.outlook.observation.observedAt = o.outlook.observation.recordedAt = at(sec);
    o.outlook.checkpointAt = at(sec + 5);
    for (const e of Object.values(o.estimates)) e.asOf = at(sec);
    return publish(o);
  };
  return { repo, write, commit, ref, plan, base, authority, observation, publish, completeA, refresh };
}

test("legacy parse/validation and one-line time remain separate from readiness", t => {
  const f = fixture(t), state = snapshot(f.repo);
  assert.deepEqual([validatePlanTime(f.plan, state), validatePlan(f.plan, state), validatePlanTime({ id: "PL-0001" }, state)], [[], [], []]);
  assert.equal(projectPlanTime(state, { id: "PL-0001" }), null);
  assert.deepEqual(parsePlan(`# PL-0001\ntime: ${JSON.stringify(f.plan.time)}\n`).time, f.plan.time);
});

test("pinned DAG uses max for fork/join and signed overdue budget with strict equality", t => {
  const f = fixture(t); f.publish(f.observation());
  const q = snapshot(f.repo), h = loadForecastHistory(f.repo, q.revision, f.plan.id);
  assert.deepEqual(h.errors, []);
  const view = now => projectPlanTime(q, f.plan, { now: at(now), forecastHistory: h });
  assert.deepEqual([view(1).forecast.earliestAt, view(1).forecast.latestAt, view(5).forecast.stale, view(6).forecast.stale], [at(8), at(11), false, true]);
  assert.deepEqual([view(100).remainingSeconds, view(3700).remainingSeconds, view(-1).elapsedSeconds, view(-1).remainingSeconds], [0, -3600, null, null]);
});

test("later completion changes progress and staleness, never historical ETA", t => {
  const f = fixture(t); f.publish(f.observation()); f.completeA(6);
  const q = snapshot(f.repo), r = projectPlanTime(q, f.plan, { now: at(6) });
  assert.deepEqual([r.forecast.earliestAt, r.forecast.latestAt, r.progress.completedHandoffs.length], [at(8), at(11), 1]);
  assert.ok(r.forecast.staleReasons.includes("canonical progress changed"));
  const missing = projectPlanTime(q, f.plan, { now: at(6), historicalSnapshots: {} });
  assert.equal(missing.forecast.latestAt, null); assert.match(missing.forecast.unknowns.join(), /snapshot missing/);
});

test("concurrent full forecasts conflict; malformed newest and deleted history cannot fall back", t => {
  const f = fixture(t), path = f.publish(f.observation()), b = f.observation();
  b.outlook.change.reason = "concurrent"; f.publish(b);
  const r = projectPlanTime(snapshot(f.repo), f.plan, { now: at(1) });
  assert.deepEqual([r.history.length, r.forecast.latestAt], [2, null]); assert.match(r.findings.join(), /forecast-conflict/);
  rmSync(join(f.repo, path)); f.commit();
  let h = loadForecastHistory(f.repo, git(f.repo, "rev-parse", "HEAD"), f.plan.id);
  assert.match(h.errors.join(), /deleted/); assert.equal(h.observations.length, 2);
  f.write("forecasts/FO-nothex.json", "{}"); f.commit();
  h = loadForecastHistory(f.repo, git(f.repo, "rev-parse", "HEAD"), f.plan.id);
  assert.match(h.errors.join(), /digest/);
});

test("null upper and unknown start stay unknown; late cadence cannot erase history", t => {
  const f = fixture(t), a = f.observation(); a.estimates.a.remaining.highSeconds = null; f.publish(a);
  const r = projectPlanTime(snapshot(f.repo), f.plan, { now: at(10) });
  assert.deepEqual([r.forecast.latestAt, r.checkpoint.missed.length, r.checkpoint.missed[0].status, r.progress.releaseEvidence.length], [null, 1, "timing-unverified", 0]);
});

test("query commit ignores working tree and later unrelated commits", t => {
  const f = fixture(t), path = f.publish(f.observation()), pinned = git(f.repo, "rev-parse", "HEAD");
  f.write("docs/unrelated.md", "unrelated"); f.commit(); f.write(path, "{broken");
  const r = projectPlanTime(snapshot(f.repo), f.plan, { now: at(1) });
  assert.deepEqual([r.forecast.stale, r.forecast.latestAt, loadForecastHistory(f.repo, pinned, f.plan.id).observations.length, readFileSync(join(f.repo, path), "utf8")], [false, at(11), 1, "{broken"]);
});

test("wrong root on a successor observation remains a visible error, while budget remains signed", t => {
  const f = fixture(t), first = f.publish(f.observation()), o = f.observation();
  o.outlook.basedOn = git(f.repo, "rev-parse", "HEAD"); o.parents = [f.ref(first)]; o.rootRef = f.ref(first);
  f.publish(o);
  const r = projectPlanTime(snapshot(f.repo), f.plan, { now: at(101) });
  assert.deepEqual([r.forecast.latestAt, r.remainingSeconds, r.history.length], [null, -1, 2]);
});

test("malformed forecast object cannot throw or substitute older finite projection", t => {
  const f = fixture(t); f.publish(f.observation());
  const o = f.observation(); o.outlook = null; f.publish(o);
  const r = projectPlanTime(snapshot(f.repo), f.plan, { now: at(1) });
  assert.deepEqual([r.forecast.latestAt, r.remainingSeconds], [null, 99]);
});

test("generic capacity assumptions cannot bound an unresolved external hold", t => {
  const f = fixture(t), plan = structuredClone(f.plan);
  plan.id = "PL-0002"; plan.supersedes = f.plan.id; plan.time = { schema: "plan-time/v2", rootPlan: f.plan.id };
  plan.packages[1].hold = "external approval"; plan.packages[1].release = "unbounded external response";
  f.write("plans/PL-0002.md", plan); const basedOn = f.commit();
  const o = f.observation(); o.outlook.basedOn = basedOn; o.planRef = f.ref("plans/PL-0002.md"); f.publish(o);
  const r = projectPlanTime(snapshot(f.repo), plan, { now: at(1) });
  assert.equal(r.forecast.latestAt, null); assert.match(r.forecast.unknowns.join(), /unresolved hold/);
});

test("malformed optional time screens without obstructing ready or unrelated reconciliation", t => {
  const f = fixture(t);
  f.write("loop.json", { product: f.repo, records: f.repo, workDir: `${f.repo}-work`, phase: "v1", briefs: {}, agents: { actor: { runner: "t3" }, critic: { runner: "t3" }, judge: { runner: "t3" } } });
  const coverA = (round, task) => [
    { id: "cr", authority: ["D-0001"], goal: "cr", files: [], needs: ["a"], reviews: ["a"], role: "critic", handoff: `R-000${round}-critic-cr`, interface: "fixed", acceptance: "fixed", task },
    { id: "j", authority: ["D-0001"], goal: "j", files: [], needs: ["cr"], role: "judge", handoff: `R-000${round}-judge`, interface: "fixed", acceptance: "fixed", task },
  ];
  f.write("plans/PL-0002.md", { ...f.plan, id: "PL-0002", scope: "other", time: undefined, packages: [{ ...f.plan.packages[0], handoff: "R-0002-actor-a", task: import.meta.filename }, ...coverA(2, import.meta.filename)] });
  const fmtPkg = p => `## ${p.id}\n${Object.entries(p).filter(([k]) => k !== "id").map(([k, v]) => `${k}: ${Array.isArray(v) ? JSON.stringify(v) : v}`).join("\n")}`;
  for (const markdown of [true, false]) {
    const p = { ...f.plan, time: "{broken", packages: [{ ...f.plan.packages[0], task: import.meta.filename }, ...coverA(1, import.meta.filename)] };
    f.write("plans/PL-0001.md", markdown ? `# ${p.id}\nscope: ${p.scope}\nphase: ${p.phase}\ntime: {broken\n${p.packages.map(fmtPkg).join("\n")}\n` : JSON.stringify(p));
    f.commit();
    const state = snapshot(f.repo), parsed = loadPlan(state, p.id);
    assert.deepEqual(validatePlan(parsed, state), []);
    assert.match(validatePlanTime(parsed, state).join(), /invalid plan-time/);
    assert.equal(readyPlan(state, parsed, { host: { admits: true } }).packages[0].status, "ready");
    const rec = reconcilePlans(f.repo, state.revision, "v1", { live: false, host: { admits: true } });
    assert.deepEqual([rec.problem, rec.plans.length, rec.plans.every(x => x.result?.packages[0].status === "ready")], [null, 2, true]);
    assert.equal(projectPlanTime(state, parsed, { now: at(1) }).forecast.latestAt, null);
  }
});

test("omitted descendant time retains original budget and history across multiple successors", t => {
  const f = fixture(t); f.publish(f.observation());
  const next = { ...f.plan, id: "PL-0002", supersedes: f.plan.id, time: undefined }, last = { ...next, id: "PL-0003", supersedes: next.id };
  f.write("plans/PL-0002.md", next); f.write("plans/PL-0003.md", last); f.commit();
  const state = snapshot(f.repo), r = projectPlanTime(state, last, { now: at(101) });
  assert.match(validatePlanTime(last, state).join(), /lineage missing/); assert.deepEqual(validatePlan(last, state), []);
  assert.deepEqual([r.rootPlan, r.elapsedSeconds, r.remainingSeconds, r.deadline, r.history.length, r.checkpoint.missed.length, r.forecast.latestAt], [f.plan.id, 101, -1, at(100), 1, 1, null]);
  assert.match(r.findings.join(), /lineage missing/);
  f.write("plans/PL-0001.md", { ...f.plan, time: undefined }); f.commit();
  assert.equal(projectPlanTime(snapshot(f.repo), last, { now: at(101) }), null);
  assert.deepEqual(validatePlanTime(last, snapshot(f.repo)), []);
});

test("latest refresh detects progress then stall despite commit repinning", t => {
  const f = fixture(t), first = f.publish(f.observation()); f.completeA();
  const second = f.refresh([first], 2), third = f.refresh([second], 3);
  const state = snapshot(f.repo), history = loadForecastHistory(f.repo, state.revision, f.plan.id);
  assert.deepEqual(history.errors, []);
  const r = projectPlanTime(state, f.plan, { now: at(3), forecastHistory: history });
  assert.deepEqual([r.forecast.progressComparison[0].status, r.history[1].progressComparison[0].status], ["unchanged", "changed"]);
  assert.match(r.findings.join(), /unchanged-progress/); assert.ok(r.findings.some(v => v.includes(third)));
  const cuts = { ...history.snapshots }; delete cuts[history.observations[1].outlook.basedOn];
  const missing = projectPlanTime(state, f.plan, { now: at(3), forecastHistory: history, historicalSnapshots: cuts });
  assert.equal(missing.forecast.progressComparison[0].status, "unknown");
  assert.match(missing.findings.join(), /progress-comparison-unknown/);
  assert.ok(!missing.findings.some(v => v.startsWith("unchanged-progress") && v.includes(third)));
});

test("branch resolution retains per-parent progress instead of flattening history", t => {
  const f = fixture(t), first = f.publish(f.observation()); f.completeA();
  const concurrent = f.observation(); concurrent.outlook.change.reason = "concurrent at original cut";
  const branch = f.publish(concurrent), resolution = f.refresh([first, branch], 2); f.refresh([resolution], 3);
  const state = snapshot(f.repo), history = loadForecastHistory(f.repo, state.revision, f.plan.id);
  assert.deepEqual(history.errors, []);
  const r = projectPlanTime(state, f.plan, { now: at(3), forecastHistory: history });
  assert.deepEqual(r.history[2].progressComparison.map(c => c.status), ["changed", "changed"]);
  assert.equal(r.forecast.progressComparison[0].status, "unchanged");
});

test("R49-1 forecast arithmetic resolves same-plan handoff-ID needs equivalently without false foreign classification", t => {
  const fPkg = fixture(t), obsPkg = fPkg.observation(); obsPkg.estimates.b.assumptions = []; fPkg.publish(obsPkg);
  const rPkg = projectPlanTime(snapshot(fPkg.repo), fPkg.plan, { now: at(1) });
  const f = fixture(t), alt = structuredClone(f.plan);
  alt.id = "PL-0002"; alt.supersedes = f.plan.id; alt.time = { schema: "plan-time/v2", rootPlan: f.plan.id };
  for (const p of alt.packages) p.handoff = p.handoff.replace("R-0001-", "R-0002-");
  alt.packages[1].needs = ["R-0002-actor-a"]; alt.packages[3].needs = ["R-0002-actor-a", "R-0002-actor-b", "R-0002-actor-c"]; alt.packages[4].needs = ["R-0002-critic-cr"];
  f.write("plans/PL-0002.md", alt); const basedOn = f.commit();
  const obsHandoff = f.observation();
  obsHandoff.outlook.basedOn = basedOn; obsHandoff.planRef = f.ref("plans/PL-0002.md", basedOn);
  obsHandoff.estimates.b.assumptions = []; obsHandoff.outlook.releasePackages = ["R-0002-actor-b", "c"];
  f.publish(obsHandoff);
  const rHandoff = projectPlanTime(snapshot(f.repo), alt, { now: at(1) });
  assert.deepEqual([rPkg.forecast.earliestAt, rPkg.forecast.latestAt, rHandoff.forecast.earliestAt, rHandoff.forecast.latestAt, rHandoff.forecast.unknowns], [at(8), at(11), at(8), at(11), []]);
  assert.deepEqual(rHandoff.forecast.conditionalOn, rPkg.forecast.conditionalOn);
  assert.ok(!rHandoff.forecast.conditionalOn.some(c => /b: readiness/.test(c)));
});

test("single-pass loadForecastHistory handles intervening commits, add, modify, delete, and merge commits", t => {
  const f = fixture(t), mainBranch = git(f.repo, "rev-parse", "--abbrev-ref", "HEAD");
  for (let i = 0; i < 6; i++) { f.write(`docs/unrelated-${i}.md`, `note ${i}\n`); f.commit(); }
  const first = f.publish(f.observation()), baseBranch = git(f.repo, "rev-parse", "HEAD");
  git(f.repo, "checkout", "-qb", "branch-a", baseBranch);
  const oA = f.observation(); oA.outlook.basedOn = baseBranch; oA.parents = [f.ref(first)]; oA.outlook.change.reason = "branch-a";
  const pathA = f.publish(oA), tipA = git(f.repo, "rev-parse", "HEAD");
  git(f.repo, "checkout", "-q", mainBranch);
  for (let i = 0; i < 4; i++) { f.write(`docs/main-${i}.md`, `main ${i}\n`); f.commit(); }
  git(f.repo, "merge", "--no-ff", "-qm", "merge branch-a", tipA);
  const merged = git(f.repo, "rev-parse", "HEAD"), clean = loadForecastHistory(f.repo, merged, f.plan.id);
  assert.deepEqual([clean.errors, clean.observations.length, clean.observations.map(o => o.ref.path), clean.publicationRefs], [[], 2, [first, pathA], clean.observations.map(o => o.ref)]);
  const evilMerge = (branch, mutate, msg) => {
    git(f.repo, "checkout", "-qb", branch, merged); f.write(`docs/side-${branch}.md`, "side\n"); f.commit();
    const tip = git(f.repo, "rev-parse", "HEAD");
    git(f.repo, "checkout", "-q", mainBranch); git(f.repo, "reset", "--hard", merged);
    f.write(`docs/main-${branch}.md`, "after\n"); f.commit();
    git(f.repo, "merge", "--no-ff", "--no-commit", tip); mutate(); f.commit();
    return loadForecastHistory(f.repo, git(f.repo, "rev-parse", "HEAD"), f.plan.id);
  };
  assert.match(evilMerge("branch-b", () => rmSync(join(f.repo, pathA)), "del").errors.join("\n"), /deleted/);
  assert.match(evilMerge("branch-c", () => f.write(pathA, '{"tampered":true}\n'), "mod").errors.join("\n"), /modified/);
});

test("forecast bounds and release conditions use the exact basedOn records cut and asOf clock", t => {
  const f = fixture(t), product = initGitRepo({ README: "product" }, { t });
  const plan = { ...structuredClone(f.plan), id: "PL-0002", supersedes: f.plan.id, time: { schema: "plan-time/v2", rootPlan: f.plan.id } };
  plan.packages[1].release = "B-0001, " + at(10);
  f.write("owner/B-0001.md", "# B-0001\nphase: v1\n");
  f.write("plans/PL-0002.md", plan);
  const parent = f.commit();
  f.write("loop.json", { product, phase: "v1", authorityCut: { schema: "self-loop-authority/v1", product: git(product, "rev-parse", "HEAD"), records: parent } });
  const basedOn = f.commit(), o = f.observation();
  o.outlook.basedOn = basedOn;
  o.planRef = f.ref("plans/PL-0002.md");
  f.publish(o);
  const pinned = snapshot(f.repo);
  const query = cut => projectPlanTime(cut, plan, { now: at(1), clockMode: "simulation" });
  const old = query(pinned);
  assert.equal(old.forecast.latestAt, null);
  assert.match(old.forecast.unknowns.join(), /unresolved hold/);
  f.write("owner/answers.jsonl", JSON.stringify({ batch: "B-0001", time: at(2), words: "unverified" }) + "\n");
  f.write("owner/words.jsonl", JSON.stringify({ id: "W-1111111111", text: "Change the deadline" }) + "\n");
  f.write("plans/PL-0003.md", { ...plan, supersedes: plan.id, id: "PL-0003" });
  f.commit();
  const now = snapshot(f.repo);
  assert.ok(validatePlan(plan, now).some(e => e.includes("W-1111111111")));
  assert.deepEqual(validatePlan(plan, pinned), []);
  assert.deepEqual(query(pinned), old);
  assert.deepEqual(query(now).history, old.history);
  const release = (state, sec) => releaseOf(plan.packages[1].release, { state, now: Date.parse(at(sec)), batches: [{ id: "B-0001", answered: true }] });
  assert.deepEqual(release(pinned, 1).conditions.map(c => c.met), [false, false]);
  assert.deepEqual(release(now, 10).conditions.map(c => c.met), [false, true]);
});

test("distinct forecast cuts share original objects and retain their own root mutation boundary", t => {
  const f = fixture(t), product = initGitRepo({ README: "base" }, { t });
  let last = f.publish(f.observation());
  const policy = { product, phase: "v1", authorityCut: { schema: "self-loop-authority/v1", records: git(f.repo, "rev-parse", "HEAD"), product: git(product, "rev-parse", "HEAD") } };
  f.write("loop.json", policy);
  f.commit();
  for (let i = 1; i <= 12; ++i) last = f.refresh([last], i);
  f.write("plans/PL-0001.md", { ...f.plan, scope: "edited" });
  f.commit();
  f.write("plans/PL-0001.md", f.plan);
  f.commit();
  f.refresh([last], 13);
  rmSync(join(f.repo, "loop.json"));
  const revision = f.commit();
  const trace = join(mkTmp("history-", t), "trace.jsonl"), saved = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  let history;
  try { history = loadForecastHistory(f.repo, revision, f.plan.id); }
  finally {
    if (saved === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = saved;
  }
  assert.equal(history.observations.length, 14, history.errors.join());
  assert.deepEqual(history.observations.slice(0, -1).flatMap(o => o.errors), []);
  assert.match(history.observations.at(-1).errors.join(), /immutable root/);
  const calls = readFileSync(trace, "utf8").trim().split("\n").map(JSON.parse).filter(r => r.event === "start");
  const counts = ["log", "ls-tree", "merge-base"].map(cmd => calls.filter(row => row.argv.includes(cmd)).length);
  t.diagnostic(JSON.stringify({ counts, processes: calls.length }));
  assert.ok(counts[0] > 0 && counts[0] <= 4 && counts[1] <= 16 && counts[2] === 0);
});
