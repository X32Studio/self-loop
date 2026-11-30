// D-0061, D-0016, design/suite-once.md#1, design/suite-once.md#2
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { auditAccess } from "../audit-access.mjs";
import { lookupSuiteReceipt, purgeTreeReceipts, stageSuiteWorkspace, suiteGreen, suiteStore } from "../suite-green.mjs";
import { git, repo, temp } from "./helpers.mjs";

process.env.SELF_LOOP_LOAD_DIR = temp("suite-once-load-");
const CMD = "node --test t.test.mjs";

function scriptedRepo({ failRuns = [], alwaysFail = false, delayMs = 0 } = {}) {
  const counterFile = join(temp("suite-once-cnt-"), "runs.log");
  const wait = delayMs > 0 ? `await new Promise(r => setTimeout(r, ${delayMs})); ` : "";
  const body = alwaysFail
    ? `appendFileSync(${JSON.stringify(counterFile)}, "run\\n"); ${wait}assert.equal(1, 2);`
    : `appendFileSync(${JSON.stringify(counterFile)}, "run\\n"); const n = readFileSync(${JSON.stringify(counterFile)}, "utf8").split("\\n").filter(Boolean).length; ${wait}assert.equal(failRuns.has(n), false);`;
  const dir = repo({
    VERSION: "0.1.0\n",
    "t.test.mjs": `import assert from "node:assert/strict";\nimport { appendFileSync, readFileSync } from "node:fs";\nimport test from "node:test";\nconst failRuns = new Set(${JSON.stringify(failRuns)});\ntest("run", async () => { ${body} });\n`,
  });
  const count = () => (existsSync(counterFile) ? readFileSync(counterFile, "utf8").split("\n").filter(Boolean).length : 0);
  const sha = git(dir, "rev-parse", "HEAD");
  const tree = git(dir, "rev-parse", `${sha}^{tree}`);
  const commit = (file, text, msg) => {
    writeFileSync(join(dir, file), text);
    git(dir, "add", file);
    git(dir, "commit", "-qm", msg);
    const s = git(dir, "rev-parse", "HEAD");
    return { sha: s, tree: git(dir, "rev-parse", `${s}^{tree}`) };
  };
  return { dir, sha, tree, storeDir: suiteStore(dir), count, commit };
}

const ensureWs = (dir, sha, ws = temp("ws-"), extra = {}) =>
  stageSuiteWorkspace({ repo: dir, sha, command: CMD, ws, mode: "ensure", format: "node-test", ...extra });
const keyHashOf = (key, tree = key.tree) => createHash("sha256").update(JSON.stringify([
  key.repository, tree, key.command, key.install ?? null, key.execution ?? null,
  [key.runtime?.node ?? null, key.runtime?.platform ?? null, key.runtime?.arch ?? null],
])).digest("hex");
const genDirsForTree = (storeDir, tree) => {
  const root = join(storeDir, ".gen");
  return existsSync(root) ? readdirSync(root).filter(n => n.startsWith(`${tree}-`)).map(n => join(root, n)) : [];
};
const isReadOnly = p => assert.equal(statSync(p).mode & 0o222, 0, p);
const parseOut = r => { assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout.trim()); };

function startStageEnsure(repoDir, sha, ws, nodeArgs = []) {
  const modUrl = pathToFileURL(join(process.cwd(), "scripts", "suite-green.mjs")).href;
  const code = [
    `import { stageSuiteWorkspace } from ${JSON.stringify(modUrl)};`,
    `const res = stageSuiteWorkspace({`,
    `  repo: ${JSON.stringify(repoDir)}, sha: ${JSON.stringify(sha)},`,
    `  command: ${JSON.stringify(CMD)}, ws: ${JSON.stringify(ws)},`,
    `  mode: "ensure", format: "node-test",`,
    `});`,
    `console.log(JSON.stringify({`,
    `  ok: res.ok, reused: res.reused,`,
    `  tree: res.receipt?.tree ?? null, stagedPath: res.stagedPath,`,
    `}));`,
  ].join("\n");
  const child = spawn(process.execPath, [...nodeArgs, "--input-type=module", "-e", code], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", d => { stdout += d; });
  child.stderr.on("data", d => { stderr += d; });
  const done = new Promise((res, rej) => { child.on("error", rej); child.on("close", (status, signal) => res({ status, signal, stdout, stderr })); });
  return { child, done };
}
const spawnEnsure = (repoDir, sha, ws) => startStageEnsure(repoDir, sha, ws).done;

async function waitUntil(pred, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() >= deadline) throw new Error(`timed out after ${timeoutMs}ms`);
    await new Promise(r => setTimeout(r, 10));
  }
}

