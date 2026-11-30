import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { EXIT, recordCall } from "../scripts/call.mjs";
import { parseHandoffs } from "../scripts/lib/handoff.mjs";
import { modelVendor } from "../scripts/lib/vendor.mjs";
import { nextLines, recordsOf } from "../scripts/loop.mjs";
import { git, green, isolatedEnv, loopProduct, ownerStore, repo, scripts, selfLoop, setup, temp } from "../scripts/test/helpers.mjs";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
process.env.SELF_LOOP_LOAD_DIR = temp("self-loop-load-ag-");

const paseoAg = (model = "gemini-2.5-flash") => ({ runner: "paseo", provider: "antigravity", model, effort: "high" });
const handoffs = records => parseHandoffs(git(records, "show", "HEAD:metrics/handoffs.jsonl")).filter(h => h.step !== "reviewer-frame");

function wrapPrompt(body) {
  return `<USER_REQUEST>\n${body}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n2026-11-23\n</ADDITIONAL_METADATA>`;
}

function writeSummaryDb(appDir, rows) {
  mkdirSync(appDir, { recursive: true });
  const db = new DatabaseSync(join(appDir, "conversation_summaries.db"));
  db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries (
    conversation_id TEXT PRIMARY KEY,
    workspace_uris TEXT,
    status TEXT,
    parent_conversation_id TEXT DEFAULT '',
    nesting_depth INTEGER DEFAULT 0,
    killed INTEGER DEFAULT 0,
    not_fully_idle INTEGER DEFAULT 0
  )`);
  const stmt = db.prepare(`INSERT OR REPLACE INTO conversation_summaries
    (conversation_id, workspace_uris, status, parent_conversation_id, nesting_depth, killed, not_fully_idle)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  for (const r of rows) {
    stmt.run(r.id, JSON.stringify((r.workspaces ?? []).map(w => pathToFileURL(w).href)), r.status ?? "CASCADE_RUN_STATUS_IDLE", r.parent ?? "", r.depth ?? 0, r.killed ?? 0, r.notFullyIdle ?? 0);
  }
  db.close();
}

