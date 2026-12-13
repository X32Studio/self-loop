// F-0004, F-0008, F-0009, F-0016, F-0020, P-0024, D-0016, D-0052, D-0060, D-0064
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import * as leadGuardModule from "../lead-guard.mjs";
import { hasNoisyWatchCommand, productCode, refusal } from "../lead-guard.mjs";
import { extractStructuredToolPaths, extractToolPaths } from "../lib/antigravity.mjs";
import { antigravitySessionState } from "../lib/antigravity-words.mjs";
import { commonGitDir } from "../lib/path-canonical.mjs";
import { git, loopProduct, ownerStore, repo, scripts, temp } from "./helpers.mjs";

function setup() {
  const product = repo({ "src/a.js": "x\n", "docs/PRODUCT.md": "p\n", "AGENTS.md": "a\n" });
  const workspaces = temp("loop-work-"), wt = join(workspaces, "0042-actor-x", "wt");
  mkdirSync(join(workspaces, "0042-actor-x"), { recursive: true });
  git(product, "worktree", "add", "-q", "--detach", wt);
  const lead = join(temp("lead-"), "rewrite");
  git(product, "worktree", "add", "-q", "--detach", lead);
  const other = repo({ "src/a.js": "y\n" });
  return { product, workspaces, wt, lead, other, opts: { product, workspaces: [workspaces], allow: ["docs/", "AGENTS.md", "CLAUDE.md", "README.md"] } };
}

