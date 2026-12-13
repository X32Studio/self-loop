// F-0008, F-0009, F-0010, D-0052, D-0060, D-0061, R-0032-reviewer-architecture
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { parseShellWords } from "../scripts/lib/hooks.mjs";
import { committedWords } from "../scripts/lib/owner-words.mjs";
import { git, isolatedEnv, loopProduct, ownerStore, repo, scripts, selfLoop, temp } from "../scripts/test/helpers.mjs";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
const realTemp = prefix => realpathSync(temp(prefix));
const uri = p => pathToFileURL(p).href;
const wrapEnvelope = body => ["<USER_REQUEST>", body, "</USER_REQUEST>", "<ADDITIONAL_METADATA>", "2026-11-23", "</ADDITIONAL_METADATA>"].join("\n");
const userStep = (step_index, content, extra = {}) => ({ step_index, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: new Date().toISOString(), content, ...extra });

function makeProduct(name) {
  const dir = realTemp(`ag-mp-${name}-`), { product, records } = loopProduct({ activity: "2026-11-23T01:00:00.000Z", dir });
  mkdirSync(join(product, "docs"), { recursive: true });
  writeFileSync(join(product, "docs", "GUIDE.md"), `# ${name} guide\n`);
  writeFileSync(join(product, "VERSION"), "0.9.19\n");
  git(product, "add", "docs/GUIDE.md", "VERSION");
  git(product, "commit", "-qm", "docs");
  git(product, "branch", "-f", "loop/v1");
  writeFileSync(join(product, ".git", "info", "exclude"), "/.agents/hooks.json\n/scratch.tmp\n");
  const workDir = join(dir, "work");
  mkdirSync(workDir, { recursive: true });
  return { dir, product, records, workDir };
}
function detachWt(prod, dir = realTemp("ag-mp-wt-")) { mkdirSync(join(dir, ".."), { recursive: true }); git(prod, "worktree", "add", "-q", "--detach", dir); return dir; }
function writeTranscript(appDir, id, rows, full = true) {
  const logs = join(appDir, "brain", id, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const file = join(logs, full ? "transcript_full.jsonl" : "transcript.jsonl");
  writeFileSync(file, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  return file;
}
function writeSummaryDb(appDir, rows) {
  mkdirSync(appDir, { recursive: true });
  const db = new DatabaseSync(join(appDir, "conversation_summaries.db"));
  db.exec("CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, status TEXT, parent_conversation_id TEXT DEFAULT '', nesting_depth INTEGER DEFAULT 0, killed INTEGER DEFAULT 0, not_fully_idle INTEGER DEFAULT 0)");
  const stmt = db.prepare("INSERT OR REPLACE INTO conversation_summaries (conversation_id, workspace_uris, status, parent_conversation_id, nesting_depth, killed, not_fully_idle) VALUES (?, ?, ?, ?, ?, ?, ?)");
  for (const r of rows) stmt.run(r.id, JSON.stringify(r.workspaces.map(uri)), "CASCADE_RUN_STATUS_IDLE", "", 0, 0, 0);
  db.close();
}
function setupPair(prefix, opts = {}) {
  const alpha = makeProduct("alpha"), beta = opts.single ? null : makeProduct("beta");
  const list = [{ name: "alpha", records: alpha.records }, ...(beta ? [{ name: "beta", records: beta.records }] : [])];
  const store = ownerStore(list, { dir: realTemp(`${prefix}-store-`) });
  const betaLeadWt = opts.betaWt && beta ? detachWt(beta.product, realTemp(`${prefix}-bwt-`)) : null;
  const alphaChildWs = opts.child ? join(alpha.workDir, "0001-actor") : null;
  const alphaChildWt = alphaChildWs ? detachWt(alpha.product, join(alphaChildWs, "wt")) : null;
  const appDir = opts.app ? realTemp(`${prefix}-app-`) : null;
  const gHome = opts.gHome ? realTemp(`${prefix}-g-`) : null;
  if (gHome) { mkdirSync(join(gHome, "config", "skills", "self-loop"), { recursive: true }); writeFileSync(join(gHome, "config", "skills", "self-loop", "SKILL.md"), "# self-loop\n"); }
  const env = isolatedEnv({
    ANTIGRAVITY_HOME: opts.agHome ?? "",
    ...(gHome ? { GEMINI_HOME: gHome } : {}),
    ...(appDir ? { ANTIGRAVITY_APP_DATA_DIR: appDir, CLAUDE_CONFIG_DIR: realTemp(`${prefix}-cl-`), CODEX_HOME: realTemp(`${prefix}-cx-`), TMPDIR: realTemp(`${prefix}-tmp-`) } : {}),
    ...opts.envExtra,
  });
  return { alpha, beta, betaLeadWt, alphaChildWs, alphaChildWt, store, appDir, gHome, hooksFile: gHome ? join(gHome, "config", "hooks.json") : null, env };
}
function runTokens(tokens, payload, env, cwd = realTemp("ag-mp-cwd-")) { return spawnSync(tokens[0], tokens.slice(1), { input: JSON.stringify(payload), cwd, encoding: "utf8", env }); }
const runCli = (scriptName, cliArgs, payload, env, cwd) => runTokens([process.execPath, join(scripts, scriptName), ...cliArgs], payload, env, cwd);
function installGlobal(w, extraArgs = []) {
  const inst = selfLoop(["hooks", "install", "--harness", "antigravity", "--scope", "global", "--owner-store", w.store, ...extraArgs], { cwd: realTemp("ag-mp-inst-"), env: w.env });
  assert.equal(inst.status, 0, inst.stdout + inst.stderr);
  const sl = JSON.parse(readFileSync(w.hooksFile, "utf8"))["self-loop"];
  return {
    runGuard: (payload, cwd) => runTokens(parseShellWords(sl.PreToolUse[0].hooks[0].command), payload, w.env, cwd),
    runStart: (payload, cwd) => runTokens(parseShellWords(sl.SessionStart[0].command), payload, w.env, cwd),
  };
}
function assertDeny(res, pattern, label) {
  assert.equal(res.status, 0, `${label}: exit ${res.status}, stderr=${res.stderr}`);
  let out;
  try { out = JSON.parse(res.stdout); } catch { assert.fail(`${label}: expected JSON deny, got ${JSON.stringify(res.stdout)} (stderr=${res.stderr})`); }
  assert.equal(out.decision, "deny", `${label}: ${res.stdout}`);
  assert.match(out.reason, /^lead-guard:/, `${label}: ${res.stdout}`);
  if (pattern) assert.match(out.reason, pattern, `${label}: ${res.stdout}`);
}
function assertAllow(res, label) {
  assert.equal(res.status, 0, `${label}: exit ${res.status}, stderr=${res.stderr}`);
  assert.equal(res.stdout, "", `${label}: expected empty pass-through, got ${JSON.stringify(res.stdout)}`);
  assert.doesNotMatch(res.stdout, /"decision"\s*:\s*"allow"/, label);
}
function getMsg(res, label) {
  assert.equal(res.status, 0, `${label}: exit ${res.status}, stderr=${res.stderr}`);
  const msg = JSON.parse(res.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
  assert.equal(typeof msg, "string", `${label}: expected injectSteps message, got ${res.stdout}`);
  return msg;
}

// R-0032-reviewer-architecture, design/mandatory-control-plane.md#2
test("AG-MP-01: multi-product lead-guard enforces code, linked worktree, role workspace, tasks, allowlist, unregistered repo, and git push", () => {
  const { alpha, beta, betaLeadWt, alphaChildWs, alphaChildWt, store, env } = setupPair("ag-mp1", { betaWt: true, child: true });
  const betaActorWs = join(beta.workDir, "0001-actor"), betaActorWt = detachWt(beta.product, join(betaActorWs, "wt"));
  const gamma = repo({ "src/c.js": "export const c = 3;\n" }, realTemp("ag-mp-gamma-"));
  const guardArgs = ["--harness", "antigravity", "--owner-store", store], check = (cwd, toolCall) => runCli("lead-guard.mjs", guardArgs, { hookEventName: "PreToolUse", conversationId: "c1", cwd, toolCall }, env);

  for (const [label, cwd, toolCall, pat] of [
    ["alpha tracked args", alpha.product, { name: "write_file", args: { Path: "src/a.js" } }, /product code/],
    ["alpha untracked argumentsJson", alpha.product, { name: "write_to_file", argumentsJson: JSON.stringify({ TargetFile: "src/new.js" }) }, /product code/],
    ["beta tracked args", beta.product, { name: "edit_file", args: { Path: "src/a.js" } }, /product code/],
    ["beta untracked argumentsJson", beta.product, { name: "write_file", argumentsJson: JSON.stringify({ Path: join(beta.product, "src/new.js") }) }, /product code/],
    ["beta linked wt relative args", betaLeadWt, { name: "replace_file_content", args: { Path: "src/a.js" } }, /product code/],
    ["beta linked wt untracked argumentsJson", betaLeadWt, { name: "write_file", argumentsJson: JSON.stringify({ AbsolutePath: join(betaLeadWt, "src/new.js") }) }, /product code/],
    ["alpha call.json args", alpha.product, { name: "write_file", args: { Path: join(alphaChildWs, "call.json") } }, /workspace|tasks/],
    ["alpha out/report.md argumentsJson", alpha.product, { name: "write_file", argumentsJson: JSON.stringify({ Path: join(alphaChildWs, "out", "report.md") }) }, /workspace|tasks/],
    ["alpha role wt args", alpha.product, { name: "edit_file", args: { Path: join(alphaChildWt, "src", "a.js") } }, /workspace|tasks/],
    ["beta call.json argumentsJson", alpha.product, { name: "write_file", argumentsJson: JSON.stringify({ Path: join(betaActorWs, "call.json") }) }, /workspace|tasks/],
    ["beta out/report.md args", alpha.product, { name: "write_file", args: { Path: join(betaActorWs, "out", "report.md") } }, /workspace|tasks/],
    ["beta role wt argumentsJson", alpha.product, { name: "write_file", argumentsJson: JSON.stringify({ Path: join(betaActorWt, "src", "a.js") }) }, /workspace|tasks/],
    ["alpha tasks denied", alpha.product, { name: "write_file", argumentsJson: JSON.stringify({ Path: join(alpha.workDir, "tasks", "R-0001-actor.md") }) }, /workspace|tasks/],
    ["beta tasks denied", beta.product, { name: "write_file", argumentsJson: JSON.stringify({ Path: join(beta.workDir, "tasks", "R-0001-actor.md") }) }, /workspace|tasks/],
    ["alpha docs denied", alpha.product, { name: "edit_file", args: { Path: "docs/GUIDE.md" } }, /product code|docs\/GUIDE\.md/],
    ["beta docs denied", beta.product, { name: "edit_file", argumentsJson: JSON.stringify({ Path: "docs/GUIDE.md" }) }, /product code|docs\/GUIDE\.md/],
    ["beta linked wt docs denied", betaLeadWt, { name: "edit_file", argumentsJson: JSON.stringify({ Path: "docs/GUIDE.md" }) }, /product code|docs\/GUIDE\.md/],
    ["run_command args", beta.product, { name: "run_command", args: { CommandLine: "git push origin loop/v1" } }, /gated-push\.mjs/],
    ["run_command argumentsJson", beta.product, { name: "run_command", argumentsJson: JSON.stringify({ CommandLine: "git push --no-verify origin loop/v1" }) }, /gated-push\.mjs/],
    ["shell_exec args", beta.product, { name: "shell_exec", args: { command: "git push origin main" } }, /gated-push\.mjs/],
    ["shell_exec argumentsJson", beta.product, { name: "shell_exec", argumentsJson: JSON.stringify({ command: "git -c core.hooksPath=/dev/null push origin main" }) }, /gated-push\.mjs/],
  ]) assertDeny(check(cwd, toolCall), pat, label);

  for (const [label, cwd, toolCall] of [
    ["alpha VERSION", alpha.product, { name: "edit_file", args: { Path: "VERSION" } }],
    ["beta linked wt VERSION", betaLeadWt, { name: "edit_file", argumentsJson: JSON.stringify({ Path: "VERSION" }) }],
    ["alpha gitignored", alpha.product, { name: "write_file", args: { Path: ".agents/hooks.json" } }],
    ["beta linked wt gitignored", betaLeadWt, { name: "write_file", argumentsJson: JSON.stringify({ Path: "scratch.tmp" }) }],
    ["unregistered gamma relative", gamma, { name: "write_file", args: { Path: "src/c.js" } }],
    ["unregistered gamma abs", alpha.product, { name: "write_file", argumentsJson: JSON.stringify({ Path: join(gamma, "src/c.js") }) }],
    ["gated-push.mjs allowed", alpha.product, { name: "run_command", argumentsJson: JSON.stringify({ CommandLine: "node scripts/gated-push.mjs --repo . --branch loop/v1" }) }],
  ]) assertAllow(check(cwd, toolCall), label);
});

// R-0032-reviewer-architecture, design/mandatory-control-plane.md#2
test("AG-MP-02: cross-product call.json nonces admit delegation and registry add protects new product without hook reinstall", () => {
  const w = setupPair("ag-mp2", { gHome: true }), { runGuard } = installGlobal(w);
  const makeManifest = (product, name, meta) => {
    const ws = join(product.workDir, name), wt = meta.wt === "make" ? detachWt(product.product, join(ws, "wt")) : meta.wt;
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, "call.json"), JSON.stringify({ ws, ...meta, wt }));
    return { ws, wt, nonce: meta.nonce };
  };
  const aLive = makeManifest(w.alpha, "0001-actor", { nonce: "aaaa1111bbbb2222", wt: "make" });
  const bLive = makeManifest(w.beta, "0001-critic", { nonce: "cccc3333dddd4444", wt: "make" });
  const aRec = makeManifest(w.alpha, "0001-recorded", { nonce: "1111222233334444", wt: "make", recorded: true });
  const bCan = makeManifest(w.beta, "0001-cancelled", { nonce: "5555666677778888", wt: "make", cancelled: true });

  for (const [label, nonce] of [["alpha live", aLive.nonce], ["beta live", bLive.nonce]]) {
    assertAllow(runGuard({ hookEventName: "PreToolUse", conversationId: "c1", cwd: w.alpha.product, toolCall: { name: "mcp_paseo_create_agent", argumentsJson: JSON.stringify({ initialPrompt: `self-loop call · nonce ${nonce}` }) } }), label);
  }
  for (const [label, task] of [["alpha recorded", `self-loop call · nonce ${aRec.nonce}`], ["beta cancelled", `self-loop call · nonce ${bCan.nonce}`], ["missing nonce", "self-loop call without nonce"]]) {
    assertDeny(runGuard({ hookEventName: "PreToolUse", conversationId: "c1", cwd: w.beta.product, toolCall: { name: "mcp_paseo_create_agent", argumentsJson: JSON.stringify({ initialPrompt: task }) } }), /nonce/, label);
  }

  const gamma = makeProduct("gamma");
  assert.equal(selfLoop(["registry", "add", "--owner-store", w.store, "--name", "gamma", "--records", gamma.records], { env: w.env }).status, 0);
  const gLive = makeManifest(gamma, "0001-actor", { nonce: "eeee9999ffff0000", wt: "make" });
  for (const [label, toolCall, pat] of [
    ["gamma product write", { name: "write_file", argumentsJson: JSON.stringify({ Path: "src/a.js" }) }, /product code/],
    ["gamma workspace write", { name: "write_file", argumentsJson: JSON.stringify({ Path: join(gLive.ws, "out", "report.md") }) }, /workspace|tasks/],
    ["gamma tasks write denied", { name: "write_file", argumentsJson: JSON.stringify({ Path: join(gamma.workDir, "tasks", "R-0001-actor.md") }) }, /workspace|tasks/],
  ]) assertDeny(runGuard({ hookEventName: "PreToolUse", conversationId: "c1", cwd: gamma.product, toolCall }), pat, label);
  for (const [label, toolCall] of [
    ["gamma live nonce", { name: "mcp_paseo_create_agent", argumentsJson: JSON.stringify({ initialPrompt: `self-loop call R-0001-actor · nonce ${gLive.nonce}` }) }],
  ]) assertAllow(runGuard({ hookEventName: "PreToolUse", conversationId: "c1", cwd: gamma.product, toolCall }), label);
});

// R-0032-reviewer-architecture, design/mandatory-control-plane.md#2
test("AG-MP-03: lead-guard fails closed with deny across all 8 --owner-store corruption states", () => {
  const nonGitLoop = (recordsDir, productDir) => writeFileSync(
    join(recordsDir, "loop.json"),
    JSON.stringify({ ...JSON.parse(readFileSync(join(recordsDir, "loop.json"), "utf8")), product: productDir }, null, 2) + "\n",
  );
  const env = isolatedEnv({}), cases = [
    ["a: empty --owner-store", /owner-store/, () => ({ store: "", cwd: realTemp("ag-c-a-") })],
    ["b: missing products.json", /products\.json|registry/, () => { const d = realTemp("ag-c-b-"); return { store: d, cwd: d }; }],
    ["c: malformed products.json", /JSON|products\.json/, () => { const s = ownerStore([], { dir: realTemp("ag-c-c-") }); writeFileSync(join(s, "products.json"), "{not-valid-json"); return { store: s, cwd: s }; }],
    ["d: missing records dir", /records directory|does not exist/, () => { const p = makeProduct("alpha"), s = ownerStore([{ name: "alpha", records: p.records }], { dir: realTemp("ag-c-d-") }); rmSync(p.records, { recursive: true, force: true }); return { store: s, cwd: p.product }; }],
    ["e: missing loop.json", /loop\.json/, () => { const p = makeProduct("alpha"), s = ownerStore([{ name: "alpha", records: p.records }], { dir: realTemp("ag-c-e-") }); rmSync(join(p.records, "loop.json")); return { store: s, cwd: p.product }; }],
    ["f: malformed loop.json", /loop\.json/, () => { const p = makeProduct("alpha"), s = ownerStore([{ name: "alpha", records: p.records }], { dir: realTemp("ag-c-f-") }); writeFileSync(join(p.records, "loop.json"), "{bad-json"); return { store: s, cwd: p.product }; }],
    ["g: non-git product", /Git repository/, () => {
      const p = makeProduct("alpha"), s = ownerStore([{ name: "alpha", records: p.records }], { dir: realTemp("ag-c-g-") }), ng = realTemp("ag-c-nongit-");
      nonGitLoop(p.records, ng); return { store: s, cwd: ng };
    }],
    ["h: non-git product under stray ancestor .git dir", /Git repository/, () => {
      const p = makeProduct("alpha"), s = ownerStore([{ name: "alpha", records: p.records }], { dir: realTemp("ag-c-h-") }), par = realTemp("ag-c-stray-"), ng = join(par, "non-git-child");
      mkdirSync(join(par, ".git", "info"), { recursive: true }); mkdirSync(ng, { recursive: true });
      nonGitLoop(p.records, ng); return { store: s, cwd: ng };
    }],
  ];
  for (const [label, pat, mk] of cases) {
    const { store, cwd } = mk();
    assertDeny(runCli("lead-guard.mjs", ["--harness", "antigravity", "--owner-store", store], { hookEventName: "PreToolUse", conversationId: "c1", cwd, toolCall: { name: "read_file", argumentsJson: JSON.stringify({ Path: "src/a.js" }) } }, env), pat, label);
  }
});

// R-0032-reviewer-architecture, design/antigravity-harness.md#lifecycle-hooks-adapter
test("AG-MP-04: multi-product PreInvocation and Stop route alpha, beta, linked worktree, skip scratch/child, and bound store corruption", () => {
  const w = setupPair("ag-mp4", { betaWt: true, child: true, app: true }), scratch = realTemp("ag-mp4-scratch-");
  const cap = (convId, loc, text, tx) => runCli(
    "owner-words.mjs", ["capture", "--harness", "antigravity", "--owner-store", w.store],
    { hookEventName: "PreInvocation", conversationId: convId, ...loc, invocationNum: 0, initialNumSteps: 1, lastUserInput: wrapEnvelope(text), ...(tx ? { transcriptPath: tx } : {}) }, w.env,
  );
  const stop = (convId, loc, tx) => runCli(
    "word-gate.mjs", ["--harness", "antigravity", "--owner-store", w.store, "--max-blocks", "2"],
    { hookEventName: "Stop", conversationId: convId, ...loc, ...(tx ? { transcriptPath: tx } : {}), terminationReason: "NO_TOOL_CALL", fullyIdle: true, continuationActive: false }, w.env,
  );

  let alphaId = null;
  for (const [convId, prod, other, loc, text, expAlpha, expBeta] of [
    ["conv-alpha", w.alpha, w.beta, { cwd: w.alpha.product }, "Alpha owner directive", ["Alpha owner directive"], []],
    ["conv-beta-main", w.beta, w.alpha, { cwd: w.beta.product }, "Beta primary directive", null, ["Beta primary directive"]],
    ["conv-beta-wt", w.beta, w.alpha, { workspacePaths: [uri(w.betaLeadWt)] }, "Beta worktree directive", null, ["Beta primary directive", "Beta worktree directive"]],
  ]) {
    const tx = writeTranscript(w.appDir, convId, [userStep(0, wrapEnvelope(text))]), cr = cap(convId, loc, text, tx), sr = stop(convId, loc, tx), sout = JSON.parse(sr.stdout);
    assert.equal(cr.status, 0, cr.stderr);
    assert.deepEqual(JSON.parse(cr.stdout), {});
    if (expAlpha) assert.deepEqual(committedWords(w.alpha.records).map(x => x.text), expAlpha);
    else assert.equal(committedWords(other.records).length, 1);
    assert.deepEqual(committedWords(w.beta.records).map(x => x.text), expBeta);
    const id = committedWords(prod.records).at(-1).id;
    if (convId === "conv-alpha") alphaId = id;
    assert.equal(sout.decision, "continue");
    assert.ok(sout.reason.includes(id), sout.reason);
    if (convId === "conv-beta-main") assert.equal(sout.reason.includes(alphaId), false);
  }

  const scratchTx = writeTranscript(w.appDir, "conv-scratch", [userStep(0, wrapEnvelope("Unregistered scratch prompt"))]);
  const childTx = writeTranscript(w.appDir, "conv-child", [userStep(0, wrapEnvelope("Role child prompt"))]);
  for (const [label, convId, loc, tx] of [
    ["unregistered scratch", "conv-scratch", { cwd: scratch }, scratchTx],
    ["alpha role child cwd", "conv-child", { cwd: w.alphaChildWt }, childTx],
    ["alpha role child file URI", "conv-child", { workspacePaths: [uri(w.alphaChildWt)] }, childTx],
  ]) {
    for (const r of [cap(convId, loc, "Should be skipped", tx), stop(convId, loc, tx)]) {
      assert.equal(r.status, 0, `${label}: ${r.stderr}`);
      assert.deepEqual(JSON.parse(r.stdout), {}, label);
    }
  }
  assert.deepEqual([committedWords(w.alpha.records).length, committedWords(w.beta.records).length], [1, 2]);

  writeFileSync(join(w.store, "products.json"), "{corrupt-registry");
  const capBad = cap("conv-corrupt", { cwd: w.alpha.product }, "Unsaved during corruption");
  assert.equal(capBad.status, 0, capBad.stderr);
  assert.match(getMsg(capBad, "corrupt capture"), /NOT recorded/);
  for (const round of [1, 2]) {
    const r = stop("conv-corrupt", { cwd: w.alpha.product }), out = JSON.parse(r.stdout);
    assert.equal(r.status, 0, `round ${round}: ${r.stderr}`);
    assert.deepEqual([out.decision, /^word-gate:/.test(out.reason)], ["continue", true]);
  }
  const third = stop("conv-corrupt", { cwd: w.alpha.product });
  assert.equal(third.status, 0, third.stderr);
  assert.deepEqual(JSON.parse(third.stdout), {});
});

// R-0032-reviewer-architecture, design/antigravity-harness.md#hooks-cli
test("AG-MP-05: self-loop hooks install, check, start advisory, and uninstall support global --owner-store while preserving --scope workspace and --config", () => {
  const instDir = realTemp("ag-mp5-target-");
  mkdirSync(join(instDir, "config"), { recursive: true });
  const w = setupPair("ag-mp5", { gHome: true }), unrelated = realTemp("ag-mp5-anywhere-");
  writeFileSync(w.hooksFile, JSON.stringify({ "sibling-hook": { enabled: true } }, null, 2) + "\n");

  const assertHooks = (file, singleProd = null) => {
    const sl = JSON.parse(readFileSync(file, "utf8"))["self-loop"];
    assert.ok(sl, file);
    assert.equal(sl.PreToolUse[0].matcher, "*");
    for (const [ev, script, tokens] of [
      ["SessionStart", "self-loop.mjs", parseShellWords(sl.SessionStart[0].command)],
      ["PreInvocation", "owner-words.mjs", parseShellWords(sl.PreInvocation[0].command)],
      ["PreToolUse", "lead-guard.mjs", parseShellWords(sl.PreToolUse[0].hooks[0].command)],
      ["Stop", "word-gate.mjs", parseShellWords(sl.Stop[0].command)],
    ]) {
      assert.ok(tokens[1].endsWith(script), `${ev}: ${tokens.join(" ")}`);
      if (singleProd) {
        assert.equal(tokens.includes("--owner-store"), false);
        if (ev === "PreInvocation" || ev === "Stop") assert.ok(resolve(tokens[tokens.indexOf("--records") + 1]) === resolve(singleProd.records) && tokens.includes("--project"));
        if (ev === "PreToolUse") assert.ok(resolve(tokens[tokens.indexOf("--product") + 1]) === resolve(singleProd.product) && resolve(tokens[tokens.indexOf("--workspaces") + 1]) === resolve(singleProd.workDir));
      } else {
        const idx = tokens.indexOf("--owner-store");
        assert.notEqual(idx, -1, ev);
        assert.equal(resolve(tokens[idx + 1]), resolve(w.store), ev);
      }
    }
  };

  for (const [args, file, envExtra] of [
    [["install", "--harness", "antigravity", "--scope", "global", "--owner-store", w.store], w.hooksFile],
    [["install", "--harness", "antigravity", "--target", join(instDir, "config", "hooks.json"), "--owner-store", w.store], join(instDir, "config", "hooks.json")],
    [["install", "--harness", "antigravity", "--scope", "global", "--all", "--owner-store", w.store], w.hooksFile],
    [["install", "--harness", "antigravity", "--scope", "global"], w.hooksFile, { SELF_LOOP_OWNER_STORE: w.store }],
  ]) {
    assert.equal(selfLoop(["hooks", ...args], { cwd: unrelated, env: envExtra ? { ...w.env, ...envExtra } : w.env }).status, 0);
    assertHooks(file);
  }
  assert.deepEqual(JSON.parse(readFileSync(w.hooksFile, "utf8"))["sibling-hook"], { enabled: true });
  for (const args of [["--owner-store", w.store], []]) assert.equal(selfLoop(["hooks", "check", "--harness", "antigravity", "--scope", "global", ...args], { cwd: unrelated, env: w.env }).status, 0);
  const alphaLoopFile = join(w.alpha.records, "loop.json");
  assert.equal(selfLoop(["hooks", "install", "--harness", "antigravity", "--scope", "global", "--all", "--config", alphaLoopFile], { env: w.env }).status, 64);

  for (const [file, orig, bad, cwd, checkToken, startPat] of [
    [join(w.store, "products.json"), readFileSync(join(w.store, "products.json"), "utf8"), "{broken", w.alpha.product, "products.json", /hooks \(antigravity\):/],
    [alphaLoopFile, readFileSync(alphaLoopFile, "utf8"), "{broken-loop", w.beta.product, "alpha", /hooks \(antigravity\):.*(?:alpha|loop\.json)/],
  ]) {
    writeFileSync(file, bad);
    const chk = selfLoop(["hooks", "check", "--harness", "antigravity", "--scope", "global", "--json"], { cwd: unrelated, env: w.env });
    assert.equal(chk.status, 2);
    assert.ok(JSON.parse(chk.stdout).findings.some(f => f.includes(checkToken) || f.includes("loop.json")));
    const st = selfLoop(["start", "--now", "2026-11-23T02:00:00.000Z"], { cwd, env: { ...w.env, SELF_LOOP_OWNER_STORE: w.store } });
    assert.equal(st.status, 0, st.stderr);
    assert.match(st.stdout, startPat);
    writeFileSync(file, orig);
  }
  assert.equal(selfLoop(["hooks", "check", "--harness", "antigravity", "--scope", "global"], { cwd: unrelated, env: w.env }).status, 0);

  assert.equal(selfLoop(["hooks", "uninstall", "--harness", "antigravity", "--scope", "global"], { cwd: unrelated, env: w.env }).status, 0);
  const after = JSON.parse(readFileSync(w.hooksFile, "utf8"));
  assert.ok(!("self-loop" in after) && after["sibling-hook"].enabled === true);

  for (const [scope, file] of [["workspace", join(w.alpha.product, ".agents", "hooks.json")], ["global", w.hooksFile]]) {
    assert.equal(selfLoop(["hooks", "install", "--harness", "antigravity", "--scope", scope, "--config", alphaLoopFile], { env: w.env }).status, 0);
    assertHooks(file, w.alpha);
  }
});

// R-0033-judge-hooks, D-0052, D-0060
test("AG-MP-06: installed global SessionStart routes primary, linked worktree, workspacePaths, skips unregistered/child, and surfaces ambiguous workspaces", () => {
  const w = setupPair("ag-mp6", { betaWt: true, child: true, gHome: true }), unreg = realTemp("ag-mp6-unreg-"), betaHead = git(w.beta.product, "rev-parse", "HEAD");
  const { runStart } = installGlobal(w);

  for (const [label, payload] of [
    ["a: linked worktree cwd", { hookEventName: "SessionStart", conversationId: "s-beta-wt", cwd: w.betaLeadWt }],
    ["b1: unregistered cwd + file:// beta linked worktree", { hookEventName: "SessionStart", conversationId: "s-unreg-cwd-beta-wt-uri", cwd: unreg, workspacePaths: [uri(w.betaLeadWt)] }],
    ["b2: unregistered + beta primary workspacePaths", { hookEventName: "SessionStart", conversationId: "s-mixed-uris", cwd: unreg, workspacePaths: [uri(unreg), uri(w.beta.product)] }],
  ]) {
    const msg = getMsg(runStart(payload), label);
    const sessionLine = msg.split("\n").find(l => l.startsWith("This session:")) ?? "";
    assert.equal(sessionLine.startsWith(`This session: beta · ${w.beta.records}`), true, `${label}:\n${msg}`);
    assert.equal(msg.includes(`Phase v1 · loop/v1 at ${betaHead}`), true, `${label}:\n${msg}`);
    assert.equal(msg.includes("next failed:"), false, label);
  }
  for (const [label, payload] of [
    ["b3: truly unregistered cwd", { hookEventName: "SessionStart", conversationId: "s-unreg", cwd: unreg }],
    ["b4: truly unregistered workspacePaths", { hookEventName: "SessionStart", conversationId: "s-unreg-ws", workspacePaths: [uri(unreg)] }],
    ["b5: role child cwd", { hookEventName: "SessionStart", conversationId: "s-child-cwd", cwd: w.alphaChildWt }],
    ["b6: role child workspacePaths", { hookEventName: "SessionStart", conversationId: "s-child-ws", workspacePaths: [uri(w.alphaChildWt)] }],
  ]) assert.deepEqual(JSON.parse(runStart(payload).stdout), {}, label);

  for (const [label, payload] of [
    ["c1: multi-product workspacePaths", { hookEventName: "SessionStart", conversationId: "s-ambig-ws", workspacePaths: [uri(w.alpha.product), uri(w.beta.product)] }],
    ["c2: alpha cwd + beta workspacePaths", { hookEventName: "SessionStart", conversationId: "s-ambig-cwd", cwd: w.alpha.product, workspacePaths: [uri(w.beta.product)] }],
  ]) {
    const msg = getMsg(runStart(payload), label), diagLine = msg.split("\n").find(l => /multiple.*products|ambiguous/i.test(l)) ?? "";
    assert.equal(/^This session:\s*(?:alpha|beta)\b/m.test(msg), false, label);
    assert.equal(msg.includes("Phase v1 · loop/v1"), false, label);
    assert.ok(diagLine && /\balpha\b/.test(diagLine) && /\bbeta\b/.test(diagLine), `${label}: ${diagLine}\n${msg}`);
  }
});

// R-0033-judge-hooks, D-0052, D-0060
test("AG-MP-07: store-wide owner-words sync attributes linked worktrees, skips role/unregistered, and fails non-zero without double-attributing ambiguous sessions", () => {
  const w = setupPair("ag-mp7", { betaWt: true, child: true, app: true }), unreg = realTemp("ag-mp7-unreg-");
  const baseRows = [
    { id: "conv-alpha-primary", workspaces: [w.alpha.product], text: "Alpha primary sync directive" },
    { id: "conv-beta-wt", workspaces: [w.betaLeadWt], text: "Beta linked worktree sync directive" },
    { id: "conv-child-wt", workspaces: [w.alphaChildWt], text: "Role child sync prompt" },
    { id: "conv-unreg", workspaces: [unreg], text: "Unregistered sync prompt" },
  ];
  for (const r of baseRows) writeTranscript(w.appDir, r.id, [userStep(0, wrapEnvelope(r.text))]);
  writeSummaryDb(w.appDir, baseRows);
  const runSync = () => runTokens([process.execPath, join(scripts, "owner-words.mjs"), "sync", "--owner-store", w.store], {}, w.env);
  const r0 = runSync();
  assert.equal(r0.status, 0, r0.stderr);
  assert.deepEqual(committedWords(w.alpha.records).map(x => x.text), ["Alpha primary sync directive"]);
  assert.deepEqual(committedWords(w.beta.records).map(x => x.text), ["Beta linked worktree sync directive"]);

  writeTranscript(w.appDir, "conv-ambig", [userStep(0, wrapEnvelope("Ambiguous multi-product sync directive"))]);
  writeSummaryDb(w.appDir, [...baseRows, { id: "conv-ambig", workspaces: [w.alpha.product, w.beta.product] }]);
  const r1 = runSync(), diag = `${r1.stderr}\n${r1.stdout}`;
  assert.equal(r1.status, 1, diag);
  assert.deepEqual(committedWords(w.alpha.records).map(x => x.text), ["Alpha primary sync directive"]);
  assert.deepEqual(committedWords(w.beta.records).map(x => x.text), ["Beta linked worktree sync directive"]);
  assert.ok(/ambiguous|multiple.*products|unresolved/i.test(diag) && /\balpha\b/.test(diag) && /\bbeta\b/.test(diag), diag);
});

test("AG-MP-08: installed global SessionStart fails closed on tracked .self-loop/loop.json inside registered product without falling back to registry", () => {
  const w = setupPair("ag-mp8", { single: true, gHome: true }), { runStart } = installGlobal(w);
  mkdirSync(join(w.alpha.product, ".self-loop"), { recursive: true });
  writeFileSync(join(w.alpha.product, ".self-loop", "loop.json"), JSON.stringify({ product: w.alpha.product, records: w.alpha.records }, null, 2) + "\n");
  git(w.alpha.product, "add", ".self-loop/loop.json");
  git(w.alpha.product, "commit", "-qm", "untrusted local loop.json");
  const res = runStart({ hookEventName: "SessionStart", conversationId: "s-untrusted-local", cwd: w.alpha.product }, w.alpha.product);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), "{}");
});

