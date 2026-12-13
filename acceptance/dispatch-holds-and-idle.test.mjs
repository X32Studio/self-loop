import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { json, jsonl, jsonOutput, output, put, status } from "./fixture.mjs";
import { hostMeasurement } from "./loop-world-fixture.mjs";
import { at, crowded, idleInNext, installCertifiedEngines, itemsOf, judgeRow, mechanisms, mentions, offered, pkg, room, runAdmittedChain, sampleClaim, shuffled, wordsPath } from "./plan-world-fixture.mjs";

const WORDED = /in words|cannot be checked|unchecked|not computable|uncomputable|awaiting review|not checkable|cannot be computed/i;
const letters = (n, width) => Array.from({ length: width }, (_, i) => String.fromCharCode(97 + Math.floor(n / 26 ** (width - 1 - i)) % 26)).join("");

function idleInTick(report, p, ids) {
  const findings = report.findings.filter(f => f.product === p.name || f.records === p.records);
  assert.ok(!findings.some(f => f.kind === "error"), json(report));
  return mentions(JSON.stringify(findings.filter(f => f.kind === "idle")), ids).sort();
}

function flagged(f, ids, expected, options = {}) {
  const want = [...expected].sort();
  const text = f.next(options);
  assert.deepEqual(idleInNext(text, ids), want, text);
  const { code, report } = f.tick(options);
  assert.deepEqual(idleInTick(report, f.p, ids), want, json(report));
  if (want.length) assert.equal(code, 2, json(report));
  return text;
}

function ownerDecidedBehindFrame(f) {
  f.rows(judgeRow(2, { time: at(10), area: "frame" }));
  f.publish("Rule round 2", at(12));
  const frame = pkg("frame", { role: "judge", round: 8, authority: "D-0030", step: "judge-frame" });
  const alpha = pkg("alpha", { round: 8, authority: "D-0031" });
  const bravo = pkg("bravo", { role: "critic", round: 8, authority: "D-0031", files: ["acceptance/bravo/**"] });
  const charlie = pkg("charlie", { round: 8, authority: "D-0030", needs: ["frame"] });
  f.plan("PL-0001", [frame, alpha, bravo, charlie], { scope: "v1/round-8" });
  f.prepare(frame, at(30));
  return ["frame", "alpha", "bravo", "charlie"];
}

function wordedListing(text, id) {
  return itemsOf(text).some(item => mentions(item.lines.join("\n"), [id]).length && item.lines.some(line => WORDED.test(line) && line.includes(id))
    || mentions(item.lines.join("\n"), [id]).length && WORDED.test(item.title));
}

test("R8-A3-01 ordered · flow: lead reconciles a published plan of three authorized packages and starts none of them · loss: stuck", t => {
  const f = mechanisms(t);
  const packages = [pkg("alpha", { round: 8 }), pkg("bravo", { role: "critic", round: 8, authority: "D-0030", files: ["acceptance/bravo/**"] }), pkg("charlie", { role: "judge", round: 8, authority: "D-0030" })];
  f.plan("PL-0001", shuffled(packages, 31), { scope: "v1/round-8" });
  flagged(f, ["alpha", "bravo", "charlie"], ["alpha", "bravo", "charlie"]);
});

test("R8-A3-02 ordered · flow: lead records a hold with its release condition, a hold without one, then revises the plan to move the holds · loss: wrong-result", t => {
  const f = mechanisms(t);
  const ids = ["alpha", "bravo", "charlie"];
  const pending = { hold: "R-0008-judge-frame has not ruled on the derived interface", release: "the R-0008-judge-frame ruling is committed" };
  f.plan("PL-0001", [pkg("alpha", { round: 8, ...pending }), pkg("bravo", { round: 8, hold: "waiting for the frame judge", release: "" }), pkg("charlie", { round: 8 })], { scope: "v1/round-8" });
  flagged(f, ids, ["bravo", "charlie"], { when: at(100) });
  f.plan("PL-0002", [pkg("alpha", { round: 8 }), pkg("bravo", { round: 8, ...pending }), pkg("charlie", { round: 8, hold: "the owner batch on scope is open", release: "the owner's answer to the scope batch is committed" })],
    { supersedes: "PL-0001", when: at(200), scope: "v1/round-8" });
  flagged(f, ids, ["alpha"], { when: at(300) });
});

