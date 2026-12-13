import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { json, jsonl, jsonOutput, output, put, status, world } from "./fixture.mjs";
import { argsFor, handoffs as handoffsPath, loopWorld, phase } from "./loop-world-fixture.mjs";
import { installCertifiedEngines } from "./plan-world-fixture.mjs";
import { now } from "./scenario.mjs";

const clock = "2026-11-22T00:00:00.000Z";
const priorCapture = "2026-11-20T12:00:00.000Z";
const first = "B-0001";
const second = "B-0002";
const third = "B-0003";
const answersPath = "owner/answers.jsonl";
const approvalText = "1，除此以外，应该是从第一性的和语录的反推，让客观第三方做评价，agent as a judegement，确保推论和设计是合理的，符合意图。2，我同意。另外，生成引擎不应该只有event based，还应该有周期性的，比如三轮对抗一轮推进。另外，目前抵抗似乎有点过了，一直在局部打转，如果边际效益已经递减的很厉害，已经在钻牛角尖应该抽离推进新feature开发。";

function roundCase(id, label, flow, loss, body) {
  test(`${id} [${label}] flow: ${flow} | loss: ${loss}`, body);
}

function recordsCLI(w, records, entry, verb, ...args) {
  return w.run([verb, "--records", records, ...args], { entry, at: clock });
}

function check(w, records, ...args) {
  return w.run(["--repo", records, ...args], { entry: "records-check.mjs", at: clock });
}

function publish(w, records, message, when = clock) {
  w.git(records, "add", "-A");
  status(check(w, records, "--write"), 0);
  return w.commit(records, message, when);
}

function decisionWorld(t) {
  const w = world(t, { clock });
  const p = w.makeProduct({ name: "intent", project: "intent", phase: "v1", activityAt: priorCapture });
  put(p.records, "purpose/P-0004.md", "# P-0004 Review the module boundary\n\nstatus: active\n");
  put(p.records, "purpose/P-0005.md", "# P-0005 Establish the engine cadence\n\nstatus: active\n");
  publish(w, p.records, "Record the two owner requirements");
  const run = (...args) => recordsCLI(w, p.records, "decisions.mjs", ...args);
  const file = raw => put(w.dir, "decisions.json", json(raw));
  const validate = raw => w.run(["validate", file(raw)], { entry: "decisions.mjs" });
  const send = (raw, phaseName = "v1") => run("send", "--file", file(raw), "--phase", phaseName, "--from", "R-0008-reviewer-frame");
  const list = () => readdirSync(join(p.records, "owner")).sort();
  return { w, p, run, validate, send, list };
}

function intent() {
  const options = ["现在", "放到 v2", "只先建计数"];
  const whyAsked = "记录、代码和第一性分析不能决定所有者愿意怎样分配本阶段的时间。";
  return {
    kind: "intent",
    requirement: "P-0004",
    questions: [
      { question: "生成引擎什么时候建？", options, recommendation: options[0], whyAsked },
      { question: "第二阶段何时启动？", options, recommendation: options[0], whyAsked },
      { question: "意图拷问怎么进行？", options, recommendation: options[0], whyAsked, dependsOn: 1,
        ifOther: { "放到 v2": "在 v2 开始时先确认依赖", "只先建计数": "先对齐计数口径" } },
      { question: "谁来批准推进？", options, recommendation: options[0], whyAsked },
    ],
  };
}

const invalidIntents = [
  ["01", "ordered", "a question with no reason the loop needs the owner", raw => { delete raw.questions[2].whyAsked; }, /whyAsked|why asked/i],
  ["02", "ordered", "a question depending on a later question", raw => { raw.questions[1].dependsOn = 3; }, /dependsOn|dependenc/i],
  ["03", "ordered", "a question depending on an absent question", raw => { raw.questions[2].dependsOn = 99; }, /dependsOn|dependenc/i],
  ["04", "ordered", "a conditional recommendation for a nonexistent option", raw => { raw.questions[2].ifOther["把设计移交"] = "重新分包"; }, /ifOther|把设计移交|option/i],
  ["09", "fresh", "conditional recommendations with no dependency", raw => { delete raw.questions[2].dependsOn; }, /dependsOn|dependenc|ifOther/i],
];

