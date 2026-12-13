// P-0006, P-0014, P-0015, P-0019, D-0016, D-0018, D-0063, D-0064, F-0015, F-0017, F-0021
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { withVerifiedArchivedHistory } from "../lib/ci.mjs";
import { certifiedCriticOn, checkouts, integrationOf, recordedAfter } from "../lib/integration.mjs";
import { globOverlap } from "../lib/plan-globs.mjs";
import { executionInterval, firstPublication, measurePlan, renderMeasures } from "../lib/plan-measures.mjs";
import {
  admitAcrossPlans, buildSharedPlanContext, criticCausalBase, judgeCoverageProblems, judgeJoinProblems, judgeLineageProblems,
  packageOrder, parsePlan, planCallCommand, planPackageMap, plansFrom, readyPlan, reconcilePlans, RELEASE_IN_WORDS, releaseOf, snapshot, validatePlan,
} from "../lib/plan.mjs";
import { citedPredicates, cliClock, createPredicates, firstParentHistory, measuresLines, predicateContext, predicateReplay, queryClock, timeLines } from "../lib/predicate-replay.mjs";
import { pruneAndCompactRecords } from "../lib/records-prune.mjs";
import { recordsSnapshot } from "../lib/records-commit.mjs";
import { commitAll, git, initGitRepo, makeHandoff, repo, roomyStore, runNode, scripts, setup, sha256, temp, writeFiles } from "./helpers.mjs";

const HOST_OK = { admits: true, over: [] };
const DEFAULT_AGENTS = { actor: { runner: "paseo" }, critic: { runner: "paseo" }, judge: { runner: "paseo" } };
const pkg = (id, ch = {}) => ({ id, authority: ["D-0001"], goal: `Deliver ${id}`, files: [], interface: "fixed contract", needs: [], role: "actor", acceptance: "accept the contract", handoff: `R-0001-actor-${id}`, ...ch });
const covered = pkgs => {
  const actorIds = pkgs.filter(p => p.role === "actor").map(p => p.id);
  return [...pkgs, pkg("cr", { role: "critic", handoff: "R-0001-critic-cr", needs: actorIds, reviews: actorIds }), pkg("j", { role: "judge", handoff: "R-0001-judge", needs: ["cr"] })];
};
const plan = (packages, extra = {}) => ({ id: "PL-0001", scope: "v1/round-1", phase: "v1", packages, ...extra });
const withTasks = (pl, skip = new Set()) => { pl.packages.forEach(p => { if (!skip.has(p.id)) p.task = import.meta.filename; }); return pl; };
const state = (files = {}) => {
  const c = { "decisions/D-0001.md": "# D-0001\nby: owner\n", ...files };
  return { revision: "a".repeat(40), files: new Set(Object.keys(c)), read: p => c[p] ?? "", bytes: p => c[p] ?? null };
};
const ctxFor = (plans, { cfg = {}, handoffs = [], batches = [], prepared = [] } = {}) => ({
  cfg: { agents: DEFAULT_AGENTS, workDir: "/", configFile: "/loop.json", records: "/records", ...cfg }, handoffs, batches, plans, prepared,
});
const mdSec = (id, role, handoff, files = "", needs = "", extra = []) => [
  `## ${id}`, "authority: D-0001", `goal: Deliver ${id}`, `files: ${files}`, "interface: fixed contract", `needs: ${needs}`, `role: ${role}`, "acceptance: pass", `handoff: ${handoff}`, ...extra, "",
];
const mdPlan = (id, scope, phase, sections, header = []) => [`# ${id} Plan`, `scope: ${scope}`, `phase: ${phase}`, ...header, "", ...sections.flat()].join("\n");
const logGz = (start, end) => gzipSync([{ timestamp: start, type: "user", message: { content: "task" } }, { timestamp: end, type: "result", subtype: "success" }].map(r => JSON.stringify(r)).join("\n"));
const nextEnv = () => ({ ...process.env, SELF_LOOP_LOAD_DIR: temp("self-loop-load-"), SELF_LOOP_OWNER_STORE: roomyStore() });
const ho = (id, base, commit = base) => ({ id, phase: "v1", record: `rounds/${id.slice(2)}.md`, product: { base, commit } });
const readyById = (st, pl, opts) => Object.fromEntries(readyPlan(st, pl, { host: HOST_OK, ...opts }).packages.map(p => [p.id, p]));

async function setupPlans(planFiles, taskIds) {
  const s = await setup({}, { plans: false }), env = nextEnv();
  writeFiles(s.records, { "loop.json": JSON.stringify(s.cfg), "decisions/D-0001.md": "# D-0001\nby: owner\n", ...planFiles });
  writeFiles(s.cfg.workDir, Object.fromEntries(taskIds.map(id => [`tasks/${id}.md`, `features: F-0001\n${id}\n`])));
  commitAll(s.records, "plan");
  return { s, env, runNext: () => runNode("loop.mjs", ["next", "--config", join(s.records, "loop.json")], { env }) };
}