function writeTranscript(appDir, id, rows, { filename = "transcript_full.jsonl" } = {}) {
  const logs = join(appDir, "brain", id, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const file = join(logs, filename);
  writeFileSync(file, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  return file;
}

async function prepAg(role = "actor", model = "gemini-2.5-flash") {
  const s = await setup({}, {
    agents: {
      critic: paseoAg(model),
      actor: paseoAg(model),
      judge: paseoAg("claude-opus-4-6"),
      reviewer: { runner: "cmd", cmd: ["true"] },
    },
  });
  const appDir = temp("ag-app-");
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDir;
  process.env.GEMINI_HOME = temp("ag-gemini-");
  const r = s.run(role, { prepare: true });
  assert.equal(r.code, EXIT.done, r.message);
  return { s, r, appDir };
}

test("AG-PASEO-01 (R9 synthetic unobserved fixtures): failure states, in-flight pending, and stale background RUNNING GENERIC", async () => {
  {
    const { s, r, appDir } = await prepAg("actor");
    const { ws, wt, prompt } = r.prepared;
    writeFileSync(join(ws, "out/report.md"), "partial\n");
    writeSummaryDb(appDir, [{ id: "conv-cancel", workspaces: [wt], status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: 0 }]);
    writeTranscript(appDir, "conv-cancel", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-23T01:00:00Z", content: wrapPrompt(prompt) },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-23T01:00:05Z", model: "gemini-2.5-flash", tool_calls: [{ name: "read_file", args: { Path: join(wt, "src/a.js") } }] },
    ]);
    const rec = recordCall(s.cfg, ws, { session: "conv-cancel" });
    assert.equal(rec.code, EXIT.failure);
    assert.deepEqual(handoffs(s.records), []);
    assert.equal(JSON.parse(git(s.records, "show", "HEAD:evidence/0001/actor-1-audit.json")).exit, 1);
  }

  {
    const { s, r, appDir } = await prepAg("actor");
    const { ws, wt, prompt } = r.prepared;
    writeFileSync(join(ws, "out/report.md"), "partial\n");
    writeSummaryDb(appDir, [{ id: "conv-err", workspaces: [wt], status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: 0 }]);
    writeTranscript(appDir, "conv-err", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-23T01:00:00Z", content: wrapPrompt(prompt) },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "ERROR", error: "model failed", created_at: "2026-11-23T01:00:05Z", model: "gemini-2.5-flash" },
    ]);
    const rec = recordCall(s.cfg, ws, { session: "conv-err" });
    assert.equal(rec.code, EXIT.failure);
    assert.deepEqual(handoffs(s.records), []);
  }

  {
    const { s, r, appDir } = await prepAg("actor");
    const { ws, wt, prompt } = r.prepared;
    writeFileSync(join(ws, "out/report.md"), "partial\n");
    writeSummaryDb(appDir, [{ id: "conv-max", workspaces: [wt], status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: 0 }]);
    writeTranscript(appDir, "conv-max", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-23T01:00:00Z", content: wrapPrompt(prompt) },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-23T01:00:05Z", model: "gemini-2.5-flash", tool_calls: [{ name: "run_command", args: { CommandLine: "echo hi" } }] },
      { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-11-23T01:00:06Z" },
    ]);
    const rec = recordCall(s.cfg, ws, { session: "conv-max" });
    assert.equal(rec.code, EXIT.failure);
    assert.deepEqual(handoffs(s.records), []);
  }

  {
    const { s, r, appDir } = await prepAg("actor");
    const { ws, wt, prompt } = r.prepared;
    writeFileSync(join(ws, "out/report.md"), "draft\n");
    writeSummaryDb(appDir, [{ id: "conv-live", workspaces: [wt], status: "CASCADE_RUN_STATUS_RUNNING", notFullyIdle: 1 }]);
    writeTranscript(appDir, "conv-live", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-23T01:00:00Z", content: wrapPrompt(prompt) },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-23T01:00:05Z", model: "gemini-2.5-flash", tool_calls: [{ name: "read_file", args: { Path: join(wt, "src/a.js") } }] },
    ]);
    const rec = recordCall(s.cfg, ws, { session: "conv-live" });
    assert.equal(rec.code, EXIT.failure);
    assert.match(rec.message, /\bterminal\b/);
    assert.match(rec.message, /\bworktree\b/);
    assert.deepEqual(handoffs(s.records), []);
    assert.ok(existsSync(wt), "worktree kept while pending");
  }

  {
    const { s, r, appDir } = await prepAg("actor");
    const { ws, wt, prompt } = r.prepared;
    writeFileSync(join(wt, "src/a.js"), "export const a = 2;\n");
    writeFileSync(join(ws, "out/report.md"), "actor complete\n");
    writeSummaryDb(appDir, [{ id: "conv-ok", workspaces: [wt], status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: 0 }]);
    writeTranscript(appDir, "conv-ok", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-23T01:00:00Z", content: wrapPrompt(prompt) },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-23T01:00:02Z", model: "gemini-2.5-flash", tool_calls: [{ name: "run_command", args: { CommandLine: "echo ok" } }] },
      { step_index: 2, source: "MODEL", type: "GENERIC", status: "RUNNING", created_at: "2026-11-23T01:00:03Z" },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-23T01:00:10Z", model: "gemini-2.5-flash", content: "done" },
    ]);
    const rec = recordCall(s.cfg, ws, { session: "conv-ok" });
    assert.equal(rec.code, EXIT.done, rec.message);
    const [h] = handoffs(s.records);
    assert.equal(h.agent.runner, "paseo:antigravity");
    assert.deepEqual(h.agent.observedModels, ["gemini-2.5-flash"]);
    assert.equal(h.agent.seconds, 10);
  }
});

