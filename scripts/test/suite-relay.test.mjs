// F-0016, P-0016, F-0021, D-0016, D-0061, D-0064, R-0056-judge-frame-velocity
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  discoverSuiteFiles, fileCheckpointPath, purgeRelayForTree, readFileCheckpoint, RELAY_DIR,
  relayRuntimeKey, relayStoreRoot, runSuiteWithRelay, verifyFileCheckpoint, withGitNoMaintenance, writeFileCheckpoint,
} from "../lib/suite-relay.mjs";
import { codeTreeOf, lookupSuiteReceipt, pruneSuiteStore, purgeTreeReceipts, suiteGreen, suiteStore } from "../suite-green.mjs";
import { commitAll, git, repo, runNode, sha256, temp, writeFiles } from "./helpers.mjs";

process.env.SELF_LOOP_LOAD_DIR = temp("suite-relay-load-");
delete process.env.SELF_LOOP_RELAY_DIR;

const CMD = "node --test scripts/test";
const countLines = p => (existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).length : 0);

function relayFixture({ failBOnRun = 1 } = {}) {
  const stateDir = temp("suite-relay-state-"), runsA = join(stateDir, "a.log"), runsB = join(stateDir, "b.log"), flagB = join(stateDir, "b.fail");
  if (failBOnRun > 0) writeFileSync(flagB, String(failBOnRun));
  const dir = repo({
    VERSION: "1.0.0\n",
    "scripts/test/index.js": 'throw new Error("index.js must not run");\n',
    "scripts/test/a.test.mjs": `import assert from "node:assert/strict";\nimport { appendFileSync } from "node:fs";\nimport test from "node:test";\ntest("a", () => { appendFileSync(${JSON.stringify(runsA)}, "a\\n"); assert.equal(1, 1); });\n`,
    "scripts/test/b.test.mjs": [
      'import assert from "node:assert/strict";',
      'import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";',
      'import test from "node:test";',
      `test("b", () => { appendFileSync(${JSON.stringify(runsB)}, "b\\n");`,
      `  if (existsSync(${JSON.stringify(flagB)})) {`,
      `    const left = Number(readFileSync(${JSON.stringify(flagB)}, "utf8"));`,
      `    if (left <= 1) rmSync(${JSON.stringify(flagB)}, { force: true }); else writeFileSync(${JSON.stringify(flagB)}, String(left - 1));`,
      '    assert.fail("simulated single-file flake"); } assert.equal(2, 2); });\n',
    ].join("\n"),
  });
  return { dir, head: git(dir, "rev-parse", "HEAD"), countA: () => countLines(runsA), countB: () => countLines(runsB), flagB };
}

test("discoverSuiteFiles reads committed tree only, excludes index.js, and rejects unsafe flags or shell operators", () => {
  const dir = repo({
    "scripts/test/index.js": "export {};\n", "scripts/test/helper.mjs": "export const x = 1;\n",
    "scripts/test/one.test.mjs": 'import test from "node:test"; test("1", () => {});\n',
    "acceptance/sub/two.test.js": 'const test = require("node:test"); test("2", () => {});\n',
    "acceptance/three.test.cjs": 'const test = require("node:test"); test("3", () => {});\n',
  });
  writeFileSync(join(dir, "scripts/test/dirty-only.test.mjs"), 'import test from "node:test"; test("dirty", () => {});\n');
  const tree = git(dir, "rev-parse", "HEAD^{tree}"), all = discoverSuiteFiles(dir, tree, "node --test");
  assert.deepEqual(all.map(f => f.relPath), ["acceptance/sub/two.test.js", "acceptance/three.test.cjs", "scripts/test/one.test.mjs"]);
  for (const f of all) assert.match(f.fileBlobSha, /^[0-9a-f]{40}$/);
  assert.deepEqual(discoverSuiteFiles(dir, tree, "node --test scripts/test acceptance").map(f => f.relPath), all.map(f => f.relPath));
  assert.deepEqual(discoverSuiteFiles(dir, tree, "node --test scripts/test/*.test.mjs").map(f => f.relPath), ["scripts/test/one.test.mjs"]);
  for (const unsafe of [
    "echo ok", "node --test --watch", "node --test --test-name-pattern=one", "node --test scripts/test && echo done",
    "node --test scripts/test; exit 0", "node --test scripts/test/index.js", "node --test scripts/test/missing.test.mjs", "node --test ../escape.test.mjs",
  ]) assert.equal(discoverSuiteFiles(dir, tree, unsafe), null, unsafe);
});

