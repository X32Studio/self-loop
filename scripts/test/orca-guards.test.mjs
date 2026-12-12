// F-0024, F-0025, P-0029, D-0060, R-0067-judge-frame-orca, design/orca-guards.md#5
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import test from "node:test";
import { auditAccess, FILE_TOOLS } from "../audit-access.mjs";
import { refusal } from "../lead-guard.mjs";
import { FORCE_DIR_ENV, mintForceLease } from "../lib/force-lease.mjs";
import { hasGitPush, isCallLaunchCommand, isPureOrcaCompleteCommand, orcaShellScreen, shellCommandSegments } from "../lib/git-push-command.mjs";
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
  const prepare = (role, name = ROLE_NAMES[role], runner = "orca", withWt = role !== "reviewer") => {
    const ws = join(workDir, `0068-${role}-${name}`), id = `R-0068-${role}-${name}`, nonce = sha256(id).slice(0, 16);
    mkdirSync(join(ws, "out"), { recursive: true });
    const wt = withWt ? join(ws, "wt") : null;
    if (wt) git(product, "worktree", "add", "-q", "--detach", wt);
    const prompt = childPrompt({ id, nonce, wt, ws, text: `Do the ${role} task.\n`, runner, role });
    writeFileSync(join(ws, "call.json"), JSON.stringify({ version: 2, id, role, step: role, round: 68, ws, wt, nonce, agent: { runner, provider: "antigravity" } }));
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
  const actor = w.prepare("actor"), reviewer = w.prepare("reviewer", "four", "paseo");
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

test("isPureOrcaCompleteCommand admits one bare coordination command and refuses chained, redirected, substituted, prefixed and planted forms", () => {
  const env = { ORCA_CLI_COMMAND: "/opt/orca/bin/orca" };
  for (const cmd of ["orca orchestration send --type worker_done --subject ok --body 'a; b > c'", "orca orchestration send --type=escalation --subject x",
    "orca orchestration ask --question 'why?'", "orca orchestration reply --id m --body ok", "orca orchestration task-update --note hi",
    "orca orchestration check --terminal t", "/usr/local/bin/orca orchestration check", "/opt/homebrew/bin/orca orchestration check",
    "/opt/orca/bin/orca orchestration check", "$ORCA_CLI_COMMAND orchestration check", "nohup orca orchestration check", "  orca orchestration check\n",
    "bash -lc 'orca orchestration check'", "/bin/sh -c \"bash -c 'orca orchestration check'\""]) assert.equal(isPureOrcaCompleteCommand(cmd, { env }), true, cmd);
  for (const cmd of [null, "", "   ", "orca orchestration check && ls", "orca orchestration check || ls", "orca orchestration check; ls", "orca orchestration check | cat",
    "orca orchestration check &", "orca orchestration check\nls", "orca orchestration check > out/x", "orca orchestration check 2>&1", "orca orchestration check < in",
    "orca orchestration check <<EOF\nx\nEOF", "orca orchestration check <<< x", "orca orchestration send --type worker_done --body \"$(id)\"",
    "orca orchestration send --type worker_done --body `id`", "${ORCA_CLI_COMMAND} orchestration check", "(orca orchestration check)", "{ orca orchestration check; }",
    "A=1 orca orchestration check", "env orca orchestration check", "command orca orchestration check", "exec orca orchestration check", "time -p orca orchestration check",
    "./orca orchestration check", "/ws/out/orca orchestration check", "/tmp/orca orchestration check", "/tmp/out/bash -lc 'orca orchestration check'",
    "bash -lc 'orca orchestration check' x", "bash -lc 'orca orchestration check; ls'", "bash script.sh", "bash -lc", "orca orchestration send --type status",
    "orca orchestration worker-start --spec-file x", "orca agent launch --agent x", "orca orchestration worker-read", "orca agent list", "orca --help", "ls",
    "sh -c \"sh -c \\\"sh -c 'sh -c orca'\\\"\""]) assert.equal(isPureOrcaCompleteCommand(cmd, { env }), false, String(cmd));
  assert.equal(isPureOrcaCompleteCommand("/opt/orca/bin/orca orchestration check", { env: {} }), false);
  assert.deepEqual(shellCommandSegments("a > b; c\nd &").map(s => [s.redirected, s.terminated]), [[true, true], [false, true], [false, true]]);
});

test("F-0025 lead-guard: a confirmed Orca reviewer runs only pure coordination commands; a Paseo reviewer stays zero-shell; write scope is unchanged", () => {
  const w = world(), orca = w.prepare("reviewer", "five"), paseo = w.prepare("reviewer", "six", "paseo");
  const review = w.transcript("native-orca-review", PREAMBLE + orca.prompt), legacy = w.transcript("native-paseo-review", paseo.prompt);
  for (const cmd of ["orca orchestration send --type worker_done --subject done --body 'See out/report.md.'", "orca orchestration check --terminal t",
    "bash -lc 'orca orchestration ask --question why'"]) {
    assert.equal(w.shell(review, cmd), null, cmd);
    denied(w.shell(legacy, cmd), cmd);
  }
  for (const cmd of ["ls", `cat ${orca.ws}/brief.md`, "orca orchestration check && ls", "orca orchestration check > x", "orca orchestration worker-start --spec-file x",
    "orca orchestration send --type worker_done --body \"$(id)\"", `${orca.ws}/out/orca orchestration check`, "env orca orchestration check"]) denied(w.shell(review, cmd), cmd);
  assert.equal(w.write(review, join(orca.ws, "out", "report.md")), null);
  denied(w.write(review, join(orca.ws, "brief.md")), "outside out/");
});

test("F-0025 lead-guard Claude PreToolUse: raw and Orca-pasted transcripts confine reviewers and writers like Antigravity", () => {
  const w = world(), orca = w.prepare("reviewer", "seven"), paseo = w.prepare("reviewer", "eight", "paseo"), actor = w.prepare("actor", "nine");
  const opts = { product: w.product, workspaces: [w.workDir], records: w.records, allow: ["docs/"], format: "claude" };
  const pasted = text => `Please carry out this task from my Orca coordinator by following the brief I pasted below. \n\n<pasted_content id="d2f6">\n${text}\n</pasted_content id="d2f6">\n`;
  const session = (name, text) => ({ session_id: name, cwd: w.product, transcript_path: writeJsonl(join(temp("orca-guard-claude-"), `${name}.jsonl`),
    [{ type: "user", cwd: w.product, sessionId: name, message: { role: "user", content: text } }]) });
  const hook = (s, tool_name, tool_input) => refusal({ hook_event_name: "PreToolUse", ...s, tool_name, tool_input }, opts);
  const write = (s, file_path) => hook(s, "Write", { file_path, content: "x\n" }), edit = (s, file_path) => hook(s, "Edit", { file_path, old_string: "x", new_string: "y" });
  const bash = (s, command) => hook(s, "Bash", { command });
  const done = "orca orchestration send --type worker_done --subject ok --body 'See out/report.md.'";
  const impure = ["ls", `cat ${orca.ws}/brief.md`, "git status", "orca orchestration worker-start --spec-file x", `${done} && ls`, `${done} > /tmp/x`,
    "orca orchestration send --type worker_done --body \"$(id)\"", `${orca.ws}/out/orca orchestration check`, `node call.mjs ${w.records}/loop.json launch --ws ${actor.ws}`];
  for (const [label, wrap] of [["raw", text => PREAMBLE + text], ["pasted", text => pasted(PREAMBLE + text)]]) {
    const review = session(`claude-orca-${label}`, wrap(orca.prompt)), legacy = session(`claude-paseo-${label}`, wrap(paseo.prompt));
    const writer = session(`claude-actor-${label}`, wrap(actor.prompt));
    for (const s of [review, legacy]) {
      assert.deepEqual([write(s, join(s === review ? orca.ws : paseo.ws, "out", "report.md")), edit(s, join(s === review ? orca.ws : paseo.ws, "out", "report.md"))], [null, null], label);
      for (const target of [join(orca.ws, "brief.md"), join(actor.wt, "src", "a.js"), join(w.records, "x.md"), join(w.product, "docs", "PRODUCT.md")]) denied(write(s, target), `${label} ${target}`);
    }
    for (const cmd of [done, "orca orchestration check --terminal t", "bash -lc 'orca orchestration ask --question why'"]) {
      assert.equal(bash(review, cmd), null, `${label} ${cmd}`);
      denied(bash(legacy, cmd), `${label} paseo ${cmd}`);
    }
    for (const cmd of impure) denied(bash(review, cmd), `${label} ${cmd}`);
    assert.deepEqual([write(writer, join(actor.ws, "out", "report.md")), edit(writer, join(actor.wt, "src", "a.js")), bash(writer, "node --test")], [null, null, null], label);
    for (const target of [join(actor.wt, ".git", "config"), join(actor.ws, "call.json"), join(w.product, "src", "a.js")]) denied(write(writer, target), `${label} ${target}`);
    for (const cmd of ["orca orchestration worker-start --spec-file x", `node call.mjs ${w.records}/loop.json launch --ws ${orca.ws}`]) denied(bash(writer, cmd), `${label} ${cmd}`);
  }
  const lead = session("claude-lead", "Review the plan.");
  assert.deepEqual([bash(lead, "ls"), write(lead, join(w.product, "docs", "PRODUCT.md"))], [null, null], "a live reviewer does not confine the Claude lead");
  denied(write(lead, join(orca.ws, "out", "report.md")), "the lead stays out of role workspaces");
});

test("F-0025 lead-guard reads: confirmed Claude and Antigravity reviewers read only their view and use no other tool; the lead is never confined", () => {
  const w = world(), arch = w.prepare("reviewer", "ten", "orca", true), home = temp("orca-guard-home-"), env = { ...process.env, HOME: home };
  const sibling = join(w.workDir, "0068-actor-one", "brief.md"), outside = [join(w.product, "src", "a.js"), sibling, join(home, "notes.md")];
  const pasted = text => `Please carry out this task from my Orca coordinator by following the brief I pasted below. \n\n<pasted_content id="a1b2">\n${text}\n</pasted_content id="a1b2">\n`;
  const claudeSession = (name, text) => ({ session_id: name, transcript_path: writeJsonl(join(temp("orca-guard-read-"), `${name}.jsonl`),
    [{ type: "user", cwd: w.product, sessionId: name, message: { role: "user", content: text } }]) });
  const claude = s => (tool_name, tool_input, cwd = arch.ws) => refusal({ hook_event_name: "PreToolUse", ...s, cwd, tool_name, tool_input },
    { product: w.product, workspaces: [w.workDir], records: w.records, allow: ["docs/"], format: "claude", env });
  const antigravity = s => (name, args, cwd = arch.ws) => refusal({ hookEventName: "PreToolUse", cwd, ...s, toolCall: { name, argumentsJson: JSON.stringify(args) } },
    { product: w.product, workspaces: [w.workDir], records: w.records, allow: ["docs/"], format: "antigravity", env });
  const self = `self-loop call ${arch.id} · nonce ${arch.nonce}`;
  const harnesses = {
    claude: { sessions: [claudeSession("read-raw", PREAMBLE + arch.prompt), claudeSession("read-pasted", pasted(PREAMBLE + arch.prompt))], hook: claude,
      reads: p => [["Read", { file_path: p }], ["Glob", { pattern: "**/*.md", path: p }], ["Grep", { pattern: "x", path: p }]],
      write: p => ["Write", { file_path: p, content: "x\n" }], other: [["WebFetch", { url: "https://example.invalid" }], ["WebSearch", { query: "x" }],
        ["mcp__foo__bar", {}], ["TodoWrite", { todos: [] }], ["Agent", { prompt: self }]] },
    antigravity: { sessions: [w.transcript("read-native", PREAMBLE + arch.prompt)], hook: antigravity,
      reads: p => [["view_file", { AbsolutePath: p }], ["list_dir", { DirectoryPath: p }], ["grep_search", { SearchPath: p, Query: "x" }], ["find_by_name", { SearchDirectory: p, Pattern: "*" }]],
      write: p => ["write_to_file", { TargetFile: p, CodeContent: "x\n" }], other: [["search_web", { query: "x" }], ["read_url_content", { Url: "https://example.invalid" }],
        ["send_message", { message: "x" }], ["browser_subagent", { Task: "x" }], ["invoke_subagent", { Prompt: self }], ["create_agent", { initialPrompt: self }]] },
  };
  for (const [label, h] of Object.entries(harnesses)) {
    for (const s of h.sessions) {
      const hook = h.hook(s);
      for (const p of [arch.ws, join(arch.ws, "records", "INDEX.md"), arch.wt, join(arch.wt, "src", "a.js")])
        for (const [tool, args] of h.reads(p)) assert.equal(hook(tool, args), null, `${label} ${tool} ${p}`);
      for (const p of [...outside, join(arch.ws, "..", "0068-actor-one")]) for (const [tool, args] of h.reads(p)) denied(hook(tool, args), `${label} ${tool} ${p}`);
      for (const [tool, args] of h.reads("~/notes.md")) denied(hook(tool, args), `${label} ${tool} ~/`);
      assert.equal(hook(...h.write(join(arch.ws, "out", "report.md"))), null, `${label} report`);
      denied(hook(...h.write(join(arch.wt, "src", "a.js"))), `${label} arch reviewer never writes its worktree`);
      for (const [tool, args] of h.other) denied(hook(tool, args), `${label} ${tool}`);
    }
  }
  const review = claude(harnesses.claude.sessions[0]);
  for (const [tool, args] of [["Glob", { pattern: "**/*" }], ["Grep", { pattern: "x" }]]) {
    assert.equal(review(tool, args), null, `${tool} omitted path inside the view`);
    denied(review(tool, args, w.product), `${tool} omitted path from the product checkout`);
    denied(review(tool, args, null), `${tool} omitted path without cwd`);
  }
  for (const pattern of [`${w.product}/**/*.js`, "~/**/*", "*/../../**/*", "../**/*"]) denied(review("Glob", { pattern }), pattern);
  assert.equal(review("Glob", { pattern: `${arch.wt}/src/*.js` }), null, "absolute pattern inside the view");
  mkdirSync(join(arch.ws, "notes-example,"), { recursive: true });
  writeFileSync(join(arch.ws, "notes-example,", "entry.md"), "x\n");
  const inView = ["notes-example,/*.{md,txt}", "src/{a,b}/*.{js,md}", "{foo,bar}/*.md", "{README,CHANGELOG,CONTRIBUTING,docs/{guide,reference,platform/{android,ios,desktop/{linux,macos,windows/{installer,portable,store}}}}}.md", "{README,CHANGELOG,CONTRIBUTING,docs/guide,docs/reference,docs/platform/android,docs/platform/ios,docs/platform/desktop/linux,docs/platform/desktop/macos,docs/platform/desktop/windows/installer,docs/platform/desktop/windows/portable,docs/platform/desktop/windows/store}.md", `{${arch.wt}/src,${arch.ws}/records}/*.md`, `${"{a,b}/".repeat(8)}*`, "\\{/etc,/tmp}/*"];
  const outsideView = ["/*", "/**/*.md", "{/etc,/tmp}/*", "{a,/etc}/*", "{~,/tmp}/*", "{a,~}/*", "{{a,/etc},b}/*", "{,a}/*.md", "a/{b,../c}/*", ".{.,x}/*", "*/\\.\\./**/*",
    "\\.\\./\\.\\./*", `${"{a,b}".repeat(9)}/*`, `{${"{".repeat(1100)}a${"}".repeat(1100)},b}/*`, `{${arch.ws}/x,${w.product}/src}/*.js`];
  for (const s of harnesses.claude.sessions) {
    for (const pattern of inView) {
      assert.equal(claude(s)("Glob", { pattern }), null, `omitted-path in-view Glob ${pattern}`);
      assert.equal(claude(s)("Glob", { path: arch.ws, pattern }), null, `explicit-path in-view Glob ${pattern}`);
    }
    for (const pattern of outsideView) {
      denied(claude(s)("Glob", { pattern }), `omitted-path Glob ${pattern}`);
      denied(claude(s)("Glob", { path: arch.ws, pattern }), `explicit-path Glob ${pattern}`);
    }
    for (const pattern of [`${arch.wt}/src/*.js`, `${relative(w.product, arch.ws)}/*.md`, "notes-example,/*.{md,txt}"])
      denied(claude(s)("Glob", { path: w.product, pattern }), `explicit outside Glob path with pattern ${pattern}`);
    denied(claude(s)("Glob", { path: arch.ws, pattern: `${w.product}/**/*.js` }), "explicit in-view Glob path with outside absolute pattern");
    assert.equal(claude(s)("Glob", { path: arch.ws, pattern: `${arch.wt}/src/*.js` }), null, "explicit in-view Glob path with in-view absolute pattern");
  }
  const lead = claude(claudeSession("read-lead", "Review the plan."));
  for (const p of outside) assert.equal(lead("Read", { file_path: p }, w.product), null, `lead ${p}`);
  assert.deepEqual([lead("WebFetch", { url: "https://example.invalid" }, w.product), lead("Grep", { pattern: "x" }, w.product)], [null, null]);
  assert.equal(antigravity(w.lead)("view_file", { AbsolutePath: outside[0] }, w.product), null, "antigravity lead");
});

test("childPrompt picks confined phrasing by role, so the architecture reviewer with a read-only worktree is confined too", () => {
  const base = { id: "R-0001-reviewer-architecture", nonce: "0123456789abcdef", ws: "/w", text: "T\n" };
  const scopeLine = prompt => prompt.split("\n")[4], arch = childPrompt({ ...base, wt: "/w/wt", role: "reviewer" }), plain = childPrompt({ ...base, wt: null, role: "reviewer" });
  assert.deepEqual([scopeLine(arch).slice(0, 24), scopeLine(arch).includes("/w/wt")], [scopeLine(plain).slice(0, 24), true]);
  assert.notEqual(scopeLine(arch), scopeLine(childPrompt({ ...base, wt: "/w/wt", role: "actor" })));
  const orcaLine = scopeLine(childPrompt({ ...base, wt: null, role: "reviewer", runner: "orca" }));
  assert.deepEqual([orcaLine.slice(0, 24) === scopeLine(plain).slice(0, 24), orcaLine === scopeLine(plain)], [true, false]);
  assert.equal(childPrompt({ ...base, wt: null, role: "reviewer" }), childPrompt({ ...base, wt: null }));
  assert.equal(childPrompt({ ...base, wt: "/w/wt", role: "actor" }), childPrompt({ ...base, wt: "/w/wt" }));
});
