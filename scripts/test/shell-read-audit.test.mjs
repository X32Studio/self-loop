// F-0027, D-0071
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { auditAccess } from "../audit-access.mjs";
import { EXIT, recordCall } from "../call.mjs";
import { transcriptEvents } from "../lib/paseo-child.mjs";
import { isReadOnlyCommand } from "../lib/shell-read-audit.mjs";
import { git, setup, temp, writeJsonl } from "./helpers.mjs";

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
      ...items.map(item => item.payload ? item : finished(item)),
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
    { type: "world_state", payload: { full: true } },
    { type: "token_usage_record", payload: { total: 1 } },
    { type: "response_item", payload: { type: "additional_tools", role: "developer", tools: [] } },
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

const response = payload => ({ type: "response_item", payload });
const finished = item => ({ type: "event_msg", payload: { type: "item_completed", item } });
const envelope = (input, items = [], call_id = "outer") => [
  response({ type: "custom_tool_call", name: "exec", call_id, input }),
  ...items.map(finished),
  response({ type: "custom_tool_call_output", call_id, output: "ok" }),
];
const shell = (cmd, workdir) => `await tools.exec_command(${JSON.stringify({ cmd, workdir })})`;
const runItem = (cmd, id, cwd) => ({ ...exec(cmd), id, cwd });
function reviewRows(...rows) {
  const file = writeJsonl(join(temp(), "audit.jsonl"), [{ type: "session_meta", payload: { cwd: ws } }, ...rows]);
  const { events, cwd } = transcriptEvents("review", { runner: "codex", file, shellReadAudit: true });
  return auditAccess(ws, events, { cwd, shellReadAudit: true });
}

test("exec requires independent evidence for each action, including writes, before record", async () => {
  const { ws, record } = await prepared();
  const path = join(ws, "out/report.md");
  const input = "const c = await tools.exec_command({cmd: 'ls', workdir:" + JSON.stringify(ws) +
    ", max_output_tokens:1000}); text(c.output); text(await tools.apply_patch(`*** Begin Patch\n*** Add File: " + path + "\n+ok\n*** End Patch\n`))";
  const ls = runItem("ls", "cmd", `file://${ws}`);
  const patch = { type: "FileChange", id: "patch", status: "completed", changes: { [path]: { type: "add" } } };
  for (const items of [[], [ls], [patch], [ls, { ...patch, changes: [{ path: path + ".other" }] }]]) {
    const r = record(...envelope(input, items));
    assert.equal(r.code, EXIT.violation, r.message);
  }
  const r = record(...envelope(input, [ls, patch]));
  assert.equal(r.code, EXIT.done, r.message);
});

test("one-to-one command matching checks directory, identity, multiplicity and envelope boundaries", () => {
  const ls = runItem("ls", "first", ws), pwd = runItem("pwd", "second", wt);
  const pair = shell("ls") + "; " + shell("pwd", wt);
  const twice = shell("ls") + "; " + shell("ls");
  for (const rows of [
    envelope('await tools.web_search({q:"x"})'),
    envelope(shell("cat ../private")), envelope(shell("ls > task.md")),
    envelope(pair, [ls]), envelope(pair, [ls, { ...pwd, cwd: ws }]),
    envelope(pair, [ls, runItem("ls", "second", wt)]), envelope(pair, [ls, { ...pwd, id: ls.id }]),
    envelope(twice, [ls]), envelope(twice, [ls, ls]), envelope(shell("ls"), [ls, pwd]),
    envelope(shell("cat ../private"), [{ ...ls, call_id: "outer" }]),
    [...envelope(shell("ls"), [ls]), ...envelope(shell("ls"), [], "again")],
    [...envelope(shell("ls")), ...envelope(shell("ls"), [ls], "again")],
    [...envelope(shell("ls"), [ls]), ...envelope(shell("ls"), [ls], "again")],
    envelope(shell("cat ../private"), [runItem("cat ../private", "read")]),
  ]) assert.ok(reviewRows(...rows).violations.length, JSON.stringify(rows));
  for (const rows of [
    envelope(pair, [ls, pwd]),
    envelope(twice, [ls, { ...ls, id: "second" }]),
    envelope("text((await tools.exec_command({cmd:`ls`})).output)", [ls]),
    envelope("text(await Promise.all([" + pair.replace("; ", ", ") + "]))", [ls, pwd]),
    envelope("text('tools.web_search()'); // tools.apply_patch()"),
  ]) assert.deepEqual(reviewRows(...rows).violations, []);
});