test("R8-A3-03 ordered · flow: lead prepares one package, records another and leaves a third unstarted · loss: wrong-result", t => {
  const f = mechanisms(t);
  const alpha = pkg("alpha", { round: 8 }), bravo = pkg("bravo", { round: 8 }), charlie = pkg("charlie", { round: 8 }), delta = pkg("delta", { role: "judge", round: 8, authority: "D-0030" });
  f.plan("PL-0001", [alpha, bravo, charlie, delta], { scope: "v1/round-8" });
  f.prepare(alpha, at(30));
  f.prepare(delta, at(31));
  jsonOutput(f.record(bravo, f.prepare(bravo, at(32)), { start: at(40), when: at(45) }));
  assert.deepEqual(Object.fromEntries([...f.ready("PL-0001", { when: at(50) })].map(([id, row]) => [id, row.status])),
    { alpha: "running", bravo: "done", charlie: "ready", delta: "running" });
  flagged(f, ["alpha", "bravo", "charlie", "delta"], ["charlie"]);
});

test("R8-A3-04 ordered · flow: lead plans packages behind a package dependency and an owner batch, then the host fills and empties and the owner answers · loss: wrong-result", t => {
  const f = mechanisms(t);
  const ids = ["alpha", "bravo", "charlie", "delta"];
  const batch = f.sendBatch(1, at(10));
  f.plan("PL-0001", [pkg("alpha", { round: 8 }), pkg("bravo", { round: 8, needs: ["alpha"] }), pkg("charlie", { round: 8, needs: [batch] }), pkg("delta", { role: "judge", round: 8, authority: "D-0030" })], { scope: "v1/round-8" });
  flagged(f, ids, ["alpha", "delta"], { when: at(100) });
  flagged(f, ids, [], { when: at(110), load: crowded });
  flagged(f, ids, ["alpha", "delta"], { when: at(120) });
  f.answer(batch, at(130), "as-recommended");
  f.publish("Record the owner's answer", at(140));
  flagged(f, ids, ["alpha", "charlie", "delta"], { when: at(150) });
});

test("R8-A3-05 ordered · flow: the advancing round is due and its frame judge is running while two owner-decided packages wait unstarted with no recorded hold · loss: stuck", t => {
  const f = mechanisms(t, { cadence: 1 });
  const ids = ownerDecidedBehindFrame(f);
  const text = flagged(f, ids, ["alpha", "bravo"]);
  assert.match(text, /advancing round due/i);
});

test("R8-A3-06 fresh · flow: lead reads next during a due advancing round while owner-decided packages are ready · loss: stuck", t => {
  const f = mechanisms(t, { cadence: 1 });
  ownerDecidedBehindFrame(f);
  const text = f.next();
  const advancing = itemsOf(text).find(item => /advancing (?:round|review) due/i.test(item.title));
  assert.ok(advancing, text);
  const body = advancing.lines.join("\n");
  assert.match(body, /parallel|alongside|meanwhile|concurrent/i);
  assert.equal(offered(text, pkg("alpha", { round: 8 })), true, text);
  assert.equal(offered(text, pkg("bravo", { role: "critic", round: 8 })), true, text);
});

test("R8-A3-07 fresh · flow: lead keeps a superseded plan, a second scope and a plan of the previous phase in the records · loss: wrong-result", t => {
  const f = mechanisms(t);
  const ids = ["alpha", "bravo", "charlie", "delta", "echo"];
  f.plan("PL-0001", [pkg("alpha", { round: 8 }), pkg("bravo", { round: 8 })], { when: at(10), scope: "v1/round-8" });
  f.plan("PL-0002", [pkg("alpha", { round: 8 }), pkg("charlie", { round: 8 })], { supersedes: "PL-0001", when: at(20), scope: "v1/round-8" });
  f.plan("PL-0003", [pkg("delta", { round: 8, files: ["docs/delta/**"] })], { scope: "v1/docs", when: at(30) });
  f.plan("PL-0004", [pkg("echo", { round: 3 })], { scope: "v0/round-3", phaseName: "v0", when: at(40) });
  flagged(f, ids, ["alpha", "charlie", "delta"]);
});

test("R8-A3-08 fresh · flow: lead publishes a plan for an owner-decided package and never writes its task · loss: stuck", t => {
  const f = mechanisms(t);
  const alpha = pkg("alpha", { round: 8 }), bravo = pkg("bravo", { round: 8 }), charlie = pkg("charlie", { round: 8, hold: "the derived interface waits for its ruling", release: "R-0008-judge-frame is committed" });
  f.plan("PL-0001", [alpha, bravo, charlie], { tasks: [bravo, charlie], scope: "v1/round-8" });
  flagged(f, ["alpha", "bravo", "charlie"], ["alpha", "bravo"]);
});

const A_STATES = ["unstarted", "started", "done", "held"];
const B_STATES = ["unstarted", "held"];

function progressOracle(cases, { holds = true, satisfied = ["done"] } = {}) {
  return cases.flatMap(c => [
    ...(c.a === "unstarted" || (!holds && c.a === "held") ? [c.ids[0]] : []),
    ...((c.b === "unstarted" || (!holds && c.b === "held")) && (!c.needs || satisfied.includes(c.a)) ? [c.ids[1]] : []),
  ]).sort();
}

