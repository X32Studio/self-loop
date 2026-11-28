// F-0018, P-0020, P-0022, D-0016, D-0069
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { collectArchFacts } from "../scripts/lib/arch-facts.mjs";
import { proseLines } from "../scripts/lib/comments.mjs";
import { buildAlarmContext, readNormalEntry } from "../scripts/lib/normal-entry-source.mjs";
import { snapshot } from "../scripts/lib/plan.mjs";
import { loadForecastHistory } from "../scripts/lib/plan-time.mjs";
import { evaluateTimeEvidence } from "../scripts/lib/plan-time-evidence.mjs";
import { predicateReplay } from "../scripts/lib/predicate-replay.mjs";
import { runSuiteWithRelay } from "../scripts/lib/suite-relay.mjs";

const ACCEPTANCE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = dirname(ACCEPTANCE_DIR);
const REAL_GIT = (process.env.PATH ?? "").split(delimiter).map(d => join(d, "git")).find(p => existsSync(p)) ?? "git";
const LEAK_RE = new RegExp(["/Use" + "rs/", "/ho" + "me/", "\\bout" + "lit\\b", "\\bou" + "tis\\b", "\\bgpt-" + "6\\b", "\\bgemini-" + "4\\b"].join("|"), "i");
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const at = s => new Date(Date.parse("2026-11-22T00:00:00Z") + s * 1000).toISOString();

