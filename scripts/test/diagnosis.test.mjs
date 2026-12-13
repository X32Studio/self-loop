// D-0016, D-0017, D-0069, design/alarm-gate.md#measured
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { EXIT, recordCall } from "../call.mjs";
import { node } from "../lib/commands.mjs";
import { alarmKeys, firings, taskOfRecord, undiagnosedAlarms } from "../lib/diagnosis.mjs";
import { idOf, recordOf } from "../lib/handoff.mjs";
import { pruneAndCompactRecords } from "../lib/records-prune.mjs";
import { parseRows } from "../trajectory.mjs";
import { fixtures, git, isolatedEnv, repo, roomyStore, scripts, setup, temp } from "./helpers.mjs";

process.env.SELF_LOOP_LOAD_DIR = temp("self-loop-load-");

const TRAJECTORY = "metrics/trajectory.jsonl";
const row = (round, fields = {}) => ({ round, phase: "S5", role: "judge", area: "core", verdict: "CONTINUE", opened: "-", closed: "-", suite: "1/0", ...fields });
const put = (dir, path, text) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
const append = (records, ...rows) => {
  const file = join(records, TRAJECTORY);
  put(records, TRAJECTORY, (existsSync(file) ? readFileSync(file, "utf8") : "") + rows.map(r => JSON.stringify(r) + "\n").join(""));
  git(records, "add", TRAJECTORY);
  git(records, "commit", "-qm", `trajectory: round ${rows.map(r => r.round).join(",")}`);
};
const diagnosis = (keys, extra = "") => `Mode: DIAGNOSIS.\nfeatures: none\n${keys === null ? "" : `alarms: ${keys}\n`}${extra}`;
const partly = [row(1, { opened: "bug:A" }), row(2)];

test("the task's alarms: lines and the record's task section are read exactly", () => {
  assert.deepEqual(alarmKeys("x\nalarms: a:b:1, `c:d` ,\r\nalarms:e\nnot alarms: f\n"), ["a:b:1", "c:d", "e"]);
  const record = "# R-0002-reviewer-diagnosis\n\nphase: v1\n\n## Task (verbatim)\n\n```text\nalarms: k:1\n```\n\n## Report (verbatim)\n\nalarms: k:2\n## Report (verbatim)\nalarms: k:3\n";
  assert.deepEqual(alarmKeys(taskOfRecord(record)), ["k:1"], "the reviewer's report never names a key");
});

test("an alarm fired on the row that last changed it: a grown alarm fires anew, an unchanged one keeps its row", () => {
  const parsed = list => parseRows(list.map(r => JSON.stringify(r)).join("\n"));
  const [areaRounds] = firings(parsed([row(1), row(2), row(3), row(4, { area: "other" })])).filter(a => a.type === "area-rounds");
  assert.equal(areaRounds.key, "area-rounds:S5:core");
  assert.equal(areaRounds.row, 2, "rounds 1-3 raised it on row 3 (index 2); a row of another area left it as it was");
  const grown = parsed([row(1), row(2), row(3), row(4, { area: "other" }), row(4)]);
  assert.equal(firings(grown).find(a => a.key === "area-rounds:S5:core").row, 4, "a fourth round of the area changed its evidence");
});

