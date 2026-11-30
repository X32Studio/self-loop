// F-0011, F-0012, F-0021
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { metricsLines, ownerWaiting, phaseMetrics, phaseWindow, waitingText } from "../lib/owner-metrics.mjs";
import { appendWords, markProblem, wordClasses } from "../lib/owner-words.mjs";
import { inspect, interventionClaim, interventionDisposition, openWords, raisedFirstFindings, RUNGS } from "../records-check.mjs";
import { commitAll, git, makeHandoff, repo, runNode, writeFiles } from "./helpers.mjs";

const IDS = /(?<![\w-])(?:D-\d{4}|I-\d{4}|R-\d{4}-[a-z]+)(?![\w-])/g;
const word = (n, time) => ({ id: `W-${String(n).padStart(10, "0")}`, time, source: "claude", session: "s", text: `word ${n}`, sha256: "fixture" });
const commitAt = (dir, time, files, msg = "records") => { writeFiles(dir, files); return commitAll(dir, msg, { GIT_COMMITTER_DATE: time, GIT_AUTHOR_DATE: time }); };
const ownerWords = (r, ...argv) => runNode("owner-words.mjs", [...argv, "--records", r]);
const handoff = (round, step, phase, time) => makeHandoff({ round, step, role: step.split("-")[0], phase, time });
const raisedFailures = s => s.failures.filter(f => f.rule === "raised-first");
const jsonl = rows => rows.map(r => JSON.stringify(r)).join("\n") + "\n";

test("G1 marks and claim parsing: direction/answer/routine constraints and last-line precedence", () => {
  assert.equal(markProblem({ id: "W-1", as: "direction" }), "--as direction needs --intervention I-NNNN");
  assert.equal(markProblem({ id: "W-1", as: "answer", batch: "B-0001", intervention: "I-0001" }), "--intervention belongs to --as direction");
  assert.equal(markProblem({ id: "W-1", as: "routine", batch: "B-0001" }), "--batch belongs to --as answer");
  assert.equal(markProblem({ id: "W-1", as: "maybe" }), "--as must be direction, answer, routine, not-owner");
  assert.equal(markProblem({ id: "W-1", as: "routine" }), null);
  const classes = wordClasses([{ id: "W-1", as: "routine", note: "x" }, { id: "W-1", as: "direction" }, { id: "W-1", as: "direction", intervention: "I-0002" }]);
  assert.deepEqual(classes.get("W-1"), { id: "W-1", as: "direction", intervention: "I-0002" });

  assert.deepEqual(interventionClaim("# I-0001\n\nwords: W-0000000001, W-0000000002\n", IDS), { words: ["W-0000000001", "W-0000000002"], value: undefined, named: undefined });
  assert.equal(interventionClaim("raised-first: D-0001\n\nraised-first: no, the owner was first\n", IDS).named, null);
  assert.deepEqual(interventionClaim("raised-first: D-0001 (item 2), R-0003-judge\n", IDS).named, ["D-0001", "R-0003-judge"]);
  assert.deepEqual(interventionClaim("raised-first: nobody\n", IDS).named, []);
});

