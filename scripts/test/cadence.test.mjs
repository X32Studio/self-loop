// D-0032, design/generative-engine-b.md#tests
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { UsageError } from "../lib/args.mjs";
import { advancingAction, cadenceLines, cadenceOf, cadenceState, CADENCE_DEFAULTS, dueReason, isReadOnlyTreeStep, outerLoopState, PLAN_STEP } from "../lib/cadence.mjs";
import { node } from "../lib/commands.mjs";
import { commitAll, git, isolatedEnv, roomyStore, scripts, setup, temp, writeFiles } from "./helpers.mjs";

const handoff = (round, step, extra = {}) => ({ id: `R-${String(round).padStart(4, "0")}-${step}`, round, step, role: step.split("-")[0],
  time: `2026-11-2${Math.min(round, 9)}T00:00:00Z`, ...extra });
const ruling = (round, extra = {}) => ({ round, phase: "v1", role: "judge", verdict: "CONTINUE", area: "core", opened: "-", closed: "-", ...extra });
const state = (handoffs, rows, options = {}) => cadenceState({ handoffs, rows, nextRound: 99, ...options });
const frame = handoff(1, "reviewer-frame");

test("flow: the lead configures the cadence in loop.json; loss: wrong-result when a bad value silently becomes the default", () => {
  assert.deepEqual(cadenceOf({}), { adversarial: CADENCE_DEFAULTS.adversarial, source: "default" });
  assert.deepEqual(cadenceOf({ cadence: {} }), { adversarial: 3, source: "default" });
  assert.deepEqual(cadenceOf({ cadence: { adversarial: 5 } }), { adversarial: 5, source: "loop.json" });
  for (const cadence of [null, 3, [], "3", { adversarial: 0 }, { adversarial: -1 }, { adversarial: 2.5 }, { adversarial: "3" },
    { adversarial: null }, { adversarial: 3, advancing: 1 }])
    assert.throws(() => cadenceOf({ cadence, configFile: "/x/loop.json" }), e => e instanceof UsageError && e.message.startsWith("/x/loop.json: cadence"), JSON.stringify(cadence));
});

test("flow: the lead runs three judged rounds after the phase frame; loss: stuck when the advancing round is never called", () => {
  assert.equal(state([frame], [ruling(1), ruling(2)]).due, false);
  const due = state([frame], [ruling(1), ruling(2), ruling(3)]);
  assert.equal(due.due, true);
  assert.deepEqual(due.rounds, [1, 2, 3]);
  assert.deepEqual(due.baseline, { kind: "frame", round: 1, ids: ["R-0001-reviewer-frame"] });
  assert.equal(due.next.round, 99);
  assert.equal(due.next.started, false);
  assert.deepEqual(due.next.calls.map(c => [c.step, c.state]), [["reviewer-frame-blind", "due"], ["reviewer-frame", "due"], ["judge-frame", "due"]]);
  assert.equal(state([frame], [ruling(1)], { adversarial: 1 }).due, true);
  assert.equal(state([frame], [ruling(1), ruling(2), ruling(3)], { adversarial: 4 }).due, false);
});

test("flow: rows that are not judged adversarial rulings of the window; loss: false-verdict when they count toward the cadence", () => {
  const rows = [ruling(1), ruling(1, { area: "other" }), ruling(2, { verdict: "-" }), ruling(3, { role: "actor" })];
  assert.deepEqual(state([frame], rows).rounds, [1], "one round with two judge rows, a judge row with no ruling and an actor row");
  assert.deepEqual(state([handoff(3, "reviewer-frame")], [ruling(1), ruling(2), ruling(3), ruling(4)]).rounds, [3, 4], "rows before the phase frame");
  const none = state([], [ruling(1), ruling(2), ruling(3)]);
  assert.equal(none.baseline, null);
  assert.equal(none.due, false);
});