test("unresolved tool access and conditional or repeated invocation cannot borrow a matched item", () => {
  for (const source of [
    'tools["web_search"]({})', 'tools?.web_search({})', 'tools\n.web_search({})', "const ref = tools; ref.web_search({})",
    "const {web_search} = tools; web_search({})", "const run = tools.exec_command; run({cmd:'pwd'})",
    "tools[key]({})", 'globalThis["tools"].web_search({})', "tools.exec_command({cmd:getCommand()})",
    "if (flag) tools.exec_command({cmd:'pwd'})", "for (;;) tools.exec_command({cmd:'pwd'})",
    "tools.exec_command({cmd:'pwd', ...overrides})", "tools.apply_patch('incomplete')",
  ]) {
    const rows = envelope(shell("ls") + "; " + source, [runItem("ls", "outer")]);
    assert.ok(reviewRows(...rows).violations.length, source);
  }
});

test("metadata declarations are inert only without embedded actions", () => {
  const metadata = [
    { type: "world_state", payload: { full: true } },
    { type: "token_usage_record", payload: { total: 20 } },
    response({ type: "additional_tools", role: "developer", tools: [
      { type: "function", name: "exec_command", parameters: { type: "object", properties: { cmd: { type: "string" } } } },
    ] }),
  ];
  assert.deepEqual(reviewRows(...metadata).violations, []);
  for (const row of metadata) {
    for (const extra of [
      { item: runItem("ls", "hidden") }, { changes: [{ path: "records/x" }] },
      { tool_call: { name: "web_search", arguments: "{}" } }, { command: "pwd" },
      { data: [{ type: "FileChange", changes: { "out/x": {} } }] },
    ]) {
      for (const r of [{ ...row, ...extra }, { ...row, payload: { ...row.payload, ...extra } }])
        assert.ok(reviewRows(r).violations.length, JSON.stringify(r));
    }
  }
  const r = response({ type: "additional_tools", role: "developer", tools: [{ type: "function_call", name: "exec_command", arguments: "{}" }] });
  assert.ok(reviewRows(r).violations.length);
});

test("start and completion describe one action and a direct call cannot lend an envelope its evidence", () => {
  const ls = runItem("ls", "cmd", ws);
  const start = item => ({ type: "event_msg", payload: { type: "item_started", item } });
  const [call, done, output] = envelope(shell("ls"), [ls]);
  const direct = response({ type: "function_call", name: "exec_command", call_id: ls.id, arguments: JSON.stringify({ cmd: "ls" }) });
  assert.deepEqual(reviewRows(call, start(ls), done, output).violations, []);
  assert.deepEqual(reviewRows(direct, done).violations, []);
  for (const rows of [
    [call, start(ls), output], [call, start(ls), done], [call, start({ ...ls, command: "pwd" }), done, output],
    [call, done, start(ls), output], [direct, call, done, output], [direct, finished({ ...ls, command: "pwd" })],
  ]) assert.ok(reviewRows(...rows).violations.length, JSON.stringify(rows));
});

test("move paths and per-patch multiplicity are part of the audited evidence", () => {
  const input = 'await tools.apply_patch(`*** Begin Patch\n*** Update File: out/a\n*** Move to: out/b\n@@\n-1\n+2\n*** End Patch`)';
  const change = { type: "FileChange", id: "patch", status: "completed", changes: [{ path: join(out, "a"), move_path: "out/b" }] };
  assert.deepEqual(reviewRows(...envelope(input, [change])).violations, []);
  for (const move_path of [undefined, "out/c", "records/x"]) {
    const items = [{ ...change, changes: [{ path: "out/a", move_path }] }];
    assert.ok(reviewRows(...envelope(input, items)).violations.length);
  }
  assert.ok(reviewRows(...envelope(input + ";" + input, [change])).violations.length);
  assert.ok(reviewRows(...envelope(input.replaceAll("out/b", "records/x"), [
    { ...change, changes: [{ path: "out/a", move_path: "records/x" }] },
  ])).violations.some(v => v.tool === "file_change"));
});

// D-0073, R-0094-judge-frame-stage-two-stabilize, R-0095-judge-frame-stage-two-stabilize
const compact = { type: "ContextCompaction", id: "context" };
const started = item => ({ type: "event_msg", payload: { type: "item_started", item } });
const storeSource = (key, source) => `store('${key}', ${JSON.stringify(source)})`;
const readHelper = "async (cmd, extra={}) => {const r=await tools.exec_command({cmd:load('prefix')+cmd,...extra}); text(r.output); return r}";
const setupReader = envelope("store('prefix','cat '); " + storeSource("read", readHelper), [], "init");