for (const [id, label, problem, mutate, diagnostic] of invalidIntents) {
  roundCase(`R8-G3-${id}`, label,
    `The lead validates a frame reviewer's intent proposal containing ${problem}`, "wrong-result", t => {
      const s = decisionWorld(t);
      status(s.validate(intent()), 0);
      const raw = intent();
      mutate(raw);
      const result = s.validate(raw);
      assert.notEqual(result.status, 0, output(result));
      assert.match(output(result), diagnostic);
      const refused = s.send(raw);
      assert.notEqual(refused.status, 0, output(refused));
      assert.match(output(refused), diagnostic);
      assert.equal(s.w.git(s.p.records, "status", "--porcelain"), "");
    });
}

roundCase("R8-G3-05", "fresh",
  "The lead sends a dependency-ordered batch and the owner reads the path for each alternate choice", "wrong-result", t => {
    const s = decisionWorld(t);
    const raw = intent();
    status(s.send(raw), 0);
    const batch = readFileSync(join(s.p.records, "owner", first + ".md"), "utf8");
    assert.match(batch, /P-0004/);
    const questionStarts = raw.questions.map(q => batch.indexOf(q.question));
    assert.ok(questionStarts.every((start, index) => start >= 0 && (index === 0 || start > questionStarts[index - 1])), batch);
    for (const [index, start] of questionStarts.entries()) {
      const section = batch.slice(start, questionStarts[index + 1]);
      assert.ok(section.includes(raw.questions[index].whyAsked), section);
      for (const [option, recommendation] of Object.entries(raw.questions[index].ifOther ?? {})) {
        const lines = section.split("\n");
        const line = lines.findIndex(text => text.includes(recommendation));
        assert.ok(line >= 0 && (lines[line].includes(option) || lines[line - 1]?.includes(option)), section);
      }
    }
  });

roundCase("R8-G3-06", "ordered",
  "The lead tries a third intent batch after two sends and can still ask another requirement or phase", "false-verdict", t => {
    const s = decisionWorld(t);
    const raw = intent();
    const firstQuestion = raw.questions[0];
    const legacy = [{ question: firstQuestion.question, options: firstQuestion.options, recommendation: firstQuestion.recommendation }];
    status(s.send(legacy), 0);
    status(s.send(raw), 0);
    status(s.run("answer", "--batch", second, "--words", "我ok"), 0);
    status(s.send(raw), 0);
    publish(s.w, s.p.records, "File the answered batch and its intent follow-up");
    const before = s.list();
    const refusal = s.send(raw);
    status(refusal, 2);
    assert.match(output(refusal), /P-0004/);
    assert.deepEqual(s.list(), before);
    assert.equal(s.w.git(s.p.records, "status", "--porcelain"), "");
    status(s.send({ ...raw, requirement: "P-0005" }), 0);
    status(s.send(raw, "v2"), 0);
    assert.equal(s.list().filter(name => /^B-\d{4}\.md$/.test(name)).length, 5);
  });

