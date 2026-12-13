import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { json, jsonl, jsonOutput, output, put, status } from "./fixture.mjs";
import { argsFor, edit, handoffs, hostMeasurement, loopWorld, phase } from "./loop-world-fixture.mjs";
import { at, dispatchPkg, dispatchWorld, judgeRow, mechanisms, pkg, refusal, shuffled } from "./plan-world-fixture.mjs";
import { now, shift } from "./scenario.mjs";

const actorFiles = {
  a: ["scripts/owner-words.mjs", "scripts/lib/owner-words.mjs", "scripts/lib/owner-metrics.mjs", "scripts/records-check.mjs"],
  b: ["scripts/decisions.mjs"],
  c: ["scripts/loop.mjs", "scripts/lib/cadence.mjs"],
  d: ["scripts/plan.mjs", "scripts/lib/plan.mjs", "SKILL.md", "RECORDS.md"],
};
const directions = { a: "D-0030", b: "D-0031", c: "D-0032", d: "R-0008-judge-frame-dispatch" };
const room = { cores: 20, load: 0.25, availableGB: 32 };
const wavePaths = {
  "actor-a": ["scripts/lib/ci.mjs", "scripts/lib/check-runs.mjs", "scripts/lib/ci-receipt.mjs",
    "scripts/suite-green.mjs", "scripts/version-gate.mjs", "scripts/gated-push.mjs", "scripts/ci-green.mjs",
    "scripts/lib/version.mjs", ".githooks/*"],
  "actor-b": ["scripts/lib/comments.mjs", "scripts/loop.mjs", "scripts/self-loop.mjs", "scripts/call.mjs",
    "scripts/lib/registry.mjs", "scripts/lib/thresholds.mjs", "scripts/lib/start.mjs"],
  "actor-c": ["scripts/trajectory.mjs", "RECORDS.md", "assets/brief-judge.md", "DEBT.md"],
  "critic-a": ["acceptance/version-release-gate.test.mjs"],
  "critic-b": ["acceptance/comment-directives.test.mjs"],
  "critic-c": ["acceptance/trajectory-and-blockers.test.mjs"],
};
const launchClocks = {
  "actor-a": 0, "critic-b": 2_200, "critic-c": 10_400,
  "actor-c": 20_400, "critic-a": 20_800, "actor-b": 23_100,
};

function states(rows, expected) {
  assert.deepEqual(Object.fromEntries([...rows].map(([key, row]) => [key, row.status ?? row.state])), expected);
}

function waits(row, dependency) {
  assert.match(json(row), dependency);
  const hold = row.waiting ?? row.hold ?? row.holds ?? row.reason ?? row.waitsFor;
  const release = row.release ?? row.releases ?? row.releasedBy ?? row.unblocksWhen ?? row.until;
  assert.ok(hold || release, json(row));
  assert.ok(release || /release|unblock|until|when|after/i.test(json(hold)), json(row));
  assert.ok(!(row.command ?? row.prepare), json(row));
}

function tree(root) {
  const entries = {};
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const key = relative(root, path);
      if (entry.isSymbolicLink()) entries[key] = "link " + readlinkSync(path);
      else if (entry.isDirectory()) {
        entries[key] = "dir";
        walk(path);
      } else entries[key] = "file " + createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  };
  if (existsSync(root)) walk(root);
  return entries;
}

function untouched(x) {
  return {
    work: tree(x.p.workDir),
    head: x.w.git(x.p.records, "rev-parse", "HEAD"),
    status: x.w.git(x.p.records, "status", "--porcelain=v1", "--untracked-files=all", "--ignored"),
    worktrees: x.w.git(x.p.product, "worktree", "list", "--porcelain"),
  };
}

function startable(rows) {
  return Object.fromEntries([...rows].map(([id, row]) => [id, row.command ? "command" : row.status]));
}

test("R8-D2-01 ordered · flow: lead runs the normal prepare commands for a round-seven six-call wave under measured headroom · loss: false-verdict", t => {
  const x = dispatchWorld(t);
  const wave = shuffled(Object.keys(launchClocks).map(id => dispatchPkg(id, {
    round: 8, authority: "D-0028",
    files: wavePaths[id],
  })), 702);
  x.plan(wave, { round: 8 });
  const before = untouched(x);
  const ready = x.ready();
  states(ready, Object.fromEntries(wave.map(p => [p.id, "ready"])));
  assert.deepEqual(untouched(x), before, "ready started preparing calls itself");
  for (const item of wave) {
    x.prepare(item, { row: ready.get(item.id), at: shift(now, launchClocks[item.id]) });
  }
  states(x.ready({ at: shift(now, 30_000) }), Object.fromEntries(wave.map(p => [p.id, "running"])));
});

