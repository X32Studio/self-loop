// F-0027, D-0070
import assert from "node:assert/strict";
import test from "node:test";
import { HANDOFFS } from "../lib/handoff.mjs";
import { refreshIndex } from "../lib/owner-capture.mjs";
import { appendIntake, INTAKE, parseIntake } from "../lib/owner-intake.mjs";
import { MARKS, WORDS } from "../lib/owner-words.mjs";
import { commitRecords, RecordsConflict, recordsSnapshot } from "../lib/records-commit.mjs";
import { check, indexOfTree, inspect, isPublicKind, openWords, ownerTree } from "../records-check.mjs";
import { BRIEFS, commitAll, git, makeHandoff, makeRecordsRepo, runNode, sha256, writeFiles } from "./helpers.mjs";

const word = (id, text) => ({ id, text, time: "2026-06-24T00:01:00Z", sha256: sha256(text) });
const a = word("W-0000000001", "Keep the new direction on record.");
const b = word("W-0000000002", "ok");
const c = word("W-0000000003", "Keep the source and the reason.");
const lines = rows => rows.map(r => JSON.stringify(r) + "\n").join("");
const commit = (r, data) => { writeFiles(r, data); return commitAll(r); };
const debts = tree => [tree.unacknowledged, tree.undecided, tree.open];

test("one ordered union preserves prior settlement, including extra kinds and direction marks", t => {
  const r = makeRecordsRepo({
    [WORDS]: lines([a, b, c]),
    "records.json": { extraKinds: [{ kind: "Notes", path: "notes/<name>.md", settlesOwnerWords: true }] },
    "notes/owner.md": `# Notes\n${c.id}\n`,
  }, { t });
  const before = recordsSnapshot(r);
  assert.deepEqual(debts(ownerTree(before)), [[a, b], [a], [a, b]]);
  appendIntake(r, [b.id, c.id]);
  assert.deepEqual(debts(ownerTree(r)), [[a], [a, c], [a, c]]);
  assert.deepEqual(openWords(r, before.head), [a, b]);
  const marks = [{ id: a.id, as: "routine", note: "ack" }, { id: c.id, as: "direction", intervention: "I-0001" }];
  commit(r, { [MARKS]: lines([...marks, { id: c.id, as: "answer" }]) });
  assert.deepEqual(debts(ownerTree(r)), [[], [c], [c]]);
  commit(r, { "interventions/I-0001.md": `# I-0001\nwords: ${c.id}\n` });
  assert.deepEqual(openWords(r), []);
  assert.equal(isPublicKind("Owner intake"), false);
});

