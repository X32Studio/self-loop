// D-0016, D-0064, D-0067
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { parseHandoffs, ROLES, validateHandoff, validateLeadPatchHandoff } from "../lib/handoff.mjs";
import { check, checkStaged, classify, DEFAULT_LAYOUT, indexOfTree, inspect, openWords, parseLayout } from "../records-check.mjs";
import { fixtures, git, here, repo, scripts } from "./helpers.mjs";

const layoutText = readFileSync(DEFAULT_LAYOUT, "utf8");
const layout = parseLayout(layoutText);
const L0001 = readFileSync(join(fixtures, "l-0001.md"), "utf8");
const SHA_A = "a".repeat(40);

const pad4 = n => String(n).padStart(4, "0");
const jsonl = rows => rows.map(r => JSON.stringify(r)).join("\n") + "\n";
const byRule = (list, rule) => list.filter(f => f.rule === rule);
const recRepo = files => repo({ "README.md": "# r\n", ...files });
const checkRec = (dir, opts = {}) => check(dir, { layoutText, ...opts });
const inspectRec = (dir, opts = {}) => inspect(dir, { layoutText, ...opts });
const inspectMem = (files, opts = {}) => {
  const all = { "README.md": "# r\n", ...files };
  return inspect("/work/records", { files: Object.keys(all), read: p => all[p], layoutText, ...opts });
};
const runRec = (dir, ...args) =>
  spawnSync(process.execPath, [join(scripts, "records-check.mjs"), "--repo", dir, ...args], { encoding: "utf8" });
