// P-0011, P-0027, D-0016, D-0058, D-0064, D-0067, F-0021, F-0023
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { EXIT } from "../call.mjs";
import { UsageError } from "../lib/args.mjs";
import { node } from "../lib/commands.mjs";
import { verbatimRecord } from "../lib/blockers.mjs";
import { criticConvergedAccepted } from "../lib/ci.mjs";
import { alarmKeys, taskOfRecord } from "../lib/diagnosis.mjs";
import { idOf } from "../lib/handoff.mjs";
import { CLOSE_VERDICTS, closeWindow, defaultStartRound, openWindow, parseWindows, retireWindow, windowAlarmKey, WindowRefusalError, WINDOWS, windowState } from "../lib/window.mjs";
import { isNoDisputeCriticHandoff, parseNoDisputeCritic } from "../lib/window-state.mjs";
import { commitAll, git, makeHandoff, roomyStore, runNode, selfLoop, setup, temp, writeFiles } from "./helpers.mjs";

const PHASE = "S5";
const jsonl = (...rows) => rows.map(r => JSON.stringify(r)).join("\n") + "\n";
const writeConfig = s => { writeFiles(s.dir, { "loop.json": JSON.stringify(s.cfg) }); return join(s.dir, "loop.json"); };
const runNext = (s, config) => {
  s.host ??= { SELF_LOOP_LOAD_DIR: temp("self-loop-load-"), SELF_LOOP_OWNER_STORE: roomyStore() };
  return runNode("loop.mjs", ["next", "--config", config], { env: { ...process.env, ...s.host, PATH: `${s.dir}:${process.env.PATH}` } });
};
const appendHandoff = (records, entry, body = `# ${entry.id}\n`) => {
  const existing = readFileSync(join(records, "metrics/handoffs.jsonl"), "utf8");
  writeFiles(records, { [entry.record]: body, "metrics/handoffs.jsonl": existing + JSON.stringify(entry) + "\n" });
};
const actorH = (round, base, commit, agent = { runner: "claude", model: "claude-opus-4-6" }) =>
  makeHandoff({ round, phase: PHASE, step: "actor", role: "actor", agent, product: { base, commit } });
const judgeH = (round, sha, { agent = { runner: "codex", model: "gpt-5" }, sealed = false } = {}) => {
  const pad = String(round).padStart(4, "0"), record = `rounds/${pad}-judge.md`, sealedFile = `sealed/judge/${pad}/judge-1.md`;
  return {
    entry: makeHandoff({ round, phase: PHASE, step: "judge", role: "judge", time: "2026-11-24T02:00:00Z", agent, product: { base: sha, commit: sha }, record, files: sealed ? [record, sealedFile] : [record] }),
    sealedFile,
  };
};
const commitProduct = (product, msg) => {
  const head = git(product, "rev-parse", "loop/s5"), sha = git(product, "commit-tree", git(product, "rev-parse", `${head}^{tree}`), "-p", head, "-m", msg);
  git(product, "update-ref", "refs/heads/loop/s5", sha);
  return { base: head, commit: sha };
};
const trajRow = (round, verdict, commit, extra = {}) =>
  jsonl({ round, phase: PHASE, role: "judge", area: "core", verdict, commit, suite: "12/0", ci: "success", time: "2026-11-24T02:00:00Z", ...extra });
const ciReceipt = sha => JSON.stringify({ repository: "example/product", sha, ci: "success", ok: true, missing: [], conclusions: { "github-actions/verify": "success" } });
const winCli = args => runNode("window.mjs", args);

test("1. open validation rejects invalid horizon, missing fields, and overlapping windows", async () => {
  const s = await setup();
  for (const h of [1, 0, -2, 13, "4", 2.5]) {
    assert.throws(() => openWindow(s.records, { phase: PHASE, startRound: 2, horizon: h, goal: "refactor", invariants: ["tests green"] }), UsageError);
  }
  assert.throws(() => openWindow(s.records, { phase: PHASE, startRound: 2, horizon: 4, goal: "", invariants: ["ok"] }), UsageError);
  assert.throws(() => openWindow(s.records, { phase: PHASE, startRound: 2, horizon: 4, goal: "g", invariants: [] }), UsageError);
  assert.equal(winCli(["open", "--records", s.records, "--phase", PHASE, "--horizon", "1", "--goal", "g", "--invariant", "i"]).status, 64);

  const cliOk = selfLoop(["window", "open", "--records", s.records, "--phase", PHASE, "--horizon", "4", "--goal", "Split engine", "--invariant", "API parity", "--invariant", "Zero leaks", "--start-round", "10", "--json"]);
  assert.equal(cliOk.status, 0, cliOk.stderr);
  const opened = JSON.parse(cliOk.stdout);
  assert.deepEqual([opened.event.id, opened.event.invariants], ["W-0001", ["API parity", "Zero leaks"]]);

  assert.throws(() => openWindow(s.records, { phase: PHASE, startRound: 11, horizon: 3, goal: "overlap", invariants: ["ok"] }), WindowRefusalError);
  assert.equal(winCli(["open", "--records", s.records, "--phase", PHASE, "--horizon", "3", "--goal", "overlap", "--invariant", "ok"]).status, 2);
  const st = selfLoop(["window", "status", "--records", s.records, "--phase", PHASE, "--json"]);
  assert.deepEqual([st.status, JSON.parse(st.stdout).mode], [0, "slack"]);
});

