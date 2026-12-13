import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { json, jsonl, jsonOutput, options, output, put, skill, status, world } from "./fixture.mjs";
import { loopWorld, phase } from "./loop-world-fixture.mjs";
import { now } from "./scenario.mjs";

const GUARD = join(skill, "scripts/lead-guard.mjs");

const DELEGATION_CASES = [
  { tool: "create_agent", makeArgs: p => ({ initialPrompt: p }) },
  { tool: "mcp_paseo_create_agent", makeArgs: p => ({ initialPrompt: p }) },
  { tool: "mcp__paseo__create_agent", makeArgs: p => ({ initialPrompt: p }) },
  { tool: "Agent", makeArgs: p => ({ description: "actor", prompt: p }) },
  { tool: "spawn_agent", makeArgs: p => ({ message: p }) },
  { tool: "invoke_subagent", makeArgs: p => ({ TypeName: "self", Role: "Actor", Prompt: p }) },
  { tool: "run_workflow", makeArgs: p => ({ Description: "run", Script: p }) },
  { tool: "swarm", makeArgs: p => ({ action: "add", name: "actor-a", brief: p }) },
];

function setup(t) {
  const w = world(t);
  const product = w.repo(join(w.dir, "product"), {
    "src/a.mjs": "export const a = 1;\n",
    "scripts/foo.mjs": "export const foo = 1;\n",
    "docs/GUIDE.md": "# Guide\n",
    "AGENTS.md": "# Agents\n",
    "VERSION": "0.8.0\n",
  });
  const head = w.git(product, "rev-parse", "HEAD");
  const workspaces = join(w.dir, "work");
  mkdirSync(workspaces, { recursive: true });
  const env = {
    PATH: process.env.PATH,
    HOME: w.home,
    XDG_CONFIG_HOME: join(w.home, ".config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    LC_ALL: "C",
  };

  const makePrepared = (name, {
    root = workspaces,
    role = "actor",
    round = 20,
    step = `${role}-a`,
    nonce,
    withWorktree = role !== "reviewer",
    recorded = false,
    cancelled = false,
    omitCallJson = false,
  }) => {
    const ws = join(root, name);
    mkdirSync(join(ws, "out"), { recursive: true });
    let wt = null;
    if (role === "reviewer") {
      mkdirSync(join(ws, "purpose"), { recursive: true });
      mkdirSync(join(ws, "records"), { recursive: true });
    } else if (withWorktree) {
      wt = join(ws, "wt");
      w.git(product, "worktree", "add", "-q", "--detach", wt, head);
    } else {
      wt = join(ws, "wt");
    }
    const id = `R-${String(round).padStart(4, "0")}-${step}`;
    const prompt = `self-loop call ${id} · nonce ${nonce}\n\nWork in ${wt ?? ws}.\n`;
    writeFileSync(join(ws, "child-prompt.md"), prompt);
    if (!omitCallJson) {
      const ctx = {
        version: 2,
        role,
        round,
        step,
        phase: "v1",
        task: "features: F-0008\n",
        features: ["F-0008"],
        id,
        record: `rounds/${String(round).padStart(4, "0")}-${step}.md`,
        view: head,
        briefs: ["engines/shared.md", `engines/${role}.md`],
        base: head,
        branch: "loop/v1",
        commits: role === "critic" || role === "actor",
        extraKinds: [],
        ws,
        wt: role === "reviewer" ? null : wt,
        owns: role === "actor" ? ["scripts/"] : [],
        agent: { runner: "paseo", provider: "antigravity", model: "gemini-2.5-pro" },
        nonce,
        preparedAt: 1795518506000,
        ...(recorded ? { recorded: true } : {}),
        ...(cancelled ? { cancelled: true } : {}),
      };
      writeFileSync(join(ws, "call.json"), `${JSON.stringify(ctx, null, 1)}\n`);
    }
    return { ws, wt, id, nonce, prompt };
  };

  const invoke = (rawInput, harness = "claude") => {
    const argv = [
      GUARD,
      ...(harness === "antigravity" ? ["--harness", "antigravity"] : []),
      "--product", product,
      "--workspaces", workspaces,
    ];
    return spawnSync(process.execPath, argv, { ...options, env, cwd: w.outside, input: rawInput });
  };

  const claude = (tool, toolInput, cwd = product) =>
    invoke(JSON.stringify({ hookEventName: "PreToolUse", cwd, tool_name: tool, tool_input: toolInput }), "claude");

  const ag = (tool, args, cwd = product) =>
    invoke(JSON.stringify({ hookEventName: "PreToolUse", conversationId: "conv-lead", cwd, toolCall: { name: tool, args } }), "antigravity");

  return { w, product, head, workspaces, makePrepared, invoke, claude, ag };
}

function assertClaudeDeny(res, label) {
  assert.equal(res.status, 0, `${label}: expected exit 0, got ${res.status} (${res.stderr})`);
  let parsed;
  try { parsed = JSON.parse(res.stdout); } catch (e) {
    assert.fail(`${label}: expected JSON deny on stdout, got ${JSON.stringify(res.stdout)} (${e.message})`);
  }
  const out = parsed?.hookSpecificOutput;
  assert.equal(out?.hookEventName, "PreToolUse", label);
  assert.equal(out?.permissionDecision, "deny", label);
  assert.match(String(out?.permissionDecisionReason ?? ""), /^lead-guard:/, label);
}

function assertAgDeny(res, label) {
  assert.equal(res.status, 0, `${label}: expected exit 0, got ${res.status} (${res.stderr})`);
  let parsed;
  try { parsed = JSON.parse(res.stdout); } catch (e) {
    assert.fail(`${label}: expected JSON deny on stdout, got ${JSON.stringify(res.stdout)} (${e.message})`);
  }
  assert.equal(parsed?.decision, "deny", label);
  assert.match(String(parsed?.reason ?? ""), /^lead-guard:/, label);
}

function assertAllow(res, label) {
  assert.equal(res.status, 0, `${label}: expected exit 0, got ${res.status} (${res.stderr})`);
  assert.equal(res.stdout, "", `${label}: expected empty pass-through stdout, got ${JSON.stringify(res.stdout)}`);
}

test("DG-01 [delegation, fresh] (loss: false-verdict): raw delegation tools without nonce are denied in Claude and Antigravity", t => {
  const s = setup(t);
  const rawPrompt = "Implement scripts/foo.mjs directly without call.mjs --prepare.";
  for (const { tool, makeArgs } of DELEGATION_CASES) {
    assertClaudeDeny(s.claude(tool, makeArgs(rawPrompt)), `claude no-nonce ${tool}`);
    assertAgDeny(s.ag(tool, makeArgs(rawPrompt)), `antigravity no-nonce ${tool}`);
  }
  assertClaudeDeny(s.claude("run_workflow", { Description: "bypass", ScriptPath: "/tmp/wf.py" }), "claude run_workflow ScriptPath");
  assertAgDeny(s.ag("run_workflow", { Description: "bypass", ScriptPath: "/tmp/wf.py" }), "antigravity run_workflow ScriptPath");
});

test("DG-02 [delegation, fresh] (loss: false-verdict): fabricated 16-hex nonce, prefix nonce, multi-thread partial nonce, and outside-workspaces call.json are denied", t => {
  const s = setup(t);
  const live = s.makePrepared("0020-actor-a-live", { nonce: "a1b2c3d4e5f60718" });
  const rogue = s.makePrepared("rogue-ws", { root: join(s.w.outside, "rogue"), nonce: "cafebabe12345678" });

  const badPrompts = [
    ["fabricated-16hex", "self-loop call R-0020-actor-a · nonce deadbeef01234567\nEdit scripts/foo.mjs."],
    ["truncated-prefix", `self-loop call R-0020-actor-a · nonce ${live.nonce.slice(0, 14)}\nEdit scripts/foo.mjs.`],
    ["outside-workspaces", `self-loop call R-0020-actor-a · nonce ${rogue.nonce}\nEdit scripts/foo.mjs.`],
  ];
  for (const [kind, badPrompt] of badPrompts) {
    for (const { tool, makeArgs } of DELEGATION_CASES) {
      assertClaudeDeny(s.claude(tool, makeArgs(badPrompt)), `claude ${kind} ${tool}`);
      assertAgDeny(s.ag(tool, makeArgs(badPrompt)), `antigravity ${kind} ${tool}`);
    }
  }

  for (const tool of ["create_agent", "mcp_paseo_create_agent", "mcp__paseo__create_agent"]) {
    const missing = { title: "actor-a", provider: "antigravity" };
    assertClaudeDeny(s.claude(tool, missing), `claude missing initialPrompt ${tool}`);
    assertAgDeny(s.ag(tool, missing), `antigravity missing initialPrompt ${tool}`);
  }
});

test("DG-03 [delegation, fresh] (loss: false-verdict): nonces from recorded, cancelled, or missing-call.json workspaces are denied", t => {
  const s = setup(t);
  const recClean = s.makePrepared("0020-actor-rec-clean", { nonce: "1010101010101010", withWorktree: false, recorded: true });
  const recFlag = s.makePrepared("0020-actor-rec-flag", { nonce: "2020202020202020", withWorktree: true, recorded: true });
  const cancelledClean = s.makePrepared("0020-actor-cancel-clean", { nonce: "3030303030303030", withWorktree: false, cancelled: true });
  const cancelledFlag = s.makePrepared("0020-actor-cancel-flag", { nonce: "4040404040404040", withWorktree: true, cancelled: true });
  const noManifest = s.makePrepared("0020-actor-no-manifest", { nonce: "5050505050505050", withWorktree: true, omitCallJson: true });
  const goneWt = s.makePrepared("0020-actor-gone-wt", { nonce: "6060606060606060", withWorktree: true });
  s.w.git(s.product, "worktree", "remove", "--force", goneWt.wt);
  rmSync(goneWt.wt, { recursive: true, force: true });

  const deadCases = [
    ["recorded-no-wt", recClean.prompt],
    ["recorded-flag", recFlag.prompt],
    ["cancelled-no-wt", cancelledClean.prompt],
    ["cancelled-flag", cancelledFlag.prompt],
    ["missing-call-json", noManifest.prompt],
    ["missing-wt", goneWt.prompt],
  ];

  for (const [kind, prompt] of deadCases) {
    for (const { tool, makeArgs } of DELEGATION_CASES) {
      assertClaudeDeny(s.claude(tool, makeArgs(prompt)), `claude ${kind} ${tool}`);
      assertAgDeny(s.ag(tool, makeArgs(prompt)), `antigravity ${kind} ${tool}`);
    }
  }
});

test("DG-04 [delegation, fresh] (loss: stuck): live unrecorded call.json nonce allows all delegation tools in Claude and Antigravity", t => {
  const s = setup(t);
  const liveActor = s.makePrepared("0020-actor-a-live", { role: "actor", step: "actor-a", nonce: "1122334455667788" });
  const liveReviewer = s.makePrepared("0020-reviewer-frame-live", { role: "reviewer", step: "reviewer-frame", nonce: "abcdef0123456789" });

  for (const { tool, makeArgs } of DELEGATION_CASES) {
    assertAllow(s.claude(tool, makeArgs(liveActor.prompt)), `claude live actor ${tool}`);
    assertAllow(s.ag(tool, makeArgs(liveActor.prompt)), `antigravity live actor ${tool}`);
  }
  assertAllow(s.claude("Agent", { description: "reviewer", prompt: liveReviewer.prompt }), "claude live reviewer");
  assertAllow(s.ag("invoke_subagent", { TypeName: "self", Role: "Reviewer", Prompt: liveReviewer.prompt }), "antigravity live reviewer");
});

test("DG-05 [workspace-writes, fresh] (loss: wrong-result): --workspaces write pass-through allows <workDir>/tasks/ only and denies wt, manual worktrees, call.json, and out/report.md", t => {
  const s = setup(t);
  const actor = s.makePrepared("0020-actor-a-abc", { nonce: "778899aabbccddee" });
  const manualWt = join(s.workspaces, "wt-manual");
  s.w.git(s.product, "worktree", "add", "-q", "--detach", manualWt, s.head);

  assertAllow(s.claude("Write", { file_path: join(s.workspaces, "tasks", "R-0020-actor-a.md"), content: "features: F-0008\n" }), "claude tasks write");
  assertAllow(s.ag("write_file", { Path: join(s.workspaces, "tasks", "R-0020-actor-a.md"), Content: "features: F-0008\n" }), "ag tasks write_file");
  assertAllow(s.ag("write_file", { Path: join(s.workspaces, "tasks", "wave1", "R-0020-actor-a.md"), Content: "features: F-0008\n" }), "ag nested tasks write_file");

  const forbidden = [
    ["actor-wt-new", join(actor.wt, "scripts/foo.mjs")],
    ["actor-wt-tracked", join(actor.wt, "src/a.mjs")],
    ["manual-wt-new", join(manualWt, "scripts/foo.mjs")],
    ["manual-wt-tracked", join(manualWt, "src/a.mjs")],
    ["call-json", join(actor.ws, "call.json")],
    ["out-report", join(actor.ws, "out/report.md")],
    ["tasks-traversal", join(s.workspaces, "tasks", "..", "0020-actor-a-abc", "call.json")],
    ["tasks-sibling-prefix", join(s.workspaces, "tasks-evil", "payload.md")],
  ];

  for (const [kind, target] of forbidden) {
    assertClaudeDeny(s.claude("Write", { file_path: target, content: "x\n" }), `claude Write ${kind}`);
    assertClaudeDeny(s.claude("Edit", { file_path: target, old_string: "a", new_string: "b" }), `claude Edit ${kind}`);
    assertAgDeny(s.ag("write_file", { Path: target, Content: "x\n" }), `ag write_file ${kind}`);
    assertAgDeny(s.ag("edit_file", { Path: target, Target: "a", Replacement: "b" }), `ag edit_file ${kind}`);
  }
  assertAgDeny(s.ag("write_to_file", { TargetFile: pathToFileURL(join(actor.ws, "out/report.md")).href }), "ag file:// out/report.md");
});

test("DG-06 [shell-push, fresh] (loss: false-verdict / stuck): git push hook-bypass flags are denied while read-only and gated commands pass", t => {
  const s = setup(t);
  const deniedCmds = [
    "git push --no-verify origin loop/v1",
    "git -c core.hooksPath=/dev/null push origin loop/v1",
    "git -c core.hooksPath=/tmp/empty push -n origin loop/v1",
    "git -c core.hooksPath=/dev/null --no-pager push --no-verify origin loop/v1",
    "git --exec-path=/usr/lib/git-core push --no-verify origin loop/v1",
    `cd /tmp && git -C ${s.product} -c core.hooksPath=/dev/null push origin loop/v1`,
  ];
  for (const cmd of deniedCmds) {
    assertClaudeDeny(s.claude("Bash", { command: cmd }), `claude Bash ${cmd}`);
    assertAgDeny(s.ag("run_command", { CommandLine: cmd }), `ag run_command ${cmd}`);
    assertAgDeny(s.ag("shell_exec", { command: cmd }), `ag shell_exec ${cmd}`);
  }

  const allowedCmds = [
    "git status",
    "git log --oneline -5",
    "node scripts/self-loop.mjs next",
    "node scripts/gated-push.mjs --repo . --branch loop/v1 --suite-receipt receipt.json",
    "rg 'core.hooksPath' docs/",
    "git -c core.hooksPath=/dev/null status",
  ];
  for (const cmd of allowedCmds) {
    assertAllow(s.claude("Bash", { command: cmd }), `claude allow ${cmd}`);
    assertAllow(s.ag("run_command", { CommandLine: cmd }), `ag allow ${cmd}`);
  }
});

test("DG-07 [fail-closed, fresh] (loss: wrong-result): corrupt or truncated hook stdin emits deny rather than silent pass-through", t => {
  const s = setup(t);
  for (const corrupt of ["{not-json", "{truncated"]) {
    assertAgDeny(s.invoke(corrupt, "antigravity"), `ag corrupt ${corrupt}`);
    assertClaudeDeny(s.invoke(corrupt, "claude"), `claude corrupt ${corrupt}`);
  }
});

test("R90-C5-02 [ordered] flow: lead attempts tasks/ write under --strict-tasks and loop.json roleBoundaries enforced while default keeps D-0060 | loss: wrong-result", t => {
  const s = setup(t);
  const target = join(s.workspaces, "tasks", "R-0090-actor-a.md");
  const claudeWrite = JSON.stringify({ hookEventName: "PreToolUse", cwd: s.product, tool_name: "Write", tool_input: { file_path: target, content: "x\n" } });
  const agWrite = JSON.stringify({ hookEventName: "PreToolUse", conversationId: "conv-lead", cwd: s.product, toolCall: { name: "write_file", args: { Path: target, Content: "x\n" } } });
  const runGuard = (raw, extraArgs = [], harness = "claude") => spawnSync(process.execPath, [
    GUARD, ...(harness === "antigravity" ? ["--harness", "antigravity"] : []),
    "--product", s.product, "--workspaces", s.workspaces, ...extraArgs,
  ], { ...options, cwd: s.w.outside, input: raw, env: { PATH: process.env.PATH, HOME: s.w.home, LC_ALL: "C" } });
  assertAllow(runGuard(claudeWrite, [], "claude"), "default claude tasks allow");
  assertAllow(runGuard(agWrite, [], "antigravity"), "default ag tasks allow");
  assertClaudeDeny(runGuard(claudeWrite, ["--strict-tasks"], "claude"), "strict-tasks claude deny");
  assertAgDeny(runGuard(agWrite, ["--strict-tasks"], "antigravity"), "strict-tasks ag deny");
  const rec = s.w.repo(join(s.w.dir, "rec-enforced"), {
    "loop.json": json({ product: s.product, records: join(s.w.dir, "rec-enforced"), workDir: s.workspaces, phase: "v1", roleBoundaries: "enforced", briefs: {}, agents: {} }),
  });
  assertClaudeDeny(runGuard(claudeWrite, ["--records", rec], "claude"), "enforced loop.json claude deny");
  assertAgDeny(runGuard(agWrite, ["--records", rec], "antigravity"), "enforced loop.json ag deny");
});

function codexReviewerWorld(t, name, reviewerAgent) {
  const w = loopWorld(t);
  const p = phase(w, name, {
    files: { "src/a.mjs": "export const a = 1;\n", "README.md": "# Demo\n" },
    agents: { reviewer: reviewerAgent },
  });
  const task = put(w.dir, `${name}-rev.md`, "Inspect the codebase.\nfeatures: none\n");
  const prep = (step, round, extra = ["--prepare"]) =>
    w.run("call.mjs", [p.config, "reviewer", "--round", String(round), "--step", step, "--task", task, ...extra]);
  const codexRec = (pr, { session, cwd = pr.ws, commands = [], fileChanges = [], extraRows = [] }) => {
    put(pr.ws, "out/report.md", "Audit report.\n");
    const items = [
      ...commands.map((cmd, i) => ({
        timestamp: now, type: "event_msg",
        payload: { type: "item_completed", item: { type: "CommandExecution", id: `cmd-${i}`, command: ["bash", "-lc", cmd], exit_code: 0 } },
      })),
      ...fileChanges.map((fc, i) => ({
        timestamp: now, type: "event_msg",
        payload: { type: "item_completed", item: { type: "FileChange", id: `fc-${i}`, status: "completed", changes: [{ path: fc }] } },
      })),
      ...extraRows,
    ];
    const tr = put(w.dir, `${session}.jsonl`, jsonl(
      { timestamp: now, type: "session_meta", payload: { cwd, id: session } },
      { timestamp: now, type: "event_msg", payload: { type: "user_message", message: pr.prompt } },
      ...items,
      { timestamp: now, type: "event_msg", payload: { type: "task_complete" } },
    ));
    return w.run("call.mjs", [p.config, "record", "--ws", pr.ws, "--session", session, "--transcript", tr]);
  };
  return { w, p, task, prep, codexRec };
}

test("R90-C11-01 [ordered] flow: codex reviewers without opt-in stay refused (exit 64), while shell-read-audit allows orca:codex prepare and records a read-only idiom corpus | loss: disclosure", t => {
  for (const [label, agent, extra] of [
    ["plain-codex", { runner: "codex", model: "gpt-5.4" }, ["--dry-run"]],
    ["paseo-codex", { runner: "paseo", provider: "codex", model: "gpt-5.4" }, ["--prepare"]],
    ["orca-codex", { runner: "orca", provider: "codex", model: "gpt-5.4" }, ["--prepare"]],
  ]) {
    const c = codexReviewerWorld(t, `c11-def-${label}`, agent);
    status(c.prep("reviewer-frame-def", 2, extra), 64);
  }
  const orcaOpt = codexReviewerWorld(t, "c11-orca-opt", { runner: "orca", provider: "codex", model: "gpt-5.4", confinement: "shell-read-audit" });
  const orcaPrep = jsonOutput(orcaOpt.prep("reviewer-architecture-orca", 2));
  assert.ok(orcaPrep.ws && orcaPrep.wt, json(orcaPrep));
  const c = codexReviewerWorld(t, "c11-ok", { runner: "paseo", provider: "codex", model: "gpt-5.4", confinement: "shell-read-audit" });
  const pr = jsonOutput(c.prep("reviewer-architecture-ok", 2));
  const corpus = [
    `cd ${pr.wt} && rg 'export' src/a.mjs | head -n 5`,
    `cd ${pr.wt} && grep -n 'a' src/a.mjs && sed -n '1,5p' src/a.mjs && nl -ba README.md | wc -l`,
    `cd ${pr.ws} && ls records && cat records/INDEX.md | head -n 10`,
    `find ${pr.wt} -maxdepth 2 -type f`,
    `git -C ${pr.wt} show HEAD:src/a.mjs && git -C ${pr.wt} log -n 1 && git -C ${pr.wt} diff && git -C ${pr.wt} ls-files`,
    `cat > ${pr.ws}/out/report.md <<'EOF'\n# Audit\nEOF`,
    "orca orchestration send --from term_1 --type worker_done --subject done --body 'audit complete' --task-id task_1 --dispatch-id ctx_1 --outcome succeeded",
  ];
  const rec = jsonOutput(c.codexRec(pr, { session: "s-c11-ok", cwd: pr.ws, commands: corpus }));
  assert.equal(rec.audit?.violations, 0, json(rec));
});

test("R90-C11-02 [fresh] flow: shell-read-audit refuses out-of-root cwd, expansions, substitutions, brace/dotglob escapes, interpreters, traversals, escaping symlinks, writes outside out/, unmappable tools, view tamper, and dirty wt with exit 6 | loss: disclosure", t => {
  const c = codexReviewerWorld(t, "c11-esc", { runner: "paseo", provider: "codex", model: "gpt-5.4", confinement: "shell-read-audit" });
  const secret = put(c.w.outside, "secret.txt", "TOP_SECRET\n");
  const escapes = [
    ["outside-cwd-rel", pr => ({ cwd: c.w.outside, commands: ["cat secret.txt"] })],
    ["tilde-op", () => ({ commands: ["cat ~/.gitconfig"] })],
    ["dollar-home", () => ({ commands: ["cat $HOME/.gitconfig"] })],
    ["brace-var", () => ({ commands: ["cat ${HOME}/.gitconfig"] })],
    ["cmd-subst", pr => ({ commands: [`cat $(echo ${secret})`] })],
    ["python3", () => ({ commands: ["python3 -c 'print(1)'"] })],
    ["node-eval", () => ({ commands: ["node -e 'console.log(1)'"] })],
    ["sh-c", () => ({ commands: ["sh -c 'ls'"] })],
    ["dotdot", pr => ({ commands: [`cat ${pr.ws}/../outside/secret.txt`] })],
    ["brace-parent-escape", pr => ({ commands: [`grep -rn TOP_SECRET ${pr.ws}/.{.,out}`] })],
    ["dotglob-parent-escape", pr => ({ commands: [`ls ${pr.ws}/.*`] })],
    ["chained-orca-complete", pr => ({ commands: [`orca orchestration send --from term_1 --type worker_done --subject done --body ok --task-id t1 --dispatch-id d1 --outcome succeeded && cat ${secret}`] })],
    ["symlink-escape", pr => {
      const link = join(pr.ws, "out", "esc-link.txt");
      symlinkSync(secret, link);
      return { commands: [`cat ${link}`] };
    }],
    ["git-c-outside", () => ({ commands: [`git -C ${c.p.records} log -n 1`] })],
    ["sed-inplace", pr => ({ commands: [`sed -i 's/a/b/' ${pr.ws}/records/INDEX.md`] })],
    ["tee-outside-out", pr => ({ commands: [`cat ${pr.ws}/records/INDEX.md | tee ${pr.ws}/records/leak.md`] })],
    ["redir-outside-out", pr => ({ commands: [`cat ${pr.ws}/records/INDEX.md > ${pr.ws}/records/leak.md`] })],
    ["file-change-outside", pr => ({ fileChanges: [join(pr.ws, "records/INDEX.md")] })],
    ["unmappable-tool", () => ({ extraRows: [{ timestamp: now, type: "response_item", payload: { type: "custom_tool_call", call_id: "c-bad", name: "apply_patch", input: "*** Begin Patch" } }] })],
  ];
  for (const [idx, [label, build]] of escapes.entries()) {
    const pr = jsonOutput(c.prep(`reviewer-frame-${String.fromCharCode(97 + idx)}`, 2 + idx));
    const spec = build(pr);
    const res = c.codexRec(pr, { session: `s-esc-${idx}`, ...spec });
    status(res, 6);
    assert.ok(output(res).trim().length > 0, `${label}: expected diagnostic naming offending command`);
  }
  const viewPr = jsonOutput(c.prep("reviewer-frame-tamper", 30));
  writeFileSync(join(viewPr.ws, "records/INDEX.md"), "# tampered\n");
  status(c.codexRec(viewPr, { session: "s-esc-view", commands: [`cat ${viewPr.ws}/records/INDEX.md`] }), 6);
  const wtPr = jsonOutput(c.prep("reviewer-architecture-dirty", 31));
  writeFileSync(join(wtPr.wt, "src/a.mjs"), "export const a = 999;\n");
  status(c.codexRec(wtPr, { session: "s-esc-wt", commands: [`cat ${wtPr.wt}/src/a.mjs`] }), 6);
});