test("cold run -> single-file failure -> relay rerun skips passed files -> green receipt accepted by lookupSuiteReceipt", () => {
  const { dir, head, countA, countB } = relayFixture({ failBOnRun: 1 });
  const first = suiteGreen({ repo: dir, sha: head, command: CMD, format: "node-test" });
  assert.deepEqual([first.green, countA(), countB(), first.relay], [false, 1, 1, { enabled: true, totalFiles: 2, relayedCount: 0, executedCount: 2 }]);
  assert.equal(lookupSuiteReceipt({ repo: dir, sha: head, command: CMD, format: "node-test" }), null);

  const second = suiteGreen({ repo: dir, sha: head, command: CMD, format: "node-test" });
  assert.deepEqual([second.green, countA(), countB(), second.relay], [true, 1, 2, { enabled: true, totalFiles: 2, relayedCount: 1, executedCount: 1 }], second.text);
  assert.deepEqual([second.summary.tests, second.summary.pass, second.summary.fail, second.summary.cancelled], [2, 2, 0, 0]);
  const hit = lookupSuiteReceipt({ repo: dir, sha: head, command: CMD, format: "node-test" });
  assert.deepEqual([Boolean(hit), hit?.receipt.green, hit?.receipt.summary.tests, hit?.receipt.summary.pass, hit?.receipt.summary.fail], [true, true, 2, 2, 0]);

  const third = suiteGreen({ repo: dir, sha: head, command: CMD, format: "node-test" });
  assert.deepEqual([third.green, Boolean(third.reusedFrom), countA(), countB()], [true, true, 1, 2]);
});

test("codeTree change and purgeTreeReceipts invalidate relay checkpoints; tampered checkpoints fail closed", () => {
  const { dir, head, countA, countB, flagB } = relayFixture({ failBOnRun: 1 });
  const tree = git(dir, "rev-parse", `${head}^{tree}`), codeTree = codeTreeOf(dir, tree);
  assert.deepEqual([suiteGreen({ repo: dir, sha: head, command: CMD, format: "node-test" }).green, countA(), countB()], [false, 1, 1]);
  assert.equal(existsSync(join(suiteStore(dir), RELAY_DIR, codeTree)), true);

  const fileA = discoverSuiteFiles(dir, tree, CMD).find(f => f.relPath === "scripts/test/a.test.mjs"), repoCommon = dirname(suiteStore(dir));
  const nodeBin = spawnSync("sh", ["-c", "command -v node"], { encoding: "utf8" }).stdout.trim();
  const runtimeKey = relayRuntimeKey({ repository: repoCommon, command: CMD, executionDigest: sha256(readFileSync(realpathSync(nodeBin))) });
  const cpPathA = fileCheckpointPath(relayStoreRoot(dir, codeTree, runtimeKey), fileA.relPath), cpA = readFileCheckpoint(cpPathA);
  const ctx = { repository: repoCommon, codeTree, relPath: fileA.relPath, fileBlobSha: fileA.fileBlobSha, runtimeKey };
  assert.ok(cpA && verifyFileCheckpoint(cpA, ctx));
  assert.equal(verifyFileCheckpoint({ ...cpA, summary: { ...cpA.summary, pass: 99 } }, ctx), false);
  assert.equal(verifyFileCheckpoint(cpA, { ...ctx, fileBlobSha: "0".repeat(40) }), false);
  assert.equal(verifyFileCheckpoint({ ...cpA, tapExcerpt: "" }, ctx), false);

  writeFileCheckpoint(cpPathA, { ...cpA, tapExcerpt: "tampered\n" });
  const afterTamper = suiteGreen({ repo: dir, sha: head, command: CMD, format: "node-test" });
  assert.deepEqual([afterTamper.green, countA(), afterTamper.relay.relayedCount, afterTamper.relay.executedCount], [true, 2, 0, 2]);

  writeFileSync(flagB, "1"); writeFiles(dir, { "prod.mjs": "export const v = 2;\n" });
  const head2 = commitAll(dir, "code change");
  assert.notEqual(codeTreeOf(dir, head2), codeTree);
  const afterChange = suiteGreen({ repo: dir, sha: head2, command: CMD, format: "node-test" });
  assert.deepEqual([afterChange.green, countA(), afterChange.relay.relayedCount], [false, 3, 0]);

  const pFx = relayFixture({ failBOnRun: 1 }), pTree = git(pFx.dir, "rev-parse", `${pFx.head}^{tree}`), pCode = codeTreeOf(pFx.dir, pTree);
  assert.equal(suiteGreen({ repo: pFx.dir, sha: pFx.head, command: CMD, format: "node-test" }).green, false);
  assert.deepEqual(purgeTreeReceipts(pFx.dir, pTree), { purged: 0 });
  assert.equal(existsSync(join(suiteStore(pFx.dir), RELAY_DIR, pCode)), false);
  const rerun = suiteGreen({ repo: pFx.dir, sha: pFx.head, command: CMD, format: "node-test" });
  assert.deepEqual([rerun.green, pFx.countA(), pFx.countB(), rerun.relay.relayedCount], [true, 2, 2, 0]);
});

