// F-0027, D-0070, D-0031, D-0015
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { ANSWERS, batchesFrom, parseEvents, replacementProblems } from "../decisions.mjs";
import { verbatimRecord } from "../lib/blockers.mjs";
import { decisionState, renderOwnerDecision } from "../lib/decision-proof.mjs";
import { HANDOFFS } from "../lib/handoff.mjs";
import { phaseMetrics } from "../lib/owner-metrics.mjs";
import { WORDS, numberWords } from "../lib/owner-words-core.mjs";
import { canonical } from "../lib/plan-time-evidence.mjs";
import { recordsSnapshot } from "../lib/records-commit.mjs";
import { renderMetaTask } from "../lib/task-render.mjs";
import { commitAll, git, initGitRepo, makeHandoff, runNode, sha256, writeFiles } from "./helpers.mjs";

const batch = "B-0001", file = "owner/" + batch + ".md";
const json = v => JSON.stringify(v) + "\n";
const question = { question: "Which track?", options: ["Local", "Global"], recommendation: "Local" };
const second = { question: "Which timing?", options: ["Now", "Later"], recommendation: "Now", dependsOn: 1, ifOther: { Global: "Later" } };
const time = "2030-01-01T00:00:00Z";

function fixture(t, questions = [question], change = () => {}, initial = {}) {
  const product = initGitRepo({ README: "p" }, { t });
  const base = git(product, "rev-parse", "HEAD");
  const repo = initGitRepo({ "loop.json": { product, phase: "v1" }, ...initial }, { t });
  const bytes = json({ questions }), path = "evidence/0001/reviewer-frame-1/out/decisions.json";
  const h = makeHandoff({ role: "reviewer", step: "reviewer-frame", exit: 0, view: git(repo, "rev-parse", "HEAD"),
    artifacts: [{ path, sha256: sha256(bytes), schema: "self-loop-decisions/v1" }] });
  h.files.push(path);
  change(h);
  const save = files => { writeFiles(repo, files); return commitAll(repo); };
  const anchor = save({ [h.record]: "# " + h.id, [path]: bytes, [HANDOFFS]: json(h) });
  save({ "loop.json": { product, phase: "v1", authorityCut: { schema: "self-loop-authority/v1", product: base, records: anchor } } });
  const run = (status, verb, ...args) => {
    const r = runNode("decisions.mjs", [verb, "--records", repo, ...args]);
    assert.equal(r.status, status, r.stdout + r.stderr);
    return r.stdout;
  };
  const send = (status = 0, from = h.id, name = path, phase = "v1") =>
    run(status, "send", "--from", from, "--phase", phase, "--file", join(repo, name));
  const read = path => existsSync(join(repo, path)) ? readFileSync(join(repo, path), "utf8") : "";
  const capture = (text, overrides = {}) => {
    const [w] = numberWords("human", [{ time, text }], "claude");
    const word = { ...w, ...overrides };
    const sourceCommit = save({ [WORDS]: read(WORDS) + json(word) });
    return { ...word, sourceCommit };
  };
  const answer = (id, status = 0, ...extra) => run(status, "answer", "--batch", batch, "--word", id, ...extra);
  const state = () => recordsSnapshot(repo);
  const inspect = () => decisionState(state())[0];
  const commit = () => commitAll(repo);
  return { repo, base, h, path, bytes, save, read, send, run, capture, answer, state, inspect, commit };
}

test("the original sender, exact committed bytes, ordered fields and attempt membership are mandatory", t => {
  const f = fixture(t, [question, second]);
  f.send(2, "lead");
  f.send(2, f.h.id, f.path, "other");
  for (const body of [f.bytes + " ", f.bytes.replace('"recommendation":"Local"', '"recommendation":"Global"'),
    f.bytes.replace("Later", "Much later"), f.bytes.replace("Which timing?", "Why?")]) {
    writeFiles(f.repo, { copy: body });
    f.send(2, f.h.id, "copy");
  }
  symlinkSync(f.path, join(f.repo, "link"));
  f.send(2, f.h.id, "link");
  rmSync(join(f.repo, "link"));
  assert.equal(f.read(file), "");
  f.send();
  f.commit();
  assert.equal(f.inspect().batchDigest, sha256(f.read(file)));
  f.save({ [file]: f.read(file) + "changed" });
  assert.throws(() => f.inspect(), /changed/);
  for (const change of [h => h.exit = 1, h => h.files.pop(), h => h.artifacts[0].sha256 = "0".repeat(64)])
    fixture(t, [question], change).send(2);
});