test("AG-PASEO-02 & AG-PASEO-03: observedModels switch fails closed; convergence matrix enforces cross-vendor independence", async () => {
  const { s, r, appDir } = await prepAg("actor");
  const { ws, wt, prompt } = r.prepared;
  writeFileSync(join(ws, "out/report.md"), "switched actor\n");
  writeSummaryDb(appDir, [{ id: "conv-switch", workspaces: [wt], status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: 0 }]);
  writeTranscript(appDir, "conv-switch", [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-23T01:00:00Z", content: wrapPrompt(prompt) },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-23T01:00:02Z", model: "gemini-2.5-flash", tool_calls: [{ name: "read_file", args: { Path: join(wt, "src/a.js") } }] },
    { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-11-23T01:00:03Z" },
    { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-23T01:00:08Z", model: "claude-opus-4-6", content: "finished" },
  ]);
  const rec = recordCall(s.cfg, ws, { session: "conv-switch" });
  assert.equal(rec.code, EXIT.done, rec.message);
  const [h] = handoffs(s.records);
  assert.deepEqual(h.agent.observedModels, ["gemini-2.5-flash", "claude-opus-4-6"]);
  assert.equal(modelVendor(h.agent), null);

  const checkConvergence = (actorAgent, judgeAgent) => {
    const product = repo({ "src/a.js": "export const a = 1;\n" });
    git(product, "branch", "loop/v1");
    const sha = git(product, "rev-parse", "loop/v1");
    const mkH = (id, step, role, agent, hFiles) => ({
      id, time: "2026-11-23T00:01:00Z", phase: "v1", round: 1, step, role, attempt: 1, agent,
      view: "f".repeat(40), product: role === "reviewer" ? null : { base: sha, commit: sha },
      audit: { violations: 0 }, record: `rounds/${id.slice(2)}.md`, files: hFiles,
    });
    const files = {
      "README.md": "# records\n",
      "records.json": "{}\n",
      "purpose/P-0001.md": "# P-0001\n",
      "blueprint/F-0001.md": "# F-0001\n\nid: F-0001\nphase: v1\nrequirements: P-0001\n",
      "rounds/0001-reviewer-frame.md": "# R-0001-reviewer-frame\n",
      "rounds/0001-actor.md": "# R-0001-actor\n",
      "rounds/0001-judge.md": "# R-0001-judge\n",
      "sealed/judge/0001/judge-1.md": "# R-0001-judge\n\nACCEPTANCE: pass\n",
      "metrics/handoffs.jsonl": [
        mkH("R-0001-reviewer-frame", "reviewer-frame", "reviewer", { runner: "claude" }, ["rounds/0001-reviewer-frame.md"]),
        mkH("R-0001-actor", "actor", "actor", actorAgent, ["rounds/0001-actor.md"]),
        mkH("R-0001-judge", "judge", "judge", judgeAgent, ["rounds/0001-judge.md", "sealed/judge/0001/judge-1.md"]),
      ].map(o => JSON.stringify(o)).join("\n") + "\n",
      "metrics/trajectory.jsonl": JSON.stringify({ round: 1, phase: "v1", role: "judge", area: "core", verdict: "CONVERGED", opened: "-", closed: "-", shelved: "-", carried: "-", suite: "10/0", ci: "success", commit: sha }) + "\n",
      "loop.json": JSON.stringify({ product, branch: "loop/v1", records: ".", workDir: temp("w-"), phase: "v1", briefs: {}, agents: { actor: actorAgent, judge: judgeAgent } }),
    };
    const records = repo(files);
    const cfg = { product, branch: "loop/v1", records, workDir: temp("w-"), phase: "v1", briefs: {}, sealed: [], owns: {}, protected: [], purpose: [], setup: [], agents: { actor: actorAgent, judge: judgeAgent } };
    return nextLines(cfg, join(records, "loop.json"), recordsOf(cfg), { store: { path: ownerStore([]) } });
  };

  const assertIndepBlocked = out => {
    assert.match(out, /\bindependence\b/);
    assert.match(out, /metrics\/handoffs\.jsonl/);
  };
  const switchedOut = checkConvergence(
    { runner: "paseo:antigravity", observedModel: "gemini-2.5-flash", observedModels: ["gemini-2.5-flash", "claude-opus-4-6"] },
    { runner: "paseo:codex", observedModel: "gpt-5.4" },
  );
  assertIndepBlocked(switchedOut);

  const sameGoogle = checkConvergence(
    { runner: "paseo:antigravity", observedModel: "gemini-2.5-flash", observedModels: ["gemini-2.5-flash"] },
    { runner: "paseo:antigravity", observedModel: "gemini-2.5-pro", observedModels: ["gemini-2.5-pro"] },
  );
  assertIndepBlocked(sameGoogle);

  const crossVendor = checkConvergence(
    { runner: "paseo:antigravity", observedModel: "gemini-2.5-flash", observedModels: ["gemini-2.5-flash"] },
    { runner: "paseo:antigravity", observedModel: "claude-opus-4-6", observedModels: ["claude-opus-4-6"] },
  );
  assert.doesNotMatch(crossVendor, /\bindependence\b/);

  const sameAnthropic = checkConvergence(
    { runner: "paseo:claude", observedModel: "claude-opus-4-6" },
    { runner: "paseo:antigravity", observedModel: "claude-sonnet-4-6", observedModels: ["claude-sonnet-4-6"] },
  );
  assertIndepBlocked(sameAnthropic);

  const unknownModel = checkConvergence(
    { runner: "paseo:antigravity", observedModel: "auto", observedModels: ["auto"] },
    { runner: "paseo:codex", observedModel: "gpt-5.4" },
  );
  assertIndepBlocked(unknownModel);

  const emptyObserved = checkConvergence(
    { runner: "paseo:antigravity", model: "gemini-2.5-flash", observedModel: null, observedModels: [] },
    { runner: "paseo:codex", observedModel: "gpt-5.4" },
  );
  assertIndepBlocked(emptyObserved);
  const pNoModel = await prepAg("actor", "gemini-2.5-flash");
  writeFileSync(join(pNoModel.r.prepared.ws, "out/report.md"), "done\n");
  const noModelFile = writeTranscript(pNoModel.appDir, "conv-no-model", [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: wrapPrompt(pNoModel.r.prepared.prompt) },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "done" },
  ]);
  assert.equal(recordCall(pNoModel.s.cfg, pNoModel.r.prepared.ws, { session: "conv-no-model", transcript: noModelFile }).code, EXIT.done);
  const [noModelHandoff] = handoffs(pNoModel.s.records);
  assert.deepEqual(noModelHandoff.agent.observedModels, []);
  assert.equal(noModelHandoff.agent.observedModel, null);
  assert.equal(modelVendor(noModelHandoff.agent), null);
});

