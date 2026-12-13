// F-0027, D-0071
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { auditAccess } from "../audit-access.mjs";
import { EXIT, recordCall } from "../call.mjs";
import { transcriptEvents } from "../lib/paseo-child.mjs";
import { isReadOnlyCommand } from "../lib/shell-read-audit.mjs";
import { git, setup, temp } from "./helpers.mjs";

const ws = temp(), wt = join(ws, "wt"), out = join(ws, "out"), other = temp();
for (const path of [wt, out, join(ws, "records")]) mkdirSync(path);
const file = join(wt, "notes.md");
writeFileSync(file, "hello");
symlinkSync(other, join(wt, "outside"));
symlinkSync(other, join(out, "outside"));
symlinkSync(join(other, "missing"), join(wt, "broken"));
const review = (command, cwd = ws) => isReadOnlyCommand(command, { ws, cwd });

test("read-only commands use the session or a successful absolute cd and check each Git directory", () => {
  for (const command of [
    "rg -n 'f(o|u).*' .", "rg --files -g '*.md'", "grep -rin 'foo' .", "sed -n '1,20p' notes.md",
    "nl -ba notes.md | sed -n '3,8p'", "cat -n notes.md", "head -n 4 notes.md", "wc -l notes.md",
    "ls -lah .", "find . -maxdepth 2 -type f -name '*.md' -print", "cat notes.md 2>/dev/null",
    "git show HEAD:notes.md", "git --no-pager log --oneline -n 4", "git diff --stat HEAD", "git ls-files",
  ]) assert.equal(review(`cd "${wt}" && ${command}`, other), true, command);
  for (const command of [
    `git -C ${wt} show HEAD`, "cat wt/*.md", "cat wt/{notes,second}.md", "head wt/notes.md; ls | wc -l", "rg 'x' wt || grep y wt/notes.md",
    `cat > ${out}/report.md <<'EOF'\n$HOME\n$(literal)\nEOF\n`,
    "cat wt/notes.md >> out/report.md", "cat 'wt/notes.md' | wc -l >out/count",
  ]) assert.equal(review(command), true, command);
});

test("reviewer expansions check the parent and each candidate independently of directory contents", () => {
  for (const pattern of [
    ".{.,out}", "{.,out}.", ".{.,.}", "{out,..}", ".*", ".?", "..*", ".*.", ".*?*", ".{.,b}*",
  ]) {
    assert.equal(review(`ls ${ws}/${pattern}`), false, pattern);
  }
  for (const pattern of ["{notes,outside}", "{missing,broken}", "{notes,out}*", "o{ut,ther}side"]) {
    assert.equal(review(`find wt/${pattern}`), false, pattern);
  }
});

test("ordinary brace names, hidden files and unmatched confined globs remain readable", () => {
  for (const pattern of [
    "{out,records}", ".{env,config}", "{.,out}", "{a,b}..", "..?*", ".??", ".*.md", ".git*", "out/*", "out/?.txt",
  ]) assert.equal(review(`ls records/${pattern}`), true, pattern);
  assert.equal(review("cat wt/{notes,missing}.md"), true);
  assert.equal(review("ls wt/{*.md,*.txt}"), true);
  assert.equal(review("ls records/*"), true);
  assert.equal(review("cat 'wt/.*'"), true);
});

