// F-0027, D-0070, D-0072
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { preparedIn } from "../lib/paseo-child.mjs";
import { refusal } from "../lead-guard.mjs";
import { node, shell } from "../lib/commands.mjs";
import { nextActions, showPlans } from "../lib/next-actions.mjs";
import { cleanEnv, commitAll, git, makeHandoff, roomyStore, runNode, setup, sha256, writeFiles } from "./helpers.mjs";

const line = o => JSON.stringify(o) + "\n";
const text = (dir, path) => readFileSync(join(dir, path), "utf8");
const reviewer = { runner: "paseo", provider: "claude", model: "generation", vendor: "a" };
const judge = { runner: "paseo", provider: "codex", model: "admission", vendor: "b" };

for (const active of [false, true]) test("next prepares every meta route under tasks denial, authority active=" + active, async () => {
  const s = await setup({}, { plans: false, agents: { reviewer, judge }, cadence: { adversarial: 1, deliveries: 1 } });
  const { records, product, cfg } = s, config = join(records, "loop.json"), env = cleanEnv({ SELF_LOOP_OWNER_STORE: roomyStore() });
  const base = git(product, "rev-parse", "HEAD"), phase = cfg.phase;
  const actor = makeHandoff({ phase, round: 2, product: { base, commit: base }, features: ["F-0001"] });
  const word = { id: "W-a000000001", text: "Retain the original file.", time: actor.time, source: "test" };
  const files = {
    "loop.json": line(cfg),
    "owner/words.jsonl": line({ ...word, sha256: sha256(word.text) }),
    "metrics/handoffs.jsonl": text(records, "metrics/handoffs.jsonl") + line(actor),
    [actor.record]: "# " + actor.id + "\n\nAPPEAL: file:keep\n",
    "metrics/trajectory.jsonl": line({ phase, round: 2, time: actor.time, commit: base, area: "file", verdict: "CONTINUE", role: "judge", ci: "absent" }),
  };
  for (const path of Object.values(cfg.briefs)) files[path] = readFileSync(new URL("../../assets/brief-" + path.split("/")[1], import.meta.url));
  writeFiles(records, files);
  commitAll(records);
  const cli = (script, ...argv) => {
    const res = runNode(script, argv, { env });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };
  if (active) cli("records-check.mjs", "--repo", records, "--activate-authority", "--write");
  const output = cli("loop.mjs", "next", "--config", config);
  assert.doesNotMatch(output, /--task\b/);
  const commands = new Set(output.split("\n").map(s => s.trim()).filter(s => /^node .*call\.mjs .* --round /.test(s)));
  const steps = new Set();
  const invoke = cmd => spawnSync("bash", ["-c", cmd], { encoding: "utf8", env });
  for (const command of commands) {
    assert.match(command, / --render-task\b/);
    assert.match(command, / --prepare$/);
    const prep = invoke(command);
    assert.equal(prep.status, 0, command + "\n" + prep.stderr);
    const { ws } = JSON.parse(prep.stdout);
    const task = text(ws, "task.md"), { step } = JSON.parse(text(ws, "call.json"));
    steps.add(step);
    assert.ok(task.includes("base: " + base));
    if (step === "reviewer-distill") {
      assert.ok(task.includes("intake: " + word.id));
      assert.ok(output.includes(JSON.parse(text(ws, "scope-inputs.json")).graphDigest));
    }
    if (step === "reviewer-diagnosis") assert.ok(task.includes("alarms: ci-absent:" + phase + ":2"));
    const bad = join(s.dir, "different task.md");
    writeFileSync(bad, task + "extra\n");
    cli("call.mjs", config, "cancel", "--ws", ws, "--reason", "test");
    if (!active) continue;
    const supplied = command.replace("--render-task", "--task " + shell(bad));
    const changed = invoke(supplied);
    assert.equal(changed.status, 7, changed.stderr);
    assert.deepEqual(preparedIn(cfg), []);
    writeFileSync(bad, task);
    const retry = invoke(supplied);
    assert.equal(retry.status, 0, retry.stderr);
    const next = JSON.parse(retry.stdout).ws;
    assert.equal(text(next, "task.md"), task);
    assert.equal(preparedIn(cfg).length, 1);
    cli("call.mjs", config, "cancel", "--ws", next, "--reason", "test");
  }
  assert.deepEqual(steps, new Set(["reviewer-distill", "reviewer-frame", "reviewer-frame-blind", "judge-frame", "reviewer-architecture", "reviewer-diagnosis", "reviewer-plan"]), output);
  if (active) {
    const policy = JSON.parse(text(records, "loop.json"));
    writeFileSync(config, line({ ...policy, leadPaths: ["scripts/"] }));
    commitAll(records);
    const launch = [...commands].find(command => command.includes("--step judge-frame "));
    const denied = invoke(launch);
    assert.equal(denied.status, 7, denied.stderr);
    assert.deepEqual(preparedIn(cfg), []);
  }
  assert.ok(refusal({ tool_name: "Write", cwd: cfg.workDir, tool_input: { file_path: "tasks/input.md" } }, { records }));
  assert.equal(existsSync(join(cfg.workDir, "tasks")), false);
});

test("a scoped hold reports its path while the admitted unrelated judge remains executable", () => {
  const records = "/records dir", config = join(records, "loop.json"), plan = { id: "PL-0001", "source-handoff": "R-0001-reviewer-plan" };
  const command = node("call.mjs", config, "judge", "--round", 2, "--plan", plan.id, "--package", "free", "--render-task");
  const packages = [
    { id: "busy", handoff: "R-0002-judge-busy", role: "judge", status: "running", holds: [{ kind: "word", target: "W-1234567890", path: ["seed", "consumer"], release: "settle" }] },
    { id: "free", handoff: "R-0002-judge", role: "judge", status: "ready", command, holds: [] },
  ];
  const reconciled = { plans: [{ plan, result: { packages, idle: ["free"] } }] };
  const { callFor } = nextActions({ cfg: { records }, config, round: 3, target: "a".repeat(40), reconciled });
  assert.deepEqual(callFor("judge"), [command]);
  const out = [];
  showPlans((...args) => out.push(...args), records, reconciled, callFor);
  assert.ok(out.some(s => s.includes("W-1234567890") && s.includes("seed -> consumer") && s.includes("settle")));
});