test("R8-A5-05 ordered · flow: lead reconciles every state pair of a package and its dependant, bound 2 packages x 4 states x 2 holds x 2 edges · loss: stuck", t => {
  const f = mechanisms(t);
  const cases = [];
  for (const a of A_STATES) for (const b of B_STATES) for (const needs of [false, true]) {
    const tag = letters(cases.length, 2);
    cases.push({ a, b, needs, ids: [`q${tag}a`, `q${tag}b`] });
  }
  const correct = progressOracle(cases);
  for (const defect of [{ holds: false }, { satisfied: [] }, { satisfied: ["done", "started"] }])
    assert.notDeepEqual(progressOracle(cases, defect), correct, `the bound does not reach ${JSON.stringify(defect)}`);
  const hold = { hold: "an unrelated owner-only choice is open", release: "the owner's answer is committed" };
  const packages = cases.flatMap(c => [
    pkg(c.ids[0], { round: 8, ...(c.a === "held" ? hold : {}) }),
    pkg(c.ids[1], { round: 8, needs: c.needs ? [c.ids[0]] : [], ...(c.b === "held" ? hold : {}) }),
  ]);
  f.plan("PL-0001", shuffled(packages, 55), { scope: "v1/round-8" });
  let second = 60;
  for (const c of cases) {
    if (c.a === "started") f.prepare(packages.find(p => p.id === c.ids[0]), at(second++));
    if (c.a === "done") {
      const item = packages.find(p => p.id === c.ids[0]);
      jsonOutput(f.record(item, f.prepare(item, at(second++)), { start: at(second), when: at(second++) }));
    }
  }
  const statuses = f.ready("PL-0001", { when: at(890) });
  for (const c of cases) {
    const want = { unstarted: "ready", started: "running", done: "done" }[c.a];
    if (want) assert.equal(statuses.get(c.ids[0]).status, want, json(statuses.get(c.ids[0])));
    if (c.b === "unstarted") assert.equal(statuses.get(c.ids[1]).status, c.needs && c.a !== "done" ? "waiting" : "ready", json(statuses.get(c.ids[1])));
  }
  flagged(f, cases.flatMap(c => c.ids), correct, { when: at(900) });
});

test("R9-A2-01 ordered · flow: lead holds packages on a worded release, a batch ID and a record ID, then the owner answers and the frame ruling lands · loss: stuck", t => {
  const f = mechanisms(t);
  const batch = f.sendBatch(1, at(10));
  const ids = ["alpha", "bravo", "charlie", "delta"];
  f.plan("PL-0001", [
    pkg("alpha", { hold: "the owner's scope answer is open", release: "after the owner answers the scope batch" }),
    pkg("bravo", { hold: "the owner's scope answer is open", release: batch }),
    pkg("charlie", { hold: "the frame ruling is pending", release: "R-0009-judge-frame" }),
    pkg("delta"),
  ], { when: at(20) });
  const first = f.next({ when: at(100) });
  assert.deepEqual(idleInNext(first, ids), ["delta"], first);
  assert.ok(wordedListing(first, "alpha"), `the worded hold of alpha is silent:\n${first}`);
  for (const id of ["bravo", "charlie"]) assert.ok(!wordedListing(first, id), `${id} holds on a computed release:\n${first}`);
  f.answer(batch, at(130), "as-recommended");
  f.handoffs({ round: 9, step: "judge-frame", time: at(140) });
  f.publish("Record the owner's answer and the frame ruling", at(150));
  const second = f.next({ when: at(200) });
  assert.deepEqual(idleInNext(second, ids), ["bravo", "charlie", "delta"], second);
  for (const id of ["bravo", "charlie", "delta"]) assert.ok(offered(second, pkg(id)), `${id} is released but no start command is offered:\n${second}`);
  assert.ok(wordedListing(second, "alpha"), `the worded hold of alpha went silent after its condition was met:\n${second}`);
  put(f.p.records, "decisions/D-0041.md", "# D-0041 Keep the release notes short\n\nid: D-0041\nby: lead\nstatus: active\n");
  f.publish("An unrelated decision", at(250));
  const third = f.next({ when: at(300) });
  assert.ok(wordedListing(third, "alpha"), `the worded hold of alpha is not listed on a later reconciliation:\n${third}`);
});