// D-0017, design/alarm-gate.md#measured
function replayRecords(replay, ciOf) {
  const records = repo({ "README.md": "# replay\n" });
  const rowTexts = replay.rows.map(text => { const r = JSON.parse(text); return JSON.stringify({ ...r, ci: ciOf(r) }); });
  const events = [
    ...replay.handoffs.map(h => ({ time: h.time, order: 0, h })),
    ...rowTexts.map(text => ({ time: JSON.parse(text).time, order: 1, text })),
  ].sort((a, b) => a.time.localeCompare(b.time) || a.order - b.order);
  const commits = [];
  let handoffs = "", rows = "";
  for (const e of events) {
    if (e.h) {
      const record = recordOf(e.h.round, e.h.step);
      const task = `Task of ${e.h.id}.\n${replay.alarmsLines[e.h.id] ?? ""}`.trim();
      put(records, record, `# ${e.h.id}\n\nphase: v1\n\n## Task (verbatim)\n\n\`\`\`text\n${task}\n\`\`\`\n\n## Report (verbatim)\n\nreport\n`);
      handoffs += JSON.stringify({ ...e.h, record, files: [record], attempt: 1, agent: { runner: "claude" }, product: null, audit: { violations: 0 } }) + "\n";
      put(records, "metrics/handoffs.jsonl", handoffs);
    } else {
      rows += e.text + "\n";
      put(records, TRAJECTORY, rows);
    }
    git(records, "add", "-A");
    git(records, "commit", "-qm", e.h?.id ?? "trajectory row");
    commits.push({ time: e.time, sha: git(records, "rev-parse", "HEAD") });
  }
  const firstOfView = new Map();
  for (const h of replay.handoffs) if (!firstOfView.has(h.view) || h.time < firstOfView.get(h.view)) firstOfView.set(h.view, h.time);
  const viewOf = h => commits.findLast(c => c.time < firstOfView.get(h.view)).sha;
  const keysOf = h => undiagnosedAlarms(records, viewOf(h), "v1").map(a => a.key).sort();
  const calls = replay.handoffs.filter(h => h.role !== "reviewer");
  return { records, rows, calls, keysOf, ids: (round, refused) => calls.filter(h => round(h.round) && refused === Boolean(keysOf(h).length)).map(h => h.id) };
}

test("admission (D-0017): the v1 replay refuses round 2 for ci-absent:v1:1 alone, and rounds 3 and 4 for their alarms", () => {
  const replay = JSON.parse(readFileSync(join(fixtures, "v1-alarm-replay.json"), "utf8"));
  const real = replayRecords(replay, r => r.ci);
  assert.deepEqual(real.ids(() => true, false), ["R-0001-critic", "R-0001-actor", "R-0001-judge"]);
  for (const h of real.calls.filter(h => h.round === 2)) assert.deepEqual(real.keysOf(h), ["ci-absent:v1:1"], h.id);
  assert.deepEqual(real.keysOf(real.calls.find(h => h.id === "R-0003-critic")),
    ["blocker-recurring:tip-ci-evidence", "ci-absent:v1:1", "ci-absent:v1:2", "partly-closed:v1:watch:2"]);
  assert.deepEqual(real.ids(r => r >= 3, true), ["R-0003-critic", "R-0003-actor", "R-0003-judge", "R-0004-critic", "R-0004-actor", "R-0004-actor-b", "R-0004-judge"]);
  assert.deepEqual(undiagnosedAlarms(real.records, "HEAD", "v1").map(a => a.key), ["ci-absent:v1:1", "ci-absent:v1:2", "ci-absent:v1:3", "ci-absent:v1:4"],
    "R-0005-reviewer-diagnosis named the other four alarms");

  const roundOneGreen = replayRecords(replay, r => r.round === 1 ? "success" : r.ci);
  assert.deepEqual(roundOneGreen.ids(r => r <= 2, true), []);
  assert.deepEqual(roundOneGreen.ids(r => r <= 2, false), ["R-0001-critic", "R-0001-actor", "R-0001-judge", "R-0002-critic", "R-0002-actor", "R-0002-judge", "R-0002-actor-b"]);
});