test("every operand, redirect, argument mode, expansion and control operator is checked", () => {
  for (const command of [
    "cat ../secret", "cat wt/outside/secret", "cat wt/broken", "cat wt/out*", "cat ~/secret",
    'cat "$HOME/secret"', "cat ${HOME}/x", "cat $(pwd)", "cat `pwd`", "cat <(ls)", "cat {x,/etc/passwd}",
    "cat /etc/passwd", "cat wt/notes.md | cat /etc/passwd", "cat wt/notes.md &", "cat wt/notes.md\nls",
    "cd wt | cat notes.md", "cat 'oops", "sh -c 'ls'", "python3 -c 'pass'", "node -e '0'", "eval ls",
    "source wt/notes.md", "cat wt/notes.md >wt/notes.md", "cat wt/notes.md >out/outside/report.md",
    "cat wt/notes.md < /etc/passwd", "cat >out/report.md <<EOF\n$(ls)\nEOF", "cat <<'EOF'\nx\nEOF",
    "cat > out/report.md <<'EOF'\nx\nEOF\nls\nEOF", "pwd && tee out/report.md", "sed -i 's/a/b/' wt/notes.md",
    "sed -n '1p;w other' wt/notes.md", "sed -n '1e' wt/notes.md", "find . -delete", "find . -exec ls {} +",
    "find . -fprint log", "rg --pre cmd x .", "rg /tmp/*", "rg /tmp/x -e y", "grep -e foo /tmp/x", "rg -f /tmp/x .", "grep -R x .", "wc --files0-from=/tmp/x",
    `git -C ${other} log`, "git -C wt -C outside show", "git -C wt diff --output=file", "git -C wt checkout .",
    "git -C wt -c alias.show=x show", "ls; node run.js", "cat wt/notes.md || cat /etc/passwd",
  ]) assert.equal(review(command), false, command);
  for (const cwd of [other, null]) {
    assert.equal(review("cat notes.md", cwd), false);
    assert.equal(review(`cd ${wt} && cat notes.md`, cwd), true);
    assert.equal(review(`cd ${wt} || cat notes.md`, cwd), false);
  }
});

const item = (type, fields) => ({ id: "id", event: { type: "item.completed", item: { type, ...fields } } });
const command = (command, cwd) => item("command_execution", { command, cwd });
const change = (path, move_path) => item("file_change", { status: "completed", changes: [{ path, move_path }] });
test("reviewer audit never masks unmappable tools or outside writes with valid events", () => {
  const events = [command("cat wt/notes.md"), command("orca orchestration send --type worker_done --body 'ok'"),
    change("out/report.md"), change("out/a", "records/b"), change("out/outside/file"), command("cat notes.md", other),
    item("mcp_tool_call", {}), item("file_change", { changes: {} }), { id: "x", event: { type: "unparsed_tool_call" } }];
  const audit = auditAccess(ws, events, { shellReadAudit: true });
  assert.deepEqual(audit.violations.map(v => v.tool), ["file_change", "file_change", "command_execution", "mcp_tool_call", "file_change", "unparsed_tool_call"]);
  assert.equal(audit.violations[2].command, "cat notes.md");
});

const reviewer = { runner: "paseo", provider: "codex", confinement: "shell-read-audit" };
async function prepared(step = "reviewer-architecture") {
  const s = await setup({}, { agents: { reviewer } });
  const r = s.run("reviewer", { round: 2, step, prepare: true });
  assert.equal(r.code, EXIT.done, r.message);
  const { ws, wt, prompt } = r.prepared;
  assert.ok(prompt.includes(`cd ${ws}`));
  assert.doesNotMatch(prompt, /file tools only/i);
  writeFileSync(join(ws, "out/report.md"), "VERDICT: CONTINUE\n");
  const transcript = join(temp(), "review.jsonl");
  const record = (...items) => {
    const rows = [
      { type: "session_meta", payload: { id: "review", cwd: other } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: prompt }] } },
      ...items.map(item => ({ type: "event_msg", payload: { type: "item_completed", item } })),
      { type: "event_msg", payload: { type: "task_complete" } },
    ];
    writeFileSync(transcript, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    return recordCall(s.cfg, ws, { transcript });
  };
  return { ws, wt, record, records: s.cfg.records };
}

const exec = cmd => ({ type: "CommandExecution", command: ["/bin/sh", "-c", cmd] });
test("prepared Codex review records read-only evidence and output", async () => {
  const { ws, wt, record } = await prepared();
  const r = record(exec(`cd ${wt} && git log --oneline | head`), exec(`cd ${ws} && cat > out/report.md <<'END'\nok\nEND`),
    { type: "FileChange", status: "completed", changes: { [join(ws, "out/report.md")]: { type: "update" } } });
  assert.equal(r.code, EXIT.done, r.message);
});

test("failed reviews discard the transcript and all output before evidence ingestion", async () => {
  const { ws, record, records } = await prepared("reviewer-distill");
  const head = git(records, "rev-parse", "HEAD");
  const r = record(exec("cat notes.md"));
  assert.equal(r.code, EXIT.violation, r.message);
  assert.match(r.message, /cat notes.md/);
  assert.equal(record(exec(`cd ${ws} && ls`), { type: "UnknownTool" }).code, EXIT.violation);
  writeFileSync(join(ws, "records/INDEX.md"), "altered");
  assert.equal(record(exec(`cd ${ws} && ls`)).code, EXIT.violation);
  assert.equal(git(records, "rev-parse", "HEAD"), head);
});

