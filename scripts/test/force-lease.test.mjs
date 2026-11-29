// F-0019, P-0021, D-0016
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { refusal } from "../lead-guard.mjs";
import {
  activeForceLease,
  FORCE_DIR_ENV,
  forceAuditPath,
  forceLeasePath,
  isForceLeaseTarget,
  mintForceLease,
  parseForceDirective,
  revokeForceLease,
  shellTouchesForceLease,
} from "../lib/force-lease.mjs";
import { git, repo, scripts, temp } from "./helpers.mjs";

function fixture() {
  const product = repo({ "src/a.js": "export const a = 1;\n", "docs/README.md": "doc\n" });
  const records = repo({ "README.md": "records\n" });
  const workspaces = temp("force-work-");
  const roleDir = join(workspaces, "0059-actor-x");
  const wt = join(roleDir, "wt");
  mkdirSync(join(roleDir, "out"), { recursive: true });
  git(product, "worktree", "add", "-q", "--detach", wt);
  const forceDir = temp("force-leases-");
  const env = { ...process.env, [FORCE_DIR_ENV]: forceDir, T3CODE_THREAD_ID: "", TMPDIR: join(records, ".git") };
  const opts = { product, workspaces: [workspaces], allow: ["docs/", "AGENTS.md", "CLAUDE.md", "README.md"], env };
  return { product, records, workspaces, roleDir, wt, forceDir, env, opts };
}

const runHook = (script, args, input, env) =>
  spawnSync(process.execPath, [join(scripts, script), ...args], { input: JSON.stringify(input), encoding: "utf8", env });

const readAudit = env => {
  const p = forceAuditPath(env);
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l));
};

test("parseForceDirective handles turn, ttl, clamping, zero-rejection, off, and mid-sentence rejection", () => {
  assert.deepEqual(parseForceDirective("/force fix"), { action: "grant", mode: "turn", ttlMs: 15 * 60_000, reason: "fix" });
  assert.deepEqual(parseForceDirective("/force"), { action: "grant", mode: "turn", ttlMs: 15 * 60_000, reason: "" });
  assert.deepEqual(parseForceDirective("  /force   patch bug"), { action: "grant", mode: "turn", ttlMs: 15 * 60_000, reason: "patch bug" });
  assert.deepEqual(parseForceDirective("/force 15m hotfix"), { action: "grant", mode: "ttl", ttlMs: 15 * 60_000, reason: "hotfix" });
  assert.deepEqual(parseForceDirective("/force 999m"), { action: "grant", mode: "ttl", ttlMs: 60 * 60_000, reason: "" });
  assert.equal(parseForceDirective("/force 0m"), null);
  assert.equal(parseForceDirective("/force 0m fix"), null);
  assert.deepEqual(parseForceDirective("/force off"), { action: "revoke", reason: "" });
  assert.deepEqual(parseForceDirective("/force OFF done"), { action: "revoke", reason: "done" });
  assert.equal(parseForceDirective("we need a /force command"), null);
  assert.equal(parseForceDirective("/forceful edit"), null);
  assert.equal(parseForceDirective(""), null);
});

test("activeForceLease fails closed on corrupt, mismatched, wrong-version, and expired leases", () => {
  const { env } = fixture();
  const base = Date.parse("2026-11-29T00:00:00.000Z");
  assert.equal(activeForceLease("missing", { env, now: base }), null);
  const lease = mintForceLease({ sessionId: "s1", harness: "claude", mode: "turn", ttlMs: 60_000, promptText: "/force a", env, now: base });
  assert.equal(activeForceLease("s1", { env, now: base + 1000 })?.promptSha256, lease.promptSha256);
  assert.equal(activeForceLease("s1", { env, now: base + 60_000 }), null);
  assert.equal(existsSync(forceLeasePath("s1", env)), false);

  writeFileSync(forceLeasePath("corrupt", env), "{bad json");
  assert.equal(activeForceLease("corrupt", { env, now: base }), null);
  writeFileSync(forceLeasePath("badver", env), JSON.stringify({ ...lease, sessionId: "badver", version: 2 }));
  assert.equal(activeForceLease("badver", { env, now: base }), null);
  writeFileSync(forceLeasePath("wrongsid", env), JSON.stringify({ ...lease, sessionId: "other" }));
  assert.equal(activeForceLease("wrongsid", { env, now: base }), null);
});