test("admission: with every candidate green, the v1 replay refuses exactly rounds 3 and 4, and a grown alarm again", () => {
  const replay = JSON.parse(readFileSync(join(fixtures, "v1-alarm-replay.json"), "utf8"));
  const green = replayRecords(replay, () => "success");
  assert.deepEqual(green.ids(() => true, true), ["R-0003-critic", "R-0003-actor", "R-0003-judge", "R-0004-critic", "R-0004-actor", "R-0004-actor-b", "R-0004-judge"]);
  assert.deepEqual(green.ids(() => true, false), ["R-0001-critic", "R-0001-actor", "R-0001-judge", "R-0002-critic", "R-0002-actor", "R-0002-judge", "R-0002-actor-b"]);
  assert.deepEqual(undiagnosedAlarms(green.records, "HEAD", "v1"), []);
  const rows = green.rows + JSON.stringify({ ...JSON.parse(replay.rows[3]), ci: "success", time: "2026-11-21T20:00:00Z", round: 5, opened: "-", closed: "tip-ci-evidence:R1-5" }) + "\n";
  put(green.records, TRAJECTORY, rows);
  git(green.records, "commit", "-qam", "round 5");
  assert.deepEqual(undiagnosedAlarms(green.records, "HEAD", "v1").map(a => a.key), ["area-rounds:v1:watch"]);
});

test("recorded after (D-0017 item 3): the later time decides; on the same second, the commit that added the diagnosis must hold the row", () => {
  const key = "partly-closed:S5:core:2";
  const world = (rowTime, diagnosisTime, together) => {
    const records = repo({ "README.md": "# order\n" });
    const record = "rounds/0003-reviewer-diagnosis.md";
    const rows = partly.map(r => JSON.stringify({ ...r, time: rowTime }) + "\n").join("");
    const handoff = JSON.stringify({ id: "R-0003-reviewer-diagnosis", time: diagnosisTime, phase: "S5", round: 3, step: "reviewer-diagnosis",
      role: "reviewer", record, files: [record], view: "f".repeat(40), attempt: 1, agent: { runner: "claude" }, product: null, audit: { violations: 0 } }) + "\n";
    const diagnose = () => {
      put(records, record, `# R-0003-reviewer-diagnosis\n\n## Task (verbatim)\n\nalarms: ${key}\n`);
      put(records, "metrics/handoffs.jsonl", handoff);
    };
    if (together === "diagnosis first") { diagnose(); git(records, "add", "-A"); git(records, "commit", "-qm", "diagnosis"); }
    put(records, TRAJECTORY, rows);
    if (together !== "diagnosis first") diagnose();
    git(records, "add", "-A");
    git(records, "commit", "-qm", "rows");
    return undiagnosedAlarms(records, "HEAD", "S5").map(a => a.key);
  };
  assert.deepEqual(world("2026-11-21T18:00:00Z", "2026-11-21T17:59:59Z", "one commit"), [key], "an earlier diagnosis never covers, even in the row's commit");
  assert.deepEqual(world("2026-11-21T18:00:00Z", "2026-11-21T18:00:01Z", "diagnosis first"), [], "a later time covers");
  assert.deepEqual(world("2026-11-21T18:00:00Z", "2026-11-21T18:00:00Z", "diagnosis first"), [key], "same second: the diagnosis's commit lacks the row");
  assert.deepEqual(world("2026-11-21T18:00:00Z", "2026-11-21T18:00:00Z", "one commit"), [], "same second: its commit holds the row");
  assert.deepEqual(world("-", "2026-11-21T17:00:00Z", "diagnosis first"), [key], "a row without a time: commit order decides");
});

function configure(s) {
  s.cfg.configFile = join(s.dir, "loop.json");
  writeFileSync(s.cfg.configFile, JSON.stringify(s.cfg));
}

function recovery(s, text, round, key, ...flags) {
  if (!flags.includes("--base")) assert.deepEqual(alarmKeys(text.replace(/^[ \t]+/gm, "")), [key]);
  const commands = text.match(/node .*call\.mjs.* --step reviewer-diagnosis\b.*/g);
  assert.deepEqual(commands, [node("call.mjs", s.cfg.configFile, "reviewer", "--round", round,
    "--step", "reviewer-diagnosis", "--render-task", "--alarms", key, ...flags)]);
  return commands[0];
}