test("2. horizon=4 progresses slack -> converging -> gate-due, blocking actor with exit 7 while allowing critic/judge", async () => {
  const rounds = [10, 11, 12, 13];
  const actor = rounds.map(n => ({ write: { "src/a.js": "export const a = " + n + ";\n" } }));
  const s = await setup({ actor }, { plans: false, gates: { require: ["github-actions/verify"], suite: "test -f src/a.js" } });
  const config = join(s.records, "loop.json");
  const task = (round, role) => "tasks/" + idOf(round, role) + ".md";
  const pkg = (id, round, role, files, needs) => {
    writeFiles(s.cfg.workDir, { [task(round, role)]: "features: F-0001\n" + id + "\n" });
    return ["## " + id, "role: " + role, "handoff: " + idOf(round, role), "authority: D-0001", "goal: " + id,
      "files: " + files, "needs: " + needs, "interface: F-0001", "acceptance: API stable", ""];
  };
  const plan = ["# PL-0001 Rewrite core", "scope: core", "phase: S5", "",
    ...rounds.flatMap((n, i) => pkg("edit-" + n, n, "actor", "src/a.js", i ? "edit-" + (n - 1) : "")),
    ...pkg("check", 14, "critic", "test/**", "edit-13"), ...pkg("rule", 14, "judge", "", "check")];
  writeFiles(s.records, { "loop.json": s.cfg, "plans/PL-0001.md": plan.join("\n"),
    "metrics/blueprint.jsonl": jsonl({ feature: "F-0001", status: "building", time: "2026-11-24T00:00:00Z", by: "lead", note: "start", evidence: {} }) });
  commitAll(s.records, "start building");
  writeFiles(s.dir, { gh: "#!/bin/sh\nprintf '%s\\n' '{\"app\":\"github-actions\",\"name\":\"verify\",\"status\":\"in_progress\"}'\n" });
  chmodSync(join(s.dir, "gh"), 0o755);
  openWindow(s.records, { phase: PHASE, startRound: 10, horizon: 4, goal: "Rewrite core", invariants: ["Full suite green", "API stable"] });

  const head = () => git(s.product, "rev-parse", s.cfg.branch);
  const execute = command => {
    const r = spawnSync("bash", ["-c", command], { encoding: "utf8", env: { ...process.env, ...s.host } });
    assert.equal(r.status, EXIT.done, command + "\n" + r.stderr);
    return JSON.parse(r.stdout);
  };
  const launch = (output, round, role, id) => {
    const base = head(), flags = role === "actor" ? [] : ["--base", base];
    const expected = node("call.mjs", config, role, "--round", round, "--step", role, ...flags, "--plan", "PL-0001",
      "--package", id, "--task", join(s.cfg.workDir, task(round, role)));
    const commands = output.split("\n").map(line => line.trim()).filter(line => line.includes("call.mjs") && line.includes(" " + role + " --round"));
    assert.deepEqual([...new Set(commands)], [expected], output);
    if (role === "actor") {
      const action = output.split("\n\n").find(group => group.startsWith("- bounded window W-0001"));
      assert.ok(action?.includes(expected), output);
      if (round === rounds[0]) {
        const unbound = expected.replace(" --plan PL-0001 --package " + id, "");
        assert.equal(spawnSync("bash", ["-c", unbound + " --dry-run"], { env: { ...process.env, ...s.host } }).status, EXIT.records);
      }
    }
    const h = execute(commands[0]);
    assert.deepEqual([h.round, h.role, h.dispatch.plan, h.dispatch.package, h.product.base], [round, role, "PL-0001", id, base]);
    assert.equal(h.product.commit, head());
    return h;
  };
  for (const [i, round] of rounds.entries()) {
    const nextOut = runNext(s, config), mode = round === 13 ? "converging" : "slack";
    assert.equal(nextOut.status, 0, nextOut.stderr);
    assert.ok(nextOut.stdout.includes("Window: W-0001 (" + mode + " · " + i + "/4 actor rounds · end round 13)"));
    if (mode === "slack") assert.doesNotMatch(nextOut.stdout, /building features.*running call|no suite-green receipt|CI not green|no judge ruling/);
    else assert.match(nextOut.stdout, /final actor round 13/);
    assert.doesNotMatch(nextOut.stdout, /call\.mjs .* (critic|judge) --round/);
    const h = launch(nextOut.stdout, round, "actor", "edit-" + round);
    assert.notEqual(h.product.commit, h.product.base);
  }
  const c13 = head();
  const gateNext = runNext(s, config);
  assert.equal(gateNext.status, 0, gateNext.stderr);
  for (const re of [/Window: W-0001 \(gate-due · 4\/4 actor rounds · end round 13\)/, /building features.*running call/, /no suite-green receipt/, /CI not green/, /no judge ruling/, /window\.mjs close .* --id W-0001 --verdict verified/, /actor calls.*refused/]) {
    assert.match(gateNext.stdout, re);
  }
  assert.doesNotMatch(gateNext.stdout, /call\.mjs .* (actor|judge) --round/);
  const actorRefused = s.run("actor", { round: 14, dry: true });
  assert.equal(actorRefused.code, EXIT.records);
  assert.match(actorRefused.message, /W-0001.*4\/4/);
  assert.equal(s.run("reviewer", { round: 14, dry: true }).code, EXIT.done);
  launch(gateNext.stdout, 14, "critic", "check");
  launch(runNext(s, config).stdout, 14, "judge", "rule");
  assert.equal(head(), c13);

  writeFiles(s.records, { "metrics/trajectory.jsonl": trajRow(14, "CONTINUE", c13, { suite: "10/1" }) });
  commitAll(s.records, "continue ruling in window");
  const key = windowAlarmKey(PHASE, "W-0001");
  assert.equal(JSON.parse(winCli(["status", "--records", s.records, "--phase", PHASE, "--json"]).stdout).alarm?.key, key);
  const nextAlarm = runNext(s, config).stdout;
  const command = node("call.mjs", config, "reviewer", "--round", 15, "--step", "reviewer-diagnosis", "--render-task", "--alarms", key, "--base", c13);
  assert.deepEqual(nextAlarm.match(/node .*call\.mjs .* --step reviewer-diagnosis .*/g), [command]);
  const review = execute(command);
  assert.deepEqual(alarmKeys(taskOfRecord(git(s.records, "show", "HEAD:" + review.record))), [key]);
});