test("R9-A2-02 fresh · flow: lead writes a release that joins a record ID with words, an ISO time and capacity, and the conditions come true · loss: stuck", t => {
  const f = mechanisms(t);
  const ids = ["echo", "foxtrot", "golf"];
  const until = at(250);
  f.plan("PL-0001", [
    pkg("echo", { hold: "the frame ruling and the owner's agreement", release: "R-0009-judge-frame, and the owner agrees" }),
    pkg("foxtrot", { hold: "the release window opens later", release: until }),
    pkg("golf", { hold: "the host is busy with suites", release: "capacity" }),
  ], { when: at(20) });
  const busy = f.next({ when: at(100), load: crowded });
  assert.deepEqual(idleInNext(busy, ids), [], busy);
  assert.ok(wordedListing(busy, "echo"), busy);
  for (const id of ["foxtrot", "golf"]) assert.ok(!wordedListing(busy, id), `${id}:\n${busy}`);
  f.handoffs({ round: 9, step: "judge-frame", time: at(140) });
  f.publish("Record the frame ruling", at(150));
  const free = f.next({ when: at(300) });
  assert.deepEqual(idleInNext(free, ids), ["foxtrot", "golf"], free);
  assert.ok(wordedListing(free, "echo"), `a release that is partly words was treated as computed:\n${free}`);
  assert.ok(!offered(free, pkg("echo")), free);
});

test("R9-A2-03 ordered · flow: unattended heartbeat reconciles a worded hold on successive ticks beside a computed hold · loss: stuck", t => {
  const f = mechanisms(t);
  f.plan("PL-0001", [pkg("alpha", { hold: "release review", release: "after the release review agrees" }), pkg("bravo", { hold: "frame review", release: "R-0009-judge-frame" })]);
  for (const when of [at(100), at(200)]) {
    const text = json(f.tick({ when }).report);
    assert.ok(text.includes("alpha"), text);
    assert.match(text, /unchecked|awaiting.review|cannot.be.checked|release.in.words/i);
  }
});

const sha256 = data => createHash("sha256").update(data).digest("hex");
const canonicalJson = v => (v === null || typeof v !== "object" ? JSON.stringify(v) : Array.isArray(v) ? `[${v.map(canonicalJson).join(",")}]`
  : `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`);
const C7_AGENTS = {
  reviewer: { runner: "paseo", provider: "claude", model: "claude-opus-4-6" },
  actor: { runner: "paseo", provider: "claude", model: "claude-opus-4-6" },
  critic: { runner: "paseo", provider: "codex", model: "gpt-5.4" },
  judge: { runner: "paseo", provider: "codex", model: "gpt-5.4" },
};

function activate(f) {
  installCertifiedEngines(f.p.records, f.p.config);
  f.publish("Install certified engines", at(5));
  status(f.w.run("records-check.mjs", ["--repo", f.p.records, "--activate-authority", "--write"], { at: at(6) }), 0);
}

function compileActivatedPlan(f, { round, suffix, planId, scope, featureId, packages }) {
  const extraEnv = hostMeasurement(f.w, room);
  const { revRec, jRec } = runAdmittedChain({
    run: (s, a, o = {}) => f.w.run(s, a, { at: at(10 + round), ...o }), configPath: f.p.config, dir: f.w.dir,
    round, suffix, providerMode: "claude-codex", extraEnv,
    proposal: { schema: "self-loop-proposal/v1", sourceWords: [], sourceDecisions: ["D-0030"], scope, feature: { id: featureId, title: scope }, claims: [sampleClaim("C1", ["D-0030"])], packages },
  });
  status(f.w.run("blueprint.mjs", ["publish", "--records", f.p.records, "--ruling", jRec.id, "--feature", featureId, "--phase", "v1", "--title", scope, "--write"], { at: at(12 + round) }), 0);
  f.publish(`Publish ${featureId}`, at(13 + round));
  status(f.w.run("plan.mjs", ["compile", "--records", f.p.records, "--from", revRec.id, "--ruling", jRec.id, "--plan", planId, "--scope", scope, "--phase", "v1", "--write"], { at: at(14 + round) }), 0);
  return f.publish(`Commit ${planId}`, at(15 + round));
}