test("stored helpers use session-local source, arguments and actual command evidence across compaction", () => {
  const ls = runItem("cat wt/notes.md", "one", ws), next = runItem("cat notes.md", "two", wt);
  const rows = [
    ...setupReader, started(compact), finished(compact),
    ...envelope("const read = eval(load('read')); await read('wt/notes.md')", [ls], "first"),
    ...envelope(`await eval(load("read"))("notes.md",{workdir:${JSON.stringify(wt)}})`, [next], "second"),
  ];
  const audit = reviewRows(...rows);
  assert.deepEqual(audit.violations, []);
  assert.equal(audit.toolEvents, 2);
  for (const changed of [runItem("pwd", "two", wt), { ...next, cwd: ws }])
    assert.ok(reviewRows(...rows.map(r => r.payload.item === next ? finished(changed) : r)).violations.length);
  assert.ok(reviewRows(...rows.slice(setupReader.length)).violations.length);
});

test("renamed helpers, templates, repeated calls and composed options retain distinct items", () => {
  const helper = "async (opts, file) => text((await tools.exec_command({...opts,cmd:`cat ${file}`})).output)";
  const code = `const run=eval(load('fn')); for (const f of ['wt/notes.md','task.md']) await run({yield_time_ms:50}, f)`;
  const init = envelope(storeSource("fn", helper), [], "define");
  const pair = [runItem("cat wt/notes.md", "a"), runItem("cat task.md", "b")];
  const audit = reviewRows(...init, ...envelope(code, pair));
  assert.deepEqual(audit.violations, []);
  assert.equal(audit.toolEvents, 2);
  for (const items of [pair.slice(1), [...pair, runItem("pwd", "extra")], [pair[0], { ...pair[0], id: "b" }]])
    assert.ok(reviewRows(...init, ...envelope(code, items)).violations.length);
});

test("runtime values feed shell and patch arguments while every emitted operation reaches reviewer policy", () => {
  const collect = envelope("const r = await tools.exec_command({cmd:'cat task.md'}); store('data',JSON.parse(r.output))",
    [runItem("cat task.md", "lookup")], "lookup-data");
  const compute = envelope(`const rows=load("data").map(x=>x.trim()); let s="";
    for (const row of rows) { if (row.length) s+=row; }
    store("report",s); store('files',rows.filter(Boolean))`, [], "compute");
  const code = `const lines = load('report').split('\\n').map(x=>'+'+x).join('\\n');
    await tools.apply_patch("*** Begin Patch\\n*** Add File: out/report.md\\n"+lines+"\\n*** End Patch");
    const cmd = "cat " + load('files').join(" "); text(await tools.exec_command({cmd}))`;
  const patch = { type: "FileChange", id: "patch", status: "completed", changes: { "out/report.md": { type: "add" } } };
  const cmd = runItem("cat wt/notes.md", "show");
  const check = (...items) => reviewRows(...collect, ...compute, ...envelope(code, items));
  assert.deepEqual(check(patch, cmd).violations, []);
  assert.equal(check(patch, cmd).toolEvents, 3);
  assert.deepEqual(check(patch, runItem("cat ../private", "show")).violations.map(v => v.tool), ["command_execution"]);
  assert.deepEqual(check({ ...patch, changes: { "records/x": {} } }, cmd).violations.map(v => v.tool), ["file_change"]);
  for (const items of [[patch], [cmd], [cmd, cmd], [patch, cmd, runItem("pwd", "other")]])
    assert.ok(check(...items).violations.length);
});

test("only empty stdin polls are allowed after a recorded command", () => {
  const run = envelope("await tools.exec_command({cmd:'ls',yield_time_ms:1})", [runItem("ls", "job")], "launch");
  const poll = chars => envelope(`text(await tools.write_stdin({session_id:17,chars:${chars}}))`);
  assert.deepEqual(reviewRows(...run, ...poll("''")).violations, []);
  assert.ok(reviewRows(...poll("''")).violations.length);
  for (const chars of ["' '", "'x'", "load('data')"])
    assert.ok(reviewRows(...run, ...poll(chars)).violations.length);
});

