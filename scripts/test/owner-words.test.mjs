// F-0002, D-0002, D-0006, D-0007, D-0052, R-0032-reviewer-architecture
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { antigravityTranscript } from "../lib/antigravity-words.mjs";
import {
  appendWords, captureOwnerText, claudeSessionWords, claudeSlug, codexSessionWords, committedWords,
  findVerbatimQuoteMatches, isRoutineCheckInCandidate, isSubstantiveOwnerWord, ownerPrompt,
  transcriptWords, WORDS,
} from "../lib/owner-words.mjs";
import { hookWord } from "../owner-words.mjs";
import { sessionOpenWords } from "../word-gate.mjs";
import { openWords } from "../records-check.mjs";
import { cleanEnv, commitAll, git, loopProduct, ownerStore, repo, runNode, scripts, selfLoop, sha256, skill, temp, writeFiles, writeJsonl } from "./helpers.mjs";

const project = "/work/example-app";
const claudeRow = (text, extra = {}) => ({ type: "user", cwd: project, sessionId: "s1", timestamp: "2026-11-21T01:00:00Z", promptSource: "sdk", message: { role: "user", content: text }, ...extra });
const codexRows = (meta, texts) => [
  { type: "session_meta", payload: { id: meta.id ?? "c1", cwd: project, ...meta } },
  { type: "response_item", timestamp: "2026-11-21T02:00:00Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>\n</environment_context>" }] } },
  ...texts.map(t => ({ type: "response_item", timestamp: "2026-11-21T02:00:01Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: t }] } })),
];
const asCodexEventRows = (rows, type) => rows.map(row => (row.type === "session_meta" || type === "response_item"
  ? row
  : { type: "event_msg", timestamp: row.timestamp, payload: type === "user_message" ? { type, message: row.payload.content[0].text } : { type, item: { type: "UserMessage", content: row.payload.content } } }));
const records = () => repo({ "README.md": "records\n" });
const makeWord = (id, text, extra = {}) => ({ id, time: "2026-11-27T01:00:00Z", source: "claude", session: "s1", text, sha256: id, ...extra });
const owCli = (args, opts = {}) => runNode("owner-words.mjs", args, opts);
const captureCli = (r, input, { proj = project, env = {} } = {}) => owCli(["capture", "--records", r, "--project", proj], {
  input: typeof input === "string" ? input : JSON.stringify(input), env: { ...process.env, ...env },
});
const commitFiles = (r, files, msg = "add records") => { writeFiles(r, files); commitAll(r, msg); };
const textsOf = words => words.map(w => w.text);
const cTexts = (dir, name, rows) => textsOf(claudeSessionWords(writeJsonl(join(dir, name), rows)));
const xTexts = (dir, name, meta, texts) => textsOf(codexSessionWords(writeJsonl(join(dir, name), codexRows(meta, texts)), [project]));

test("Claude: owner prompts count; notices, tool results, summaries, interruption notices, and agent sessions do not", () => {
  const dir = temp();
  const words = claudeSessionWords(writeJsonl(join(dir, "lead.jsonl"), [
    claudeRow("Context handoff (full_thread_summary):\nsummary"),
    claudeRow("实现方用opus 4.6 xhigh，攻击方用gpt 5.4"),
    claudeRow("<task-notification>\n<task-id>x</task-id>", { promptSource: "system", origin: { kind: "task-notification" } }),
    claudeRow("Delegated task node:delegated-task:abc [completed]: done"),
    claudeRow("This session is being continued from a previous conversation", { isCompactSummary: true }),
    { type: "user", sessionId: "s1", toolUseResult: {}, message: { content: [{ type: "tool_result", content: "x" }] } },
    claudeRow("可以"), claudeRow("可以"),
  ]));
  assert.deepEqual(textsOf(words), ["实现方用opus 4.6 xhigh，攻击方用gpt 5.4", "可以", "可以"]);
  assert.notEqual(words[1].id, words[2].id);
  assert.deepEqual(cTexts(dir, "child.jsonl", [claudeRow("Act as the implementation sub-agent for this task.\n\nself-loop call R-0042-actor · nonce n"), claudeRow("继续")]), []);
  assert.deepEqual(cTexts(dir, "lead2.jsonl", [claudeRow("[lead → agent] do this")]), []);

  // D-0007
  const notices = ["[Request interrupted by user]", "[Request interrupted by user for tool use]"], genuine = `Can you explain ${notices[0]}?`;
  assert.deepEqual(cTexts(dir, "interrupted.jsonl", [
    ...notices.map((text, i) => claudeRow(text, { promptSource: undefined, promptId: `notice-${i}`, message: { role: "user", content: [{ type: "text", text }] } })),
    claudeRow(genuine), claudeRow(`/goal ${notices[0]}`),
  ]), [genuine, `/goal ${notices[0]}`]);
  for (const prompt of notices) assert.equal(hookWord({ prompt, cwd: project, session_id: "s1" }, [project], dir, {}), null);
  assert.deepEqual(xTexts(dir, "codex-int.jsonl", {}, [notices[0]]), [notices[0]]);
});

// D-0006
test("Claude slash commands keep typed arguments through capture and sync", () => {
  const r = records(), dir = temp(), fixture = join(scripts, "test/fixtures/d0006-claude-slash.jsonl"), args = "检查回归，  保留空格。";
  assert.deepEqual([textsOf(claudeSessionWords(fixture, [project], { session: "slash-goal" })), claudeSessionWords(fixture, [project], { session: "slash-compact" })], [[args], []]);
  const transcript = join(dir, "slash-goal.jsonl");
  assert.match(captureCli(r, { session_id: "slash-goal", cwd: project, prompt: `/goal ${args}`, prompt_id: "typed", transcript_path: transcript }).stdout, /saved pending transcript/);
  writeFileSync(transcript, readFileSync(fixture));
  assert.deepEqual([sessionOpenWords({ session_id: "slash-goal", cwd: project, transcript_path: transcript }, { records: r, projects: [project], env: process.env }).pending, textsOf(committedWords(r))], [[], [args]]);
});

test("Context hand-off unwrapping, quoted delimiters, and unwrapped notices across Claude and Codex", () => {
  const dir = temp(), real = "他们的开发不是开放性问题，主要是针对具体feature的开发和验证，提交";
  const handoff = `Context handoff (full_thread_summary):\nProvider context handoff. Thread: t.\n\nUser message:\nquoted earlier\n\nUser message:\n${real}`;
  assert.deepEqual(
    [cTexts(dir, "handoff.jsonl", [claudeRow(handoff), claudeRow("可以")]), cTexts(dir, "bare.jsonl", [claudeRow("Context handoff (full_thread_summary):\nsummary only")]), xTexts(dir, "codex.jsonl", { id: "c9", source: "vscode" }, [handoff])],
    [[real, "可以"], [], [real]],
  );

  const hand = "Context handoff (full_thread_summary):\nsummary\n\nUser message:\n", owner = "请保留下面的日志标签。\nUser message:\n例子结束";
  const texts = [hand + owner, `${hand}Delegated task node:delegated-task:review (Title (nested)) [completed]: done`, "Context handoff (delta_since_target_last_seen):\nsummary", `${hand}  preserve spaces\n`];
  assert.deepEqual([cTexts(dir, "c-delim.jsonl", texts.map(t => claudeRow(t))), xTexts(dir, "x-delim.jsonl", {}, texts)], [[owner, "  preserve spaces\n"], [owner, "  preserve spaces\n"]]);
});

// D-0006
test("Codex filters subagents/exec/other-cwd, prefers user events, and excludes hand-off fragments across representations", () => {
  const dir = temp();
  assert.deepEqual(xTexts(dir, "o.jsonl", { id: "c1", source: "vscode", originator: "vscode" }, ["# AGENTS.md instructions for /work", "项目叫example-app，用作通用示例"]), ["项目叫example-app，用作通用示例"]);
  for (const meta of [{ thread_source: "subagent" }, { forked_from_id: "c1" }, { parent_thread_id: "c1" }, { source: "exec", originator: "codex_exec" }, { cwd: "/elsewhere" }])
    assert.deepEqual(xTexts(dir, `${JSON.stringify(meta).length}-${Object.keys(meta)[0]}.jsonl`, meta, ["x"]), [], JSON.stringify(meta));

  const file = join(scripts, "test/fixtures/d0006-codex-handoff.jsonl"), rows = readFileSync(file, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
  const expected = ["This thread's goal is already set. Do not call create_goal. Start working on it now: Redacted typed goal.", "都换成gpt 继续推进 fast模式"];
  const words = codexSessionWords(file, [project]);
  assert.deepEqual([textsOf(words), words.map(w => w.event)], [expected, ["event_msg-goal-2", "event_msg-owner-8"]]);
  const responses = rows.filter(row => row.type !== "event_msg");
  for (const type of ["response_item", "user_message", "item_completed"])
    assert.deepEqual(textsOf(codexSessionWords(writeJsonl(join(dir, `${type}.jsonl`), asCodexEventRows(responses, type)), [project])), expected);
});

test("append commits words alone on HEAD without riding staged files; upgrading from trimmed words preserves old IDs", () => {
  const r = records(), w = makeWord("W-0000000001", "可以", { time: "t", sha256: "x" });
  writeFileSync(join(r, "draft.md"), "lead's draft\n"); git(r, "add", "draft.md");
  assert.deepEqual(
    [appendWords(r, [w, w]).added, git(r, "show", "--name-only", "--format=", "HEAD").split("\n"), git(r, "diff", "--cached", "--name-only"), readFileSync(join(r, WORDS), "utf8"), git(r, "status", "--porcelain", "--", WORDS)],
    [1, [WORDS], "draft.md", `${JSON.stringify(w)}\n`, ""],
  );
  assert.deepEqual([appendWords(r, [w]).added, committedWords(r).length], [0, 1]);

  const r2 = records(), t = "2026-11-21T01:00:00Z", file = writeJsonl(join(temp(), "legacy.jsonl"), [claudeRow("reply", { timestamp: t })]);
  const [old] = claudeSessionWords(file); appendWords(r2, [old]);
  writeJsonl(file, [claudeRow("reply\n", { timestamp: t, promptId: "one" }), claudeRow("  reply", { timestamp: "2026-11-21T01:01:00Z", promptId: "two" })]);
  assert.equal(appendWords(r2, claudeSessionWords(file)).added, 1);
  assert.deepEqual(committedWords(r2).map(x => [x.id, x.text]), [[old.id, "reply"], [claudeSessionWords(file)[1].id, "  reply"]]);
});

test("hook captures project prompts, skips non-owner events, never blocks on failure, and shares IDs with sync and mark", () => {
  const r = records(), dir = temp(), transcript = join(dir, "s9.jsonl"), rows = [];
  const input = (prompt, extra = {}) => ({ session_id: "s9", cwd: `${project}/sub`, prompt, ...extra });
  const cap = (prompt, promptId) => {
    rows.push(claudeRow(prompt, { sessionId: "s9", cwd: `${project}/sub`, timestamp: new Date().toISOString(), promptId }));
    writeJsonl(transcript, rows);
    return captureCli(r, input(prompt, { transcript_path: transcript, prompt_id: promptId }));
  };
  const ok = cap("我希望你有agents.md来强制要求你记录我说的话", "first");
  assert.deepEqual([ok.status, ok.stdout, cap("可以", "second").status, cap("可以", "third").status], [0, "", 0, 0]);
  assert.deepEqual(textsOf(committedWords(r)), ["我希望你有agents.md来强制要求你记录我说的话", "可以", "可以"]);

  const child = writeJsonl(join(dir, "child.jsonl"), [claudeRow("Act as the design sub-agent for this task.\n\nYour task is the file /x")]);
  for (const [payload, env] of [
    [{ session_id: "s9", cwd: "/elsewhere", prompt: "x" }, {}], [input("<task-notification>\n<task-id>1</task-id>"), {}],
    [input("Act as the review sub-agent for this task.\n\nreview"), {}],
    [input("继续", { transcript_path: child }), {}],
  ]) captureCli(r, payload, { env });
  assert.equal(committedWords(r).length, 3);

  const broken = captureCli(join(dir, "missing"), input("x"));
  assert.equal(broken.status, 0); assert.match(broken.stdout, /NOT recorded/);

  const rSync = records(), home = temp(), sTx = join(home, "claude", "projects", claudeSlug(project), "s9.jsonl");
  const sRows = ["我希望你有agents.md来强制要求你记录我说的话", "可以", "可以"].map((text, i) => claudeRow(text, { sessionId: "s9", promptId: `event-${i}` }));
  writeJsonl(sTx, sRows.slice(0, 2));
  const capSync = captureCli(rSync, { session_id: "s9", cwd: project, prompt: "可以", transcript_path: sTx, prompt_id: "event-1" });
  assert.deepEqual([capSync.status, capSync.stdout], [0, ""]);
  writeJsonl(sTx, sRows);
  const found = transcriptWords([project], { claudeHome: join(home, "claude"), codexHome: join(home, "codex") });
  assert.deepEqual([found.length, appendWords(rSync, found).added], [3, 1]);
  const [agents] = committedWords(rSync);
  commitFiles(rSync, { "purpose/P-0001.md": `# P-0001\n\nwords: ${agents.id}\n` }, "P");
  const cli = (...a) => owCli([...a, "--records", rSync]);
  assert.deepEqual([openWords(rSync).length, cli("open").status], [2, 2]);
  for (const w of openWords(rSync)) assert.equal(cli("mark", "--id", w.id, "--as", "routine", "--note", "a go-ahead").status, 0);
  assert.deepEqual([cli("open").status, cli("mark", "--id", agents.id, "--as", "routine", "--note", "x").status, cli("mark", "--id", "W-ffffffffff", "--as", "routine", "--note", "x").status], [0, 0, 64]);

  const [, , commands, conditions] = readFileSync(join(skill, "SKILL.md"), "utf8").split("\n").find(line => line.startsWith("| the phase converged |")).split("|");
  assert.match(commands, /`owner-words\.mjs open --records <records>`/); assert.match(conditions, /owner words.*exit 0/);
});

test("B06-B10, pre-transcript pending, echoed sends, and D-0002 real transcript", () => {
  const r6 = records(), home6 = temp(), claudeHome = join(home6, "claude"), codexHome = join(home6, "codex");
  const tx6 = join(claudeHome, "projects", claudeSlug(project), "s1.jsonl");
  const first6 = claudeRow("yes", { cwd: project, timestamp: "2026-11-21T01:01:00Z", uuid: "first" });
  const second6 = claudeRow("yes", { cwd: project, timestamp: "2026-11-21T01:02:00Z", uuid: "second" });
  const env6 = { CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome };
  writeJsonl(tx6, [first6, second6]);
  assert.equal(captureCli(r6, { session_id: "s1", cwd: project, prompt: "yes", transcript_path: tx6 }, { env: env6 }).status, 0);
  assert.deepEqual(committedWords(r6).map(w => w.time), [first6.timestamp, second6.timestamp]);
  appendWords(r6, transcriptWords([project], { claudeHome, codexHome }));
  assert.equal(captureCli(r6, { session_id: "s1", cwd: project, prompt: "yes", transcript_path: tx6 }, { env: env6 }).status, 0);
  assert.deepEqual(committedWords(r6).map(w => w.time), [first6.timestamp, second6.timestamp]);

  const rawText = "    keep indentation\n", prose = "Caveat: retain the old format.";
  assert.deepEqual(cTexts(temp(), "human.jsonl", [claudeRow(rawText), claudeRow(prose)]), [rawText, prose]);
  assert.deepEqual([hookWord({ cwd: project, session_id: "s1", prompt: rawText }, [project], records(), {}).text, hookWord({ cwd: project, session_id: "s1", prompt: prose }, [project], records(), {}).text], [rawText, prose]);

  const root8 = temp(), cHome8 = temp(), xHome8 = temp(), inside = join(root8, "app.x"), collision = join(root8, "app-x"), nested = join(inside, "src");
  mkdirSync(nested, { recursive: true }); mkdirSync(collision);
  writeJsonl(join(cHome8, "projects", claudeSlug(nested), "nested.jsonl"), [claudeRow("nested owner", { cwd: nested }), claudeRow("out of project", { cwd: collision })]);
  writeJsonl(join(cHome8, "projects", claudeSlug(collision), "collision.jsonl"), [claudeRow("collision", { cwd: collision })]);
  assert.deepEqual(textsOf(transcriptWords([inside, nested], { claudeHome: cHome8, codexHome: xHome8 })), ["nested owner"]);

  const xHome9 = temp(), cHome9 = temp(), arch9 = join(xHome9, "archived_sessions");
  writeJsonl(join(arch9, "parent.jsonl"), codexRows({ id: "parent" }, ["inherited"]));
  writeJsonl(join(arch9, "fork.jsonl"), codexRows({ id: "fork", forked_from_id: "parent" }, ["inherited", "human fork instruction"]));
  writeJsonl(join(arch9, "agent.jsonl"), codexRows({ id: "agent", source: { subagent: { thread_spawn: { parent_thread_id: "parent" } } } }, ["agent brief"]));
  assert.deepEqual(new Set(textsOf(transcriptWords([project], { codexHome: xHome9, claudeHome: cHome9 }))), new Set(["inherited", "human fork instruction"]));

  const r10 = records(), w10 = makeWord("W-0000000001", "word", { time: "t", sha256: "fixture" }); appendWords(r10, [w10]);
  commitFiles(r10, Object.fromEntries(["evidence/0001/list.md", "design/area.md", "rounds/0001-actor.md", "README.md"].map(p => [p, `# Pending\n\nwords: ${w10.id}\n`])), "refs");
  assert.deepEqual(openWords(r10).map(w => w.id), [w10.id]);
  commitFiles(r10, { "lessons/L-0001.md": `# L-0001\n\nRequested (${w10.id}).\n` }, "lesson");
  assert.deepEqual(openWords(r10), []);

  const rPend = records(), pendTx = join(temp(), "s1.jsonl"), pText = "    raw prompt\n", pendInput = { session_id: "s1", cwd: project, prompt: pText, transcript_path: pendTx, prompt_id: "event-1" };
  const capPend = captureCli(rPend, pendInput);
  assert.equal(capPend.status, 0); assert.match(capPend.stdout, /saved pending transcript/); assert.deepEqual(committedWords(rPend), []);
  writeJsonl(pendTx, [claudeRow(pText, { promptId: "event-1" })]);
  const { open } = sessionOpenWords(pendInput, { records: rPend, projects: [project], env: {} });
  assert.deepEqual([textsOf(open), committedWords(rPend)], [[pText], open]);

  const fixDir = join(scripts, "test", "fixtures"), expected2 = JSON.parse(readFileSync(join(fixDir, "d0002-words.json"), "utf8"));
  const rows2 = readFileSync(join(fixDir, "d0002-claude.jsonl"), "utf8").trimEnd().split("\n").map(JSON.parse)
    .filter(row => row.type !== "assistant" && row.promptId !== "3effbea2-72fd-4c16-b9c1-68b6a4ef13bb");
  const tx2 = writeJsonl(join(temp("d0002-"), "claude.jsonl"), rows2), first2 = rows2[0], last2 = rows2.at(-1), r2 = records();
  const in2 = { session_id: first2.sessionId, cwd: first2.cwd, transcript_path: tx2, prompt: last2.message.content, prompt_id: last2.promptId }, env2 = { ...process.env, TMPDIR: join(r2, ".git") };
  assert.deepEqual([textsOf(claudeSessionWords(tx2, [first2.cwd])), captureCli(r2, in2, { proj: first2.cwd, env: env2 }).status, textsOf(committedWords(r2))], [expected2, 0, expected2]);
  const stop = JSON.parse(runNode("word-gate.mjs", ["--records", r2, "--project", first2.cwd], { input: JSON.stringify(in2), env: env2 }).stdout);
  assert.deepEqual([stop.decision, [...stop.reason.matchAll(/W-[0-9a-f]{10} 「/g)].length], ["block", expected2.length]);
});

test("Child completions and chat-history-summary envelopes filter cleanly", () => {
  const dir = temp(), notices = [
    "Delegated task node:delegated-task:sample (Review (nested title)) in child thread thread:delegated-task:sample [completed]:\nReport available.",
    "Delegated task thread:delegated-task:sample in child thread thread:delegated-task:sample [failed]:\nProvider unavailable.",
    "Delegated task node:delegated-task:sample (Remote review) [cancelled]:\nCancelled.",
  ];
  const quoted = `Please explain this notification:\n${notices[0]}`;
  const texts = ["Keep this exact request.  ", ...notices, quoted, "Keep this exact request.  "], expected = [texts[0], quoted, texts.at(-1)];
  assert.deepEqual(cTexts(dir, "lead.jsonl", texts.map(t => claudeRow(t))), expected);
  const baseline = codexSessionWords(writeJsonl(join(dir, "baseline.jsonl"), codexRows({ id: "notice-session" }, expected)), [project]);
  for (const rep of ["response_item", "user_message", "item_completed"]) {
    const words = codexSessionWords(writeJsonl(join(dir, `${rep}.jsonl`), asCodexEventRows(codexRows({ id: "notice-session" }, texts), rep)), [project]);
    assert.deepEqual([textsOf(words), words.map(w => w.id)], [expected, baseline.map(w => w.id)], rep);
  }
  const r = records();
  for (const prompt of notices) assert.equal(hookWord({ session_id: "notice-hook", cwd: project, prompt }, [project], r, {}), null);
  assert.equal(hookWord({ session_id: "notice-hook", cwd: project, prompt: quoted }, [project], r, {}).text, quoted);

  const filtered = ["<chat-history-summary>\nOld context.\n</chat-history-summary>"];
  for (const s of filtered) assert.deepEqual([ownerPrompt(s), captureOwnerText(s), isSubstantiveOwnerWord(s)], [null, null, false], s);

  const preserved = ["Keep <chat-history-summary>mentioned</chat-history-summary> in prose."];
  for (const s of preserved) assert.deepEqual([ownerPrompt(s), captureOwnerText(s), isSubstantiveOwnerWord(s)], [{ text: s }, s, true], s);
  const trailing = "<chat-history-summary>\nSummary.\n</chat-history-summary>\n\nFix the remaining timeout.";
  assert.deepEqual([ownerPrompt(trailing), isSubstantiveOwnerWord(trailing)], [{ text: "Fix the remaining timeout." }, true]);
  const all = [...filtered, ...preserved, trailing], expectedF15 = [...preserved, "Fix the remaining timeout."];
  assert.deepEqual([cTexts(dir, "f15-c.jsonl", all.map(t => claudeRow(t))), xTexts(dir, "f15-x.jsonl", { id: "cx-env" }, all)], [expectedF15, expectedF15]);
});

test("owner-words sync --owner-store syncs every registered product, flags ambiguity, and rejects --records combination", () => {
  const shared = temp("ow-mp-shared-"), a = loopProduct({ loop: { projects: [shared] } }), b = loopProduct({ loop: { projects: [shared] } });
  const bWt = temp("ow-mp-b-wt-"), aChildWt = join(a.dir, "work", "0001-actor", "wt");
  git(b.product, "worktree", "add", "-q", "--detach", bWt); mkdirSync(dirname(aChildWt), { recursive: true }); git(a.product, "worktree", "add", "-q", "--detach", aChildWt);
  const store = ownerStore([{ name: "alpha", records: a.records }, { name: "beta", records: b.records }]), claudeHome = temp("ow-mp-claude-"), codexHome = temp("ow-mp-codex-");
  writeJsonl(join(claudeHome, "projects", claudeSlug(a.product), "s1.jsonl"), [claudeRow("alpha sync word", { cwd: a.product })]);
  writeJsonl(join(claudeHome, "projects", claudeSlug(bWt), "s2.jsonl"), [claudeRow("beta worktree word", { sessionId: "s2", cwd: bWt })]);
  writeJsonl(join(claudeHome, "projects", claudeSlug(aChildWt), "s3.jsonl"), [claudeRow("child skip word", { sessionId: "s3", cwd: aChildWt })]);
  writeJsonl(join(codexHome, "archived_sessions", "r1.jsonl"), codexRows({ id: "cx-b", cwd: bWt }, ["codex beta worktree word"]));
  const env = cleanEnv({ CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome, GEMINI_HOME: temp("g-"), ANTIGRAVITY_APP_DATA_DIR: "" });

  const res = owCli(["sync", "--owner-store", store], { env }), reports = JSON.parse(res.stdout);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual([reports.map(r => r.product), reports.map(r => r.unresolved), textsOf(committedWords(a.records)), textsOf(committedWords(b.records)).sort()], [["alpha", "beta"], [[], []], ["alpha sync word"], ["beta worktree word", "codex beta worktree word"]]);

  writeJsonl(join(claudeHome, "projects", claudeSlug(shared), "s-ambig.jsonl"), [claudeRow("shared ambig word", { sessionId: "s-ambig", cwd: shared })]);
  const ambigRes = owCli(["sync", "--owner-store", store], { env }), ambigReports = JSON.parse(ambigRes.stdout);
  assert.equal(ambigRes.status, 1, ambigRes.stdout + ambigRes.stderr);
  assert.deepEqual([ambigReports[0].unresolved.length, ambigReports[1].unresolved.length, ambigReports[0].unresolved[0].products], [1, 1, ["alpha", "beta"]]);
  assert.match(ambigRes.stderr, /ambiguous.*s-ambig.*alpha.*beta/);
  assert.deepEqual([textsOf(committedWords(a.records)), textsOf(committedWords(b.records)).sort()], [["alpha sync word"], ["beta worktree word", "codex beta worktree word"]]);

  assert.equal(owCli(["sync", "--owner-store", store, "--records", a.records], { env }).status, 64);
  const badCap = owCli(["capture", "--harness", "antigravity", "--owner-store", store, "--records", a.records], { input: JSON.stringify({ conversationId: "c1", cwd: a.product }), env });
  assert.equal(badCap.status, 0); assert.match(JSON.parse(badCap.stdout).injectSteps[0].systemMessage.systemMessage, /NOT recorded/);
});

test("antigravityTranscript step-0 admission and SessionStart --hook antigravity multi-product deduplication", () => {
  const dir = temp("ow-ag-admit-");
  const u = (step_index, content, extra = {}) => ({ step_index, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-23T01:00:00Z", content, ...extra });
  for (const [slug, file, body] of [
    ["trunc", "transcript.jsonl", [u(0, "cut...", { truncated_fields: ["content"] }), u(1, "step-1 must not be admitted")]],
    ["miss0", "transcript_full.jsonl", [u(1, "step-1 without step-0")]],
    ["corrupt", "transcript_full.jsonl", `{"step_index":0,"type":"USER_INPUT"\n${JSON.stringify(u(1, "step-1 after corrupt line"))}\n`],
  ]) {
    const p = join(dir, slug, ".system_generated", "logs", file);
    if (typeof body === "string") writeFiles(dirname(p), { [file]: body }); else writeJsonl(p, body);
    const r = antigravityTranscript(p, null, `conv-${slug}`);
    assert.deepEqual([r.words, r.unresolved], [[], true], slug);
  }
  const sys0 = antigravityTranscript(writeJsonl(join(dir, "sys0", ".system_generated", "logs", "transcript_full.jsonl"), [
    { step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", content: "session start" }, u(1, "Genuine owner word after step-0 system message"),
  ]), null, "conv-sys0");
  assert.deepEqual([sys0.unresolved, textsOf(sys0.words)], [false, ["Genuine owner word after step-0 system message"]]);

  const store = ownerStore([], { dir: temp("ss-dedup-store-") }), env = cleanEnv({ GEMINI_HOME: temp("ss-dedup-g-"), SELF_LOOP_OWNER_STORE: store });
  const regLocal = repo({ "src/a.js": "export const a = 1;\n" }, temp("ss-reg-local-")), localOnly = repo({ "src/b.js": "export const b = 2;\n" }, temp("ss-local-only-")), dual = loopProduct();
  assert.deepEqual([
    selfLoop(["init", "--local-exclude", "--register", "--name", "reg-local", "--owner-store", store], { cwd: regLocal, env }).status,
    selfLoop(["init", "--local-exclude", "--name", "local-only"], { cwd: localOnly, env }).status,
    selfLoop(["registry", "add", "--owner-store", store, "--name", "dual", "--records", dual.records], { env }).status,
    selfLoop(["init", "--local-exclude"], { cwd: dual.product, env }).status,
  ], [0, 0, 0, 0]);

  const hookMsg = payload => JSON.parse(runNode("self-loop.mjs", ["start", "--hook", "antigravity", "--owner-store", store], { input: JSON.stringify(payload), env }).stdout).injectSteps[0].systemMessage.systemMessage;
  const regMsg = hookMsg({ hookEventName: "SessionStart", conversationId: "s1", workspacePaths: [pathToFileURL(regLocal).href] });
  const localMsg = hookMsg({ hookEventName: "SessionStart", conversationId: "s2", workspacePaths: [pathToFileURL(localOnly).href] });
  const dualMsg = hookMsg({ hookEventName: "SessionStart", conversationId: "s3", cwd: dual.product });
  assert.match(regMsg, /This session: reg-local · /); assert.match(regMsg, /Phase v1 · loop\/v1/);
  assert.ok(localMsg.includes(join(localOnly, ".self-loop", "loop.json")), localMsg); assert.match(localMsg, /Phase v1 · loop\/v1/);
  assert.match(dualMsg, /This session: workspace .* matches multiple products:.*dual.*in-repo/); assert.doesNotMatch(dualMsg, /Phase v1 · /);
});

test("F-0015: atomic multi-ID mark, verbatim-quote hints, and routine check-in triage preserve open --json array", () => {
  const r = records(), cli = (...a) => owCli([...a, "--records", r]), commits = () => Number(git(r, "rev-list", "--count", "HEAD"));
  appendWords(r, [1, 2, 3, 4].map(n => makeWord(`W-000000000${n}`, `word ${n}`, { time: `2026-11-27T00:0${n}:00Z`, sha256: `h${n}` })));
  const single = cli("mark", "--id", "W-0000000001", "--as", "routine", "--note", "ack");
  assert.deepEqual([single.status, JSON.parse(single.stdout).id, cli("mark", "--id", "W-0000000001", "--as", "routine", "--note", "ack").status], [0, "W-0000000001", 64]);

  const c0 = commits(), badBatch = cli("mark", "--ids", "W-0000000002,W-aaaaaaaaaa,W-bbbbbbbbbb", "--as", "routine", "--note", "ack");
  assert.deepEqual([badBatch.status, commits()], [64, c0]); assert.match(badBatch.stderr, /W-aaaaaaaaaa.*W-bbbbbbbbbb/);

  for (const [args, marked, skipped, expectedCommits] of [
    [["--id", "W-0000000001,W-0000000002,W-0000000003,W-0000000002"], ["W-0000000002", "W-0000000003"], ["W-0000000001"], c0 + 1],
    [["--id", "W-0000000003", "--id", "W-0000000004"], ["W-0000000004"], ["W-0000000003"], c0 + 2],
    [["--ids", "W-0000000001,W-0000000004"], [], ["W-0000000001", "W-0000000004"], c0 + 2],
  ]) {
    const res = cli("mark", ...args, "--as", "routine", "--note", "status"), out = JSON.parse(res.stdout);
    assert.deepEqual([res.status, out.marked.map(m => m.id), out.skipped, commits()], [0, marked, skipped, expectedCommits]);
  }
  assert.deepEqual([cli("mark", "--ids", " , ", "--as", "routine", "--note", "empty").status, cli("open").status], [64, 0]);

  const r2 = records(), cli2 = (...a) => owCli([...a, "--records", r2]);
  appendWords(r2, [
    makeWord("W-1111111111", "Support multi-ID batch marking atomically"), makeWord("W-2222222222", "先做第一项，确保系统信封过滤零误杀并且保留人类正文，然后再做测试。"),
    makeWord("W-3333333333", "Already cited verbatim sentence here"), makeWord("W-4444444444", "进展如何？"), makeWord("W-5555555555", "继续跑吧！"),
  ]);
  commitFiles(r2, {
    "purpose/P-0001.md": "# P-0001\n\nRequirement: Support multi-ID  batch\nmarking atomically.\n\nAlso Already cited verbatim sentence here (W-3333333333).\n",
    "decisions/D-0001.md": "# D-0001\n\nRule: 确保系统信封过滤零误杀并且保留人类正文。\n",
  });
  for (const ok of ["进展如何", "进展如何？", "继续跑吧！", "ok", "go ahead.", "status?"]) assert.equal(isRoutineCheckInCandidate(ok), true, ok);
  for (const no of ["可以，但先改权限模型", "", "Support multi-ID batch marking atomically"]) assert.equal(isRoutineCheckInCandidate(no), false, no);
  assert.deepEqual(findVerbatimQuoteMatches(r2, openWords(r2)), [
    { wordId: "W-1111111111", recordId: "P-0001", path: "purpose/P-0001.md" }, { wordId: "W-2222222222", recordId: "D-0001", path: "decisions/D-0001.md" },
  ]);
  const jsonDefault = cli2("open", "--json"), jsonHints = cli2("open", "--json", "--hints"), parsedHints = JSON.parse(jsonHints.stdout);
  assert.deepEqual([jsonDefault.status, Array.isArray(JSON.parse(jsonDefault.stdout)), JSON.parse(jsonDefault.stdout).length], [2, true, 4]);
  assert.deepEqual([jsonHints.status, parsedHints.open.length, parsedHints.quoteMatches.length, parsedHints.routineCandidates], [2, 4, 2, ["W-4444444444", "W-5555555555"]]);
  assert.match(parsedHints.routineHint, /--ids W-4444444444,W-5555555555 --as routine --note "status check-in"/);

  const human = cli2("open");
  assert.deepEqual([human.status, openWords(r2).length], [2, 4]);
  assert.match(human.stdout, /\[quote-match\] W-1111111111 .*P-0001.*words: W-1111111111/);
  assert.match(human.stdout, /\[quote-match\] W-2222222222 .*D-0001.*words: W-2222222222/);
  assert.match(human.stdout, /--ids W-4444444444,W-5555555555 --as routine --note "status check-in"/);
});

test("F-0027 intake validates the entire batch against HEAD and preserves open JSON and hint fields", () => {
  const r = records(), cli = (...args) => owCli([...args, "--records", r]);
  const a = makeWord("W-000000000a", "  先保留原话。\nThen confirm the scope.  ");
  const b = makeWord("W-000000000b", "ok"), c = makeWord("W-000000000c", "staged");
  const { commit } = appendWords(r, [a, b]);
  writeJsonl(join(r, WORDS), [{ ...a, text: "edited" }, b, c]);
  git(r, "add", WORDS);
  for (const args of [["--summary", "x"], ["--proposal", "x"], ["--priority=1"], ["--status", "done"], ["--id", c.id]]) {
    assert.equal(cli("intake", "--id", a.id, ...args).status, 64);
    assert.equal(git(r, "rev-parse", "HEAD"), commit);
  }
  const intake = () => cli("intake", "--id", a.id, "--ids", [a.id, b.id].join(","), "--json",
    "--facts", "D-0001, P-0001", "--open-questions", "When?, Who?", "--status", "needs-facts");
  const result = intake();
  assert.equal(result.status, 0, result.stderr);
  const head = git(r, "rev-parse", "HEAD");
  assert.deepEqual([intake().status, git(r, "rev-parse", "HEAD")], [0, head]);
  const rows = git(r, "show", "HEAD:owner/intake.jsonl").split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => row.id), [a.id, b.id]);
  assert.ok(Number.isFinite(Date.parse(rows[0].recordedAt)));
  assert.deepEqual(rows[0], { id: a.id, capturedAt: a.time, wordSha256: sha256(a.text), recordedAt: rows[0].recordedAt,
    sourceCommit: commit, status: "needs-facts", facts: ["D-0001", "P-0001"], openQuestions: ["When?", "Who?"] });
  assert.deepEqual(JSON.parse(cli("open", "--json").stdout), [a]);
  const report = cli("open", "--json", "--hints");
  const { open, unacknowledged, undecided } = JSON.parse(report.stdout);
  assert.deepEqual([report.status, open, unacknowledged, undecided], [2, [a], [], [a]]);
  assert.equal(cli("mark", "--id", a.id, "--as", "routine", "--note", "no change").status, 0);
  assert.equal(cli("open").status, 0);
});

test("first confirmed capture and first sync each publish the index atomically and preserve unrelated staged bytes", () => {
  for (const hook of [true, false]) {
    const r = records(), home = temp(), cwd = temp();
    const env = cleanEnv({ CLAUDE_CONFIG_DIR: home, CODEX_HOME: temp(), GEMINI_HOME: temp(), ANTIGRAVITY_APP_DATA_DIR: "" });
    const tx = writeJsonl(join(home, "projects", claudeSlug(cwd), "s1.jsonl"), [claudeRow("New choice", { cwd, uuid: "turn" })]);
    const check = (...args) => runNode("records-check.mjs", ["--repo", r, ...args], { env });
    assert.equal(check("--write").status, 0);
    commitAll(r);
    const before = git(r, "rev-parse", "HEAD");
    writeFiles(r, { "notes-staged.txt": "keep staged" });
    git(r, "add", "notes-staged.txt");
    const sync = () => owCli(["sync", "--records", r, "--project", cwd], { env });
    const first = hook ? captureCli(r, { session_id: "s1", cwd, prompt: "New choice", prompt_id: "turn", transcript_path: tx }, { proj: cwd, env }) : sync();
    assert.equal(first.status, 0, first.stderr);
    const after = git(r, "rev-parse", "HEAD");
    assert.equal(git(r, "rev-parse", "HEAD^"), before);
    assert.equal(git(r, "diff", "--name-only", before, after), "INDEX.md\n" + WORDS);
    assert.match(git(r, "show", "HEAD:INDEX.md"), /owner\/words\.jsonl/);
    assert.equal(git(r, "show", ":notes-staged.txt"), "keep staged");
    assert.deepEqual(textsOf(committedWords(r)), ["New choice"]);
    assert.equal(JSON.parse(sync().stdout).added, 0);
    assert.equal(git(r, "rev-parse", "HEAD"), after);
    assert.equal(git(r, "diff", "--cached", "--name-only"), "notes-staged.txt");
    git(r, "restore", "--staged", "notes-staged.txt");
    assert.equal(check().status, 0);
  }
});