const putFiles = (dir, files) => {
  for (const [rel, text] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
};
const commitFiles = (dir, files, msg) => {
  putFiles(dir, files);
  git(dir, "add", ...Object.keys(files));
  git(dir, "commit", "-qm", msg);
};
const makeHandoff = (overrides = {}) => {
  const round = overrides.round ?? 1, role = overrides.role ?? "actor", step = overrides.step ?? role;
  const record = overrides.record === undefined ? `rounds/${pad4(round)}-${step}.md` : overrides.record;
  return {
    id: `R-${pad4(round)}-${step}`, role, step, round, phase: "S1", attempt: 1, view: SHA_A,
    agent: { runner: "paseo" }, product: null, audit: { violations: 0 }, record, files: record ? [record] : [],
    ...overrides,
  };
};
const assertMatches = (text, yes, no = []) => {
  for (const re of yes) assert.match(text, re);
  for (const re of no) assert.doesNotMatch(text, re);
};
const assertIndexSync = (dir, extraAdd = [], checkOpts = {}) => {
  assert.equal(runRec(dir, "--write").status, 0);
  const idx = readFileSync(join(dir, "INDEX.md"), "utf8");
  git(dir, "add", "INDEX.md", ...extraAdd);
  assert.equal(checkStaged(dir, { layoutText }).ok, true);
  assert.equal(runRec(dir, "--staged").status, 0);
  git(dir, "commit", "-qm", "index");
  assert.equal(indexOfTree(dir, "HEAD", { layoutText }), idx);
  assert.deepEqual(checkRec(dir, checkOpts).failures, []);
  return idx;
};

test("layout parsing from RECORDS.md, native kinds, and undeclared real-repo file list", () => {
  const kinds = new Set(layout.map(k => k.kind));
  for (const k of ["Purpose", "Decisions", "Design", "Rounds", "Sealed", "Evidence", "Hand-offs", "Trajectory", "Owner batches", "Owner answers", "Interventions", "Lessons", "Engines", "Backtests", "Research", "Repository", "Index"])
    assert.ok(kinds.has(k), k);
  for (const [path, expected] of [
    ["rounds/0031-judge.md", { kind: "Rounds", id: "R-0031-judge", changes: "immutable" }],
    ["rounds/0031-reviewer-diagnosis.md", { kind: "Rounds", id: "R-0031-reviewer-diagnosis", changes: "immutable" }],
    ["decisions/D-0020.md", { kind: "Decisions", id: "D-0020", changes: "immutable" }],
    [".githooks/pre-commit", { kind: "Repository", id: null, changes: "editable" }],
    ["prune/PR-0001.md", { kind: "Prune", id: "PR-0001", changes: "immutable" }],
  ]) assert.deepEqual(classify(layout, path), expected, path);
  for (const [path, field, expected] of [
    ["owner/B-0001.md", "changes", "immutable"], ["owner/answers.jsonl", "changes", "append-only"],
    ["design/access.md", "changes", "editable"], ["sealed/judge/0001-judge.md", "kind", "Sealed"],
    ["owner/words.jsonl", "kind", "Owner words"], ["owner/word-marks.jsonl", "changes", "append-only"],
    ["AGENTS.md", "kind", "Rules"],
  ]) assert.equal(classify(layout, path)[field], expected, path);
  assert.deepEqual([classify(layout, "decisions/D-20.md"), classify(layout, "notes.md")], [null, null]);

  const extra = parseLayout(layoutText, [{ kind: "Owner words", path: "owner/words.jsonl", changes: "append-only", citedAs: "line, by its W- ID" }]);
  assert.deepEqual([extra.filter(k => k.kind === "Owner words").length, classify(extra, "owner/words.jsonl").id], [1, null]);

  const [legit, baseline] = readFileSync(join(fixtures, "example-loop-files.txt"), "utf8").split("# baseline sample\n").map(s => s.split("\n").filter(Boolean));
  assert.ok(legit.length >= 100 && baseline.length >= 50);
  assert.deepEqual(legit.filter(p => !classify(layout, p)), []);
  assert.equal(baseline.filter(p => !classify(layout, p)).length, baseline.length);
});

test("dangling ID and sealed-path screening across actor, reviewer, judge, and generated headers", () => {
  const lesson = L0001.replace("lead ruling T", "decision D-0020");
  assert.notEqual(lesson, L0001);
  const redState = inspectMem({ "lessons/L-0001.md": lesson });
  assert.deepEqual(redState.failures, []);
  assert.deepEqual(byRule(redState.screening, "dangling-id").map(f => [f.path, f.detail]), [["lessons/L-0001.md", "cites D-0020, which no record carries"]]);
  const greenState = inspectMem({ "lessons/L-0001.md": lesson, "decisions/D-0020.md": "# D-0020 Upgrade obligations follow what shipped\n\nby: lead\n" });
  assert.deepEqual(byRule(greenState.screening, "dangling-id"), []);

  const sealedRepo = "/work/sealed-cases", cfg = { sealed: [sealedRepo] };
  const sState = inspectMem({
    "records.json": JSON.stringify(cfg),
    "rounds/0001-actor.md": `# R-0001-actor\n\nRead ${sealedRepo}/case-07.mjs.\n`,
    "rounds/0001-reviewer-frame.md": "# R-0001-reviewer-frame\n\nCompare with sealed/keys.md.\n",
    "rounds/0001-judge.md": `# R-0001-judge\n\nHeld-out: ${sealedRepo}/case-07.mjs\n`,
    "engines/judge.md": `# Judge\n\nExample ${sealedRepo}/case-07.mjs\n`,
    "engines/actor.md": `# Actor\n\nNever read ${sealedRepo}.\n`,
  }, { config: cfg });
  assert.deepEqual(sState.failures.filter(f => f.rule !== "index-drift"), []);
  assert.deepEqual([...new Set(byRule(sState.screening, "sealed-path").map(f => f.path))].sort(), ["engines/actor.md", "rounds/0001-actor.md", "rounds/0001-reviewer-frame.md"]);

  const round = "rounds/0001-judge.md", auditFile = "sealed/judge/0001/judge-1-audit.json";
  const handoff = makeHandoff({
    role: "judge", step: "judge", files: [auditFile, round],
    audit: { violations: 0, denied: 0, flags: 1, file: auditFile }, note: "Read sealed/named-in-note.md",
  });
  const hdrState = inspectMem({
    [auditFile]: "{}\n",
    "metrics/handoffs.jsonl": jsonl([handoff]),
    [round]: [
      `# ${handoff.id}`, "", "phase: S1", "role: judge", "agent: paseo", `view: records@${SHA_A}`,
      "briefs: engines/judge.md", `product: ${SHA_A}`, `audit: 0 violations, 0 denied, 1 flags (${auditFile})`, "",
      "## Public report (verbatim, out/public.md)", "", "audit: 0 violations, 0 denied, 1 flags (sealed/in-the-report.json)", "",
    ].join("\n"),
  });
  assert.deepEqual(hdrState.failures, []);
  const findings = byRule(hdrState.screening, "sealed-path");
  assert.deepEqual(findings.map(({ path, line }) => [path, line]), [["metrics/handoffs.jsonl", 1], [round, 13]]);
  assert.match(findings[0].detail, /sealed\/named-in-note\.md/);
  assert.match(findings[1].detail, /sealed\/in-the-report\.json/);
});

test("a design conflict clears on a decision or a later actor hand-off even with identical design bytes", () => {
  const path = "design/core.md", design = "# Incumbent\n", proposal = "evidence/0002/actor-b-1/out/design/core.md";
  const actor = (round, step, ...extra) => makeHandoff({ round, step, files: [`rounds/${pad4(round)}-${step}.md`, ...extra] });
  const first = actor(2, "actor-a", path), conflicting = actor(2, "actor-b", proposal), later = actor(1, "actor", path);
  conflicting.designConflicts = [{ path, current: createHash("sha256").update(design).digest("hex"), changed: SHA_A, proposal }];
  for (const resolution of ["decision", "later actor hand-off"]) {
    const files = {
      [path]: design, [proposal]: "# Proposal\n", [first.record]: "# First\n", [conflicting.record]: "# Conflict\n",
      [later.record]: "# Later\n", "decisions/D-0001.md": `# D-0001\n\nDiscuss ${conflicting.id}-other.\n`,
    };
    const conflicts = rows => {
      files["metrics/handoffs.jsonl"] = jsonl(rows);
      const state = inspectMem(files);
      assert.deepEqual(state.failures, []);
      return byRule(state.screening, "design-conflict");
    };
    assert.deepEqual(conflicts([first, conflicting]).map(f => f.path), [path]);
    if (resolution === "decision") files["decisions/D-0001.md"] = `# D-0001\n\nKeep the incumbent for \`${conflicting.id}\`.\n`;
    assert.deepEqual(conflicts(resolution === "decision" ? [first, conflicting] : [first, conflicting, later]), []);
  }
});

test("changed records, undeclared files, index sync, and CLI exit codes", () => {
  const answers = "{\"batch\":\"B-0001\",\"time\":\"2026-11-20T00:00:00Z\",\"words\":\"yes\"}\n";
  const mutDir = recRepo({
    "decisions/D-0002.md": "# D-0002\nby: owner\nChosen A.\n",
    "owner/B-0001.md": "# B-0001\n\nphase: P\n", "owner/B-0002.md": "# B-0002\n\nphase: P\n", "owner/answers.jsonl": answers,
  });
  putFiles(mutDir, {
    "decisions/D-0002.md": "# D-0002\nby: owner\nChosen B.\n",
    "owner/B-0001.md": "# B-0001\n\nphase: P\n\n## Answers\n\nOwner (2026-11-20): yes\n",
    "owner/answers.jsonl": `${answers}${answers.replace("B-0001", "B-0002")}`,
  });
  assert.deepEqual(byRule(checkRec(mutDir, { write: true }).screening, "changed-record").map(f => f.path), ["decisions/D-0002.md", "owner/B-0001.md"]);

  const dir = recRepo({ "notes.txt": "x\n" });
  writeFileSync(join(dir, "decisions-draft.txt"), "y\n");
  const lead = inspectRec(dir), handoff = inspectRec(dir, { files: ["README.md", "notes.txt"], own: ["README.md"] });
  assert.deepEqual(lead.failures.map(f => f.path), ["notes.txt"]);
  assert.deepEqual(byRule(lead.screening, "untracked").map(f => f.path), ["decisions-draft.txt"]);
  assert.deepEqual(handoff.failures, []);
  assert.deepEqual(byRule(handoff.screening, "undeclared").map(f => f.path), ["notes.txt"]);

  const red = runRec(dir, "--write");
  assert.equal(red.status, 1);
  assert.match(red.stdout, /undeclared {2}notes\.txt/);
  git(dir, "rm", "-q", "notes.txt");
  for (const args of [["--write"], [], ["--json"]]) assert.equal(runRec(dir, ...args).status, 0);

  const idxDir = recRepo({ "decisions/D-0001.md": "# D-0001 First\n\nby: owner\n", "decisions/D-0002.md": "# D-0002 Second\n\nby: lead\nsupersedes: D-0001\n" });
  const before = checkRec(idxDir);
  assert.equal(existsSync(join(idxDir, "INDEX.md")), false);
  assert.match(before.failures.find(f => f.rule === "index-drift").detail, /missing; fix: node .*records-check\.mjs --repo .* --write/);
  checkRec(idxDir, { write: true });
  const index = readFileSync(join(idxDir, "INDEX.md"), "utf8");
  assert.match(index, /\| D-0001 \| `decisions\/D-0001\.md` \| D-0001 First \| superseded by D-0002 \|/);
  assert.deepEqual(checkRec(idxDir).failures, []);
  writeFileSync(join(idxDir, "INDEX.md"), index.replace("First", "Frist"));
  const [drifted] = checkRec(idxDir).failures;
  assert.deepEqual([drifted.rule, drifted.path], ["index-drift", "INDEX.md"]);
  assert.match(drifted.detail, /differs/);

  const batchDir = recRepo({
    "rounds/0001-judge.md": "# R-0001-judge\n\nExample:\nVERDICT: CONVERGED\n",
    "owner/B-0001.md": "# B-0001\n\n## Answers\n\nOwner (2026-11-20): yes\n", "owner/B-0002.md": "# B-0002\n",
    "owner/answers.jsonl": "{\"batch\":\"B-0002\",\"time\":\"2026-11-20T00:00:00Z\",\"words\":\"yes\"}\n",
  });
  checkRec(batchDir, { write: true });
  assertMatches(readFileSync(join(batchDir, "INDEX.md"), "utf8"), [
    /R-0001-judge \| `rounds\/0001-judge\.md` \| R-0001-judge \| {2}\|/,
    /B-0001 \| `owner\/B-0001\.md` \| B-0001 \| open \|/,
    /B-0002 \| `owner\/B-0002\.md` \| B-0002 \| answered \|/,
  ]);
});

test("screening: worktree citations, scratch paths, commits, digests, secrets, history, stale designs, fast mode, and frozen fixtures", () => {
  assert.match(readFileSync(join(fixtures, "v0.1-post-report-test.log"), "utf8"), /ℹ fail 2/);
  for (const f of readdirSync(here).filter(f => f.endsWith(".mjs")))
    assert.ok(f === "records-check.test.mjs" || !/example-loop["/]|EXAMPLE_LOOP/.test(readFileSync(join(here, f), "utf8")), f);

  const s4State = inspectMem({ "research/judge-28.md": `# Quoted\n\n${readFileSync(join(fixtures, "s4-judge-28-paragraph.md"), "utf8")}` });
  assert.deepEqual(s4State.failures, []);
  const s4Rules = s4State.screening.map(s => `${s.rule} ${s.detail}`);
  assert.ok(s4Rules.some(r => /^bare-line-citation .*judge\/wt\/src\/access\.js:148 /.test(r)));
  assert.ok(s4Rules.some(r => /^scratch-path \/private\/tmp\//.test(r)));

  const dir = recRepo({ "design/access.md": "# Access\n\nCurrent design.\n" });
  const commit = git(dir, "rev-parse", "--short", "HEAD");
  putFiles(dir, {
    "decisions/D-0001.md": `# D-0001\n\nSee design/access.md@${commit} and design/access.md@0000000 and evidence/0001/run.log sha256:${"0".repeat(64)}.\nToken ghp_${"a".repeat(36)}\n`,
    "design/access.md": "# Access\n\n## Round 5 changes\n", "evidence/0001/run.log": "ok\n",
  });
  git(dir, "add", "-A");
  const state = checkRec(dir, { write: true });
  assert.deepEqual(state.failures, []);
  assert.deepEqual(state.screening.map(s => s.rule).sort(), ["commit-citation", "digest", "history-in-design", "secret"]);
  assert.match(state.screening.find(s => s.rule === "commit-citation").detail, /@0000000/);

  const rows = [
    makeHandoff({ round: 1, phase: "S4", view: "1".repeat(40), agent: { runner: "claude" }, files: ["rounds/0001-actor.md", "design/records.md"] }),
    makeHandoff({ round: 2, phase: "A1", view: "1".repeat(40), agent: { runner: "claude" }, files: ["rounds/0002-actor.md", "design/materials.md"] }),
  ];
  const staleState = inspectMem({
    "loop.json": '{"phase":"A1"}\n', "design/records.md": "# Records\n", "design/materials.md": "# Materials\n",
    ...Object.fromEntries(rows.map(h => [h.record, `# ${h.id}\n`])), "metrics/handoffs.jsonl": jsonl(rows),
  });
  assert.deepEqual(staleState.failures, []);
  assert.deepEqual(byRule(staleState.screening, "stale-design").map(f => f.path), ["design/records.md"]);

  const fastFiles = { "notes.txt": "undeclared\n", "research/note.md": "# Note\n\nSee /tmp/scratch/foo.log and src/app.js:12\n" };
  const full = inspectMem(fastFiles), fast = inspectMem(fastFiles, { fast: true });
  assert.ok(full.failures.some(f => f.rule === "undeclared") && fast.failures.some(f => f.rule === "undeclared"));
  assert.ok(byRule(full.screening, "scratch-path").length > 0 && byRule(full.screening, "bare-line-citation").length > 0);
  assert.deepEqual(fast.screening.filter(s => s.rule === "scratch-path" || s.rule === "bare-line-citation"), []);
});

test("owner words settle through managed citations, marks, and opt-in settlesOwnerWords extraKinds", () => {
  const cited = "W-21ee1f9e90", marked = "W-9245ff1826", open = "W-7f721eb4f7", unknown = "W-ffffffffff";
  const s = inspectMem({
    "owner/words.jsonl": [cited, marked, open].map(id => JSON.stringify({ id, text: `Example: ${open}` })).join("\n"),
    "owner/word-marks.jsonl": JSON.stringify({ id: marked, as: "routine" }) + "\n",
    "evidence/0001/raw.md": `Raw output mentioning ${open}\n`,
    "purpose/P-0001.md": "# P-0001 Legacy\n\ndate: 2026-11-20\n",
    "purpose/P-0002.md": `# P-0002 Distilled\n\ndate: 2026-11-21\nwords: ${cited}\n`,
    "purpose/P-0003.md": `# P-0003 Missing\n\ndate: 2026-11-22\n\n## Body\n\nwords: ${unknown}\n`,
    "purpose/P-0004.md": `# P-0004 Unknown\n\ndate: 2026-11-23\nwords: ${unknown}\n`,
  });
  assert.deepEqual(byRule(s.failures, "unknown-owner-word").map(f => f.path), ["purpose/P-0004.md"]);
  assert.deepEqual(byRule(s.screening, "purpose-words").map(f => f.path), ["purpose/P-0003.md"]);
  assert.deepEqual(byRule(s.screening, "open-owner-word").map(f => f.detail), [`${open} has no record citation or mark`]);

  const themed = "W-0000000001", incidental = "W-0000000002";
  const extraKinds = [
    { kind: "Owner themes", path: "owner/themes.md", changes: "editable" },
    { kind: "Notes", path: "owner/notes.md", settlesOwnerWords: "true" },
  ];
  const r2 = repo({
    "records.json": JSON.stringify({ extraKinds }),
    "owner/words.jsonl": [themed, incidental].map(id => JSON.stringify({ id, text: "an owner word" })).join("\n"),
    "owner/themes.md": `# Owner themes\n\nDistilled in D-0003 (${themed}).\n`,
    "owner/notes.md": `# Notes\n\nA reference to ${incidental}.\n`,
    "evidence/0001/raw.md": `# Raw evidence\n\nAn incidental reference to ${incidental}.\n`,
  });
  const old = git(r2, "rev-parse", "HEAD");
  assert.deepEqual(openWords(r2).map(w => w.id), [themed, incidental]);

  extraKinds[0].settlesOwnerWords = true;
  putFiles(r2, { "records.json": JSON.stringify({ extraKinds }) });
  git(r2, "add", "records.json");
  const checked = runRec(r2, "--write", "--json");
  assert.equal(checked.status, 0, checked.stderr || checked.stdout);
  assert.deepEqual(byRule(JSON.parse(checked.stdout).screening, "open-owner-word").map(f => f.detail), [`${incidental} has no record citation or mark`]);
  assert.deepEqual(openWords(r2).map(w => w.id), [themed, incidental]);
  git(r2, "commit", "-qm", "declare owner themes as distillations");
  assert.deepEqual(openWords(r2).map(w => w.id), [incidental]);
  assert.deepEqual(openWords(r2, old).map(w => w.id), [themed, incidental]);
});

test("AC-28: AWS secret screening flags ASIA/AKIA keys and secret access key assignments without false positives", () => {
  const sSlash = "aB3dE6gH9jK2mN5pQ8rS1tU4vW7xY0zA2bC4dE6/";
  const sPlus = "zY9xW8vU7tS6rQ5pN4mK3jH2gE1dB0aZ9yX8wV7+";
  const sEq = "1234567890abcdefghijklmnopqrstuvwxyzABC=";
  for (const [label, body, shouldHit] of [
    ["env-slash", `AWS_SECRET_ACCESS_KEY=${sSlash}\n`, true],
    ["json-lower", `{"aws_secret_access_key": "${sPlus}"}\n`, true],
    ["json-pascal", `{"SecretAccessKey": "${sEq}"}\n`, true],
    ["sts-asia", `Temporary key ${"ASIA" + "A1B2C3D4E5F6G7H8"} in log\n`, true],
    ["iam-akia", `Static key ${"AKIA" + "Z9Y8X7W6V5U4T3S2"} in log\n`, true],
    ["asiatic-word", "The ASIATIC region label is benign.\n", false],
    ["asia-15", `Short tail ${"ASIA" + "A1B2C3D4E5F6G7H"} is not 16 chars.\n`, false],
    ["asia-17", `Long tail ${"ASIA" + "A1B2C3D4E5F6G7H89"} is 17 chars.\n`, false],
    ["ssh-apka", `SSH key ID ${"APKA" + "1234567890ABCDEF"} is public.\n`, false],
    ["secret-41", `AWS_SECRET_ACCESS_KEY=${sSlash}X\n`, false],
    ["secret-39", `AWS_SECRET_ACCESS_KEY=${sSlash.slice(0, 39)}\n`, false],
  ]) {
    const secrets = inspectMem({ "research/sample.md": `# Sample\n\n${body}` }).screening.filter(f => f.rule === "secret");
    assert.equal(secrets.length > 0, shouldHit, `${label}: ${JSON.stringify(secrets)}`);
  }
});

test("D-0064 T5/T10 & D-0067: lead-patch handoffs and PASS trajectory ciReceipt validation", () => {
  assert.deepEqual(ROLES, ["reviewer", "critic", "actor", "judge"]);
  const shaB = "b".repeat(40), shaC = "c".repeat(40);
  const makeLp = overrides => ({
    id: "LP-0001", time: "2026-11-27T00:00:00Z", phase: "v1", role: "lead-patch",
    product: { base: SHA_A, commit: shaB }, files: ["scripts/fix.mjs"], reason: "fix typo",
    verify: { command: "node --test scripts/test/fix.test.mjs", exit: 0 }, audit: { violations: 0 }, ...overrides,
  });
  const lp1 = makeLp({ lines: { added: 2, deleted: 1, total: 3 } });
  const lp2 = makeLp({ id: "LP-0002", time: "2026-11-27T00:05:00Z", record: null, product: { base: shaB, commit: shaC }, files: ["scripts/a.mjs", "scripts/b.mjs"], reason: "sync second patch", verify: { command: "node --test", exit: 0 } });
  const actor = makeHandoff({ time: "2026-11-27T00:10:00Z", phase: "v1", product: { base: shaC, commit: shaC } });

  for (const row of [lp1, lp2]) assert.equal(validateHandoff(row), row);
  assert.equal(validateLeadPatchHandoff(lp1), lp1);
  assert.equal(parseHandoffs(jsonl([lp1, lp2, actor])).length, 3);
  assert.deepEqual(inspectMem({ "loop.json": '{"phase":"v1"}\n', "rounds/0001-actor.md": "# R-0001-actor\n", "metrics/handoffs.jsonl": jsonl([lp1, lp2, actor]) }).failures, []);
  assert.equal(byRule(inspectMem({ "metrics/handoffs.jsonl": jsonl([lp1, { ...lp2, id: "LP-0001" }]) }).failures, "handoff").some(f => /two hand-offs for LP-0001/.test(f.detail)), true);

  for (const [label, patch] of [
    ["bad-id", { id: "R-0001-actor" }], ["round-record", { record: "rounds/0001-lead-patch.md" }],
    ["equal-shas", { product: { base: SHA_A, commit: SHA_A } }], ["too-many-files", { files: ["a.mjs", "b.mjs", "c.mjs", "d.mjs"] }],
    ["empty-files", { files: [] }], ["traversal-file", { files: ["../escape.mjs"] }], ["blank-reason", { reason: "   " }],
    ["failed-verify", { verify: { command: "node --test", exit: 1 } }], ["missing-verify-cmd", { verify: { command: "", exit: 0 } }],
    ["nonzero-audit", { audit: { violations: 1 } }], ["over-line-cap", { lines: { added: 21, deleted: 0, total: 21 } }],
    ["mismatched-lines", { lines: { added: 2, deleted: 1, total: 4 } }], ["bad-time", { time: "not-a-date" }],
  ]) {
    const bad = { ...lp1, ...patch };
    assert.throws(() => validateHandoff(bad), Error, label);
    assert.equal(byRule(inspectMem({ "metrics/handoffs.jsonl": jsonl([bad]) }).failures, "handoff").length > 0, true, label);
  }

  const ciPath = "evidence/0002/ci.json";
  const goodReceipt = { repository: "example/p", sha: SHA_A, ci: "success", ok: true, missing: [], conclusions: { "github-actions/verify": "success" } };
  const trajRow = { round: 2, phase: "v1", role: "critic", area: "core", verdict: "PASS", commit: SHA_A, suite: "3/0", ci: "success", ciReceipt: ciPath };
  assert.deepEqual(inspectMem({ [ciPath]: JSON.stringify(goodReceipt), "metrics/trajectory.jsonl": jsonl([trajRow]) }).failures, []);
  for (const patch of [{ sha: "0".repeat(40) }, { ok: false }, { ci: "failure" }]) {
    const st = inspectMem({ [ciPath]: JSON.stringify({ ...goodReceipt, ...patch }), "metrics/trajectory.jsonl": jsonl([trajRow]) });
    assert.equal(byRule(st.failures, "trajectory").some(f => f.path === "metrics/trajectory.jsonl"), true);
  }
});

test("F-0015 & F-0016 A6: --staged guard, --prune dry-run/apply, and supersedes extraction", () => {
  const dir = recRepo({});
  assertIndexSync(dir);
  for (const [rel, body, re, cleanup] of [
    ["prompts/draft.md", "# Draft\n", /certain\tstaged-stray-file\tprompts\/draft\.md/, () => git(dir, "reset", "-q", "HEAD", "--", "prompts/draft.md")],
    ["decisions/D-0001.md", "# D-0001 Test\n\nby: owner\n", /certain\tstaged-index-drift\tINDEX\.md/, () => { assert.equal(runRec(dir, "--write").status, 0); git(dir, "add", "INDEX.md"); }],
  ]) {
    putFiles(dir, { [rel]: body });
    git(dir, "add", rel);
    const res = runRec(dir, "--staged");
    assert.equal(res.status, 2);
    assert.match(res.stderr, re);
    cleanup();
    assert.equal(runRec(dir, "--staged").status, 0);
  }

  const pDir = recRepo({
    "rounds/0001-actor.md": "# R-0001-actor\n", "rounds/0005-actor.md": "# R-0005-actor\n",
    "evidence/0001/actor-1/out/old.txt": "old\n", "evidence/0005/actor-1/out/new.txt": "new\n",
  });
  assertIndexSync(pDir);
  const dry = runRec(pDir, "--prune", "--retain-rounds", "1", "--dry-run", "--json");
  assert.deepEqual([dry.status, JSON.parse(dry.stdout).prunedFiles.length, existsSync(join(pDir, "evidence/0001/actor-1/out/old.txt"))], [0, 1, true]);
  const app = runRec(pDir, "--prune", "--retain-rounds", "1", "--apply", "--json");
  assert.deepEqual([app.status, JSON.parse(app.stdout).tombstonePath, existsSync(join(pDir, "evidence/0001/actor-1/out/old.txt")), runRec(pDir).status], [0, "prune/PR-0001.md", false, 0]);

  const supIdx = assertIndexSync(recRepo({
    "decisions/D-0001.md": "# D-0001 First\n\nby: owner\nstatus: active\n",
    "decisions/D-0002.md": "# D-0002 Second\n\nby: owner\nsupersedes: D-0001\nstatus: active\n",
    "decisions/D-0003.md": "# D-0003 Cross and self\n\nby: lead\nsupersedes: P-0001, D-0003, D-9999\nstatus: active\n",
    "purpose/P-0001.md": "# P-0001 First purpose\n\nstatus: active\n",
    "purpose/P-0002.md": "# P-0002 Second purpose\n\nsupersedes: P-0001\nstatus: active\n",
    "plans/PL-0001.md": "# PL-0001 First plan\n\nscope: v1/a\nphase: v1\n",
    "plans/PL-0002.md": "# PL-0002 Second plan\n\nscope: v1/a\nphase: v1\nsupersedes: PL-0001\n",
    "evidence/0009/actor-c-1/out/context-read.txt": "quoted excerpt:\nsupersedes: D-0001\nsupersedes: D-0002\n",
    "rounds/0001-actor.md": "# R-0001-actor\n\nQuoted:\nsupersedes: D-0002\n",
  }));
  assertMatches(supIdx, [
    /\| D-0001 \| `decisions\/D-0001\.md` \| D-0001 First \| superseded by D-0002 \|/,
    /\| D-0002 \| `decisions\/D-0002\.md` \| D-0002 Second \| active \|/,
    /\| D-0003 \| `decisions\/D-0003\.md` \| D-0003 Cross and self \| active \|/,
    /\| P-0001 \| `purpose\/P-0001\.md` \| P-0001 First purpose \| superseded by P-0002 \|/,
    /\| PL-0001 \| `plans\/PL-0001\.md` \| PL-0001 First plan \| superseded by PL-0002 \|/,
  ], [/superseded by evidence\//, /superseded by R-0001-actor/, /superseded by D-0003/]);
});

test("P-0024: renderIndex compacts high-volume standard kinds and non-normative extraKinds while preserving active records and exact sync", () => {
  const files = {
    "purpose/P-0001.md": "# P-0001 Core Purpose\n\nstatus: active\n",
    "decisions/D-0001.md": "# D-0001 Active Decision\n\nby: owner\nstatus: active\n",
    "blueprint/F-0001.md": "# F-0001 Active Feature\n\nid: F-0001\nphase: v1\nrequirements: P-0001\n",
    "design/active-spec.md": "# Active Spec\n", "interventions/I-0001.md": "# I-0001 Intervention\n",
    "lessons/L-0001.md": "# L-0001 Lesson\n", "sealed/judge/0001/judge-1.md": "# Sealed\n",
  };
  for (let i = 1; i <= 30; i++) for (let j = 1; j <= 4; j++) files[`evidence/${pad4(i)}/actor-${j}/out/log.txt`] = "ok\n";
  for (let i = 1; i <= 25; i++) files[`rounds/${pad4(i)}-actor.md`] = `# R-${pad4(i)}-actor\n`;
  for (let i = 1; i <= 25; i++) files[`decisions/D-${pad4(i)}.md`] = `# D-${pad4(i)} Decision ${i}\n\nby: owner\nstatus: active\n`;
  for (let i = 1; i <= 15; i++) files[`design/spec-${pad4(i)}.md`] = `# Spec ${i}\n`;
  for (let i = 1; i <= 12; i++) files[`prune/PR-${pad4(i)}.md`] = `# PR-${pad4(i)} Prune\n`;
  for (let i = 1; i <= 15; i++) files[`plans/PL-${pad4(i)}.md`] = `# PL-${pad4(i)} Plan ${i}\n\nscope: s\nphase: v1${i > 1 && i <= 13 ? `\nsupersedes: PL-${pad4(i - 1)}` : ""}\n`;
  const idx = assertIndexSync(recRepo(files), ["BLUEPRINT.md"]);
  assert.ok(Buffer.byteLength(idx, "utf8") <= 16 * 1024);
  assertMatches(idx, [
    /\| `evidence\/` \(30 folders: `evidence\/0001\/`\.\.`evidence\/0030\/`\) \| 120 \|/,
    /\| `prune\/` \(`PR-0001`\.\.`PR-0012`\) \| 12 \|/,
    /\| — \| `rounds\/` \(15 earlier\) \| `R-0001-actor`\.\.`R-0015-actor` \| summarized \|/,
    /\| R-0016-actor \| `rounds\/0016-actor\.md`/, /\| R-0025-actor \| `rounds\/0025-actor\.md`/,
    /\| — \| `decisions\/` \(15 earlier\) \| `D-0001`\.\.`D-0015` \| summarized \|/,
    /\| D-0016 \| `decisions\/D-0016\.md`/, /\| D-0025 \| `decisions\/D-0025\.md`/,
    /\| — \| `design\/` \(6 earlier\) \| `design\/active-spec\.md`\.\.`design\/spec-0005\.md` \| summarized \|/,
    /\| — \| `design\/spec-0015\.md`/,
    /\| — \| `plans\/` \(12 superseded\) \| `PL-0001`\.\.`PL-0012` \| superseded \|/,
    /\| PL-0015 \| `plans\/PL-0015\.md`/, /\| P-0001 \|/, /\| F-0001 \|/,
  ], [/\| R-0001-actor \|/, /\| D-0001 \| `decisions\/D-0001\.md`/, /`design\/spec-0001\.md`/]);

  const extraKinds = [
    { kind: "Delegations", path: "delegations/T-NNNN.md", changes: "immutable", citedAs: "T-NNNN" },
    { kind: "Reviews", path: "reviews/<slug>.md", changes: "immutable" },
  ];
  const xFiles = { "records.json": JSON.stringify({ extraKinds }) + "\n" };
  for (let i = 1; i <= 25; i++) xFiles[`delegations/T-${pad4(i)}.md`] = `# T-${pad4(i)} Delegation ${i}\n`;
  for (let i = 1; i <= 15; i++) xFiles[`reviews/2026-11-${String(i).padStart(2, "0")}.md`] = `# Review ${i}\n`;
  for (let i = 1; i <= 12; i++) xFiles[`lessons/L-${pad4(i)}.md`] = `# L-${pad4(i)} Lesson ${i}\n`;
  const xDir = recRepo(xFiles), xIdx = assertIndexSync(xDir, [], { config: { extraKinds } });
  assert.equal(runRec(xDir).status, 0);
  assertMatches(xIdx, [
    /\| — \| `delegations\/` \(15 earlier\) \| `T-0001`\.\.`T-0015` \| summarized \|/,
    /\| T-0016 \| `delegations\/T-0016\.md`/, /\| T-0025 \| `delegations\/T-0025\.md`/,
    /\| — \| `reviews\/` \(5 earlier\) \| `reviews\/2026-11-01\.md`\.\.`reviews\/2026-11-05\.md` \| summarized \|/,
    /\| — \| `reviews\/2026-11-06\.md`/, /\| — \| `reviews\/2026-11-15\.md`/,
    /\| L-0001 \| `lessons\/L-0001\.md`/, /\| L-0012 \| `lessons\/L-0012\.md`/,
  ], [/\| T-0001 \| `delegations\/T-0001\.md`/, /\| T-0015 \| `delegations\/T-0015\.md`/, /\| — \| `reviews\/2026-11-05\.md`/, /`lessons\/` \(\d+ earlier\)/]);
});

test("F-0021: records-check verifies prune-tree, archive-history, and filesCompacted tombstones, rejects tampered treeSha/missing blobs/tombstones, and supports --prune --deep", () => {
  const h = makeHandoff({
    time: "2026-11-20T00:00:00Z", phase: "v1", agent: { runner: "paseo" }, product: { base: SHA_A, commit: SHA_A },
    files: ["rounds/0001-actor.md", "evidence/0001/actor-1/a.txt", "evidence/0001/actor-1/b.txt"],
  });
  const dir = recRepo({
    "decisions/D-0001.md": "# D-0001\n\nby: owner\nRef R-0001-actor and evidence/0001/actor-1/a.txt.\n",
    "rounds/0001-actor.md": "# R-0001-actor\n", "rounds/0015-actor.md": "# R-0015-actor\n",
    "evidence/0001/actor-1/a.txt": "alpha\n", "evidence/0001/actor-1/b.txt": "beta\n", "metrics/handoffs.jsonl": jsonl([h]),
  });
  assertIndexSync(dir);
  const deep = runRec(dir, "--prune", "--retain-rounds", "2", "--deep", "--apply", "--json");
  assert.equal(deep.status, 0, deep.stderr);
  const deepJson = JSON.parse(deep.stdout);
  assert.deepEqual([deepJson.prunedTrees.length, deepJson.archivedHistory.length, deepJson.compactedHandoffs], [1, 1, 1]);
  assert.deepEqual([existsSync(join(dir, "evidence/0001/actor-1/a.txt")), existsSync(join(dir, "rounds/0001-actor.md")), runRec(dir).status], [false, false, 0]);
  const okState = checkRec(dir);
  assert.deepEqual([okState.failures, byRule(okState.screening, "dangling-id")], [[], []]);
  const goodPr = readFileSync(join(dir, deepJson.tombstonePath), "utf8"), origTreeSha = deepJson.prunedTrees[0].treeSha;
  const badSha = `${origTreeSha[0] === "0" ? "1" : "0"}${origTreeSha.slice(1)}`;
  commitFiles(dir, { [deepJson.tombstonePath]: goodPr.replace(origTreeSha, badSha) }, "tamper treeSha");
  assert.ok(checkRec(dir).failures.some(f => /treeSha/.test(f.detail)));
  const fakeH = { ...h, files: [...h.files, "evidence/0001/actor-1/never-existed.txt"] };
  commitFiles(dir, { [deepJson.tombstonePath]: goodPr, "metrics/handoffs.jsonl": jsonl([fakeH]) }, "restore treeSha with missing blob");
  assert.ok(byRule(checkRec(dir).failures, "handoff").some(f => /never-existed\.txt/.test(f.detail)));
  const standalone = recRepo({ "evidence/0001/a.txt": "a\n" });
  const orig = git(standalone, "rev-parse", "HEAD"), goodTree = git(standalone, "rev-parse", `${orig}:evidence/0001`);
  git(standalone, "rm", "-q", "evidence/0001/a.txt");
  const row7 = shaVal => `# PR-0001\n\n| Path | Action | Tree SHA | Bytes | Origin commit | Files | Notes |\n|---|---|---|---:|---|---:|---|\n| \`evidence/0001\` | prune-tree | \`${shaVal}\` | 2 | \`${orig}\` | 1 | — |\n`;
  putFiles(standalone, { "prune/PR-0001.md": row7(goodTree), "prune/PR-0002.md": "# PR-0002 Empty\n" });
  git(standalone, "add", "prune/PR-0001.md", "prune/PR-0002.md");
  assertIndexSync(standalone);
  const compRow = tomb => jsonl([makeHandoff({ files: ["rounds/0001-actor.md"], filesCompacted: { count: 2, sha256: "a".repeat(64), tombstone: tomb } })]);
  commitFiles(standalone, { "rounds/0001-actor.md": "# R-0001-actor\n", "metrics/handoffs.jsonl": compRow("PR-0001") }, "valid filesCompacted");
  assertIndexSync(standalone);
  commitFiles(standalone, { "metrics/handoffs.jsonl": compRow("PR-9999") }, "missing filesCompacted tombstone");
  assert.ok(byRule(checkRec(standalone).failures, "handoff").length > 0);
  commitFiles(standalone, { "metrics/handoffs.jsonl": compRow("PR-0002") }, "empty filesCompacted tombstone");
  assert.ok(byRule(checkRec(standalone).failures, "handoff").length > 0);
  commitFiles(standalone, { "metrics/handoffs.jsonl": compRow("PR-0001"), "prune/PR-0001.md": row7("0".repeat(40)) }, "tampered standalone prune-tree");
  assert.ok(byRule(checkRec(standalone).failures, "prune").some(f => /treeSha/.test(f.detail)));
});

test("staged checks use the hook index and reject unmerged entries", () => {
  const dir = recRepo({}), env = { ...process.env, GIT_INDEX_FILE: join(dir, ".git", "candidate") };
  const input = "100644 " + git(dir, "rev-parse", "HEAD:README.md") + " 2\tREADME.md\n";
  assert.equal(spawnSync("git", ["-C", dir, "update-index", "--index-info"], { env, input }).status, 0);
  assert.match(spawnSync(process.execPath, [join(scripts, "records-check.mjs"), "--repo", dir, "--staged"], { env, encoding: "utf8" }).stderr, /unmerged/);
});