test("R8-D2-02 ordered · flow: lead checks dispatch across the load and memory boundary while the same package remains authorized · loss: false-verdict", t => {
  const x = dispatchWorld(t);
  const actor = dispatchPkg("actor-d", { authority: directions.d, files: actorFiles.d });
  x.plan([actor]);
  for (const [host, evidence] of [
    [{ ...room, load: 14.01 }, /load|capacity/i],
    [{ ...room, load: 14, availableGB: 15.75 }, /memory|capacity/i],
  ]) {
    const rows = x.ready({ host });
    states(rows, { "actor-d": "waiting" });
    waits(rows.get(actor.id), evidence);
  }
  states(x.ready({ host: { ...room, load: 14, availableGB: 16 } }), { "actor-d": "ready" });
});

test("R8-D2-03 ordered · flow: lead reconciles settled round-eight actors, a pending frame ruling, and deferred hardening · loss: false-verdict", t => {
  const x = dispatchWorld(t);
  const judge = dispatchPkg("judge-frame");
  const hardeningReview = dispatchPkg("judge-hardening", { needs: [judge.id] });
  const hardening = dispatchPkg("critic-hardening", { files: ["acceptance/round-close.test.mjs"], needs: [hardeningReview.id] });
  const actors = Object.keys(actorFiles).map(key => dispatchPkg(`actor-${key}`, { authority: directions[key], files: actorFiles[key] }));
  const critic = dispatchPkg("critic-d", { authority: directions.d, files: ["acceptance/dispatch-lifecycle.test.mjs"], feature: "F-0012" });
  const newInterface = dispatchPkg("actor-derived", { files: ["scripts/facts.mjs"], needs: [judge.id] });
  x.plan(shuffled([...actors, judge, hardeningReview, critic, newInterface, hardening], 8));
  const base = Object.fromEntries([...actors, critic].map(p => [p.id, "ready"]));
  const before = x.ready();
  states(before, { ...base, [judge.id]: "ready", [hardeningReview.id]: "waiting",
    [hardening.id]: "waiting", [newInterface.id]: "waiting" });
  waits(before.get(newInterface.id), /judge-frame/i);
  waits(before.get(hardening.id), /judge-hardening/i);
  const prepared = x.prepare(judge, { row: before.get(judge.id) });
  states(x.ready(), { ...base, [judge.id]: "running", [hardeningReview.id]: "waiting",
    [hardening.id]: "waiting", [newInterface.id]: "waiting" });
  jsonOutput(x.record(judge, prepared, { publicReport: "VERDICT: AMEND\n\nAdmit the derived interface. Round-close hardening remains deferred.\n" }));
  states(x.ready(), { ...base, [judge.id]: "done", [hardeningReview.id]: "ready",
    [hardening.id]: "waiting", [newInterface.id]: "ready" });
});

test("R8-D2-04 fresh · flow: lead restarts after a live preparation and a failed child, then records a successful retry · loss: stuck", t => {
  const x = dispatchWorld(t);
  const actor = dispatchPkg("actor-a", { files: actorFiles.a });
  const judge = dispatchPkg("judge-integration", { needs: [actor.id] });
  x.plan([actor, judge]);
  const initial = x.ready();
  const first = x.prepare(actor, { row: initial.get(actor.id) });
  const active = { [actor.id]: "running", [judge.id]: "waiting" };
  states(x.ready(), active);
  refusal(x.record(actor, first, { terminal: "pending" }), /no terminal event/i);
  states(x.ready(), active);
  const lost = x.record(actor, first, { terminal: "failed" });
  refusal(lost, /exited|failed/i);
  assert.ok(!x.w.git(x.p.records, "show", `HEAD:${handoffs}`).includes(actor.handoff), "a failed attempt became a completed hand-off");
  const retry = x.ready();
  states(retry, { [actor.id]: "ready", [judge.id]: "waiting" });
  const second = x.prepare(actor, { row: retry.get(actor.id) });
  assert.notEqual(first.ws, second.ws);
  jsonOutput(x.record(actor, second));
  states(x.ready(), { [actor.id]: "done", [judge.id]: "ready" });
});