test("3. verified close refuses missing/failing/same-vendor evidence and succeeds only with full committed proof", async () => {
  const s = await setup({}, { gates: { require: ["github-actions/verify"] } }), config = writeConfig(s);
  openWindow(s.records, { phase: PHASE, startRound: 10, horizon: 2, goal: "Refactor", invariants: ["Green"] });
  const { base, commit } = commitProduct(s.product, "actor work"), tree = git(s.product, "rev-parse", `${commit}^{tree}`);
  appendHandoff(s.records, actorH(10, base, commit));
  commitAll(s.records, "actor commit");
  const tryClose = (id = "W-0001") => closeWindow(s.records, { id, commit, verdict: "verified", cfg: s.cfg });
  assert.throws(tryClose, WindowRefusalError);

  for (const [round, agent, suite, re] of [
    [11, { runner: "codex", model: "gpt-5" }, "10/1", /suite count/],
    [12, { runner: "claude", model: "claude-sonnet-4-6" }, "12/0", /independence/],
    [13, { runner: "codex", model: "gpt-5" }, "12/0", /suite-green receipt/],
  ]) {
    appendHandoff(s.records, judgeH(round, commit, { agent }).entry);
    writeFiles(s.records, { "metrics/trajectory.jsonl": trajRow(round, "CONVERGED", commit, { suite }) });
    commitAll(s.records, `judge ${round}`);
    assert.throws(tryClose, re);
  }
  writeFiles(s.records, { "evidence/0013/suite-1.json": { repository: s.product, sha: commit, tree, green: true } });
  commitAll(s.records, "suite receipt only");
  assert.throws(tryClose, /remote CI/);

  const ciPath = `evidence/0013/ci-${commit.slice(0, 12)}-1/receipt.json`;
  writeFiles(s.records, { [ciPath]: ciReceipt(commit), "metrics/trajectory.jsonl": trajRow(13, "CONVERGED", commit, { ciReceipt: ciPath }) });
  commitAll(s.records, "green ci receipt");

  const closed = winCli(["close", "--records", s.records, "--id", "W-0001", "--verdict", "verified", "--commit", commit, "--config", config, "--json"]);
  assert.equal(closed.status, 0, closed.stderr);
  const ev = JSON.parse(closed.stdout).event;
  assert.deepEqual([ev.verdict, ev.suiteReceipt, ev.ciReceipt], ["verified", "evidence/0013/suite-1.json", ciPath]);
  assert.throws(tryClose, /already closed/);
  assert.throws(() => tryClose("W-0099"), /does not exist/);
});