test("skipped-test files, ineligible fallbacks, dirty-tree isolation, --vary-version, and withGitNoMaintenance", () => {
  const skipDir = repo({
    VERSION: "1.0.0\n",
    "scripts/test/skipped.test.mjs": 'import assert from "node:assert/strict";\nimport test from "node:test";\ntest("pass", () => assert.equal(1, 1));\ntest("skip", { skip: true }, () => {});\n',
    "scripts/test/only-skip.test.mjs": 'import test from "node:test";\ntest("skip only", { skip: true }, () => {});\n',
  });
  const sHead = git(skipDir, "rev-parse", "HEAD"), sr = suiteGreen({ repo: skipDir, sha: sHead, command: CMD, format: "node-test" });
  assert.deepEqual([sr.green, sr.summary.tests, sr.summary.pass, sr.summary.skipped, sr.summary.fail, sr.summary.cancelled], [true, 3, 1, 2, 0, 0]);
  assert.equal(lookupSuiteReceipt({ repo: skipDir, sha: sHead, command: CMD, format: "node-test" })?.receipt.summary.skipped, 2);

  const exec = { executable: process.execPath, digest: "a".repeat(64) };
  assert.equal(runSuiteWithRelay({ repo: skipDir, commit: sHead, command: "node --test", format: "auto", execution: exec }), null);
  assert.equal(runSuiteWithRelay({ repo: skipDir, commit: sHead, command: "node --test", format: "node-test", noRelay: true, execution: exec }), null);
  assert.equal(runSuiteWithRelay({ repo: skipDir, commit: sHead, command: "node --test", format: "node-test", execution: null }), null);

  const dirtyDir = repo({
    VERSION: "1.0.0\n", "lib.mjs": "export const val = 'committed';\n",
    "scripts/test/check.test.mjs": [
      'import assert from "node:assert/strict"; import { readFileSync } from "node:fs"; import test from "node:test";',
      'import { val } from "../../lib.mjs";',
      'test("c", () => { assert.equal(val, "committed"); assert.equal(readFileSync("VERSION", "utf8").trim(), "1.0.0"); });',
    ].join("\n") + "\n",
  });
  writeFiles(dirtyDir, { "lib.mjs": "export const val = 'dirty';\n", "scripts/test/untracked.test.mjs": 'import test from "node:test"; test("bad", () => { throw new Error("dirty"); });\n' });
  const dHead = git(dirtyDir, "rev-parse", "HEAD"), ok = suiteGreen({ repo: dirtyDir, sha: dHead, command: CMD, format: "node-test" });
  assert.deepEqual([ok.green, ok.relay], [true, { enabled: true, totalFiles: 1, relayedCount: 0, executedCount: 1 }]);
  const varied = suiteGreen({ repo: dirtyDir, sha: dHead, command: CMD, format: "node-test", varyVersion: "2.0.0" });
  assert.deepEqual([varied.green, varied.relay.relayedCount], [false, 0]);

  const merged = withGitNoMaintenance({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "init.defaultBranch", GIT_CONFIG_VALUE_0: "main" });
  assert.deepEqual(
    ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_KEY_1", "GIT_CONFIG_VALUE_1", "GIT_CONFIG_KEY_2", "GIT_CONFIG_VALUE_2"].map(k => merged[k]),
    ["3", "init.defaultBranch", "main", "gc.auto", "0", "maintenance.auto", "false"],
  );
  assert.equal(withGitNoMaintenance(merged).GIT_CONFIG_COUNT, "3");
});