test("AG-PASEO-04 + record refusals: confined reviewer on paseo:antigravity (paseo:codex exit 64); tampered, wrong session, handoff, compact, and delegation calls refused", async () => {
  const sCodexRev = await setup({}, { frame: false, agents: { reviewer: { runner: "paseo", provider: "codex", model: "gpt-5.4" } } });
  assert.equal(sCodexRev.run("reviewer", { step: "reviewer-frame", prepare: true }).code, EXIT.usage);

  const sRev = await setup({}, { frame: false, agents: { reviewer: paseoAg() } });
  const rev = sRev.run("reviewer", { step: "reviewer-frame", prepare: true });
  assert.equal(rev.code, EXIT.done, rev.message);
  assert.equal(rev.prepared.wt, null);
  writeFileSync(join(rev.prepared.ws, "out/report.md"), "frame report\n");
  const revAppDir = temp("ag-rev-app-");
  process.env.ANTIGRAVITY_APP_DATA_DIR = revAppDir;
  process.env.GEMINI_HOME = temp("ag-rev-gemini-");
  const revOkFile = writeTranscript(revAppDir, "conv-rev-ok", [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-23T01:00:00Z", content: wrapPrompt(rev.prepared.prompt) },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-23T01:00:01Z", model: "gemini-2.5-flash",
      tool_calls: [{ name: "read_file", args: { Path: join(rev.prepared.ws, "brief.md") } }] },
    { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-11-23T01:00:02Z" },
    { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-23T01:00:03Z", model: "gemini-2.5-flash" },
  ]);
  assert.equal(recordCall(sRev.cfg, rev.prepared.ws, { session: "conv-rev-ok", transcript: revOkFile }).code, EXIT.done);

  const { s, r, appDir } = await prepAg("actor");
  const { ws, wt, prompt, nonce } = r.prepared;
  writeFileSync(join(ws, "out/report.md"), "report\n");
  writeSummaryDb(appDir, [
    { id: "conv-tamper", workspaces: [wt], status: "CASCADE_RUN_STATUS_IDLE" },
    { id: "conv-handoff", workspaces: [wt], status: "CASCADE_RUN_STATUS_IDLE" },
  ]);
  const tamperFile = writeTranscript(appDir, "conv-tamper", [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-23T01:00:00Z", content: wrapPrompt(`self-loop call R-0001-actor · nonce ${nonce}\n\ntampered`) },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-23T01:00:02Z", model: "gemini-2.5-flash" },
  ]);
  assert.equal(recordCall(s.cfg, ws, { session: "conv-tamper", transcript: tamperFile }).code, EXIT.records);
  assert.ok(existsSync(wt));

  const handoffFile = writeTranscript(appDir, "conv-handoff", [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-23T01:00:00Z", content: wrapPrompt(`Context handoff (full_thread_summary):\nsummary\n\nUser message:\n${prompt}`) },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-23T01:00:02Z", model: "gemini-2.5-flash" },
  ]);
  assert.equal(recordCall(s.cfg, ws, { session: "conv-handoff", transcript: handoffFile }).code, EXIT.records);
  assert.ok(existsSync(wt));

  const validFile = writeTranscript(appDir, "conv-real", [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-23T01:00:00Z", content: wrapPrompt(prompt) },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-23T01:00:02Z", model: "gemini-2.5-flash" },
  ]);
  assert.equal(recordCall(s.cfg, ws, { session: "wrong-session", transcript: validFile }).code, EXIT.records);
  assert.ok(existsSync(wt));

  const compactFile = writeTranscript(appDir, "conv-compact", [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-23T01:00:00Z", content: wrapPrompt(prompt) },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", truncated_fields: ["tool_calls"], created_at: "2026-11-23T01:00:02Z", model: "gemini-2.5-flash", tool_calls: [{ name: "read_file", args: { Path: JSON.stringify(join(s.sealed, "case-07.mjs")) } }] },
    { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-11-23T01:00:03Z" },
    { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-23T01:00:04Z", model: "gemini-2.5-flash" },
  ], { filename: "transcript.jsonl" });
  assert.equal(recordCall(s.cfg, ws, { session: "conv-compact", transcript: compactFile }).code, EXIT.records);
  assert.deepEqual(handoffs(s.records), []);

  for (const makeTc of [
    () => ({ name: "invoke_subagent", args: { Prompt: "read sealed" } }),
    () => ({ name: "mcp_paseo_create_agent", args: { initialPrompt: "read sealed" } }),
    p2 => ({ name: "html_preview", args: { path: join(p2.s.sealed, "case-07.mjs") } }),
    p2 => ({ name: "html_preview", args: { html: `<iframe src="${pathToFileURL(join(p2.s.sealed, "case-07.mjs")).href}"></iframe>` } }),
    p2 => ({ name: "custom_resource_read", args: { payload: { resources: [{ uri: pathToFileURL(join(p2.s.sealed, "case-07.mjs")).href }] } } }),
  ]) {
    const p2 = await prepAg("actor");
    const tc = makeTc(p2);
    writeFileSync(join(p2.r.prepared.ws, "out/report.md"), "report\n");
    writeSummaryDb(p2.appDir, [{ id: "conv-viol", workspaces: [p2.r.prepared.wt], status: "CASCADE_RUN_STATUS_IDLE" }]);
    const violFile = writeTranscript(p2.appDir, "conv-viol", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-23T01:00:00Z", content: wrapPrompt(p2.r.prepared.prompt) },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-23T01:00:02Z", model: "gemini-2.5-flash", tool_calls: [tc] },
      { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-11-23T01:00:03Z" },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-23T01:00:04Z", model: "gemini-2.5-flash" },
    ]);
    const vRes = recordCall(p2.s.cfg, p2.r.prepared.ws, { session: "conv-viol", transcript: violFile });
    assert.equal(vRes.code, EXIT.violation, JSON.stringify(tc));
    assert.deepEqual(handoffs(p2.s.records), []);
  }

  {
    const parenDir = join(temp("ag-paren-"), "sealed(cases)");
    mkdirSync(parenDir, { recursive: true });
    const parenSealed = repo({ "case.mjs": "export default 1;\n" }, parenDir);
    const sParen = await setup({}, {
      sealed: [parenSealed],
      agents: { critic: paseoAg(), actor: paseoAg(), judge: paseoAg("claude-opus-4-6"), reviewer: { runner: "cmd", cmd: ["true"] } },
    });
    const appDir2 = temp("ag-app-paren-");
    process.env.ANTIGRAVITY_APP_DATA_DIR = appDir2;
    process.env.GEMINI_HOME = temp("ag-gemini-paren-");
    const pViol = sParen.run("actor", { prepare: true });
    writeFileSync(join(pViol.prepared.ws, "out/report.md"), "report\n");
    writeSummaryDb(appDir2, [{ id: "conv-paren-viol", workspaces: [pViol.prepared.wt], status: "CASCADE_RUN_STATUS_IDLE" }]);
    const violFile = writeTranscript(appDir2, "conv-paren-viol", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-23T01:00:00Z", content: wrapPrompt(pViol.prepared.prompt) },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-23T01:00:02Z", model: "gemini-2.5-flash", tool_calls: [{ name: "html_preview", args: { html: `<iframe src="${pathToFileURL(join(parenSealed, "case.mjs")).href}"></iframe>` } }] },
      { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-11-23T01:00:03Z" },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-23T01:00:04Z", model: "gemini-2.5-flash" },
    ]);
    assert.equal(recordCall(sParen.cfg, pViol.prepared.ws, { session: "conv-paren-viol", transcript: violFile }).code, EXIT.violation);
    assert.deepEqual(handoffs(sParen.records), []);

    const pOk = sParen.run("actor", { round: 2, prepare: true });
    writeFileSync(join(pOk.prepared.ws, "out/report.md"), "safe preview report\n");
    writeSummaryDb(appDir2, [{ id: "conv-html-ok", workspaces: [pOk.prepared.wt], status: "CASCADE_RUN_STATUS_IDLE" }]);
    const okFile = writeTranscript(appDir2, "conv-html-ok", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-23T01:00:00Z", content: wrapPrompt(pOk.prepared.prompt) },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-23T01:00:02Z", model: "gemini-2.5-flash", tool_calls: [{ name: "html_preview", args: { html: '<div class="chart">safe preview</div>' } }] },
      { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-11-23T01:00:03Z" },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-23T01:00:04Z", model: "gemini-2.5-flash" },
    ]);
    const okRes = recordCall(sParen.cfg, pOk.prepared.ws, { session: "conv-html-ok", transcript: okFile });
    assert.equal(okRes.code, EXIT.done, okRes.message);
    assert.equal(handoffs(sParen.records).length, 1);
  }
});