test("4. reframed close requires post-open reviewer-diagnosis citing window-horizon alarm on alarms: line", async () => {
  const s = await setup(), alarmKey = windowAlarmKey(PHASE, "W-0001");
  const addDiag = (round, time, body) => {
    appendHandoff(s.records, makeHandoff({ round, time, phase: PHASE, step: "reviewer-diagnosis", role: "reviewer" }), body);
    commitAll(s.records, `diag ${round}`);
  };
  addDiag(2, "2026-11-24T00:00:00Z", `# R-0002-reviewer-diagnosis\n\nalarms: ${alarmKey}\n\n## Report (verbatim)\n\nEarly.\n`);
  openWindow(s.records, { phase: PHASE, startRound: 10, horizon: 3, goal: "Try refactor", invariants: ["ok"], now: new Date("2026-11-24T01:00:00Z") });
  assert.throws(() => closeWindow(s.records, { id: "W-0001", verdict: "reframed" }), /reviewer-diagnosis/);

  addDiag(11, "2026-11-24T02:00:00Z", `# R-0011-reviewer-diagnosis\n\n## Task (verbatim)\n\nNo alarm line.\n\n## Report (verbatim)\n\nalarms: ${alarmKey}\n`);
  assert.throws(() => closeWindow(s.records, { id: "W-0001", verdict: "reframed" }), /reviewer-diagnosis/);

  addDiag(12, "2026-11-24T03:00:00Z", `# R-0012-reviewer-diagnosis\n\n## Task (verbatim)\n\nalarms: ${alarmKey}\n\n## Report (verbatim)\n\nREFRAME.\n`);
  const res = winCli(["close", "--records", s.records, "--id", "W-0001", "--verdict", "reframed", "--note", "Reframed after diagnosis", "--json"]);
  assert.deepEqual([res.status, JSON.parse(res.stdout).event.verdict], [0, "reframed"]);
});

test("5. phase convergence refuses while a window is open and succeeds once closed", async () => {
  const s = await setup({}, { gates: { require: ["github-actions/verify"] } }), config = writeConfig(s);
  openWindow(s.records, { phase: PHASE, startRound: 2, horizon: 2, goal: "Converge cleanly", invariants: ["All green"] });
  const { base, commit } = commitProduct(s.product, "clean work"), tree = git(s.product, "rev-parse", `${commit}^{tree}`);
  const ciPath = `evidence/0003/ci-${commit.slice(0, 12)}-1/receipt.json`;
  appendHandoff(s.records, actorH(2, base, commit));
  const { entry: j3, sealedFile } = judgeH(3, commit, { sealed: true });
  appendHandoff(s.records, j3);
  writeFiles(s.records, {
    [sealedFile]: "# R-0003-judge\n\n```\n\n## Report (verbatim)\n\nVERDICT: CONVERGED\nACCEPTANCE: pass\n",
    "evidence/0003/suite-1.json": { repository: s.product, sha: commit, tree, green: true },
    [ciPath]: ciReceipt(commit),
    "metrics/trajectory.jsonl": trajRow(3, "CONVERGED", commit, { ciReceipt: ciPath }),
    "metrics/blueprint.jsonl": jsonl({ feature: "F-0001", phase: PHASE, status: "done", time: "2026-11-24T02:05:00Z", by: "lead", note: "done", evidence: { round: "R-0003-judge", commit, ci: ciPath } }),
  });
  writeFiles(s.dir, { gh: "#!/bin/sh\nprintf '%s\\n' '{\"app\":\"github-actions\",\"name\":\"verify\",\"status\":\"completed\",\"conclusion\":\"success\"}'\n" });
  chmodSync(join(s.dir, "gh"), 0o755);
  git(s.records, "add", "-A");
  assert.equal(runNode("records-check.mjs", ["--repo", s.records, "--write"]).status, 0);
  commitAll(s.records, "everything green except open window");

  const openNext = runNext(s, config);
  assert.equal(openNext.status, 0, openNext.stderr);
  assert.match(openNext.stdout, /bounded window W-0001 \(converging\).*closed.*metrics\/windows\.jsonl/);
  closeWindow(s.records, { id: "W-0001", commit, verdict: "verified", cfg: s.cfg });
  const closedNext = runNext(s, config);
  assert.equal(closedNext.status, 0, closedNext.stderr);
  assert.match(closedNext.stdout, /convergence checks.*satisfied/);
});

test("6. records-check passes valid metrics/windows.jsonl, fails closed on corruption, and has zero regression when absent", async () => {
  const s = await setup(), config = writeConfig(s);
  assert.equal(windowState({ windows: [], handoffs: [], rows: [], phase: PHASE }).mode, "normal");
  const out = runNext(s, config);
  assert.equal(out.status, 0, out.stderr); assert.doesNotMatch(out.stdout, /Window:|bounded window/);
  assert.equal(s.run("actor", { round: 2, dry: true }).code, EXIT.done);
  assert.equal(runNode("records-check.mjs", ["--repo", s.records, "--write"]).status, 0);

  openWindow(s.records, { phase: PHASE, startRound: 2, horizon: 3, goal: "Valid window", invariants: ["Keep green"] });
  assert.equal(runNode("records-check.mjs", ["--repo", s.records, "--write"]).status, 0);
  commitAll(s.records, "write index");
  const ok = runNode("records-check.mjs", ["--repo", s.records, "--json"]);
  assert.deepEqual([ok.status, JSON.parse(ok.stdout).failures.length], [0, 0]);

  const goodLine = readFileSync(join(s.records, WINDOWS), "utf8");
  for (const content of [
    `${goodLine}{not-json\n`, `${goodLine}${goodLine}`,
    `${goodLine}${JSON.stringify({ type: "close", id: "W-0099", phase: PHASE, closedAt: "2026-11-24T03:00:00Z", closedBy: "lead", commit: null, verdict: "reframed" })}\n`,
  ]) {
    writeFiles(s.records, { [WINDOWS]: content });
    const bad = runNode("records-check.mjs", ["--repo", s.records, "--json"]);
    assert.equal(bad.status, 1);
    assert.ok(JSON.parse(bad.stdout).failures.some(f => f.rule === "window" && f.path === WINDOWS));
  }
  assert.throws(() => parseWindows(JSON.stringify({ type: "open", id: "W-0001", phase: PHASE, startRound: 1, horizon: 99, goal: "g", invariants: ["i"], openedAt: "2026-11-24T00:00:00Z", openedBy: "lead" }) + "\n"));
});