test("CLI supports --relay, --no-relay, SELF_LOOP_NO_RELAY=1, SELF_LOOP_RELAY_DIR, and pruneSuiteStore bounds", () => {
  const { dir, head, countA, countB } = relayFixture({ failBOnRun: 1 }), relayDir = temp("ext-relay-");
  const runCli = (rDir, rSha, cmd, extra = [], extraEnv = {}) =>
    runNode("suite-green.mjs", ["--repo", rDir, "--sha", rSha, "--command", cmd, "--format", "node-test", ...extra], { env: { ...process.env, ...extraEnv } });
  assert.equal(runCli(dir, head, "node --test scripts/test/a.test.mjs scripts/test/b.test.mjs", ["--relay", "--no-relay"]).status, 64);
  const dis = runCli(dir, head, "node --test scripts/test/a.test.mjs scripts/test/b.test.mjs", ["--no-relay"]);
  assert.deepEqual([dis.status, JSON.parse(dis.stdout).relay], [2, undefined]);
  const envDis = runCli(dir, head, "node --test scripts/test/a.test.mjs scripts/test/b.test.mjs", [], { SELF_LOOP_NO_RELAY: "1" });
  assert.deepEqual([envDis.status, JSON.parse(envDis.stdout).relay], [0, undefined]);

  const f2 = relayFixture({ failBOnRun: 1 }), r1 = runCli(f2.dir, f2.head, CMD, ["--relay"], { SELF_LOOP_RELAY_DIR: relayDir });
  assert.deepEqual([r1.status, f2.countA(), f2.countB(), existsSync(join(relayDir, codeTreeOf(f2.dir, f2.head)))], [2, 1, 1, true]);
  const r2 = runCli(f2.dir, f2.head, CMD, ["--relay"], { SELF_LOOP_RELAY_DIR: relayDir });
  assert.deepEqual([r2.status, JSON.parse(r2.stdout).relay, f2.countA(), f2.countB()], [0, { enabled: true, totalFiles: 2, relayedCount: 1, executedCount: 1 }, 1, 2]);
  purgeRelayForTree(f2.dir, git(f2.dir, "rev-parse", `${f2.head}^{tree}`), codeTreeOf(f2.dir, f2.head), { ...process.env, SELF_LOOP_RELAY_DIR: relayDir });
  assert.equal(existsSync(join(relayDir, codeTreeOf(f2.dir, f2.head))), false);
  assert.ok(countA() >= 0 && countB() >= 0);

  const pDir = repo({ "t.test.mjs": 'import test from "node:test"; test("ok", () => {});\n' });
  const headCode = codeTreeOf(pDir, "HEAD"), relayRoot = join(suiteStore(pDir), RELAY_DIR), nowMs = Date.now();
  const seed = (id, ageMs, pad = 128) => {
    const rt = join(relayRoot, id, "0".repeat(64)), f = join(rt, "cp.json"), sec = Math.floor((nowMs - ageMs) / 1000);
    mkdirSync(rt, { recursive: true }); writeFileSync(f, JSON.stringify({ pad: "x".repeat(pad) }));
    for (const p of [f, rt, join(relayRoot, id)]) utimesSync(p, sec, sec);
    return join(relayRoot, id);
  };
  const pinned = seed(headCode, 30 * 86400_000), fresh = seed("1".repeat(64), 1000), excess = seed("2".repeat(64), 2000), expired = seed("3".repeat(64), 20 * 86400_000);
  const dry = pruneSuiteStore(pDir, { maxRelayTrees: 1, maxRelayAgeMs: 14 * 86400_000, apply: false, now: () => nowMs });
  assert.deepEqual([dry.removed.includes(excess), dry.removed.includes(expired), dry.removed.includes(pinned), existsSync(excess)], [true, true, false, true]);
  const app = pruneSuiteStore(pDir, { maxRelayTrees: 1, maxRelayAgeMs: 14 * 86400_000, apply: true, now: () => nowMs });
  assert.deepEqual([app.bytesFreed > 0, existsSync(pinned), existsSync(fresh), existsSync(excess), existsSync(expired)], [true, true, true, false, false]);
  const big = seed("4".repeat(64), 500, 4096);
  const trimmed = pruneSuiteStore(pDir, { maxRelayTrees: 16, maxRelayBytes: 2048, apply: true, now: () => nowMs });
  assert.deepEqual([trimmed.removed.includes(big), existsSync(big), existsSync(pinned)], [true, false, true]);
});