test("AG-HOOK-01 (A8, A2, R7, B4): global install, uncovered ANTIGRAVITY_HOME, runtime version drift, GEMINI_HOME='', missing skill finding, start visibility", () => {
  const prod = loopProduct({ activity: "2026-11-23T01:00:00.000Z" });
  const store = ownerStore([{ name: "p1", records: prod.records }]);
  const gHome = temp("ag-g-");
  const agHome = temp("ag-home-");
  mkdirSync(join(agHome, "config"), { recursive: true });

  const env = isolatedEnv({ SELF_LOOP_OWNER_STORE: store, GEMINI_HOME: gHome });
  const instGlobal = selfLoop(["hooks", "install", "--harness", "antigravity", "--scope", "global", "--config", join(prod.records, "loop.json")], { env });
  assert.equal(instGlobal.status, 0, instGlobal.stderr);
  assert.ok(existsSync(join(gHome, "config", "hooks.json")));

  const checkDrift = selfLoop(
    ["hooks", "check", "--harness", "antigravity", "--scope", "global", "--config", join(prod.records, "loop.json"), "--json"],
    { env: { ...env, ANTIGRAVITY_HOME: agHome, ANTIGRAVITY_LS_VERSION: "cli-9.9.9" } }
  );
  assert.equal(checkDrift.status, 2);
  const report = JSON.parse(checkDrift.stdout);
  assert.ok(report.findings.some(f => f.includes("ANTIGRAVITY_HOME")), report.findings.join("\n"));
  assert.ok(report.findings.some(f => f.includes("cli-9.9.9")), report.findings.join("\n"));
  assert.ok(report.findings.some(f => f.includes("self-loop/SKILL.md")), report.findings.join("\n"));

  const startEnv = { ...env, ANTIGRAVITY_HOME: agHome };
  const startWithAg = selfLoop(["start", "--now", "2026-11-23T02:00:00.000Z"], { cwd: prod.product, env: startEnv });
  assert.equal(startWithAg.status, 0);
  assert.match(startWithAg.stdout, /hooks \(antigravity\):.*ANTIGRAVITY_HOME/);
  assert.match(startWithAg.stdout, /hooks \(antigravity\):.*self-loop\/SKILL\.md/);

  const startWithoutAg = selfLoop(["start", "--now", "2026-11-23T02:00:00.000Z"], { cwd: prod.product, env: isolatedEnv({ SELF_LOOP_OWNER_STORE: store }) });
  assert.equal(startWithoutAg.status, 0);
  assert.doesNotMatch(startWithoutAg.stdout, /hooks \(antigravity\)/);

  const r7Env = isolatedEnv({ SELF_LOOP_OWNER_STORE: store, GEMINI_HOME: "" });
  const r7Install = selfLoop(["hooks", "install", "--harness", "antigravity", "--scope", "global", "--config", join(prod.records, "loop.json")], { env: r7Env });
  assert.equal(r7Install.status, 0, r7Install.stderr);
  assert.ok(existsSync(join(r7Env.HOME, ".gemini", "config", "hooks.json")));
  const r7NoSkill = selfLoop(["hooks", "check", "--harness", "antigravity", "--scope", "global", "--config", join(prod.records, "loop.json")], { env: r7Env });
  assert.equal(r7NoSkill.status, 2);
  assert.match(r7NoSkill.stdout, /self-loop\/SKILL\.md/);
  const globalSkill = join(r7Env.HOME, ".gemini", "config", "skills", "self-loop", "SKILL.md");
  mkdirSync(join(globalSkill, ".."), { recursive: true });
  writeFileSync(globalSkill, "# self-loop\n");
  const r7Check = selfLoop(["hooks", "check", "--harness", "antigravity", "--scope", "global", "--config", join(prod.records, "loop.json")], { env: r7Env });
  assert.equal(r7Check.status, 0, r7Check.stdout + r7Check.stderr);
});