test("7. windowState recognizes role=critic verdicts and committed no-dispute critic handoffs fail-closed (D-0064 T10, D-0067)", () => {
  const win = [{ type: "open", id: "W-0001", phase: PHASE, startRound: 10, horizon: 3, goal: "Refactor state", invariants: ["Green"], openedAt: "2026-11-24T00:00:00Z", openedBy: "lead" }];
  const sha = "a".repeat(40), cRow = { round: 11, phase: PHASE, role: "critic", verdict: "CONTINUE", commit: sha, suite: "10/1", ci: "success" };
  const stCont = windowState({ windows: win, handoffs: [], rows: [cRow], phase: PHASE });
  assert.deepEqual([stCont.lastRuling?.role, stCont.lastRuling?.verdict, stCont.alarm?.key], ["critic", "CONTINUE", windowAlarmKey(PHASE, "W-0001")]);
  assert.match(stCont.alarm.message, /critic verdict CONTINUE.*round 11/);

  const stPass = windowState({ windows: win, handoffs: [], rows: [cRow, { round: 12, phase: PHASE, role: "critic", verdict: "PASS", commit: sha, suite: "12/0", ci: "success" }], phase: PHASE });
  assert.deepEqual([stPass.lastRuling?.verdict, stPass.alarm], ["PASS", null]);

  const cHandoff = (violations = 0) => makeHandoff({ round: 12, phase: PHASE, step: "critic", role: "critic", agent: { runner: "codex", model: "gpt-5" }, product: { base: sha, commit: sha }, audit: { violations } });
  const body = hdr => `# R\n\n## Task (verbatim)\n\n\`\`\`text\nVERDICT: PASS\nACCEPTANCE: pass\n\`\`\`\n\n## Report (verbatim)\n\n${hdr}\n`;
  const clean = cHandoff(), store = new Map([[clean.record, body("VERDICT: PASS\nACCEPTANCE: pass\nDISPUTES: none\nOPENED: -")]]);
  const io = { read: p => store.get(p) ?? "", has: p => store.has(p) };
  assert.deepEqual([isNoDisputeCriticHandoff(clean, io), parseNoDisputeCritic(clean, io).verdict], [true, "PASS"]);

  const stClean = windowState({ windows: win, handoffs: [clean], rows: [cRow], phase: PHASE, read: io.read, files: new Set(store.keys()) });
  assert.deepEqual([stClean.criticConverged?.id, stClean.lastRuling?.verdict, stClean.alarm], [clean.id, "PASS", null]);

  for (const [label, h, hdr] of [
    ["audit violations", cHandoff(1), "VERDICT: PASS\nACCEPTANCE: pass\nDISPUTES: -"],
    ["disputes present", cHandoff(), "VERDICT: PASS\nACCEPTANCE: pass\nDISPUTES: actor challenges case"],
    ["opened blocker", cHandoff(), "VERDICT: CONVERGED\nACCEPTANCE: pass\nDISPUTES: -\nOPENED: bug:R12-1"],
    ["acceptance fail", cHandoff(), "VERDICT: PASS\nACCEPTANCE: fail\nDISPUTES: -"],
    ["task spoofing only", cHandoff(), "No verdict headers here."],
  ]) {
    const sMap = new Map([[h.record, body(hdr)]]);
    assert.equal(isNoDisputeCriticHandoff(h, { read: p => sMap.get(p) ?? "", has: p => sMap.has(p) }), false, label);
  }
  const stContra = windowState({ windows: win, handoffs: [clean], rows: [{ round: 12, phase: PHASE, role: "judge", verdict: "CONTINUE", commit: sha, suite: "10/1", ci: "success" }], phase: PHASE, read: io.read, files: new Set(store.keys()) });
  assert.deepEqual([stContra.criticConverged, stContra.alarm?.key], [null, windowAlarmKey(PHASE, "W-0001")]);
});