async function waitStopped(proc, recordFile) {
  await waitUntil(() => {
    if (proc.child.exitCode !== null) throw new Error(`child exited early with ${proc.child.exitCode}`);
    if (!existsSync(recordFile)) return false;
    const st = spawnSync("ps", ["-o", "state=", "-p", String(proc.child.pid)], { encoding: "utf8" });
    return st.status === 0 && /^T/.test(st.stdout.trim());
  });
}

function makeLinkPausePreload(recordFile) {
  const file = join(temp("suite-once-preload-"), "pause-link.mjs");
  writeFileSync(file, [
    'import fs from "node:fs";', 'import { syncBuiltinESMExports } from "node:module";',
    'const targetRe = /[/\\\\]g1\\.claim$/;', "const origOpen = fs.openSync, origLink = fs.linkSync;", "let stopped = false;",
    "fs.openSync = function (path, flags, ...rest) {",
    '  const isExcl = (typeof flags === "string" && flags.includes("x")) || (typeof flags === "number" && (flags & fs.constants.O_EXCL) !== 0);',
    `  if (typeof path === "string" && targetRe.test(path) && isExcl) fs.writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify({ openExcl: true }));`,
    "  return origOpen.call(this, path, flags, ...rest);", "};",
    "fs.linkSync = function (existingPath, newPath) {",
    "  const res = origLink.call(this, existingPath, newPath);",
    '  if (!stopped && typeof newPath === "string" && targetRe.test(newPath)) {',
    '    stopped = true; const raw = fs.readFileSync(newPath, "utf8");',
    `    fs.writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify({ openExcl: false, bytes: Buffer.byteLength(raw), payload: JSON.parse(raw) }));`,
    '    process.kill(process.pid, "SIGSTOP");',
    "  }", "  return res;", "};", "syncBuiltinESMExports();", "",
  ].join("\n"));
  return pathToFileURL(file).href;
}

test("lookupSuiteReceipt resolves green receipts by exact tree, runtime, and intact log digest", () => {
  const { dir, sha, tree, count } = scriptedRepo();
  assert.equal(lookupSuiteReceipt({ repo: dir, sha, command: CMD }), null);
  assert.equal(lookupSuiteReceipt({ repo: dir, sha, command: "echo smoke" }), null);
  assert.equal(suiteGreen({ repo: dir, sha, command: CMD, format: "node-test" }).green, true);
  assert.equal(count(), 1);
  const hit = lookupSuiteReceipt({ repo: dir, sha, command: CMD, install: "" });
  assert.ok(hit);
  assert.deepEqual([hit.receipt.green, hit.receipt.tree, hit.receipt.sha, existsSync(hit.receiptPath), existsSync(hit.logPath)], [true, tree, sha, true, true]);
  assert.equal(lookupSuiteReceipt({ repo: dir, sha, command: CMD, runtime: { node: "v0.0.0-mismatch", platform: process.platform, arch: process.arch } }), null);
  writeFileSync(hit.logPath, gzipSync("corrupted log\n"));
  assert.equal(lookupSuiteReceipt({ repo: dir, sha, command: CMD }), null);
});

