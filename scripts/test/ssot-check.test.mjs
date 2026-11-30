// F-0014, F-0020, P-0023, D-0057, D-0016, R-0060-judge-frame-doc-system
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import { pushCommit } from "../lib/ci.mjs";
import { validateMonoContractSchema } from "../lib/mono-contract.mjs";
import { attestSsot, checkSsot, entryDigest, SsotConfigError, validateSsotSchema } from "../lib/ssot.mjs";
import { fakeGh, git, green, isolatedEnv, repo, roomyStore, scripts, temp } from "./helpers.mjs";

const write = (root, rel, text) => { const f = join(root, rel); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); };
const mkRepo = (files, dir) => { mkdirSync(dir, { recursive: true }); return repo(files, dir); };
const commitFiles = (r, files, msg = "update") => {
  for (const [rel, text] of Object.entries(files)) write(r, rel, text);
  git(r, "add", "--", ...Object.keys(files));
  git(r, "commit", "-q", "-m", msg);
  return git(r, "rev-parse", "HEAD");
};
const commitFile = (r, rel, text, msg = `update ${rel}`) => commitFiles(r, { [rel]: text }, msg);
const trackTemp = (t, prefix = "self-loop-ssot-test-") => { const d = temp(prefix); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const runCli = (script, args, env = isolatedEnv()) => spawnSync(process.execPath, [join(scripts, script), ...args], { encoding: "utf8", env });
const ssotCli = (args, env) => runCli("ssot-check.mjs", args, env);
const checkCli = (cfg, sha, ...extra) => ssotCli(["check", "--config", cfg, "--sha", sha, ...extra]);
const checkStrict = (cfg, sha) => checkCli(cfg, sha, "--strict").status;
const checkJson = (cfg, sha, ...extra) => { const r = checkCli(cfg, sha, ...extra, "--json"); return { ...r, json: JSON.parse(r.stdout) }; };
const attestCli = (cfg, id, sha, disposition, by, reason, ...extra) =>
  ssotCli(["attest", "--config", cfg, "--id", id, "--sha", sha, "--disposition", disposition, "--by", by, "--reason", reason, ...extra]);
const pushCli = (fx, branch, sha, suite) =>
  runCli("gated-push.mjs", ["--repo", fx.product, "--branch", branch, "--sha", sha, "--suite-receipt", suite, "--owner-store", fx.store]);
const alarmsJson = records => { const r = runCli("trajectory.mjs", ["alarms", "--file", join(records, "metrics/trajectory.jsonl"), "--json"]); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
const recJson = records => { const r = runCli("records-check.mjs", ["--repo", records, "--json"]); return { ...r, json: JSON.parse(r.stdout) }; };
const writeCfg = (root, name, base, ssot) => { const f = join(root, name); writeFileSync(f, JSON.stringify({ ...base, ssot })); return f; };
const pinJson = pin => JSON.stringify({ pin }) + "\n";
const worktreePaths = r => git(r, "worktree", "list", "--porcelain").split("\n").filter(l => l.startsWith("worktree "));

function nextCli(t, fx) {
  const loadDir = trackTemp(t, "self-loop-load-"), storeDir = roomyStore();
  t.after(() => rmSync(storeDir, { recursive: true, force: true }));
  return runCli("self-loop.mjs", ["next", "--config", fx.config, "--owner-store", storeDir], isolatedEnv({ SELF_LOOP_LOAD_DIR: loadDir }));
}

function makeLoop(t, { productFiles = {}, ssot, extraRecords = {}, branch = "loop/v1", protectedBranches = ["main"], require = [], extraLoop = {} } = {}) {
  const root = trackTemp(t);
  const product = mkRepo({ "README.md": "# product\n", ...productFiles }, join(root, "product"));
  if (branch !== "main") git(product, "checkout", "-q", "-b", branch);
  const bare = join(root, "origin.git");
  git(root, "init", "-q", "--bare", bare);
  git(product, "remote", "add", "origin", bare);
  const records = mkRepo({ "README.md": "# records\n", "records.json": "{}\n", ...extraRecords }, join(root, "records"));
  const loopCfg = {
    product, records, workDir: join(root, "work"), phase: "v1", branch, protected: protectedBranches,
    briefs: { shared: "engines/shared.md", critic: "engines/critic.md", actor: "engines/actor.md", judge: "engines/judge.md", reviewer: "engines/frame-reviewer.md" },
    agents: { critic: { runner: "cmd", cmd: ["true"] }, actor: { runner: "cmd", cmd: ["true"] }, judge: { runner: "cmd", cmd: ["true"] }, reviewer: { runner: "cmd", cmd: ["true"] } },
    gates: { require, remote: "origin" }, ...(ssot !== undefined ? { ssot } : {}), ...extraLoop,
  };
  commitFile(records, "loop.json", JSON.stringify(loopCfg, null, 2) + "\n", "loop config");
  const store = join(root, "owner-store");
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, "products.json"), JSON.stringify({ products: [{ name: "demo", records }] }));
  return { root, product, bare, records, store, config: join(records, "loop.json"), loopCfg };
}