test("8. defaultStartRound ignores round-less lead-patch entries; verified close admits independent no-dispute critic and modelVendors config, refusing while an actor APPEAL covers an ancestor (AP-13)", async () => {
  const s = await setup({}, { gates: { require: ["github-actions/verify"] }, judgeIndependence: "vendor", modelVendors: { "custom-alpha": "alpha", "custom-beta": "beta" } });
  const { base, commit: actorSha } = commitProduct(s.product, "actor change");
  const { commit: lpSha } = commitProduct(s.product, "lead micro patch");
  const { commit: criticSha } = commitProduct(s.product, "critic test");
  const tree = git(s.product, "rev-parse", `${criticSha}^{tree}`);
  const ag = (runner, model) => ({ runner, model, observedModel: model, observedModels: [model] });
  const lpEntry = {
    id: "LP-0001", time: "2026-11-27T01:05:00Z", phase: PHASE, role: "lead-patch",
    product: { base: actorSha, commit: lpSha }, files: ["a.js"], lines: { added: 1, deleted: 0, total: 1 },
    reason: "typo", verify: { command: "true", exit: 0 }, audit: { violations: 0 },
  };
  appendHandoff(s.records, actorH(10, base, actorSha, ag("t3:pi", "custom-alpha")));
  writeFiles(s.records, { "metrics/handoffs.jsonl": readFileSync(join(s.records, "metrics/handoffs.jsonl"), "utf8") + JSON.stringify(lpEntry) + "\n" });
  commitAll(s.records, "seed actor and round-less lead-patch");

  assert.equal(defaultStartRound(s.records), 11);
  const opened = winCli(["open", "--records", s.records, "--phase", PHASE, "--horizon", "2", "--goal", "Critic close", "--invariant", "Green", "--json"]);
  assert.deepEqual([opened.status, JSON.parse(opened.stdout).event.startRound], [0, 11]);

  const criticRecord = "rounds/0011-critic-a.md", criticBody = hdr => `# R-0011-critic-a\n\n## Report (verbatim)\n\n${hdr}\n`;
  const mkCriticEntry = model => makeHandoff({ round: 11, phase: PHASE, step: "critic-a", role: "critic", time: "2026-11-27T02:00:00Z", agent: ag("t3:opencode", model), product: { base: lpSha, commit: criticSha }, record: criticRecord, files: [criticRecord] });
  const baseHandoffs = readFileSync(join(s.records, "metrics/handoffs.jsonl"), "utf8");
  appendHandoff(s.records, mkCriticEntry("custom-beta"), criticBody("VERDICT: PASS\nACCEPTANCE: pass\nDISPUTES: -\nOPENED: -"));
  const ciPath = `evidence/0011/ci-${criticSha.slice(0, 12)}-1/receipt.json`;
  writeFiles(s.records, {
    "evidence/0011/suite-1.json": { repository: s.product, sha: criticSha, tree, green: true },
    [ciPath]: ciReceipt(criticSha),
    "metrics/trajectory.jsonl": trajRow(11, "PASS", criticSha, { role: "critic", suite: "8/0", ciReceipt: ciPath, time: "2026-11-27T02:01:00Z" }),
  });
  commitAll(s.records, "independent critic pass");
  assert.equal(JSON.parse(winCli(["status", "--records", s.records, "--phase", PHASE, "--json"]).stdout).criticConverged?.id, "R-0011-critic-a");

  writeFiles(s.dir, { "bad-mv.json": JSON.stringify({ ...s.cfg, modelVendors: ["not-an-object"] }) });
  assert.notEqual(winCli(["close", "--records", s.records, "--id", "W-0001", "--verdict", "verified", "--commit", criticSha, "--config", join(s.dir, "bad-mv.json")]).status, 0);
  assert.throws(() => closeWindow(s.records, { id: "W-0001", commit: criticSha, verdict: "verified", cfg: { ...s.cfg, modelVendors: ["not-an-object"] } }), WindowRefusalError);

  writeFiles(s.records, { [criticRecord]: criticBody("VERDICT: PASS\nACCEPTANCE: pass\nDISPUTES: D1\nOPENED: -") });
  commitAll(s.records, "disputed critic");
  assert.throws(() => closeWindow(s.records, { id: "W-0001", commit: criticSha, verdict: "verified", cfg: s.cfg }), WindowRefusalError);

  writeFiles(s.records, { [criticRecord]: criticBody("VERDICT: PASS\nACCEPTANCE: pass\nDISPUTES: -\nOPENED: -"), "metrics/handoffs.jsonl": baseHandoffs + JSON.stringify(mkCriticEntry("custom-alpha")) + "\n" });
  commitAll(s.records, "same-vendor critic");
  assert.throws(() => closeWindow(s.records, { id: "W-0001", commit: criticSha, verdict: "verified", cfg: s.cfg }), /independence/);

  writeFiles(s.records, { "metrics/handoffs.jsonl": baseHandoffs + JSON.stringify(mkCriticEntry("custom-beta")) + "\n" });
  commitAll(s.records, "restore independent critic");
  const actorRecord = "rounds/0010-actor.md", actorBody = readFileSync(join(s.records, actorRecord), "utf8");
  writeFiles(s.records, { [actorRecord]: verbatimRecord(["# R-0010-actor", "", `phase: ${PHASE}`, `product: ${actorSha}`], "t", "APPEAL: bug:R10-1") });
  commitAll(s.records, "actor appeal on an ancestor");
  const appealed = winCli(["close", "--records", s.records, "--id", "W-0001", "--verdict", "verified", "--commit", criticSha, "--config", writeConfig(s)]);
  assert.deepEqual([appealed.status, /unsettled actor appeal \(R-0010-actor: bug:R10-1\)/.test(appealed.stderr)], [2, true], appealed.stderr);
  writeFiles(s.records, { [actorRecord]: actorBody });
  commitAll(s.records, "actor without appeal");
  const closed = winCli(["close", "--records", s.records, "--id", "W-0001", "--verdict", "verified", "--commit", criticSha, "--config", writeConfig(s), "--json"]);
  assert.deepEqual([closed.status, JSON.parse(closed.stdout).event.ciReceipt], [0, ciPath]);
});