function execute(command) {
  const result = spawnSync("bash", ["-c", command], { encoding: "utf8", env: isolatedEnv({ SELF_LOOP_OWNER_STORE: roomyStore() }) });
  assert.equal(result.status, EXIT.done, result.stderr);
  return JSON.parse(result.stdout);
}

function checkDiagnosis(s, handoff, round, key) {
  assert.equal(handoff.id, idOf(round, "reviewer-diagnosis"));
  const task = taskOfRecord(git(s.records, "show", "HEAD:" + handoff.record));
  assert.deepEqual(alarmKeys(task), [key]);
  assert.ok(task.includes("base: " + git(s.product, "rev-parse", s.cfg.branch)));
  assert.deepEqual(undiagnosedAlarms(s.records, "HEAD", s.cfg.phase), []);
}

test("call.mjs refuses a critic, actor or judge call, dry run and preparation while an alarm waits; the reviewer is never refused", async () => {
  const s = await setup({});
  configure(s);
  let command;
  append(s.records, ...partly);
  const head = git(s.records, "rev-parse", "HEAD");
  for (const role of ["critic", "actor", "judge"]) {
    for (const dry of [false, true]) {
      const r = s.run(role, { dry });
      assert.equal(r.code, EXIT.records, r.message);
      assert.equal(r.ws, undefined, "no workspace");
      command = recovery(s, r.message, 1, "partly-closed:S5:core:2");
    }
    s.cfg.agents[role] = { runner: "paseo", provider: "claude" };
    const prepared = s.run(role, { prepare: true });
    assert.equal(prepared.code, EXIT.records, prepared.message);
    assert.equal(recovery(s, prepared.message, 1, "partly-closed:S5:core:2"), command);
    const snapshots = join(s.cfg.workDir, ".prepared");
    assert.ok(!existsSync(snapshots) || !readdirSync(snapshots).length, "no preparation snapshot");
  }
  assert.deepEqual(s.counts(), {});
  assert.equal(git(s.records, "rev-parse", "HEAD"), head, "nothing recorded");
  checkDiagnosis(s, execute(command), 1, "partly-closed:S5:core:2");
  for (const role of ["critic", "actor", "judge"]) s.cfg.agents[role] = { runner: "cmd", cmd: s.cfg.agents.reviewer.cmd };
  const critic = s.run("critic", { round: 1 });
  assert.equal(critic.code, EXIT.done, critic.message);
});

test("only a reviewer-diagnosis of the same phase, recorded after the row, naming the key on its task's alarms: line covers it", async () => {
  const s = await setup({ reviewer: [{ report: "VERDICT: CONTINUE\nalarms: partly-closed:S5:core:2\n" }] });
  assert.equal(s.run("reviewer", { round: 1, step: "reviewer-diagnosis", task: diagnosis("partly-closed:S5:core:2") }).code, EXIT.done);
  append(s.records, ...partly);
  assert.equal(s.run("critic", { dry: true }).code, EXIT.records, "the diagnosis came before the row");
  assert.equal(s.run("reviewer", { round: 2, step: "reviewer-diagnosis", task: diagnosis(null, "Diagnose `partly-closed:S5:core:2`.\n") }).code, EXIT.done);
  assert.equal(s.run("critic", { round: 2, dry: true }).code, EXIT.records, "named in prose and in the report only");
  assert.equal(s.run("reviewer", { round: 2, step: "reviewer-subtraction", task: diagnosis("partly-closed:S5:core:2") }).code, EXIT.done);
  assert.equal(s.run("critic", { round: 2, dry: true }).code, EXIT.records, "a subtraction review is no diagnosis");
  s.cfg.phase = "S9";
  assert.equal(s.run("reviewer", { round: 3, step: "reviewer-diagnosis", task: diagnosis("partly-closed:S5:core:2") }).code, EXIT.done);
  s.cfg.phase = "S5";
  const still = s.run("critic", { round: 3, dry: true });
  assert.equal(still.code, EXIT.records, "a diagnosis of phase S9");
  assert.match(still.message, /--round 3 --step reviewer-diagnosis-b /, "round 3 holds S9's reviewer-diagnosis record");
  assert.match(s.run("critic", { round: 4, dry: true }).message, /--round 4 --step reviewer-diagnosis /);
  assert.equal(s.run("reviewer", { round: 3, step: "reviewer-diagnosis-b", task: diagnosis("partly-closed:S5:core:2") }).code, EXIT.done);
  assert.equal(s.run("critic", { round: 4, dry: true }).code, EXIT.done);
});