function suiteReceiptFor(product, sha, dir) {
  const file = join(dir, `suite-${sha.slice(0, 8)}.json`);
  writeFileSync(file, JSON.stringify({ repository: product, sha, tree: git(product, "--no-replace-objects", "rev-parse", `${sha}^{tree}`), green: true, reasons: [] }));
  return file;
}

function addJudgeConvergence(records, sha, { round = 1, phase = "v1" } = {}) {
  const pad = String(round).padStart(4, "0"), pub = `rounds/${pad}-judge.md`, sealed = `sealed/judge/${pad}/judge-1.md`;
  const row = { round, phase, area: "core", role: "judge", model: "m", verdict: "CONVERGED", opened: "-", closed: "-", suite: "10/0", owner: "0", commit: sha, ci: "success", time: "2026-11-23T00:00:00Z" };
  const handoff = {
    id: `R-${pad}-judge`, role: "judge", step: "judge", round, phase, attempt: 1, view: "a".repeat(40), record: pub,
    agent: { runner: "codex" }, product: { base: sha, commit: sha }, files: [pub, sealed], audit: { violations: 0 }, time: "2026-11-23T00:00:00Z",
  };
  commitFiles(records, {
    [pub]: `# R-${pad}-judge\n\nphase: ${phase}\n\n## Public report (verbatim, out/public.md)\n\nVERDICT: CONVERGED\nACCEPTANCE: pass\n`,
    [sealed]: "```\nmeta\n```\n\n## Report (verbatim)\n\nVERDICT: CONVERGED\nACCEPTANCE: pass\n",
    "metrics/handoffs.jsonl": JSON.stringify(handoff) + "\n",
    "metrics/trajectory.jsonl": JSON.stringify(row) + "\n",
  }, `judge convergence ${sha.slice(0, 7)}`);
}

test("1. Backward compatibility: repo without ssot passes ssot-check, gated-push, trajectory, next, and records-check with zero overhead", t => {
  const fx = makeLoop(t, { productFiles: { "src/app.js": "export const v = 1;\n" } });
  const sha = git(fx.product, "rev-parse", "HEAD");
  const checkRes = checkJson(fx.config, sha, "--strict");
  assert.equal(checkRes.status, 0, checkRes.stderr);
  assert.equal(checkRes.json.configured, false);

  const push = pushCli(fx, "loop/v1", sha, suiteReceiptFor(fx.product, sha, fx.root));
  assert.equal(push.status, 0, push.stderr);
  assert.equal(git(fx.bare, "rev-parse", "refs/heads/loop/v1"), sha);

  const next = nextCli(t, fx);
  assert.equal(next.status, 0, next.stderr);
  assert.doesNotMatch(next.stdout, /ssot-drift/i);

  write(fx.records, "metrics/trajectory.jsonl", "");
  assert.deepEqual(alarmsJson(fx.records), []);
});

test("2. Rung-2 built-in anchors: jsonPointer + sourcePattern, exact match, stale mismatch, ambiguity, and exact --sha tree isolation", t => {
  const ssot = {
    entries: [{
      id: "contracts-index", doc: "contracts/README.md", repo: "product", watch: ["packages/**"],
      anchors: [
        { name: "protocol-pin", docPattern: "Protocol Pin:\\s*`([0-9a-f]{8,64})`", source: "packages/protocol/pin.json", jsonPointer: "/meta~1v1/pin~0id" },
        { name: "api-version", docPattern: "API Version:\\s*`([0-9]+\\.[0-9]+)`", source: "packages/api/version.mjs", sourcePattern: 'export const API_VERSION = "([^"]+)";' },
      ],
    }],
  };
  const fx = makeLoop(t, {
    ssot,
    productFiles: {
      "packages/protocol/pin.json": JSON.stringify({ "meta/v1": { "pin~id": "deadbeef01" }, nested: { obj: true } }) + "\n",
      "packages/api/version.mjs": 'export const API_VERSION = "2.4";\n',
      "contracts/README.md": "# Contracts\n\nProtocol Pin: `deadbeef01`\nAPI Version: `2.4`\n",
    },
  });
  const goodSha = git(fx.product, "rev-parse", "HEAD");
  assert.equal(checkCli(fx.config, goodSha, "--strict").status, 0);

  write(fx.product, "packages/protocol/pin.json", JSON.stringify({ "meta/v1": { "pin~id": "ffffffff99" } }) + "\n");
  write(fx.product, "contracts/README.md", "# Broken dirty doc\n");
  assert.equal(checkCli(fx.config, goodSha, "--strict").status, 0);
  git(fx.product, "checkout", "--", ".");

  const staleSha = commitFile(fx.product, "packages/protocol/pin.json", JSON.stringify({ "meta/v1": { "pin~id": "cafebabe02" } }) + "\n", "bump pin");
  const stale = checkJson(fx.config, staleSha);
  assert.equal(stale.status, 2);
  assert.deepEqual([stale.json.failures[0].expected, stale.json.failures[0].actual], ["cafebabe02", "deadbeef01"]);

  for (const [docBody, detailRe] of [
    ["# Contracts\n\nAPI Version: `2.4`\n", /matched 0 time/],
    ["Protocol Pin: `cafebabe02`\nProtocol Pin: `cafebabe02`\nAPI Version: `2.4`\n", /matched 2 time/],
  ]) {
    const sha = commitFile(fx.product, "contracts/README.md", docBody);
    assert.match(checkJson(fx.config, sha).json.failures[0].detail, detailRe);
  }
  const badPtrCfg = writeCfg(fx.root, "bad-ptr.json", fx.loopCfg, {
    entries: [{ id: "obj-ptr", doc: "contracts/README.md", watch: ["packages/**"],
      anchors: [{ name: "obj", docPattern: "API Version:\\s*`([^`]+)`", source: "packages/protocol/pin.json", jsonPointer: "/nested" }] }],
  });
  assert.match(checkJson(badPtrCfg, goodSha).json.failures[0].detail, /unsupported JSON value/);
});

