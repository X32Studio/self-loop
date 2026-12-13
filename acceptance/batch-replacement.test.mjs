import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { bytes } from "./closing-fixture.mjs";
import { has, json, jsonl, output, put, status, world } from "./fixture.mjs";
import { now, product, shift } from "./scenario.mjs";

const first = "B-0001";
const second = "B-0002";
const third = "B-0003";
const fourth = "B-0004";

function batchWorld(t) {
  const w = world(t);
  const p = w.makeProduct(product("questions", 1, { phase: "v1" }));
  const { records } = p;
  const run = (verb, ...args) => w.run([verb, "--records", records, ...args], {
    entry: "decisions.mjs", at: now,
  });
  const send = (expected, context) => {
    const file = put(w.dir, "questions.json", json([{
      question: "Which option applies to " + expected + "?",
      options: ["Proceed", "Defer"], recommendation: "Proceed", context,
    }]));
    has(status(run("send", "--file", file, "--phase", "v1", "--from", "lead"), 0), expected);
  };
  const answer = (batch, words = "Proceed as recommended.") =>
    status(run("answer", "--batch", batch, "--words", words), 0);
  const replace = (batch, by) => run("replace", "--batch", batch, "--by", by, "--note", "The newer answer settled it");
  const check = (write = false) => w.run(["--repo", records, ...(write ? ["--write"] : [])], {
    entry: "records-check.mjs",
  });
  const commit = () => {
    status(check(true), 0);
    w.commit(records, "Record owner batches");
  };
  const owners = () => Object.fromEntries(["owner/answers.jsonl", "owner/words.jsonl",
    ...[first, second, third, fourth].map(id => "owner/" + id + ".md")]
    .map(path => [path, bytes(join(records, path))]));
  const next = () => status(w.run(["next", "--config", p.config], { entry: "loop.mjs" }), 0);
  return { w, records, run, send, answer, replace, check, commit, owners, next };
}

const refusals = [
  ["01", "unknown original", "B-9999", second, /unknown|does not exist|not found|no such/i],
  ["02", "unknown replacement", first, "B-9999", /unknown|does not exist|not found|no such/i],
  ["03", "itself", first, first, /itself|same batch|different batch/i],
  ["04", "earlier replacement", third, second, /earlier|later|before|sent after|must follow/i],
  ["05", "unanswered replacement", first, third, /unanswered|not answered|must be answered/i],
  ["06", "already answered original", second, fourth, /already answered/i],
  ["07", "replacement text omits the original", first, fourth, /not named|not name|does not mention|not mentioned|must name/i],
];

function refusalWorld(t) {
  const s = batchWorld(t);
  s.send(first, "The opening question.");
  s.send(second, "Replaces B-0001, and names B-0003 for the order check.");
  s.send(third, "Replaces B-0001 when answered.");
  s.send(fourth, "The wording only replaces B-0002.");
  s.answer(second);
  s.answer(fourth);
  s.commit();
  return s;
}

for (const [id, reason, batch, by, diagnostic] of refusals) {
  test(`R5-BAT-${id} replace refuses ${reason} and writes nothing`, t => {
    const s = refusalWorld(t);
    const before = s.owners();
    const result = s.replace(batch, by);
    status(result, 2);
    assert.match(output(result), diagnostic);
    assert.deepEqual(s.owners(), before);
    assert.equal(s.w.git(s.records, "status", "--porcelain"), "");
  });
}

test("R5-BAT-08 a replaced batch cannot be replaced again", t => {
  const s = refusalWorld(t);
  status(s.replace(first, second), 0);
  s.answer(third);
  s.commit();
  const before = s.owners();
  const result = s.replace(first, third);
  status(result, 2);
  assert.match(output(result), /already replaced|replaced by/i);
  assert.deepEqual(s.owners(), before);
  assert.equal(s.w.git(s.records, "status", "--porcelain"), "");
});

test("R5-BAT-09 a valid replacement closes the original with no words and survives records-check", t => {
  const s = batchWorld(t);
  s.send(first, "The premise still needs a decision.");
  s.send(second, "The revised question supersedes B-0001.");
  s.answer(second, "Proceed with the revised plan.");
  s.commit();
  const before = s.owners();
  assert.match(s.next(), /open owner batches: B-0001/);
  status(s.replace(first, second), 0);
  const after = s.owners();
  for (const path of ["owner/words.jsonl", "owner/B-0001.md", "owner/B-0002.md"]) {
    assert.deepEqual(after[path], before[path], path);
  }
  for (const [index, byte] of before["owner/answers.jsonl"].entries()) {
    assert.equal(after["owner/answers.jsonl"][index], byte);
  }
  for (const line of after["owner/answers.jsonl"].toString().trimEnd().split("\n")) {
    const event = JSON.parse(line);
    if (event.batch === first) assert.ok(!event.words?.trim(), "a replacement records no owner words");
  }
  for (const args of [[], ["--phase", "v1"]]) {
    const text = status(s.run("status", ...args), 0);
    has(text, "B-0001 replaced by B-0002");
    assert.match(text, /^B-0002 answered/m);
    assert.doesNotMatch(text, /^B-0001 open/m);
  }
  s.commit();
  status(s.check(), 0);
  assert.doesNotMatch(s.next(), /open owner batches:/);
});

const sha256Hex = data => createHash("sha256").update(data).digest("hex");