test("only a committed human word after the batch is usable, with byte-identical replay and stable decision allocation", t => {
  const f = fixture(t);
  const pre = f.capture(batch + ": Global");
  f.send();
  f.commit();
  const answeredAt = f.state();
  f.answer(pre.id, 2);
  f.answer("W-1122334455", 2);
  f.answer(f.capture("B-0002: Local").id, 2);
  for (const [key, value] of [["source", "agent"], ["time", "2000-01-01T00:00:00Z"], ["pending", true], ["sha256", "a".repeat(64)]]) {
    const bad = f.capture("bad " + key, { [key]: value });
    f.answer(bad.id, 2);
  }
  assert.equal(f.read(ANSWERS), "");
  f.run(0, "answer", "--batch", batch, "--words", "Local", "--outcome", "as-recommended");
  f.commit();
  assert.equal(f.inspect().answered, false);
  const ambiguous = f.capture("Maybe Local, but ask tomorrow.");
  f.answer(ambiguous.id, 0, "--outcome", "as-recommended");
  f.commit();
  assert.equal(f.inspect().answered, false);
  const w = f.capture("  " + batch + ": Local\n");
  f.answer(w.id, 64, "--words", w.text);
  const event = JSON.parse(f.answer(w.id));
  assert.deepEqual([event.sourceCommit, event.words, event.wordSha256], [w.sourceCommit, w.text, w.sha256]);
  const before = f.read(ANSWERS);
  f.answer(w.id);
  assert.equal(f.read(ANSWERS), before);
  f.commit();
  f.answer(w.id);
  assert.equal(f.read(ANSWERS), before);
  assert.equal(f.inspect().answered, true);
  assert.equal(decisionState(answeredAt)[0].answered, false);
  const options = { batch, item: 1, word: w.id };
  const render = () => renderOwnerDecision(f.state(), options);
  const args = ["render-decision", "--batch", batch, "--item", "1", "--word", w.id];
  f.run(64, ...args, "--option", "Global");
  f.run(2, ...args.slice(0, -1), ambiguous.id);
  f.save({ "decisions/D-0032.md": "# D-0032" });
  rmSync(join(f.repo, "decisions/D-0032.md"));
  f.commit();
  const decision = render();
  assert.equal(decision.path, "decisions/D-0033.md");
  assert.equal(f.run(0, ...args), decision.text);
  assert.ok(decision.text.endsWith("\n") && !decision.text.includes(ambiguous.text));
  assert.equal(JSON.parse(decision.text.trim().split("\n").at(-1)).option, "Local");
  f.save({ [decision.path]: decision.text });
  f.save({ "decisions/D-0034.md": "# D-0034" });
  assert.deepEqual(render(), decision);
  const state = f.state();
  const edited = before.replace('"option":"Local"', '"option":"Global"');
  assert.notEqual(edited, before);
  const candidate = { ...state, read: p => p === ANSWERS ? edited : state.read(p) };
  assert.ok(replacementProblems(parseEvents(edited), { state, candidate }).length);
  f.save({ [ANSWERS]: edited });
  assert.throws(render, /append-only/);
});

test("partial answers retain earlier selections, apply dependencies, and cannot silently reverse a choice", t => {
  const f = fixture(t, [question, second]);
  f.send();
  f.commit();
  const one = f.capture(batch + ": 1. Global");
  f.answer(one.id);
  f.commit();
  assert.equal(f.inspect().answered, false);
  assert.deepEqual(f.inspect().items.map(i => i.status), ["selected", "unresolved"]);
  assert.deepEqual(phaseMetrics(f.repo, "v1").ownerWaiting.open, [batch]);
  const another = f.capture(batch + ": Local");
  f.answer(another.id, 2);
  const two = f.capture(batch + ": 2. Later");
  f.answer(two.id);
  f.commit();
  assert.deepEqual(batchesFrom(f.state())[0].items.map(i => i.option), ["Global", "Later"]);
  assert.equal(f.inspect().answered, true);
  assert.match(f.run(0, "status"), /B-0001 answered/);
  assert.equal(phaseMetrics(f.repo, "v1").batchesAnswered, 1);
  const g = fixture(t, [{ ...question, recommendation: "Global" }, second]);
  g.send();
  g.commit();
  g.answer(g.capture(batch + ": all as recommended").id);
  g.commit();
  assert.deepEqual(g.inspect().items.map(i => i.option), ["Global", "Later"]);
});