test("mixed rulings advance once per phase and round while retaining each area's evidence", () => {
  const critic = (round, extra) => ruling(round, { role: "critic", verdict: "PASS", ...extra });
  const rows = [
    critic(2), critic(2), ruling(3, { closed: "a:fixed" }), critic(3, { opened: "a:new", verdict: "CONTINUE" }),
    critic(3, { area: "other" }), critic(4, { verdict: "-" }), ruling(5, { verdict: "-" }),
  ];
  const mixed = state([frame], rows);
  assert.deepEqual(mixed.rounds, [2, 3]);
  assert.equal(mixed.due, false);
  assert.deepEqual(mixed.returns[0].rounds[1], { round: 3, opened: ["a:new"], closed: ["a:fixed"], shelved: [] });
  assert.equal(mixed.returns[1].area, "other");
  for (const extra of [critic(6), ruling(2, { phase: "v2" })]) {
    const due = state([frame], [...rows, extra, extra]);
    assert.equal(due.count, 3);
    assert.equal(due.due, true);
    assert.equal(due.returns[0].rounds.length, 3);
  }
  const advanced = [frame, handoff(6, "reviewer-frame"), handoff(6, "judge-frame")];
  assert.deepEqual(state(advanced, [...rows, critic(6), critic(7)]).rounds, [7]);
});

test("a planning reviewer gets the read-only tree without resetting deliveries or acknowledging hotspots", () => {
  for (const step of ["reviewer-plan", "reviewer-plan-next-wave", "reviewer-architecture", "reviewer-architecture-a"])
    assert.ok(isReadOnlyTreeStep(step), step);
  for (const step of ["reviewer-frame", "judge-frame", "reviewer-planning", "reviewer-plan-1", "critic-plan"])
    assert.equal(isReadOnlyTreeStep(step), false, step);
  const arch = handoff(2, "reviewer-architecture"), plan = handoff(4, "reviewer-plan-next", { product: { base: "abc" } });
  assert.ok(PLAN_STEP.test(plan.step));
  const result = outerLoopState({ handoffs: [arch, handoff(3, "actor"), plan], deliveries: 1, targetSha: "abc",
    archBreaches: [{ path: "src/core.js" }], prepared: [handoff(5, "reviewer-plan")] });
  assert.equal(result.baseline, arch);
  assert.equal(result.archReviewActive, false);
  assert.equal(result.t1Due, true);
  assert.equal(result.t3Due, true);
  assert.equal(outerLoopState({ handoffs: [plan] }).baseline, null);
});

test("flow: an advancing round holds a frame and a judge-frame hand-off; loss: false-verdict when the count does not restart after it", () => {
  const advanced = [frame, handoff(4, "reviewer-frame-blind"), handoff(4, "judge-frame")];
  const after = state(advanced, [1, 2, 3, 4, 5, 6].map(r => ruling(r)));
  assert.deepEqual(after.baseline, { kind: "advancing", round: 4, ids: ["R-0004-reviewer-frame-blind", "R-0004-judge-frame"] });
  assert.deepEqual(after.rounds, [5, 6], "the advancing round's own judge row is not adversarial");
  assert.equal(after.due, false);
  assert.equal(state(advanced, [5, 6, 7].map(r => ruling(r))).due, true);
  const half = state([frame, handoff(4, "reviewer-frame-b")], [1, 2, 3, 5].map(r => ruling(r)));
  assert.deepEqual(half.rounds, [1, 2, 3, 5], "a frame without a judge-frame is no advancing round");
  const variant = state([frame, handoff(4, "reviewer-frame"), handoff(4, "judge-frame-b")], [1, 2, 3, 5].map(r => ruling(r)));
  assert.deepEqual(variant.rounds, [5]);
});

test("flow: the lead resumes an advancing round after its first call; loss: wrong-result when next splits it over two rounds", () => {
  const rows = [1, 2, 3].map(r => ruling(r));
  const framed = state([frame, handoff(4, "reviewer-frame"), handoff(4, "reviewer-diagnosis")], rows);
  assert.equal(framed.next.round, 4);
  assert.equal(framed.next.started, true);
  assert.deepEqual(framed.next.calls.map(c => [c.step, c.state, c.id ?? null]),
    [["reviewer-frame-blind", "covered", "R-0004-reviewer-frame"], ["reviewer-frame", "recorded", "R-0004-reviewer-frame"], ["judge-frame", "due", null]]);
  const blind = state([frame, handoff(4, "reviewer-frame-blind")], rows);
  assert.deepEqual(blind.next.calls.map(c => c.state), ["recorded", "due", "due"]);
  const prepared = state([frame, handoff(4, "reviewer-frame")], rows, { prepared: [{ round: 4, step: "judge-frame", id: "R-0004-judge-frame" }] });
  assert.deepEqual(prepared.next.calls.map(c => c.state), ["covered", "recorded", "prepared"]);
  const preparedOnly = state([frame], rows, { prepared: [{ round: 6, step: "judge-frame", id: "R-0006-judge-frame" }, { round: 5, step: "critic", id: "R-0005-critic" }] });
  assert.equal(preparedOnly.next.round, 6);
  assert.equal(state([frame], rows).next.started, false, "the phase frame of round 1 is no advancing round in progress");
});