test("every key must be named; alarms that fired on rows of another phase do not count", async () => {
  const s = await setup({});
  append(s.records, row(1, { phase: "S4", opened: "bug:A" }), row(2, { phase: "S4" }), row(3, { phase: "S4" }));
  assert.equal(s.run("critic", { dry: true }).code, EXIT.done, "S4's alarms do not stop S5");
  append(s.records, row(4, { opened: "bug:B" }), row(5), row(6, { opened: "bug:C" }));
  const r = s.run("critic", { dry: true });
  assert.equal(r.code, EXIT.records);
  for (const key of ["blocker-recurring:bug", "partly-closed:S5:core:5", "partly-closed:S5:core:6", "area-rounds:S5:core"]) assert.match(r.message, new RegExp(key));
  assert.doesNotMatch(r.message, /S4:core/);
  assert.equal(s.run("reviewer", { round: 7, step: "reviewer-diagnosis", task: diagnosis("partly-closed:S5:core:5, area-rounds:S5:core, blocker-recurring:bug") }).code, EXIT.done);
  const left = s.run("critic", { round: 7, dry: true });
  assert.equal(left.code, EXIT.records);
  assert.match(left.message, /alarms: partly-closed:S5:core:6\n/);
});

test("the gate reads the view the role gets: a view pinned before the row has no alarm, and the call agrees with its dry run", async () => {
  const s = await setup({});
  const before = git(s.records, "rev-parse", "HEAD");
  append(s.records, ...partly);
  assert.equal(s.run("actor", { dry: true }).code, EXIT.records);
  assert.equal(s.run("actor", { dry: true, view: before }).code, EXIT.done);
  assert.equal(s.run("actor", { view: before }).code, EXIT.done);
});

test("loop.mjs next lists exactly the alarms the gate refuses on, with the gate's own matching", async () => {
  const s = await setup({});
  configure(s);
  const config = s.cfg.configFile;
  const next = () => {
    const r = spawnSync(process.execPath, [join(scripts, "loop.mjs"), "next", "--config", config], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  append(s.records, ...partly);
  assert.equal(s.run("reviewer", { round: 2, step: "reviewer-diagnosis", task: diagnosis(null, "Diagnose `partly-closed:S5:core:2`.\n") }).code, EXIT.done);
  assert.equal(s.run("critic", { round: 3, dry: true }).code, EXIT.records, "a backquoted key in prose is no diagnosis");
  const listed = next();
  const key = "partly-closed:S5:core:2";
  const command = recovery(s, listed, 3, key, "--base", git(s.product, "rev-parse", s.cfg.branch));
  assert.ok(listed.split("\n").some(line => line.includes(key) && line.includes("metrics/trajectory.jsonl, lib/diagnosis.mjs")));
  assert.match(listed, /diagnosis \(metrics\/handoffs\.jsonl, metrics\/trajectory\.jsonl\)/);
  checkDiagnosis(s, execute(command), 3, key);
  assert.equal(s.run("critic", { round: 4, dry: true }).code, EXIT.done);
  const cleared = next();
  assert.doesNotMatch(cleared, /--step reviewer-diagnosis|partly-closed:S5:core:2|diagnosis \(metrics\/handoffs\.jsonl/);
});

test("a malformed trajectory at the view refuses the call with the reason, never a silent pass", async () => {
  const s = await setup({});
  put(s.records, TRAJECTORY, "{\"round\": \"one\"}\n");
  git(s.records, "add", TRAJECTORY);
  git(s.records, "commit", "-qm", "bad row");
  const badHead = git(s.records, "rev-parse", "HEAD");
  const r = s.run("critic", { dry: true });
  assert.equal(r.code, EXIT.records);
  assert.match(r.message, new RegExp(badHead.slice(0, 7)));
  assert.match(r.message, /alarm check/);
  assert.match(r.message, /round/);
});

test("record is never refused by an alarm: a child prepared before the row is recorded after it", async () => {
  const s = await setup({}, { agents: { actor: { runner: "paseo", provider: "codex", model: "fixture" } } });
  const { prepared: p } = s.run("actor", { prepare: true });
  const transcript = join(p.ws, "fixture.jsonl");
  put(p.ws, "fixture.jsonl", [
    { type: "session_meta", payload: { id: p.id } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: p.prompt }] } },
    { type: "event_msg", payload: { type: "task_complete" } },
  ].map(r => JSON.stringify(r)).join("\n") + "\n");
  put(p.ws, "out/report.md", "fixture report\n");
  append(s.records, ...partly);
  const result = recordCall(s.cfg, p.ws, { transcript, session: p.id });
  assert.equal(result.code, EXIT.done, result.message);
});

