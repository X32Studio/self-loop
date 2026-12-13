// F-0027, D-0070
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { call, EXIT, preparedIn, recordCall } from "../call.mjs";
import { outerLoopState } from "../lib/cadence.mjs";
import { HANDOFFS, parseHandoffs } from "../lib/handoff.mjs";
import { ownerTree } from "../records-check.mjs";
import { cleanEnv, commitAll, git, roomyStore, runNode, setup, sha256, writeFiles, writeJsonl } from "./helpers.mjs";

const words = ["Keep two  spaces.", "Also verify the published document."].map((text, i) => ({
  id: "W-" + sha256(text).slice(0, 10), text, time: "2026-12-12T00:00:00Z", session: "private", source: "test", ordinal: i, sha256: sha256(text),
}));
const first = words[0].id;
const reviewer = { runner: "paseo", provider: "claude", model: "generation", vendor: "a" };
const judge = { runner: "paseo", provider: "codex", model: "admission", vendor: "b" };
const json = value => JSON.stringify(value, null, 2) + "\n";
const read = (ws, path) => readFileSync(join(ws, path), "utf8");
const cli = (name, args) => {
  const r = runNode(name + ".mjs", args, { env: cleanEnv({ SELF_LOOP_OWNER_STORE: roomyStore() }) });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
const prepare = (s, role, step, extra = {}) => {
  const r = call(s.cfg, role, { round: 2, step, renderTask: true, prepare: true, ...extra });
  assert.equal(r.code, EXIT.done, r.message);
  return r.prepared;
};

function record(s, prep, files = {}, { session = prep.id, model = prep.target.model } = {}) {
  const { prompt, ws, wt } = prep, cwd = wt ?? ws;
  writeFiles(ws, { "out/report.md": "Completed.\n", ...files });
  const transcript = writeJsonl(join(s.dir, session + ".jsonl"), prep.target.provider === "claude" ? [
    { type: "user", sessionId: session, cwd, message: { role: "user", content: prompt } },
    { type: "assistant", sessionId: session, message: { role: "assistant", model, content: [{ type: "text", text: "Done" }], stop_reason: "end_turn" } },
  ] : [
    { type: "session_meta", payload: { id: session, cwd } },
    { type: "turn_context", payload: { model } },
    { type: "event_msg", payload: { type: "user_message", message: prompt } },
    { type: "event_msg", payload: { type: "task_complete" } },
  ]);
  return recordCall(s.cfg, ws, { session, transcript });
}

async function world() {
  const s = await setup({}, { plans: false, agents: { reviewer, judge: { ...judge }, actor: judge, critic: judge } });
  writeFiles(s.records, { "loop.json": json(s.cfg), "owner/words.jsonl": words.map(w => JSON.stringify(w)).join("\n") + "\n" });
  commitAll(s.records);
  return { ...s, config: join(s.records, "loop.json") };
}

test("meta projection pins a selected intake to the view and refuses a changed projection", async () => {
  const s = await world(), before = git(s.records, "rev-parse", "HEAD");
  cli("owner-words", ["intake", "--records", s.records, "--id", first]);
  const args = [s.config, "reviewer", "--round", "2", "--step", "reviewer-distill", "--render-task", "--intake", first, "--prepare"];
  const prep = JSON.parse(cli("call", [...args, "--view", before]));
  assert.deepEqual(JSON.parse(read(prep.ws, "projected-words.json")).map(w => [w.id, w.intake]), [[first, null]]);
  assert.ok(read(prep.ws, "task.md").includes(first));
  assert.ok(!read(prep.ws, "projected-words.md").includes(words[1].text));
  const projected = join(prep.ws, "projected-words.json");
  chmodSync(projected, 0o644);
  writeFileSync(projected, "[]\n");
  assert.equal(record(s, prep).code, EXIT.records);
  assert.equal(parseHandoffs(read(s.records, HANDOFFS)).length, 1);
  assert.equal(call(s.cfg, "reviewer", { round: 3, step: "reviewer-plan", prepare: true, renderTask: true, proposal: prep.id }).code, EXIT.usage);
});

test("prepared plan reviewer has a live read-only tree and does not advance the architecture baseline", async () => {
  const s = await world(), prep = prepare(s, "reviewer", "reviewer-plan-writers");
  assert.equal(preparedIn(s.cfg)[0].liveWorkspace, true);
  assert.equal(statSync(join(prep.ws, "arch-facts.json")).mode & 0o222, 0);
  assert.equal(existsSync(join(prep.ws, "projected-words.json")), false);
  assert.equal(existsSync(join(prep.ws, "records/owner/words.jsonl")), false);
  const done = record(s, prep);
  assert.equal(done.code, EXIT.done, done.message);
  assert.equal(done.handoff.product.commit, done.handoff.product.base);
  const handoffs = parseHandoffs(read(s.records, HANDOFFS));
  assert.equal(outerLoopState({ handoffs, phase: s.cfg.phase }).baseline.id, handoffs[0].id);
  const dirty = prepare(s, "reviewer", "reviewer-plan-files");
  writeFiles(dirty.wt, { "src/a.js": "changed" });
  assert.equal(record(s, dirty).code, EXIT.violation);
});

const proposal = {
  schema: "self-loop-proposal/v1", sourceWords: words.map(w => w.id), sourceDecisions: ["D-0001"],
  claims: [{
    claimId: "C1", sourceRefs: [first, "P-0001"], necessity: "Preserve literal text", costOfInaction: "Lossy rendering",
    simplestAlternative: "Copy text", falsifier: "Collapsed spaces", minVerification: "Compare bytes", scope: "CLI",
    externalContract: words[0].text, openValueQuestions: [],
  }],
  packages: [
    { id: "apply", role: "actor", files: ["src/a.js"], goal: words[0].text, interface: "F-0002", acceptance: "Compare bytes" },
    { id: "verify", role: "critic", files: ["test"], needs: ["apply"], goal: "Test the CLI", interface: "F-0002", acceptance: "Pass" },
  ],
};
const judgeOutput = (prep, source) => ({
  "out/ruling.json": json({
    schema: "self-loop-ruling/v1", proposalHandoff: source.id, proposalDigest: JSON.parse(read(prep.ws, "call.json")).proposalDigest,
    wordAssessments: words.map(w => ({ id: w.id, assessment: "captured", basis: "Goal and acceptance" })),
    claimRulings: [{ claimId: "C1", inference: "SOUND", disposition: "KEEP", basis: "Verbatim" }], admittedClaimIds: ["C1"],
  }),
});

test("intake through dispatch uses one committed proposal, ruling and task, even with a prewritten task", async () => {
  const s = await world(), records = ["--records", s.records];
  cli("owner-words", ["intake", ...records, "--ids", words.map(w => w.id).join(",")]);
  writeFiles(s.records, { "purpose/P-0001.md": "# P-0001\n\n" + words.map(w => w.id).join(" ") });
  commitAll(s.records);
  assert.equal(ownerTree(s.records).undecided.length, 2);
  const frame = prepare(s, "reviewer", "reviewer-frame-task");
  const projection = read(frame.ws, "projected-words.json");
  assert.ok(JSON.parse(projection).every(w => w.intake.status === "received" && !("session" in w)));
  const source = record(s, frame, { "out/proposal.json": json(proposal) });
  assert.equal(source.code, EXIT.done, source.message);
  assert.equal(source.handoff.projectedWordsDigest, sha256(projection));
  const rule = step => prepare(s, "judge", step, { proposal: frame.id });
  const tampered = rule("judge-frame-tampered"), local = join(tampered.ws, "proposal.json");
  assert.equal(readFileSync(local, "utf8"), json(proposal));
  chmodSync(local, 0o644);
  writeFileSync(local, JSON.stringify(proposal));
  assert.equal(record(s, tampered, judgeOutput(tampered, frame)).code, EXIT.records);
  const same = rule("judge-frame-session");
  assert.equal(record(s, same, judgeOutput(same, frame), { session: frame.id }).code, EXIT.records);
  s.cfg.agents.judge.vendor = reviewer.vendor;
  const shared = rule("judge-frame-shared");
  const denied = record(s, shared, judgeOutput(shared, frame));
  assert.equal(denied.code, EXIT.records);
  assert.match(denied.message, /same-vendor/);
  s.cfg.agents.judge.vendor = "b";
  const independent = rule("judge-frame-independent");
  assert.ok(read(independent.ws, "task.md").includes(frame.id));
  const result = record(s, independent, judgeOutput(independent, frame));
  assert.equal(result.code, EXIT.done, result.message);
  assert.deepEqual(result.handoff.features, []);
  assert.deepEqual(ownerTree(s.records).undecided, []);
  const publish = ["publish", ...records, "--ruling", independent.id, "--feature", "F-0002", "--phase", s.cfg.phase, "--title", "Literal text", "--write"];
  const original = read(s.records, HANDOFFS), rows = parseHandoffs(original);
  const last = rows.find(h => h.id === independent.id);
  last.agent = { ...source.handoff.agent, session: last.agent.session };
  writeJsonl(join(s.records, HANDOFFS), rows);
  commitAll(s.records, "replace the full runtime model identity");
  const conflict = runNode("blueprint.mjs", publish);
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /same-vendor/);
  writeFiles(s.records, { [HANDOFFS]: original });
  commitAll(s.records, "restore the recorded identity");
  cli("blueprint", publish);
  commitAll(s.records);
  const compile = ["compile", ...records, "--from", frame.id, "--ruling", independent.id];
  const preview = JSON.parse(cli("plan", [...compile, "--dry-run", "--json"]));
  assert.ok(!existsSync(join(s.records, preview.path)));
  assert.equal(cli("plan", [...compile, "--write"]), preview.text);
  commitAll(s.records);
  const plan = ["--plan", preview.plan.id], pkg = [...plan, "--package", "apply"];
  const task = cli("plan", ["render-task", ...records, ...pkg]);
  assert.ok(task.includes(words[0].text));
  const forged = join(s.cfg.workDir, "tasks/R-0003-actor.md");
  writeFiles(s.cfg.workDir, { "tasks/R-0003-actor.md": Buffer.concat([Buffer.from(task), Buffer.from([255])]) });
  const mismatch = runNode("call.mjs", [s.config, "actor", "--round", "3", ...pkg, "--task", forged, "--prepare"]);
  assert.equal(mismatch.status, EXIT.records, mismatch.stderr);
  assert.match(mismatch.stderr, /@@ line .*byte .*@@[\s\S]*hex ff[\s\S]*render-task/);
  const wave = JSON.parse(cli("dispatch", ["prepare", "--config", s.config, ...plan, "--json"]));
  assert.equal(wave.prepared.length, 1);
  assert.equal(wave.prepared[0].taskFile, null);
  assert.equal(read(wave.prepared[0].ws, "task.md"), task);
  assert.equal(readFileSync(forged).at(-1), 255);
});

test("decision debt freezes G1 until settlement and no code role gets the words after settlement", async () => {
  const s = await setup({}, { agents: { actor: judge, critic: judge, judge } });
  writeJsonl(join(s.records, "owner/words.jsonl"), words);
  commitAll(s.records);
  cli("owner-words", ["intake", "--records", s.records, "--ids", words.map(w => w.id).join(",")]);
  writeFiles(s.records, { "purpose/P-0001.md": "# P-0001\n\n" + words.map(w => w.id).join(" ") });
  commitAll(s.records);
  for (const role of ["actor", "critic", "judge"]) {
    const denied = s.run(role, { prepare: true });
    assert.equal(denied.code, EXIT.records);
    assert.ok(denied.message.includes(first));
  }
  for (const word of words) cli("owner-words", ["mark", "--records", s.records, "--id", word.id, "--as", "routine", "--note", "already addressed"]);
  for (const role of ["judge", "critic", "actor"]) {
    const result = s.run(role, { prepare: true });
    assert.equal(result.code, EXIT.done, result.message);
    for (const path of ["records/owner/words.jsonl", "records/owner/intake.jsonl", "projected-words.json", "projected-words.md"])
      assert.equal(existsSync(join(result.prepared.ws, path)), false);
  }
});
