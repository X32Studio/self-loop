// F-0019, P-0021, P-0022, D-0016, D-0069
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { evaluateAntiRotRatchet } from "../scripts/lib/anti-rot-gate.mjs";
import { proseLines } from "../scripts/lib/comments.mjs";
import { activeForceLease, DEFAULT_TURN_TTL_MIN, FORCE_DIR_ENV, forceAuditPath, forceLeaseDir, forceLeasePath, MAX_TTL_MIN, mintForceLease } from "../scripts/lib/force-lease.mjs";
import { parseShellWords } from "../scripts/lib/hooks.mjs";
import { git, isolatedEnv, loopProduct, repo, scripts, selfLoop, temp } from "../scripts/test/helpers.mjs";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const REAL_GIT = (process.env.PATH ?? "").split(delimiter).map(d => join(d, "git")).find(p => existsSync(p)) ?? "git";
const LEAK_RE = new RegExp(["/Use" + "rs/", "/ho" + "me/", "\\bout" + "lit\\b", "\\bou" + "tis\\b", "\\bgpt-" + "6\\b", "\\bgemini-" + "4\\b"].join("|"), "i");
const realTemp = p => realpathSync(temp(p));

function setupWorld(t, forceSub = "custom-force-leases") {
  const dir = realTemp("fr-world-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { product, records } = loopProduct({ activity: "2026-11-29T00:00:00.000Z", dir });
  mkdirSync(join(product, ".git", "info"), { recursive: true });
  writeFileSync(join(product, ".git", "info", "exclude"), "/.agents/hooks.json\n");
  const workDir = join(dir, "work");
  const roleDir = join(workDir, "0059-actor-x");
  const wt = join(roleDir, "wt");
  mkdirSync(join(roleDir, "out"), { recursive: true });
  git(product, "worktree", "add", "-q", "--detach", wt);
  const forceDir = join(dir, forceSub);
  const env = isolatedEnv({ [FORCE_DIR_ENV]: forceDir, TMPDIR: join(records, ".git") });
  const run = (script, args, input, extraEnv = {}) => spawnSync(process.execPath, [join(scripts, script), ...args], {
    input: JSON.stringify(input), encoding: "utf8", env: { ...env, ...extraEnv },
  });
  const guardClaude = (payload, extraEnv = {}) => run("lead-guard.mjs", ["--product", product, "--workspaces", workDir], payload, extraEnv);
  const guardAg = (payload, extraEnv = {}) => run("lead-guard.mjs", ["--harness", "antigravity", "--product", product, "--workspaces", workDir], payload, extraEnv);
  const audit = () => existsSync(forceAuditPath(env)) ? readFileSync(forceAuditPath(env), "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
  return { dir, product, records, workDir, roleDir, wt, forceDir, env, run, guardClaude, guardAg, audit };
}

const claudeDeny = (res, re, msg) => {
  assert.equal(res.status, 0, `${msg}: ${res.stderr}`);
  assert.notEqual(res.stdout, "", `${msg}: expected deny JSON, got allow pass-through`);
  const out = JSON.parse(res.stdout);
  assert.equal(out?.hookSpecificOutput?.permissionDecision, "deny", msg);
  assert.match(out?.hookSpecificOutput?.permissionDecisionReason ?? "", re, msg);
};
const agDeny = (res, re, msg) => {
  assert.equal(res.status, 0, `${msg}: ${res.stderr}`);
  assert.notEqual(res.stdout, "", `${msg}: expected deny JSON, got allow pass-through`);
  const out = JSON.parse(res.stdout);
  assert.equal(out?.decision, "deny", msg);
  assert.match(out?.reason ?? "", re, msg);
};
const allow = (res, msg) => { assert.equal(res.status, 0, `${msg}: ${res.stderr}`); assert.equal(res.stdout, "", msg); };

function withGitSpy(t, fn) {
  const bin = realTemp("fr-git-spy-"), log = join(bin, "calls.log"), spy = join(bin, "git");
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(spy, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(REAL_GIT)} "$@"\n`);
  chmodSync(spy, 0o755);
  const orig = process.env.PATH ?? "";
  process.env.PATH = `${bin}${delimiter}${orig}`;
  try { return fn(() => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [])); }
  finally { process.env.PATH = orig; }
}

test("FR-01 [force-claude-lifecycle, ordered] (loss: false-verdict / stuck): Claude capture mints turn lease, audits allow-write, revokes on Stop and stale non-force prompt, ignores mid-sentence", t => {
  const s = setupWorld(t);
  const file = join(s.product, "src", "a.js");
  const edit = sid => s.guardClaude({ session_id: sid, tool_name: "Edit", cwd: s.product, tool_input: { file_path: file } });
  claudeDeny(edit("c-s1"), /product code/, "denied before /force");

  const mid = s.run("owner-words.mjs", ["capture", "--records", s.records, "--project", s.product], { session_id: "c-s1", cwd: s.product, prompt: "we should add a /force command" });
  assert.equal(mid.status, 0);
  assert.equal(activeForceLease("c-s1", { env: s.env }), null);
  claudeDeny(edit("c-s1"), /product code/, "mid-sentence /force must not mint");

  const cap = s.run("owner-words.mjs", ["capture", "--records", s.records, "--project", s.product], { session_id: "c-s1", cwd: s.product, prompt: "/force fix bug" });
  assert.equal(cap.status, 0);
  assert.match(cap.stdout, /force-lease: active \(turn,/);
  assert.equal(forceLeaseDir(s.env), s.forceDir);
  allow(edit("c-s1"), "allowed under active turn /force");
  assert.ok(s.audit().some(e => e.event === "allow-write" && e.sessionId === "c-s1" && e.path === "src/a.js"));

  assert.equal(s.run("word-gate.mjs", ["--records", s.records, "--project", s.product], { session_id: "c-s1", cwd: s.product }).status, 0);
  assert.equal(activeForceLease("c-s1", { env: s.env }), null);
  claudeDeny(edit("c-s1"), /product code/, "revoked on Stop");

  s.run("owner-words.mjs", ["capture", "--records", s.records, "--project", s.product], { session_id: "c-stale", cwd: s.product, prompt: "/force quick fix" });
  allow(edit("c-stale"), "stale turn lease active");
  s.run("owner-words.mjs", ["capture", "--records", s.records, "--project", s.product], { session_id: "c-stale", cwd: s.product, prompt: "now check status" });
  assert.equal(activeForceLease("c-stale", { env: s.env }), null);
  claudeDeny(edit("c-stale"), /product code/, "stale turn lease revoked on non-force prompt");
});

test("FR-02 [force-antigravity-lifecycle, ordered] (loss: false-verdict / stuck): installed Antigravity hooks mint turn lease, audit allow-write, preserve on mid-turn Stop, revoke on genuine Stop", t => {
  const s = setupWorld(t);
  const inst = selfLoop(["hooks", "install", "--harness", "antigravity", "--scope", "workspace", "--config", join(s.records, "loop.json")], { cwd: s.product, env: s.env });
  assert.equal(inst.status, 0, inst.stdout + inst.stderr);
  const hooks = JSON.parse(readFileSync(join(s.product, ".agents", "hooks.json"), "utf8"))["self-loop"];
  const runInstalled = (cmdStr, input) => {
    const argv = parseShellWords(cmdStr);
    return spawnSync(argv[0], argv.slice(1), { input: JSON.stringify(input), encoding: "utf8", env: s.env });
  };
  const file = join(s.product, "src", "a.js");
  const edit = () => runInstalled(hooks.PreToolUse[0].hooks[0].command, {
    hookEventName: "PreToolUse", conversationId: "ag-1", cwd: s.product, toolCall: { name: "edit_file", arguments: { Path: file } },
  });
  agDeny(edit(), /product code/, "denied before Antigravity /force");

  const cap = runInstalled(hooks.PreInvocation[0].command, {
    hookEventName: "PreInvocation", conversationId: "ag-1", workspacePaths: [s.product], invocationNum: 0,
    lastUserInput: "<USER_REQUEST>\n/force fix bug\n</USER_REQUEST>",
  });
  assert.equal(cap.status, 0);
  assert.match(JSON.parse(cap.stdout).injectSteps[0].systemMessage.systemMessage, /force-lease: active \(turn,/);
  allow(edit(), "allowed under Antigravity turn /force");
  assert.ok(s.audit().some(e => e.event === "allow-write" && e.harness === "antigravity" && e.path === "src/a.js"));

  runInstalled(hooks.Stop[0].command, { hookEventName: "Stop", conversationId: "ag-1", cwd: s.product, continuationActive: true, terminationReason: "TOOL_CALL" });
  allow(edit(), "survives mid-turn Stop");
  runInstalled(hooks.Stop[0].command, { hookEventName: "Stop", conversationId: "ag-1", cwd: s.product, fullyIdle: true, terminationReason: "NO_TOOL_CALL" });
  agDeny(edit(), /product code/, "revoked on genuine Antigravity Stop");
});

test("FR-03 [force-ttl-and-off, ordered] (loss: false-verdict / stuck): TTL survives Stop and non-force prompts, clamps to MAX_TTL_MIN, expires, and revokes on /force off", t => {
  const s = setupWorld(t);
  assert.equal(MAX_TTL_MIN, 60);
  assert.equal(DEFAULT_TURN_TTL_MIN, 15);
  const file = join(s.product, "src", "a.js");
  const edit = sid => s.guardClaude({ session_id: sid, tool_name: "Write", cwd: s.product, tool_input: { file_path: file } });

  s.run("owner-words.mjs", ["capture", "--records", s.records, "--project", s.product], { session_id: "ttl-1", cwd: s.product, prompt: "/force 999m big fix" });
  const lease = activeForceLease("ttl-1", { env: s.env });
  assert.equal(lease?.mode, "ttl");
  assert.equal(Date.parse(lease.expiresAt) - Date.parse(lease.mintedAt), MAX_TTL_MIN * 60_000);
  assert.equal(s.run("owner-words.mjs", ["capture", "--records", s.records, "--project", s.product], { session_id: "ttl-zero", cwd: s.product, prompt: "/force 0m bad" }).status, 0);
  assert.equal(activeForceLease("ttl-zero", { env: s.env }), null);

  s.run("word-gate.mjs", ["--records", s.records, "--project", s.product], { session_id: "ttl-1", cwd: s.product });
  s.run("owner-words.mjs", ["capture", "--records", s.records, "--project", s.product], { session_id: "ttl-1", cwd: s.product, prompt: "continue normally" });
  allow(edit("ttl-1"), "TTL lease survives Stop and non-force prompt");
  assert.equal(activeForceLease("ttl-1", { env: s.env, now: Date.parse(lease.expiresAt) + 1 }), null);

  mintForceLease({ sessionId: "ttl-off", harness: "claude", mode: "ttl", ttlMs: 15 * 60_000, promptText: "/force 15m", env: s.env });
  s.run("owner-words.mjs", ["capture", "--records", s.records, "--project", s.product], { session_id: "ttl-off", cwd: s.product, prompt: "/force off" });
  assert.equal(activeForceLease("ttl-off", { env: s.env }), null);
  claudeDeny(edit("ttl-off"), /product code/, "/force off revokes TTL lease");
});

test("FR-04 [force-security-redlines, ordered + fresh] (loss: false-verdict / wrong-result): anti-tampering, git push, workspaces, cross-session, Paseo/Ag child isolation hold under /force", t => {
  const s = setupWorld(t);
  const sid = "lead-sec";
  mintForceLease({ sessionId: sid, harness: "antigravity", mode: "ttl", ttlMs: 30 * 60_000, promptText: "/force 30m", env: s.env });
  const sym = join(s.dir, "dangling-lease-link.json");
  symlinkSync(join(s.forceDir, "forged.json"), sym);

  claudeDeny(s.guardClaude({ session_id: sid, tool_name: "Write", cwd: s.product, tool_input: { file_path: join(s.forceDir, "forged.json") } }), /protected force-lease directory/, "Write to forceDir denied");
  claudeDeny(s.guardClaude({ session_id: sid, tool_name: "Edit", cwd: s.product, tool_input: { file_path: sym } }), /protected force-lease directory/, "dangling symlink into forceDir denied");
  claudeDeny(s.guardClaude({ session_id: sid, tool_name: "Bash", tool_input: { command: "printenv SELF_LOOP_FORCE_DIR" } }), /protected force-lease storage/, "Bash touching SELF_LOOP_FORCE_DIR denied");
  agDeny(s.guardAg({ conversationId: sid, workspacePaths: [s.product], toolCall: { name: "run_command", arguments: { CommandLine: "ls ~/.self-loop/force-leases" } } }), /protected force-lease storage/, "Ag run_command touching force-leases denied");
  claudeDeny(s.guardClaude({ session_id: sid, tool_name: "Bash", tool_input: { command: "git push origin main" } }), /direct git push/, "git push still denied");

  for (const wsTarget of [join(s.wt, "src", "a.js"), join(s.roleDir, "call.json"), join(s.roleDir, "out", "report.md")]) {
    claudeDeny(s.guardClaude({ session_id: sid, tool_name: "Write", cwd: s.product, tool_input: { file_path: wsTarget } }), /inside workspace root/, `workspace write denied: ${wsTarget}`);
  }
  const prodFile = join(s.product, "src", "a.js");
  claudeDeny(s.guardClaude({ session_id: "other-session", tool_name: "Edit", cwd: s.product, tool_input: { file_path: prodFile } }), /product code/, "other session denied");
  agDeny(s.guardAg({ conversationId: sid, parentConversationId: "lead-parent", workspacePaths: [s.product], toolCall: { name: "edit_file", arguments: { Path: prodFile } } }), /product code/, "Paseo/Ag parentConversationId child denied");
  claudeDeny(s.guardClaude({ session_id: sid, agent_id: "sub-1", tool_name: "Edit", cwd: s.product, tool_input: { file_path: prodFile } }), /product code/, "Claude subagent denied");

  const childTx = join(s.dir, "ag-child-tx.jsonl");
  writeFileSync(join(s.roleDir, "call.json"), JSON.stringify({ nonce: "abcdef0123456789", role: "actor", ws: s.roleDir, wt: s.wt, recorded: false }));
  writeFileSync(childTx, JSON.stringify({ step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "self-loop call R-0059-actor · nonce abcdef0123456789" }) + "\n");
  agDeny(s.guardAg({ conversationId: sid, workspacePaths: [s.product], transcriptPath: childTx, toolCall: { name: "edit_file", arguments: { Path: prodFile } } }), /outside delegated child workspace scope/, "Ag confirmed-child denied");

  s.run("owner-words.mjs", ["capture", "--harness", "antigravity", "--records", s.records, "--project", s.product], {
    conversationId: "paseo-child", workspacePaths: [s.product], invocationNum: 0,
    lastUserInput: '<paseo-system version="1" kind="agent-message" source-agent-id="x">/force steal bypass</paseo-system>',
  });
  assert.equal(activeForceLease("paseo-child", { env: s.env }), null);
});

test("FR-05 [force-claude-child-isolation, fresh] (loss: false-verdict / stuck): Claude child transcript sharing session_id must not inherit Lead /force lease or revoke Lead turn lease", t => {
  const s = setupWorld(t);
  mintForceLease({ sessionId: "lead-s1", harness: "claude", mode: "turn", ttlMs: 15 * 60_000, promptText: "/force fix", env: s.env });
  const childTx = join(s.dir, "claude-child.jsonl");
  writeFileSync(childTx, JSON.stringify({
    type: "user", cwd: s.product, sessionId: "lead-s1",
    message: { role: "user", content: "Act as the actor sub-agent for this task.\n\nself-loop call R-0059-actor · nonce 1122334455667788" },
  }) + "\n");

  claudeDeny(s.guardClaude({
    session_id: "lead-s1", transcript_path: childTx, tool_name: "Edit", cwd: s.product, tool_input: { file_path: join(s.product, "src", "a.js") },
  }), /product code/, "Claude child transcript must not inherit Lead /force lease");

  const childStop = s.run("word-gate.mjs", ["--records", s.records, "--project", s.product], { session_id: "lead-s1", cwd: s.product, transcript_path: childTx });
  assert.equal(childStop.status, 0);
  assert.equal(activeForceLease("lead-s1", { env: s.env })?.mode, "turn", "Claude child Stop must not revoke Lead turn lease");
});

test("FR-06 [force-shell-obfuscation, fresh] (loss: false-verdict / wrong-result): shell quote-splitting and backslash-escaping targeting force-lease storage are hard-denied", t => {
  const s = setupWorld(t, "vault-dir");
  const leaf = forceLeasePath("lead-no-force", s.env).split("/").pop();
  const cmds = [
    `echo '{}' > ~/.self-loop/force'-'leases/${leaf}`,
    `echo '{}' > ~/.self-loop/force""-leases/${leaf}`,
    `echo '{}' > ~/.self-loop/force\\-leases/${leaf}`,
    `echo '{}' > ${join(s.dir, "vault'-'dir", leaf)}`,
  ];
  for (const cmd of cmds) {
    claudeDeny(s.guardClaude({ session_id: "lead-no-force", tool_name: "Bash", tool_input: { command: cmd } }), /protected force-lease storage/, `Bash obfuscation denied: ${cmd}`);
    agDeny(s.guardAg({ conversationId: "lead-no-force", workspacePaths: [s.product], toolCall: { name: "run_command", arguments: { CommandLine: cmd } } }), /protected force-lease storage/, `Ag obfuscation denied: ${cmd}`);
  }
});

test("FR-07 [antirot-ratchet-scale-and-convergence, ordered + fresh] (loss: wrong-result / false-verdict): ratchet passes at HEAD, catches 45-commit legacy rot in O(1) spawns, and blocks loop.mjs convergence until cleaned", t => {
  const headRes = evaluateAntiRotRatchet(REPO_ROOT, "HEAD", { cache: false });
  assert.equal(headRes.ok, true, JSON.stringify(headRes.violations));
  assert.deepEqual(headRes.counts, { commentBloat: 0, libSoftBreach: 0, hardcodedLiterals: 0, testRot: 0 });
  assert.deepEqual(headRes.violations, []);

  const dir = realTemp("fr-ratchet-scale-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { product, records } = loopProduct({ activity: "2026-11-29T00:00:00.000Z", dir });
  const env = isolatedEnv({ TMPDIR: join(records, ".git") });
  const bloat = Array.from({ length: 16 }, (_, i) => `// Legacy explanation line ${i + 1} explaining old implementation.`).join("\n") + "\nexport const legacy = 1;\n";
  const lib500 = Array.from({ length: 500 }, (_, i) => `export const l_${i} = ${i};`).join("\n") + "\n";
  const commitFiles = (files, msg) => {
    for (const [rel, body] of Object.entries(files)) { mkdirSync(dirname(join(product, rel)), { recursive: true }); writeFileSync(join(product, rel), body); }
    git(product, "add", "-A");
    git(product, "commit", "-qm", msg);
    return git(product, "rev-parse", "HEAD");
  };
  commitFiles({ "src/legacy.mjs": bloat, "scripts/lib/ceiling.mjs": lib500, "src/net.mjs": 'export const u = "http://localhost:8080";\n', "scripts/test/rot.test.mjs": 'import test from "node:test";\ntest.skip("x", () => {});\n' }, "legacy rot");
  for (let i = 1; i <= 44; i++) commitFiles({ [`docs/d-${i}.md`]: `${i}\n` }, `noise-${i}`);
  const dirtySha = git(product, "rev-parse", "HEAD");
  git(product, "branch", "-f", "loop/v1", dirtySha);

  const cfgPath = join(records, "loop.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  writeFileSync(cfgPath, JSON.stringify({ ...cfg, antiRotRatchet: { enabled: true, waivedLibs: ["./scripts/lib/ceiling.mjs"] } }, null, 2) + "\n");
  git(records, "add", "loop.json");
  git(records, "commit", "-qm", "enable antiRotRatchet");

  const t0 = Date.now();
  const evalSpy = withGitSpy(t, calls => {
    const r = evaluateAntiRotRatchet(product, dirtySha, { cache: false });
    const list = calls();
    assert.ok(list.filter(l => l.includes("ls-tree")).length <= 2);
    assert.equal(list.filter(l => /\blog\b/.test(l)).length, 0);
    return r;
  });
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(evalSpy.ok, false);
  assert.deepEqual(evalSpy.counts, { commentBloat: 1, libSoftBreach: 1, hardcodedLiterals: 1, testRot: 1 });
  assert.equal(evaluateAntiRotRatchet(product, dirtySha, { cache: false, waivedLibs: ["./scripts/lib/ceiling.mjs"] }).counts.libSoftBreach, 0);

  const blocked = spawnSync(process.execPath, [join(scripts, "loop.mjs"), "next", "--config", cfgPath], { encoding: "utf8", env });
  assert.equal(blocked.status, 0, blocked.stderr);
  assert.match(blocked.stdout, /Anti-rot ratchet \(blocking; 3 violation\(s\)\):/);
  assert.match(blocked.stdout, /anti-rot ratchet \(3\): comment-bloat src\/legacy\.mjs.*hardcoded-literal src\/net\.mjs.*test-rot scripts\/test\/rot\.test\.mjs/);

  const cleanSha = commitFiles({ "src/legacy.mjs": "// F-0019, P-0022\nexport const legacy = 1;\n", "scripts/lib/ceiling.mjs": "export const l = 1;\n", "src/net.mjs": "export const u = process.env.URL;\n", "scripts/test/rot.test.mjs": 'import test from "node:test";\ntest("ok", () => {});\n' }, "clean rot");
  git(product, "branch", "-f", "loop/v1", cleanSha);
  const cleared = spawnSync(process.execPath, [join(scripts, "loop.mjs"), "next", "--config", cfgPath], { encoding: "utf8", env });
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.doesNotMatch(cleared.stdout, /Anti-rot ratchet/);
  assert.doesNotMatch(cleared.stdout, /anti-rot ratchet \(\d+\):/);
});

test("FR-08 [standards-and-hygiene, ordered] (loss: wrong-result): docs/briefs reflect /force + anti-rot ratchet with 0 D-0069 leaks and 0 prose in new libs", () => {
  const read = rel => readFileSync(join(REPO_ROOT, rel), "utf8");
  const docs = new Map(["EXPERIENCE.md", "SKILL.md", "assets/brief-critic.md", "assets/brief-frame-reviewer.md", "README.md"].map(f => [f, read(f)]));
  for (let i = 1; i <= 13; i++) assert.ok(docs.get("EXPERIENCE.md").includes(`TB-${String(i).padStart(2, "0")}`), `missing TB-${i}`);
  assert.match(docs.get("SKILL.md"), /\/force[\s\S]*anti-rot-gate\.mjs/);
  assert.match(docs.get("assets/brief-critic.md"), /anti-rot-gate\.mjs[\s\S]*>= 40/);
  assert.match(docs.get("assets/brief-frame-reviewer.md"), /anti-rot-gate\.mjs/);
  assert.match(docs.get("README.md"), /anti-rot-gate\.mjs[\s\S]*force-lease\.mjs/);
  for (const [name, body] of docs) assert.doesNotMatch(body, LEAK_RE, `D-0069 leak in ${name}`);
  for (const rel of ["scripts/lib/force-lease.mjs", "scripts/lib/anti-rot-gate.mjs", "acceptance/force-and-ratchet.test.mjs"]) {
    assert.deepEqual(proseLines(rel, read(rel)), [], `prose comments in ${rel}`);
  }
});