test("3. Rung-2 custom check command runs in clean detached worktree with exact env vars, --out no-overwrite, and cleanup", t => {
  const checkScript = [
    'import { existsSync, readFileSync } from "node:fs";',
    'if (existsSync("DIRTY_UNTRACKED.txt")) process.exit(3);',
    'for (const k of ["SELF_LOOP_SSOT_ID", "SELF_LOOP_SSOT_DOC", "SELF_LOOP_SSOT_SHA", "SELF_LOOP_SSOT_PRODUCT", "SELF_LOOP_SSOT_DOC_REPO"]) if (!process.env[k]) process.exit(4);',
    'if (!readFileSync(process.env.SELF_LOOP_SSOT_DOC, "utf8").includes(JSON.parse(readFileSync("src/routes.json", "utf8")).route)) { console.error("SSOT_ROUTE_MISSING"); process.exit(1); }',
  ].join("\n") + "\n";

  const fx = makeLoop(t, {
    ssot: { entries: [{ id: "routes", doc: "docs/ROUTES.md", watch: ["src/**"], check: "node scripts/verify-routes.mjs" }] },
    productFiles: { "scripts/verify-routes.mjs": checkScript, "src/routes.json": JSON.stringify({ route: "/v1/health" }) + "\n", "docs/ROUTES.md": "# Routes\n- /v1/health\n" },
  });
  const okSha = git(fx.product, "rev-parse", "HEAD");
  write(fx.product, "DIRTY_UNTRACKED.txt", "dirty\n");
  const wtBefore = worktreePaths(fx.product);
  const receiptOut = join(fx.root, "ssot-receipt.json");
  assert.equal(ssotCli(["--config", fx.config, "--sha", okSha, "--strict", "--json", "--out", receiptOut]).status, 0);
  assert.equal(JSON.parse(readFileSync(receiptOut, "utf8")).ok, true);
  assert.equal(checkCli(fx.config, okSha, "--out", receiptOut).status, 64);
  assert.deepEqual(worktreePaths(fx.product), wtBefore);

  const failSha = commitFile(fx.product, "src/routes.json", JSON.stringify({ route: "/v1/new-endpoint" }) + "\n", "add endpoint");
  const fail = checkJson(fx.config, failSha);
  assert.equal(fail.status, 2);
  assert.equal(fail.json.failures[0].kind, "check-failed");
  assert.equal(fail.json.failures[0].output.includes("SSOT_ROUTE_MISSING"), true);
  assert.deepEqual(worktreePaths(fx.product), wtBefore);
});