test("9. F-0023: window.mjs retire closes prior-phase windows cleanly, passes records-check, and fails closed on active-phase or spoofed retire", async () => {
  assert.equal(CLOSE_VERDICTS.includes("retired"), true);
  const sampleOpen = { type: "open", id: "W-0001", phase: "a1-r56", startRound: 58, horizon: 6, goal: "old", invariants: ["ok"], openedAt: "2026-11-20T00:00:00Z", openedBy: "lead" };
  const sampleRet = { type: "close", id: "W-0001", phase: "a1-r56", closedAt: "2026-11-28T00:00:00Z", closedBy: "lead", commit: null, verdict: "retired", note: "prior phase retired" };
  assert.equal(parseWindows(jsonl(sampleOpen, sampleRet)).length, 2);
  assert.throws(() => parseWindows(jsonl(sampleOpen, { ...sampleRet, note: "" })));
  assert.throws(() => parseWindows(jsonl(sampleOpen, { ...sampleRet, commit: "not-a-sha" })));

  const s = await setup({ phase: "s4" });
  writeFiles(s.records, { "loop.json": JSON.stringify({ ...s.cfg, records: ".", phase: "s4" }) + "\n" });
  commitAll(s.records, "commit loop.json phase s4");
  assert.equal(runNode("records-check.mjs", ["--repo", s.records, "--write"]).status, 0);
  commitAll(s.records, "write index");
  const config = writeConfig(s);
  openWindow(s.records, { phase: "a1-r56", startRound: 58, horizon: 6, goal: "prior", invariants: ["ok"] });
  openWindow(s.records, { phase: "s4", startRound: 64, horizon: 4, goal: "current", invariants: ["ok"] });

  assert.equal(winCli(["retire", "--records", s.records, "--id", "W-0002", "--note", "try bypass"]).status, 2);
  assert.equal(winCli(["retire", "--records", s.records, "--config", config, "--id", "W-0002", "--note", "try bypass"]).status, 2);
  assert.equal(winCli(["retire", "--records", s.records, "--id", "W-0002", "--phase", "a1-r56", "--note", "spoof phase"]).status, 2);
  writeFiles(s.dir, { "spoof-cfg.json": JSON.stringify({ ...s.cfg, phase: "s9" }) });
  assert.equal(winCli(["retire", "--records", s.records, "--config", join(s.dir, "spoof-cfg.json"), "--id", "W-0002", "--note", "spoof cfg"]).status, 2);
  const otherDir = temp("other-rec-");
  writeFiles(s.dir, { "foreign-cfg.json": JSON.stringify({ ...s.cfg, records: otherDir, phase: "s9" }) });
  assert.equal(winCli(["retire", "--records", s.records, "--config", join(s.dir, "foreign-cfg.json"), "--id", "W-0002", "--note", "foreign cfg"]).status, 2);
  assert.equal(winCli(["close", "--records", s.records, "--id", "W-0002", "--verdict", "retired", "--note", "via close"]).status, 64);
  assert.throws(() => closeWindow(s.records, { id: "W-0001", verdict: "retired", note: "via close" }), UsageError);
  assert.equal(winCli(["retire", "--records", s.records, "--id", "W-0001"]).status, 2);
  assert.equal(winCli(["retire", "--records", s.records, "--id", "W-0001", "--note", ""]).status, 2);
  assert.equal(winCli(["retire", "--records", s.records, "--id", "W-0099", "--note", "missing"]).status, 2);

  const retired = winCli(["retire", "--records", s.records, "--id", "W-0001", "--note", "retire prior phase a1-r56 window", "--json"]);
  assert.equal(retired.status, 0, retired.stderr);
  const ev = JSON.parse(retired.stdout).event;
  assert.deepEqual([ev.type, ev.id, ev.phase, ev.verdict, ev.commit, ev.note], ["close", "W-0001", "a1-r56", "retired", null, "retire prior phase a1-r56 window"]);
  assert.equal(winCli(["retire", "--records", s.records, "--id", "W-0001", "--note", "double retire"]).status, 2);

  const chk = runNode("records-check.mjs", ["--repo", s.records, "--json"]);
  assert.deepEqual([chk.status, JSON.parse(chk.stdout).failures], [0, []], chk.stdout + chk.stderr);
  const stOld = JSON.parse(winCli(["status", "--records", s.records, "--phase", "a1-r56", "--json"]).stdout);
  const stCur = JSON.parse(winCli(["status", "--records", s.records, "--json"]).stdout);
  assert.deepEqual([stOld.active, stOld.history[0].closed.verdict, stCur.active?.id], [null, "retired", "W-0002"]);

  const bare = await setup({ phase: "s4" });
  openWindow(bare.records, { phase: "a1-r56", startRound: 10, horizon: 3, goal: "old", invariants: ["ok"] });
  assert.throws(() => retireWindow(bare.records, { id: "W-0001", note: "no phase" }), WindowRefusalError);
  assert.throws(() => retireWindow(bare.records, { id: "W-0001", currentPhase: "a1-r56", note: "same" }), WindowRefusalError);
  assert.equal(retireWindow(bare.records, { id: "W-0001", currentPhase: "s4", note: "explicit phase ok" }).event.verdict, "retired");
});