function admission(f, w, items, round, bad = {}) {
  const claims = items.map(({ index }) => ({ claimId: "C" + index, sourceRefs: [w.id], necessity: "resolve the item",
    costOfInaction: "remains open", simplestAlternative: "ask again", falsifier: "wrong choice", minVerification: "review",
    scope: "answer", externalContract: "map the option", openValueQuestions: [] }));
  const proposal = { schema: "self-loop-proposal/v1", sourceWords: [w.id], sourceDecisions: [], claims,
    answerItems: { batch, word: w.id, wordSha256: w.sha256, batchDigest: sha256(f.read(file)),
      items: items.map((item, i) => ({ ...item, claimId: claims[i].claimId })), ...bad } };
  const emit = (role, step, n, data, binding = {}) => {
    const num = String(n).padStart(4, "0");
    const tag = (role === "judge" ? "sealed/judge/" : "evidence/") + num + "/" + step + "-1";
    const path = tag + "/out/" + (role === "judge" ? "ruling" : "proposal") + ".json";
    const agent = { runner: "custom", model: role, vendor: role, session: "session-" + n };
    const task = renderMetaTask({ step, base: f.base, ...binding });
    const auditFile = tag + "-audit.json";
    const h = makeHandoff({ role, step, round: n, view: f.state().head, exit: 0, task: sha256(task),
      product: { base: f.base, commit: f.base }, agent, audit: { file: auditFile, violations: 0 },
      artifacts: [{ path, sha256: sha256(json(data)), schema: data.schema }] });
    const full = role === "judge" ? tag + ".md" : h.record;
    h.files.push(auditFile, path);
    if (full !== h.record) h.files.push(full);
    const audit = { id: h.id, role, attempt: 1, exit: 0, agent, violations: [] };
    const record = verbatimRecord(["# " + h.id, "", "phase: v1", "role: " + role, "agent: custom", "view: records@" + h.view], task, "done");
    f.save({ [h.record]: "# " + h.id, [full]: record, [auditFile]: audit,
      [path]: json(data), [HANDOFFS]: f.read(HANDOFFS) + json(h) });
    return h.id;
  };
  const proposalHandoff = emit("reviewer", "reviewer-frame", round, proposal);
  const binding = { proposalHandoff, proposalDigest: sha256(canonical(proposal)) };
  return emit("judge", "judge-frame", round + 1, { schema: "self-loop-ruling/v1", ...binding,
    wordAssessments: [{ id: w.id, assessment: "captured", basis: "owner words" }],
    claimRulings: claims.map(({ claimId }) => ({ claimId, inference: "SOUND", disposition: "KEEP", basis: "verified" })),
    admittedClaimIds: claims.map(c => c.claimId) }, binding);
}

test("an independently admitted mapping closes mixed items, withdrawal revokes, and supersession is explicit", t => {
  const f = fixture(t, [question, second]);
  f.send();
  f.commit();
  const w = f.capture("Local only, reject the timing change. Private aside.");
  const items = [{ index: 1, option: "Local" }, { index: 2, status: "rejected" }];
  f.answer(w.id);
  f.commit();
  const wrong = admission(f, w, items, 2, { batchDigest: sha256("other") });
  f.answer(w.id, 2, "--ruling", wrong);
  const ruling = admission(f, w, items, 4);
  f.answer(w.id, 0, "--ruling", ruling);
  f.commit();
  assert.equal(f.inspect().answered, true);
  const render = (word, item = 1) => renderOwnerDecision(f.state(), { batch, item, word }).text;
  assert.ok(render(w.id).includes(ruling) && !render(w.id).includes("Private aside"));
  assert.throws(() => render(w.id, 2), /positive/);
  const correction = f.capture("Instead I choose global.");
  const revise = { index: 1, option: "Global" };
  f.answer(correction.id, 2, "--ruling", admission(f, correction, [revise], 6));
  f.answer(correction.id, 0, "--ruling", admission(f, correction, [{ ...revise, supersedes: w.id }], 8));
  f.commit();
  assert.throws(() => render(w.id), /positive/);
  assert.ok(render(correction.id).includes("Global"));
  const withdrawal = f.capture("Withdraw that choice.");
  f.answer(withdrawal.id, 0, "--ruling", admission(f, withdrawal, [{ index: 1, status: "withdrawn" }], 10));
  f.commit();
  assert.equal(f.inspect().answered, false);
  assert.throws(() => render(correction.id), /positive/);
});