test("G1 settlement and CLI marking: direction awaits committed intervention; routine/answer/not-owner validation", () => {
  const w = word(1, "2020-11-21T00:00:00Z"), r = repo({ "README.md": "records\n" });
  appendWords(r, [w]);
  commitAt(r, "2020-11-21T01:00:00Z", { "purpose/P-0001.md": `# P-0001\n\nwords: ${w.id}\n` });
  assert.deepEqual([openWords(r), ownerWords(r, "mark", "--id", w.id, "--as", "direction").status], [[], 64]);
  const marked = ownerWords(r, "mark", "--id", w.id, "--as", "direction", "--intervention", "I-0001");
  assert.equal(marked.status, 0, marked.stderr); assert.match(marked.stderr, /open.*I-0001/);
  assert.deepEqual(openWords(r).map(x => x.id), [w.id]);
  assert.match(inspect(r).screening.find(f => f.rule === "open-owner-word").detail, /I-0001/);
  assert.match(ownerWords(r, "open").stdout, /\(direction: I-0001 not recorded\)$/m);
  assert.equal(ownerWords(r, "mark", "--id", w.id, "--as", "direction", "--intervention", "I-0001").status, 64);
  writeFiles(r, { "interventions/I-0001.md": `# I-0001\n\nwords: ${w.id}\nraised-first: no\n` });
  assert.deepEqual(openWords(r).map(x => x.id), [w.id]);
  commitAt(r, "2020-11-21T02:00:00Z", { "interventions/I-0001.md": `# I-0001\n\nwords: ${w.id}\nraised-first: no\n` });
  assert.deepEqual([openWords(r), ownerWords(r, "open").status], [[], 0]);

  const r2 = repo({ "README.md": "records\n", "owner/B-0001.md": "# B-0001 Owner batch\n\nphase: v1\nfrom: R-0001-judge\n" });
  const [a, b] = [word(1, "2020-11-21T00:00:00Z"), word(2, "2020-11-21T00:01:00Z")];
  appendWords(r2, [a, b]);
  assert.deepEqual([
    ownerWords(r2, "mark", "--id", a.id, "--as", "routine").status,
    ownerWords(r2, "mark", "--id", a.id, "--as", "answer", "--batch", "B-0002").status,
    ownerWords(r2, "mark", "--id", a.id, "--as", "answer", "--batch", "B-0001").status,
    ownerWords(r2, "mark", "--id", b.id, "--as", "routine", "--note", "a go-ahead").status,
    ownerWords(r2, "mark", "--id", b.id, "--as", "not-owner", "--note", "the lead's echo").status,
  ], [64, 64, 0, 0, 0]);
  assert.deepEqual(openWords(r2), []);
});

test("G1 raised-first commit order, direction-word coverage, uncommitted refusal, and phaseWindow", () => {
  const early = word(1, "2020-11-21T00:00:00Z"), late = word(2, "2020-11-22T00:00:00Z"), older = word(3, "2020-11-19T00:00:00Z");
  const r = repo({ "README.md": "records\n" });
  appendWords(r, [early, late, older]);
  commitAt(r, "2020-11-20T00:00:00Z", { "decisions/D-0001.md": "# D-0001\n" });
  commitAt(r, "2020-11-21T00:00:00Z", { "decisions/D-0002.md": "# D-0002\n" });
  const interventions = {
    "interventions/I-0001.md": `# I-0001\n\nwords: ${late.id}\nraised-first: D-0001\n`,
    "interventions/I-0002.md": `# I-0002\n\nwords: ${older.id}\nraised-first: D-0001\n`,
    "interventions/I-0003.md": `# I-0003\n\nwords: ${late.id}\nraised-first: D-0099\n`,
    "interventions/I-0004.md": `# I-0004\n\nwords: ${older.id}\nraised-first: no\n`,
    "interventions/I-0005.md": `# I-0005\n\nwords: ${early.id}\nraised-first: D-0002\n`,
    "interventions/I-0006.md": `# I-0006\n\nwords: ${late.id}\nraised-first: maybe\n`,
    "interventions/I-0007.md": `# I-0007\n\nwords: ${late.id}\n`,
  };
  commitAt(r, "2020-11-22T01:00:00Z", interventions);
  const s = inspect(r);
  assert.deepEqual(raisedFailures(s).map(f => f.path), ["interventions/I-0002.md", "interventions/I-0003.md", "interventions/I-0005.md", "interventions/I-0006.md"]);
  assert.match(raisedFailures(s)[0].detail, /D-0001.*2020-11-20T00:00:00Z \([0-9a-f]{12}\).*not before W-0000000003.*2020-11-19T00:00:00Z/);
  assert.match(raisedFailures(s)[2].detail, /not before W-0000000001/);
  assert.deepEqual(s.screening.filter(f => f.rule === "raised-first").map(f => f.path), ["interventions/I-0007.md"]);
  commitAt(r, "2020-11-22T02:00:00Z", {
    "interventions/I-0002.md": interventions["interventions/I-0002.md"] + "\nraised-first: no\n",
    "interventions/I-0003.md": interventions["interventions/I-0003.md"] + "\nraised-first: D-0001\n",
  });
  assert.deepEqual(raisedFailures(inspect(r)).map(f => f.path), ["interventions/I-0005.md", "interventions/I-0006.md"]);
  const checked = runNode("records-check.mjs", ["--repo", r, "--write"]);
  assert.equal(checked.status, 1); assert.match(checked.stdout, /raised-first/);

  const r2 = repo({ "README.md": "records\n" }), dirW = word(1, "2020-11-20T12:00:00Z"), quoted = word(2, "2020-11-22T00:00:00Z");
  appendWords(r2, [dirW, quoted]);
  commitAt(r2, "2020-11-21T00:00:00Z", { "decisions/D-0001.md": "# D-0001\n" });
  assert.equal(ownerWords(r2, "mark", "--id", dirW.id, "--as", "direction", "--intervention", "I-0001").status, 0);
  commitAt(r2, "2020-11-22T01:00:00Z", { "interventions/I-0001.md": `# I-0001\n\nwords: ${quoted.id}\nraised-first: D-0001\n` });
  assert.match(raisedFailures(inspect(r2))[0]?.detail ?? "", /not before W-0000000001/);
  writeFiles(r2, { "decisions/D-0002.md": "# D-0002\n", "interventions/I-0002.md": `# I-0002\n\nwords: ${quoted.id}\nraised-first: D-0002\n` });
  git(r2, "add", "-A");
  assert.ok(raisedFailures(inspect(r2)).some(f => f.path === "interventions/I-0002.md" && /has no commit/.test(f.detail)));

  const hs = [handoff(1, "reviewer-frame", "v0", "2020-11-01T00:00:00Z"), handoff(2, "reviewer-frame", "v1", "2020-11-10T00:00:00Z"), handoff(3, "judge", "v1", "2020-11-12T00:00:00Z"), handoff(4, "reviewer-frame", "v2", "2020-11-20T00:00:00Z")];
  assert.deepEqual(phaseWindow(hs, "v1"), { from: "2020-11-10T00:00:00Z", to: null, start: "R-0002-reviewer-frame", end: null });
  assert.deepEqual(phaseWindow(hs, "v2"), { from: "2020-11-20T00:00:00Z", to: null, start: "R-0004-reviewer-frame", end: null });
  assert.deepEqual(phaseWindow(hs, "v9"), { from: null, to: null, start: null, end: null });
});