test("flow: the advancing round reads where returns fall and lists its calls; loss: wrong-result when opened, closed and shelved are mixed up, or when the round tells the lead to stop settled work (D-0032 item 1)", () => {
  const rows = [ruling(1, { area: "watch", opened: "a:R1-1,a:R1-2", carried: "c:R0-1" }), ruling(2, { area: "watch", opened: "a:R2-1", closed: "a:R1-1,a:R1-2" }),
    ruling(2, { area: "push", opened: "p:R2-2", closed: "-" }), ruling(3, { area: "-", shelved: "a:R2-1", closed: "c:R0-1" })];
  const s = state([frame], rows);
  assert.deepEqual(s.returns.map(a => [a.area, a.rounds.map(r => [r.round, r.opened.length, r.closed.length, r.shelved.length])]),
    [["watch", [[1, 2, 0, 0], [2, 1, 2, 0]]], ["push", [[2, 1, 0, 0]]], ["-", [[3, 0, 1, 1]]]]);
  const lines = cadenceLines({ adversarial: 3, source: "default", state: s }, "metrics/trajectory.jsonl");
  assert.match(lines[0], /^Cadence: 3 judged adversarial.*R-0001-reviewer-frame \(rounds 1, 2, 3\) · advancing round due/);
  assert.ok(lines.includes("  watch: round 1 opened 2, closed 0 · round 2 opened 1, closed 2"), lines.join("\n"));
  assert.ok(lines.includes("  no area: round 3 opened 0, closed 1, shelved 1"), lines.join("\n"));
  assert.match(dueReason({ adversarial: 3, source: "default", state: s }), /^advancing round due: 3 judged adversarial.*\(rounds 1, 2, 3; cadence\.adversarial 3, the default; D-0032\)$/);
  const action = advancingAction({ adversarial: 3, source: "loop.json", state: s }, (role, step, round) => [`${role} ${step} ${round}`]);
  assert.match(action.title, /cadence\.adversarial 3 in loop\.json$/);
  assert.deepEqual(action.steps.filter(line => line.startsWith("  ")), ["  reviewer reviewer-frame-blind 99", "  reviewer reviewer-frame 99", "  judge judge-frame 99"]);
  assert.match(action.steps[0], /Hardening.*pauses;.*owner decision.*runs alongside/);
});

const jsonl = rows => rows.map(row => JSON.stringify(row)).join("\n") + "\n";