test("globOverlap, parsePlan, validatePlan, and executionInterval", () => {
  for (const [a, b, overlap] of [
    ["src/**/plan*.mjs", "src/planner.mjs", true], ["src/**/plan*.mjs", "src/new/planning-*.mjs", true],
    ["src/**/plan*.mjs", "src/**/cadence*.mjs", false], ["src/*/a.js", "src/a.js", false],
    ["src/{actor,critic}/[a-c]?.js", "src/actor/b1.js", true], ["src/{actor,critic}/[a-c]?.js", "src/actor/z1.js", false],
    ["src/[!a-c].js", "src/b.js", false], ["src/[!a-c].js", "src/z.js", true], ["docs/", "docs/**/readme.md", true], ["src/路径?.js", "src/路径甲.js", true],
  ]) assert.deepEqual([globOverlap(a, b), globOverlap(b, a)], [overlap, overlap], `${a} / ${b}`);

  const md = mdPlan("PL-0001", "v1/round-1", "v1", [mdSec("a", "actor", "R-0001-actor-a"), mdSec("cr", "critic", "R-0001-critic-cr", "", "a", ["reviews: a"]), mdSec("j", "judge", "R-0001-judge", "", "cr")]);
  assert.deepEqual([validatePlan(parsePlan(md), state()), validatePlan(parsePlan(JSON.stringify(plan(covered([pkg("a")])))), state()), validatePlan(plan(covered([pkg("a"), pkg("b", { needs: ["a", "D-0001"] })])), state())], [[], [], []]);
  for (const [bad, token] of [
    [plan(covered([pkg("a", { authority: [] })])), /authority/], [plan(covered([pkg("a", { needs: ["D-0099"] })])), /D-0099/],
    [plan(covered([pkg("a", { needs: ["b"] }), pkg("b", { needs: ["a"] })])), /cycle/],
    [plan(covered([pkg("a", { files: ["scripts/**/plan*.mjs"] }), pkg("b", { files: ["scripts/new/planning.mjs"] })])), /overlap/],
  ]) assert.match(validatePlan(bad, state()).join(), token);
  assert.deepEqual(validatePlan(plan(covered([pkg("a", { files: ["scripts/**/plan*.mjs"] }), pkg("b")])), state()), []);

  const old = plan(covered([pkg("a", { files: ["a.js", "b.js"], needs: ["D-0001"] })])), recs = state({ "plans/PL-0001.md": JSON.stringify(old) });
  assert.deepEqual(validatePlan({ ...old, id: "PL-0002", supersedes: old.id, packages: covered([pkg("a", { files: ["b.js", "a.js"], needs: ["D-0001"], settings: {} })]) }, recs), []);
  const changed = { ...old, id: "PL-0002", supersedes: old.id, packages: covered([pkg("a", { interface: "new contract" })]) };
  assert.match(validatePlan(changed, recs).join(), /new handoff/);
  changed.packages[0].handoff = "R-0001-actor-aa"; assert.deepEqual(validatePlan(changed, recs), []);

  const parsed = parsePlan(mdPlan("PL-0001", "v1/round-1", "v1", [
    mdSec("docs", "actor", "R-0001-actor-docs", "[A-Z]*.md, docs/"), mdSec("code", "actor", "R-0001-actor-code", '["scripts/**"]'),
    mdSec("cr", "critic", "R-0001-critic-cr", "test/a.test.mjs", "docs, code", ["reviews: docs, code"]), mdSec("j", "judge", "R-0001-judge", "", "cr"),
  ]));
  assert.deepEqual([parsed.packages.slice(0, 2).map(p => p.files), validatePlan(parsed, state())], [[["[A-Z]*.md", "docs/"], ["scripts/**"]], []]);
  parsed.packages[1].files = ["SKILL.md"]; assert.match(validatePlan(parsed, state()).join(), /overlap/);

  const h = { time: "2026-11-22T00:01:36Z", files: ["evidence/0001/actor-1.log.gz"], agent: { seconds: 30 } };
  const m = executionInterval(state({ [h.files[0]]: logGz("2026-11-22T00:00:13Z", "2026-11-22T00:00:43Z") }), h);
  assert.deepEqual([m.seconds, new Date(m.start).toISOString()], [30, "2026-11-22T00:00:13.000Z"]);
  const miss = executionInterval(state(), h);
  assert.deepEqual([miss.start, miss.seconds, miss.unknowns.length > 0], [null, 30, true]);
});

test("readyPlan writer isolation, CLI runners, judge merge holds, and loop.mjs next plan surfacing", async () => {
  const old = plan([pkg("a", { files: ["scripts/plan.mjs"] })]);
  const cur = withTasks({ ...old, id: "PL-0002", supersedes: old.id, packages: [pkg("a", { handoff: "R-0001-actor-aa", files: old.packages[0].files }), pkg("b")] });
  const repl = readyPlan(state(), cur, { context: ctxFor([old, cur], { prepared: [{ id: old.packages[0].handoff, role: "actor", phase: "v1", liveWorkspace: true, ws: "/work/a" }] }), host: HOST_OK });
  assert.deepEqual(repl.packages.map(p => p.status), ["waiting", "ready"]);
  assert.match(repl.packages[0].holds[0].release, /reconcile/); assert.match(repl.packages[1].command, /--prepare/);

  const mixed = withTasks(plan([pkg("a"), pkg("b", { role: "critic", handoff: "R-0001-critic-b" })]));
  const [actor, critic] = readyPlan(state(), mixed, { context: ctxFor([mixed], { cfg: { agents: { actor: { runner: "paseo" }, critic: { runner: "claude" } } } }), host: HOST_OK }).packages;
  assert.deepEqual([actor.status, critic.status], ["ready", "ready"]);
  assert.match(actor.command, /--plan PL-0001 --package a --task \S+ --prepare$/);
  assert.match(critic.command, /call\.mjs.* critic --round 1 --step critic-b --plan PL-0001 --package b --task \S+$/);
  assert.doesNotMatch(critic.command, /--prepare/);

  const jPlan = withTasks(plan([pkg("j", { role: "judge", handoff: "R-0001-judge" })])), sha = "c".repeat(40);
  const [merged] = readyPlan(state(), jPlan, { context: ctxFor([jPlan]), host: HOST_OK, base: sha }).packages;
  assert.equal(merged.status, "ready"); assert.match(merged.command, new RegExp(`--base ${sha} --plan PL-0001 --package j --task \\S+ --prepare$`));
  const [diverged] = readyPlan(state(), jPlan, { context: ctxFor([jPlan]), host: HOST_OK, base: null }).packages;
  assert.deepEqual([diverged.status, diverged.command, diverged.holds[0].kind], ["waiting", undefined, "merge"]);
  assert.match(diverged.holds[0].release, /diverged/);

  const { s, runNext } = await setupPlans({
    "plans/PL-0001.md": mdPlan("PL-0001", "S5/round-2", "S5", [
      mdSec("build", "actor", "R-0002-actor-a", "src/"), mdSec("cases", "critic", "R-0002-critic-b", "test/", "", ["reviews: build, follow"]),
      mdSec("follow", "actor", "R-0002-actor-c", "docs/notes.md", "build"), mdSec("verdict", "judge", "R-0002-judge", "", "cases, follow"),
    ]),
  }, ["R-0002-actor-a", "R-0002-critic-b", "R-0002-actor-c", "R-0002-judge"]);
  const out = runNext();
  assert.equal(out.status, 0, out.stderr);
  for (const re of [
    /plan PL-0001 \(S5\/round-2\): 2 ready, 2 waiting, 0 running, 0 done/,
    /--step actor-a --plan PL-0001 --package build/,
    /--step critic-b --plan PL-0001 --package cases/,
    /follow \(R-0002-actor-c\) waits:.*R-0002-actor-a/,
    /plan\.mjs ready --records \S+ --plan PL-0001/,
  ]) assert.match(out.stdout, re);
  assert.doesNotMatch(out.stdout, /plans\/PL-0001\.md \(undeclared\)/);

  writeFiles(s.records, { "plans/PL-0002.md": mdPlan("PL-0002", "S5/round-2", "S5", [mdSec("cases", "critic", "R-0002-critic-bb", "test/")], ["supersedes: PL-0001"]) });
  writeFiles(s.cfg.workDir, { "tasks/R-0002-critic-bb.md": "features: F-0001\nR-0002-critic-bb\n" });
  commitAll(s.records, "revise");
  const revised = runNext().stdout;
  assert.doesNotMatch(revised, /- plan PL-0001/); assert.match(revised, /plan PL-0002 \(S5\/round-2\): 1 ready, 0 waiting, 0 running, 0 done/);

  const s2 = await setup({ reviewer: [{ report: "Frame report." }] }, { recordFiles: { "decisions/D-0001.md": "# D-0001\n", "plans/PL-0001.md": mdPlan("PL-0001", "S5/round-2", "S5", [mdSec("build", "actor", "R-0002-actor-a", "src/")]) } });
  const r = s2.run("reviewer", { task: "Mode: FRAME. Read PL-0001.\nfeatures: none\n" });
  assert.deepEqual([r.code, existsSync(join(r.ws, "records", "plans", "PL-0001.md"))], [0, true]);
});