test("alarm-deadlock regression: ci-absent blocks judge --prepare with reviewer --prepare guidance, and paseo:antigravity reviewer-diagnosis unblocks it", async () => {
  const s = await setup({}, {
    agents: {
      reviewer: { runner: "paseo", provider: "antigravity", model: "gemini-2.5-flash" },
      judge: { runner: "paseo", provider: "codex", model: "gpt-5.4" },
      critic: { runner: "paseo", provider: "codex", model: "gpt-5.4" },
      actor: { runner: "paseo", provider: "antigravity", model: "gemini-2.5-flash" },
    },
  });
  configure(s);
  append(s.records, row(30, { ci: "absent" }));
  const blocked = s.run("judge", { round: 31, prepare: true });
  assert.equal(blocked.code, EXIT.records, blocked.message);
  const key = "ci-absent:S5:30";
  const { ws, wt, prompt } = execute(recovery(s, blocked.message, 31, key, "--prepare"));
  assert.deepEqual(alarmKeys(readFileSync(join(ws, "task.md"), "utf8")), [key]);
  assert.equal(wt, null);
  put(ws, "out/report.md", "VERDICT: CONTINUE\nPREMISE: ci was absent in round 30.\n");

  const agHome = temp("ag-diag-home-"), convId = "diag-ag-session";
  const prevAg = process.env.ANTIGRAVITY_APP_DATA_DIR, prevGem = process.env.GEMINI_HOME;
  process.env.ANTIGRAVITY_APP_DATA_DIR = agHome;
  process.env.GEMINI_HOME = temp("gemini-diag-home-");
  try {
    const ts = new Date().toISOString();
    const transcript = join(agHome, "brain", convId, ".system_generated", "logs", "transcript_full.jsonl");
    put(dirname(transcript), "transcript_full.jsonl", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: ts, content: prompt },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: ts, model: "gemini-2.5-flash",
        tool_calls: [{ name: "read_file", args: { Path: join(ws, "records/INDEX.md") } }, { name: "write_file", args: { Path: join(ws, "out/report.md"), Content: "VERDICT: CONTINUE\n" } }] },
      { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", created_at: ts },
      { step_index: 3, source: "MODEL", type: "GENERIC", status: "DONE", created_at: ts },
      { step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: ts, model: "gemini-2.5-flash" },
    ].map(r => JSON.stringify(r)).join("\n") + "\n");
    const rec = recordCall(s.cfg, ws, { session: convId });
    assert.equal(rec.code, EXIT.done, rec.message);
    checkDiagnosis(s, rec.handoff, 31, key);
    assert.equal(rec.handoff.agent.runner, "paseo:antigravity");
  } finally {
    if (prevAg === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR; else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAg;
    if (prevGem === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = prevGem;
  }

  const unblocked = s.run("judge", { round: 31, prepare: true });
  assert.equal(unblocked.code, EXIT.done, unblocked.message);
  assert.ok(unblocked.prepared.wt);
});