function recordScopeChain(f, { word, intakeDigest, graphDigest, impact, packages = [], features = [], files = [], disposition = "KEEP", round = 10, suffix = "a" }) {
  const revStep = `reviewer-distill-${suffix}`, jStep = `judge-frame-scope-${suffix}`, extraEnv = hostMeasurement(f.w, room);
  const revPrep = jsonOutput(f.w.run("call.mjs", [f.p.config, "reviewer", "--round", String(round), "--step", revStep, "--render-task", "--prepare"], { at: at(200 + round), extraEnv }));
  const row = { id: word.id, wordSha256: word.sha256, intakeDigest, graphDigest, impact, packages, features, files, basis: "verified scope evidence" };
  put(revPrep.ws, "out/proposal.json", json({
    schema: "self-loop-proposal/v1", sourceWords: [word.id], sourceDecisions: [], claims: [], packages: [],
    noChangeReason: "Scope isolation pending owner decision.", wordScopes: [row],
  }));
  put(revPrep.ws, "out/report.md", "Scope assessment.\n");
  const revSid = `s-${round}-${revStep}`;
  const revTr = put(f.w.dir, `${revSid}.jsonl`, jsonl(
    { timestamp: at(210 + round), type: "user", sessionId: revSid, cwd: revPrep.ws, message: { role: "user", content: revPrep.prompt } },
    { timestamp: at(211 + round), type: "assistant", sessionId: revSid, message: { role: "assistant", model: "claude-opus-4-6", content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" } },
  ));
  const revRec = jsonOutput(f.w.run("call.mjs", [f.p.config, "record", "--ws", revPrep.ws, "--session", revSid, "--transcript", revTr], { at: at(215 + round), extraEnv }));
  const jPrep = jsonOutput(f.w.run("call.mjs", [f.p.config, "judge", "--round", String(round), "--step", jStep, "--proposal", revRec.id, "--render-task", "--prepare"], { at: at(220 + round), extraEnv }));
  const callMeta = JSON.parse(readFileSync(join(jPrep.ws, "call.json"), "utf8"));
  put(jPrep.ws, "out/ruling.json", json({
    schema: "self-loop-ruling/v1", proposalHandoff: revRec.id, proposalDigest: callMeta.proposalDigest,
    wordAssessments: [], claimRulings: [], admittedClaimIds: [],
    scopeRulings: [{ id: word.id, scopeDigest: sha256(canonicalJson(row)), disposition, basis: "verified" }],
  }));
  put(jPrep.ws, "out/report.md", "VERDICT: CONTINUE\n");
  put(jPrep.ws, "out/public.md", "VERDICT: CONTINUE\n");
  const jSid = `s-${round}-${jStep}`;
  const jTr = put(f.w.dir, `${jSid}.jsonl`, jsonl(
    { timestamp: at(225 + round), type: "session_meta", payload: { cwd: jPrep.ws, id: jSid } },
    { timestamp: at(225 + round), type: "turn_context", payload: { model: "gpt-5.4" } },
    { timestamp: at(225 + round), type: "event_msg", payload: { type: "user_message", message: jPrep.prompt } },
    { timestamp: at(226 + round), type: "event_msg", payload: { type: "task_complete" } },
  ));
  return { revPrep, jPrep, jRes: f.w.run("call.mjs", [f.p.config, "record", "--ws", jPrep.ws, "--session", jSid, "--transcript", jTr], { at: at(230 + round), extraEnv }) };
}

test("R93-C7-01 ordered · flow: substantive undecided word freezes globally until verified local scope ruling isolates affected track and dependents while unrelated track runs and debt stays open · loss: stuck", t => {
  const f = mechanisms(t, { agents: C7_AGENTS }), extraEnv = hostMeasurement(f.w, room);
  activate(f);
  const preWordView = compileActivatedPlan(f, {
    round: 2, suffix: "csone", planId: "PL-0001", scope: "v1/scoped-freeze", featureId: "F-0021",
    packages: [
      { id: "alpha", role: "actor", handoff: "R-0009-actor-alpha", authority: ["D-0030"], goal: "Deliver alpha", files: ["src/alpha.mjs"], interface: "F-0021", needs: [], acceptance: "pass", claims: ["C1"] },
      { id: "alpha-dep", role: "actor", handoff: "R-0009-actor-alphadep", authority: ["D-0030"], goal: "Deliver alpha-dep", files: ["src/alpha-dep.mjs"], interface: "F-0021", needs: ["alpha"], acceptance: "pass", claims: ["C1"] },
      { id: "alpha-rev", role: "critic", handoff: "R-0009-critic-alpharev", authority: ["D-0030"], goal: "Review alpha", files: [], interface: "F-0021", needs: ["alpha-dep"], reviews: ["alpha", "alpha-dep"], acceptance: "pass", claims: ["C1"] },
      { id: "bravo", role: "actor", handoff: "R-0009-actor-bravo", authority: ["D-0030"], goal: "Deliver bravo", files: ["src/bravo.mjs"], interface: "F-0021", needs: [], acceptance: "pass", claims: ["C1"] },
      { id: "bravo-rev", role: "critic", handoff: "R-0009-critic-bravorev", authority: ["D-0030"], goal: "Review bravo", files: [], interface: "F-0021", needs: ["bravo"], reviews: ["bravo"], acceptance: "pass", claims: ["C1"] },
    ],
  });
  const text = "Change alpha retry semantics before landing alpha.";
  const word = { id: "W-c7a1b2c3d4", time: at(50), source: "claude", session: "lead-s1", text, sha256: sha256(text), ordinal: 1 };
  put(f.p.records, wordsPath, jsonl(word));
  f.publish("Capture substantive word", at(55));
  status(f.w.run("owner-words.mjs", ["intake", "--records", f.p.records, "--id", word.id, "--status", "received", "--json"], { at: at(60) }), 0);

  status(f.w.run("plan.mjs", ["validate", join(f.p.records, "plans/PL-0001.md"), "--records", f.p.records]), 1);
  const globReady = f.ready("PL-0001", { when: at(70) });
  assert.equal(globReady.get("alpha").status, "waiting");
  assert.equal(globReady.get("bravo").status, "waiting");

  const distPrep = jsonOutput(f.w.run("call.mjs", [f.p.config, "reviewer", "--round", "10", "--step", "reviewer-distill-probe", "--render-task", "--prepare"], { at: at(80), extraEnv }));
  const scopeInputsPath = join(distPrep.ws, "scope-inputs.json");
  assert.ok(existsSync(scopeInputsPath) && (statSync(scopeInputsPath).mode & 0o222) === 0, "reviewer-distill must get read-only scope-inputs.json");
  const scopeInputs = JSON.parse(readFileSync(scopeInputsPath, "utf8"));
  assert.match(String(scopeInputs.graphDigest ?? ""), /^[0-9a-f]{64}$/);
  const wInput = (scopeInputs.words ?? []).find(x => x.id === word.id);
  assert.ok(wInput && /^[0-9a-f]{64}$/.test(wInput.intakeDigest ?? ""), json(scopeInputs));
  status(f.w.run("call.mjs", [f.p.config, "cancel", "--ws", distPrep.ws, "--reason", "probe"]), 0);

  const { jPrep, jRes } = recordScopeChain(f, { word, intakeDigest: wInput.intakeDigest, graphDigest: scopeInputs.graphDigest, impact: "local", packages: ["PL-0001/alpha"], round: 11, suffix: "local" });
  status(jRes, 0);
  assert.ok(existsSync(join(jPrep.ws, "scope-inputs.json")), "judge-frame must get scope-inputs.json");

  status(f.w.run("plan.mjs", ["validate", join(f.p.records, "plans/PL-0001.md"), "--records", f.p.records]), 0);
  const locReady = f.ready("PL-0001", { when: at(300) });
  assert.equal(locReady.get("bravo").status, "ready", json(locReady.get("bravo")));
  for (const heldId of ["alpha", "alpha-dep", "alpha-rev"]) {
    const row = locReady.get(heldId);
    assert.equal(row.status, "waiting", `${heldId}: ${json(row)}`);
    assert.ok(row.holds.some(h => h.kind === "word" && h.target === word.id && h.path?.length), `${heldId}: ${json(row)}`);
    assert.equal(row.command, undefined, `${heldId} must withhold command`);
  }
  status(f.w.run("call.mjs", [f.p.config, "actor", "--round", "9", "--step", "actor-alpha", "--plan", "PL-0001", "--package", "alpha", "--view", preWordView, "--render-task", "--prepare"], { extraEnv }), 7);
  const freePrep = jsonOutput(f.w.run("call.mjs", [f.p.config, "actor", "--round", "9", "--step", "actor-bravo", "--plan", "PL-0001", "--package", "bravo", "--render-task", "--prepare"], { extraEnv }));
  assert.equal(existsSync(join(freePrep.ws, "scope-inputs.json")), false, "actor must never get scope-inputs.json");
  status(f.w.run("owner-words.mjs", ["open", "--records", f.p.records, "--json"]), 2);
  status(f.w.run("call.mjs", [f.p.config, "cancel", "--ws", freePrep.ws, "--reason", "reconcile"]), 0);

  const { jRec: jGraph } = runAdmittedChain({
    run: (s, a, o = {}) => f.w.run(s, a, { at: at(340), ...o }), configPath: f.p.config, dir: f.w.dir,
    round: 12, suffix: "cstwo", providerMode: "claude-codex", extraEnv,
    proposal: { schema: "self-loop-proposal/v1", sourceWords: [], sourceDecisions: ["D-0030"], feature: { id: "F-0022", title: "Graph delta" }, claims: [sampleClaim("C1", ["P-0001", "D-0030"])] },
  });
  status(f.w.run("blueprint.mjs", ["publish", "--records", f.p.records, "--ruling", jGraph.id, "--feature", "F-0022", "--phase", "v1", "--title", "Graph delta", "--write"], { at: at(345) }), 0);
  f.publish("Publish F-0022 to revise graph", at(350));
  assert.equal(f.ready("PL-0001", { when: at(360) }).get("bravo").status, "waiting", "graph revision must invalidate prior graphDigest and fall back to global hold");
});

test("R93-C7-02 fresh · flow: local scope ruling propagates across plans via overlapping write domain and cross-plan handoff dependency while unrelated second plan track stays ready · loss: false-verdict", t => {
  const f = mechanisms(t, { agents: C7_AGENTS }), extraEnv = hostMeasurement(f.w, room);
  activate(f);
  compileActivatedPlan(f, {
    round: 2, suffix: "cpa", planId: "PL-0001", scope: "v1/plan-a", featureId: "F-0023",
    packages: [
      { id: "alpha", role: "actor", handoff: "R-0009-actor-alpha", authority: ["D-0030"], goal: "Deliver alpha", files: ["src/shared.mjs"], interface: "F-0023", needs: [], acceptance: "pass", claims: ["C1"] },
      { id: "alpha-rev", role: "critic", handoff: "R-0009-critic-alpha", authority: ["D-0030"], goal: "Review alpha", files: [], interface: "F-0023", needs: ["alpha"], reviews: ["alpha"], acceptance: "pass", claims: ["C1"] },
    ],
  });
  const aPrep = jsonOutput(f.w.run("call.mjs", [f.p.config, "actor", "--round", "9", "--step", "actor-alpha", "--plan", "PL-0001", "--package", "alpha", "--render-task", "--prepare"], { at: at(22), extraEnv }));
  jsonOutput(f.record(pkg("alpha", { round: 9 }), aPrep, { start: at(23), when: at(24) }));
  compileActivatedPlan(f, {
    round: 3, suffix: "cpb", planId: "PL-0002", scope: "v1/plan-b", featureId: "F-0024",
    packages: [
      { id: "overlap", role: "actor", handoff: "R-0010-actor-overlap", authority: ["D-0030"], goal: "Overlap shared", files: ["src/shared.mjs"], interface: "F-0024", needs: [], acceptance: "pass", claims: ["C1"] },
      { id: "cross-dep", role: "actor", handoff: "R-0010-actor-crossdep", authority: ["D-0030"], goal: "Cross dep", files: ["src/cross.mjs"], interface: "F-0024", needs: ["R-0009-actor-alpha"], acceptance: "pass", claims: ["C1"] },
      { id: "free-track", role: "actor", handoff: "R-0010-actor-free", authority: ["D-0030"], goal: "Free track", files: ["src/free.mjs"], interface: "F-0024", needs: [], acceptance: "pass", claims: ["C1"] },
      { id: "cpb-rev", role: "critic", handoff: "R-0010-critic-cpb", authority: ["D-0030"], goal: "Review b", files: [], interface: "F-0024", needs: ["overlap", "cross-dep", "free-track"], reviews: ["overlap", "cross-dep", "free-track"], acceptance: "pass", claims: ["C1"] },
    ],
  });
  const text = "Hold shared.mjs interface until clarified.";
  const word = { id: "W-c7c0551234", time: at(40), source: "claude", session: "lead-s1", text, sha256: sha256(text), ordinal: 1 };
  put(f.p.records, wordsPath, jsonl(word));
  f.publish("Capture cross-plan word", at(45));
  status(f.w.run("owner-words.mjs", ["intake", "--records", f.p.records, "--id", word.id, "--status", "received", "--json"], { at: at(50) }), 0);

  const probePrep = jsonOutput(f.w.run("call.mjs", [f.p.config, "reviewer", "--round", "11", "--step", "reviewer-distill-cp", "--render-task", "--prepare"], { at: at(60), extraEnv }));
  const inputs = JSON.parse(readFileSync(join(probePrep.ws, "scope-inputs.json"), "utf8"));
  status(f.w.run("call.mjs", [f.p.config, "cancel", "--ws", probePrep.ws, "--reason", "probe"]), 0);
  const wInput = (inputs.words ?? []).find(x => x.id === word.id);
  status(recordScopeChain(f, { word, intakeDigest: wInput.intakeDigest, graphDigest: inputs.graphDigest, impact: "local", packages: ["PL-0001/alpha"], round: 12, suffix: "cross" }).jRes, 0);

  const p2 = f.ready("PL-0002", { when: at(300) });
  for (const heldId of ["overlap", "cross-dep"]) {
    assert.equal(p2.get(heldId).status, "waiting", json(p2.get(heldId)));
    assert.ok(p2.get(heldId).holds.some(h => h.kind === "word" && h.target === word.id), json(p2.get(heldId)));
  }
  assert.equal(p2.get("free-track").status, "ready", json(p2.get("free-track")));
});

test("R93-C9-10 ordered · flow: every actual meta command emitted by next launches via --render-task without tasks/ writes, preserves pre-cut reader, and refuses mutated --task after activation · loss: stuck", t => {
  const f = mechanisms(t, { cadence: 1, agents: C7_AGENTS }), extraEnv = hostMeasurement(f.w, room);
  const preTask = put(f.w.dir, "pre-cut-meta.md", "Pre-cut review.\nfeatures: none\n");
  const prePrep = jsonOutput(f.w.run("call.mjs", [f.p.config, "reviewer", "--round", "19", "--step", "reviewer-frame-pre", "--task", preTask, "--prepare"], { at: at(2), extraEnv }));
  status(f.w.run("call.mjs", [f.p.config, "cancel", "--ws", prePrep.ws, "--reason", "pre-cut control"]), 0);

  const cfg = JSON.parse(readFileSync(f.p.config, "utf8"));
  cfg.cadence = { adversarial: 1, deliveries: 1 };
  put(f.p.records, "loop.json", json(cfg));
  const head = f.w.git(f.p.product, "rev-parse", "HEAD");
  const wText = "Retain strict meta rendering.";
  put(f.p.records, wordsPath, jsonl({ id: "W-a000000001", time: at(10), source: "claude", session: "lead-s1", text: wText, sha256: sha256(wText), ordinal: 1 }));
  f.rows(judgeRow(2, { time: at(10), area: "core", verdict: "CONTINUE", ci: "absent", commit: head }));
  put(f.p.records, "rounds/0002-actor-ap.md", "# R-0002-actor-ap\n\nAPPEAL: keep-minimal\n");
  const prevH = readFileSync(join(f.p.records, "metrics/handoffs.jsonl"), "utf8");
  put(f.p.records, "metrics/handoffs.jsonl", prevH + jsonl({
    id: "R-0002-actor-ap", round: 2, phase: "v1", role: "actor", step: "actor-ap", time: at(15), attempt: 1,
    agent: { runner: "paseo:claude", model: "claude-opus-4-6", session: "s-ap" }, view: f.w.git(f.p.records, "rev-parse", "HEAD"),
    features: ["F-0012"], briefs: [], task: sha256("ap"), product: { base: head, commit: head }, exit: 0,
    audit: { violations: 0 }, record: "rounds/0002-actor-ap.md", files: ["rounds/0002-actor-ap.md"],
  }));
  activate(f);

  const nextOut = f.next({ when: at(100) });
  const commands = [...new Set(nextOut.split("\n").map(s => s.trim()).filter(s => /^node .*call\.mjs .* --round /.test(s)))];
  assert.ok(commands.length >= 7, nextOut);
  assert.ok(commands.every(c => / --render-task\b/.test(c) && / --prepare$/.test(c) && !/ --task\b|tasks\//.test(c)), nextOut);
  assert.ok(commands.some(c => /--step reviewer-plan\b/.test(c)) && !commands.some(c => / judge --round \d+ --step judge(?!-frame)\b/.test(c)), nextOut);
  assert.equal(existsSync(join(f.p.records, "plans")), false);
  const steps = new Set();
  for (const command of commands) {
    const prep = f.w.runSuggested(command, { at: at(200), extraEnv: { ...f.w.extraEnv, ...extraEnv } });
    status(prep, 0, `${command}\n${prep.stderr}`);
    const p1 = JSON.parse(prep.stdout), rendered = readFileSync(join(p1.ws, "task.md"), "utf8");
    const { step } = JSON.parse(readFileSync(join(p1.ws, "call.json"), "utf8"));
    steps.add(step);
    assert.ok(rendered.includes(`base: ${head}`), `${step}: ${rendered}`);
    if (step === "reviewer-frame") {
      put(p1.ws, "out/report.md", "Meta recorded.\n");
      const sid = "s-c910-rf", tr = put(f.w.dir, `${sid}.jsonl`, jsonl(
        { timestamp: at(210), type: "user", sessionId: sid, cwd: p1.ws, message: { role: "user", content: p1.prompt } },
        { timestamp: at(211), type: "assistant", sessionId: sid, message: { role: "assistant", model: "claude-opus-4-6", content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" } },
      ));
      assert.equal(jsonOutput(f.w.run("call.mjs", [f.p.config, "record", "--ws", p1.ws, "--session", sid, "--transcript", tr], { at: at(212), extraEnv })).task, sha256(rendered));
    } else status(f.w.run("call.mjs", [f.p.config, "cancel", "--ws", p1.ws, "--reason", "matrix"]), 0);
    const mutated = put(f.w.dir, `bad-${step}.md`, rendered + "\nSMUGGLED_DIRECTIVE\n");
    status(f.w.runSuggested(command.replace("--render-task", `--task ${JSON.stringify(mutated)}`), { at: at(220), extraEnv: { ...f.w.extraEnv, ...extraEnv } }), 7);
  }
  assert.deepEqual(steps, new Set(["reviewer-distill", "reviewer-frame", "reviewer-frame-blind", "judge-frame", "reviewer-architecture", "reviewer-diagnosis", "reviewer-plan"]));
  assert.equal(existsSync(join(f.p.workDir, "tasks")), false);
});