test("4. Rung-3 in-repo drift: watch/ignore, literal pathspec, --no-ff merges (B1), one-shot expiry, watch-widening (N5), product updated refusal (N3)", t => {
  const fx = makeLoop(t, {
    ssot: { entries: [{ id: "api-doc", doc: "docs/A*.md", watch: ["src/**"], ignore: ["**/*.test.mjs"], mode: "same-batch" }] },
    productFiles: { "src/core.mjs": "export const x = 1;\n", "docs/A*.md": "# API v1\n", "docs/AB.md": "# sibling\n" },
  });
  const c1 = git(fx.product, "rev-parse", "HEAD");
  const cIgnored = commitFile(fx.product, "src/core.test.mjs", "// test\n", "test");
  const cUnwatched = commitFile(fx.product, "README.md", "# readme\n", "readme");
  for (const sha of [c1, cIgnored, cUnwatched]) assert.equal(checkCli(fx.config, sha, "--strict").status, 0);

  const c2 = commitFile(fx.product, "src/core.mjs", "export const x = 2;\n", "change core");
  const cSibling = commitFile(fx.product, "docs/AB.md", "# sibling v2\n", "edit sibling");
  assert.equal(checkCli(fx.config, cSibling, "--strict").status, 2);

  const badUpd = attestCli(fx.config, "api-doc", c2, "updated", "actor", "nope");
  assert.equal(badUpd.status, 2);
  assert.match(badUpd.stderr, /product-repo entry/);

  assert.equal(attestCli(fx.config, "api-doc", c2, "no-contract-change", "actor", "perf", "--round", "2").status, 0);
  assert.equal(checkCli(fx.config, c2, "--strict").status, 0);

  const widenedCfg = writeCfg(fx.root, "widened.json", fx.loopCfg, { entries: [{ id: "api-doc", doc: "docs/A*.md", watch: ["src/**", "lib/**"], ignore: ["**/*.test.mjs"] }] });
  assert.equal(checkCli(widenedCfg, c2, "--strict").status, 2);
  assert.equal(checkCli(fx.config, commitFile(fx.product, "src/core.mjs", "export const x = 3;\n", "change core again"), "--strict").status, 2);

  const mFx = makeLoop(t, {
    branch: "main", protectedBranches: ["main"], require: [],
    ssot: { entries: [{ id: "api", doc: "docs/API.md", watch: ["src/**"] }] },
    productFiles: { "src/a.mjs": "export const a = 1;\n", "docs/API.md": "# API 1\n" },
  });
  const mergeBranch = (name, files, onMerge) => {
    git(mFx.product, "checkout", "-q", "-b", name);
    commitFiles(mFx.product, files, `feat ${name}`);
    git(mFx.product, "checkout", "-q", "main");
    if (onMerge) onMerge(name);
    else git(mFx.product, "merge", "-q", "--no-ff", name, "-m", `merge ${name}`);
    return git(mFx.product, "rev-parse", "HEAD");
  };

  const mergeOk = mergeBranch("feat/ok", { "src/a.mjs": "export const a = 2;\n", "docs/API.md": "# API 2\n" });
  assert.equal(checkCli(mFx.config, mergeOk, "--strict").status, 0);
  addJudgeConvergence(mFx.records, mergeOk);
  assert.equal(pushCli(mFx, "main", mergeOk, suiteReceiptFor(mFx.product, mergeOk, mFx.root)).status, 0);

  const mergeMiss = mergeBranch("feat/miss-doc", { "src/a.mjs": "export const a = 3;\n" });
  const missRes = checkJson(mFx.config, mergeMiss, "--strict");
  assert.equal(missRes.status, 2);
  assert.deepEqual(missRes.json.drift[0].changedPaths, ["src/a.mjs"]);

  const mergeEvil = mergeBranch("feat/evil", { "src/a.mjs": "export const a = 4;\n", "docs/API.md": "# API 4\n" }, name => {
    git(mFx.product, "merge", "-q", "--no-ff", "--no-commit", name);
    commitFile(mFx.product, "src/evil.mjs", "export const evil = true;\n", "evil merge");
  });
  const evilRes = checkJson(mFx.config, mergeEvil, "--strict");
  assert.equal(evilRes.status, 2);
  assert.deepEqual(evilRes.json.drift[0].changedPaths, ["src/evil.mjs"]);
});