test("strict recording refuses other tools, hidden actions and nonempty stdin even beside a good command", async () => {
  const { record, ws } = await prepared(), run = envelope(shell("ls", ws), [runItem("ls", "ok", ws)], "launch");
  for (const extra of [
    envelope("await tools.read_file({})"), envelope("await tools['web_search']({})"),
    envelope("const api=tools; await api.read_file({})"), envelope("await tools.write_stdin({session_id:17,chars:'x'})"),
    [...envelope(storeSource("search", "async () => tools.web_search({})"), [], "def"), ...envelope("await eval(load('search'))()")],
    [...envelope("store('value',JSON.parse(text('[]')))", [], "def"), ...envelope("eval(load('value'))")],
    [finished({ ...compact, changes: { "out/a": {} } })], [started({ ...compact, nested: { tool_call: {} } })],
    [{ type: "event_msg", payload: { type: "read_file", path: "task.md" } }],
    [{ type: "event_msg", payload: { type: "item_updated", item: runItem("pwd", "hidden") } }],
  ]) assert.equal(record(...run, ...extra).code, EXIT.violation, JSON.stringify(extra));
  const path = join(ws, "out/report.md");
  const read = `const r=await eval(load('read'))('task.md',{workdir:${JSON.stringify(ws)}}); store('notes',r.output)`;
  const write = `const body=load('notes').trim(); await tools.apply_patch("*** Begin Patch\\n*** Update File: ${path}\\n@@\\n+"+body+"\\n*** End Patch")`;
  const patch = { type: "FileChange", id: "report", status: "completed", changes: { [path]: { type: "update" } } };
  const session = [
    ...setupReader, started(compact), finished(compact),
    ...envelope(read, [runItem("cat task.md", "review", ws)], "inspect"),
    ...envelope("await tools.write_stdin({session_id:17, chars:''})", [], "poll"),
    ...envelope(write, [patch], "output"),
  ];
  for (const row of session.filter(r => ["CommandExecution", "FileChange"].includes(r.payload.item?.type))) {
    assert.equal(record(...session.filter(r => r !== row)).code, EXIT.violation);
    assert.equal(record(...session.flatMap(r => r === row ? [r, r] : [r])).code, EXIT.violation);
  }
  const ok = record(...session);
  assert.equal(ok.code, EXIT.done, ok.message);
});

test("computed heredoc reports and parallel helper results retain per-item checks", () => {
  const init = envelope(storeSource("runner", "async cmd=>tools.exec_command({cmd})"), [], "init");
  const parallel = "const run=eval(load('runner')); const r=await Promise.all(['ls','pwd'].map(run)); store('result',r)";
  const report = `let cmd="cat >out/report.md <<'END'\\n"; cmd+=load('result').map(r=>r.output).join('\\n'); cmd+="\\nEND";
    text(await tools.exec_command({cmd}))`;
  const run = envelope(parallel, [runItem("pwd", "one"), runItem("ls", "two")], "pair");
  const check = cmd => reviewRows(...init, ...run, ...envelope(report, [runItem(cmd, "report")]));
  const ok = check("cat >out/report.md <<'END'\nresults\nEND");
  assert.deepEqual(ok.violations, []);
  assert.equal(ok.toolEvents, 3);
  assert.deepEqual(check("cat >task.md <<'END'\nresults\nEND").violations.map(v => v.tool), ["command_execution"]);
});

test("direct arguments, starts and action identities cannot contradict a completion", () => {
  const ls = runItem("ls", "one", ws), [call, done, output] = envelope(shell("ls"), [ls]);
  const direct = args => response({ type: "function_call", name: "exec_command", call_id: ls.id, arguments: JSON.stringify(args) });
  for (const rows of [
    [direct({ cmd: "ls", command: "pwd" }), done], [direct({ cmd: "ls", workdir: ws, cwd: wt }), done],
    [direct({ cmd: "ls" }), finished({ ...ls, call_id: "other" })],
    [direct({ cmd: "ls" }), done, response({ type: "custom_tool_call_output", call_id: ls.id, output: "ok" })],
    [response({ type: "compaction", changes: { "out/other": {} } })],
    [started(ls), call, done, output], [call, started({ ...ls, cwd: wt }), done, output],
    [call, finished({ ...ls, status: "in_progress" }), output], [call, done, output, finished(runItem("pwd", "other"))],
    [call, done, output, finished({ type: "AgentMessage", command: "pwd" })],
    [...envelope("const api={run:()=>tools.read_file({})}; api.run()")],
  ]) assert.ok(reviewRows(...rows).violations.length, JSON.stringify(rows));
});