test("per-file watchdog timeout fails fast and kills spawned grandchild process group without hanging pipes", () => {
  const pidFile = join(temp("suite-relay-watchdog-"), "grandchild.pid");
  const gc = `const fs=require("node:fs");fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setTimeout(()=>{},30000);`;
  const dir = repo({
    VERSION: "1.0.0\n",
    "scripts/test/hang.test.mjs": [
      'import { spawn } from "node:child_process";\nimport { existsSync } from "node:fs";\nimport test from "node:test";',
      `test("hang", async () => { const c = spawn(process.execPath, ["-e", ${JSON.stringify(gc)}], { stdio: ["ignore", "inherit", "inherit"] });`,
      `  while (!existsSync(${JSON.stringify(pidFile)})) await new Promise(r => setTimeout(r, 15)); await new Promise(() => {}); c.kill(); });\n`,
    ].join("\n"),
  });
  const head = git(dir, "rev-parse", "HEAD"), started = Date.now();
  const res = suiteGreen({ repo: dir, sha: head, command: CMD, format: "node-test", fileTimeoutMs: 500 });
  assert.equal(res.green, false); assert.ok(Date.now() - started < 8000);
  assert.match(res.text, /relay[\s\S]*timed out[\s\S]*500ms/); assert.equal(existsSync(pidFile), true);
  const gcPid = Number(readFileSync(pidFile, "utf8").trim()); assert.ok(Number.isInteger(gcPid) && gcPid > 0);
  if (process.platform !== "win32") {
    let alive = true;
    for (let i = 0; i < 20; i++) {
      try { process.kill(gcPid, 0); } catch (e) { if (e.code === "ESRCH") { alive = false; break; } }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
    assert.equal(alive, false);
  }
  assert.equal(runNode("suite-green.mjs", ["--repo", dir, "--sha", head, "--command", CMD, "--format", "node-test", "--file-timeout-sec", "0"]).status, 64);
  const cliTimeout = runNode("suite-green.mjs", ["--repo", dir, "--sha", head, "--command", CMD, "--format", "node-test", "--relay", "--file-timeout-sec", "0.5"]);
  assert.deepEqual([cliTimeout.status, JSON.parse(cliTimeout.stdout).green], [2, false]);
  assert.match(cliTimeout.stderr, /relay[\s\S]*timed out[\s\S]*500ms/);
});

test("LPT scheduling runs slower cached files before faster files while preserving deterministic output order", () => {
  const stateDir = temp("suite-relay-lpt-"), relayDir = temp("suite-relay-lpt-cache-"), orderFile = join(stateDir, "order.log"), slowFlag = join(stateDir, "slow.flag");
  writeFileSync(slowFlag, "1");
  const mkFast = n => `import assert from "node:assert/strict";\nimport { appendFileSync } from "node:fs";\nimport test from "node:test";\ntest(${JSON.stringify(n)}, () => { appendFileSync(${JSON.stringify(orderFile)}, ${JSON.stringify(`${n}\n`)}); assert.equal(1, 1); });\n`;
  const mkSlow = n => [
    'import assert from "node:assert/strict"; import { appendFileSync, existsSync, rmSync } from "node:fs"; import test from "node:test";',
    `test(${JSON.stringify(n)}, async () => {`,
    `  appendFileSync(${JSON.stringify(orderFile)}, ${JSON.stringify(`${n}\n`)});`,
    `  if (existsSync(${JSON.stringify(slowFlag)})) { rmSync(${JSON.stringify(slowFlag)}, { force: true }); await new Promise(r => setTimeout(r, 350)); }`,
    "  assert.equal(1, 1);",
    "});",
  ].join("\n") + "\n";
  const dir = repo({ VERSION: "1.0.0\n", "prod.mjs": "export const v = 1;\n", "scripts/test/a.test.mjs": mkFast("a"), "scripts/test/b.test.mjs": mkFast("b"), "scripts/test/z.test.mjs": mkSlow("z") });
  const env = { ...process.env, SELF_LOOP_RELAY_DIR: relayDir }, exec = { executable: process.execPath, digest: "a".repeat(64) };
  const cold = runSuiteWithRelay({ repo: dir, commit: git(dir, "rev-parse", "HEAD"), command: CMD, format: "node-test", execution: exec, concurrency: 1, env });
  assert.equal(cold?.exit, 0); assert.deepEqual(readFileSync(orderFile, "utf8").trim().split("\n"), ["a", "b", "z"]);
  writeFileSync(orderFile, ""); writeFiles(dir, { "prod.mjs": "export const v = 2;\n" });
  const warm = runSuiteWithRelay({ repo: dir, commit: commitAll(dir, "bump prod"), command: CMD, format: "node-test", execution: exec, concurrency: 1, env });
  assert.equal(warm?.exit, 0);
  assert.equal(readFileSync(orderFile, "utf8").trim().split("\n")[0], "z");
  const [iA, iB, iZ] = ["a", "b", "z"].map(k => warm.log.indexOf(`# relay scripts/test/${k}.test.mjs`));
  assert.ok(iA > 0 && iA < iB && iB < iZ);
});
