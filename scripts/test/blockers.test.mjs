// R-0008-judge-frame, D-0064, D-0067, P-0030, design/round9-b.md#one-ruling-one-transition
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { commitAll, git, initGitRepo, makeHandoff, makeRecordsRepo, repo, roomyStore, scripts, setup, temp, writeFiles } from "./helpers.mjs";
import { admit, blockerState, escalatingCriticTail, isMetaJudgeStep, isRuling, pendingActorAppeals, readAppeals, readRuling, reportBody, transition, verbatimRecord } from "../lib/blockers.mjs";
import { node } from "../lib/commands.mjs";
import { parseHandoffs } from "../lib/handoff.mjs";
import { hasConvergence } from "../lib/ci.mjs";
import { blockerState as driver } from "../loop.mjs";
import { alarms } from "../trajectory.mjs";
const row = (round, fields = {}) => ({ round, phase: "v1", area: "core", role: "judge", verdict: "CONTINUE", ...fields });
const ruling = (name, fields) => readRuling(name, `# Judge\nphase: v1\n\n## Public report\n${fields}\n`);
test("flow: phase resume closes a carried blocker; loss: false-verdict; writer, driver and alarms share terminal precedence", () => {
  for (const terminal of ["closed", "shelved"]) {
    const before = row(1, { opened: "bug:1" });
    const next = row(2, { carried: "bug:1", [terminal]: "bug:1" });
    assert.equal(transition(blockerState([before]), next).get("bug:1").status, terminal);
    assert.deepEqual(driver([before, next]).open, []);
    assert.deepEqual(alarms([before, next]).filter(a => a.type === "partly-closed"), []);
  }
  assert.deepEqual(driver([row(1, { carried: "bug:1" })]).open, ["bug:1 (R-0001)"]);
});
test("flow: multiple structured rulings close one round; loss: wrong-result; latest ruling supplies one complete disposition", () => {
  const first = ruling("first", "OPENED: bug:old\nCLOSED: -");
  const second = ruling("second", "OPENED: bug:new\nCLOSED: bug:old");
  const result = admit(row(2), [first, second], {});
  assert.equal(result.refusal, null);
  assert.deepEqual(result.fields.opened, ["bug:new"]);
  assert.deepEqual(result.fields.closed, ["bug:old"]);
  assert.deepEqual(result.sources, ["second"]);
});
test("flow: historical heading flags and typed prefixes; loss: wrong-result; complete identifiers stay distinct", () => {
  const historical = ruling("old", "### bug:R7-2.long\nflow: resume\nloss: wrong-result");
  assert.equal(admit(row(7), [historical], { opened: ["bug:R7-2.long"] }).refusal, null);
  assert.match(admit(row(7), [historical], { opened: ["bug:R7-2"] }).refusal, /not named/);
});
test("flow: documented punctuation in historical keys; loss: stuck; flags preserve the existing identifier domain", () => {
  const record = ruling("old", "### suite/cache:R7+2\nflow: resume\nloss: stuck");
  assert.equal(admit(row(7), [record], { opened: ["suite/cache:R7+2"] }).refusal, null);
  assert.match(admit(row(7), [record], { opened: ["suite/cache:R7"] }).refusal, /not named/);
});
test("flow: a close command is retried; loss: false-verdict; replay does not invent a second review", () => {
  const first = row(1, { opened: "a:1" });
  assert.deepEqual(alarms([first, { ...first, time: "later" }]).filter(a => a.type === "partly-closed"), []);
  assert.deepEqual(driver([first, first]), driver([first]));
});
test("flow: append a structured carried-and-closed ruling, then resume; loss: false-verdict; all projections consume the derived row", () => {
  const commit = "a".repeat(40);
  const records = repo({ "metrics/.keep": "", "rounds/0001-judge.md": `# Judge\nphase: v1\nproduct: ${commit}\n\n## Public report\nOPENED: -\nCARRIED: bug:1\nCLOSED: bug:1\nSHELVED: -\n` });
  const ledger = join(records, "metrics/trajectory.jsonl");
  const result = spawnSync(process.execPath, [join(scripts, "trajectory.mjs"), "append", "--file", ledger, "--round", "1", "--phase", "v1", "--role", "judge", "--verdict", "CONTINUE", "--commit", commit], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const written = JSON.parse(readFileSync(ledger, "utf8"));
  assert.equal(written.carried, "bug:1");
  assert.equal(written.closed, "bug:1");
  assert.deepEqual(driver([written]).open, []);
  assert.deepEqual(alarms([written]).filter(a => a.type === "partly-closed"), []);
});
// D-0024, R-0008-judge-frame
test("carried blockers remain open without counting as new partial-closure openings", () => {
  const carried = row(1, { carried: "delivery:inherited" });
  const later = row(2);
  assert.deepEqual(driver([carried, later]).open, ["delivery:inherited (R-0001)"]);
  assert.deepEqual(alarms([carried, later]).filter(a => a.type === "partly-closed"), []);
  const opened = row(1, { opened: "delivery:new", carried: "delivery:inherited" });
  assert.deepEqual(driver([opened, later]).open, ["delivery:new (R-0001)", "delivery:inherited (R-0001)"]);
  assert.deepEqual(alarms([opened, later]).filter(a => a.type === "partly-closed").map(a => a.evidence.stillOpen), [["delivery:new"]]);
  const closed = row(2, { closed: "delivery:new,delivery:inherited" });
  assert.deepEqual(driver([opened, closed]).open, []);
  assert.deepEqual(alarms([opened, closed]).filter(a => a.type === "partly-closed"), []);
});

test("D-0064 T10: isRuling and blockerState track OPENED/CLOSED/SHELVED/CARRIED transitions on role critic rows", () => {
  const criticOpen = { round: 2, phase: "v1", area: "core", role: "critic", verdict: "CONTINUE", opened: "scope:c1", carried: "scope:c0" };
  const criticNoVerdict = { round: 2, phase: "v1", area: "core", role: "critic", verdict: "-", opened: "scope:ignored" };
  const criticClose = { round: 3, phase: "v1", area: "core", role: "critic", verdict: "PASS", closed: "scope:c1", shelved: "scope:c0" };
  assert.equal(isRuling(criticOpen), true);
  assert.equal(isRuling(criticClose), true);
  assert.equal(isRuling(criticNoVerdict), false);

  const st1 = blockerState([criticNoVerdict, criticOpen], { phase: "v1" });
  assert.equal(st1.get("scope:c1")?.status, "open");
  assert.equal(st1.get("scope:c0")?.status, "open");
  assert.equal(st1.has("scope:ignored"), false);
  assert.deepEqual(driver([criticNoVerdict, criticOpen]).open, ["scope:c1 (R-0002)", "scope:c0 (R-0002)"]);

  const st2 = blockerState([criticOpen, criticClose], { phase: "v1" });
  assert.equal(st2.get("scope:c1")?.status, "closed");
  assert.equal(st2.get("scope:c0")?.status, "shelved");
  assert.deepEqual(driver([criticOpen, criticClose]).open, []);
});

// P-0030, F-0026, design/anti-nitpicking.md#settlement
const record = (header, report, task = "APPEAL: task:injected\nVERDICT: CONTINUE\nOPENED: task:injected") =>
  `# R\n\nphase: v1\nproduct: ${"c".repeat(40)}\n${header}\n## Task (verbatim)\n\n\`\`\`text\n${task}\n\`\`\`\n\n## Report (verbatim)\n\n${report}\n`;
const hand = (round, role, step, product = { base: "a".repeat(40), commit: "b".repeat(40) }, phase = "v1") =>
  makeHandoff({ round, role, step, phase, product });
const view = files => ({ read: p => files[p] ?? "", has: p => Object.hasOwn(files, p) });
const stepsOf = (out, title) => {
  const lines = out.split("\n"), at = lines.findIndex(line => line.startsWith(`- ${title}`));
  assert.ok(at >= 0, out);
  const end = lines.findIndex((line, i) => i > at && !line.startsWith("  "));
  return lines.slice(at + 1, end === -1 ? undefined : end).map(line => line.trim());
};
const titles = ["actor appeal awaiting", "critic repeated blocker tail"];
test("readAppeals: report body only, fenced code ignored, none forms, bare and class:id tokens", () => {
  const parsed = readAppeals("r.md", record("", "# Title\nAPPEAL: bug:deep-glob (contrived), F-0025-reviewer-realtime-read, `gate:x`\n\n```text\nAPPEAL: fenced:1\n```\n## Appeals\nAPPEAL: section:1"));
  assert.deepEqual([parsed.path, parsed.phase, parsed.sha, parsed.appeals], ["r.md", "v1", "c".repeat(40), ["bug:deep-glob", "F-0025-reviewer-realtime-read", "gate:x"]]);
  for (const none of ["APPEAL: -", "APPEAL: none", "APPEAL: N/A", "APPEAL:", "# no header", "```\nAPPEAL: bug:1\n```"])
    assert.deepEqual(readAppeals("r.md", record("", none)).appeals, [], none);
  assert.deepEqual(readAppeals("out/report.md", "**APPEAL:** bug:1, bug:2\n").appeals, ["bug:1", "bug:2"]);
  assert.deepEqual(readAppeals("r.md", "## Task (verbatim)\nAPPEAL: task:1\n## Report (verbatim)\nAPPEAL: -\n").appeals, []);
});
test("pendingActorAppeals: only a later code-ruling judge of the phase settles; judge-frame and other phases do not", () => {
  const files = { "rounds/0002-actor.md": record("", "APPEAL: bug:x, F-0026-tail"), "rounds/0003-actor-b.md": record("", "APPEAL: -") };
  const actor = hand(2, "actor", "actor"), quiet = hand(3, "actor", "actor-b");
  const pending = hs => pendingActorAppeals({ handoffs: hs, ...view(files), phase: "v1" });
  assert.deepEqual(pending([actor, quiet]), [{ id: "R-0002-actor", round: 2, record: "rounds/0002-actor.md", commit: "b".repeat(40), appeals: ["bug:x", "F-0026-tail"] }]);
  assert.equal(pending([actor, hand(4, "judge", "judge-frame", null)]).length, 1);
  assert.equal(pending([actor, hand(4, "judge", "judge-frame-x")]).length, 1);
  assert.equal(pending([actor, hand(4, "judge", "judge-comments")]).length, 1);
  assert.equal(pending([actor, hand(4, "judge", "judge-comments-prepush")]).length, 1);
  assert.equal(pending([actor, hand(4, "judge", "judge", null)]).length, 1);
  assert.equal(pending([actor, hand(4, "judge", "judge", undefined, "v2")]).length, 1);
  assert.equal(pending([hand(1, "judge", "judge"), actor]).length, 1);
  assert.deepEqual(pending([actor, hand(4, "judge", "judge")]), []);
  assert.deepEqual(pendingActorAppeals({ handoffs: [actor], ...view(files), phase: "v2" }), []);
  assert.deepEqual(pendingActorAppeals({ handoffs: [actor], read: () => "", has: () => false, phase: "v1" }), []);
});
test("escalatingCriticTail: fires on repeated bare id or shared class across consecutive CONTINUE critics; resets on PASS or code-ruling judge", () => {
  const critic = (round, report) => [hand(round, "critic", `critic-c${round}`), `rounds/${String(round).padStart(4, "0")}-critic-c${round}.md`, report];
  const tail = (...steps) => {
    const files = {}, handoffs = [];
    for (const s of steps) { if (Array.isArray(s)) { handoffs.push(s[0]); files[s[1]] = record("", s[2]); } else handoffs.push(s); }
    return escalatingCriticTail({ handoffs, ...view(files), phase: "v1" });
  };
  const bare = r => critic(r, "VERDICT: CONTINUE\nOPENED: F-0025-reviewer-realtime-read\n## Blocking");
  assert.equal(tail(bare(5)), null);
  assert.deepEqual(tail(bare(5), bare(6)), { repeated: ["F-0025-reviewer-realtime-read"], critics: ["R-0005-critic-c5", "R-0006-critic-c6"], records: ["rounds/0005-critic-c5.md", "rounds/0006-critic-c6.md"], count: 2 });
  assert.deepEqual(tail(critic(5, "VERDICT: CONTINUE\nOPENED: glob:brace"), critic(6, "VERDICT: CONTINUE\nOPENED: glob:nested, other:1")).repeated, ["glob:nested"]);
  assert.deepEqual(tail(critic(5, "VERDICT: CONTINUE\nOPENED: x:F-1"), critic(6, "VERDICT: CONTINUE\nOPENED: F-1")).repeated, ["F-1"]);
  assert.equal(tail(critic(5, "VERDICT: CONTINUE\nOPENED: a:1"), critic(6, "VERDICT: CONTINUE\nOPENED: b:2")), null);
  assert.equal(tail(bare(5), critic(6, "VERDICT: PASS\nOPENED: -"), bare(7)), null);
  assert.equal(tail(bare(5), hand(6, "judge", "judge"), bare(7)), null);
  assert.equal(tail(bare(5), hand(6, "judge", "judge-frame", null), bare(7)).count, 2);
  assert.equal(tail(bare(5), hand(6, "judge", "judge-comments"), bare(7)).count, 2);
  assert.equal(tail(bare(5), bare(6), bare(7)).count, 3);
  assert.equal(tail(critic(5, "```\nVERDICT: CONTINUE\nOPENED: a:1\n```"), critic(6, "VERDICT: CONTINUE\nOPENED: a:1")), null);
  assert.equal(escalatingCriticTail({ handoffs: [bare(5)[0], bare(6)[0]], read: () => "", has: () => false, phase: "v1" }), null);
  const sealedFiles = { "sealed/critic/0005/critic-c5-1.md": record("", "VERDICT: CONTINUE\nOPENED: a:1"), "sealed/critic/0006/critic-c6-1.md": record("", "VERDICT: CONTINUE\nOPENED: a:1") };
  const sealedTail = [5, 6].map(r => ({ ...hand(r, "critic", `critic-c${r}`), files: [`rounds/000${r}-critic-c${r}.md`, `sealed/critic/000${r}/critic-c${r}-1.md`] }));
  assert.equal(escalatingCriticTail({ handoffs: sealedTail, ...view(sealedFiles), phase: "v1" }).count, 2);
});
test("next routes active actor appeals and repeated critic tails to the judge and blocks convergence until a code ruling", async () => {
  const s = await setup({}, { gates: { require: [], suite: "npm test" } });
  const head = git(s.product, "rev-parse", "loop/s5"), product = { base: head, commit: head };
  const base = readFileSync(join(s.records, "metrics/handoffs.jsonl"), "utf8");
  const next = (...steps) => {
    for (const [h, text] of steps) writeFiles(s.records, { [h.record]: text });
    writeFiles(s.records, { "metrics/handoffs.jsonl": base + steps.map(([h]) => JSON.stringify(h)).join("\n") + "\n" });
    git(s.records, "add", "-A"); git(s.records, "commit", "-qm", "rounds");
    const config = join(s.dir, "loop.json");
    writeFiles(s.dir, { "loop.json": JSON.stringify(s.cfg) });
    const r = spawnSync(process.execPath, [join(scripts, "loop.mjs"), "next", "--config", config], { encoding: "utf8",
      env: { ...process.env, SELF_LOOP_LOAD_DIR: temp("self-loop-load-"), SELF_LOOP_OWNER_STORE: roomyStore() } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const actor = [makeHandoff({ round: 2, phase: "S5", role: "actor", step: "actor", product }), record("", "APPEAL: bug:x\n## Appeals\nproduct-side")];
  const critic = r => [makeHandoff({ round: r, phase: "S5", role: "critic", step: `critic-${"xyz"[r % 3]}`, product }), record("", "VERDICT: CONTINUE\nOPENED: glob:R1")];
  const frame = [makeHandoff({ round: 4, phase: "S5", role: "judge", step: "judge-frame", product: null }), record("", "VERDICT: CONTINUE")];
  const ruled = [makeHandoff({ round: 5, phase: "S5", role: "judge", step: "judge", product }), record("", "VERDICT: CONTINUE")];
  const open = next(actor, critic(3), frame, critic(6));
  const appealLine = open.split("\n").find(line => line.includes("R-0002-actor appeals bug:x")) ?? "";
  assert.ok(appealLine.startsWith("- actor appeal") && appealLine.endsWith("[rounds/0002-actor.md, P-0030]"), open);
  assert.ok(open.includes("unsettled actor appeals"), open);
  assert.ok(open.includes("glob:R1 (R-0003-critic-x, R-0006-critic-x)"), open);
  assert.ok(open.includes("PRODUCT-LUBRICATE"), open);
  for (const title of titles) assert.ok(!stepsOf(open, title).some(step => /call\.mjs.* judge --round/.test(step) && !/--plan PL-\S+ --package/.test(step)), title);
  const settled = next(actor, critic(3), frame, ruled, critic(6));
  for (const marker of ["actor appeal", "unsettled actor", "critic repeated"]) assert.ok(!settled.includes(marker), marker);
});
test("hasConvergence: an unsettled actor appeal on or below the certified commit blocks no-dispute critic convergence until a code-ruling judge", () => {
  const product = initGitRepo({ "a.txt": "1\n" }), init = git(product, "rev-parse", "HEAD");
  writeFiles(product, { "a.txt": "2\n" });
  const sha = commitAll(product, "actor");
  const ag = model => ({ runner: "paseo:codex", model, observedModel: model, observedModels: [model], session: model });
  const actor = makeHandoff({ round: 1, phase: "S5", role: "actor", step: "actor", product: { base: init, commit: sha }, agent: { ...ag("gemini-2.5-flash"), runner: "paseo:better-paseo-antigravity" } });
  const critic = makeHandoff({ round: 2, phase: "S5", role: "critic", step: "critic", product: { base: sha, commit: sha }, agent: ag("gpt-5.4") });
  const judge = (step, p) => makeHandoff({ round: 3, phase: "S5", role: "judge", step, product: p });
  const converged = (appeal, ...extra) => {
    const { records } = makeRecordsRepo({
      "rounds/0001-actor.md": record("", `APPEAL: ${appeal}`), "rounds/0002-critic.md": record("", "VERDICT: PASS\nACCEPTANCE: pass\nDISPUTES: -\nOPENED: -"),
      ...Object.fromEntries(extra.map(h => [h.record, record("", "VERDICT: CONTINUE")])),
      "metrics/handoffs.jsonl": [actor, critic, ...extra].map(h => JSON.stringify(h)).join("\n") + "\n", "metrics/trajectory.jsonl": "",
    }, { loop: { product, records: ".", workDir: temp("work-"), phase: "S5", briefs: {}, agents: {}, protected: ["main"], gates: { require: [] } }, storeName: "product" });
    return hasConvergence(product, records, sha);
  };
  assert.equal(converged("-"), true);
  assert.equal(converged("bug:x"), false);
  assert.equal(converged("bug:x", judge("judge-frame", null)), false);
  assert.equal(converged("bug:x", judge("judge-comments", { base: sha, commit: sha })), false);
  assert.equal(converged("bug:x", judge("judge", { base: sha, commit: sha })), true);
});
// R-0079-critic-cert-appeal, D-0060
test("isMetaJudgeStep: judge-frame and judge-comments steps are meta calls; any other judge step is a code ruling", () => {
  for (const step of ["judge-frame", "judge-frame-x", "judge-comments", "judge-comments-prepush"]) assert.equal(isMetaJudgeStep(step), true, step);
  for (const step of ["judge", "judge-cov", "judge-framework", "judge-commentsx", undefined]) assert.equal(isMetaJudgeStep(step), false, String(step));
});
test("flow: a report quotes header examples inside a longer backtick or a tilde fence; loss: false-verdict; only a closer of the same character and at least the opener's length ends a fence (AP-06, AP-07)", () => {
  const inner = "```text\nAPPEAL: bug:quoted\nVERDICT: CONTINUE\nOPENED: a:1\n```";
  for (const [open, close] of [["````markdown", "````"], ["~~~markdown", "~~~"], ["~~~~", "~~~~~"], ["````", "`````"]]) {
    const quoted = `${open}\n${inner}\n${close}`;
    assert.deepEqual(readAppeals("r.md", record("", `APPEAL: -\n\n${quoted}\n`)).appeals, [], open);
    assert.deepEqual(readAppeals("r.md", record("", `${quoted}\nAPPEAL: bug:real\n`)).appeals, ["bug:real"], open);
    const critic = r => [hand(r, "critic", `critic-c${r}`), `rounds/000${r}-critic-c${r}.md`];
    const [c5, c6] = [critic(5), critic(6)];
    const files = { [c5[1]]: record("", "VERDICT: CONTINUE\nOPENED: a:1"), [c6[1]]: record("", `${quoted}\nVERDICT: PASS\nOPENED: -`) };
    assert.equal(escalatingCriticTail({ handoffs: [c5[0], c6[0]], ...view(files), phase: "v1" }), null, open);
    const ruled = readRuling("r.md", `# Judge\nphase: v1\n\n## Public report\n${quoted}\nOPENED: real:1\nCLOSED: -\n`);
    assert.deepEqual(ruled.fields.opened, ["real:1"], open);
  }
  assert.deepEqual(readAppeals("r.md", record("", "````\n```\n```\nAPPEAL: bug:still-fenced\n````\nAPPEAL: -")).appeals, []);
  assert.deepEqual(readAppeals("r.md", record("", "``` not `a` fence\nAPPEAL: bug:open")).appeals, ["bug:open"]);
});
test("flow: the task quotes a prior record with its own report heading; loss: false-verdict; task-lines bounds the task and legacy records keep their reading (AP-08)", () => {
  const prior = "# R-0001-actor\n\n## Task (verbatim)\n\n```text\nold\n```\n\n## Report (verbatim)\n\nAPPEAL: old:1\nVERDICT: CONTINUE\nOPENED: old:1\n";
  const head = ["# R-0002-actor", "", "phase: v1", `product: ${"c".repeat(40)}`, ""];
  const quiet = verbatimRecord(head, `features: F-0026\nContext:\n\n${prior}`, "APPEAL: -\nVERDICT: PASS\nOPENED: -");
  assert.deepEqual(readAppeals("r.md", quiet).appeals, []);
  assert.deepEqual(readRuling("r.md", quiet).fields.opened, []);
  assert.match(reportBody(quiet), /^APPEAL: -\nVERDICT: PASS/);
  assert.deepEqual(readAppeals("r.md", verbatimRecord(head, `APPEAL: -\n${prior}`, "APPEAL: bug:new")).appeals, ["bug:new"]);
  const tampered = quiet.replace(/^task-lines: \d+$/m, "task-lines: 2");
  assert.equal(reportBody(tampered), reportBody(quiet.replace(/^task-lines: \d+\n/m, "")));
  assert.deepEqual(readAppeals("r.md", record("", "APPEAL: legacy:1")).appeals, ["legacy:1"]);
});
test("flow: real call.mjs hand-offs record a quoted prior record and a judge-comments review; loss: false-verdict; neither reaches or settles an appeal (AP-08, AP-09)", async () => {
  const prior = "# R-0001-actor\n\n## Task (verbatim)\n\n```text\nold\n```\n\n## Report (verbatim)\n\nAPPEAL: old:1\n";
  const s = await setup({ actor: [{ report: "APPEAL: -\n\nNo appeal." }, { report: "APPEAL: bug:x" }], judge: [{ report: "VERDICT: CONTINUE" }] });
  const handoffs = () => parseHandoffs(readFileSync(join(s.records, "metrics/handoffs.jsonl"), "utf8"));
  const files = { read: p => readFileSync(join(s.records, p), "utf8"), has: () => true };
  assert.equal(s.run("actor", { round: 2, task: `features: F-0001\nContext:\n\n${prior}\n` }).code, 0);
  const quoted = handoffs().at(-1);
  assert.deepEqual(readAppeals(quoted.record, files.read(quoted.record)).appeals, []);
  assert.equal(s.run("actor", { round: 3 }).code, 0);
  assert.equal(s.run("judge", { round: 4, step: "judge-comments" }).code, 0);
  assert.ok(handoffs().at(-1).product?.base);
  assert.deepEqual(pendingActorAppeals({ handoffs: handoffs(), ...files, phase: "S5" }).map(a => [a.id, a.appeals]), [["R-0003-actor", ["bug:x"]]]);
});
test("flow: the lead follows the appeal and tail judge actions; loss: wrong-result; next names an admissible --plan/--package judge call (AP-10)", async () => {
  const env = { ...process.env, SELF_LOOP_LOAD_DIR: temp("self-loop-load-"), SELF_LOOP_OWNER_STORE: roomyStore() };
  const start = async overrides => {
    const s = await setup({}, { gates: { require: [], suite: "npm test" }, ...overrides });
    const head = git(s.product, "rev-parse", "loop/s5"), product = { base: head, commit: head };
    const rows = [[makeHandoff({ round: 2, phase: "S5", role: "actor", step: "actor", product }), "APPEAL: bug:x"],
      ...[3, 4].map(r => [makeHandoff({ round: r, phase: "S5", role: "critic", step: `critic-${"xyz"[r % 3]}`, product }), "VERDICT: CONTINUE\nOPENED: glob:R1"])];
    writeFiles(s.records, { ...Object.fromEntries(rows.map(([h, text]) => [h.record, record("", text)])), "loop.json": JSON.stringify({ ...s.cfg, records: "." }),
      "metrics/handoffs.jsonl": readFileSync(join(s.records, "metrics/handoffs.jsonl"), "utf8") + rows.map(([h]) => JSON.stringify(h)).join("\n") + "\n" });
    git(s.records, "add", "-A"); git(s.records, "commit", "-qm", "rounds");
    const config = join(s.records, "loop.json");
    return { s, head, config, next() {
      const result = spawnSync(process.execPath, [join(scripts, "loop.mjs"), "next", "--config", config], { encoding: "utf8", env });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    } };
  };
  const dry = cmd => spawnSync("bash", ["-c", cmd + " --dry-run"], { encoding: "utf8", env: { ...env, HOME: temp("self-loop-home-") } });
  const verifyRoutes = (world, missingTask) => {
    const output = world.next();
    const expected = node("call.mjs", world.config, "reviewer", "--round", 5, "--step", "reviewer-plan", "--render-task", "--base", world.head);
    assert.doesNotMatch(output, /call\.mjs .* judge --round/);
    for (const title of titles) {
      const steps = stepsOf(output, title);
      if (missingTask) assert.ok(steps.some(line => line.includes("PL-0002/judge (R-0001-judge)") && line.includes("task " + missingTask)));
      assert.deepEqual(steps.filter(step => step.includes("call.mjs")), [expected], title);
    }
    const result = dry(expected);
    assert.equal(result.status, 0, result.stderr);
  };
  const planned = await start({}), task = join(planned.s.cfg.workDir, "tasks/R-0001-judge.md");
  verifyRoutes(planned, task);
  writeFiles(planned.s.cfg.workDir, { "tasks/R-0001-judge.md": "features: F-0001\nRule the appeal.\n" });
  const ready = planned.next();
  const command = node("call.mjs", planned.config, "judge", "--round", 1, "--step", "judge", "--base", planned.head,
    "--plan", "PL-0002", "--package", "judge", "--task", task);
  for (const title of titles)
    assert.deepEqual(stepsOf(ready, title).filter(step => step.includes("call.mjs")), [command], title);
  assert.deepEqual([...new Set(ready.match(/node .*call\.mjs .* judge --round .*/g))], [command]);
  const result = dry(command);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(dry(command.replace(" --plan PL-0002 --package judge", "")).status, 7);
  verifyRoutes(await start({ plans: false }));
});
test("flow: an actor documents an unfenced APPEAL example under a later heading of a modern or legacy record; loss: false-verdict; APPEAL is read from the first section only and never routes", () => {
  const head = ["# R-0002-actor", "", "phase: v1", `product: ${"b".repeat(40)}`];
  const example = "Changed the fixture.\n\n## Verification\n\nNo appeal was filed. Expected fixture output:\n\nAPPEAL: bug:fixture-example\n\nDone.";
  const modern = verbatimRecord(head, "features: F-0026\nFix the fixture.", example);
  const legacy = record("", example);
  const filed = verbatimRecord(head, "t", "APPEAL: bug:real\n\n## Appeals\n\nAPPEAL: bug:fixture-example");
  const fenced = verbatimRecord(head, "t", "Changed.\n\n## Verification\n\n~~~text\nAPPEAL: bug:fixture-example\n~~~");
  for (const [label, text, want] of [["modern", modern, []], ["legacy", legacy, []], ["trailing legacy", `${legacy}\nAPPEAL: bug:tail\n`, []], ["fenced", fenced, []], ["filed", filed, ["bug:real"]]]) {
    assert.deepEqual(readAppeals("rounds/0002-actor.md", text).appeals, want, label);
    const pending = pendingActorAppeals({ handoffs: [hand(2, "actor", "actor")], ...view({ "rounds/0002-actor.md": text }), phase: "v1" });
    assert.deepEqual(pending.flatMap(a => a.appeals), want, label);
  }
});