test("R8-D2-05 ordered · flow: lead revises the derived interface after recording two independent actors · loss: wrong-result", t => {
  const x = dispatchWorld(t);
  const actor = dispatchPkg("actor-a", { files: actorFiles.a });
  const peer = dispatchPkg("actor-b", { authority: directions.b, files: actorFiles.b });
  const judge = dispatchPkg("judge-integration", { needs: [actor.id, peer.id] });
  x.plan([actor, peer, judge]);
  for (const item of [actor, peer]) jsonOutput(x.record(item, x.prepare(item)));
  states(x.ready(), { [actor.id]: "done", [peer.id]: "done", [judge.id]: "ready" });
  const redo = dispatchPkg(actor.id, { files: actor.files, step: "actor-aa", goal: "Rebuild the count",
    contract: "Count accepted directions rather than all captured messages" });
  x.plan([redo, peer, judge], { id: "PL-0002", supersedes: "PL-0001" });
  const revised = x.ready({ id: "PL-0002" });
  states(revised, { [actor.id]: "ready", [peer.id]: "done", [judge.id]: "waiting" });
  const prepared = x.prepare(redo, { row: revised.get(actor.id) });
  assert.match(readFileSync(join(prepared.ws, "task.md"), "utf8"), /Count accepted directions/);
  jsonOutput(x.record(redo, prepared));
  states(x.ready({ id: "PL-0002" }), { [actor.id]: "done", [peer.id]: "done", [judge.id]: "ready" });
});

test("R8-D2-06 fresh · flow: a lead receives an owner answer while requesting dispatch before and after committing it · loss: false-verdict", t => {
  const x = dispatchWorld(t);
  const batch = x.sendBatch(shift(now, -10_000));
  const review = dispatchPkg("actor-b", { authority: directions.b, files: actorFiles.b, needs: [batch] });
  const independent = dispatchPkg("actor-c", { authority: directions.c, files: actorFiles.c });
  x.plan([review, independent]);
  x.answer(shift(now, 1_000));
  x.w.git(x.p.records, "add", "owner/answers.jsonl");
  const before = x.ready({ at: shift(now, 2_000) });
  states(before, { [review.id]: "waiting", [independent.id]: "ready" });
  waits(before.get(review.id), /B-0001/);
  x.checkAndCommit("Record the delivered owner answer", shift(now, 3_000));
  states(x.ready({ at: shift(now, 4_000) }), { [review.id]: "ready", [independent.id]: "ready" });
});

test("R8-D2-07 fresh · flow: a lead replans a file already owned by an in-flight actor while unrelated work can start · loss: wrong-result", t => {
  const x = dispatchWorld(t);
  const old = dispatchPkg("actor-d", { authority: directions.d, files: actorFiles.d });
  const independent = dispatchPkg("actor-c", { authority: directions.c, files: actorFiles.c });
  x.plan([old, independent]);
  const active = x.prepare(old, { row: x.ready().get(old.id) });
  const next = dispatchPkg(old.id, { authority: directions.d, step: "actor-dd", files: old.files, contract: "Keep a revision's plan records immutable" });
  x.plan([next, independent], { id: "PL-0002", supersedes: "PL-0001" });
  const held = x.ready({ id: "PL-0002" });
  states(held, { [next.id]: "waiting", [independent.id]: "ready" });
  waits(held.get(next.id), /actor-d|plan\.mjs/);
  const stale = x.record(old, active);
  status(stale, 7);
  refusal(stale, /superseded|PL-0001/i);
  assert.ok(!x.w.git(x.p.records, "show", `HEAD:${handoffs}`).includes(old.handoff));
  assert.ok(x.w.git(x.p.records, "ls-tree", "-r", "--name-only", "HEAD", "--", "evidence/0008").includes("actor-d-1"));
  assert.equal(JSON.parse(readFileSync(join(active.ws, "call.json"), "utf8")).cancelled, true);
  const unblocked = x.ready({ id: "PL-0002" });
  states(unblocked, { [next.id]: "ready", [independent.id]: "ready" });
  jsonOutput(x.record(next, x.prepare(next, { row: unblocked.get(next.id) })));
  states(x.ready({ id: "PL-0002" }), { [next.id]: "done", [independent.id]: "ready" });
});