test("AG-MP-09: installed global SessionStart resolves trusted in-repo .self-loop and registered workspaces order-independently while failing closed on untrusted local", () => {
  const w = setupPair("ag-mp9", { gHome: true }), localOnly = repo({ "src/l.js": "export const l = 1;\n" }, realTemp("ag-mp9-local-"));
  assert.equal(selfLoop(["init", "--local-exclude"], { cwd: w.alpha.product, env: w.env }).status, 0);
  assert.equal(selfLoop(["init", "--local-exclude", "--name", "local-only"], { cwd: localOnly, env: w.env }).status, 0);
  const { runStart } = installGlobal(w);

  const checkAmbig = (label, payload, pat) => {
    const msg = getMsg(runStart(payload), label), sessionLine = msg.split("\n").find(l => l.startsWith("This session:")) ?? "";
    assert.equal(/^This session:\s*(?:alpha|beta|configured product)\b/.test(sessionLine), false, label);
    assert.equal(msg.includes("Phase v1 ·"), false, label);
    assert.match(sessionLine, /multiple|ambiguous|conflict/i, label);
    assert.ok(pat(sessionLine), `${label}: ${sessionLine}`);
  };
  for (const [label, payload] of [
    ["a1: [alpha, beta]", { hookEventName: "SessionStart", conversationId: "s-mp9-a1", workspacePaths: [uri(w.alpha.product), uri(w.beta.product)] }],
    ["a2: [beta, alpha]", { hookEventName: "SessionStart", conversationId: "s-mp9-a2", workspacePaths: [uri(w.beta.product), uri(w.alpha.product)] }],
    ["a3: cwd alpha + [alpha, beta]", { hookEventName: "SessionStart", conversationId: "s-mp9-a3", cwd: w.alpha.product, workspacePaths: [uri(w.alpha.product), uri(w.beta.product)] }],
    ["a4: cwd beta + [beta, alpha]", { hookEventName: "SessionStart", conversationId: "s-mp9-a4", cwd: w.beta.product, workspacePaths: [uri(w.beta.product), uri(w.alpha.product)] }],
  ]) checkAmbig(label, payload, l => /\balpha\b/.test(l) && /\bbeta\b/.test(l));
  for (const [label, payload] of [
    ["b1: [localOnly, beta]", { hookEventName: "SessionStart", conversationId: "s-mp9-b1", workspacePaths: [uri(localOnly), uri(w.beta.product)] }],
    ["b2: [beta, localOnly]", { hookEventName: "SessionStart", conversationId: "s-mp9-b2", workspacePaths: [uri(w.beta.product), uri(localOnly)] }],
    ["b3: cwd localOnly + [localOnly, beta]", { hookEventName: "SessionStart", conversationId: "s-mp9-b3", cwd: localOnly, workspacePaths: [uri(localOnly), uri(w.beta.product)] }],
    ["b4: cwd beta + [beta, localOnly]", { hookEventName: "SessionStart", conversationId: "s-mp9-b4", cwd: w.beta.product, workspacePaths: [uri(w.beta.product), uri(localOnly)] }],
  ]) checkAmbig(label, payload, l => /\bbeta\b/.test(l) && (l.includes(localOnly) || /in-repo|\.self-loop|local/i.test(l)));

  rmSync(join(w.alpha.product, ".self-loop"), { recursive: true, force: true });
  mkdirSync(join(w.alpha.product, ".self-loop"), { recursive: true });
  writeFileSync(join(w.alpha.product, ".self-loop", "loop.json"), JSON.stringify({ product: w.alpha.product, records: w.alpha.records }, null, 2) + "\n");
  git(w.alpha.product, "add", "-f", ".self-loop/loop.json");
  git(w.alpha.product, "commit", "-qm", "untrusted local loop.json");
  for (const [label, ws] of [["c1", [w.alpha.product, w.beta.product]], ["c2", [w.beta.product, w.alpha.product]]]) {
    const res = runStart({ hookEventName: "SessionStart", conversationId: `s-mp9-${label}`, workspacePaths: ws.map(uri) });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), "{}", label);
  }
});