test("5. Cross-repo ssot.repos (B2, N3, N10): isolated external check worktree, dirty attest refusal, unchanged blob refusal, and symlink escapes", t => {
  const extCheckScript = [
    'import { readFileSync } from "node:fs"; import { join } from "node:path";',
    'const doc = readFileSync(join(process.env.SELF_LOOP_SSOT_DOC_REPO, process.env.SELF_LOOP_SSOT_DOC), "utf8");',
    'if (!doc.includes(JSON.parse(readFileSync("packages/core/pin.json", "utf8")).pin)) { console.error("pin mismatch"); process.exit(1); }',
  ].join("\n") + "\n";
  const fx = makeLoop(t, {
    branch: "main",
    productFiles: { "packages/core/src/index.mjs": "export const a = 1;\n", "packages/core/pin.json": pinJson("aaaa1111"), "scripts/check-xrepo.mjs": extCheckScript },
    ssot: { repos: { design: "../design" }, entries: [{ id: "top-arch", doc: "顶层规划/顶层设计.md", repo: "design", watch: ["packages/**"], ignore: ["**/*.test.*"], mode: "phase-close", check: "node scripts/check-xrepo.mjs" }] },
  });
  const designDir = mkRepo({ "顶层规划/顶层设计.md": "# 顶层设计 v1\nPin: `aaaa1111`\n" }, join(fx.root, "design"));

  const p1 = git(fx.product, "rev-parse", "HEAD"), designWtBefore = worktreePaths(designDir);
  assert.equal(checkStrict(fx.config, p1), 2);
  assert.equal(attestCli(fx.config, "top-arch", p1, "updated", "actor", "initial sync").status, 0);
  assert.equal(checkStrict(fx.config, p1), 0);
  assert.deepEqual(worktreePaths(designDir), designWtBefore);

  const p2 = commitFile(fx.product, "packages/core/pin.json", pinJson("bbbb2222"), "bump pin");
  write(designDir, "顶层规划/顶层设计.md", "# 顶层设计 v2 dirty\nPin: `bbbb2222`\n");
  const dirtyCheck = checkJson(fx.config, p2);
  assert.deepEqual([dirtyCheck.status, dirtyCheck.json.failures[0].kind], [2, "check-failed"]);
  assert.deepEqual(worktreePaths(designDir), designWtBefore);

  const dirtyAttest = attestCli(fx.config, "top-arch", p2, "updated", "actor", "uncommitted");
  assert.equal(dirtyAttest.status, 2);
  assert.match(dirtyAttest.stderr, /uncommitted changes/);

  git(designDir, "checkout", "--", ".");
  const sameBlob = attestCli(fx.config, "top-arch", p2, "updated", "actor", "no real change");
  assert.equal(sameBlob.status, 2);
  assert.match(sameBlob.stderr, /unchanged/);

  const d2 = commitFile(designDir, "顶层规划/顶层设计.md", "# 顶层设计 v2\nPin: `bbbb2222`\n", "commit pin sync");
  const att2 = attestCli(fx.config, "top-arch", p2, "updated", "actor", "synced pin", "--json");
  assert.deepEqual([att2.status, JSON.parse(att2.stdout).row.docRepoSha, checkStrict(fx.config, p2)], [0, d2, 0]);

  const outside = mkRepo({ "secret.md": "# outside\n" }, join(fx.root, "outside"));
  symlinkSync(outside, join(fx.root, "design-link"));
  symlinkSync(join(outside, "secret.md"), join(designDir, "escape-link.md"));
  git(designDir, "add", "--", "escape-link.md");
  git(designDir, "commit", "-q", "-m", "symlink doc");
  for (const [i, ssotCfg] of [
    { repos: { design: "../design" }, entries: [{ id: "esc", doc: "../outside.md", repo: "design", watch: ["packages/**"] }] },
    { repos: { design: "../design-link" }, entries: [{ id: "rel-sym", doc: "secret.md", repo: "design", watch: ["packages/**"] }] },
    { repos: { design: join(fx.root, "design-link") }, entries: [{ id: "abs-sym", doc: "secret.md", repo: "design", watch: ["packages/**"] }] },
    { repos: { design: "../design" }, entries: [{ id: "sym-doc", doc: "escape-link.md", repo: "design", watch: ["packages/**"] }] },
  ].entries()) assert.equal(checkCli(writeCfg(fx.root, `esc-${i}.json`, fx.loopCfg, ssotCfg), p2).status, 2, `escape ${i}`);
});