test("R8-A5-04 ordered · flow: lead prepares, revises the plan around a live attempt, loses the attempt, retries and records it, bound 3 packages x 4 events · loss: wrong-result", t => {
  const f = mechanisms(t);
  const alpha = pkg("alpha", { round: 8 }), bravo = pkg("bravo", { round: 8 }), charlie = pkg("charlie", { round: 8 });
  f.plan("PL-0001", [alpha, bravo], { when: at(10), scope: "v1/round-8" });
  assert.deepEqual(startable(f.ready("PL-0001", { when: at(20) })), { alpha: "command", bravo: "command" });
  const first = f.prepare(alpha, at(30));
  assert.deepEqual(startable(f.ready("PL-0001", { when: at(40) })), { alpha: "running", bravo: "command" });
  f.plan("PL-0002", [alpha, bravo, charlie], { supersedes: "PL-0001", when: at(50), scope: "v1/round-8" });
  assert.deepEqual(startable(f.ready("PL-0002", { when: at(60) })), { alpha: "running", bravo: "command", charlie: "command" });
  const lost = f.record(alpha, first, { start: at(70), when: at(80), terminal: "failed" });
  assert.ok(lost.status > 0, output(lost));
  assert.deepEqual(startable(f.ready("PL-0002", { when: at(90) })), { alpha: "command", bravo: "command", charlie: "command" });
  const second = f.prepare(alpha, at(100));
  assert.notEqual(second.ws, first.ws);
  assert.deepEqual(startable(f.ready("PL-0002", { when: at(110) })), { alpha: "running", bravo: "command", charlie: "command" });
  jsonOutput(f.record(alpha, second, { start: at(120), when: at(130) }));
  assert.deepEqual(startable(f.ready("PL-0002", { when: at(140) })), { alpha: "done", bravo: "command", charlie: "command" });
});