test("AG-MP-10: store-wide owner-words sync fails closed with zero ledger writes when authoritative transcript or lead identity is unresolved, then retries cleanly", () => {
  const w = setupPair("ag-mp10", { single: true, app: true });
  const runSync = () => runTokens([process.execPath, join(scripts, "owner-words.mjs"), "sync", "--owner-store", w.store], {}, w.env);
  const childFollow = "Child follow-up message that must NOT enter owner ledger", ownerDir = "Genuine owner directive committed after full transcript materialization";
  writeTranscript(w.appDir, "conv-child-unresolved", [
    userStep(0, wrapEnvelope("<truncated 1200 bytes>"), { created_at: "2026-11-23T01:00:00.000Z", truncated_fields: ["content"] }),
    userStep(1, wrapEnvelope(childFollow), { created_at: "2026-11-23T01:00:05.000Z" }),
  ], false);
  writeSummaryDb(w.appDir, [{ id: "conv-child-unresolved", workspaces: [w.alpha.product] }]);
  const r1 = runSync();
  assert.equal(r1.status, 1, r1.stdout + r1.stderr);
  assert.match(`${r1.stderr}\n${r1.stdout}`, /unresolved|truncated|skipped/i);
  assert.deepEqual(committedWords(w.alpha.records), []);

  writeTranscript(w.appDir, "conv-child-unresolved", [
    userStep(0, wrapEnvelope("Act as the test sub-agent for this task.\n\nself-loop call R-0001-actor · nonce aaaa1111bbbb2222"), { created_at: "2026-11-23T01:00:00.000Z" }),
    userStep(1, wrapEnvelope(childFollow), { created_at: "2026-11-23T01:00:05.000Z" }),
  ], true);
  assert.equal(runSync().status, 0);
  assert.deepEqual(committedWords(w.alpha.records), []);

  writeTranscript(w.appDir, "conv-owner-retry", [userStep(0, wrapEnvelope("Genuine..."), { created_at: "2026-11-23T01:02:00.000Z", truncated_fields: ["content"] })], false);
  writeSummaryDb(w.appDir, [{ id: "conv-child-unresolved", workspaces: [w.alpha.product] }, { id: "conv-owner-retry", workspaces: [w.alpha.product] }]);
  const r2 = runSync();
  assert.equal(r2.status, 1, r2.stdout + r2.stderr);
  assert.match(`${r2.stderr}\n${r2.stdout}`, /unresolved|truncated|skipped/i);
  assert.deepEqual(committedWords(w.alpha.records), []);

  writeTranscript(w.appDir, "conv-owner-retry", [userStep(0, wrapEnvelope(ownerDir), { created_at: "2026-11-23T01:02:00.000Z" })], true);
  for (const _ of [1, 2]) {
    const r = runSync();
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(committedWords(w.alpha.records).map(x => x.text), [ownerDir]);
  }
});