function makeAgHarness(s, { records } = {}) {
  const appDir = temp("lg-ag-app-");
  const wrap = body => `<USER_REQUEST>\n${body}\n</USER_REQUEST>`;
  const step0 = (content, extra = {}) => ({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-25T01:00:00Z", ...(content !== undefined ? { content } : {}), ...extra });
  const writeTx = (id, rowsOrText, name = "transcript_full.jsonl") => {
    const dir = join(appDir, "brain", id, ".system_generated", "logs");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, name);
    const rows = Array.isArray(rowsOrText) ? rowsOrText : [step0(wrap(rowsOrText))];
    writeFileSync(file, rows.map(r => (typeof r === "string" ? r : JSON.stringify(r))).join("\n") + "\n");
    return file;
  };
  const prep = (name, { role, nonce, withWt = true, recorded = false, cancelled = false, prefix = "R-0039" }) => {
    const ws = join(s.workspaces, name);
    mkdirSync(join(ws, "out"), { recursive: true });
    let wt = null;
    if (withWt) { wt = join(ws, "wt"); git(s.product, "worktree", "add", "-q", "--detach", wt); }
    writeFileSync(join(ws, "call.json"), JSON.stringify({ ws, wt, role, nonce, ...(recorded ? { recorded: true } : {}), ...(cancelled ? { cancelled: true } : {}) }));
    const prompt = `Act as the test sub-agent for this task.\n\nself-loop call ${prefix}-${name} · nonce ${nonce}`;
    const tx = writeTx(`c-${name}`, prompt);
    return { ws, wt, nonce, prompt, tx };
  };
  const agOpts = { ...s.opts, ...(records ? { records } : {}), format: "antigravity" };
  const agCall = (tx, name, args, cwd = s.product) => refusal({
    hookEventName: "PreToolUse", conversationId: "c-test",
    ...(tx ? { transcriptPath: tx } : {}), ...(cwd !== null ? { cwd } : {}),
    toolCall: { name, argumentsJson: JSON.stringify(args) },
  }, agOpts);
  const agWrite = (tx, target, cwd = s.product) => agCall(tx, "write_file", { Path: target, Content: "x" }, cwd);
  return { appDir, wrap, step0, writeTx, prep, agOpts, agCall, agWrite };
}

function makePatchFixture(files) {
  const product = repo(files);
  git(product, "checkout", "-qb", "loop/v1");
  const records = repo({ "metrics/handoffs.jsonl": "" }), workspaces = temp("lp-work-");
  writeFileSync(join(records, "loop.json"), JSON.stringify({ product, records: ".", workDir: workspaces, branch: "loop/v1", phase: "v1", briefs: {}, agents: {}, protected: ["main"] }, null, 2) + "\n");
  git(records, "add", "loop.json"); git(records, "commit", "-qm", "init loop.json");
  const runPatch = (...extra) => spawnSync(process.execPath, [join(scripts, "self-loop.mjs"), "patch", "--records", records, ...extra], { encoding: "utf8" });
  return { product, records, workspaces, runPatch };
}

test("edits: product code across main/linked checkouts and role workspaces is refused, explicit allow and unrelated repos pass", () => {
  const s = setup();
  const edit = (file, tool = "Edit", opts = s.opts, cwd = s.product) => refusal({ tool_name: tool, cwd, tool_input: { file_path: file } }, opts);
  const mainDeny = edit(join(s.product, "src/a.js"));
  assert.ok(mainDeny?.includes("src/a.js") && /product code/.test(mainDeny));
  assert.match(edit(join(s.lead, "src/a.js"), "Write"), /product code/);
  assert.match(edit(join(s.lead, "src/new/b.js"), "Write"), /product code/);
  assert.match(edit(join(s.wt, "src/a.js")), /inside workspace root/);
  for (const ok of [join(s.product, "docs/PRODUCT.md"), join(s.lead, "AGENTS.md"), join(s.other, "src/a.js"), "/tmp/scratch.txt"]) {
    assert.equal(edit(ok, "Write"), null, ok);
  }
  const linkedOpts = { ...s.opts, product: s.lead };
  assert.match(edit(join(s.product, "src/a.js"), "Write", linkedOpts, s.lead), /product code/);
  assert.match(edit(join(s.lead, "src/new.js"), "Write", linkedOpts, s.lead), /product code/);
  assert.match(edit(join(s.wt, "src/a.js"), "Write", linkedOpts, s.lead), /inside workspace root/);
  assert.match(edit(join(s.workspaces, "tasks/R-0001-actor.md"), "Write", linkedOpts, s.lead), /--render-task/);
  assert.equal(edit(join(s.product, "docs/PRODUCT.md"), "Write", linkedOpts, s.lead), null);
});

test("push: direct git push is refused across shell forms/heredocs while gated-push, patch, and mentions pass", () => {
  const s = setup(), bash = command => refusal({ tool_name: "Bash", tool_input: { command } }, s.opts);
  for (const denied of [
    "git push origin loop/a1", "cd x && git -C /r push -u origin b", "git --no-pager push", "GIT_ASKPASS=x git push",
    'cd x && git -C "/work tree" push --dry-run', 'printf "%s" gated-push.mjs; /usr/bin/git push origin main',
    'node scripts/gated-push.mjs || command git push origin main', "export A=1\n GIT_ASKPASS=x git -c 'core.sshCommand=ssh -v' 'push' main",
    "git push origin main # gated-push.mjs", 'node scripts/self-loop.mjs patch --records /tmp/rec --reason "x" --verify "true" && git push origin main',
    "cat <<'END'; git push origin main\ntext\nEND", "2<<42 git push origin main\ntext\n42",
  ]) assert.ok(bash(denied), denied);
  for (const allowed of [
    "node scripts/gated-push.mjs --repo . --branch loop/a1 --suite-receipt r.json",
    'node scripts/self-loop.mjs patch --records /tmp/rec --reason "typo" --verify "node --test"',
    'node scripts/lead-patch.mjs --records /tmp/rec --reason "typo" --verify "node --test"',
    "git log --oneline -3", "git status", "echo push", "git stash push", "rg 'git push' docs/",
    "printf '%s\\n' 'git push' > docs/example.md", "cat <<'DOC' > docs/example.md\ngit push origin main\nDOC\n",
    "echo documented # git push origin main", 'echo "example; git push origin main"',
    "git --help push", "git push --help", "command -v git push", 'git grep "git push" -- docs/',
  ]) assert.equal(bash(allowed), null, allowed);

  const cases = JSON.parse(readFileSync(new URL("./fixtures/d0007-lead-guard-replay.json", import.meta.url)));
  for (const { session, time, refuse, lines } of cases) assert.equal(Boolean(bash(lines.join("\n"))), refuse, `${session} ${time}`);

  const withBodies = "cat 3<<-'FIRST' <<SE\\COND\n\tFIRST suffix\ngit push inside first\n\tFIRST\ngit push inside second\nSECOND\n";
  const continued = "cat <<EOF\ntext\\\nEOF\ngit push still inside\nEO\\\nF\n";
  assert.deepEqual([bash(withBodies), bash(continued)], [null, null]);
  assert.match(bash(withBodies + "git push origin main"), /direct git push/);
  assert.match(bash(continued + "git push origin main"), /direct git push/);
});

test("CLI: prints deny JSON on refused call, malformed JSON, or missing git binary, nothing otherwise; commonGitDir stays internal", () => {
  const s = setup();
  const run = (input, env) => spawnSync(process.execPath, [join(scripts, "lead-guard.mjs"), "--product", s.product, "--workspaces", s.workspaces], { input, encoding: "utf8", ...(env ? { env } : {}) });
  const denied = run(JSON.stringify({ tool_name: "Edit", cwd: s.product, tool_input: { file_path: join(s.product, "src/a.js") } }));
  assert.deepEqual([denied.status, JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision], [0, "deny"]);
  const allowed = run(JSON.stringify({ tool_name: "Read", tool_input: { file_path: join(s.product, "src/a.js") } }));
  assert.deepEqual([allowed.status, allowed.stdout], [0, ""]);
  for (const bad of ["not json", "{truncated"]) {
    const r = run(bad, bad === "{truncated" ? { PATH: "/nonexistent" } : undefined);
    assert.deepEqual([r.status, JSON.parse(r.stdout).hookSpecificOutput.permissionDecision], [0, "deny"]);
    assert.match(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason, /malformed hook JSON/);
  }
  const noGit = run(JSON.stringify({ tool_name: "Write", cwd: s.product, tool_input: { file_path: "src/new.js" } }), { PATH: "/nonexistent" });
  const reason = JSON.parse(noGit.stdout).hookSpecificOutput.permissionDecisionReason;
  assert.ok(reason.includes("src/new.js") && /product code/.test(reason) && /could not list/.test(reason));
  assert.deepEqual(["commonGitDir" in leadGuardModule, Boolean(commonGitDir(s.product)?.top)], [false, true]);
});

test("Git index/ignore/exclude, literal metacharacters, and core.ignorecase decide productCode accurately", () => {
  const s = setup();
  writeFileSync(join(s.product, ".git/info/exclude"), "/.env\n/.claude/\n/AGENTS.local.md\n/AGENTS.md\n/local/\n");
  mkdirSync(join(s.product, ".claude")); writeFileSync(join(s.product, ".claude/settings.local.json"), "{}\n");
  mkdirSync(join(s.product, "local")); writeFileSync(join(s.product, "local/kept.js"), "x\n");
  git(s.product, "add", "-f", "local/kept.js");
  const opts = { ...s.opts, allow: ["docs/", "AGENTS.md", "CLAUDE.md", "README.md", "VERSION"] };
  const edit = (file, tool = "Edit", cwd = s.product) => refusal({ tool_name: tool, cwd, tool_input: { file_path: file } }, opts);
  for (const ok of [".claude/settings.local.json", ".claude/hooks/new.json", ".env", "VERSION", "local/other.js", ".git/info/exclude"]) {
    assert.equal(edit(ok, "Write"), null, ok);
  }
  assert.equal(edit("local/kept.js", "Edit", s.lead), null);
  assert.deepEqual([edit(".git", "Edit", s.lead), productCode(s.product, ".GIT/config")], [null, null]);
  const tracked = edit("src/a.js"), untracked = edit("src/b.js", "Write");
  assert.ok(tracked.includes("src/a.js") && /tracked by Git/.test(tracked));
  assert.ok(untracked.includes("src/b.js") && /would track it/.test(untracked));
  assert.match(edit("VERSIONS", "Write"), /would track it/);
  assert.match(edit("local/kept.js"), /tracked by Git/);

  writeFileSync(join(s.product, ".gitignore"), "/src/\\[ab\\].js\n/:notes.md\n");
  git(s.product, "add", ".gitignore"); git(s.product, "commit", "-qm", "ignore literal");
  assert.deepEqual([productCode(s.product, "src/[ab].js"), productCode(s.product, ":notes.md"), productCode(s.product, "src/a.js")], [null, null, "tracked by Git"]);
  assert.match(productCode(s.product, "src/[cd].js"), /would track it/);

  git(s.product, "config", "core.ignorecase", "true");
  writeFileSync(join(s.product, ".gitignore"), "/SRC/\n");
  assert.equal(productCode(s.product, "SRC/A.js"), "tracked by Git");
  git(s.product, "config", "core.ignorecase", "false");
  assert.equal(productCode(s.product, "SRC/A.js"), null);
});

test("Antigravity confirmed-child PreToolUse scopes writes to own out/ and writer wt/, rejects escapes, and refuses out-of-scope exhaustively", () => {
  const s = setup();
  writeFileSync(join(s.product, ".git/info/exclude"), "/.env\n");
  const records = temp("lg-child-rec-"), external = temp("lg-child-ext-");
  const ag = makeAgHarness(s, { records });

  const reviewer = ag.prep("0039-rev", { role: "reviewer", nonce: "aaaa1111bbbb2222" });
  const judge = ag.prep("0039-judge", { role: "judge", nonce: "cccc3333dddd4444" });
  const actor = ag.prep("0039-actor", { role: "actor", nonce: "eeee5555ffff6666" });
  const critic = ag.prep("0039-critic", { role: "critic", nonce: "1111aaaa2222bbbb" });
  const recorded = ag.prep("0039-rec", { role: "actor", nonce: "3333cccc4444dddd", recorded: true });
  const cancelled = ag.prep("0039-can", { role: "actor", nonce: "5555eeee6666ffff", cancelled: true });
  const symOut = ag.prep("0039-sym-out", { role: "actor", nonce: "7777888899990000" });
  rmSync(join(symOut.ws, "out"), { recursive: true, force: true });
  symlinkSync(s.product, join(symOut.ws, "out"));
  symlinkSync(s.product, join(actor.wt, "escape-prod"));
  symlinkSync(join(actor.ws, "call.json"), join(actor.ws, "out", "escape-call.json"));

  const ambigTx = ag.writeTx("c-ambig", `${actor.prompt}\n${critic.prompt}`);
  const truncTx = ag.writeTx("c-trunc", [ag.step0(ag.wrap(actor.prompt), { truncated_fields: ["content"] })], "transcript.jsonl");
  const corruptTx = ag.writeTx("c-corrupt", ['{"step_index":0,"type":"USER_INPUT"']);
  const ownerTx = ag.writeTx("c-owner", `Inspect nonce ${actor.nonce}`);
  assert.deepEqual([
    antigravitySessionState(actor.tx).firstPrompt, antigravitySessionState(truncTx).firstPrompt,
    antigravitySessionState(truncTx, { summary: { nesting_depth: 1 } }).firstPrompt, antigravitySessionState(corruptTx).firstPrompt,
  ], [actor.prompt, null, null, null]);

  const leadAllowed = [
    join(records, "rounds/0040-fake.md"),
    join(s.product, "docs/PRODUCT.md"), join(s.product, "README.md"),
    join(s.product, ".env"), join(external, "escape.txt"), "/tmp/lead-guard-child-escape.txt",
  ];
  for (const tx of [ownerTx, actor.tx, reviewer.tx, null]) assert.ok(ag.agWrite(tx, join(s.workspaces, "tasks/hijack.md")));
  for (const target of leadAllowed) assert.deepEqual([ag.agWrite(ownerTx, target), ag.agWrite(null, target)], [null, null], target);
  assert.match(ag.agWrite(ownerTx, join(s.product, "src/a.js")), /product code/);
  assert.match(ag.agWrite(ownerTx, join(actor.ws, "out/report.md")), /inside workspace root/);

  for (const call of [reviewer, judge]) {
    assert.deepEqual([ag.agWrite(call.tx, join(call.ws, "out/report.md")), ag.agWrite(call.tx, join(call.ws, "out/design/note.md"))], [null, null]);
    assert.match(ag.agWrite(call.tx, "out/report.md", null), /requires hook cwd/);
    for (const bad of [...leadAllowed, join(call.wt, "src/a.js"), join(call.ws, "call.json"), join(actor.ws, "out/report.md"), join(s.product, "src/a.js")]) {
      const denied = ag.agWrite(call.tx, bad);
      assert.ok(denied && /workspace scope/.test(denied), bad);
      const granted = denied.split("write only under ")[1] ?? "";
      assert.deepEqual([granted.includes("/out/"), granted.includes("/wt/")], [true, false]);
    }
  }

  for (const call of [actor, critic]) {
    assert.deepEqual([ag.agWrite(call.tx, join(call.ws, "out/report.md")), ag.agWrite(call.tx, join(call.wt, "src/a.js")), ag.agWrite(call.tx, "src/new.js", call.wt)], [null, null, null]);
    assert.match(ag.agWrite(call.tx, "src/a.js", null), /requires hook cwd/);
    assert.ok(ag.agCall(call.tx, "run_command", { CommandLine: "git push origin main" }, call.wt));
    for (const bad of [...leadAllowed, join(call.wt, ".git"), join(call.wt, ".git/config"), join(call.ws, "call.json"), join(s.product, "src/a.js")]) {
      const denied = ag.agWrite(call.tx, bad);
      assert.ok(denied && /workspace scope/.test(denied), bad);
      const granted = denied.split("write only under ")[1] ?? "";
      assert.deepEqual([granted.includes("/out/"), granted.includes("/wt/")], [true, true]);
    }
  }

  for (const [tx, target] of [
    [actor.tx, join(actor.wt, "escape-prod/src/a.js")], [actor.tx, join(actor.ws, "out/escape-call.json")],
    [symOut.tx, join(symOut.ws, "out/src/a.js")], [actor.tx, join(critic.wt, "src/a.js")],
  ]) assert.ok(ag.agWrite(tx, target), target);

  for (const [tx, call] of [[recorded.tx, recorded], [cancelled.tx, cancelled], [ambigTx, actor], [truncTx, actor], [corruptTx, actor], [ownerTx, actor], [join(ag.appDir, "missing.jsonl"), actor]]) {
    assert.ok(ag.agWrite(tx, join(call.ws, "out/report.md")) && ag.agWrite(tx, join(call.wt, "src/a.js")));
  }
  assert.ok(refusal({ tool_name: "Write", cwd: s.product, transcriptPath: actor.tx, tool_input: { file_path: join(actor.ws, "out/report.md") } }, { ...s.opts, format: "claude" }));
});

test("structured write destination extraction ignores body file:// URIs and fails closed on missing or outside targets", () => {
  const s = setup(), records = temp("lg-wt-rec-"), external = temp("lg-wt-ext-");
  const recFile = join(records, "rounds/0040.md"), extFile = join(external, "outside.txt"), prodSrc = join(s.product, "src/a.js");
  const recUri = pathToFileURL(recFile).href, extUri = pathToFileURL(extFile).href, srcUri = pathToFileURL(prodSrc).href;
  const body = `See [round](${recUri}), [src](${srcUri}), and ${extUri}\n`;

  for (const [input, expected] of [
    [{ Path: "/ws/out/report.md", Content: body }, ["/ws/out/report.md"]],
    [{ TargetFile: recUri, CodeContent: extUri }, [recFile]],
    [{ file_path: prodSrc, Target: recUri, Replacement: extUri }, [prodSrc]],
    [{ TargetFile: "/ws/wt/src/a.js", TargetContent: recUri, ReplacementContent: extUri, ReplacementChunks: [{ TargetContent: srcUri, ReplacementContent: extUri }] }, ["/ws/wt/src/a.js"]],
    [{ Path: "/ws/out/report.md", paths: [extUri] }, ["/ws/out/report.md", extFile]],
    [{ Content: body }, []], [{ Path: "" }, []], [{ Path: "   " }, []], [{ Path: "file://" }, ["/"]],
  ]) assert.deepEqual(extractStructuredToolPaths(input), expected);
  const auditPaths = extractToolPaths({ Path: "/ws/out/report.md", Content: body });
  assert.ok(["/ws/out/report.md", recFile, prodSrc, extFile].every(p => auditPaths.includes(p)));

  const ag = makeAgHarness(s, { records });
  const actor = ag.prep("0041-actor", { role: "actor", nonce: "1234abcd5678ef90", prefix: "R-0041" });
  const rev = ag.prep("0041-rev", { role: "reviewer", nonce: "90ef7856cdab3412", prefix: "R-0041" });
  const ownerTx = ag.writeTx("c-owner", "Update docs with links");
  const wtFile = join(actor.wt, "src/a.js"), aOut = join(actor.ws, "out/report.md");

  for (const [tx, name, args] of [
    [actor.tx, "write_file", { Path: aOut, Content: body }],
    [actor.tx, "write_file", { Path: wtFile, Content: body }],
    [actor.tx, "edit_file", { Path: wtFile, Target: recUri, Replacement: extUri }],
    [actor.tx, "write_to_file", { TargetFile: wtFile, CodeContent: body }],
    [actor.tx, "replace_file_content", { TargetFile: wtFile, TargetContent: recUri, ReplacementContent: extUri }],
    [actor.tx, "multi_replace_file_content", { TargetFile: wtFile, ReplacementChunks: [{ TargetContent: "x", ReplacementContent: body }] }],
    [rev.tx, "write_file", { Path: join(rev.ws, "out/report.md"), Content: body }],
    [ownerTx, "write_file", { Path: join(s.product, "docs/PRODUCT.md"), Content: body }],
  ]) assert.equal(ag.agCall(tx, name, args), null, name);

  for (const [tx, name, args] of [
    [actor.tx, "write_file", { Path: recFile, Content: "x" }],
    [actor.tx, "write_file", { Path: extUri, Content: "x" }],
    [actor.tx, "replace_file_content", { TargetFile: recUri, TargetContent: "a", ReplacementContent: "b" }],
    [actor.tx, "write_file", { Path: aOut, paths: [extUri], Content: "x" }],
    [rev.tx, "write_file", { Path: pathToFileURL(join(rev.wt, "src/a.js")).href, Content: "x" }],
    [rev.tx, "edit_file", { file_path: prodSrc, Target: "a", Replacement: "b" }],
    [actor.tx, "write_file", { Content: body }],
    [actor.tx, "write_file", { Path: "file://", Content: "x" }],
    [ownerTx, "write_file", { Content: "x" }],
  ]) assert.ok(ag.agCall(tx, name, args), `${name} ${JSON.stringify(args)}`);
});

test("D-0064 T5 & F-0016 A5: self-loop.mjs patch enforces caps/comments/verify/branch and --diff mode works end-to-end", () => {
  const fx = makePatchFixture({ "src/a.mjs": "export const a = 1;\n", "src/b.mjs": "export const b = 2;\n", "src/c.mjs": "export const c = 3;\n", "src/d.mjs": "export const d = 4;\n" });
  assert.equal(fx.runPatch("--reason", "empty", "--verify", "true").status, 2);

  writeFileSync(join(fx.product, "src/a.mjs"), "export const a = 10;\n");
  const dry = fx.runPatch("--reason", "dry", "--verify", "node -e 'process.exit(0)'", "--dry-run", "--json");
  assert.deepEqual([dry.status, JSON.parse(dry.stdout).dryRun, readFileSync(join(fx.records, "metrics/handoffs.jsonl"), "utf8")], [0, true, ""]);
  const badV = fx.runPatch("--reason", "fail", "--verify", "node -e 'process.exit(3)'");
  assert.equal(badV.status, 2); assert.match(badV.stderr, /exited 3/);

  writeFileSync(join(fx.product, "src/a.mjs"), "// prose explanation comment\nexport const a = 10;\n");
  const prose = fx.runPatch("--reason", "prose", "--verify", "true");
  assert.equal(prose.status, 2); assert.match(prose.stderr, /comment/);

  writeFileSync(join(fx.product, "src/a.mjs"), Array.from({ length: 22 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n");
  const overL = fx.runPatch("--reason", "lines", "--verify", "true");
  assert.equal(overL.status, 2); assert.match(overL.stderr, /\(20\)/);

  for (const [f, v] of [["a", 11], ["b", 22], ["c", 33], ["d", 44]]) writeFileSync(join(fx.product, `src/${f}.mjs`), `export const ${f} = ${v};\n`);
  const overF = fx.runPatch("--reason", "files", "--verify", "true");
  assert.equal(overF.status, 2); assert.match(overF.stderr, /\(4\).*\(3\)/);

  const p1 = fx.runPatch("--reason", "first patch", "--verify", "true", "--files", "src/a.mjs", "--json");
  assert.equal(p1.status, 0, p1.stderr);
  const h1 = JSON.parse(p1.stdout).handoff;
  assert.deepEqual([h1.role, h1.audit.violations, h1.verify.exit, h1.files], ["lead-patch", 0, 0, ["src/a.mjs"]]);
  assert.match(git(fx.product, "log", "-1", "--format=%s"), /lead-patch - first patch/);
  assert.equal(fx.runPatch("--reason", "second", "--verify", "true", "--files", "src/b.mjs", "--json").status, 0);
  const p3 = fx.runPatch("--reason", "third", "--verify", "true", "--files", "src/c.mjs");
  assert.equal(p3.status, 2); assert.match(p3.stderr, /2\/2/);
  git(fx.product, "checkout", "-q", "main");
  const onProt = fx.runPatch("--reason", "wrong", "--verify", "true");
  assert.equal(onProt.status, 2); assert.match(onProt.stderr, /protected/);

  const e2e = makePatchFixture({ "src/a.mjs": "export const a = 1;\n" });
  const agOpts = { product: e2e.product, workspaces: [e2e.workspaces], allow: ["docs/", "AGENTS.md", "CLAUDE.md", "README.md"], format: "antigravity" };
  const callLead = (name, args) => refusal({ hookEventName: "PreToolUse", conversationId: "lead", cwd: e2e.product, toolCall: { name, argumentsJson: JSON.stringify(args) } }, agOpts);
  const editDenied = callLead("edit_file", { Path: join(e2e.product, "src/a.mjs"), Target: "a = 1", Replacement: "a = 2" });
  assert.ok(editDenied?.includes("src/a.mjs") && /product code/.test(editDenied));
  const patchPath = join(temp("lp-scratch-"), "micro.patch");
  assert.equal(callLead("write_file", { Path: patchPath, Content: "diff\n" }), null);
  assert.match(callLead("write_file", { Path: join(e2e.workspaces, "tasks/micro.patch") }), /--render-task/);
  writeFileSync(patchPath, "diff --git a/src/a.mjs b/src/a.mjs\n--- a/src/a.mjs\n+++ b/src/a.mjs\n@@ -1 +1 @@\n-export const a = 1;\n+export const a = 2;\n");
  const cmd = `node ${join(scripts, "self-loop.mjs")} patch --records ${e2e.records} --diff ${patchPath} --reason "micro fix" --verify "true"`;
  assert.equal(callLead("run_command", { CommandLine: cmd }), null);
  assert.ok(callLead("run_command", { CommandLine: `${cmd} && git push origin loop/v1` }));
  const diffRes = e2e.runPatch("--diff", patchPath, "--reason", "micro fix", "--verify", "true", "--json");
  assert.equal(diffRes.status, 0, diffRes.stderr);
  const parsed = JSON.parse(diffRes.stdout);
  assert.deepEqual([parsed.ok, parsed.handoff.id, parsed.handoff.diffMode, readFileSync(join(e2e.product, "src/a.mjs"), "utf8"), git(e2e.product, "log", "-1", "--format=%s")], [true, "LP-0001", true, "export const a = 2;\n", "loop(v1): lead-patch - micro fix"]);
  assert.match(parsed.handoff.diffSha256, /^[0-9a-f]{64}$/);
});

test("P-0024/TB-15: Lead blocks gh run watch and gh workflow run --watch/-w with zero false kills while leaving child worktrees unaffected", () => {
  const s = setup(), leadOpts = { ...s.opts, env: {} };
  const bash = (command, extra = {}) => refusal({ tool_name: "Bash", cwd: s.product, tool_input: { command }, ...extra }, leadOpts);
  const agRun = (CommandLine, extra = {}) => refusal({ hookEventName: "PreToolUse", conversationId: "lead", cwd: s.product, toolCall: { name: "run_command", argumentsJson: JSON.stringify({ CommandLine }) }, ...extra }, { ...leadOpts, format: "antigravity" });

  for (const cmd of [
    "gh run watch", "gh run watch 12345", "gh run watch 12345 --exit-status --interval 10",
    "gh -R example-org/example-app run watch 12345", "GH_TOKEN=tok /usr/local/bin/gh --repo=example-org/example-app run watch",
    "cd repo && command gh run watch 99", "env GH_HOST=github.com gh run watch", "(gh run watch 42)",
    "gh workflow run ci.yml --watch", "gh workflow run ci.yml -w",
    "gh workflow run -f env=prod ci.yml --watch=true", "gh -R example-org/example-app workflow run ci.yml -w",
  ]) {
    assert.ok(hasNoisyWatchCommand(cmd), cmd);
    const claudeRes = bash(cmd);
    assert.ok(claudeRes?.includes("ci-green.mjs") && claudeRes.includes("gh run view <id> --json status,conclusion,jobs"), cmd);
    assert.match(agRun(cmd), /ci-green\.mjs/, cmd);
  }

  for (const cmd of [
    "gh run view 12345 --json status,conclusion,jobs", "gh run list --limit 5",
    "gh workflow run ci.yml", "gh workflow run ci.yml --ref main", "gh workflow run ci.yml -f key=-w",
    "gh workflow run ci.yml --watch=false", "gh workflow run ci.yml -- --watch",
    "gh run watch --help", "gh run watch -h", "gh workflow run --watch --help",
    "echo 'gh run watch'", 'rg "gh run watch" scripts/', "echo ok # gh run watch",
    "cat <<'EOF'\ngh run watch\nEOF\n", "node scripts/ci-green.mjs --repo . --sha HEAD",
  ]) {
    assert.deepEqual([hasNoisyWatchCommand(cmd), bash(cmd), agRun(cmd)], [null, null, null], cmd);
  }

  assert.equal(bash("gh run watch 12345", { cwd: s.wt }), null);
  assert.equal(agRun("gh run watch 12345", { cwd: s.wt }), null);
  assert.equal(bash("gh workflow run ci.yml -w", { cwd: s.wt }), null);
  assert.equal(bash("gh run watch 12345", { agent_id: "subagent-1" }), null);
  assert.equal(agRun("gh run watch 12345", { parentConversationId: "lead-parent" }), null);
});

test("Lead writes denied in every configured workDir, including relative roots", () => {
  const a = loopProduct({ loop: { workDir: "../work", roleBoundaries: "enforced" } });
  const b = loopProduct();
  const store = ownerStore([{ name: "strict", records: a.records }, { name: "default", records: b.records }]);
  const write = (root, options = {}) => refusal({
    tool_name: "Edit", cwd: root, tool_input: { file_path: "work/tasks/input.md" },
  }, { ownerStore: store, ...options });
  assert.match(write(a.dir), /--render-task/);
  assert.match(write(a.dir, { ownerStore: null, records: a.records }), /--render-task/);
  assert.match(write(b.dir, { ownerStore: null, records: b.records, strictTasks: true }), /--render-task/);
  assert.match(write(b.dir), /--render-task/);
  assert.match(write(b.dir, { strictTasks: true }), /--render-task/);
  const s = setup(), h = makeAgHarness(s);
  const actor = h.prep("actor-strict", { role: "actor", nonce: "abcdabcdabcdabcd" });
  h.agOpts.strictTasks = true;
  assert.equal(h.agWrite(actor.tx, join(actor.ws, "out/report.md")), null);
});

test("records-only roots cover nested workspaces, link parents, missing leaves and every edit", () => {
  const a = loopProduct({ loop: { workDir: "../work", roleBoundaries: "off" } });
  const root = join(a.dir, "work"), scratch = temp("external-"), opts = { records: a.records };
  mkdirSync(join(root, "nested", "tasks"), { recursive: true });
  const alias = join(scratch, "alias"), dangling = join(scratch, "new");
  symlinkSync(join(root, "nested"), alias);
  symlinkSync(join(root, "tasks", "new"), dangling);
  symlinkSync(scratch, join(root, "escape"));
  const edit = (file_path, extra = {}) => refusal({ tool_name: "MultiEdit", cwd: scratch, tool_input: { file_path, ...extra } }, opts);
  for (const path of ["alias/tasks/new", "alias/../tasks/new", dangling, join(root, "escape", "file"), pathToFileURL(join(root, "tasks/a b")).href]) {
    assert.match(edit(path), /--render-task/);
    assert.match(edit("safe", { edits: [{ file_path: path }] }), /--render-task/);
    assert.match(edit("safe", { changes: { before: { move_path: path } } }), /--render-task/);
  }
  assert.equal(edit(join(root + "-other", "tasks", "x")), null);
  assert.equal(edit(join(a.product, "VERSION")), null);
  assert.match(edit(join(a.product, "README.md")), /product code/);
});