test("replacement requires a later named, answered set covering the original with no invented answer", t => {
  for (const context of ["Replaces B-0001", "Unrelated"]) {
    const f = fixture(t, [{ ...question, context }]);
    f.send();
    f.commit();
    f.send();
    f.commit();
    const replace = status => f.run(status, "replace", "--batch", batch, "--by", "B-0002");
    replace(2);
    const w = f.capture("B-0002: Local");
    f.run(0, "answer", "--batch", "B-0002", "--word", w.id);
    f.commit();
    const allowed = context.startsWith("Replaces");
    replace(allowed ? 0 : 2);
    if (allowed) {
      f.commit();
      assert.equal(f.inspect().replacedBy, "B-0002");
      assert.equal(f.inspect().answered, true);
      assert.deepEqual(f.inspect().answers, []);
      assert.equal("words" in parseEvents(f.read(ANSWERS)).at(-1), false);
      assert.throws(() => renderOwnerDecision(f.state(), { batch, item: 1, word: w.id }), /positive/);
    }
  }
});

test("the activation prefix retains historical answers while a new observation on old bytes cannot close debt", t => {
  const f = fixture(t, [question], undefined, { [file]: "# B-0001\nphase: v1\n", "owner/B-0002.md": "# B-0002\nphase: v1\n",
    [ANSWERS]: json({ batch, time, words: "Legacy" }) });
  f.run(0, "answer", "--batch", "B-0002", "--words", "Observation");
  f.commit();
  assert.deepEqual(decisionState(f.state()).map(b => b.answered), [true, false]);
});

test("post-activation sealed questions use the exact audit and omit unrelated material", t => {
  for (const broken of [true, false]) {
    const f = fixture(t);
    const tag = "sealed/judge/0002/judge-frame-1", audit = tag + "-audit.json", path = tag + "/out/decisions.json";
    const h = makeHandoff({ role: "judge", step: "judge-frame", round: 2, view: f.state().head, exit: 0,
      audit: { file: audit, violations: 0 }, artifacts: [{ path, sha256: sha256(f.bytes), schema: "self-loop-decisions/v1" }] });
    h.files.push(path, audit, tag + ".md");
    f.save({ [HANDOFFS]: f.read(HANDOFFS) + json(h), [h.record]: "# " + h.id, [path]: f.bytes, [tag + ".md"]: "Private judge notes.",
      [audit]: { id: h.id, role: h.role, attempt: 1, agent: h.agent, exit: 0, violations: broken ? ["unexpected"] : [] } });
    f.send(broken ? 2 : 0, h.id, path);
    if (broken) assert.equal(f.read(file), "");
    else {
      assert.ok(f.read(file).includes(question.question));
      assert.doesNotMatch(f.read(file), /Private judge notes|sealed\/judge/);
    }
  }
});

test("the candidate and committed readers reject forged choices and insufficient replacement coverage", t => {
  const f = fixture(t, [{ ...question, context: "Replaces B-0001" }], undefined,
    { [file]: "# B-0001 Owner batch\nphase: v1\n### 1. Which track?\n### 2. Which timing?\n" });
  f.send();
  f.commit();
  const w = f.capture("B-0002: Local");
  f.run(0, "answer", "--batch", "B-0002", "--word", w.id);
  const state = f.state(), log = f.read(ANSWERS);
  const draft = text => ({ files: state.files, read: p => p === ANSWERS ? text : state.read(p) });
  assert.equal(decisionState(state, draft(log))[1].answered, true);
  assert.throws(() => decisionState(state, draft(log.replace('"option":"Local"', '"option":"Global"'))), /original/);
  assert.throws(() => decisionState(state, draft(log.replace(w.sourceCommit, "a".repeat(40)))), /original/);
  f.commit();
  f.run(2, "replace", "--batch", batch, "--by", "B-0002");
  assert.equal(f.read(ANSWERS), log);
});