test("6. End-to-end integration: gated-push, trajectory CONVERGED & alarms (N9), self-loop next/ssot, and records-check (B3)", t => {
  const ssot = {
    entries: [{
      id: "contracts", doc: "docs/CONTRACTS.md", watch: ["src/**"], mode: "phase-close",
      anchors: [{ name: "pin", docPattern: "Pin:\\s*`([^`]+)`", source: "src/pin.json", jsonPointer: "/pin" }],
    }],
  };
  const baseProd = { "src/pin.json": pinJson("aaaa1111"), "src/api.mjs": "export const api = 1;\n", "docs/CONTRACTS.md": "# Contracts\n\nPin: `aaaa1111`\n" };
  const fx = makeLoop(t, { ssot, protectedBranches: ["main"], require: [], productFiles: baseProd });

  const badPinSha = commitFile(fx.product, "src/pin.json", pinJson("bbbb2222"), "stale pin");
  assert.equal(pushCli(fx, "loop/v1", badPinSha, suiteReceiptFor(fx.product, badPinSha, fx.root)).status, 2);

  const driftSha = commitFiles(fx.product, { "src/pin.json": pinJson("aaaa1111"), "src/api.mjs": "export const api = 2;\n" }, "api drift");
  const driftSuite = suiteReceiptFor(fx.product, driftSha, fx.root);
  const workOk = pushCli(fx, "loop/v1", driftSha, driftSuite);
  assert.equal(workOk.status, 0, workOk.stderr);
  assert.match(workOk.stderr, /Warning: ssot-drift contracts/);

  addJudgeConvergence(fx.records, driftSha);
  assert.equal(pushCli(fx, "main", driftSha, driftSuite).status, 2);

  const nextDrift = nextCli(t, fx);
  assert.equal(nextDrift.status, 0, nextDrift.stderr);
  assert.match(nextDrift.stdout, /ssot-drift/);
  assert.equal(runCli("self-loop.mjs", ["ssot", "check", "--config", fx.config, "--sha", driftSha, "--strict"]).status, 2);
  assert.ok(alarmsJson(fx.records).some(a => a.type === "ssot-drift" && a.key === "ssot-drift:contracts"));

  assert.equal(runCli("records-check.mjs", ["--repo", fx.records, "--write"]).status, 0);
  git(fx.records, "add", "--", "INDEX.md");
  git(fx.records, "commit", "-q", "-m", "index");
  const recDrift = recJson(fx.records);
  assert.equal(recDrift.status, 0, recDrift.stdout + recDrift.stderr);
  assert.ok(recDrift.json.screening.some(s => s.rule === "ssot-drift" && /contracts/.test(s.detail)));

  const ghFx = makeLoop(t, { ssot, require: ["github-actions/verify"], extraRecords: { "metrics/.keep": "" }, productFiles: baseProd });
  git(ghFx.product, "remote", "set-url", "origin", "https://github.com/example/ssot-demo.git");
  const driftSha2 = commitFile(ghFx.product, "src/api.mjs", "export const api = 2;\n", "drift");
  const cleanSha2 = commitFile(ghFx.product, "docs/CONTRACTS.md", "# Contracts v2\n\nPin: `aaaa1111`\n", "sync");
  const gh = fakeGh({ "example/ssot-demo": { [driftSha2]: [green()], [cleanSha2]: [green()] } });
  t.after(() => rmSync(gh.bin, { recursive: true, force: true }));
  const trajPath = join(ghFx.records, "metrics/trajectory.jsonl"), env = isolatedEnv({ PATH: gh.env.PATH });
  const appendTraj = sha => runCli("trajectory.mjs", ["append", "--file", trajPath, "--round", "1", "--phase", "v1", "--role", "judge", "--verdict", "CONVERGED", "--suite", "5/0", "--commit", sha], env);
  assert.equal(appendTraj(driftSha2).status, 2);
  assert.equal(existsSync(trajPath), false);
  assert.equal(appendTraj(cleanSha2).status, 0);

  const brokenFx = makeLoop(t, { ssot, extraRecords: { "metrics/trajectory.jsonl": "" } });
  rmSync(brokenFx.product, { recursive: true, force: true });
  assert.ok(alarmsJson(brokenFx.records).some(a => a.type === "ssot-error" && /SSOT screening failed/.test(a.message)));

  assert.equal(attestCli(fx.config, "contracts", driftSha, "no-contract-change", "judge", "verified internal").status, 0);
  const recClean = recJson(fx.records);
  assert.deepEqual([recClean.status, recClean.json.failures, recClean.json.screening.some(s => s.rule === "ssot-drift")], [0, [], false]);
  assert.equal(pushCli(fx, "main", driftSha, driftSuite).status, 0);

  writeFileSync(join(fx.records, "metrics/ssot-sync.jsonl"), readFileSync(join(fx.records, "metrics/ssot-sync.jsonl"), "utf8") + "{not-json\n");
  const recBad = recJson(fx.records);
  assert.equal(recBad.status, 1);
  assert.ok(recBad.json.failures.some(f => f.rule === "ssot-sync" && f.path === "metrics/ssot-sync.jsonl" && f.line === 2));
});

test("7. R1 & C1 regressions: broken loop.json without ssot emits no ssot-error; missing/relative configFile throws; example schema valid", t => {
  const noProd = makeLoop(t, { extraRecords: { "metrics/trajectory.jsonl": "" } });
  for (const cfgText of [JSON.stringify({ phase: "v1" }) + "\n", "{invalid-json\n"]) {
    writeFileSync(noProd.config, cfgText);
    assert.deepEqual(alarmsJson(noProd.records), []);
  }
  writeFileSync(noProd.config, JSON.stringify({ phase: "v1", ssot: { entries: [{ id: "a", doc: "README.md", watch: ["src/**"] }] } }) + "\n");
  assert.ok(alarmsJson(noProd.records).some(a => a.type === "ssot-error" && /SSOT screening failed/.test(a.message)));

  const ssot = { entries: [{ id: "a", doc: "README.md", watch: ["README.md"] }] }, sha = git(noProd.product, "rev-parse", "HEAD");
  for (const bad of [undefined, "", "loop.json", "rel/loop.json"]) {
    assert.throws(() => checkSsot({ product: noProd.product, records: noProd.records, configFile: bad, ssot, sha }), SsotConfigError);
    assert.throws(() => attestSsot({ product: noProd.product, records: noProd.records, configFile: bad, ssot, id: "a", sha, disposition: "no-contract-change", by: "actor", reason: "r" }), SsotConfigError);
  }
  const suite = JSON.parse(readFileSync(suiteReceiptFor(noProd.product, sha, noProd.root), "utf8"));
  assert.throws(() => pushCommit({ repo: noProd.product, records: noProd.records, sha, branch: "loop/v1", suite, protectedBranches: ["main"], ssot, dry: true }), SsotConfigError);
  const example = JSON.parse(readFileSync(join(scripts, "..", "assets", "self-loop.example.json"), "utf8"));
  assert.equal(validateSsotSchema(example.ssot, "assets/self-loop.example.json").entries.length, 2);
});