roundCase("R8-G3-07", "fresh",
  "The lead records the owner's verbatim answers, including line breaks, with all supported outcome labels", "data", t => {
    const s = decisionWorld(t);
    const outcomes = ["as-recommended", "amended", "other", undefined];
    const originals = ["我ok", "  " + approvalText + "\n", "第一项。\n\n  但保留独立审查。", "同意"];
    for (const [index, outcome] of outcomes.entries()) {
      const id = `B-000${index + 1}`;
      status(s.send(intent(), "phase-" + (index + 1)), 0);
      status(s.run("answer", "--batch", id, "--words", originals[index], ...(outcome ? ["--outcome", outcome] : [])), 0);
    }
    const events = readFileSync(join(s.p.records, answersPath), "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(events.map(event => event.words), originals);
    assert.deepEqual(events.map(event => event.outcome), outcomes);
    const text = status(s.run("status"), 0);
    for (const event of events) {
      const start = text.indexOf(event.batch + " ");
      const section = text.slice(start).split(/\n(?=B-\d{4} )/, 1)[0];
      assert.ok(start >= 0, text);
      assert.match(section, /\banswered\b/i);
      if (event.outcome) assert.ok(section.includes(event.outcome), text);
    }
    publish(s.w, s.p.records, "File all answer outcomes");
    status(check(s.w, s.p.records), 0);
  });

roundCase("R8-G3-08", "fresh",
  "The lead corrects a mistyped outcome before filing the owner's answer", "wrong-result", t => {
    const s = decisionWorld(t);
    status(s.send(intent()), 0);
    status(s.send(intent()), 0);
    const words = "2，我同意。";
    status(s.run("answer", "--batch", first, "--words", words), 0);
    const path = join(s.p.records, answersPath);
    const before = readFileSync(path);
    const invalid = s.run("answer", "--batch", second, "--words", words, "--outcome", "recommended");
    assert.notEqual(invalid.status, 0, output(invalid));
    assert.match(output(invalid), /outcome/i);
    assert.deepEqual(readFileSync(path), before);
    status(s.run("answer", "--batch", second, "--words", words, "--outcome", "as-recommended"), 0);
    assert.match(status(s.run("status"), 0), /^B-0002 answered[^\n]*\bas-recommended\b/m);
  });

const sha256 = data => createHash("sha256").update(data).digest("hex");
const isReadOnly = file => (statSync(file).mode & 0o222) === 0;

function derivationWorld(t, name) {
  const w = loopWorld(t);
  const p = phase(w, name, {
    agents: {
      reviewer: { runner: "paseo", provider: "claude", model: "claude-opus-4-6" },
      actor: { runner: "paseo", provider: "codex", model: "gpt-5.4" },
      critic: { runner: "paseo", provider: "codex", model: "gpt-5.4" },
      judge: { runner: "paseo", provider: "codex", model: "gpt-5.4" },
    },
  });
  const commitRec = (msg) => {
    w.git(p.records, "add", "-A");
    status(w.run("records-check.mjs", ["--repo", p.records, "--write"]), 0);
    return w.commit(p.records, msg, now);
  };
  const wText = "Move claim admission and task rendering onto verifiable provenance chains.";
  const word = { id: "W-a1b2c3d4e5", time: now, source: "claude", session: "lead-s1", text: wText, sha256: sha256(wText), ordinal: 1 };
  put(p.records, "owner/words.jsonl", jsonl(word));
  commitRec("Record owner word");
  const prepRole = (role, step, round, extra = [], features = "none") => {
    const task = put(w.dir, `${name}-${round}-${step}-task.md`, `Execute ${step}.\nfeatures: ${features}\n`);
    return w.run("call.mjs", [p.config, role, "--round", String(round), "--step", step, "--task", task, ...extra, "--prepare"]);
  };
  const recRole = (prep, { provider, session, report = "Completed.\n", publicReport = null }) => {
    put(prep.ws, "out/report.md", report);
    if (publicReport !== null) put(prep.ws, "out/public.md", publicReport);
    const cwd = prep.wt ?? prep.ws;
    const rows = provider === "claude" ? [
      { timestamp: now, type: "user", sessionId: session, cwd, message: { role: "user", content: prep.prompt } },
      { timestamp: now, type: "assistant", sessionId: session, message: { role: "assistant", model: "claude-opus-4-6", content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" } },
    ] : [
      { timestamp: now, type: "session_meta", payload: { cwd, id: session } },
      { timestamp: now, type: "turn_context", payload: { model: "gpt-5.4" } },
      { timestamp: now, type: "event_msg", payload: { type: "user_message", message: prep.prompt } },
      { timestamp: now, type: "event_msg", payload: { type: "task_complete" } },
    ];
    const transcript = put(w.dir, `${session}.jsonl`, jsonl(...rows));
    return w.run("call.mjs", [p.config, "record", "--ws", prep.ws, "--session", session, "--transcript", transcript]);
  };
  const sampleProposal = (wordId = word.id) => ({
    schema: "self-loop-proposal/v1",
    sourceWords: [wordId],
    sourceDecisions: ["D-0090"],
    claims: [
      {
        claimId: "C1", sourceRefs: [wordId, "D-0090"], necessity: "Separate intake from admission",
        costOfInaction: "Lead authors direction unchecked", simplestAlternative: "Two-state intake ledger",
        falsifier: "Citation alone settles tracked word", minVerification: "CLI intake and open check",
        scope: "owner intake", externalContract: "EXACT_ADMITTED_CONTRACT_C1_TOKEN", openValueQuestions: [],
      },
      {
        claimId: "C2", sourceRefs: [wordId], necessity: "Optional unverified rewrite",
        costOfInaction: "None", simplestAlternative: "Keep current behavior",
        falsifier: "Breaks replay", minVerification: "Replay check",
        scope: "rejected scope", externalContract: "EXACT_REJECTED_CONTRACT_C2_TOKEN", openValueQuestions: [],
      },
    ],
  });
  const sampleRuling = (proposalHandoff, proposalDigest, wordId = word.id) => ({
    schema: "self-loop-ruling/v1",
    proposalHandoff,
    proposalDigest,
    wordAssessments: [{ id: wordId, assessment: "captured", basis: "Verbatim intent captured in C1" }],
    claimRulings: [
      { claimId: "C1", inference: "SOUND", disposition: "KEEP", basis: "Directly grounded" },
      { claimId: "C2", inference: "UNSOUND", disposition: "REJECT", basis: "Unnecessary rewrite" },
    ],
    admittedClaimIds: ["C1"],
  });
  return { w, p, word, commitRec, prepRole, recRole, sampleProposal, sampleRuling };
}

roundCase("R90-C2-01", "ordered",
  "Lead prepares frame, distill, and judge-frame alongside architecture, plan, actor, critic, and code judge to verify targeted projected-words isolation", "disclosure", t => {
    const d = derivationWorld(t, "c2-proj");
    const allowed = [
      ["reviewer", "reviewer-distill", 2],
      ["reviewer", "reviewer-frame-proj", 2],
      ["judge", "judge-frame-proj", 2],
    ];
    let framePrep = null;
    for (const [role, step, round] of allowed) {
      const prep = jsonOutput(d.prepRole(role, step, round));
      if (step === "reviewer-frame-proj") framePrep = prep;
      const projJson = join(prep.ws, "projected-words.json");
      assert.ok(existsSync(projJson), `${step} missing projected-words.json`);
      assert.ok(existsSync(join(prep.ws, "projected-words.md")), `${step} missing projected-words.md`);
      assert.ok(isReadOnly(projJson), `${step} projected-words.json must be read-only`);
      const parsed = JSON.parse(readFileSync(projJson, "utf8"));
      const entries = Array.isArray(parsed) ? parsed : (parsed.words ?? []);
      assert.ok(entries.some(e => e.id === d.word.id && e.text === d.word.text), json(parsed));
      assert.ok(!existsSync(join(prep.ws, "records", "owner", "words.jsonl")), `${step} leaked owner/words.jsonl`);
      assert.ok(!existsSync(join(prep.ws, "records", "owner", "intake.jsonl")), `${step} leaked owner/intake.jsonl`);
    }
    const rec = jsonOutput(d.recRole(framePrep, { provider: "claude", session: "s-c2-frame" }));
    assert.match(String(rec.projectedWordsDigest ?? ""), /^[0-9a-f]{64}$/, json(rec));
    for (const [role, step, round] of [["reviewer", "reviewer-architecture", 3], ["reviewer", "reviewer-plan", 3]]) {
      const prep = jsonOutput(d.prepRole(role, step, round));
      assert.ok(!existsSync(join(prep.ws, "projected-words.json")), `${step} must not get projected-words.json`);
      assert.ok(!existsSync(join(prep.ws, "projected-words.md")), `${step} must not get projected-words.md`);
      assert.ok(!existsSync(join(prep.ws, "records", "owner", "words.jsonl")), `${step} leaked owner/words.jsonl`);
      assert.ok(!existsSync(join(prep.ws, "records", "owner", "intake.jsonl")), `${step} leaked owner/intake.jsonl`);
    }
    status(d.w.run("owner-words.mjs", ["mark", "--records", d.p.records, "--id", d.word.id, "--as", "routine", "--note", "settled"]), 0);
    const codeJudge = jsonOutput(d.w.run("call.mjs", [...argsFor(d.w, d.p, "judge", { round: 4, step: "judge-code" }), "--prepare"]));
    assert.ok(!existsSync(join(codeJudge.ws, "projected-words.json")), "code judge must not get projected-words.json");
    assert.ok(!existsSync(join(codeJudge.ws, "records", "owner", "words.jsonl")), "code judge leaked owner/words.jsonl");
    for (const role of ["actor", "critic"]) {
      const prep = jsonOutput(d.w.run("call.mjs", [...argsFor(d.w, d.p, role, { round: 4, step: `${role}-iso` }), "--prepare"]));
      assert.ok(!existsSync(join(prep.ws, "projected-words.json")), `${role} must not get projected-words.json`);
      assert.ok(!existsSync(join(prep.ws, "records", "owner", "words.jsonl")), `${role} leaked owner/words.jsonl`);
    }
  });

roundCase("R90-C3-01", "ordered",
  "Reviewer emits self-loop-proposal/v1, cross-vendor judge-frame rules via --proposal, and blueprint.mjs publish projects admitted claims verbatim", "wrong-result", t => {
    const d = derivationWorld(t, "c3-chain");
    const revPrep = jsonOutput(d.prepRole("reviewer", "reviewer-frame-prop", 2));
    put(revPrep.ws, "out/proposal.json", json(d.sampleProposal()));
    const revRec = jsonOutput(d.recRole(revPrep, { provider: "claude", session: "s-c3-rev" }));
    const propArt = (revRec.artifacts ?? []).find(a => a.schema === "self-loop-proposal/v1");
    assert.ok(propArt && /^evidence\/0002\/reviewer-frame-prop-\d+\/out\/proposal\.json$/.test(propArt.path), json(revRec));
    assert.equal(propArt.sha256, sha256(readFileSync(join(d.p.records, propArt.path))));
    const jPrep = jsonOutput(d.prepRole("judge", "judge-frame-prop", 2, ["--proposal", revRec.id]));
    const wsProp = join(jPrep.ws, "proposal.json");
    assert.ok(existsSync(wsProp) && isReadOnly(wsProp), "judge-frame must get read-only proposal.json");
    const callMeta = JSON.parse(readFileSync(join(jPrep.ws, "call.json"), "utf8"));
    assert.equal(callMeta.proposalHandoff, revRec.id);
    assert.match(String(callMeta.proposalDigest ?? ""), /^[0-9a-f]{64}$/);
    put(jPrep.ws, "out/ruling.json", json(d.sampleRuling(revRec.id, callMeta.proposalDigest)));
    const jRec = jsonOutput(d.recRole(jPrep, { provider: "codex", session: "s-c3-judge", publicReport: "VERDICT: CONTINUE\n" }));
    assert.deepEqual(jRec.features, [], json(jRec));
    const rulArt = (jRec.artifacts ?? []).find(a => a.schema === "self-loop-ruling/v1");
    assert.ok(rulArt && /^sealed\/judge\/0002\/judge-frame-prop-\d+\/out\/ruling\.json$/.test(rulArt.path), json(jRec));
    status(d.w.run("blueprint.mjs", [
      "publish", "--records", d.p.records, "--ruling", jRec.id,
      "--feature", "F-0027", "--phase", "v1", "--title", "Role boundaries", "--write",
    ]), 0);
    const featureDoc = readFileSync(join(d.p.records, "blueprint/F-0027.md"), "utf8");
    assert.match(featureDoc, new RegExp(`^derivation:.*${jRec.id}`, "m"));
    assert.ok(featureDoc.includes("EXACT_ADMITTED_CONTRACT_C1_TOKEN"), featureDoc);
    assert.ok(!featureDoc.includes("EXACT_REJECTED_CONTRACT_C2_TOKEN"), featureDoc);
    d.commitRec("Commit published F-0027");
    status(d.w.run("records-check.mjs", ["--repo", d.p.records]), 0);
    const noChangePrep = jsonOutput(d.prepRole("reviewer", "reviewer-frame-nc", 3));
    put(noChangePrep.ws, "out/proposal.json", json({ schema: "self-loop-proposal/v1", sourceWords: [], sourceDecisions: [], claims: [], noChangeReason: "All open invariants already satisfied." }));
    const ncRec = jsonOutput(d.recRole(noChangePrep, { provider: "claude", session: "s-c3-nc" }));
    assert.ok((ncRec.artifacts ?? []).some(a => a.schema === "self-loop-proposal/v1"), json(ncRec));
    status(d.prepRole("judge", "judge-code", 3, [], "none"), 7);
  });

roundCase("R90-C3-02", "fresh",
  "Record-time validation refuses malformed proposals, AMEND/REJECT/unruled IDs in admittedClaimIds, and mismatched --proposal bindings", "false-verdict", t => {
    const d = derivationWorld(t, "c3-bad");
    const badRev = jsonOutput(d.prepRole("reviewer", "reviewer-frame-bad", 2));
    put(badRev.ws, "out/proposal.json", json({ schema: "self-loop-proposal/v1", claims: [{ claimId: "C1" }] }));
    assert.notEqual(d.recRole(badRev, { provider: "claude", session: "s-bad-rev" }).status, 0);
    const okRev = jsonOutput(d.prepRole("reviewer", "reviewer-frame-ok", 2));
    put(okRev.ws, "out/proposal.json", json(d.sampleProposal()));
    const revRec = jsonOutput(d.recRole(okRev, { provider: "claude", session: "s-ok-rev" }));
    const cases = [
      ["amend-admitted", (r) => { r.claimRulings[0].disposition = "AMEND"; r.admittedClaimIds = ["C1"]; }],
      ["reject-admitted", (r) => { r.admittedClaimIds = ["C1", "C2"]; }],
      ["unruled-admitted", (r) => { r.admittedClaimIds = ["C1", "C99"]; }],
      ["wrong-handoff", (r) => { r.proposalHandoff = "R-0001-reviewer-frame"; }],
      ["wrong-digest", (r) => { r.proposalDigest = "f".repeat(64); }],
    ];
    for (const [idx, [label, mutate]] of cases.entries()) {
      const jp = jsonOutput(d.prepRole("judge", `judge-frame-${String.fromCharCode(97 + idx)}`, 3, ["--proposal", revRec.id]));
      const meta = JSON.parse(readFileSync(join(jp.ws, "call.json"), "utf8"));
      const ruling = d.sampleRuling(revRec.id, meta.proposalDigest);
      mutate(ruling);
      put(jp.ws, "out/ruling.json", json(ruling));
      const res = d.recRole(jp, { provider: "codex", session: `s-bad-${idx}`, publicReport: "VERDICT: CONTINUE\n" });
      assert.notEqual(res.status, 0, `${label}: invalid ruling must be refused`);
    }
  });

roundCase("R90-C3-03", "fresh",
  "Lead runs blueprint.mjs publish against same-vendor, same-session, and sha256-tampered derivation chains before verifying clean control", "false-verdict", t => {
    const d = derivationWorld(t, "c3-indep");
    const revPrep = jsonOutput(d.prepRole("reviewer", "reviewer-frame-v", 2));
    put(revPrep.ws, "out/proposal.json", json(d.sampleProposal()));
    const revRec = jsonOutput(d.recRole(revPrep, { provider: "claude", session: "s-ind-rev" }));
    const jPrep = jsonOutput(d.prepRole("judge", "judge-frame-v", 2, ["--proposal", revRec.id]));
    const meta = JSON.parse(readFileSync(join(jPrep.ws, "call.json"), "utf8"));
    put(jPrep.ws, "out/ruling.json", json(d.sampleRuling(revRec.id, meta.proposalDigest)));
    const jRec = jsonOutput(d.recRole(jPrep, { provider: "codex", session: "s-ind-judge", publicReport: "VERDICT: CONTINUE\n" }));
    const origHandoffs = readFileSync(join(d.p.records, handoffsPath), "utf8");
    const rulPath = jRec.artifacts.find(a => a.schema === "self-loop-ruling/v1").path;
    const origRuling = readFileSync(join(d.p.records, rulPath), "utf8");
    const tryPublish = () => d.w.run("blueprint.mjs", [
      "publish", "--records", d.p.records, "--ruling", jRec.id,
      "--feature", "F-0028", "--phase", "v1", "--title", "Independence check", "--write",
    ]);
    const rewriteJudge = (mutate) => {
      const rows = origHandoffs.trimEnd().split("\n").map(l => JSON.parse(l));
      const idx = rows.findIndex(r => r.id === jRec.id);
      mutate(rows[idx]);
      put(d.p.records, handoffsPath, jsonl(...rows));
      d.w.commit(d.p.records, "Mutate judge handoff");
    };
    rewriteJudge(r => { r.agent = { ...r.agent, runner: "paseo:claude", model: "claude-opus-4-6", observedModel: "claude-opus-4-6", observedModels: ["claude-opus-4-6"] }; });
    assert.notEqual(tryPublish().status, 0, "same-vendor derivation must be refused");
    rewriteJudge(r => { r.agent = { ...r.agent, session: "s-ind-rev" }; });
    assert.notEqual(tryPublish().status, 0, "same-session derivation must be refused");
    put(d.p.records, handoffsPath, origHandoffs);
    put(d.p.records, rulPath, origRuling + " ");
    d.w.commit(d.p.records, "Tamper ruling blob");
    assert.notEqual(tryPublish().status, 0, "sha256-tampered ruling blob must be refused");
    put(d.p.records, rulPath, origRuling);
    d.w.commit(d.p.records, "Restore clean ruling");
    status(tryPublish(), 0);
    const sameSessPrep = jsonOutput(d.prepRole("judge", "judge-frame-ss", 3, ["--proposal", revRec.id]));
    const ssMeta = JSON.parse(readFileSync(join(sameSessPrep.ws, "call.json"), "utf8"));
    put(sameSessPrep.ws, "out/ruling.json", json(d.sampleRuling(revRec.id, ssMeta.proposalDigest)));
    status(d.recRole(sameSessPrep, { provider: "codex", session: "s-ind-rev", publicReport: "VERDICT: CONTINUE\n" }), 7);
    const cfg = JSON.parse(readFileSync(d.p.config, "utf8"));
    cfg.agents.judge = { runner: "paseo", provider: "claude", model: "claude-opus-4-6" };
    put(d.p.records, "loop.json", json(cfg));
    d.w.commit(d.p.records, "Configure same-vendor judge");
    const sameVendPrep = jsonOutput(d.prepRole("judge", "judge-frame-sv", 4, ["--proposal", revRec.id]));
    const svMeta = JSON.parse(readFileSync(join(sameVendPrep.ws, "call.json"), "utf8"));
    put(sameVendPrep.ws, "out/ruling.json", json(d.sampleRuling(revRec.id, svMeta.proposalDigest)));
    status(d.recRole(sameVendPrep, { provider: "claude", session: "s-ind-sv", publicReport: "VERDICT: CONTINUE\n" }), 7);
  });

roundCase("R93-C9-03", "ordered",
  "After authority activation, custom engines are refused with bytes intact, records-check --staged rejects unsourced P/D and loop.json widening while --publish-authority --ruling lands admitted authorityRecords verbatim", "false-verdict", t => {
    const d = derivationWorld(t, "c9-auth");
    const customLoop = readFileSync(d.p.config, "utf8"), customHead = d.w.git(d.p.records, "rev-parse", "HEAD");
    status(d.w.run("records-check.mjs", ["--repo", d.p.records, "--activate-authority", "--write"]), 2);
    assert.equal(readFileSync(d.p.config, "utf8"), customLoop);
    assert.equal(d.w.git(d.p.records, "rev-parse", "HEAD"), customHead);
    installCertifiedEngines(d.p.records, d.p.config);
    d.commitRec("Install certified engines");
    status(d.w.run("records-check.mjs", ["--repo", d.p.records, "--activate-authority", "--write"]), 0);
    const stagedCheck = () => d.w.run("records-check.mjs", ["--repo", d.p.records, "--staged"]);

    put(d.p.records, "decisions/D-0091.md", "# D-0091 Unsourced lead claim\n\nid: D-0091\nby: owner\nstatus: active\n");
    d.w.git(d.p.records, "add", "decisions/D-0091.md");
    status(stagedCheck(), 2);
    d.w.git(d.p.records, "reset", "-q", "HEAD", "--", "decisions/D-0091.md");
    rmSync(join(d.p.records, "decisions/D-0091.md"), { force: true });

    const origLoop = readFileSync(d.p.config, "utf8");
    const widened = { ...JSON.parse(origLoop), leadPaths: ["VERSION", "scripts/"] };
    put(d.p.records, "loop.json", json(widened));
    d.w.git(d.p.records, "add", "loop.json");
    status(stagedCheck(), 2);
    put(d.p.records, "loop.json", origLoop);
    d.w.git(d.p.records, "reset", "-q", "HEAD", "--", "loop.json");

    const prop = d.sampleProposal();
    prop.authorityRecords = [
      { path: "decisions/D-0092.md", claimId: "C1", text: "# D-0092 Admitted decision\n\nid: D-0092\nby: owner\nstatus: active\n" },
      { path: "decisions/D-0093.md", claimId: "C2", text: "# D-0093 Unadmitted decision\n\nid: D-0093\nby: owner\nstatus: active\n" },
    ];
    const revPrep = jsonOutput(d.w.run("call.mjs", [d.p.config, "reviewer", "--round", "2", "--step", "reviewer-frame-auth", "--render-task", "--prepare"]));
    put(revPrep.ws, "out/proposal.json", json(prop));
    const revRec = jsonOutput(d.recRole(revPrep, { provider: "claude", session: "s-c9-rev" }));
    const jPrep = jsonOutput(d.w.run("call.mjs", [d.p.config, "judge", "--round", "2", "--step", "judge-frame-auth", "--proposal", revRec.id, "--render-task", "--prepare"]));
    const meta = JSON.parse(readFileSync(join(jPrep.ws, "call.json"), "utf8"));
    put(jPrep.ws, "out/ruling.json", json(d.sampleRuling(revRec.id, meta.proposalDigest)));
    const jRec = jsonOutput(d.recRole(jPrep, { provider: "codex", session: "s-c9-judge", publicReport: "VERDICT: CONTINUE\n" }));

    status(d.w.run("records-check.mjs", ["--repo", d.p.records, "--publish-authority", "--ruling", jRec.id, "--write"]), 0);
    assert.equal(readFileSync(join(d.p.records, "decisions/D-0092.md"), "utf8"), prop.authorityRecords[0].text);
    assert.equal(existsSync(join(d.p.records, "decisions/D-0093.md")), false, "unadmitted C2 authority record must not be published");
    const headPub = d.w.git(d.p.records, "rev-parse", "HEAD");
    status(d.w.run("records-check.mjs", ["--repo", d.p.records, "--publish-authority", "--ruling", jRec.id, "--write"]), 0);
    assert.equal(d.w.git(d.p.records, "rev-parse", "HEAD"), headPub);
    status(d.w.run("records-check.mjs", ["--repo", d.p.records]), 0);
  });