test("10. window status and protected-push convergence read the same top header of the real report (AP-11, AP-12, AP-14)", () => {
  const win = [{ type: "open", id: "W-0001", phase: PHASE, startRound: 10, horizon: 3, goal: "g", invariants: ["Green"], openedAt: "2026-11-24T00:00:00Z", openedBy: "lead" }];
  const sha = "b".repeat(40), PASS = "VERDICT: PASS\nACCEPTANCE: pass\nDISPUTES: -\nOPENED: -", HOLD = "VERDICT: CONTINUE\nACCEPTANCE: fail\nDISPUTES: x:1\nOPENED: x:1";
  const rec = (task, report) => verbatimRecord(["# R-0011-critic", "", `phase: ${PHASE}`, `product: ${sha}`], task, report);
  const fenced = (open, inner, close = open) => `${open}\n\`\`\`text\n${inner}\n\`\`\`\n${close}`;
  const legacy = report => `# R-0011-critic\n\nphase: ${PHASE}\nproduct: ${sha}\n\n## Task (verbatim)\n\n\`\`\`text\n${HOLD}\n\`\`\`\n\n## Report (verbatim)\n\n${report}`;
  for (const [label, text, want] of [
    ["AP-12 task quotes a prior record", rec(`Prior ruling:\n\n${rec("t", HOLD)}`, PASS), true],
    ["AP-11 four-backtick example in a later section", rec("t", `${PASS}\n\n## Prior\n\n${fenced("````markdown", HOLD, "````")}`), true],
    ["four-backtick example in the header block", rec("t", `${PASS}\n\n${fenced("````", HOLD)}`), true],
    ["tilde example in the header block", rec("t", `${PASS}\n\n${fenced("~~~~", HOLD)}`), true],
    ["legacy record", `# R\n\n## Task (verbatim)\n\n\`\`\`text\n${HOLD}\n\`\`\`\n\n## Report (verbatim)\n\n${PASS}\n`, true],
    ["task quotes a pass, report holds", rec(rec("t", PASS), HOLD), false],
    ["second verdict in the header block", rec("t", `${PASS}\nVERDICT: CONTINUE`), false],
    ["unfenced example in the header block", rec("t", `${PASS}\n\n${HOLD}`), false],
    ["AP-14 four-space indented marker stays literal inside the fence", rec("t", `${PASS}\n\n\`\`\`\`text\n    \`\`\`\`\n${HOLD}\n\`\`\`\``), true],
    ["AP-14 tab-indented marker stays literal inside the fence", rec("t", `${PASS}\n\n~~~text\n\t~~~\n${HOLD}\n~~~`), true],
    ["three-space indented opener and closer bound the fence", rec("t", `${PASS}\n\n   \`\`\`text\n${HOLD}\n   \`\`\``), true],
    ["three-space indented closer ends the fence before a live duplicate", rec("t", `${PASS}\n\n\`\`\`\`text\n${HOLD}\n   \`\`\`\`\nVERDICT: CONTINUE`), false],
    ["modern record with an unfenced control pass under a later heading", rec("t", `No product ruling was issued.\n\n## Investigation\n\nControl fixture output:\n\n${PASS}`), false],
    ["legacy bottom-verdict record", legacy(`Checked.\n\n## Verification\n\n1. tests 6, pass 6\n\n## Limits\n\n- none\n\n${PASS}\n`), true],
    ["legacy record with a mid-body pass followed by prose", legacy(`Checked.\n\n## Investigation\n\n${PASS}\n\nThe control above is not a ruling.\n`), false],
    ["legacy record with a trailing pass inside an open fence", legacy(`Checked.\n\n## Investigation\n\n\`\`\`text\n${PASS}\n`), false],
    ["legacy record with a top hold and a trailing pass", legacy(`${HOLD}\n\n## Notes\n\n${PASS}\n`), false],
  ]) {
    const h = makeHandoff({ round: 11, phase: PHASE, step: "critic", role: "critic", product: { base: sha, commit: sha } });
    const io = { read: p => (p === h.record ? text : ""), has: p => p === h.record };
    const st = windowState({ windows: win, handoffs: [h], rows: [], phase: PHASE, read: io.read, files: [h.record] });
    assert.deepEqual([Boolean(parseNoDisputeCritic(h, io)), criticConvergedAccepted(h, io), st.criticConverged?.id ?? null], [want, want, want ? h.id : null], label);
  }
});