test("Claude capture -> lead-guard allow + audit -> word-gate Stop revokes turn lease", () => {
  const s = fixture();
  const file = join(s.product, "src/a.js");
  const edit = () => refusal({ session_id: "claude-s1", tool_name: "Edit", cwd: s.product, tool_input: { file_path: file } }, s.opts);
  assert.match(edit(), /product code/);

  const cap = runHook("owner-words.mjs", ["capture", "--records", s.records, "--project", s.product],
    { session_id: "claude-s1", cwd: s.product, prompt: "/force fix typo" }, s.env);
  assert.equal(cap.status, 0, cap.stderr);
  assert.match(cap.stdout, /force-lease: active \(turn,/);
  assert.equal(edit(), null);

  const audit = readAudit(s.env);
  assert.ok(audit.some(e => e.event === "mint" && e.sessionId === "claude-s1" && e.mode === "turn"));
  assert.ok(audit.some(e => e.event === "allow-write" && e.sessionId === "claude-s1" && e.path === "src/a.js"));

  const stop = runHook("word-gate.mjs", ["--records", s.records, "--project", s.product],
    { session_id: "claude-s1", cwd: s.product }, s.env);
  assert.equal(stop.status, 0, stop.stderr);
  assert.equal(activeForceLease("claude-s1", { env: s.env }), null);
  assert.match(edit(), /product code/);
});

test("Antigravity capture (pending and confirmed) -> lead-guard allow -> Stop revokes only on genuine turn end", () => {
  const s = fixture();
  const file = join(s.product, "src/a.js");
  const convId = "ag-conv-1";
  const edit = () => refusal({
    conversationId: convId,
    workspacePaths: [s.product],
    toolCall: { name: "edit_file", arguments: { Path: file } },
  }, { ...s.opts, format: "antigravity" });
  assert.match(edit(), /product code/);

  const pendingCap = runHook("owner-words.mjs", ["capture", "--harness", "antigravity", "--records", s.records, "--project", s.product], {
    conversationId: convId,
    workspacePaths: [s.product],
    invocationNum: 0,
    lastUserInput: "/force pending edit",
  }, s.env);
  assert.equal(pendingCap.status, 0, pendingCap.stderr);
  const pendingInjected = JSON.parse(pendingCap.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
  assert.match(pendingInjected, /force-lease: active \(turn,/);
  assert.match(pendingInjected, /pending transcript confirmation/);
  assert.equal(edit(), null);

  const transcript = join(temp("ag-tr-"), "transcript.jsonl");
  writeFileSync(transcript, `${JSON.stringify({ step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>\n/force hotfix\n</USER_REQUEST>" })}\n`);
  const cap = runHook("owner-words.mjs", ["capture", "--harness", "antigravity", "--records", s.records, "--project", s.product], {
    conversationId: convId,
    workspacePaths: [s.product],
    invocationNum: 0,
    initialNumSteps: 1,
    transcriptPath: transcript,
    lastUserInput: "<USER_REQUEST>\n/force hotfix\n</USER_REQUEST>",
  }, s.env);
  assert.equal(cap.status, 0, cap.stderr);
  const injected = JSON.parse(cap.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
  assert.match(injected, /force-lease: active \(turn,/);
  assert.doesNotMatch(injected, /pending transcript confirmation/);
  assert.equal(edit(), null);
  assert.ok(readAudit(s.env).some(e => e.event === "allow-write" && e.harness === "antigravity" && e.path === "src/a.js"));

  const midStop = runHook("word-gate.mjs", ["--harness", "antigravity", "--records", s.records, "--project", s.product], {
    conversationId: convId, workspacePaths: [s.product], continuationActive: true, terminationReason: "TOOL_CALL",
  }, s.env);
  assert.equal(midStop.status, 0);
  assert.equal(edit(), null);

  const realStop = runHook("word-gate.mjs", ["--harness", "antigravity", "--records", s.records, "--project", s.product], {
    conversationId: convId, workspacePaths: [s.product], fullyIdle: true, terminationReason: "NO_TOOL_CALL",
  }, s.env);
  assert.equal(realStop.status, 0);
  assert.equal(activeForceLease(convId, { env: s.env }), null);
  assert.match(edit(), /product code/);
});

test("TTL mode survives Stop and non-force prompts, expires at expiresAt, and is revoked by /force off", () => {
  const s = fixture();
  const file = join(s.product, "src/a.js");
  const edit = () => refusal({ session_id: "ttl-s1", tool_name: "Edit", cwd: s.product, tool_input: { file_path: file } }, s.opts);

  const cap = runHook("owner-words.mjs", ["capture", "--records", s.records, "--project", s.product],
    { session_id: "ttl-s1", cwd: s.product, prompt: "/force 15m refactor" }, s.env);
  assert.equal(cap.status, 0);
  assert.match(cap.stdout, /force-lease: active \(ttl,/);
  const lease = activeForceLease("ttl-s1", { env: s.env });
  assert.equal(lease?.mode, "ttl");

  runHook("word-gate.mjs", ["--records", s.records, "--project", s.product], { session_id: "ttl-s1", cwd: s.product }, s.env);
  assert.equal(edit(), null);

  runHook("owner-words.mjs", ["capture", "--records", s.records, "--project", s.product],
    { session_id: "ttl-s1", cwd: s.product, prompt: "continue with the refactor" }, s.env);
  assert.equal(edit(), null);

  const expTs = Date.parse(lease.expiresAt);
  assert.equal(activeForceLease("ttl-s1", { env: s.env, now: expTs - 1 })?.mode, "ttl");
  const off = runHook("owner-words.mjs", ["capture", "--records", s.records, "--project", s.product],
    { session_id: "ttl-s1", cwd: s.product, prompt: "/force off" }, s.env);
  assert.match(off.stdout, /force-lease: revoked for session/);
  assert.match(edit(), /product code/);

  const t2 = mintForceLease({ sessionId: "ttl-exp", harness: "claude", mode: "ttl", ttlMs: 15 * 60_000, promptText: "/force 15m", env: s.env, now: 1_000_000 });
  assert.equal(activeForceLease("ttl-exp", { env: s.env, now: Date.parse(t2.expiresAt) }), null);
  assert.equal(revokeForceLease("ttl-exp", { env: s.env }).revoked, false);
});

test("stale turn lease from crashed turn is revoked on next non-force prompt", () => {
  const s = fixture();
  const file = join(s.product, "src/a.js");
  const edit = () => refusal({ session_id: "stale-s1", tool_name: "Edit", cwd: s.product, tool_input: { file_path: file } }, s.opts);

  runHook("owner-words.mjs", ["capture", "--records", s.records, "--project", s.product],
    { session_id: "stale-s1", cwd: s.product, prompt: "/force quick edit" }, s.env);
  assert.equal(edit(), null);

  runHook("owner-words.mjs", ["capture", "--records", s.records, "--project", s.product],
    { session_id: "stale-s1", cwd: s.product, prompt: "now review status normally" }, s.env);
  assert.equal(activeForceLease("stale-s1", { env: s.env }), null);
  assert.match(edit(), /product code/);
});

test("adversarial: anti-tampering, git push, role workspaces, cross-session, and child-session isolation hold under active /force", () => {
  const s = fixture();
  const sid = "lead-active";
  mintForceLease({ sessionId: sid, harness: "claude", mode: "ttl", ttlMs: 30 * 60_000, promptText: "/force 30m", env: s.env });
  const linkIntoForce = join(temp("symlink-"), "sneak.json");
  symlinkSync(join(s.forceDir, "forged.json"), linkIntoForce);

  assert.equal(isForceLeaseTarget(join(s.forceDir, "x.json"), s.env), true);
  assert.equal(isForceLeaseTarget(linkIntoForce, s.env), true);
  assert.match(refusal({ session_id: sid, tool_name: "Write", cwd: s.product, tool_input: { file_path: join(s.forceDir, "forged.json") } }, s.opts), /protected force-lease directory/);
  assert.match(refusal({ session_id: sid, tool_name: "Edit", cwd: s.product, tool_input: { file_path: linkIntoForce } }, s.opts), /protected force-lease directory/);

  assert.equal(shellTouchesForceLease("echo $SELF_LOOP_FORCE_DIR", s.env), true);
  for (const cmd of [
    `echo '{}' > "${join(s.forceDir, "forged.json")}"`,
    "rm -rf ~/.self-loop/force-leases",
    "printenv SELF_LOOP_FORCE_DIR",
  ]) {
    assert.match(refusal({ session_id: sid, tool_name: "Bash", tool_input: { command: cmd } }, s.opts), /protected force-lease storage/);
    assert.match(refusal({ conversationId: sid, workspacePaths: [s.product], toolCall: { name: "run_command", arguments: { CommandLine: cmd } } }, { ...s.opts, format: "antigravity" }), /protected force-lease storage/);
  }

  assert.match(refusal({ session_id: sid, tool_name: "Bash", tool_input: { command: "git push origin main" } }, s.opts), /direct git push/);

  for (const forbidden of [join(s.wt, "src/a.js"), join(s.roleDir, "call.json"), join(s.roleDir, "out/report.md")]) {
    assert.match(refusal({ session_id: sid, tool_name: "Write", cwd: s.product, tool_input: { file_path: forbidden } }, s.opts), /inside workspace root/);
  }

  const prodFile = join(s.product, "src/a.js");
  assert.match(refusal({ session_id: "other-session", tool_name: "Edit", cwd: s.product, tool_input: { file_path: prodFile } }, s.opts), /product code/);

  const childTranscript = join(temp("ag-child-"), "transcript.jsonl");
  const childNonce = "abcdef0123456789";
  writeFileSync(join(s.roleDir, "call.json"), JSON.stringify({ nonce: childNonce, role: "actor", ws: s.roleDir, wt: s.wt, recorded: false }));
  writeFileSync(childTranscript, `${JSON.stringify({ step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: `self-loop call R-0059-actor · nonce ${childNonce}` })}\n`);
  assert.match(refusal({
    conversationId: sid,
    workspacePaths: [s.product],
    transcriptPath: childTranscript,
    toolCall: { name: "edit_file", arguments: { Path: prodFile } },
  }, { ...s.opts, format: "antigravity" }), /outside delegated child workspace scope/);

  assert.match(refusal({
    conversationId: sid,
    parentConversationId: "lead-parent",
    workspacePaths: [s.product],
    toolCall: { name: "edit_file", arguments: { Path: prodFile } },
  }, { ...s.opts, format: "antigravity" }), /product code/);

  assert.match(refusal({
    session_id: sid,
    tool_name: "Edit",
    cwd: s.product,
    tool_input: { file_path: prodFile },
  }, { ...s.opts, env: { ...s.env, T3CODE_THREAD_ID: "delegated-task:child-1" } }), /product code/);

  const childCap = runHook("owner-words.mjs", ["capture", "--harness", "antigravity", "--records", s.records, "--project", s.product], {
    conversationId: "child-conv-no-mint",
    parentConversationId: sid,
    workspacePaths: [s.product],
    invocationNum: 0,
    lastUserInput: "/force bypass from child",
  }, s.env);
  assert.equal(childCap.status, 0);
  assert.equal(activeForceLease("child-conv-no-mint", { env: s.env }), null);
});

test("R59 hardening: shellTouchesForceLease blocks quote-splitting, backslash escapes, ANSI-C, and obfuscated env paths without false positives", () => {
  const s = fixture(), fakeHome = temp("force-home-"), vault = join(fakeHome, "vault-dir");
  const env = { ...s.env, HOME: fakeHome, [FORCE_DIR_ENV]: vault }, leaf = forceLeasePath("s-obf", env).split("/").pop();
  for (const cmd of [
    `echo '{}' > ~/.self-loop/force'-'leases/${leaf}`, `echo '{}' > ~/.self-loop/force""-leases/${leaf}`,
    `echo '{}' > ~/.self-loop/force\\-leases/${leaf}`, `echo '{}' > ~/.self-loop/force-\\\nleases/${leaf}`,
    `echo '{}' > ~/.self-loop/force$'\\x2d'leases/${leaf}`, `printenv "SELF_LOOP""_FORCE_DIR"`,
    `printenv SELF_LOOP\\_FORCE_DIR`, `echo '{}' > ${join(fakeHome, "vault'-'dir", leaf)}`,
    `echo '{}' > ${join(fakeHome, "vault\\-dir", leaf)}`, `echo '{}' > ~/vault'-'dir/${leaf}`, `echo '{}' > "$HOME/vault-dir/${leaf}"`,
  ]) assert.equal(shellTouchesForceLease(cmd, env), true, cmd);
  for (const safe of ["git status", 'echo "ok" > src/a.js', "echo $'\\Uffffffff'"]) assert.equal(shellTouchesForceLease(safe, env), false, safe);
});

test("R59 hardening: Claude child transcript and agent fields neither inherit /force nor revoke Lead turn lease", () => {
  const s = fixture(), prodFile = join(s.product, "src/a.js");
  mintForceLease({ sessionId: "lead-c1", harness: "claude", mode: "turn", ttlMs: 15 * 60_000, promptText: "/force fix", env: s.env });
  const childTx = join(temp("claude-child-"), "child.jsonl");
  writeFileSync(childTx, `${JSON.stringify({ type: "user", cwd: s.product, sessionId: "lead-c1", message: { role: "user", content: "Act as the actor sub-agent for this task.\n\nself-loop call R-0059-actor · nonce 1122334455667788" } })}\n`);
  for (const extra of [{ transcript_path: childTx }, { agent_id: "sub-1" }, { agent_transcript_path: childTx }]) {
    assert.match(refusal({ session_id: "lead-c1", tool_name: "Edit", cwd: s.product, tool_input: { file_path: prodFile }, ...extra }, s.opts), /product code/);
    assert.equal(runHook("word-gate.mjs", ["--records", s.records, "--project", s.product], { session_id: "lead-c1", cwd: s.product, ...extra }, s.env).status, 0);
    assert.equal(activeForceLease("lead-c1", { env: s.env })?.mode, "turn");
  }
  assert.equal(runHook("owner-words.mjs", ["capture", "--records", s.records, "--project", s.product], { session_id: "claude-child-mint", cwd: s.product, transcript_path: childTx, prompt: "/force steal" }, s.env).status, 0);
  assert.equal(activeForceLease("claude-child-mint", { env: s.env }), null);
});