test("purgeTreeReceipts removes only receipts for target tree and defeats pre-poisoning", () => {
  const { dir, sha: baseSha, tree: baseTree, storeDir, count, commit } = scriptedRepo();
  assert.deepEqual(purgeTreeReceipts(dir, baseTree), { purged: 0 });
  assert.equal(suiteGreen({ repo: dir, sha: baseSha, command: CMD, format: "node-test" }).green, true);
  assert.equal(count(), 1);
  const { sha: targetSha, tree: targetTree } = commit("t.test.mjs", 'import test from "node:test";\ntest("next", () => {});\n', "second tree");
  const baseStored = JSON.parse(readFileSync(lookupSuiteReceipt({ repo: dir, sha: baseSha, command: CMD }).receiptPath, "utf8"));
  const forgedKey = { ...baseStored.key, tree: targetTree };
  const forgedDir = join(storeDir, keyHashOf(forgedKey));
  mkdirSync(forgedDir, { recursive: true });
  const logText = `$ ${CMD}\nℹ tests 1\nℹ pass 1\nℹ fail 0\nℹ cancelled 0\nexit 0\n`;
  writeFileSync(join(forgedDir, "9999-forged.log.gz"), gzipSync(logText));
  const forgedReceipt = {
    ...baseStored,
    sha: targetSha,
    tree: targetTree,
    key: forgedKey,
    green: true,
    exit: 0,
    reasons: [],
    log: { sha256: createHash("sha256").update(logText).digest("hex"), bytes: Buffer.byteLength(logText) },
  };
  writeFileSync(join(forgedDir, "9999-forged.json"), `${JSON.stringify(forgedReceipt, null, 1)}\n`);
  assert.ok(lookupSuiteReceipt({ repo: dir, sha: targetSha, command: CMD }));
  assert.deepEqual(purgeTreeReceipts(dir, targetTree), { purged: 1 });
  assert.equal(lookupSuiteReceipt({ repo: dir, sha: targetSha, command: CMD }), null);
  assert.ok(lookupSuiteReceipt({ repo: dir, sha: baseSha, command: CMD }));
  assert.equal(existsSync(forgedDir), false);
});

test("stageSuiteWorkspace enforces lookup vs ensure, read-only 0444 staging, outPrefix, and red refusal", () => {
  const { dir, sha, tree, count } = scriptedRepo();
  assert.throws(() => stageSuiteWorkspace({ repo: dir, sha, command: CMD, ws: temp("ws-bad-"), mode: "invalid" }), /lookup|ensure/);
  assert.deepEqual(stageSuiteWorkspace({ repo: dir, sha, command: CMD, ws: temp("ws-cold-"), mode: "lookup" }), { ok: true, reused: false, receipt: null, stagedPath: null });
  assert.equal(count(), 0);

  const wsEnsure = temp("ws-ensure-"), outPrefix = join(temp("ws-out-"), "evidence", "suite");
  const first = ensureWs(dir, sha, wsEnsure, { outPrefix });
  assert.deepEqual([first.ok, first.reused, first.receipt.tree, existsSync(`${outPrefix}.json`), existsSync(`${outPrefix}.log.gz`), count()], [true, false, tree, true, true, 1]);
  isReadOnly(first.stagedPath);
  isReadOnly(join(wsEnsure, "suite.log.gz"));
  const restaged = stageSuiteWorkspace({ repo: dir, sha, command: CMD, ws: wsEnsure, mode: "lookup" });
  assert.deepEqual([restaged.ok, restaged.reused, count()], [true, true, 1]);

  const { dir: redDir, sha: redSha, count: redCount } = scriptedRepo({ alwaysFail: true });
  const wsRed = temp("ws-red-"), red = ensureWs(redDir, redSha, wsRed);
  assert.deepEqual([red.ok, red.reused, Array.isArray(red.reasons) && red.reasons.length > 0, existsSync(join(wsRed, "suite-receipt.json")), redCount()], [false, false, true, false, 1]);
});