function makeTmp(t, prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeEnv(t, extra = {}) {
  const home = makeTmp(t, "vc-home-"), load = makeTmp(t, "vc-load-");
  const env = {
    ...process.env, HOME: home, SELF_LOOP_LOAD_DIR: load, SELF_LOOP_OWNER_STORE: join(home, "owner"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "gc.auto", GIT_CONFIG_VALUE_0: "0",
    GIT_CONFIG_KEY_1: "maintenance.auto", GIT_CONFIG_VALUE_1: "false",
    GIT_AUTHOR_NAME: "Critic", GIT_AUTHOR_EMAIL: "critic@example.invalid",
    GIT_COMMITTER_NAME: "Critic", GIT_COMMITTER_EMAIL: "critic@example.invalid",
    GIT_AUTHOR_DATE: "2026-11-22T00:00:00Z", GIT_COMMITTER_DATE: "2026-11-22T00:00:00Z", ...extra,
  };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  if (!("SELF_LOOP_RELAY_DIR" in extra)) delete env.SELF_LOOP_RELAY_DIR;
  return env;
}

function git(repo, env, ...argv) {
  const r = spawnSync(REAL_GIT, ["-C", repo, ...argv], { encoding: "utf8", env });
  assert.equal(r.status, 0, `git ${argv.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function commitFiles(repo, env, files, msg = "commit") {
  for (const [rel, body] of Object.entries(files)) {
    const full = join(repo, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, typeof body === "string" ? body : JSON.stringify(body));
  }
  git(repo, env, "add", "-A");
  git(repo, env, "-c", "core.hooksPath=/dev/null", "commit", "-qm", msg);
  return git(repo, env, "rev-parse", "HEAD");
}

function makeRepo(t, env, files = {}) {
  const dir = makeTmp(t, "vc-repo-");
  git(dir, env, "init", "-q", "-b", "main");
  if (Object.keys(files).length) commitFiles(dir, env, files, "init");
  return dir;
}

function withGitSpy(t, fn) {
  const bin = makeTmp(t, "vc-git-spy-"), log = join(bin, "calls.log"), spy = join(bin, "git");
  writeFileSync(spy, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(REAL_GIT)} "$@"\n`);
  chmodSync(spy, 0o755);
  const orig = process.env.PATH ?? "";
  process.env.PATH = `${bin}${delimiter}${orig}`;
  try {
    return fn({ calls: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []), clear: () => writeFileSync(log, "") });
  } finally { process.env.PATH = orig; }
}

test("F-0018/P-0022 Cleanliness Ratchet: 0 commentBloat, 0 bench-gate compatRemnants, scripts/lib <= 500L, 0 TB-01 outside dag.mjs, EXPERIENCE TB-01..12, 0 D-0069 leaks", () => {
  const facts = collectArchFacts(REPO_ROOT, "HEAD", { cache: false });
  assert.deepEqual(facts.antiRot.commentBloat, [], "commentBloat must be 0 across entire repo");
  assert.deepEqual(facts.antiRot.compatRemnants.filter(r => r.path === "scripts/bench-gate.mjs"), []);
  assert.deepEqual(facts.antiRot.hardcodedLiterals, []);
  assert.deepEqual(facts.antiRot.testRot, []);

  const libOver500 = Object.entries(facts.fileLines).filter(([p, n]) => p.startsWith("scripts/lib/") && n > 500);
  assert.deepEqual(libOver500, [], `scripts/lib/*.mjs > 500L: ${JSON.stringify(libOver500)}`);
  assert.ok(facts.fileLines["scripts/lib/plan-time-evidence.mjs"] < 500);

  const tb01Re = /["']merge-base["']\s*,\s*["']--is-ancestor["']|merge-base\s+--is-ancestor|["']--min-parents=2["']/;
  for (const dir of ["scripts", "scripts/lib"]) {
    for (const e of readdirSync(join(REPO_ROOT, dir), { withFileTypes: true })) {
      if (!e.isFile() || !e.name.endsWith(".mjs")) continue;
      const rel = `${dir}/${e.name}`;
      if (rel !== "scripts/lib/dag.mjs") assert.doesNotMatch(readFileSync(join(REPO_ROOT, rel), "utf8"), tb01Re, `TB-01 in ${rel}`);
    }
  }

  const exp = readFileSync(join(REPO_ROOT, "EXPERIENCE.md"), "utf8");
  assert.ok(exp.trimEnd().split("\n").length <= 140);
  for (let i = 1; i <= 12; i++) assert.ok(exp.includes(`TB-${String(i).padStart(2, "0")}`));
  for (const rel of [
    "EXPERIENCE.md", "scripts/lib/suite-relay.mjs", "scripts/lib/ci.mjs", "scripts/lib/normal-entry-source.mjs",
    "scripts/lib/plan-time.mjs", "scripts/lib/plan-time-evidence.mjs", "scripts/lib/predicate-replay.mjs",
    "scripts/test/experience-guard.test.mjs", "acceptance/velocity-and-cleanliness.test.mjs",
  ]) {
    const body = readFileSync(join(REPO_ROOT, rel), "utf8");
    assert.doesNotMatch(body, LEAK_RE, `D-0069 leak in ${rel}`);
    if (rel.endsWith(".mjs")) assert.deepEqual(proseLines(rel, body), [], `prose comment in ${rel}`);
  }
});

test("TB-11 Scale-Invariant History: loadForecastHistory & evaluateTimeEvidence across >= 40 commits + merge/modify/delete in < 5s and O(1) spawns", t => {
  const env = makeEnv(t);
  const repo = makeRepo(t, env, { "decisions/D-0001.md": "# D-0001\nby: owner\nApproved\n" });
  const c0 = git(repo, env, "rev-parse", "HEAD");
  const mkRef = (path, c = c0) => ({ repository: repo, commit: c, path, sha256: hash(snapshot(repo, c).bytes(path)) });
  const auth = mkRef("decisions/D-0001.md", c0);
  const pkg = id => ({ id, authority: ["D-0001"], goal: id, files: [], needs: [], role: "actor", handoff: `R-0001-actor-${id}`, interface: "fixed", acceptance: "fixed" });
  const plan = {
    id: "PL-0001", scope: "s", phase: "v1",
    packages: [pkg("a"), { id: "cr", authority: ["D-0001"], goal: "cr", files: [], needs: ["a"], reviews: ["a"], role: "critic", handoff: "R-0001-critic-cr", interface: "fixed", acceptance: "fixed" },
      { id: "j", authority: ["D-0001"], goal: "j", files: [], needs: ["cr"], role: "judge", handoff: "R-0001-judge", interface: "fixed", acceptance: "fixed" }],
    time: { schema: "plan-time/v2", rootPlan: "PL-0001", baseline: { previousRoot: null, startedAt: at(0), startRefs: [auth], deadline: { at: at(100), authorityRefs: [auth] }, minimum: { outcome: "done", criteriaRefs: [auth], authorityRefs: [auth] }, promises: [] } },
  };
  const base = commitFiles(repo, env, { "plans/PL-0001.md": plan }, "base plan");
  const planRef = mkRef("plans/PL-0001.md", base);
  const obs = (reason, parents = [], basedOn = base) => {
    const o = {
      schema: "plan-forecast/v1", rootRef: planRef, planRef, parents,
      outlook: { asOf: at(0), observation: { observedAt: at(0), recordedAt: at(0), evidenceRefs: [auth] }, basedOn, inputs: [auth], releasePackages: ["a"], reserve: { remaining: { lowSeconds: 1, highSeconds: 2 }, covers: ["r"], basisRefs: [auth], assumptions: [] }, checkpointAt: at(10), change: { reason, authorityRefs: [auth], deferredPackages: [] }, outcome: { state: "active", evidenceRefs: [], deliveredAt: null } },
      estimates: { a: { asOf: at(0), remaining: { lowSeconds: 2, highSeconds: 3 }, availableAfter: { lowSeconds: 0, highSeconds: 0 }, basisRefs: [auth], assumptions: ["cap"], unknowns: [] } },
      promisesAdded: [],
    };
    const bytes = JSON.stringify(o);
    return { path: `forecasts/FO-${hash(bytes)}.json`, bytes };
  };
  const f1 = obs("initial"), afterF1 = commitFiles(repo, env, { [f1.path]: f1.bytes }, "fo-1");
  git(repo, env, "checkout", "-qb", "side", afterF1);
  const f2 = obs("side-branch", [mkRef(f1.path, afterF1)], afterF1);
  const sideTip = commitFiles(repo, env, { [f2.path]: f2.bytes }, "fo-2-side");
  git(repo, env, "checkout", "-q", "main");
  for (let i = 1; i <= 42; i++) commitFiles(repo, env, { [`docs/n-${i}.md`]: `${i}\n` }, `noise-${i}`);
  git(repo, env, "merge", "--no-ff", "-qm", "merge side", sideTip);
  const merged = commitFiles(repo, env, { "docs/after-merge.md": "ok\n" }, "after-merge");

  const t0 = Date.now(), qSnap = snapshot(repo, merged);
  const res = withGitSpy(t, ({ calls }) => {
    const h = loadForecastHistory(repo, merged, "PL-0001");
    const ev = evaluateTimeEvidence({ stateAtQ: qSnap, plan, now: at(5) });
    const list = calls();
    assert.equal(list.filter(l => l.includes("merge-base")).length, 0);
    assert.ok(list.filter(l => l.includes("ls-tree")).length <= 16, `unexpected O(N) ls-tree storm: ${list.filter(l => l.includes("ls-tree")).length}`);
    assert.ok(list.filter(l => /\blog\b/.test(l)).length <= 4);
    return { h, ev };
  });
  assert.ok(Date.now() - t0 < 5000);
  assert.deepEqual(res.h.errors, []);
  assert.deepEqual(res.h.observations.map(o => o.ref.path), [f1.path, f2.path]);
  assert.equal(res.ev.scopeByObservation[f1.path].verification, "unverified");

  git(repo, env, "checkout", "-qb", "evil-branch", merged);
  const evilSide = commitFiles(repo, env, { "docs/evil-side.md": "s\n" }, "side-e");
  git(repo, env, "checkout", "-q", "main");
  git(repo, env, "merge", "--no-ff", "--no-commit", evilSide);
  writeFileSync(join(repo, f2.path), "{\"tampered\":true}\n");
  git(repo, env, "add", "-A");
  git(repo, env, "-c", "core.hooksPath=/dev/null", "commit", "-qm", "evil-modify");
  assert.match(loadForecastHistory(repo, git(repo, env, "rev-parse", "HEAD"), "PL-0001").errors.join("\n"), /modified/);

  git(repo, env, "rm", "-q", f1.path);
  git(repo, env, "-c", "core.hooksPath=/dev/null", "commit", "-qm", "delete-f1");
  assert.match(loadForecastHistory(repo, git(repo, env, "rev-parse", "HEAD"), "PL-0001").errors.join("\n"), /deleted/);
});

test("TB-11 Scale-Invariant Alarm & Replay History: readNormalEntry alarmIdentity and predicateReplay across >= 40 commits in < 5s", t => {
  const env = makeEnv(t);
  const row1 = JSON.stringify({ time: at(1), round: 1, phase: "v1", area: "core", role: "judge", model: "m", verdict: "CONTINUE", opened: "-", closed: "-", suite: "1/0", owner: "0", commit: "a".repeat(40), ci: "failure" });
  const row2 = JSON.stringify({ time: at(2), round: 2, phase: "v1", area: "core", role: "judge", model: "m", verdict: "CONTINUE", opened: "-", closed: "-", suite: "1/0", owner: "0", commit: "b".repeat(40), ci: "failure" });
  const stall1 = JSON.stringify({ type: "stall", key: `stall:v1:${at(1)}`, time: at(1), phase: "v1", since: at(1), source: "tick" });
  const repo = makeRepo(t, env, { "README.md": "# r\n", "loop.json": { product: ".", branch: "main", records: ".", workDir: "../w", phase: "v1", briefs: {}, agents: { critic: { runner: "codex" }, actor: { runner: "codex" }, judge: { runner: "codex" }, reviewer: { runner: "codex" } }, gates: { require: [] } } });
  const c1 = commitFiles(repo, env, { "metrics/trajectory.jsonl": `${row1}\n`, "metrics/alarms.jsonl": `${stall1}\n`, "metrics/handoffs.jsonl": "" }, "alarm-1");
  const idAtC1 = readNormalEntry({ records: repo, revision: c1, phase: "v1", alarmSourcesOnly: true }).trajectory.firings[0].occurrenceId;
  for (let i = 1; i <= 42; i++) commitFiles(repo, env, { [`docs/note-${i}.md`]: `n${i}\n` }, `n-${i}`);
  const c44 = commitFiles(repo, env, { "metrics/trajectory.jsonl": `${row1}\n${row2}\n` }, "add-row2");

  const t0 = Date.now();
  const s44 = withGitSpy(t, ({ calls }) => {
    const src = readNormalEntry({ records: repo, revision: c44, phase: "v1", alarmSourcesOnly: true });
    const ctx = buildAlarmContext({ records: repo, revision: c44, phase: "v1", detectorRevision: "32c9634ed2457e47e1e12f4a3d4e59a337a3472a", trajectory: { validation: "valid", firings: src.trajectory.firings, undiagnosedKeys: ["ci-not-green:v1:1"] }, stall: { validation: "valid", currentKey: `stall:v1:${at(1)}` } });
    const replay = predicateReplay(repo, { revision: c44, phase: "v1", cited: [{ word: "W-0000000001", intervention: "I-0001", time: at(10), predicate: "advancing-round-due" }] });
    assert.equal(calls().filter(l => l.includes("ls-tree")).length, 0, "must not poll ls-tree across 42 unrelated commits");
    return { src, ctx, replay };
  });
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(s44.src.trajectory.firings[0].occurrenceId, idAtC1, "occurrenceId stays pinned across >= 40 commits");
  assert.equal(s44.src.stall.rows[0].occurrenceId.startsWith("alarm-"), true);
  assert.equal(s44.ctx.trajectory.validation, "valid");
  assert.equal(s44.replay.predicates["advancing-round-due"].falseAlarms, 0);

  rmSync(join(repo, "metrics"), { recursive: true, force: true });
  symlinkSync("elsewhere", join(repo, "metrics"));
  git(repo, env, "add", "-A");
  git(repo, env, "-c", "core.hooksPath=/dev/null", "commit", "-qm", "symlink-break");
  rmSync(join(repo, "metrics"), { force: true });
  const cReset = commitFiles(repo, env, { "metrics/trajectory.jsonl": `${row1}\n` }, "restore");
  assert.notEqual(readNormalEntry({ records: repo, revision: cReset, phase: "v1", alarmSourcesOnly: true }).trajectory.firings[0].occurrenceId, idAtC1);

  const cDup = commitFiles(repo, env, { "metrics/trajectory.jsonl": `${row1}\n${row1}\n` }, "dup");
  assert.deepEqual(readNormalEntry({ records: repo, revision: cDup, phase: "v1", alarmSourcesOnly: true }).trajectory.ambiguousKeys, ["ci-not-green:v1:1"]);
});

test("TB-12 Watchdog & LPT: runSuiteWithRelay enforces 600ms timeout + kills grandchild PID and dispatches slow cached file first with sorted logs", t => {
  const env = makeEnv(t), state = makeTmp(t, "vc-relay-state-"), pidFile = join(state, "grandchild.pid");
  const childCode = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);`;
  const hangRepo = makeRepo(t, env, {
    VERSION: "1.0.0\n",
    "scripts/test/hang.test.mjs": `import { spawn } from "node:child_process";\nimport { existsSync } from "node:fs";\nimport test from "node:test";\ntest("hang", async () => {\n  spawn(process.execPath, ["-e", ${JSON.stringify(childCode)}], { stdio: ["ignore", "inherit", "inherit"] });\n  while (!existsSync(${JSON.stringify(pidFile)})) await new Promise(r => setTimeout(r, 15));\n  await new Promise(() => {});\n});\n`,
  });
  const t0 = Date.now();
  const hung = runSuiteWithRelay({
    repo: hangRepo, commit: git(hangRepo, env, "rev-parse", "HEAD"), command: "node --test scripts/test",
    format: "node-test", fileTimeoutMs: 600, execution: { executable: process.execPath, digest: "a".repeat(64) }, env,
  });
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(hung.exit !== 0, true);
  assert.match(hung.log, /relay file timed out after 600ms/);
  const gPid = Number(readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isInteger(gPid) && gPid > 0);
  if (process.platform !== "win32") {
    let alive = true;
    for (let i = 0; i < 20; i++) {
      try { process.kill(gPid, 0); } catch (e) { if (e.code === "ESRCH") { alive = false; break; } }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
    assert.equal(alive, false, `grandchild PID ${gPid} leaked`);
  }

  const orderLog = join(state, "order.log"), slowFlag = join(state, "slow.flag"), relayDir = makeTmp(t, "vc-lpt-");
  writeFileSync(slowFlag, "1");
  const mkTest = (name, slow) => `import assert from "node:assert/strict";\nimport { appendFileSync, existsSync, rmSync } from "node:fs";\nimport test from "node:test";\ntest(${JSON.stringify(name)}, async () => { appendFileSync(${JSON.stringify(orderLog)}, ${JSON.stringify(name + "\n")}); ${slow ? `if (existsSync(${JSON.stringify(slowFlag)})) { rmSync(${JSON.stringify(slowFlag)}); await new Promise(r => setTimeout(r, 300)); }` : ""} assert.equal(1, 1); });\n`;
  const lptRepo = makeRepo(t, env, {
    VERSION: "1.0.0\n", "src/x.mjs": "export const x = 1;\n",
    "scripts/test/a-fast.test.mjs": mkTest("a", false), "scripts/test/b-fast.test.mjs": mkTest("b", false), "scripts/test/z-slow.test.mjs": mkTest("z", true),
  });
  const lptEnv = { ...env, SELF_LOOP_RELAY_DIR: relayDir }, exec = { executable: process.execPath, digest: "a".repeat(64) };
  assert.equal(runSuiteWithRelay({ repo: lptRepo, commit: git(lptRepo, env, "rev-parse", "HEAD"), command: "node --test scripts/test", format: "node-test", execution: exec, concurrency: 1, env: lptEnv }).exit, 0);
  writeFileSync(orderLog, "");
  const h2 = commitFiles(lptRepo, env, { "src/x.mjs": "export const x = 2;\n" }, "bump");
  const warm = runSuiteWithRelay({ repo: lptRepo, commit: h2, command: "node --test scripts/test", format: "node-test", execution: exec, concurrency: 1, env: lptEnv });
  assert.equal(warm.exit, 0);
  assert.equal(readFileSync(orderLog, "utf8").trim().split("\n")[0], "z");
  assert.ok(warm.log.indexOf("# relay scripts/test/a-fast.test.mjs") < warm.log.indexOf("# relay scripts/test/b-fast.test.mjs"));
  assert.ok(warm.log.indexOf("# relay scripts/test/b-fast.test.mjs") < warm.log.indexOf("# relay scripts/test/z-slow.test.mjs"));
});

test("Public Mirror Sync: scripts/lib/ci.mjs loads and exports pushCommit/ciGreen both with and without scoped-release.mjs", t => {
  const env = makeEnv(t), mirror = makeTmp(t, "vc-mirror-");
  cpSync(join(REPO_ROOT, "scripts"), join(mirror, "scripts"), { recursive: true, filter: p => !p.endsWith("/test") && !p.includes("/test/") });
  rmSync(join(mirror, "scripts/lib/scoped-release.mjs"), { force: true });
  const repo = makeRepo(t, env, { "a.txt": "1\n" });
  git(repo, env, "remote", "add", "origin", "https://github.com/example-org/example-app.git");
  const head = git(repo, env, "rev-parse", "HEAD");
  const probe = modUrl => spawnSync(process.execPath, ["--input-type=module", "-e", `
    const ci = await import(${JSON.stringify(modUrl)});
    const pushed = ci.pushCommit({ repo: ${JSON.stringify(repo)}, sha: "HEAD", branch: "main", suite: {}, releaseAdmission: {} });
    const green = ci.ciGreen({ repo: ${JSON.stringify(repo)}, sha: ${JSON.stringify(head)}, require: ["github-actions/verify"], fetchRuns: () => [{ id: 1, app: "github-actions", name: "verify", status: "completed", conclusion: "success", started_at: "2026-11-22T00:00:00Z" }] });
    console.log(JSON.stringify({ exportsOk: typeof ci.pushCommit === "function" && typeof ci.ciGreen === "function", pushed, ok: green.ok, ci: green.ci }));
  `], { encoding: "utf8", env });

  const withSr = probe(pathToFileURL(join(REPO_ROOT, "scripts/lib/ci.mjs")).href);
  assert.equal(withSr.status, 0, withSr.stderr);
  const jWith = JSON.parse(withSr.stdout);
  assert.equal(jWith.exportsOk, true);
  assert.equal(jWith.pushed.refused, "ATOMIC_REQUIRED: use scoped version-gate release");
  if (existsSync(join(REPO_ROOT, "scripts/lib/scoped-release.mjs"))) assert.notEqual(jWith.pushed.scoped?.error, "SCOPED_RELEASE_UNAVAILABLE");
  else assert.equal(jWith.pushed.scoped?.error, "SCOPED_RELEASE_UNAVAILABLE");
  assert.deepEqual([jWith.ok, jWith.ci], [true, "success"]);

  const withoutSr = probe(pathToFileURL(join(mirror, "scripts/lib/ci.mjs")).href);
  assert.equal(withoutSr.status, 0, withoutSr.stderr);
  const jWithout = JSON.parse(withoutSr.stdout);
  assert.equal(jWithout.exportsOk, true);
  assert.equal(jWithout.pushed.pushed, false);
  assert.equal(jWithout.pushed.refused, "ATOMIC_REQUIRED: use scoped version-gate release");
  assert.deepEqual(jWithout.pushed.scoped, { ok: false, error: "SCOPED_RELEASE_UNAVAILABLE" });
  assert.deepEqual([jWithout.ok, jWithout.ci], [true, "success"]);
});