const MONO_DOC = ({ extraImpl = "", extraSpecs = "" } = {}) => [
  "# Mono SSOT",
  "## 1. Implemented Architecture ([IMPLEMENTED])",
  "| Subsystem ID | Layer | Status | Code Modules | Verification & Gate (Rung) | Governing Records | Deep-Dive Spec |",
  "|---|---|---|---|---|---|---|",
  "| `core` | `L3` | IMPLEMENTED | `scripts/core.mjs` | Rung 2 | F-0001 | `docs/spec.md` |",
  ...(extraImpl ? [extraImpl] : []),
  "## 2. Unimplemented & Planned Designs ([UNIMPLEMENTED] / [PARTIAL])",
  "| Subsystem ID | Layer | Status | Unimplemented Scope / Open Debt | Governing Records | Target Resolution |",
  "|---|---|---|---|---|---|",
  "| `planned-feat` | `L4` | UNIMPLEMENTED | Pending rollout | F-0002 | Wave 2 |",
  "| `multi-feat` | `L4` | UNIMPLEMENTED | Shared work | F-0002, F-0003 | Wave 3 |",
  "| `partial-feat` | `L4` | PARTIAL | Partial work | F-0002 | Wave 3 |",
  "## 3. Retained Deep-Dive Specifications",
  "| Document Path | Repo | Governed Subsystem IDs | Why Retained |",
  "|---|---|---|---|",
  "| `docs/spec.md` | `product` | `core` | Deep protocol |",
  ...(extraSpecs ? [extraSpecs] : []),
].join("\n") + "\n";

const MONO_DRAWIO = ({ compressed = false } = {}) => {
  const nodes = [
    ["v1", "Core", "core", "implemented", 10, "rounded=1;"],
    ["v2", "Planned", "planned-feat", "unimplemented", 200, "rounded=1;dashed=1;"],
    ["v3", "Multi", "multi-feat", "unimplemented", 380, "rounded=1;dashed=1;"],
    ["v4", "Partial", "partial-feat", "partial", 560, "rounded=1;dashed=1;"],
  ].map(([id, label, ssotId, status, x, style]) =>
    `<object id="${id}" label="${label}" ssotId="${ssotId}" status="${status}"><mxCell style="${style}" vertex="1" parent="1"><mxGeometry x="${x}" y="10" width="120" height="50" as="geometry"/></mxCell></object>`).join("\n");
  const model = `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>\n${nodes}\n<mxCell id="e1" edge="1" parent="1" source="v1" target="v2"/></root></mxGraphModel>`;
  const body = compressed ? deflateRawSync(Buffer.from(encodeURIComponent(model), "utf8")).toString("base64") : model;
  return `<mxfile host="app.diagrams.net"${compressed ? "" : ' compressed="false"'}><diagram id="d1" name="Arch">${body}</diagram></mxfile>\n`;
};

test("8. Mono SSOT Rung-2 failures (A1, A2): missing module/spec, orphan doc, banned dir, drawio parity/missing, compressed warning, standalone records=null", t => {
  const monoSsot = {
    entries: [{
      id: "mono", doc: "docs/MONO.md", diagram: "docs/architecture.drawio", watch: ["scripts/**"],
      monoContract: { codeGlobs: ["scripts/*.mjs"], productDocsDir: "docs", ignoreDocGlobs: ["docs/ignored/**"], bannedProductDirs: ["design", "decisions"] },
    }],
  };
  const fx = makeLoop(t, {
    ssot: monoSsot, extraRecords: { "design/spec-rec.md": "# Rec spec\n" },
    productFiles: {
      "scripts/core.mjs": "export const core = 1;\n", "docs/spec.md": "# Spec\n", "docs/ignored/note.md": "# Ignored\n",
      "docs/MONO.md": MONO_DOC({ extraSpecs: "| `design/spec-rec.md` | `records` | `core` | Records spec |" }),
      "docs/architecture.drawio": MONO_DRAWIO({ compressed: true }),
    },
  });
  const okSha = git(fx.product, "rev-parse", "HEAD");
  const okText = checkCli(fx.config, okSha, "--strict");
  assert.equal(okText.status, 0, okText.stdout + okText.stderr);
  assert.match(okText.stdout, /WARN \[drawio-compressed-diagram\]/);
  const okJson = checkJson(fx.config, okSha, "--strict").json;
  assert.deepEqual([okJson.ok, okJson.warnings[0].code], [true, "drawio-compressed-diagram"]);

  const missRecSpecSha = commitFile(fx.product, "docs/MONO.md", MONO_DOC({ extraSpecs: "| `design/absent.md` | `records` | `core` | Missing |" }), "missing records spec");
  const withRecords = checkSsot({ product: fx.product, records: fx.records, configFile: fx.config, ssot: monoSsot, sha: missRecSpecSha, strict: false });
  assert.equal(withRecords.ok, false);
  assert.ok(withRecords.failures.some(f => f.kind === "mono-missing-spec" && f.repo === "records"));
  assert.equal(checkSsot({ product: fx.product, records: null, configFile: fx.config, ssot: monoSsot, sha: missRecSpecSha, strict: false }).ok, true);

  const badSha = commitFiles(fx.product, {
    "docs/MONO.md": MONO_DOC({ extraImpl: "| `ghost` | `L3` | IMPLEMENTED | `scripts/missing.mjs` | Rung 2 | F-0001 | - |", extraSpecs: "| `docs/absent-prod.md` | `product` | `core` | Missing |" }),
    "docs/sub/orphan.md": "# Orphan\n", "design/old.md": "# Banned\n",
  }, "mono failures");
  const badNonStrict = checkJson(fx.config, badSha);
  assert.equal(badNonStrict.status, 2);
  const badKinds = new Set(badNonStrict.json.failures.map(f => f.kind));
  for (const kind of ["mono-missing-module", "mono-missing-spec", "mono-orphan-doc", "mono-banned-product-dir", "drawio-missing-node"])
    assert.ok(badKinds.has(kind), kind);

  git(fx.product, "rm", "-q", "docs/architecture.drawio");
  git(fx.product, "commit", "-q", "-m", "drop diagram");
  assert.ok(checkJson(fx.config, git(fx.product, "rev-parse", "HEAD")).json.failures.some(f => f.kind === "drawio-missing-file"));
});