test("G1 metrics: directions, raisedFirst, batches, precision, unclassified/open words, and CLI output", () => {
  const dates = ["09T00:00:00Z", "11T00:00:00Z", "12T00:00:00Z", "13T00:00:00Z", "14T00:00:00Z", "15T00:00:00Z", "16T00:00:00Z", "16T12:00:00Z", "19T00:00:00Z"];
  const words = dates.map((d, i) => word(i + 1, `2020-11-${d}`));
  const lines = [handoff(1, "reviewer-frame", "v1", "2020-11-10T00:00:00Z"), handoff(2, "reviewer-frame", "v2", "2020-11-18T00:00:00Z")];
  const batches = Object.fromEntries([[1, "v1"], [2, "v1"], [3, "v1"], [4, "v0"]].map(([n, ph]) => [`owner/B-000${n}.md`, `# B-000${n} Owner batch\n\nphase: ${ph}\nfrom: R-0001-reviewer-frame\n\n### 1. Q\n`]));
  const r = repo({
    "README.md": "records\n", "loop.json": JSON.stringify({ phase: "v1" }) + "\n",
    "metrics/handoffs.jsonl": jsonl(lines), "rounds/0001-reviewer-frame.md": "# R-0001-reviewer-frame\n", "rounds/0002-reviewer-frame.md": "# R-0002-reviewer-frame\n",
    ...batches,
    "owner/answers.jsonl": jsonl([
      { batch: "B-0001", time: "2020-11-12T00:00:00Z", words: "as recommended", outcome: "as-recommended" },
      { batch: "B-0002", time: "2020-11-13T00:00:00Z", words: "yes, but", outcome: "amended" },
      { batch: "B-0004", time: "2020-11-13T00:00:00Z", words: "older phase", outcome: "as-recommended" },
    ]),
  });
  appendWords(r, words);
  commitAt(r, "2020-11-08T00:00:00Z", { "decisions/D-0001.md": "# D-0001\n" });
  for (const [w, i] of [[words[1], "I-0001"], [words[2], "I-0002"], [words[3], "I-0003"], [words[7], "I-0004"], [words[8], "I-0005"]]) {
    assert.equal(ownerWords(r, "mark", "--id", w.id, "--as", "direction", "--intervention", i).status, 0);
  }
  assert.equal(ownerWords(r, "mark", "--id", words[4].id, "--as", "answer", "--batch", "B-0001").status, 0);
  assert.equal(ownerWords(r, "mark", "--id", words[0].id, "--as", "routine", "--note", "before the phase").status, 0);
  commitAt(r, "2020-11-17T00:00:00Z", {
    "interventions/I-0001.md": `# I-0001\n\nwords: ${words[1].id}\nraised-first: D-0001\n`,
    "interventions/I-0002.md": `# I-0002\n\nwords: ${words[2].id}\nraised-first: no\n`,
    "interventions/I-0004.md": `# I-0004\n\nwords: ${words[7].id}\nraised-first: D-0002\n`,
    "interventions/I-0005.md": `# I-0005\n\nwords: ${words[8].id}\nraised-first: D-0001\n`,
    "decisions/D-0002.md": "# D-0002\n", "purpose/P-0001.md": `# P-0001\n\nwords: ${words[5].id}\n`,
  });
  const m = phaseMetrics(r);
  assert.deepEqual([m.phase, m.words, m.ownerDirections, m.raisedFirst, m.raisedFirstShare, m.precision, m.unclassified], ["v1", 8, 4, 2, 0.5, 0.5, 1]);
  assert.deepEqual(m.classes, { direction: 4, answer: 1, routine: 0, "not-owner": 0, unclassified: 1, open: 2 });
  assert.deepEqual(m.directions.map(d => [d.id, d.raisedFirst, d.verified]), [[words[1].id, ["D-0001"], true], [words[2].id, "no", false], [words[7].id, ["D-0002"], false], [words[8].id, ["D-0001"], true]]);
  assert.match(m.directions[2].problems[0], /D-0002.*2020-11-17T00:00:00Z/);
  assert.deepEqual([m.awaitingIntervention, m.batchesSent, m.batchesAnswered, m.unclassifiedWords, m.openWords], [[{ id: words[3].id, intervention: "I-0003" }], 3, 2, [words[5].id], [words[3].id, words[6].id]]);
  assert.deepEqual(m.answersByOutcome, { "as-recommended": 1, amended: 1, other: 0, unlabelled: 0 });

  const json = ownerWords(r, "metrics", "--json"), timeless = v => ({ ...v, ownerWaiting: { ...v.ownerWaiting, intervals: v.ownerWaiting.intervals.map(i => (i.state === "open" ? { ...i, to: "now", seconds: "accruing" } : i)) } });
  assert.equal(json.status, 0); assert.deepEqual(timeless(JSON.parse(json.stdout)), timeless(JSON.parse(JSON.stringify(m))));
  const text = ownerWords(r, "metrics", "--phase", "v1").stdout;
  for (const re of [/^ownerDirections 4$/m, /^raisedFirst 2 \(50%/m, new RegExp(`^open 2.*${words[3].id}.*I-0003.*${words[6].id}$`, "m"), /^precision 50% \(1 as-recommended \/ 2/m]) assert.match(text, re);
  assert.deepEqual([phaseMetrics(r, "v0").words, phaseMetrics(r, "v2").words, phaseMetrics(r, "v2").raisedFirst], [0, 1, 1]);

  const noPhase = repo({ "README.md": "records\n" });
  assert.deepEqual([ownerWords(noPhase, "metrics").status, ownerWords(noPhase, "metrics", "--phase", "v1", "--json").status], [64, 0]);
});

test("priority edge cases, replacement closures, scoped screening, inclusive windows, and not-owner corrections", () => {
  const claimFindings = (text, words, firstCommit = () => ({ sha: "a".repeat(40), time: Date.parse("2020-11-20T00:00:00Z") / 1000 })) =>
    raisedFirstFindings({ interventions: [{ path: "interventions/I-0001.md", id: "I-0001", text }], states: words.map(w => ({ word: w })), ids: new Map([["D-0001", "decisions/D-0001.md"]]), idRegex: IDS, firstCommit });

  const early = word(1, "2020-11-19T00:00:00Z"), late = word(2, "2020-11-21T00:00:00Z");
  const proseRes = claimFindings(`words: ${late.id}\nThe earlier correction was ${early.id}.\nraised-first: D-0001\n`, [early, late]);
  assert.deepEqual([proseRes.claims.get("I-0001").verified, proseRes.failures.length], [false, 1]); assert.match(proseRes.failures[0].detail, /W-0000000001/);

  const known = word(1, "2020-11-21T00:00:00Z");
  for (const ws of [[known], [known, word(2, "unknown")]]) {
    const res = claimFindings(`words: ${known.id}, W-0000000002\nraised-first: D-0001\n`, ws);
    assert.deepEqual([res.claims.get("I-0001").verified, res.failures.length, res.screening.length], [false, 0, 1]);
  }
  const unread = claimFindings(`words: ${known.id}\nraised-first: D-0001\n`, [known], () => undefined);
  assert.deepEqual([unread.claims.get("I-0001").verified, unread.failures.length, unread.screening.length], [false, 0, 1]);

  for (const [cap, verified] of [["2020-11-20T00:00:00.500Z", true], ["2020-11-20T00:00:00Z", false], ["2020-11-19T23:59:59Z", false]]) {
    const w = word(1, cap), res = claimFindings(`words: ${w.id}\nraised-first: D-0001\n`, [w]);
    assert.deepEqual([res.claims.get("I-0001").verified, res.failures.length], [verified, verified ? 0 : 1]);
  }

  const zeroR = repo({ "README.md": "records\n", "loop.json": JSON.stringify({ phase: "v1" }) + "\n" });
  appendWords(zeroR, [word(1, "2020-11-20T00:00:00Z")]);
  const zm = phaseMetrics(zeroR);
  assert.deepEqual([zm.words, zm.ownerDirections, zm.raisedFirstShare, zm.precision, zm.answeredWithOutcome], [0, 0, null, null, 0]);
  assert.match(ownerWords(zeroR, "metrics").stdout, /precision n\/a/);

  const repR = repo({
    "README.md": "records\n",
    ...Object.fromEntries([1, 2, 3].map(n => [`owner/B-000${n}.md`, `# B-000${n} Owner batch\n\nphase: v1\nfrom: R-0001-reviewer-frame\nB-0001\n`])),
    "owner/answers.jsonl": jsonl([
      { batch: "B-0002", time: "2020-11-20T00:00:00Z", words: "yes", outcome: "as-recommended" },
      { batch: "B-0001", time: "2020-11-20T01:00:00Z", replacedBy: "B-0002" },
      { batch: "B-0003", time: "2020-11-20T02:00:00Z", words: "a legacy answer" },
      { batch: "B-0003", time: "2020-11-20T03:00:00Z", words: "another answer", outcome: "other" },
    ]),
  });
  const rm = phaseMetrics(repR, "v1");
  assert.deepEqual([rm.batchesSent, rm.batchesAnswered, rm.answeredWithOutcome, rm.precision], [3, 2, 2, 0.5]);
  assert.deepEqual(rm.answersByOutcome, { "as-recommended": 1, amended: 0, other: 1, unlabelled: 1 });

  const scR = repo({ "README.md": "records\n", "interventions/I-0001.md": "# I-0001\n\nraised-first: D-0099\n" });
  assert.deepEqual([raisedFailures(inspect(scR)).length, raisedFailures(inspect(scR, { own: ["README.md"] })).length], [1, 0]);
  assert.equal(inspect(scR, { own: ["README.md"] }).screening.filter(f => f.rule === "raised-first" && /which no record carries/.test(f.detail)).length, 1);

  const start = "2020-11-20T00:00:00Z", h = handoff(1, "reviewer-frame", "v1", start);
  const winR = repo({ "README.md": "records\n", "loop.json": JSON.stringify({ phase: "v1" }) + "\n", "metrics/handoffs.jsonl": jsonl([h]), [h.record]: `# ${h.id}\n` });
  const boundary = word(2, start);
  appendWords(winR, [word(1, "2020-11-19T23:59:59.999Z"), boundary, word(3, "2999-01-01T00:00:00Z")]);
  writeFiles(winR, { "purpose/P-0001.md": `# P-0001\n\nwords: ${boundary.id}\n` });
  const wm = phaseMetrics(winR);
  assert.deepEqual([wm.words, wm.unclassified, wm.openWords], [1, 0, [boundary.id]]);

  const depR = repo({ "README.md": "records\n", "loop.json": JSON.stringify({ phase: "v1" }) + "\n", "metrics/handoffs.jsonl": jsonl([h]), [h.record]: `# ${h.id}\n` });
  const deputy = { ...word(1, "2020-11-20T01:00:00Z"), source: "codex", text: "  Deputy report: please integrate.\nRaw stays verbatim.  " };
  const ownerW = { ...word(2, "2020-11-20T02:00:00Z"), text: "Measure owner attention." };
  appendWords(depR, [deputy, ownerW]);
  const raw = readFileSync(join(depR, "owner/words.jsonl"), "utf8");
  for (const [w, i] of [[deputy, "I-0001"], [ownerW, "I-0002"]]) assert.equal(ownerWords(depR, "mark", "--id", w.id, "--as", "direction", "--intervention", i).status, 0);
  commitAt(depR, "2020-11-20T03:00:00Z", { "interventions/I-0001.md": `# I-0001\n\nwords: ${deputy.id}\nraised-first: no\n`, "interventions/I-0002.md": `# I-0002\n\nwords: ${ownerW.id}\nraised-first: no\n` });
  assert.equal(phaseMetrics(depR).ownerDirections, 2);
  assert.equal(ownerWords(depR, "mark", "--id", deputy.id, "--as", "not-owner", "--note", "Deputy-to-parent tool message").status, 0);
  const dm = phaseMetrics(depR);
  assert.deepEqual([dm.ownerDirections, dm.classes["not-owner"], dm.raisedFirst, dm.directions.map(d => d.id), dm.openWords, openWords(depR)], [1, 1, 0, [ownerW.id], [], []]);
  assert.equal(JSON.parse(ownerWords(depR, "metrics", "--json").stdout).ownerDirections, 1);
  assert.deepEqual([readFileSync(join(depR, "owner/words.jsonl"), "utf8"), JSON.parse(raw.split("\n")[0]).text], [raw, deputy.text]);
});

test("A1 disposition, A2/R8-1 predicate replay, and measures-zero ownerWaiting", () => {
  for (const [text, disposed, rung] of [
    ["rung: screening predicate\ncarried-by: idle-packages (F-0012 A3)\n", true, "screening predicate"],
    ["rung: Hard  Gate\ncarried-by: records-check.mjs raised-first\n", true, "hard gate"],
    ["rung: owner-only\ncarried-by: none: the owner's taste has no record to compute from\n", true, "owner-only"],
    ["rung: owner-only\ncarried-by: none\n", false, "owner-only"], ["rung: lint\ncarried-by: F-0012\n", false, "lint"],
    ["rung: \ncarried-by: F-0011 item 2\n", false, ""], ["carried-by: F-0012 A3\n", false, null], ["rung: construction\n", false, "construction"],
    ["Which rung carries it: a screening predicate, carried-by F-0012.\nrung of the ladder is still to be written.\n", false, null],
    ["rung: lint\ncarried-by: \nrung: question bank\ncarried-by: engines/frame-reviewer.md\n", true, "question bank"],
  ]) {
    const d = interventionDisposition(text);
    assert.deepEqual([d.disposed, d.rung, d.problems.length === 0], [disposed, rung, disposed], text);
  }
  assert.deepEqual(RUNGS, ["construction", "hard gate", "screening predicate", "question bank", "owner-only"]);

  const seedCadence = extra => {
    const r = repo({ "README.md": "records\n" });
    const loop = { product: r, records: ".", workDir: join(r, "..", `${Date.now()}-work`), phase: "v1", briefs: {}, agents: { actor: { runner: "t3" } }, cadence: { adversarial: 1 } };
    const traj = list => jsonl(list.map(row => ({ phase: "v1", role: "judge", verdict: "CONTINUE", area: "a", time: "2026-11-22T00:00:00Z", ...row })));
    const frame = handoff(1, "reviewer-frame", "v1", "2026-11-22T00:00:00Z");
    commitAt(r, "2026-11-22T00:00:10Z", { "loop.json": JSON.stringify(loop), "metrics/handoffs.jsonl": jsonl([frame]), "rounds/0001-reviewer-frame.md": "# R-0001-reviewer-frame\n", ...extra });
    commitAt(r, "2026-11-22T00:01:00Z", { "metrics/trajectory.jsonl": traj([{ round: 2 }]) });
    return { r, frame, traj };
  };

  const { r, frame, traj } = seedCadence({});
  const adv = [handoff(3, "reviewer-frame", "v1", "2026-11-22T00:02:00Z"), handoff(3, "judge-frame", "v1", "2026-11-22T00:02:00Z")];
  commitAt(r, "2026-11-22T00:02:00Z", { "metrics/handoffs.jsonl": jsonl([frame, ...adv]), "rounds/0003-reviewer-frame.md": "# r\n", "rounds/0003-judge-frame.md": "# j\n" });
  commitAt(r, "2026-11-22T00:03:00Z", { "metrics/trajectory.jsonl": traj([{ round: 2 }, { round: 4 }]) });
  commitAt(r, "2026-11-22T00:04:00Z", { "notes.txt": "unrelated\n" });
  const w1 = word(1, "2026-11-22T00:04:30Z"), w2 = word(2, "2026-11-22T00:04:40Z");
  appendWords(r, [w1, w2]);
  commitAt(r, "2026-11-22T00:05:00Z", {
    "owner/word-marks.jsonl": jsonl([{ id: w1.id, as: "direction", intervention: "I-0001", time: "2026-11-22T00:05:00Z" }, { id: w2.id, as: "direction", intervention: "I-0002", time: "2026-11-22T00:05:00Z" }]),
    "interventions/I-0001.md": `# I-0001\n\nwords: ${w1.id}\nraised-first: no\nrung: screening predicate\ncarried-by: advancing-round-due (lib/cadence.mjs)\n`,
    "interventions/I-0002.md": `# I-0002\n\nwords: ${w2.id}\nrung: screening predicate\ncarried-by: idle-packages (F-0012 A3)\n`,
    "interventions/I-0003.md": "# I-0003\n\nrung: screening predicate\ncarried-by: a check nobody wrote\n",
  });
  const m = phaseMetrics(r, "v1"), due = m.predicates["advancing-round-due"], idle = m.predicates["idle-packages"];
  assert.deepEqual([due.fired, due.falseAlarms, due.episodes.map(e => [e.snapshots, e.corrected]), "credited" in due], [[w1.id], 1, [[1, false], [2, true]], false]);
  assert.deepEqual([idle.fired, idle.notFired, idle.unknown], [[], [w2.id], []]);
  assert.deepEqual(idle.needs, { event: "a committed launch or acknowledgement event for each started package, and the measured capacity at reconciliation", feature: "F-0012" });
  assert.deepEqual([m.directions.map(d => [d.id, d.verified, d.wouldHaveFired]), m.raisedFirst, m.wouldHaveFired.directions, m.wouldHaveFired.words, m.undisposed], [[[w1.id, false, ["advancing-round-due"]], [w2.id, false, []]], 0, 1, [w1.id], []]);
  assert.ok(!m.screening.some(f => f.path === "interventions/I-0001.md") && m.screening.some(f => /I-0003.*no registered predicate/.test(f.detail)));
  const quick = phaseMetrics(r, "v1", { falseAlarms: false });
  assert.deepEqual([quick.raisedFirst, "falseAlarms" in quick.predicates["advancing-round-due"]], [m.raisedFirst, false]);
  const txt = metricsLines(m).join("\n");
  assert.match(txt, /^raisedFirst 0 \(0%/m); assert.match(txt, new RegExp(`^wouldHaveFired 1 of 2.*\\(${w1.id}\\).*never raised first$`, "m"));
  assert.match(txt, /^predicate advancing-round-due [^\n]*W-0000000001/m); assert.doesNotMatch(txt, /verified by predicate|credited/);

  const { r: r8 } = seedCadence({ "decisions/D-0001.md": "# D-0001 Advance\n" });
  const [claimed, declined, unstated] = [word(1, "2026-11-22T00:02:00Z"), word(2, "2026-11-22T00:02:10Z"), word(3, "2026-11-22T00:02:20Z")];
  appendWords(r8, [claimed, declined, unstated]);
  const carried = "rung: screening predicate\ncarried-by: advancing-round-due\n";
  commitAt(r8, "2026-11-22T00:03:00Z", {
    "owner/word-marks.jsonl": jsonl([[claimed, "I-0001"], [declined, "I-0002"], [unstated, "I-0003"]].map(([w, i]) => ({ id: w.id, as: "direction", intervention: i, time: "2026-11-22T00:03:00Z" }))),
    "interventions/I-0001.md": `# I-0001\n\nwords: ${claimed.id}\nraised-first: D-0001\n${carried}`,
    "interventions/I-0002.md": `# I-0002\n\nwords: ${declined.id}\nraised-first: no\n${carried}`,
    "interventions/I-0003.md": `# I-0003\n\nwords: ${unstated.id}\n${carried}`,
  });
  const m8 = phaseMetrics(r8, "v1", { falseAlarms: false });
  assert.deepEqual(m8.directions.map(d => [d.id, d.raisedFirst, d.verified, d.wouldHaveFired]), [[claimed.id, ["D-0001"], true, ["advancing-round-due"]], [declined.id, "no", false, ["advancing-round-due"]], [unstated.id, null, false, ["advancing-round-due"]]]);
  assert.deepEqual([m8.ownerDirections, m8.raisedFirst, m8.raisedFirstShare, m8.wouldHaveFired.words], [3, 1, 1 / 3, [claimed.id, declined.id, unstated.id]]);
  assert.ok(!m8.directions.some(d => "raisedBy" in d) && !m8.screening.some(f => f.rule === "raised-first" && /I-0002/.test(f.detail)));

  const at = iso => Date.parse(iso), sent = { "owner/B-0001.md": at("2026-11-22T00:00:00Z"), "owner/B-0002.md": at("2026-11-22T00:01:00Z"), "owner/B-0003.md": at("2026-11-22T00:02:00Z"), "owner/B-0004.md": null };
  const batch = (n, f = {}) => ({ id: `B-000${n}`, file: `owner/B-000${n}.md`, answers: [], replacedBy: null, ...f });
  const opts = { events: [{ batch: "B-0002", time: "2026-11-22T00:03:00Z", replacedBy: "B-0003" }], now: at("2026-11-22T00:10:00Z"), published: p => sent[p] };
  const ans = batch(1, { answers: [{ time: "2026-11-22T00:05:00Z" }, { time: "2026-11-22T00:04:00Z" }] });
  const w = ownerWaiting([ans, batch(2, { replacedBy: "B-0003" }), batch(3)], opts);
  assert.deepEqual([w.intervals.map(i => [i.batch, i.state, i.seconds]), w.seconds, w.open, w.unknowns], [[["B-0001", "answered", 240], ["B-0002", "replaced", 120], ["B-0003", "open", 480]], 840, ["B-0003"], []]);
  assert.equal(waitingText(w), "840 s over 3 owner batches of the phase, B-0003 still open and accruing");
  assert.equal(ownerWaiting([batch(3)], { ...opts, now: at("2026-11-22T00:20:00Z") }).seconds, 1080);
  assert.equal(ownerWaiting([ans, batch(4)], opts).seconds, null); assert.match(waitingText(ownerWaiting([ans, batch(4)], opts)), /^unknown \(owner\/B-0004\.md.*publication/);
  const badA = ownerWaiting([batch(1, { answers: [{ time: "yesterday" }] })], opts);
  assert.equal(badA.seconds, null); assert.match(waitingText(badA), /B-0001.*valid time/);
  const none = ownerWaiting([], opts);
  assert.deepEqual([none.seconds, waitingText(none)], [0, "0 s (no owner batch sent in the phase)"]);

  const wr = repo({ "README.md": "records\n" }), h0 = handoff(1, "reviewer-frame", "v1", "2020-11-20T00:00:00Z");
  commitAt(wr, "2020-11-20T00:00:00Z", { "loop.json": JSON.stringify({ phase: "v1" }) + "\n", "metrics/handoffs.jsonl": jsonl([h0]), [h0.record]: `# ${h0.id}\n` });
  commitAt(wr, "2020-11-20T01:00:00Z", { "owner/B-0001.md": "# B-0001 Owner batch\n\nphase: v1\nfrom: R-0001-reviewer-frame\n\n### 1. Q\n" });
  commitAt(wr, "2020-11-20T02:00:00Z", { "owner/B-0002.md": "# B-0002 Owner batch\n\nphase: v1\nfrom: R-0001-reviewer-frame\n\n### 1. Q\n", "owner/B-0003.md": "# B-0003 Owner batch\n\nphase: v0\nfrom: R-0001-reviewer-frame\n\n### 1. Q\n" });
  commitAt(wr, "2020-11-20T03:00:00Z", { "owner/answers.jsonl": jsonl([{ batch: "B-0001", time: "2020-11-20T01:30:00Z", words: "yes", outcome: "as-recommended" }]) });
  const before = Date.now(), ow = phaseMetrics(wr).ownerWaiting;
  assert.deepEqual([ow.intervals.map(i => [i.batch, i.state, i.from]), ow.intervals[0].seconds, ow.open], [[["B-0001", "answered", "2020-11-20T01:00:00.000Z"], ["B-0002", "open", "2020-11-20T02:00:00.000Z"]], 1800, ["B-0002"]]);
  assert.ok(ow.intervals[1].seconds >= Math.floor(before / 1000) - Date.parse("2020-11-20T02:00:00Z") / 1000);
  assert.match(ownerWords(wr, "metrics").stdout, /^ownerWaiting \d+ s.*2 owner batches.*B-0002.*open/m);
});