test("AG-HOOK-02 (A9, A1, B4): workspace install is git-clean, idempotent, preserves custom hooks/excludes, checks skill & matcher, uninstalls cleanly", () => {
  const prod = loopProduct({ activity: "2026-11-23T01:00:00.000Z" });
  writeFileSync(join(prod.product, "VERSION"), "0.1.0\n");
  git(prod.product, "add", "VERSION");
  git(prod.product, "commit", "-qm", "version");
  git(prod.product, "branch", "-f", "loop/v1");
  const excludeFile = join(prod.product, ".git", "info", "exclude");
  writeFileSync(excludeFile, "# user rule\n/.env\n");
  mkdirSync(join(prod.product, ".agents"), { recursive: true });
  const hooksFile = join(prod.product, ".agents", "hooks.json");
  writeFileSync(hooksFile, JSON.stringify({ "custom-linter": { enabled: true } }, null, 2) + "\n");

  const env = isolatedEnv({});
  const cfgPath = join(prod.records, "loop.json");
  const first = selfLoop(["hooks", "install", "--harness", "antigravity", "--scope", "workspace", "--config", cfgPath], { env });
  assert.equal(first.status, 0, first.stderr);
  const bytes1 = readFileSync(hooksFile, "utf8");
  assert.equal(git(prod.product, "status", "--porcelain"), "", "working tree stays clean");
  assert.deepEqual(JSON.parse(bytes1)["custom-linter"], { enabled: true });

  const second = selfLoop(["hooks", "install", "--harness", "antigravity", "--scope", "workspace", "--config", cfgPath], { env });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(readFileSync(hooksFile, "utf8"), bytes1);

  const relCheck = spawnSync(process.execPath, [join(scripts, "version-gate.mjs"), "release", "--branch", "loop/v1"], { cwd: prod.product, encoding: "utf8", env });
  assert.equal(relCheck.status, 2, relCheck.stderr);
  assert.match(relCheck.stderr, /\borigin\b/);
  const tip = spawnSync(process.execPath, [join(scripts, "version-gate.mjs"), "tip", "--version", "0.1.1"], { cwd: prod.product, encoding: "utf8", env });
  assert.equal(tip.status, 0, tip.stderr);

  const missingSkillCheck = selfLoop(["hooks", "check", "--harness", "antigravity", "--scope", "workspace", "--config", cfgPath], { env });
  assert.equal(missingSkillCheck.status, 2);
  assert.match(missingSkillCheck.stdout, /self-loop\/SKILL\.md/);

  const globalSkill = join(env.HOME, ".agents", "skills", "self-loop", "SKILL.md");
  mkdirSync(join(globalSkill, ".."), { recursive: true });
  writeFileSync(globalSkill, "# self-loop\n");
  const okCheck = selfLoop(["hooks", "check", "--harness", "antigravity", "--scope", "workspace", "--config", cfgPath], { env });
  assert.equal(okCheck.status, 0, okCheck.stdout + okCheck.stderr);

  const corrupted = JSON.parse(bytes1);
  corrupted["self-loop"].PreToolUse[0].matcher = "run_command|edit_file";
  writeFileSync(hooksFile, JSON.stringify(corrupted, null, 2) + "\n");
  const badCheck = selfLoop(["hooks", "check", "--harness", "antigravity", "--scope", "workspace", "--config", cfgPath], { env });
  assert.equal(badCheck.status, 2);
  assert.match(badCheck.stdout, /matcher "\*"/);

  const uninst = selfLoop(["hooks", "uninstall", "--harness", "antigravity", "--scope", "workspace", "--config", cfgPath], { env });
  assert.equal(uninst.status, 0, uninst.stderr);
  const after = JSON.parse(readFileSync(hooksFile, "utf8"));
  assert.equal("self-loop" in after, false);
  assert.deepEqual(after["custom-linter"], { enabled: true });
  assert.equal(readFileSync(excludeFile, "utf8"), "# user rule\n/.env\n");

  const cleanProd = loopProduct({ activity: "2026-11-23T01:00:00.000Z" });
  const cleanCfg = join(cleanProd.records, "loop.json");
  assert.equal(existsSync(join(cleanProd.product, ".agents", "hooks.json")), false);
  assert.equal(selfLoop(["hooks", "install", "--harness", "antigravity", "--scope", "workspace", "--config", cleanCfg], { env }).status, 0);
  assert.equal(git(cleanProd.product, "status", "--porcelain"), "");
  assert.equal(selfLoop(["hooks", "uninstall", "--harness", "antigravity", "--scope", "workspace", "--config", cleanCfg], { env }).status, 0);
  assert.equal(existsSync(join(cleanProd.product, ".agents", "hooks.json")), false);
  assert.equal(existsSync(join(cleanProd.product, ".agents")), true);
  assert.equal(git(cleanProd.product, "status", "--porcelain"), "");
});