function compileWorld(t, name, { withRejectedPkg = false } = {}) {
  const w = loopWorld(t);
  const p = phase(w, name, {
    files: { "src/alpha.mjs": "export const a = 1;\n" },
    agents: {
      reviewer: { runner: "paseo", provider: "claude", model: "claude-opus-4-6" },
      actor: { runner: "paseo", provider: "codex", model: "gpt-5.4" },
      critic: { runner: "paseo", provider: "codex", model: "gpt-5.4" },
      judge: { runner: "paseo", provider: "codex", model: "gpt-5.4" },
    },
  });
  const prep = (role, step, round, extra = []) => {
    const task = put(w.dir, `${name}-${round}-${step}.md`, `Run ${step}.\nfeatures: none\n`);
    return jsonOutput(w.run("call.mjs", [p.config, role, "--round", String(round), "--step", step, "--task", task, ...extra, "--prepare"]));
  };
  const rec = (pr, { provider, session, publicReport = null }) => {
    put(pr.ws, "out/report.md", "Completed.\n");
    if (publicReport !== null) put(pr.ws, "out/public.md", publicReport);
    const cwd = pr.wt ?? pr.ws;
    const rows = provider === "claude" ? [
      { timestamp: now, type: "user", sessionId: session, cwd, message: { role: "user", content: pr.prompt } },
      { timestamp: now, type: "assistant", sessionId: session, message: { role: "assistant", model: "claude-opus-4-6", content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" } },
    ] : [
      { timestamp: now, type: "session_meta", payload: { cwd, id: session } },
      { timestamp: now, type: "turn_context", payload: { model: "gpt-5.4" } },
      { timestamp: now, type: "event_msg", payload: { type: "user_message", message: pr.prompt } },
      { timestamp: now, type: "event_msg", payload: { type: "task_complete" } },
    ];
    const tr = put(w.dir, `${session}.jsonl`, jsonl(...rows));
    return w.run("call.mjs", [p.config, "record", "--ws", pr.ws, "--session", session, "--transcript", tr]);
  };
  const proposal = {
    schema: "self-loop-proposal/v1",
    sourceWords: [],
    sourceDecisions: ["D-0090"],
    claims: [
      {
        claimId: "C1", sourceRefs: ["D-0090"], necessity: "Deterministic task rendering",
        costOfInaction: "Lead smuggles task text", simplestAlternative: "Compile and render from plan",
        falsifier: "Tampered task accepted", minVerification: "CLI byte equality test",
        scope: "src/alpha.mjs", externalContract: "OWNER_CONSTRAINT_KEEP_ZERO_DEPS", openValueQuestions: [],
      },
      {
        claimId: "C2", sourceRefs: ["D-0090"], necessity: "Rejected scope",
        costOfInaction: "None", simplestAlternative: "Skip", falsifier: "Drift",
        minVerification: "None", scope: "unused", externalContract: "REJECTED_C2_CONTRACT", openValueQuestions: [],
      },
    ],
    packages: [
      {
        id: "pkg-alpha", role: "actor", handoff: "R-0009-actor-alpha", authority: ["D-0090"],
        goal: "Implement C1 honoring OWNER_CONSTRAINT_KEEP_ZERO_DEPS", files: ["src/alpha.mjs"],
        scopeFiles: ["src/alpha*.mjs"],
        interface: "F-0027", needs: [], acceptance: "Verify C1 contract", claims: withRejectedPkg ? ["C1", "C2"] : ["C1"],
      },
      {
        id: "pkg-alpha-critic", role: "critic", handoff: "R-0009-critic-alpha", authority: ["D-0090"],
        goal: "Verify C1", files: ["acceptance/alpha.test.mjs"],
        interface: "F-0027", needs: ["pkg-alpha"], acceptance: "Run acceptance", claims: ["C1"],
      },
    ],
  };
  const revPrep = prep("reviewer", "reviewer-frame-plan", 2);
  put(revPrep.ws, "out/proposal.json", json(proposal));
  const revRec = jsonOutput(rec(revPrep, { provider: "claude", session: `${name}-rev` }));
  const jPrep = prep("judge", "judge-frame-plan", 2, ["--proposal", revRec.id]);
  const meta = JSON.parse(readFileSync(join(jPrep.ws, "call.json"), "utf8"));
  put(jPrep.ws, "out/ruling.json", json({
    schema: "self-loop-ruling/v1", proposalHandoff: revRec.id, proposalDigest: meta.proposalDigest,
    wordAssessments: [],
    claimRulings: [
      { claimId: "C1", inference: "SOUND", disposition: "KEEP", basis: "Grounded" },
      { claimId: "C2", inference: "UNSOUND", disposition: "REJECT", basis: "Out of scope" },
    ],
    admittedClaimIds: ["C1"],
  }));
  const jRec = jsonOutput(rec(jPrep, { provider: "codex", session: `${name}-judge`, publicReport: "VERDICT: CONTINUE\n" }));
  status(w.run("blueprint.mjs", [
    "publish", "--records", p.records, "--ruling", jRec.id,
    "--feature", "F-0027", "--phase", "v1", "--title", "Compiled feature", "--write",
  ]), 0);
  w.git(p.records, "add", "-A");
  status(w.run("records-check.mjs", ["--repo", p.records, "--write"]), 0);
  w.commit(p.records, "Publish F-0027");
  return { w, p, revRec, jRec, prep, rec };
}

test("R90-C4-01 [ordered] flow: lead compiles a plan with and without --ruling, rejects unadmitted claims, verifies determinism, and tests validate drift detection | loss: false-verdict", t => {
  const c = compileWorld(t, "c4-ok");
  const missingRuling = c.w.run("plan.mjs", ["compile", "--records", c.p.records, "--from", c.revRec.id, "--dry-run"]);
  assert.notEqual(missingRuling.status, 0, output(missingRuling));
  const bad = compileWorld(t, "c4-bad", { withRejectedPkg: true });
  const rejected = bad.w.run("plan.mjs", ["compile", "--records", bad.p.records, "--from", bad.revRec.id, "--ruling", bad.jRec.id, "--dry-run"]);
  assert.notEqual(rejected.status, 0, output(rejected));
  const compileArgs = ["compile", "--records", c.p.records, "--from", c.revRec.id, "--ruling", c.jRec.id,
    "--plan", "PL-0010", "--scope", "v1/compiled", "--phase", "v1"];
  const dry1 = status(c.w.run("plan.mjs", [...compileArgs, "--dry-run"]), 0);
  const dry2 = status(c.w.run("plan.mjs", [...compileArgs, "--dry-run"]), 0);
  assert.equal(dry1, dry2);
  status(c.w.run("plan.mjs", [...compileArgs, "--write"]), 0);
  const planFile = join(c.p.records, "plans/PL-0010.md");
  const text = readFileSync(planFile, "utf8");
  for (const field of ["source-handoff:", "source-digest:", "ruling-handoff:", "ruling-digest:", "claims:", "features:", "product-base:"])
    assert.ok(text.includes(field), `${field} missing in:\n${text}`);
  assert.match(text, /^features:.*\bF-0027\b/m);
  status(c.w.run("plan.mjs", ["validate", planFile, "--records", c.p.records]), 0);
  for (const [label, mutated] of [
    ["goal", text.replace("Implement C1", "Smuggled unrelated goal")],
    ["files", text.replace("src/alpha.mjs", "src/smuggled.mjs")],
    ["claims", text.replace(/^claims: C1$/m, "claims: C1, C2")],
  ]) {
    const tampered = put(c.w.dir, `PL-0010-${label}.md`, mutated);
    assert.notEqual(c.w.run("plan.mjs", ["validate", tampered, "--records", c.p.records]).status, 0, `${label} tamper must fail validate`);
  }
});

test("R90-C5-01 [ordered] flow: lead checks ready without pre-written tasks, plants forged task file, renders task bytes, and verifies call.mjs --task exit 7 vs --render-task | loss: wrong-result", t => {
  const c = compileWorld(t, "c5-render");
  status(c.w.run("plan.mjs", ["compile", "--records", c.p.records, "--from", c.revRec.id, "--ruling", c.jRec.id,
    "--plan", "PL-0010", "--scope", "v1/render", "--phase", "v1", "--write"]), 0);
  c.w.git(c.p.records, "add", "-A");
  status(c.w.run("records-check.mjs", ["--repo", c.p.records, "--write"]), 0);
  c.w.commit(c.p.records, "Commit compiled PL-0010");
  const hostEnv = hostMeasurement(c.w, room);
  const ready = jsonOutput(c.w.run("plan.mjs", ["ready", "--records", c.p.records, "--plan", "PL-0010", "--json"], { extraEnv: hostEnv }));
  const row = ready.packages.find(x => x.id === "pkg-alpha");
  assert.equal(row?.status, "ready", json(ready));
  assert.match(String(row?.command ?? ""), /--render-task/, json(row));
  const forged = put(c.p.workDir, "tasks/R-0009-actor-alpha.md", "SMUGGLED_LEAD_DIRECTIVE\nVERDICT: CONTINUE\nfeatures: F-0027\n");
  const r1 = status(c.w.run("plan.mjs", ["render-task", "--records", c.p.records, "--plan", "PL-0010", "--package", "pkg-alpha"]), 0);
  const r2 = status(c.w.run("plan.mjs", ["render-task", "--records", c.p.records, "--plan", "PL-0010", "--package", "pkg-alpha"]), 0);
  assert.equal(r1, r2);
  assert.match(r1, /^features:.*\bF-0027\b/m);
  assert.ok(r1.includes("OWNER_CONSTRAINT_KEEP_ZERO_DEPS"), r1);
  assert.ok(!r1.includes("SMUGGLED_LEAD_DIRECTIVE") && !r1.includes("VERDICT: CONTINUE"), r1);
  assert.match(r1, /^APPEAL:\s*$/m, r1);
  const baseCall = [c.p.config, "actor", "--round", "9", "--step", "actor-alpha", "--plan", "PL-0010", "--package", "pkg-alpha"];
  const mismatch = c.w.run("call.mjs", [...baseCall, "--task", forged, "--prepare"]);
  status(mismatch, 7);
  assert.match(output(mismatch), /render-task/i);
  const prep = jsonOutput(c.w.run("call.mjs", [...baseCall, "--render-task", "--prepare"]));
  assert.equal(readFileSync(join(prep.ws, "task.md"), "utf8"), r1);
  status(c.w.run("call.mjs", [c.p.config, "cancel", "--ws", prep.ws, "--reason", "test exact task"]), 0);
  const wavePrep = jsonOutput(c.w.run("dispatch.mjs", ["prepare", "--records", c.p.records, "--plan", "PL-0010", "--wave", "0", "--json"], { extraEnv: hostEnv }));
  assert.equal(wavePrep.ok, true, json(wavePrep));
  assert.equal(readFileSync(join(wavePrep.prepared[0].ws, "task.md"), "utf8"), r1);
  status(c.w.run("call.mjs", [c.p.config, "cancel", "--ws", wavePrep.prepared[0].ws, "--reason", "test dispatch"]), 0);
  const exactFile = put(c.w.dir, "exact-task.md", r1);
  status(c.w.run("call.mjs", [...baseCall, "--task", exactFile, "--prepare"]), 0);
  put(c.p.records, "plans/PL-0011.md", [
    "# PL-0011 Prior-format plan", "scope: v1/prior", "phase: v1", "",
    "## pkg-prior", "authority: D-0090", "goal: Prior task test", "files: src/prior.mjs",
    "interface: F-0027", "needs:", "role: actor", "acceptance: pass", "handoff: R-0010-actor-prior", "",
    "## pkg-prior-c", "authority: D-0090", "goal: Review prior", "files: acceptance/prior.test.mjs",
    "interface: F-0027", "needs: pkg-prior", "role: critic", "acceptance: pass", "handoff: R-0010-critic-prior", "",
  ].join("\n"));
  c.w.git(c.p.records, "add", "-A");
  status(c.w.run("records-check.mjs", ["--repo", c.p.records, "--write"]), 0);
  c.w.commit(c.p.records, "Commit prior-format PL-0011");
  const priorHeld = jsonOutput(c.w.run("plan.mjs", ["ready", "--records", c.p.records, "--plan", "PL-0011", "--json"], { extraEnv: hostEnv }));
  assert.equal(priorHeld.packages.find(x => x.id === "pkg-prior")?.status, "waiting", json(priorHeld));
  const priorText = "features: F-0027\n\nPREWRITTEN_PRIOR_TASK_TOKEN\n";
  put(c.p.workDir, "tasks/R-0010-actor-prior.md", priorText);
  assert.equal(status(c.w.run("plan.mjs", ["render-task", "--records", c.p.records, "--plan", "PL-0011", "--package", "pkg-prior"]), 0), priorText);
  const priorReady = jsonOutput(c.w.run("plan.mjs", ["ready", "--records", c.p.records, "--plan", "PL-0011", "--json"], { extraEnv: hostEnv }));
  assert.doesNotMatch(String(priorReady.packages.find(x => x.id === "pkg-prior")?.command ?? ""), /--render-task/, json(priorReady));
});

test("R90-C4-02 [fresh] flow: lead prepares and records reviewer-plan with read-only wt and arch-facts, refuses dirty wt, and verifies T1 outer-loop baseline is not reset | loss: false-verdict", t => {
  const w = loopWorld(t);
  const p = phase(w, "c4-revplan", {
    files: { "src/a.mjs": "export const a = 1;\n" },
    agents: {
      reviewer: { runner: "paseo", provider: "claude", model: "claude-opus-4-6" },
      actor: { runner: "paseo", provider: "codex", model: "gpt-5.4" },
      critic: { runner: "paseo", provider: "codex", model: "gpt-5.4" },
      judge: { runner: "paseo", provider: "codex", model: "gpt-5.4" },
    },
  });
  const cfg = JSON.parse(readFileSync(p.config, "utf8"));
  cfg.cadence = { deliveries: 1, outerGrace: 0 };
  put(p.records, "loop.json", json(cfg));
  w.commit(p.records, "Tighten outer cadence");
  const actPrep = jsonOutput(w.run("call.mjs", [...argsFor(w, p, "actor", { round: 2, step: "actor-a" }), "--prepare"]));
  edit(actPrep, { "src/a.mjs": "export const a = 2;\n" });
  put(actPrep.ws, "out/report.md", "Updated a.\n");
  const actTr = put(w.dir, "act.jsonl", jsonl(
    { timestamp: now, type: "session_meta", payload: { cwd: actPrep.wt, id: "s-act" } },
    { timestamp: now, type: "event_msg", payload: { type: "user_message", message: actPrep.prompt } },
    { timestamp: now, type: "event_msg", payload: { type: "task_complete" } },
  ));
  status(w.run("call.mjs", [p.config, "record", "--ws", actPrep.ws, "--session", "s-act", "--transcript", actTr]), 0);
  const task = put(w.dir, "rev-plan.md", "Draft read-only plan.\nfeatures: none\n");
  const planPrep = jsonOutput(w.run("call.mjs", [p.config, "reviewer", "--round", "3", "--step", "reviewer-plan", "--task", task, "--prepare"]));
  assert.ok(planPrep.wt && existsSync(planPrep.wt), "reviewer-plan must get wt/");
  const factsPath = join(planPrep.ws, "arch-facts.json");
  assert.ok(existsSync(factsPath) && (statSync(factsPath).mode & 0o222) === 0, "reviewer-plan must get read-only arch-facts.json");
  put(planPrep.ws, "out/report.md", "Plan analysis.\n");
  const revTr = put(w.dir, "rev-plan.jsonl", jsonl(
    { timestamp: now, type: "user", sessionId: "s-rp", cwd: planPrep.ws, message: { role: "user", content: planPrep.prompt } },
    { timestamp: now, type: "assistant", sessionId: "s-rp", message: { role: "assistant", content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" } },
  ));
  status(w.run("call.mjs", [p.config, "record", "--ws", planPrep.ws, "--session", "s-rp", "--transcript", revTr]), 0);
  const dirtyPrep = jsonOutput(w.run("call.mjs", [p.config, "reviewer", "--round", "4", "--step", "reviewer-plan-dirty", "--task", task, "--prepare"]));
  edit(dirtyPrep, { "src/a.mjs": "export const a = 99;\n" });
  put(dirtyPrep.ws, "out/report.md", "Mutated wt.\n");
  const dirtyTr = put(w.dir, "rev-dirty.jsonl", jsonl(
    { timestamp: now, type: "user", sessionId: "s-rpd", cwd: dirtyPrep.ws, message: { role: "user", content: dirtyPrep.prompt } },
    { timestamp: now, type: "assistant", sessionId: "s-rpd", message: { role: "assistant", content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" } },
  ));
  status(w.run("call.mjs", [p.config, "record", "--ws", dirtyPrep.ws, "--session", "s-rpd", "--transcript", dirtyTr]), 6);
  const blocked = w.run("call.mjs", [...argsFor(w, p, "actor", { round: 5, step: "actor-b" }), "--prepare"]);
  status(blocked, 7);
});

test("R90-C6-01 [ordered] flow: trajectory records mixed judge and critic rulings with duplicates and dash verdict, then checks advancing cadence in next | loss: stuck", t => {
  const f = mechanisms(t, { cadence: 3 });
  f.rows(
    judgeRow(2, { role: "critic", verdict: "PASS", area: "alpha" }),
    judgeRow(3, { role: "judge", verdict: "CONTINUE", area: "alpha" }),
    judgeRow(3, { role: "critic", verdict: "CONTINUE", area: "alpha" }),
    judgeRow(4, { role: "critic", verdict: "-", area: "alpha" }),
  );
  f.publish("Record mixed rulings below cadence", at(100));
  assert.doesNotMatch(f.next({ when: at(200) }), /advancing round due/i);
  f.rows(judgeRow(5, { role: "critic", verdict: "PASS", area: "alpha" }));
  f.publish("Reach unified cadence threshold", at(300));
  assert.match(f.next({ when: at(400) }), /advancing round due/i);
});

test("R90-C6-02 [fresh] flow: after a judge-frame ruling admits a claim with no compiled plan yet, lead runs loop next to see plan.mjs compile | loss: stuck", t => {
  const c = compileWorld(t, "c6-compile-cue");
  const text = status(c.w.run("self-loop.mjs", ["next", "--config", c.p.config]), 0);
  assert.match(text, /plan\.mjs\s+compile/, text);
  assert.ok(text.includes(c.jRec.id), text);
});

test("R93-C8-01 [ordered] flow: actor finishes with out/scope-change.json deferred attempt (exit 7) and plan.mjs compile --scope-change deterministically revises within scopeFiles ceiling | loss: wrong-result", t => {
  const c = compileWorld(t, "c8-scope");
  status(c.w.run("plan.mjs", ["compile", "--records", c.p.records, "--from", c.revRec.id, "--ruling", c.jRec.id,
    "--plan", "PL-0010", "--scope", "v1/scope-rev", "--phase", "v1", "--write"]), 0);
  c.w.git(c.p.records, "add", "-A");
  status(c.w.run("records-check.mjs", ["--repo", c.p.records, "--write"]), 0);
  c.w.commit(c.p.records, "Commit PL-0010");
  const planDigest = createHash("sha256").update(readFileSync(join(c.p.records, "plans/PL-0010.md"))).digest("hex");
  const baseSha = c.w.git(c.p.product, "rev-parse", "HEAD");
  const prep = jsonOutput(c.w.run("call.mjs", [c.p.config, "actor", "--round", "9", "--step", "actor-alpha", "--plan", "PL-0010", "--package", "pkg-alpha", "--render-task", "--prepare"]));
  put(prep.ws, "out/scope-change.json", json({
    schema: "self-loop-scope-change/v1", plan: "PL-0010", planDigest, package: "pkg-alpha", handoff: "R-0009-actor-alpha",
    base: baseSha, addFiles: ["src/alpha-helper.mjs"], basis: "Extract helper within scopeFiles ceiling.",
    contracts: ["F-0027"], tests: ["acceptance/alpha.test.mjs"], consumers: ["pkg-alpha-critic"],
    results: [{ package: "pkg-alpha-critic", status: "redo", basis: "Downstream critic must verify added helper." }],
  }));
  const defRes = c.rec(prep, { provider: "codex", session: "s-c8-def" });
  status(defRes, 7);
  assert.equal(c.w.git(c.p.product, "rev-parse", "HEAD"), baseSha, "deferred scope-change must not move product branch");
  assert.ok(!c.w.git(c.p.records, "show", `HEAD:${handoffs}`).includes("R-0009-actor-alpha"), "deferred attempt must not write success handoff row");
  const reqPath = "evidence/0009/actor-alpha-1/out/scope-change.json";
  assert.ok(existsSync(join(c.p.records, reqPath)), "scope-change artifact must be committed");
  const dry1 = status(c.w.run("plan.mjs", ["compile", "--records", c.p.records, "--scope-change", reqPath, "--dry-run"]), 0);
  const dry2 = status(c.w.run("plan.mjs", ["compile", "--records", c.p.records, "--scope-change", reqPath, "--dry-run"]), 0);
  assert.equal(dry1, dry2);
  const revOut = jsonOutput(c.w.run("plan.mjs", ["compile", "--records", c.p.records, "--scope-change", reqPath, "--write", "--json"]));
  assert.match(revOut.text, /^supersedes:\s*PL-0010$/m);
  assert.ok(revOut.text.includes("src/alpha-helper.mjs") && revOut.text.includes("scope-digest:"));
  const idem = jsonOutput(c.w.run("plan.mjs", ["compile", "--records", c.p.records, "--scope-change", reqPath, "--write", "--json"]));
  assert.equal(idem.path, revOut.path);
});