test("9. Mono SSOT tiering & non-waivability (A3): mono-unregistered-module and mono-stale-unimplemented drift on strict:false, fail strict:true, refuse no-contract-change", t => {
  const monoSsot = { entries: [{ id: "mono", doc: "docs/MONO.md", diagram: "docs/architecture.drawio", watch: ["scripts/**"], monoContract: { codeGlobs: ["scripts/*.mjs"] } }] };
  const fx = makeLoop(t, {
    ssot: monoSsot, extraRecords: { "metrics/blueprint.jsonl": `${JSON.stringify({ feature: "F-0002", status: "building" })}\n` },
    productFiles: { "scripts/core.mjs": "export const core = 1;\n", "scripts/core.test.mjs": "export const t = 1;\n", "docs/spec.md": "# Spec\n", "docs/MONO.md": MONO_DOC(), "docs/architecture.drawio": MONO_DRAWIO() },
  });

  const unregSha = commitFile(fx.product, "scripts/extra.mjs", "export const e = 2;\n", "add unregistered module");
  const screenRes = checkJson(fx.config, unregSha);
  assert.equal(screenRes.status, 0, screenRes.stdout + screenRes.stderr);
  assert.deepEqual([screenRes.json.ok, screenRes.json.rung3Ok], [true, false]);
  assert.deepEqual(screenRes.json.drift.find(d => d.kind === "mono-unregistered-module")?.changedPaths, ["scripts/extra.mjs"]);

  const strictRes = checkCli(fx.config, unregSha, "--strict");
  assert.equal(strictRes.status, 2);
  assert.match(strictRes.stdout, /DRIFT \[mono-unregistered-module\]/);

  const waiveUnreg = attestCli(fx.config, "mono", unregSha, "no-contract-change", "actor", "try waive");
  assert.equal(waiveUnreg.status, 2);
  assert.match(waiveUnreg.stderr, /cannot attest "no-contract-change"/);

  const unregSuite = suiteReceiptFor(fx.product, unregSha, fx.root);
  assert.equal(pushCli(fx, "loop/v1", unregSha, unregSuite).status, 0);
  addJudgeConvergence(fx.records, unregSha);
  assert.equal(pushCli(fx, "main", unregSha, unregSuite).status, 2);

  git(fx.product, "rm", "-q", "scripts/extra.mjs");
  git(fx.product, "commit", "-q", "-m", "remove extra");
  const cleanCodeSha = git(fx.product, "rev-parse", "HEAD");
  commitFile(fx.records, "metrics/blueprint.jsonl", `${JSON.stringify({ feature: "F-0002", status: "done" })}\n`, "mark F-0002 done");

  const staleScreen = checkJson(fx.config, cleanCodeSha);
  assert.equal(staleScreen.status, 0);
  const staleDrifts = staleScreen.json.drift.filter(d => d.kind === "mono-stale-unimplemented");
  assert.deepEqual([staleDrifts.length, staleDrifts[0].subsystemId, staleDrifts[0].feature], [1, "planned-feat", "F-0002"]);
  assert.equal(checkCli(fx.config, cleanCodeSha, "--strict").status, 2);
  assert.equal(attestCli(fx.config, "mono", cleanCodeSha, "no-contract-change", "actor", "waive stale").status, 2);

  for (const fn of [
    () => validateMonoContractSchema({ codeGlobs: [] }),
    () => validateMonoContractSchema({ codeGlobs: ["src/*.mjs"], unknown: true }),
    () => validateSsotSchema({ entries: [{ id: "m", doc: "docs/MONO.md", diagram: "../escape.drawio", watch: ["src/**"] }] }),
  ]) assert.throws(fn, SsotConfigError);
  const baseEntry = validateSsotSchema({ entries: [{ id: "m", doc: "docs/MONO.md", watch: ["src/**"] }] }).entries[0];
  const withDiag = validateSsotSchema({ entries: [{ id: "m", doc: "docs/MONO.md", diagram: "docs/architecture.drawio", watch: ["src/**"] }] }).entries[0];
  assert.notEqual(entryDigest(baseEntry), entryDigest(withDiag));
});