test("flow: the lead runs loop.mjs next after three judged rounds; loss: stuck when the advancing round is not listed before the critic and convergence is not withheld, false-verdict when a round not yet due reads as due", async () => {
  const s = await setup({}, { plans: false });
  const head = git(s.product, "rev-parse", s.cfg.branch), config = join(s.records, "loop.json");
  const env = isolatedEnv({ SELF_LOOP_LOAD_DIR: temp("self-loop-load-"), SELF_LOOP_OWNER_STORE: roomyStore() });
  const next = cfg => {
    if (cfg) writeFiles(s.records, { "loop.json": cfg });
    return spawnSync(process.execPath, [join(scripts, "loop.mjs"), "next", "--config", config], { encoding: "utf8", env });
  };
  const dry = command => spawnSync("bash", ["-c", command + " --dry-run"], { encoding: "utf8", env });
  const frameLine = git(s.records, "show", "HEAD:metrics/handoffs.jsonl");
  const commit = (rows, extra = []) => {
    writeFiles(s.records, {
      "loop.json": s.cfg,
      "metrics/trajectory.jsonl": jsonl(rows),
      "metrics/handoffs.jsonl": [frameLine, ...extra.map(h => JSON.stringify(h))].join("\n") + "\n",
      ...Object.fromEntries(extra.map(h => [h.record, "# " + h.id + "\n"])),
      "metrics/blueprint.jsonl": jsonl([{ feature: "F-0001", status: "building", time: "2026-11-20T00:00:00Z", by: "lead", note: "Work started", evidence: {} }]),
    });
    commitAll(s.records, "rounds");
  };
  const rows = [1, 2, 3].map(round => ({ round, phase: "S5", role: "judge", verdict: "CONTINUE", area: round === 3 ? "docs" : "core", commit: head, time: "2026-11-20T12:00:00Z" }));
  commit(rows);
  const unplanned = next();
  assert.equal(unplanned.status, 0, unplanned.stderr);
  assert.doesNotMatch(unplanned.stdout, /call\.mjs .* critic --round/);
  const recovery = node("call.mjs", config, "reviewer", "--round", 4, "--step", "reviewer-plan", "--render-task", "--features", "F-0001", "--base", head);
  assert.deepEqual(unplanned.stdout.match(/node .*call\.mjs .* --step reviewer-plan .*/g), [recovery]);
  assert.equal(dry(recovery).status, 0);

  writeFiles(s.records, { "plans/PL-0001.md": [
    "# PL-0001 Settled work", "scope: core", "phase: S5", "", "## check", "role: critic", "handoff: R-0005-critic",
    "authority: D-0001", "goal: Test the core", "files: test/**", "interface: F-0001", "acceptance: pass", "needs:", "",
  ].join("\n") });
  commitAll(s.records);
  const task = "tasks/R-0005-critic.md";
  writeFiles(s.cfg.workDir, { [task]: "features: F-0001\nTest the core.\n" });
  const due = next();
  assert.equal(due.status, 0, due.stderr);
  assert.match(due.stdout, /advancing round due: 3 judged.*R-0001-reviewer-frame.*\(rounds 1, 2, 3\)/);
  const advances = ["reviewer-frame-blind", "reviewer-frame", "judge-frame"].map(step =>
    node("call.mjs", config, step.split("-")[0], "--round", 4, "--step", step, "--render-task", "--base", head));
  const critic = node("call.mjs", config, "critic", "--round", 5, "--step", "critic", "--plan", "PL-0001", "--package", "check", "--task", join(s.cfg.workDir, task));
  const calls = due.stdout.split("\n").map(line => line.trim()).filter(line => line.includes("call.mjs") && line.includes("--round"));
  assert.deepEqual([...new Set(calls)], [...advances, critic]);
  const building = due.stdout.split("\n\n").find(group => group.startsWith("- building features"));
  assert.ok(building?.includes(critic), due.stdout);
  for (const command of [...advances, critic]) {
    const result = dry(command);
    assert.equal(result.status, 0, command + "\n" + result.stderr);
  }
  assert.equal(dry(critic.replace(" --plan PL-0001 --package check", "")).status, 7);
  assert.match(due.stdout, /convergence.*not met[\s\S]*advancing round due: 3 judged/);
  assert.match(due.stdout, /^ {2}core: round 1 opened 0, closed 0 · round 2/m);

  const record = (round, step, role) => ({ id: `R-000${round}-${step}`, phase: "S5", round, step, role, record: `rounds/000${round}-${step}.md`,
    files: [`rounds/000${round}-${step}.md`], view: "f".repeat(40), time: "2026-11-20T13:00:00Z", attempt: 1, audit: { violations: 0 },
    agent: { runner: "claude" }, product: role === "judge" ? { base: head, commit: head } : null });
  commit(rows, [record(4, "reviewer-frame-blind", "reviewer"), record(4, "judge-frame", "judge")]);
  const done = next();
  assert.equal(done.status, 0, done.stderr);
  assert.doesNotMatch(done.stdout, /advancing round due|trajectory:\s*R-0004-judge-frame/);
  assert.match(done.stdout, /^Cadence: 0 judged.*round 4 \(R-0004-reviewer-frame-blind, R-0004-judge-frame\).*after 3 judged.*3 more/m);

  commit(rows);
  const larger = next({ ...s.cfg, cadence: { adversarial: 4 } }).stdout;
  assert.doesNotMatch(larger, /advancing round due/);
  assert.match(larger, /next advancing round.*4 judged.*1 more \(cadence\.adversarial 4 in loop\.json/);
  const bad = next({ ...s.cfg, cadence: { adversarial: 0 } });
  assert.equal(bad.status, 64, bad.stdout);
  assert.match(bad.stderr, /cadence\.adversarial.*positive/);
});