test("F-0021 R64-1: undiagnosedAlarms and call.mjs resolve archived reviewer-diagnosis tombstones and fail closed on tamper", async () => {
  const s = await setup({});
  put(s.records, "loop.json", JSON.stringify({ ...s.cfg, ssot: { retainedDesigns: [] } }, null, 2) + "\n");
  put(s.records, "metrics/blueprint.jsonl", JSON.stringify({ feature: "F-0001", phase: "S5", status: "done", time: "2026-11-21T00:00:00Z", by: "lead", note: "done", evidence: {} }) + "\n");
  git(s.records, "add", "-A");
  git(s.records, "commit", "-qm", "enable archiveHistory");
  append(s.records, ...partly);
  assert.equal(s.run("reviewer", { round: 3, step: "reviewer-diagnosis", task: diagnosis("partly-closed:S5:core:2") }).code, EXIT.done);
  assert.deepEqual(undiagnosedAlarms(s.records, "HEAD", "S5"), []);
  for (let round = 4; round <= 8; round++) {
    const rec = `rounds/000${round}-reviewer.md`;
    put(s.records, rec, `# R-000${round}-reviewer\n`);
    const existing = readFileSync(join(s.records, "metrics/handoffs.jsonl"), "utf8");
    const h = { id: `R-000${round}-reviewer`, time: `2026-11-2${round}T00:00:00Z`, phase: "S5", round, step: "reviewer", role: "reviewer", record: rec, files: [rec], view: "a".repeat(40), attempt: 1, agent: { runner: "claude" }, product: null, audit: { violations: 0 } };
    put(s.records, "metrics/handoffs.jsonl", existing + JSON.stringify(h) + "\n");
    git(s.records, "add", "-A");
    git(s.records, "commit", "-qm", `round ${round}`);
  }
  const pruned = pruneAndCompactRecords(s.records, { retainRounds: 2, apply: true });
  assert.equal(pruned.tombstonePath, "prune/PR-0001.md");
  assert.equal(existsSync(join(s.records, "rounds/0003-reviewer-diagnosis.md")), false);
  assert.deepEqual(undiagnosedAlarms(s.records, "HEAD", "S5"), []);
  assert.equal(s.run("critic", { round: 9, dry: true }).code, EXIT.done);

  const goodPr = readFileSync(join(s.records, "prune/PR-0001.md"), "utf8");
  const badPr = goodPr.replace(/(\| `rounds` \| prune-tree \| `)[0-9a-f]{40}(`)/, `$1${"0".repeat(40)}$2`);
  assert.notEqual(badPr, goodPr);
  put(s.records, "prune/PR-0001.md", badPr);
  git(s.records, "add", "prune/PR-0001.md");
  git(s.records, "commit", "-qm", "tamper PR-0001");
  assert.deepEqual(undiagnosedAlarms(s.records, "HEAD", "S5").map(a => a.key), ["partly-closed:S5:core:2"]);
  assert.equal(s.run("critic", { round: 9, dry: true }).code, EXIT.records);

  put(s.records, "prune/PR-0001.md", goodPr);
  git(s.records, "add", "prune/PR-0001.md");
  git(s.records, "commit", "-qm", "restore PR-0001");
  assert.deepEqual(undiagnosedAlarms(s.records, "HEAD", "S5"), []);
  assert.equal(s.run("critic", { round: 9, dry: true }).code, EXIT.done);
});