test("auditAccess flags exact stagedSuiteCommand on unchanged wt while allowing cd-outside mutations, writes, and targeted probes", () => {
  const ws = temp("audit-so-ws-"), wt = join(ws, "wt"), out = join(ws, "out");
  mkdirSync(wt, { recursive: true }); mkdirSync(out, { recursive: true });
  const stagedSuiteCommand = "node --test scripts/test";
  const audit = events => auditAccess([ws, wt], events, { tools: null, forbidden: [], cwd: wt, stagedSuiteCommand });

  const flagged = audit([{ id: "judge", event: { type: "assistant", message: { content: [
    { type: "tool_use", id: "w1", name: "Write", input: { file_path: join(out, "report.md") } },
    { type: "tool_use", id: "b1", name: "Bash", input: { command: `cd ${wt} && ${stagedSuiteCommand}` } },
  ] } } }]);
  assert.deepEqual([flagged.violations.length, flagged.duplicateSuiteRuns.length, flagged.flags.length], [0, 1, 1]);

  const assistant = (id, content) => ({ id, event: { type: "assistant", message: { content } } });
  const allowedCases = [
    [
      [assistant("judge", [{ type: "tool_use", id: "b2", name: "Bash", input: { command: `cd /tmp/mut-copy && ${stagedSuiteCommand}` } }])],
      false,
    ],
    [
      [assistant("actor", [
        { type: "tool_use", id: "e1", name: "Edit", input: { file_path: join(wt, "scripts/suite-green.mjs") } },
        { type: "tool_use", id: "b3", name: "Bash", input: { command: stagedSuiteCommand } },
      ])],
      true,
    ],
    [
      [
        assistant("judge", [{ type: "tool_use", id: "b4", name: "Bash", input: { command: stagedSuiteCommand } }]),
        { id: "judge", event: { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b4", is_error: true, content: "denied" }] } } },
      ],
      true,
    ],
    [
      [
        {
          id: "actor",
          event: {
            type: "PLANNER_RESPONSE",
            status: "DONE",
            tool_calls: [
              { name: "edit_file", args: { Path: join(wt, "scripts/audit-access.mjs") } },
              { name: "run_command", args: { CommandLine: stagedSuiteCommand } },
            ],
          },
        },
        { id: "actor", event: { type: "GENERIC", status: "DONE" } },
        { id: "actor", event: { type: "GENERIC", status: "DONE" } },
        { id: "actor", event: { type: "PLANNER_RESPONSE", status: "DONE" } },
      ],
      true,
    ],
    [
      [
        { id: "actor", event: { type: "item.completed", item: { type: "file_change", status: "completed", changes: [{ path: join(wt, "scripts/a.mjs") }] } } },
        { id: "actor", event: { type: "item.completed", item: { type: "command_execution", command: stagedSuiteCommand } } },
      ],
      true,
    ],
  ];
  for (const [events, checkFlags] of allowedCases) {
    const res = audit(events);
    assert.deepEqual(res.duplicateSuiteRuns, []);
    if (checkFlags) assert.equal(res.flags.length, 0);
  }
});

test("stageSuiteWorkspace serializes concurrent cold ensure calls per key and recovers from dead-PID, malformed, and red locks", async () => {
  const { dir, sha, tree, storeDir, count, commit } = scriptedRepo({ delayMs: 300 });
  const wsA = temp("ws-sf-a-"), wsB = temp("ws-sf-b-");
  const [pA, pB] = (await Promise.all([spawnEnsure(dir, sha, wsA), spawnEnsure(dir, sha, wsB)])).map(parseOut);
  assert.deepEqual([pA.ok, pB.ok, pA.tree, pB.tree, [pA.reused, pB.reused].sort(), count()], [true, true, tree, tree, [false, true], 1]);
  isReadOnly(join(wsA, "suite-receipt.json"));
  isReadOnly(join(wsB, "suite-receipt.json"));
  assert.deepEqual(readdirSync(storeDir).filter(n => n.endsWith(".lock")), []);

  const baseKey = JSON.parse(readFileSync(lookupSuiteReceipt({ repo: dir, sha, command: CMD }).receiptPath, "utf8")).key;
  const deadChild = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  for (const [step, lockBody, expectedCount] of [
    ["1", `${JSON.stringify({ pid: deadChild.pid, startedAt: "2026-01-01T00:00:00Z" })}\n`, 2],
    ["2", "{corrupt", 3],
  ]) {
    const { sha: s, tree: t } = commit("code.mjs", `export const step = ${step};\n`, `lock ${step}`);
    const lock = join(storeDir, `${keyHashOf(baseKey, t)}.lock`);
    writeFileSync(lock, lockBody);
    const rec = ensureWs(dir, s);
    assert.deepEqual([rec.ok, rec.reused, existsSync(lock), count()], [true, false, false, expectedCount]);
  }

  const { dir: redDir, sha: redSha, storeDir: redStore } = scriptedRepo({ alwaysFail: true });
  assert.equal(ensureWs(redDir, redSha).ok, false);
  assert.deepEqual(readdirSync(redStore).filter(n => n.endsWith(".lock")), []);
  assert.equal(ensureWs(redDir, redSha).ok, false);
});

test("stageSuiteWorkspace uses monotonic generation chain for concurrent red handoff, sequential retry, purge .gen cleanup, and EACCES/EPERM fail-closed", async () => {
  const { dir, sha, tree, storeDir, count, commit } = scriptedRepo({ failRuns: [1], delayMs: 350 });
  const wsList = ["a", "b", "c"].map(k => temp(`ws-red-sf-${k}-`));
  const pA = spawnEnsure(dir, sha, wsList[0]), pB = spawnEnsure(dir, sha, wsList[1]);
  await new Promise(r => setTimeout(r, 180));
  const parsed = (await Promise.all([pA, pB, spawnEnsure(dir, sha, wsList[2])])).map(parseOut);
  assert.deepEqual([parsed.map(p => [p.ok, p.tree]), parsed.map(p => p.reused).sort(), count()], [[[false, tree], [false, tree], [false, tree]], [false, true, true], 1]);
  for (const ws of wsList) assert.equal(existsSync(join(ws, "suite-receipt.json")), false);
  assert.deepEqual([lookupSuiteReceipt({ repo: dir, sha, command: CMD }), readdirSync(storeDir).filter(n => n.endsWith(".lock"))], [null, []]);
  const [genDir] = genDirsForTree(storeDir, tree);
  assert.ok(genDir && existsSync(join(genDir, "g1.claim")));
  assert.equal(JSON.parse(readFileSync(join(genDir, "g1.done.json"), "utf8")).green, false);

  const retryWs = temp("ws-red-retry-"), retry = ensureWs(dir, sha, retryWs);
  assert.deepEqual([retry.ok, retry.reused, count(), existsSync(join(genDir, "g1.claim")), existsSync(join(genDir, "g2.claim"))], [true, false, 2, true, true]);
  assert.equal(JSON.parse(readFileSync(join(genDir, "g2.done.json"), "utf8")).green, true);
  assert.ok(lookupSuiteReceipt({ repo: dir, sha, command: CMD }));
  isReadOnly(join(retryWs, "suite-receipt.json"));

  const { sha: otherSha, tree: otherTree } = commit("other.mjs", "export const other = 1;\n", "other tree");
  assert.equal(ensureWs(dir, otherSha).ok, true);
  assert.equal(genDirsForTree(storeDir, otherTree).length, 1);
  assert.deepEqual(purgeTreeReceipts(dir, tree), { purged: 1 });
  assert.deepEqual([genDirsForTree(storeDir, tree), genDirsForTree(storeDir, otherTree).length, lookupSuiteReceipt({ repo: dir, sha, command: CMD })], [[], 1, null]);
  assert.ok(lookupSuiteReceipt({ repo: dir, sha: otherSha, command: CMD }));

  const { dir: roDir, sha: roSha, storeDir: roStore, count: roCount } = scriptedRepo();
  mkdirSync(roStore, { recursive: true });
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    chmodSync(roStore, 0o555);
    try {
      assert.throws(() => ensureWs(roDir, roSha), /EACCES|EPERM/);
      assert.equal(roCount(), 0);
    } finally { chmodSync(roStore, 0o755); }
  }
});

test("monotonic generation chain recovers from SIGKILL across concurrent and already-enrolled waiters without duplicate runs", async () => {
  const { dir, sha, tree, storeDir, count } = scriptedRepo({ failRuns: [2], delayMs: 400 });
  const g1 = startStageEnsure(dir, sha, temp("ws-kill-g1-"));
  await waitUntil(() => count() >= 1);
  g1.child.kill("SIGKILL");
  assert.equal((await g1.done).signal, "SIGKILL");
  const [genDir] = genDirsForTree(storeDir, tree);
  assert.deepEqual([Boolean(genDir), existsSync(join(genDir, "g1.claim")), existsSync(join(genDir, "g1.done.json"))], [true, true, false]);

  const wsR1 = temp("ws-kill-r1-"), wsR2 = temp("ws-kill-r2-");
  const [p1, p2] = (await Promise.all([spawnEnsure(dir, sha, wsR1), spawnEnsure(dir, sha, wsR2)])).map(parseOut);
  assert.deepEqual([[p1.ok, p2.ok], [p1.reused, p2.reused].sort(), count()], [[false, false], [false, true], 2]);
  assert.deepEqual([lookupSuiteReceipt({ repo: dir, sha, command: CMD }), existsSync(join(wsR1, "suite-receipt.json")), existsSync(join(wsR2, "suite-receipt.json"))], [null, false, false]);
  assert.deepEqual([existsSync(join(genDir, "g1.claim")), existsSync(join(genDir, "g2.claim")), JSON.parse(readFileSync(join(genDir, "g2.done.json"), "utf8")).green, readdirSync(storeDir).filter(n => n.includes(".lock"))], [true, true, false, []]);

  const retryWs = temp("ws-kill-retry-"), retry = ensureWs(dir, sha, retryWs);
  assert.deepEqual([retry.ok, retry.reused, count(), existsSync(join(genDir, "g3.claim")), JSON.parse(readFileSync(join(genDir, "g3.done.json"), "utf8")).green], [true, false, 3, true, true]);
  isReadOnly(join(retryWs, "suite-receipt.json"));
  assert.equal(lookupSuiteReceipt({ repo: dir, sha, command: CMD })?.receipt?.tree, tree);

  const enr = scriptedRepo({ failRuns: [2], delayMs: 450 });
  const eg1 = startStageEnsure(enr.dir, enr.sha, temp("ws-enr-g1-"));
  await waitUntil(() => enr.count() >= 1);
  const wA = spawnEnsure(enr.dir, enr.sha, temp("ws-enr-a-")), wB = spawnEnsure(enr.dir, enr.sha, temp("ws-enr-b-"));
  await new Promise(r => setTimeout(r, 120));
  eg1.child.kill("SIGKILL");
  await eg1.done;
  const [eA, eB] = (await Promise.all([wA, wB])).map(parseOut);
  const [eGenDir] = genDirsForTree(enr.storeDir, enr.tree);
  assert.deepEqual([[eA.ok, eB.ok], [eA.reused, eB.reused].sort(), enr.count(), lookupSuiteReceipt({ repo: enr.dir, sha: enr.sha, command: CMD })], [[false, false], [false, true], 2, null]);
  assert.deepEqual([existsSync(join(eGenDir, "g1.claim")), existsSync(join(eGenDir, "g2.claim")), JSON.parse(readFileSync(join(eGenDir, "g2.done.json"), "utf8")).green], [true, true, false]);
});

test("atomic linkSync claim never exposes a 0-byte claim and survives >600ms SIGSTOP without duplicate execution", async t => {
  const { dir, sha, tree, storeDir, count } = scriptedRepo({ failRuns: [1], delayMs: 250 });
  const recordFile = join(temp("suite-once-rec-"), "claim-obs.json"), ws1 = temp("ws-stop-1-"), ws2 = temp("ws-stop-2-");
  const c1 = startStageEnsure(dir, sha, ws1, ["--import", makeLinkPausePreload(recordFile)]);
  t.after(() => { try { c1.child.kill("SIGCONT"); } catch {} });
  await waitStopped(c1, recordFile);

  const obs = JSON.parse(readFileSync(recordFile, "utf8"));
  const [genDir] = genDirsForTree(storeDir, tree);
  assert.deepEqual([obs.openExcl, obs.bytes > 0, obs.payload.pid, obs.payload.gen, typeof obs.payload.token], [false, true, c1.child.pid, 1, "string"]);
  assert.ok(genDir && statSync(join(genDir, "g1.claim")).size > 0);
  assert.equal(count(), 0);

  const c2 = startStageEnsure(dir, sha, ws2);
  await new Promise(r => setTimeout(r, 700));
  assert.deepEqual([existsSync(join(genDir, "g2.claim")), count()], [false, 0]);

  c1.child.kill("SIGCONT");
  const [p1, p2] = (await Promise.all([c1.done, c2.done])).map(parseOut);
  assert.deepEqual([[p1.ok, p2.ok], [p1.reused, p2.reused].sort(), count(), existsSync(join(genDir, "g2.claim")), readdirSync(genDir).filter(n => n.startsWith(".claim-"))], [[false, false], [false, true], 1, false, []]);
  assert.deepEqual([existsSync(join(ws1, "suite-receipt.json")), existsSync(join(ws2, "suite-receipt.json")), lookupSuiteReceipt({ repo: dir, sha, command: CMD })], [false, false, null]);

  const retryWs = temp("ws-stop-retry-"), retry = ensureWs(dir, sha, retryWs);
  assert.deepEqual([retry.ok, retry.reused, count(), existsSync(join(genDir, "g2.claim")), JSON.parse(readFileSync(join(genDir, "g2.done.json"), "utf8")).green], [true, false, 2, true, true]);
  isReadOnly(join(retryWs, "suite-receipt.json"));
});

test("generation fencing refuses execution and publication when superseded, and corrupt claims fail closed", async t => {
  const exec = scriptedRepo({ delayMs: 50 }), execRec = join(temp("suite-once-fexec-"), "obs.json"), wsExec = temp("ws-fexec-");
  const cExec = startStageEnsure(exec.dir, exec.sha, wsExec, ["--import", makeLinkPausePreload(execRec)]);
  t.after(() => { try { cExec.child.kill("SIGCONT"); } catch {} });
  await waitStopped(cExec, execRec);
  const [execGenDir] = genDirsForTree(exec.storeDir, exec.tree);
  writeFileSync(join(execGenDir, "g2.claim"), `${JSON.stringify({ pid: process.pid, gen: 2, token: "fence-exec", startedAt: new Date().toISOString() })}\n`);
  cExec.child.kill("SIGCONT");
  const execRes = await cExec.done;
  assert.notEqual(execRes.status, 0);
  assert.match(execRes.stderr, /fenced before execution/);
  assert.deepEqual([exec.count(), existsSync(join(execGenDir, "g1.done.json")), existsSync(join(wsExec, "suite-receipt.json")), lookupSuiteReceipt({ repo: exec.dir, sha: exec.sha, command: CMD })], [0, false, false, null]);

  const pub = scriptedRepo({ delayMs: 400 }), wsPub = temp("ws-fpub-");
  const cPub = startStageEnsure(pub.dir, pub.sha, wsPub);
  await waitUntil(() => pub.count() >= 1);
  const [pubGenDir] = genDirsForTree(pub.storeDir, pub.tree);
  writeFileSync(join(pubGenDir, "g2.claim"), `${JSON.stringify({ pid: process.pid, gen: 2, token: "fence-pub", startedAt: new Date().toISOString() })}\n`);
  const pubRes = await cPub.done;
  assert.notEqual(pubRes.status, 0);
  assert.match(pubRes.stderr, /fenced before publication/);
  assert.deepEqual([existsSync(join(pubGenDir, "g1.done.json")), existsSync(join(wsPub, "suite-receipt.json")), lookupSuiteReceipt({ repo: pub.dir, sha: pub.sha, command: CMD })], [false, false, null]);

  const bad = scriptedRepo();
  assert.equal(ensureWs(bad.dir, bad.sha).ok, true);
  const [badGenDir] = genDirsForTree(bad.storeDir, bad.tree);
  purgeTreeReceipts(bad.dir, bad.tree);
  mkdirSync(badGenDir, { recursive: true });
  writeFileSync(join(badGenDir, "g1.claim"), "");
  assert.throws(() => ensureWs(bad.dir, bad.sha), /invalid suite claim/);
  assert.equal(bad.count(), 1);
});

test("D-0064 T6: VERSION-only commits hit codeTree reuse while real code changes trigger a fresh suite run", () => {
  const { dir, sha: baseSha, count, commit } = scriptedRepo();
  const first = ensureWs(dir, baseSha);
  assert.deepEqual([first.ok, first.reused, count()], [true, false, 1]);

  const { sha: verSha, tree: verTree } = commit("VERSION", "0.1.1\n", "bump VERSION only");
  const hit = lookupSuiteReceipt({ repo: dir, sha: verSha, command: CMD });
  assert.ok(hit);
  assert.deepEqual([hit.receipt.sha, hit.receipt.tree, hit.receipt.versionVaried], [verSha, verTree, "0.1.1"]);
  const reused = ensureWs(dir, verSha);
  assert.deepEqual([reused.ok, reused.reused, reused.receipt.tree, count()], [true, true, verTree, 1]);

  const { sha: codeSha } = commit("feature.mjs", "export const feature = 1;\n", "real code change");
  assert.equal(lookupSuiteReceipt({ repo: dir, sha: codeSha, command: CMD }), null);
  const fresh = ensureWs(dir, codeSha);
  assert.deepEqual([fresh.ok, fresh.reused, count()], [true, false, 2]);
});