function seedReviewerDecisions(s, rawQuestions, round = 2, step = "reviewer-frame") {
  const num = String(round).padStart(4, "0"), id = `R-${num}-${step}`, record = `rounds/${num}-${step}.md`;
  const artPath = `evidence/${num}/${step}-1/out/decisions.json`;
  const artBytes = json(rawQuestions);
  put(s.records, record, `# ${id}\n\nphase: v1\nrole: reviewer\n`);
  put(s.records, artPath, artBytes);
  put(s.records, "metrics/handoffs.jsonl", jsonl({
    id, round, phase: "v1", role: "reviewer", step, time: now, attempt: 1,
    agent: { runner: "paseo:claude", model: "claude-opus-4-6", session: `sess-${id}` },
    view: s.w.git(s.records, "rev-parse", "HEAD"), briefs: ["engines/frame-reviewer.md"], task: sha256Hex(id),
    product: null, exit: 0, audit: { violations: 0, denied: 0, flags: 0, unrecognized: 0 },
    record, files: [record, artPath],
    artifacts: [{ path: artPath, sha256: sha256Hex(artBytes), schema: "self-loop-decisions/v1" }],
  }));
  s.commit();
  return { id, artPath, artBytes };
}

test("R93-C9-06 [ordered] flow: decisions.mjs send enforces committed reviewer/judge decisions.json provenance and rejects forged --from or tampered items with exit 2 | loss: false-verdict", t => {
  const s = batchWorld(t);
  const payload = {
    kind: "intent",
    requirement: "P-0001",
    questions: [{ question: "Keep micro-patch bounded?", options: ["Keep bounded", "Retire"], recommendation: "Keep bounded", whyAsked: "Owner policy choice." }],
  };
  const { id, artPath } = seedReviewerDecisions(s, payload);
  const tamperedFile = put(s.w.dir, "tampered-decisions.json", json({
    ...payload,
    questions: [{ ...payload.questions[0], recommendation: "Retire" }],
  }));
  const exactFile = put(s.w.dir, "exact-decisions.json", readFileSync(join(s.records, artPath), "utf8"));
  status(s.w.run(["--repo", s.records, "--activate-authority", "--write"], { entry: "records-check.mjs" }), 0);

  status(s.run("send", "--file", exactFile, "--phase", "v1", "--from", "lead"), 2);
  status(s.run("send", "--file", tamperedFile, "--phase", "v1", "--from", id), 2);
  status(s.run("send", "--file", exactFile, "--phase", "v1", "--from", id), 0);
  s.commit();
  status(s.check(), 0);
});

test("R93-C9-07 [ordered] flow: decisions.mjs answer --word rejects --words combo and predating/unknown words, settles explicit choice, keeps ambiguous prose open, and renders deterministic D-NNNN via render-decision and --publish-authority | loss: wrong-result", t => {
  const s = batchWorld(t);
  const payload = {
    kind: "intent",
    requirement: "P-0001",
    questions: [{ question: "Keep micro-patch bounded?", options: ["Keep bounded", "Retire"], recommendation: "Keep bounded", whyAsked: "Owner policy choice." }],
  };
  const { id, artPath } = seedReviewerDecisions(s, payload);
  status(s.w.run(["--repo", s.records, "--activate-authority", "--write"], { entry: "records-check.mjs" }), 0);
  const preText = "Old directive before batch.";
  const preWord = { id: "W-00000000aa", time: shift(now, -60_000), source: "claude", session: "lead-s0", text: preText, sha256: sha256Hex(preText), ordinal: 1 };
  put(s.records, "owner/words.jsonl", jsonl(preWord));
  s.commit();

  const exactFile = put(s.w.dir, "exact-decisions.json", readFileSync(join(s.records, artPath), "utf8"));
  status(s.run("send", "--file", exactFile, "--phase", "v1", "--from", id), 0);
  s.commit();

  const ansText = "B-0001: Keep bounded";
  const ansWord = { id: "W-11112222bb", time: shift(now, 60_000), source: "claude", session: "lead-s1", text: ansText, sha256: sha256Hex(ansText), ordinal: 2 };
  const ambigText = "Maybe keep parts of it, need to think.";
  const ambigWord = { id: "W-33334444cc", time: shift(now, 120_000), source: "claude", session: "lead-s1", text: ambigText, sha256: sha256Hex(ambigText), ordinal: 3 };
  put(s.records, "owner/words.jsonl", jsonl(preWord, ansWord, ambigWord));
  s.commit();

  assert.notEqual(s.run("answer", "--batch", first, "--word", ansWord.id, "--words", ansText).status, 0);
  status(s.run("answer", "--batch", first, "--word", "W-deadbeef99"), 2);
  status(s.run("answer", "--batch", first, "--word", preWord.id), 2);

  status(s.run("answer", "--batch", first, "--word", ansWord.id), 0);
  s.commit();
  const r1 = status(s.run("render-decision", "--batch", first, "--item", "1", "--word", ansWord.id), 0);
  const r2 = status(s.run("render-decision", "--batch", first, "--item", "1", "--word", ansWord.id), 0);
  assert.equal(r1, r2);
  assert.ok(r1.includes(ansWord.id) && r1.includes(first) && r1.includes("Keep bounded"), r1);

  const pub = s.w.run(["--repo", s.records, "--publish-authority", "--batch", first, "--item", "1", "--word", ansWord.id, "--write"], { entry: "records-check.mjs" });
  status(pub, 0);
  const headAfterPub = s.w.git(s.records, "rev-parse", "HEAD");
  status(s.w.run(["--repo", s.records, "--publish-authority", "--batch", first, "--item", "1", "--word", ansWord.id, "--write"], { entry: "records-check.mjs" }), 0);
  assert.equal(s.w.git(s.records, "rev-parse", "HEAD"), headAfterPub);
  status(s.check(), 0);
});