test("A3 holds, admitAcrossPlans, and measurePlan ownerWaiting + handoff-ID criticalPath", async () => {
  const at = Date.parse("2026-11-22T12:00:00Z");
  const current = withTasks(plan([
    pkg("ruled", { hold: "waits for the ruling", release: "D-0001" }), pkg("ruling", { hold: "waits for the ruling", release: "D-0099" }),
    pkg("words", { hold: "the owner asked to wait", release: "the owner says go" }), pkg("mixed", { hold: "the ruling and the owner", release: "D-0001, the owner says go" }),
    pkg("empty", { hold: "waiting for the frame judge", release: "" }), pkg("room", { release: "capacity" }),
    pkg("later", { release: "2026-11-23T00:00:00Z" }), pkg("past", { release: "2026-11-21T00:00:00Z, D-0001" }),
    pkg("cli", { role: "critic", handoff: "R-0001-critic-cli" }), pkg("untasked", { task: "/nowhere/R-0001-actor-untasked.md" }),
  ]), new Set(["untasked"]));
  const context = ctxFor([current], { cfg: { agents: { actor: { runner: "paseo" }, critic: { runner: "claude" } } } });
  const evalHost = host => readyPlan(state(), current, { context, host: { ...host, calls: [{ kind: "call", id: "R-0001-critic-cli", records: "/records", pid: 7 }] }, now: at });
  const res = evalHost(HOST_OK), rows = Object.fromEntries(res.packages.map(r => [r.id, r]));
  for (const [id, exp] of [
    ["ruled", ["ready", true, ""]], ["ruling", ["waiting", false, "hold"]], ["words", ["waiting", false, "hold"]],
    ["mixed", ["waiting", false, "hold"]], ["empty", ["ready", true, ""]], ["room", ["ready", true, ""]],
    ["later", ["waiting", false, "hold"]], ["past", ["ready", true, ""]], ["cli", ["running", false, ""]], ["untasked", ["waiting", true, "task"]],
  ]) assert.deepEqual([rows[id].status, rows[id].idle, rows[id].holds.map(h => h.kind).join()], exp, id);
  assert.deepEqual(rows.ruled.released, { hold: "waits for the ruling", release: "D-0001" });
  assert.deepEqual(rows.words.unchecked, { hold: "the owner asked to wait", release: "the owner says go", review: RELEASE_IN_WORDS });
  assert.deepEqual([rows.words.holds[0].computed, rows.mixed.unchecked.release, res.unchecked], [false, "D-0001, the owner says go", ["words", "mixed"]]);
  for (const id of ["ruled", "ruling", "empty", "room", "later", "past", "cli", "untasked"]) assert.equal(rows[id].unchecked, undefined, id);
  assert.ok(rows.empty.unheld?.why); assert.match(rows.cli.evidence[0].state, /lease/); assert.equal(rows.untasked.command, undefined);
  const full = Object.fromEntries(evalHost({ admits: false, over: ["load over the bound"] }).packages.map(r => [r.id, r]));
  assert.deepEqual([full.room.status, full.room.holds.map(h => h.kind).sort().join(), full.cli.status], ["waiting", "capacity,hold", "running"]);

  const { s, env, runNext } = await setupPlans({
    "plans/PL-0001.md": mdPlan("PL-0001", "S5/round-2", "S5", [
      mdSec("worded", "actor", "R-0002-actor-a", "src/a/", "", ["hold: owner wait", "release: owner says go"]),
      mdSec("ruled", "actor", "R-0002-actor-b", "src/b/", "", ["hold: ruling wait", "release: D-0099"]),
      mdSec("free", "actor", "R-0002-actor-c", "src/c/"),
      mdSec("cases", "critic", "R-0002-critic-d", "test/", "worded, ruled, free", ["reviews: worded, ruled, free"]),
      mdSec("verdict", "judge", "R-0002-judge", "", "cases"),
    ]),
  }, ["R-0002-actor-a", "R-0002-actor-b", "R-0002-actor-c", "R-0002-critic-d", "R-0002-judge"]);
  const next = runNext(), items = next.stdout.split("\n- ").slice(1).map(i => i.split("\n")), worded = items.find(l => /release in words/.test(l[0]));
  assert.equal(next.status, 0); assert.ok(worded);
  assert.match(worded[0], /worded \(PL-0001\)/); assert.doesNotMatch(worded[0], /\b(start|hold|idle|unstarted|dispatch)/i);
  assert.ok(worded[1].includes("R-0002-actor-a") && worded[1].includes("owner says go") && items.some(l => /free \(PL-0001\)/.test(l[0])));
  assert.ok(next.stdout.includes("R-0002-actor-b") && next.stdout.includes("D-0099") && next.stdout.includes("owner waiting n/a"));
  assert.doesNotMatch(next.stdout, /owner waiting 0 s \(plan/);
  assert.deepEqual(JSON.parse(runNode("plan.mjs", ["ready", "--records", s.records, "--plan", "PL-0001", "--json"], { env, cwd: s.records }).stdout).unchecked, ["worded"]);

  const round = withTasks(plan([pkg("code", { files: ["scripts/**"] }), pkg("notes", { files: ["docs/notes.md"] })]));
  const docs = withTasks(plan([pkg("guide", { files: ["docs/"], handoff: "R-0001-actor-guide" }), pkg("free", { files: ["assets/"], handoff: "R-0001-actor-free" })], { id: "PL-0002", scope: "v1/docs" }));
  const later = withTasks(plan([pkg("tests", { files: ["scripts/test/**"], handoff: "R-0001-actor-tests" })], { id: "PL-0003", scope: "v1/tests" }));
  const reconcile = (calls = []) => {
    const pls = [later, docs, round], es = pls.map(pl => ({ plan: pl, result: readyPlan(state(), pl, { context: ctxFor(pls), host: { ...HOST_OK, calls } }) }));
    admitAcrossPlans(es); return Object.fromEntries(es.flatMap(e => e.result.packages.map(r => [r.id, r])));
  };
  const aRows = reconcile();
  assert.deepEqual(Object.fromEntries(Object.entries(aRows).map(([id, r]) => [id, r.status])), { tests: "waiting", guide: "waiting", free: "ready", code: "ready", notes: "ready" });
  assert.deepEqual(aRows.guide.holds.map(h => [h.kind, h.target]), [["writer", "R-0001-actor-notes"]]);
  assert.ok(aRows.guide.holds[0].release.includes("R-0001-actor-notes") && aRows.guide.holds[0].release.includes("docs/notes.md"));
  assert.deepEqual([aRows.guide.command, aRows.guide.idle, aRows.tests.holds.map(h => h.target)], [undefined, false, ["R-0001-actor-code"]]);
  const running = reconcile([{ kind: "call", id: "R-0001-actor-guide", records: "/records", pid: 7 }]);
  assert.deepEqual([running.guide.status, running.notes.status, running.notes.holds.map(h => h.target), running.code.status], ["running", "waiting", ["R-0001-actor-guide"], "ready"]);

  const ts = iso => Date.parse(iso);
  const recs = state({
    "owner/B-0001.md": "# B-0001\n\nphase: v1\n", "owner/B-0002.md": "# B-0002\n\nphase: v1\n", "owner/B-0003.md": "# B-0003\n\nphase: v1\n",
    "owner/answers.jsonl": [{ batch: "B-0002", time: "2026-11-22T00:02:00Z", replacedBy: "B-0003" }, { batch: "B-0003", time: "2026-11-22T00:06:00Z", words: "yes" }].map(e => JSON.stringify(e)).join("\n") + "\n",
  });
  const sent = { "owner/B-0001.md": ts("2026-11-22T00:00:00Z"), "owner/B-0002.md": ts("2026-11-22T00:01:00Z"), "owner/B-0003.md": ts("2026-11-22T00:02:00Z"), "plans/PL-0001.md": ts("2026-11-21T00:00:00Z") };
  const measure = (pkgs, now) => measurePlan(recs, plan(pkgs), { published: p => sent[p] ?? null, now });
  const open = measure([pkg("a", { needs: ["B-0001"] })], ts("2026-11-22T00:10:00.700Z"));
  assert.deepEqual([open.ownerWaiting.seconds, open.ownerWaiting.intervals[0].open], [600, true]);
  assert.ok(renderMeasures(open).includes("B-0001") && renderMeasures(open).includes("600 s"));
  assert.equal(measure([pkg("a", { needs: ["B-0001"] })], ts("2026-11-22T00:20:00Z")).ownerWaiting.seconds, 1200);
  const replaced = measure([pkg("a", { needs: ["B-0002"] })], ts("2026-11-22T00:20:00Z"));
  assert.deepEqual([replaced.ownerWaiting.seconds, replaced.ownerWaiting.intervals[0].open], [300, false]);
  const none = measure([pkg("a")], ts("2026-11-22T00:20:00Z"));
  assert.deepEqual([none.ownerWaiting.seconds, none.ownerWaiting.intervals], [null, []]);
  assert.match(renderMeasures(none), /Owner waiting time: n\/a/); assert.doesNotMatch(renderMeasures(none), /Owner waiting time: 0 s/);

  const files = {}, sent2 = { "plans/PL-0001.md": ts("2026-11-24T09:00:00Z") }, handoffs = [];
  for (const [role, id, start, end, pub, seconds] of [
    ["critic", "R-0002-critic-init", "2026-11-24T09:00:10Z", "2026-11-24T09:00:15Z", "2026-11-24T09:00:20Z", 5],
    ["actor", "R-0002-actor-fix", "2026-11-24T09:00:30Z", "2026-11-24T09:00:40Z", "2026-11-24T09:00:45Z", 10],
    ["critic", "R-0002-critic-post", "2026-11-24T09:00:50Z", "2026-11-24T09:00:56Z", "2026-11-24T09:01:00Z", 6],
    ["judge", "R-0002-judge", "2026-11-24T09:01:10Z", "2026-11-24T09:01:21Z", "2026-11-24T09:01:25Z", 11],
  ]) {
    const rec = `rounds/${id.slice(2)}.md`, lg = `evidence/${id}.log.gz`;
    files[rec] = `# ${id}\n`; files[lg] = logGz(start, end); sent2[rec] = ts(pub);
    handoffs.push(makeHandoff({ id, time: pub, phase: "v1", round: 2, step: id.slice(7), role, agent: { runner: "paseo", seconds }, record: rec, files: [rec, lg] }));
  }
  files["metrics/handoffs.jsonl"] = handoffs.map(h => JSON.stringify(h)).join("\n") + "\n";
  const build = u => plan([
    pkg("critic-init", { role: "critic", handoff: "R-0002-critic-init", reviews: ["actor-fix"] }),
    pkg("actor-fix", { role: "actor", handoff: "R-0002-actor-fix", needs: [u ? "R-0002-critic-init" : "critic-init"] }),
    pkg("critic-post", { role: "critic", handoff: "R-0002-critic-post", needs: [u ? "R-0002-actor-fix" : "actor-fix"], reviews: ["actor-fix"] }),
    pkg("judge-final", { role: "judge", handoff: "R-0002-judge", needs: [u ? "R-0002-critic-post" : "critic-post"] }),
  ]);
  const byPkg = measurePlan(state(files), build(false), { published: p => sent2[p] ?? null, now: ts("2026-11-24T09:02:00Z") });
  const byH = measurePlan(state(files), build(true), { published: p => sent2[p] ?? null, now: ts("2026-11-24T09:02:00Z") });
  assert.deepEqual([byPkg.criticalPath.seconds, byH.criticalPath, byH.criticalPath.path], [32, byPkg.criticalPath, ["critic-init", "actor-fix", "critic-post", "judge-final"]]);
  assert.deepEqual([byH.idleDispatchable.intervals, byH.idleDispatchable.intervals.map(i => i.dependencyAvailableWindowSeconds), byH.execution], [byPkg.idleDispatchable.intervals, [10, 10, 5, 10], byPkg.execution]);
});

test("D-0063 sequential plan ownership, R50/R51 causal base, judge lineage/coverage, and critic-only plans", () => {
  const mkSeq = (useH, withPost = true) => withTasks(plan([
    pkg("critic-initial", { role: "critic", handoff: "R-0001-critic-init", files: ["acceptance/domain.test.mjs"], ...(useH ? {} : { reviews: ["actor-fix"] }) }),
    pkg("actor-fix", { role: "actor", handoff: "R-0001-actor-fix", files: ["src/a.js"], needs: [useH ? "R-0001-critic-init" : "critic-initial"] }),
    ...(withPost ? [pkg("critic-post", { role: "critic", handoff: "R-0001-critic-post", files: ["acceptance/domain.test.mjs"], needs: [useH ? "R-0001-actor-fix" : "actor-fix"], reviews: ["actor-fix"] })] : []),
    pkg("judge", { role: "judge", handoff: "R-0001-judge", needs: [withPost ? (useH ? "R-0001-critic-post" : "critic-post") : "R-0001-actor-fix"] }),
  ]));
  const seq = mkSeq(false), byH = mkSeq(true);
  assert.deepEqual([validatePlan(seq, state()), validatePlan(byH, state()), validatePlan(mkSeq(true, false), state())], [[], [], []]);
  const ordSeq = packageOrder(seq), mapByH = planPackageMap(byH), ordByH = packageOrder(byH);
  assert.deepEqual(
    [ordSeq.reaches("critic-initial", "critic-post"), ordSeq.ordered("critic-initial", "critic-post"),
      mapByH.get("R-0001-critic-init")?.id, mapByH.get("actor-fix")?.handoff,
      ordByH.ordered("critic-initial", "critic-post"), ordByH.reaches("R-0001-critic-init", "R-0001-judge")],
    [true, true, "critic-initial", "R-0001-actor-fix", true, true],
  );
  for (const [bad, token] of [
    [plan([
      pkg("c0", { role: "critic", handoff: "R-0001-critic-init", files: ["acceptance/domain.test.mjs"], needs: ["R-0001-critic-missing"] }),
      pkg("a", { files: ["src/a.js"], needs: ["c0"] }), pkg("j", { role: "judge", handoff: "R-0001-judge", needs: ["a"] }),
    ]), /R-0001-critic-missing/],
    [plan(covered([pkg("a", { files: ["src/a.js"], needs: ["R-0001-actor-b"] }), pkg("b", { files: ["src/b.js"], needs: ["R-0001-actor-a"] })])), /cycle/],
    [plan([
      pkg("aa", { files: ["src/a0.js"] }), pkg("ab", { files: ["src/a1.js"], needs: ["aa"] }),
      pkg("ca", { role: "critic", handoff: "R-0001-critic-a", files: ["acceptance/domain.test.mjs"], needs: ["ab"], reviews: ["aa", "ab"] }),
      pkg("ba", { files: ["src/b0.js"] }),
      pkg("cb", { role: "critic", handoff: "R-0001-critic-b", files: ["acceptance/domain.test.mjs"], needs: ["ba"], reviews: ["ba"] }),
      pkg("j", { role: "judge", handoff: "R-0001-judge", needs: ["ca", "cb"] }),
    ]), /overlap/],
  ]) assert.match(validatePlan(bad, state()).join("\n"), token);

  const r0 = readyById(state(), byH, { context: ctxFor([byH]) });
  assert.deepEqual([r0["critic-initial"].status, r0["actor-fix"].status], ["ready", "waiting"]);
  assert.ok(r0["actor-fix"].holds.some(h => h.kind === "package" && h.target === "critic-initial" && h.release.includes("R-0001-critic-init")));
  const r1 = readyById(state({ "rounds/0001-critic-init.md": "# c\n" }), byH, { context: ctxFor([byH], { handoffs: [{ id: "R-0001-critic-init", phase: "v1", record: "rounds/0001-critic-init.md" }] }) });
  assert.deepEqual([r1["actor-fix"].status, r1["critic-post"].status], ["ready", "waiting"]);
  const livePost = readyById(state(), seq, { context: ctxFor([seq], { prepared: [{ id: "R-0001-critic-init", role: "critic", phase: "v1", liveWorkspace: true, ws: "/work/c0", dispatch: { files: ["acceptance/domain.test.mjs"] } }] }) })["critic-post"];
  assert.equal(livePost.status, "waiting");
  assert.ok(livePost.holds.some(h => h.kind === "package" && h.target === "actor-fix") && livePost.holds.some(h => h.kind === "writer" && h.target === "R-0001-critic-init"));

  const r = repo({ "src/a.js": "export const a = 1;\n", "src/b.js": "export const b = 1;\n", "README.md": "# r\n" }), olderSha = git(r, "rev-parse", "HEAD");
  const commitOn = (parent, file, body, msg) => { git(r, "checkout", "-q", "--detach", parent); writeFiles(r, { [file]: body }); return commitAll(r, msg); };
  const docSha = commitOn(olderSha, "README.md", "# doc\n", "doc"), shaA = commitOn(olderSha, "src/a.js", "export const a = 2;\n", "a"), shaB = commitOn(olderSha, "src/b.js", "export const b = 2;\n", "b");
  git(r, "checkout", "-q", "--detach", shaA); git(r, "merge", "-q", "--no-edit", shaB);
  const mergeSha = git(r, "rev-parse", "HEAD");
  const pl = withTasks(plan([
    pkg("c0", { role: "critic", handoff: "R-0001-critic-init" }), pkg("a1", { handoff: "R-0001-actor-a", needs: ["c0"] }), pkg("a2", { handoff: "R-0001-actor-b", needs: ["c0"] }),
    pkg("c1", { role: "critic", handoff: "R-0001-critic-one", needs: ["a1"] }), pkg("cj", { role: "critic", handoff: "R-0001-critic-join", needs: ["a1", "a2"] }), pkg("j", { role: "judge", handoff: "R-0001-judge", needs: ["cj"] }),
  ]));
  const hs = [ho("R-0001-critic-init", olderSha), ho("R-0001-actor-a", olderSha, shaA), ho("R-0001-actor-b", olderSha, shaB)];
  assert.deepEqual(criticCausalBase(pl, pl.packages[0], { repo: r, handoffs: hs, base: docSha }), { ok: true, base: docSha, pinned: false, missing: [] });
  const pinOne = criticCausalBase(pl, pl.packages[3], { repo: r, handoffs: hs, base: docSha });
  assert.deepEqual([pinOne.ok, pinOne.base, pinOne.pinned, pinOne.missing.length, pinOne.detail.includes(shaA.slice(0, 12))], [true, shaA, true, 1, true]);
  const div = criticCausalBase(pl, pl.packages[4], { repo: r, handoffs: hs, base: null });
  assert.deepEqual([div.ok, div.base, div.pinned, div.missing.length], [false, null, false, 2]); assert.match(div.release, /dispatch\.mjs integrate --plan PL-0001 --apply/);

  const files = Object.fromEntries(hs.map(h => [h.record, `# ${h.id}\n`])), ctx = ctxFor([pl], { cfg: { product: r }, handoffs: hs });
  const held = readyById(state(files), pl, { context: ctx, base: null });
  assert.match(held.c1.command, new RegExp(`--base ${shaA}`));
  assert.deepEqual([held.cj.status, held.cj.command, held.cj.holds[0].kind], ["waiting", undefined, "merge"]);
  assert.match(readyById(state(files), pl, { context: ctx, base: mergeSha }).cj.command, new RegExp(`--base ${mergeSha}`));

  const noDiff = withTasks(plan([pkg("a1", { handoff: "R-0002-actor-fix" }), pkg("cp", { role: "critic", handoff: "R-0002-critic-post", needs: ["a1"] }), pkg("j", { role: "judge", handoff: "R-0002-judge", needs: ["cp"] })]));
  const hsND = [ho("R-0002-actor-fix", docSha), ho("R-0002-critic-post", docSha)];
  assert.deepEqual(judgeLineageProblems(noDiff, { repo: r, handoffs: hsND, base: olderSha }).map(p => [p.kind, p.id, p.sha]), [["merge", "a1", docSha]]);
  assert.deepEqual([judgeLineageProblems(noDiff, { repo: r, handoffs: hsND, base: docSha }), judgeLineageProblems(noDiff, { repo: r, handoffs: [hsND[0], ho("R-0002-critic-post", olderSha)], base: docSha }).map(p => [p.kind, p.id])], [[], [["lineage", "cp"]]]);
  const ndSt = state(Object.fromEntries(hsND.map(h => [h.record, `# ${h.id}\n`]))), ndCtx = ctxFor([noDiff], { cfg: { product: r }, handoffs: hsND });
  assert.deepEqual([readyById(ndSt, noDiff, { context: ndCtx, base: olderSha }).j.status, readyById(ndSt, noDiff, { context: ndCtx, base: docSha }).j.status], ["waiting", "ready"]);

  const ac = plan([pkg("a1", { handoff: "R-0001-actor-a", files: ["src/a.js"] }), pkg("c1", { role: "critic", handoff: "R-0001-critic-post", files: ["test/a.test.js"], needs: ["a1"], reviews: ["a1"] })]);
  assert.deepEqual(validatePlan(ac, state()), []);
  assert.match(validatePlan(plan([pkg("a1", { handoff: "R-0001-actor-a", files: ["src/a.js"] })]), state()).join("\n"), /critic coverage/);
  const withJ = withTasks(plan([...ac.packages, pkg("jf", { role: "judge", handoff: "R-0001-judge-frame", needs: ["a1"] }), pkg("j", { role: "judge", handoff: "R-0001-judge", needs: ["a1"] })]));
  const actorH = ho("R-0001-actor-a", olderSha), criticH = ho("R-0001-critic-post", olderSha), pCtx = ctxFor([withJ], { cfg: { product: r }, handoffs: [actorH] }), pSt = state({ [actorH.record]: "# a\n" });
  const pR = readyById(pSt, withJ, { context: pCtx, base: olderSha });
  assert.deepEqual([pR.jf.status, pR.c1.status, pR.c1.command, pR.j.status, pR.j.idle, pR.j.command], ["ready", "ready", planCallCommand(pCtx.cfg, "PL-0001", withJ.packages[1], { base: olderSha }), "waiting", false, undefined]);
  assert.ok(pR.j.holds.some(h => h.kind === "critic" && h.release.includes("R-0001-critic-post")));
  assert.deepEqual([judgeCoverageProblems(withJ, { handoffs: [actorH] }).map(p => [p.kind, p.handoff]), judgeJoinProblems(withJ, { repo: r, handoffs: [actorH, criticH], base: olderSha })], [[["critic", "R-0001-critic-post"]], []]);
  const jR = readyById(state({ [actorH.record]: "# a\n", [criticH.record]: "# c\n" }), withJ, { context: ctxFor([withJ], { cfg: { product: r }, handoffs: [actorH, criticH] }), base: olderSha }).j;
  assert.deepEqual([jR.status, jR.command], ["ready", planCallCommand(pCtx.cfg, "PL-0001", withJ.packages[3], { base: olderSha })]);
  const uncov = withTasks(plan([pkg("a1", { handoff: "R-0001-actor-a", files: ["src/a.js"] }), pkg("j", { role: "judge", handoff: "R-0001-judge", needs: ["a1"] })]));
  const covH = readyById(pSt, uncov, { context: { ...pCtx, plans: [uncov] }, base: olderSha }).j;
  assert.deepEqual([covH.status, covH.idle, covH.holds[0].kind, readyById(pSt, uncov, { context: { ...pCtx, plans: [uncov] }, base: olderSha, window: { mode: "slack" } }).j.status], ["waiting", false, "coverage", "ready"]);
});

test("F-0015 & F-0017: shared plan context, reconcilePlans acyclic leaves, and single-pass firstPublication cache", async () => {
  const names = ["fast", "mismatch", "legacy", "huge", "hugetail"], pl = withTasks(plan(names.map(n => pkg(n, { handoff: `R-0008-actor-${n}`, files: [`src/${n}.js`] })))), pad = "x".repeat(1_200_000);
  const recState = state({
    "evidence/0008/actor-fast-1-audit.json": JSON.stringify({ id: "R-0008-actor-fast", nonce: "n-fast", agent: { session: "s-fast" } }),
    "evidence/0008/actor-fast-1.log.gz": Buffer.from("not-gzip-proves-zero-gunzip"),
    "evidence/0008/actor-mismatch-1-audit.json": JSON.stringify({ id: "R-0008-actor-mismatch", nonce: "n-old", agent: { session: "s-m" } }),
    "evidence/0008/actor-mismatch-1.log.gz": gzipSync("prompt n-new\n"),
    "evidence/0008/actor-legacy-1-audit.json": JSON.stringify({ id: "R-0008-actor-legacy", agent: { session: "s-leg" } }),
    "evidence/0008/actor-legacy-1.log.gz": gzipSync("prompt n-legacy\n"),
    "evidence/0008/actor-huge-1-audit.json": Buffer.from(JSON.stringify({ id: "R-0008-actor-huge", nonce: "n-huge", agent: { session: "s-huge" }, flags: [{ pad }] })),
    "evidence/0008/actor-hugetail-1-audit.json": Buffer.from(JSON.stringify({ flags: [{ pad }], id: "R-0008-actor-hugetail", nonce: "n-tail", agent: { session: "s-tail" } })),
    "evidence/0009/actor-fast-1-audit.json": JSON.stringify({ id: "R-0009-actor-fast", nonce: "other", agent: { session: "s-other" } }),
  });
  const shared = buildSharedPlanContext(recState, ctxFor([pl]).cfg, { live: false, plans: [pl] });
  assert.deepEqual([shared.auditFilesByStep.get("0008/actor-fast"), shared.auditFilesByStep.get("0009/actor-fast")], [["evidence/0008/actor-fast-1-audit.json"], ["evidence/0009/actor-fast-1-audit.json"]]);
  const prepared = [["fast", 8, "actor-fast", "n-fast"], ["mismatch", 8, "actor-mismatch", "n-new"], ["legacy", null, null, "n-legacy"], ["huge", 8, "actor-huge", "n-huge"], ["hugetail", 8, "actor-hugetail", "n-tail"]]
    .map(([n, round, step, nonce]) => ({ id: `R-0008-actor-${n}`, ...(round ? { round, step } : {}), phase: "v1", liveWorkspace: false, ws: `/w/${n}`, nonce }));
  const byId = Object.fromEntries(readyPlan(recState, pl, { context: { ...shared, prepared }, host: HOST_OK }).packages.map(r => [r.id, r]));
  assert.deepEqual([names.map(n => byId[n].status), byId.mismatch.holds[0].kind], [["ready", "waiting", "ready", "ready", "ready"], "attempt"]);

  const { s } = await setupPlans({
    "plans/PL-0001.md": mdPlan("PL-0001", "S5/one", "S5", [mdSec("a", "actor", "R-0002-actor-a", "src/a/"), mdSec("ca", "critic", "R-0002-critic-a", "test/a/", "a", ["reviews: a"])]),
    "plans/PL-0002.md": mdPlan("PL-0002", "S5/two", "S5", [mdSec("b", "actor", "R-0002-actor-b", "src/b/"), mdSec("cb", "critic", "R-0002-critic-b", "test/b/", "b", ["reviews: b"])]),
  }, ["R-0002-actor-a", "R-0002-critic-a", "R-0002-actor-b", "R-0002-critic-b"]);
  const rec = reconcilePlans(s.records, "HEAD", "S5", { host: { ...HOST_OK, calls: [] }, live: true });
  assert.deepEqual([rec.problem, rec.plans.length, rec.plans.map(p => p.result.ready)], [null, 2, [["a"], ["b"]]]);
  for (const fn of [queryClock, cliClock, timeLines, measuresLines, createPredicates, predicateContext, firstParentHistory, predicateReplay, recordedAfter, checkouts, integrationOf, certifiedCriticOn]) assert.equal(typeof fn, "function");
  assert.deepEqual([citedPredicates("carried-by: open-words and stall"), cliClock({}).clockMode, timeLines(null)], [["stall", "open-words"], "live", []]);
  for (const rel of ["lib/predicate-replay.mjs", "lib/integration.mjs"]) assert.doesNotMatch(readFileSync(join(scripts, rel), "utf8"), /from\s+["'][^"']*loop\.mjs["']/);

  const r = repo({}), commitAt = (iso, msg, f = {}) => { writeFiles(r, f); return commitAll(r, msg, { GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso }); };
  const [t1, t2, t3, t4, t5] = ["2026-11-20T10:00:00Z", "2026-11-21T11:30:00Z", "2026-11-22T12:45:00Z", "2026-11-23T14:15:00Z", "2026-11-24T15:00:00Z"];
  commitAt(t1, "c1", { "plans/PL-0001.md": "# p\n", "owner/B-0001.md": "# b\n", "rounds/0001-actor-a.md": "# a\n" });
  commitAt(t2, "c2", { "rounds/0001-actor-b.md": "# b\n", "rounds/0001-critic.md": "# c\n", "rounds/0001-readded.md": "# r\n" });
  git(r, "rm", "-q", "rounds/0001-readded.md");
  commitAt(t3, "c3", { "plans/PL-0001.md": "# updated\n", "rounds/0002-actor.md": "# a2\n" });
  const rev = commitAt(t4, "c4", { "rounds/0001-readded.md": "# v2\n" });
  const prevPath = process.env.PATH ?? "", realGit = prevPath.split(":").map(d => join(d, "git")).find(p => existsSync(p));
  const bin = temp("self-loop-gitwrap-"), logFile = join(bin, "git-log-calls.txt"), wrapper = join(bin, "git");
  writeFileSync(wrapper, `#!/bin/sh\nfor arg in "$@"; do if [ "$arg" = "log" ]; then printf 'log\\n' >> ${JSON.stringify(logFile)}; break; fi; done\nexec ${JSON.stringify(realGit)} "$@"\n`);
  chmodSync(wrapper, 0o755);
  try {
    process.env.PATH = `${bin}:${prevPath}`;
    const wantTimes = [
      ["plans/PL-0001.md", Date.parse(t1)], ["owner/B-0001.md", Date.parse(t1)], ["rounds/0001-actor-a.md", Date.parse(t1)],
      ["rounds/0001-actor-b.md", Date.parse(t2)], ["rounds/0001-critic.md", Date.parse(t2)], ["rounds/0002-actor.md", Date.parse(t3)],
      ["rounds/0001-readded.md", null], ["rounds/9999-missing.md", null],
    ];
    for (const [p, exp] of wantTimes) {
      assert.equal(firstPublication({ records: r, revision: rev }, p), exp, p);
    }
  } finally { process.env.PATH = prevPath; }
  assert.equal(readFileSync(logFile, "utf8").split("\n").filter(Boolean).length, 1);
  commitAt(t5, "c5", { "rounds/0003-late.md": "# late\n" });
  assert.equal(firstPublication({ records: r, revision: "HEAD" }, "rounds/0003-late.md"), Date.parse(t5));
});

test("F-0021 R64-2: validatePlan, decisionAuthorityProblem, supersedes, releaseOf, and reconcilePlans resolve verified archived history while keeping plansFrom live-only", async () => {
  const { s } = await setupPlans({
    "decisions/D-0015.md": "# D-0015\nby: lead (R-0001-reviewer-diagnosis, proposals 1-2)\n",
    "rounds/0001-reviewer-diagnosis.md": "# R-0001-reviewer-diagnosis\n",
    "rounds/0002-judge-frame.md": "# R-0002-judge-frame\n",
    "plans/PL-0001.md": mdPlan("PL-0001", "S5/old", "S5", [mdSec("a", "critic", "R-0001-critic-a")]),
    "plans/PL-0002.md": mdPlan("PL-0002", "S5/old", "S5", [[
      "## b", "authority: D-0015, R-0002-judge-frame", "goal: Deliver b", "files: ", "interface: fixed contract",
      "needs: ", "role: critic", "acceptance: pass", "handoff: R-0008-critic-b", "",
    ]], ["supersedes: PL-0001"]),
  }, ["R-0008-critic-b"]);
  const loopCfg = { ...s.cfg, ssot: { retainedDesigns: [] } };
  const hRows = [
    makeHandoff({ id: "R-0001-reviewer-diagnosis", phase: "S5", round: 1, step: "reviewer-diagnosis", role: "reviewer", record: "rounds/0001-reviewer-diagnosis.md", files: ["rounds/0001-reviewer-diagnosis.md"] }),
    makeHandoff({ id: "R-0002-judge-frame", phase: "S5", round: 2, step: "judge-frame", role: "judge", record: "rounds/0002-judge-frame.md", files: ["rounds/0002-judge-frame.md"] }),
  ];
  const extraFiles = { "loop.json": JSON.stringify(loopCfg, null, 2) + "\n", "metrics/blueprint.jsonl": JSON.stringify({ feature: "F-0001", phase: "S5", status: "done", time: "2026-11-24T00:00:00Z", by: "lead", note: "done", evidence: {} }) + "\n" };
  for (let round = 3; round <= 8; round++) {
    const rec = `rounds/000${round}-reviewer.md`;
    extraFiles[rec] = `# R-000${round}-reviewer\n`;
    hRows.push(makeHandoff({ id: `R-000${round}-reviewer`, phase: "S5", round, step: "reviewer", role: "reviewer", record: rec, files: [rec] }));
  }
  extraFiles["metrics/handoffs.jsonl"] = hRows.map(h => JSON.stringify(h)).join("\n") + "\n";
  writeFiles(s.records, extraFiles);
  commitAll(s.records, "seed archived history");

  const pruned = pruneAndCompactRecords(s.records, { retainRounds: 2, apply: true });
  assert.equal(pruned.tombstonePath, "prune/PR-0001.md");
  for (const archived of ["rounds/0001-reviewer-diagnosis.md", "rounds/0002-judge-frame.md", "plans/PL-0001.md"])
    assert.equal(existsSync(join(s.records, archived)), false, archived);

  const st = snapshot(s.records, "HEAD");
  assert.deepEqual(plansFrom(st).map(p => p.id), ["PL-0002"]);
  const h1 = withVerifiedArchivedHistory(s.records, st), h2 = withVerifiedArchivedHistory(s.records, st);
  assert.equal(h1, h2);
  assert.equal(withVerifiedArchivedHistory(s.records, h1), h1);
  assert.ok(Buffer.isBuffer(h1.bytes("plans/PL-0001.md")));
  assert.equal(h1.bytes("plans/PL-0001.md").toString("utf8"), h1.read("plans/PL-0001.md"));

  const pl2 = parsePlan(st.read("plans/PL-0002.md"));
  assert.deepEqual(validatePlan(pl2, st), []);
  assert.equal(releaseOf("R-0001-reviewer-diagnosis", { state: st, batches: [], host: HOST_OK }).met, true);
  const recOk = reconcilePlans(s.records, "HEAD", "S5", { host: { ...HOST_OK, calls: [] }, live: false });
  assert.deepEqual([recOk.problem, recOk.plans.map(p => p.plan.id), recOk.plans[0].errors], [null, ["PL-0002"], undefined]);

  const goodPr = readFileSync(join(s.records, "prune/PR-0001.md"), "utf8");
  const badPr = goodPr.replace(/(\| `rounds` \| prune-tree \| `)[0-9a-f]{40}(`)/, `$1${"0".repeat(40)}$2`);
  assert.notEqual(badPr, goodPr);
  writeFiles(s.records, { "prune/PR-0001.md": badPr });
  commitAll(s.records, "tamper PR-0001");
  const badSt = snapshot(s.records, "HEAD");
  const errs = validatePlan(pl2, badSt);
  assert.ok(errs.some(e => e.includes("D-0015")) && errs.some(e => e.includes("R-0002-judge-frame")) && errs.some(e => e.includes("PL-0001")), errs.join("\n"));
  assert.equal(releaseOf("R-0001-reviewer-diagnosis", { state: badSt, batches: [], host: HOST_OK }).met, false);
});

test("F-0022: unified recordsSnapshot batches lazy/eager reads, supports tree SHAs, and preserves Set/Map parity", () => {
  const r = repo("snap-");
  writeFiles(r, { "decisions/D-0001.md": "# D-0001\n", "evidence/0001/a.json": '{"ok":true}\n', "misc/bin.dat": Buffer.from([0, 1, 2, 3]) });
  commitAll(r, "seed");
  const head = git(r, "rev-parse", "HEAD"), tree = git(r, "rev-parse", "HEAD^{tree}");
  const snap = recordsSnapshot(r, "HEAD", { filter: p => p.startsWith("decisions/") });
  assert.deepEqual([snap.head, snap.revision, snap.files instanceof Set, snap.shas instanceof Map], [head, head, true, true]);
  assert.equal(snap.read("decisions/D-0001.md"), "# D-0001\n");
  assert.equal(snap.read("evidence/0001/a.json"), '{"ok":true}\n');
  assert.deepEqual(snap.bytes("misc/bin.dat"), Buffer.from([0, 1, 2, 3]));
  assert.deepEqual([snap.bytes("missing.md"), snap.read("missing.md")], [null, ""]);
  const treeSnap = recordsSnapshot(r, tree);
  assert.deepEqual([treeSnap.head, treeSnap.read("decisions/D-0001.md")], [tree, "# D-0001\n"]);
  assert.throws(() => recordsSnapshot(r, tree, { commit: true }));
  const entrySnap = recordsSnapshot(r, null, { entries: [{ path: "decisions/D-0001.md", sha: snap.shas.get("decisions/D-0001.md") }] });
  assert.deepEqual([entrySnap.head, [...entrySnap.files], entrySnap.read("decisions/D-0001.md")], [null, ["decisions/D-0001.md"], "# D-0001\n"]);
});

test("verified batch completion releases the dependency and stops owner waiting only at the last required item", t => {
  const product = initGitRepo({ README: "product" }, { t }), phase = "v1";
  const file = "evidence/0001/reviewer-frame-1/out/decisions.json";
  const body = JSON.stringify({ questions: ["Start?", "Publish?"].map(question => ({ question, options: ["yes", "no"], recommendation: "yes" })) });
  const records = initGitRepo({ "loop.json": { phase, product } }, { t });
  const h = makeHandoff({ role: "reviewer", step: "reviewer-frame", view: snapshot(records).head, exit: 0,
    artifacts: [{ path: file, sha256: sha256(body), schema: "self-loop-decisions/v1" }] });
  h.files.push(file);
  const save = data => { writeFiles(records, data); return commitAll(records); };
  const previous = save({ [file]: body, [h.record]: "# " + h.id, "metrics/handoffs.jsonl": JSON.stringify(h) + "\n" });
  save({ "loop.json": { phase, product, authorityCut: { schema: "self-loop-authority/v1", records: previous, product: git(product, "rev-parse", "HEAD") } } });
  function run(verb, ...args) {
    const r = runNode("decisions.mjs", [verb, "--records", records, ...args]);
    assert.equal(r.status, 0, r.stderr);
    commitAll(records);
    return r.stdout;
  }
  run("send", "--from", h.id, "--phase", phase, "--file", join(records, file));
  const batch = "B-0001", pl = withTasks(plan([pkg("work", { needs: [batch], release: batch })]));
  const answer = n => {
    const id = "W-000000000" + n, text = batch + ": " + n + ". yes", time = "2030-01-01T00:00:00Z";
    const row = { id, text, time, source: "claude", session: "human", sha256: sha256(text) };
    save({ "owner/words.jsonl": snapshot(records).read("owner/words.jsonl") + JSON.stringify(row) + "\n" });
    return JSON.parse(run("answer", "--batch", batch, "--word", id));
  };
  answer(1);
  const partial = snapshot(records);
  const ready = s => readyPlan(s, pl, { context: ctxFor([pl]), host: HOST_OK });
  assert.equal(ready(partial).packages[0].holds.some(h => h.kind === "batch"), true);
  assert.equal(measurePlan(partial, pl).ownerWaiting.intervals[0].open, true);
  const last = answer(2), complete = snapshot(records);
  assert.deepEqual(ready(complete).ready, ["work"]);
  assert.equal(measurePlan(complete, pl).ownerWaiting.intervals[0].to, new Date(last.time).toISOString());
  assert.equal(releaseOf(batch, { state: complete }).met, true);
  assert.equal(releaseOf(batch, { state: partial }).met, false);
});
