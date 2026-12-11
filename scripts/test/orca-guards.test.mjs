// F-0024, D-0060, R-0067-judge-frame-orca, design/orca-guards.md#5
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import test from "node:test";
import { auditAccess, FILE_TOOLS } from "../audit-access.mjs";
import { refusal } from "../lead-guard.mjs";
import { FORCE_DIR_ENV, mintForceLease } from "../lib/force-lease.mjs";
import { hasGitPush, isCallLaunchCommand, orcaShellScreen, shellCommandSegments } from "../lib/git-push-command.mjs";
import { childPrompt, settlePreparedManifest } from "../lib/paseo-child.mjs";
import { cleanWorkDir } from "../lib/work-hygiene.mjs";
import { git, repo, scripts, sha256, temp, writeJsonl } from "./helpers.mjs";

const PREAMBLE = "You are working inside Orca, a multi-agent IDE. You are a dispatched worker.\nTask ID: task_1\n=== TASK ===\n";
const ROLE_NAMES = { actor: "one", critic: "two", judge: "three", reviewer: "four" };
const denied = (reason, label) => assert.equal(typeof reason, "string", label);
const segments = command => shellCommandSegments(command).map(s => s.words.map(w => w.value));

function world() {
  const product = repo({ "src/a.js": "x\n", "docs/PRODUCT.md": "p\n" });
  const workDir = temp("orca-guard-work-"), app = temp("orca-guard-app-"), records = temp("orca-guard-records-");
  const prepare = (role, name = ROLE_NAMES[role]) => {
    const ws = join(workDir, `0068-${role}-${name}`), id = `R-0068-${role}-${name}`, nonce = sha256(id).slice(0, 16);
    mkdirSync(join(ws, "out"), { recursive: true });
    const wt = role === "reviewer" ? null : join(ws, "wt");
    if (wt) git(product, "worktree", "add", "-q", "--detach", wt);
    const prompt = childPrompt({ id, nonce, wt, ws, text: `Do the ${role} task.\n`, runner: "orca" });
    writeFileSync(join(ws, "call.json"), JSON.stringify({ version: 2, id, role, step: role, round: 68, ws, wt, nonce }));
    writeFileSync(join(ws, "child-prompt.md"), prompt);
    mkdirSync(join(workDir, ".prepared"), { recursive: true });
    writeFileSync(join(workDir, ".prepared", `${basename(ws)}.json`), JSON.stringify({ prompt: sha256(prompt) }));
    return { id, ws, wt, nonce, prompt, role };
  };
  const transcript = (name, text) => {
    const dir = join(app, "brain", name, ".system_generated", "logs");
    mkdirSync(dir, { recursive: true });
    const row = { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` };
    writeFileSync(join(dir, "transcript_full.jsonl"), `${JSON.stringify(row)}\n`);
    return { conversationId: name, transcriptPath: join(dir, "transcript_full.jsonl") };
  };
  const opts = { product, workspaces: [workDir], records, allow: ["docs/"], format: "antigravity" };
  const hook = (session, name, args, env = process.env) =>
    refusal({ hookEventName: "PreToolUse", cwd: product, ...session, toolCall: { name, argumentsJson: JSON.stringify(args) } }, { ...opts, env });
  const write = (session, target) => hook(session, "write_to_file", { TargetFile: target, CodeContent: "x\n" });
  const shell = (session, command, env) => hook(session, "run_command", { CommandLine: command }, env);
  return { product, workDir, records, prepare, transcript, write, shell, lead: { conversationId: "lead-session" } };
}

const bashEvents = commands => commands.map((command, i) => ({ id: "child", event: { type: "assistant", message: { content: [
  { type: "tool_use", id: `t${i}`, name: "Bash", input: { command } }] } } }));

test("shellCommandSegments splits simple commands across operators, quotes, escapes, comments, heredocs and redirections", () => {
  assert.deepEqual(segments("a b; c && d || e | f & g\nh"), [["a", "b"], ["c"], ["d"], ["e"], ["f"], ["g"], ["h"]]);
  assert.deepEqual(segments(`echo 'a b' "c $d" e\\ f`), [["echo", "a b", "c $d", "e f"]]);
  assert.deepEqual(segments("ls # orca agent launch\npwd"), [["ls"], ["pwd"]]);
  assert.deepEqual(segments("cat <<'EOF' > notes.md\norca agent launch\nEOF\nls"), [["cat"], ["ls"]]);
  assert.deepEqual(segments("A=1 env B=2 orca agent list 2>/dev/null"), [["A=1", "env", "B=2", "orca", "agent", "list"]]);
  const flags = command => shellCommandSegments(command).map(s => [s.opaque, s.broken]);
  assert.deepEqual(flags("echo $(x) y"), [[true, false], [true, false], [false, false]]);
  assert.deepEqual(flags("(cd a); b"), [[true, false], [true, false], [false, false]]);
  assert.deepEqual(flags("echo `x`"), [[true, false]]);
  assert.deepEqual(flags("cat <<< x"), [[true, false]]);
  assert.deepEqual(flags("echo ok; echo \"open"), [[false, false], [false, true]]);
  assert.deepEqual(shellCommandSegments(null), []);
  for (const cmd of ["git push", "cd x && git push origin main", "env A=1 git -C repo push"]) assert.equal(hasGitPush(cmd), true, cmd);
  for (const cmd of ["git push --help", "echo $(git push)", "(git push)", "echo 'git push'", "cat <<EOF\ngit push\nEOF"]) assert.equal(hasGitPush(cmd), false, cmd);
});

test("isCallLaunchCommand recognizes node call.mjs <config> launch however it is spelled", () => {
  const words = command => shellCommandSegments(command)[0].words;
  for (const cmd of ["node call.mjs cfg.json launch --ws /w", "node /skill/scripts/call.mjs '/r/loop.json' launch --ws /w",
    "FOO=1 node --no-warnings ../call.mjs cfg launch", "env -u X nodejs -r ./hook.cjs scripts/call.mjs cfg launch", "/opt/scripts/call.mjs cfg launch",
    "node -- call.mjs cfg launch --worktree current"]) assert.equal(isCallLaunchCommand(words(cmd)), true, cmd);
  for (const cmd of ["node call.mjs cfg record --ws /w", "node call.mjs cfg actor --task launch", "node -e 'x' call.mjs cfg launch",
    "cat call.mjs launch", "node launch.mjs cfg launch", "node call.mjs launch"]) assert.equal(isCallLaunchCommand(words(cmd)), false, cmd);
  assert.equal(isCallLaunchCommand(["node", "call.mjs", "cfg", "launch"]), true);
  assert.equal(isCallLaunchCommand(null), false);
});

test("orcaShellScreen finds spawns behind wrappers, the configured CLI name and sh -c, and screens what it cannot establish", () => {
  const env = { ORCA_CLI_COMMAND: "/opt/bin/orca-local" };
  const spawn = command => orcaShellScreen(command, { env }).spawn;
  assert.deepEqual(spawn("orca orchestration worker-start --environment local"), ["orca orchestration worker-start"]);
  for (const cmd of ["'orca' agent launch --agent x", "cd . && orca worktree create e --agent=x", "env MODE=1 orca-local agent launch",
    "bash -lc 'orca agent launch'", "nohup orca agent launch &", "$ORCA_CLI_COMMAND agent launch", "sh -c \"sh -c 'orca agent launch'\""])
    assert.equal(spawn(cmd).length, 1, cmd);
  for (const cmd of ["orca agent launch --help", "printf '%s' 'orca agent launch'", "orca worktree create e", "orca agent list",
    "cat <<'EOF'\norca agent launch\nEOF", "grep -rn 'orca agent launch' scripts"]) assert.deepEqual(spawn(cmd), [], cmd);
  assert.deepEqual(orcaShellScreen("orca orchestration send --type status", { env }).unknown, ["orca orchestration send"]);
  assert.equal(orcaShellScreen("bash -c 'node call.mjs c launch --ws w'", { env }).launch, true);
  assert.equal(orcaShellScreen(`echo "$(orca agent launch)"`, { env }).unscreened, true);
  assert.equal(orcaShellScreen(`echo "$(date)"`, { env }).unscreened, false);
});

test("ORCA-08 analogue: a verbatim Orca worker prompt grants role scope until cancel; judge and reviewer write only out/", () => {
  const w = world();
  const calls = Object.fromEntries(["actor", "critic", "judge", "reviewer"].map(role => [role, w.prepare(role)]));
  const session = role => w.transcript(`native-${role}`, (role === "reviewer" ? "" : PREAMBLE) + calls[role].prompt);
  for (const role of ["actor", "critic"]) {
    const s = session(role), { ws, wt } = calls[role];
    assert.equal(w.write(s, join(ws, "out", "report.md")), null, role);
    assert.equal(w.write(s, join(wt, "src", "a.js")), null, role);
    for (const target of [join(wt, ".git", "config"), join(ws, "call.json"), join(ws, "task.md"), join(w.product, "src", "a.js")]) denied(w.write(s, target), target);
  }
  for (const role of ["judge", "reviewer"]) {
    const s = session(role), { ws, wt } = calls[role];
    assert.equal(w.write(s, join(ws, "out", "design", "note.md")), null, role);
    for (const target of [join(ws, "call.json"), ...(wt ? [join(wt, "src", "a.js")] : [])]) denied(w.write(s, target), target);
  }
  const actor = session("actor");
  settlePreparedManifest(calls.actor.ws, { cancelled: true, cancelReason: "superseded" });
  denied(w.write(actor, join(calls.actor.ws, "out", "report.md")), "revoked on cancel");
  const wrapper = `node call.mjs ${w.records}/loop.json launch --ws ${calls.critic.ws}`;
  assert.deepEqual([w.shell(w.lead, wrapper), typeof w.shell(actor, wrapper)], [null, "string"], "a cancelled child stays a child");
});

test("ORCA-09 analogue: unknown, modified, quoted, doubled and unattested prompts grant no child writes", () => {
  const w = world();
  const actor = w.prepare("actor"), firstLine = actor.prompt.split("\n")[0], target = join(actor.ws, "out", "report.md");
  const other = actor.nonce === "0000000000000000" ? "1111111111111111" : "0000000000000000";
  const controls = { unknown: actor.prompt.replace(actor.nonce, other), modified: `${actor.prompt}\nChanged task body.`,
    quoted: `> ${actor.prompt}`, doubled: `${firstLine}\n${actor.prompt}`, mention: `Please check nonce ${actor.nonce} for me.` };
  for (const [name, text] of Object.entries(controls))
    denied(w.write(w.transcript(name, PREAMBLE + text), target), name);
  assert.equal(w.write(w.transcript("genuine", PREAMBLE + actor.prompt), target), null);
  writeFileSync(join(actor.ws, "child-prompt.md"), `${actor.prompt}Injected line.\n`);
  denied(w.write(w.transcript("tampered", PREAMBLE + `${actor.prompt}Injected line.\n`), target), "tampered");
});

test("ORCA-11 analogue: the lead is pointed at call.mjs launch with its config; reads, help, literals and the wrapper pass", () => {
  const w = world();
  const env = { ...process.env, ORCA_CLI_COMMAND: "/opt/bin/orca-local" };
  for (const cmd of ["orca orchestration worker-start --environment local", "'orca' agent launch --agent antigravity",
    "cd . && orca worktree create example --agent=antigravity", "env MODE=local orca-local agent launch --agent antigravity"]) {
    const reason = w.shell(w.lead, cmd, env);
    denied(reason, cmd);
    assert.ok(reason.includes(`${join(scripts, "call.mjs")} ${join(w.records, "loop.json")} launch --ws`), reason);
  }
  for (const cmd of ["orca agent show example --json", "orca agent read example", "orca agent wait example", "orca agent list --json",
    "orca orchestration worker-show --dispatch example", "orca agent launch --help", "orca agent list --filter 'launch'",
    "printf '%s' 'orca agent launch'", "node /skill/scripts/call.mjs /r/loop.json launch --ws /tmp/prepared"])
    assert.equal(w.shell(w.lead, cmd, env), null, cmd);
});

test("ORCA-12 analogue: hook and native audit agree on nested spawn, worker coordination and the zero-shell reviewer", () => {
  const w = world();
  const actor = w.prepare("actor"), reviewer = w.prepare("reviewer");
  const child = w.transcript("native-worker", PREAMBLE + actor.prompt), review = w.transcript("native-review", reviewer.prompt);
  const audit = (cmd, tools = null, roots = [actor.ws, actor.wt]) => auditAccess(roots, bashEvents([cmd]), { tools, cwd: roots.at(-1) });
  for (const [cmd, leadMay] of [["orca orchestration worker-start", false], ["orca agent launch", false], ["orca worktree create example --agent antigravity", false],
    [`node call.mjs ${w.records}/loop.json launch --ws ${actor.ws}`, true], ["bash -lc 'orca agent launch --agent x'", false]]) {
    assert.deepEqual([w.shell(w.lead, cmd) === null, typeof w.shell(child, cmd)], [leadMay, "string"], cmd);
    assert.deepEqual(audit(cmd).violations.map(v => v.path), ["(nested Orca delegation not allowed in role audit)"], cmd);
  }
  for (const cmd of ["orca agent list", "orca orchestration send --type worker_done", "orca orchestration send --type escalation",
    "orca orchestration ask --question 'Which file?'", "orca orchestration check --terminal fixture", "orca orchestration reply --id fixture",
    "orca orchestration task-update --note ready", `cd ${actor.wt} && node --test`]) {
    assert.equal(w.shell(child, cmd), null, cmd);
    assert.deepEqual(audit(cmd).violations, [], cmd);
    denied(w.shell(review, cmd), cmd);
    assert.ok(audit(cmd, FILE_TOOLS, [reviewer.ws]).violations.some(v => v.path === "(tool not allowed)"), cmd);
  }
  assert.equal(w.write(review, join(reviewer.ws, "out", "report.md")), null);
  assert.equal(w.shell(w.lead, "ls"), null, "a live reviewer does not confine the lead");
});

test("A7 legitimate lead and worker shell corpus: zero false kills in the hook and zero violations in the audit", () => {
  const w = world();
  const actor = w.prepare("actor"), child = w.transcript("native-worker", PREAMBLE + actor.prompt);
  const corpus = [
    "git status --short", "git log --oneline -5 --grep 'agent launch'", "git diff --stat HEAD~1", "node --test scripts/test",
    "rg -n 'orca agent launch' scripts", "grep -rn worker-start docs", "sed -n 1,40p scripts/lib/orca.mjs", "ls ~/.config/orca",
    "cat <<'EOF' > notes.md\norca agent launch --agent x\norca orchestration worker-start\nEOF",
    "git commit -m \"$(cat <<'EOF'\nDocument orca agent launch\nEOF\n)\"", "echo 'node call.mjs cfg launch'",
    "orca --version", "orca status --json", "command -v orca", "which orca", "orca worktree list", "orca worktree create scratch",
    "orca agent installed --json", "orca agent models --agent claude --json", "node -e \"console.log('orca agent launch')\"",
    "ORCA_CLI_COMMAND=orca node --test scripts/test/orca.test.mjs", "node scripts/call.mjs cfg record --ws /w",
    "node scripts/call.mjs cfg actor --round 1 --task launch.md --prepare", "printf '%s\\n' launch | node call.mjs",
    "gh pr view 12 --json body", "npm test -- --grep launch",
  ];
  for (const cmd of corpus) {
    assert.equal(w.shell(w.lead, cmd), null, `lead: ${cmd}`);
    assert.equal(w.shell(child, cmd), null, `worker: ${cmd}`);
    assert.deepEqual(auditAccess([actor.ws, actor.wt], bashEvents([cmd]), { tools: null, cwd: actor.wt }).violations, [], cmd);
  }
});

test("A5 lead-guard: an exact or explained paste of a settled call in another session is the owner's in both branches; the call's own session stays delegated", () => {
  const w = world(), reviewer = w.prepare("reviewer"), env = { ...process.env, [FORCE_DIR_ENV]: temp("orca-guard-force-") };
  writeFileSync(join(w.workDir, ".prepared", `${basename(reviewer.ws)}.json.session`), "conv-child");
  settlePreparedManifest(reviewer.ws, { recorded: true });
  cleanWorkDir(w.workDir, { apply: true });
  const opts = { product: w.product, workspaces: [w.workDir], records: w.records, allow: ["docs/"], env };
  const claude = (session, text) => ({ session_id: session, transcript_path: writeJsonl(join(temp("orca-guard-cl-"), `${session}.jsonl`),
    [{ type: "user", cwd: w.product, sessionId: session, message: { role: "user", content: text } }]) });
  const branches = {
    antigravity: (session, text) => ({ ...w.transcript(session, text), cwd: w.product }),
    claude: (session, text) => ({ ...claude(session, text), cwd: w.product }),
  };
  const ask = (format, input, tool, args) => refusal(format === "antigravity"
    ? { hookEventName: "PreToolUse", ...input, toolCall: { name: tool[0], argumentsJson: JSON.stringify(args[0]) } }
    : { hook_event_name: "PreToolUse", ...input, tool_name: tool[1], tool_input: args[1] }, { ...opts, format });
  const launch = `node call.mjs ${w.records}/loop.json launch --ws ${join(w.workDir, "next")}`, target = join(w.product, "src", "a.js");
  const outcome = (format, input) => {
    mintForceLease({ sessionId: format === "antigravity" ? input.conversationId : input.session_id, harness: format, mode: "ttl", ttlMs: 60_000, promptText: "/force", env });
    return [ask(format, input, ["run_command", "Bash"], [{ CommandLine: launch }, { command: launch }]) === null,
      ask(format, input, ["write_to_file", "Write"], [{ TargetFile: target, CodeContent: "y\n" }, { file_path: target, content: "y\n" }]) === null];
  };
  const placements = { exact: reviewer.prompt, explained: `Keep this older request as context.\n\n${reviewer.prompt}`, preamble: PREAMBLE + reviewer.prompt };
  for (const [format, make] of Object.entries(branches)) {
    for (const [label, text] of Object.entries(placements)) {
      assert.deepEqual(outcome(format, make("conv-child", text)), [false, false], `${format} child ${label}`);
      for (const session of ["conv-owner", "conv-revisit"]) assert.deepEqual(outcome(format, make(`${session}-${format}-${label}`, text)), [true, true], `${format} ${session} ${label}`);
    }
    const delegated = `Act as the critic sub-agent for this task.\n\n${reviewer.prompt}`;
    assert.deepEqual(outcome(format, make(`conv-owner-${format}-delegated`, delegated)), [false, false], `${format} delegated`);
  }
});