test("reviewer integrity includes ignored bytes, staged changes and output identity", async () => {
  const { ws, wt, record } = await prepared();
  const path = join(wt, "src/a.js"), before = readFileSync(path);
  writeFileSync(path, "edited");
  assert.equal(record().code, EXIT.violation);
  git(wt, "add", "src/a.js");
  writeFileSync(path, before);
  assert.equal(record().code, EXIT.violation);
  git(wt, "restore", "--staged", "src/a.js");
  renameSync(join(ws, "out"), join(temp(), "original"));
  symlinkSync(out, join(ws, "out"));
  assert.equal(record().code, EXIT.violation);
});

test("plain Codex keeps its working directory and workspace-write sandbox", async t => {
  const bin = temp(), capture = join(bin, "args.json");
  writeFileSync(join(bin, "codex"), `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));
fs.writeFileSync("out/report.md", "VERDICT: CONTINUE");
console.log(JSON.stringify({type:"item.completed",item:{type:"command_execution",command:"cat task.md"}}));
`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = bin + ":" + path;
  t.after(() => { process.env.PATH = path; });
  const s = await setup({}, { agents: { reviewer: { runner: "codex", sandbox: "danger-full-access", confinement: reviewer.confinement } } });
  const r = s.run("reviewer", { round: 2, step: "reviewer-diagnosis" });
  assert.equal(r.code, EXIT.done, r.message);
  const { args, cwd } = JSON.parse(readFileSync(capture));
  assert.equal(args[args.indexOf("-C") + 1], r.ws);
  assert.equal(cwd, r.ws);
  assert.ok(args.includes('sandbox_mode="workspace-write"'));
});

test("Orca Codex requires an exact opt-in and retains the reviewer worker surface", async () => {
  const agent = { ...reviewer, runner: "orca", confinement: "other" };
  const s = await setup({}, { agents: { reviewer: agent } });
  const prepare = () => s.run("reviewer", { round: 2, step: "reviewer-diagnosis", prepare: true });
  assert.equal(prepare().code, EXIT.usage);
  agent.confinement = reviewer.confinement;
  const r = prepare();
  assert.equal(r.code, EXIT.done, r.message);
  assert.equal(r.prepared.launch.surface, "worker");
  assert.match(r.prepared.prompt, /Shell-read-audit/);
});

test("loss of a prepared worktree or task is an integrity violation", async () => {
  const { ws, wt, record } = await prepared();
  const moved = join(temp(), "moved");
  renameSync(wt, moved);
  assert.equal(record().code, EXIT.violation);
  renameSync(moved, wt);
  writeFileSync(join(ws, "task.md"), "replacement");
  assert.equal(record().code, EXIT.violation);
});

test("Codex adapters keep argv boundaries, command cwd, and unrecognized calls", () => {
  const file = join(temp(), "transcript.jsonl");
  const event = item => ({ type: "event_msg", payload: { type: "item_completed", item } });
  const rows = [
    event({ type: "CommandExecution", command: ["cat", "notes.md"], cwd: `file://${wt}` }),
    event({ type: "CommandExecution", command: ["cat", "/tmp/outside"], cwd: wt }),
    { type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "a", arguments: JSON.stringify({ cmd: "ls", workdir: other }) } },
    { type: "response_item", payload: { type: "function_call_output", call_id: "a", output: "ok" } },
    { type: "response_item", payload: { type: "custom_tool_call", name: "unknown_tool", call_id: "b" } },
    { type: "response_item", payload: { type: "custom_tool_call_output", call_id: "b", output: "ok" } },
  ];
  writeFileSync(file, rows.map(r => JSON.stringify(r)).join("\n") + "\n{");
  const { events } = transcriptEvents("test", { runner: "codex", file, shellReadAudit: true });
  const { violations } = auditAccess(ws, events, { shellReadAudit: true });
  assert.deepEqual(violations.map(v => v.tool), ["command_execution", "command_execution", "unknown_tool", "unparsed_tool_call"]);
});