test("intake publishes the candidate index atomically and skips unchanged events", t => {
  const r = makeRecordsRepo({ [WORDS]: lines([a, b]) }, { t });
  const before = commit(r, { "INDEX.md": indexOfTree(r, "HEAD") });
  const intake = (...args) => {
    const result = runNode("owner-words.mjs", ["intake", "--records", r, "--ids", [a.id, b.id].join(","), ...args]);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  writeFiles(r, { "lessons/L-0001.md": "# L-0001\n" });
  git(r, "add", "lessons");
  const first = intake();
  assert.equal(git(r, "rev-parse", "HEAD^"), before);
  assert.equal(recordsSnapshot(r).read("INDEX.md"), indexOfTree(r, first.commit));
  assert.equal(git(r, "diff", "--cached", "--name-only"), "lessons/L-0001.md");
  assert.equal(intake().commit, first.commit);
  const changed = intake("--status", "needs-facts");
  assert.equal(git(r, "diff", "--name-only", first.commit, changed.commit), INTAKE);
});

test("first intake leaves the records checker clean and respects local index edits", t => {
  const r = makeRecordsRepo({ [WORDS]: lines([a]) }, { t });
  const index = indexOfTree(r, "HEAD"), before = commit(r, { "INDEX.md": index });
  const intake = () => runNode("owner-words.mjs", ["intake", "--records", r, "--id", a.id]);
  writeFiles(r, { "INDEX.md": index + "draft\n" });
  assert.notEqual(intake().status, 0);
  assert.equal(git(r, "rev-parse", "HEAD"), before);
  writeFiles(r, { "INDEX.md": index });
  assert.equal(intake().status, 0);
  assert.deepEqual(check(r).failures, []);
  const mark = runNode("owner-words.mjs", ["mark", "--records", r, "--id", a.id, "--as", "routine", "--note", "ack"]);
  assert.equal(mark.status, 0, mark.stderr);
  assert.deepEqual(check(r).failures, []);
});

test("the latest intake binds capture time and verbatim text and changes only by append", t => {
  const r = makeRecordsRepo({ [WORDS]: lines([a]) }, { t });
  const first = appendIntake(r, [a.id]);
  const second = appendIntake(r, [a.id], { status: "needs-facts", openQuestions: ["Which area?"] });
  const events = parseIntake(recordsSnapshot(r).read(INTAKE));
  assert.deepEqual(events, [...first.added, ...second.added]);
  assert.equal(events[1].sourceCommit, first.commit);
  assert.deepEqual(ownerTree(r).states[0].intake, events[1]);
  commit(r, { [WORDS]: lines([{ ...a, text: a.text + " " }]) });
  assert.equal(ownerTree(r).unacknowledged.length, 1);
});

function ruling(w, { step = "judge-frame-owner", assessment = "captured", schema = "self-loop-ruling/v1" } = {}) {
  const path = `sealed/judge/0001/${step}-1/out/ruling.json`;
  const bytes = JSON.stringify({ schema, proposalHandoff: "R-0001-reviewer-frame", proposalDigest: "a".repeat(64),
    wordAssessments: [{ id: w.id, assessment, basis: "scope" }], claimRulings: [], admittedClaimIds: [] }, null, 2) + "\n";
  const handoff = makeHandoff({ role: "judge", step, artifacts: [{ schema: "self-loop-ruling/v1", path, sha256: sha256(bytes) }] });
  handoff.files.push(path);
  return { path, bytes, handoff, files: { [path]: bytes, [handoff.record]: "# Judge\n", [HANDOFFS]: lines([handoff]) } };
}

test("only committed, digest-bound frame assessments settle tracked words, independently of citations", t => {
  const r = makeRecordsRepo({ [WORDS]: lines([a, c]), "purpose/P-0001.md": `# P-0001\nwords: ${a.id}\n` }, { t });
  appendIntake(r, [a.id, c.id]);
  const { files, path, bytes, handoff } = ruling(a);
  const alarms = () => inspect(r).screening.filter(f => f.rule === "open-owner-word" || f.rule === "sealed-path");
  writeFiles(r, files);
  assert.deepEqual(openWords(r), [a, c]);
  const valid = commitAll(r);
  assert.deepEqual(openWords(r), [c]);
  assert.deepEqual(alarms().map(f => f.rule), ["open-owner-word"]);
  const edited = bytes.replace(a.id, c.id);
  writeFiles(r, { [path]: edited });
  assert.deepEqual(openWords(r), [c]);
  commitAll(r);
  assert.deepEqual(openWords(r), [a, c]);
  assert.deepEqual(openWords(r, valid), [c]);
  writeFiles(r, { [path]: bytes });
  assert.equal(alarms().length, 2);
  commit(r, { [HANDOFFS]: lines([{ ...handoff, note: path }]) });
  assert.ok(alarms().some(f => f.rule === "sealed-path"));
});

test("missed, distorted, other schemas, and code judgments never clear intake-tracked decision debt", t => {
  for (const options of [{ assessment: "missed" }, { assessment: "distorted" }, { schema: "other" }, { step: "judge" }]) {
    const r = makeRecordsRepo({ [WORDS]: lines([a]), ...ruling(a, options).files }, { t });
    appendIntake(r, [a.id]);
    assert.deepEqual(debts(ownerTree(r)), [[], [a], [a]], JSON.stringify(options));
  }
});

function activated(t) {
  const product = makeRecordsRepo({}, { t });
  const records = makeRecordsRepo({ "loop.json": { product, branch: "main" }, [WORDS]: lines([a, b, c]), [MARKS]: lines([{ id: a.id, as: "routine" }]) }, { t });
  const before = recordsSnapshot(records);
  const authorityCut = { schema: "self-loop-authority/v1", records: before.head, product: git(product, "rev-parse", "HEAD") };
  const result = runNode("records-check.mjs", ["--repo", records, "--activate-authority", "--write"]);
  assert.equal(result.status, 0, result.stderr);
  const cfg = JSON.parse(recordsSnapshot(records).read("loop.json"));
  assert.deepEqual(cfg.authorityCut, authorityCut);
  assert.deepEqual(cfg.briefs, BRIEFS);
  return { records, before };
}

test("a missing or changed certified engine blocks both staged publication and private intake", t => {
  for (const [path, missing] of [[BRIEFS.shared, true], [BRIEFS.reviewer, false]]) {
    const { records } = activated(t);
    const revision = "unverified revision";
    const original = recordsSnapshot(records).head;
    assert.throws(() => commitRecords(records, tx => {
      if (missing) tx.remove(path);
      else tx.add(path, revision);
      return { message: "replace engine" };
    }), e => e instanceof RecordsConflict && e.message.includes(path));
    if (missing) git(records, "rm", "-q", path);
    else {
      writeFiles(records, { [path]: revision });
      git(records, "add", path);
    }
    const checkStage = () => {
      const staged = runNode("records-check.mjs", ["--repo", records, "--staged", "--json"]);
      assert.equal(staged.status, 2, staged.stderr);
      assert.ok(JSON.parse(staged.stdout).failures.some(f => f.rule === "authority" && f.detail.includes(path)));
    };
    checkStage();
    assert.equal(git(records, "rev-parse", "HEAD"), original);
    const head = commitAll(records);
    const intake = () => appendIntake(records, [c.id], { refreshIndex });
    assert.throws(intake, e => e instanceof RecordsConflict && e.message.includes(path));
    assert.equal(recordsSnapshot(records).files.has(INTAKE), false);
    writeFiles(records, { "README.md": "# Updated records\n" });
    git(records, "add", "README.md");
    checkStage();
    assert.equal(git(records, "rev-parse", "HEAD"), head);
    assert.equal(git(records, "diff", "--cached", "--name-only"), "README.md");
  }
});

test("an activation preserves old classifications but new marks, citations and an unattested assessment cannot settle substantive debt", t => {
  const { records, before } = activated(t);
  commit(records, { [MARKS]: before.read(MARKS) + lines([{ id: c.id, as: "routine" }]), "purpose/P-0001.md": "words: " + c.id });
  assert.deepEqual(debts(ownerTree(records)), [[b], [c], [b, c]]);
  appendIntake(records, [b.id, c.id], { refreshIndex });
  commit(records, ruling(c).files);
  assert.deepEqual(debts(ownerTree(records)), [[], [c], [c]]);
  assert.deepEqual(debts(ownerTree(before)), [[b, c], [c], [b, c]]);
});
