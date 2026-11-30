// D-0004, D-0064, F-0021
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { tipProblem } from "../lib/tip.mjs";
import { compareVersions, isRelease, parseVersion } from "../lib/version.mjs";
import { git, initGitRepo, repo as makeRepo, scripts, skill, temp, writeFiles } from "./helpers.mjs";

process.env.SELF_LOOP_LOAD_DIR = temp("self-loop-load-");
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "NODE_TEST_CONTEXT"));
const GREEN = "import test from 'node:test'; test('fixture', () => {});\n";
const RED = "import test from 'node:test'; test('fixture', () => { throw Error('red fixture'); });\n";
const testPath = "scripts/test/example.test.mjs";

function setup({ version = "0.4.0", suite = GREEN, hooks = true, files = {} } = {}) {
  const remote = initGitRepo({}, { prefix: "remote-", bare: true }), repo = initGitRepo({}, { prefix: "dev-" });
  mkdirSync(join(repo, "scripts", "lib"), { recursive: true });
  for (const e of readdirSync(scripts, { withFileTypes: true })) {
    if (e.name !== "test") cpSync(join(scripts, e.name), join(repo, "scripts", e.name), { recursive: true });
  }
  cpSync(join(skill, ".githooks"), join(repo, ".githooks"), { recursive: true });
  mkdirSync(join(repo, "scripts/test"));
  cpSync(join(scripts, "test/index.js"), join(repo, "scripts/test/index.js"));
  writeFiles(repo, { [testPath]: suite, ...files, VERSION: `${version}\n` });
  git(repo, "add", "-A"); git(repo, "commit", "-qm", version);
  if (hooks) git(repo, "config", "core.hooksPath", ".githooks");
  git(repo, "remote", "add", "origin", remote);
  return { repo, remote };
}
const push = (repo, ...refs) => spawnSync("git", ["-C", repo, "push", "origin", ...refs], { encoding: "utf8", env });
const gate = (repo, ...args) => spawnSync(process.execPath, [join(repo, "scripts", "version-gate.mjs"), ...args], { cwd: repo, encoding: "utf8", env });
const release = (repo, ...args) => gate(repo, "release", ...args);
const refs = repo => git(repo, "for-each-ref", "--format=%(refname)");
const setVersion = (repo, version, msg = version) => { writeFileSync(join(repo, "VERSION"), `${version}\n`); git(repo, "commit", "-qam", msg); };

test("versions are X.Y.Z or X.Y.Z-<prerelease> and order by SemVer precedence", () => {
  const v = parseVersion, sorted = list => [...list].sort((a, b) => compareVersions(v(a), v(b)));
  assert.deepEqual(v("0.4.0\n"), { text: "0.4.0", core: [0n, 4n, 0n], pre: [] });
  assert.deepEqual(v("0.4.4-v1.5").pre, ["v1", 5n]);
  for (const bad of ["0.4", "v0.4.0", "0.4.4-", "0.4.4-v1..5", "0.4.4-v1.05", "0.4.4+build", "0.4.4-v1.5+build", "0.4.4-v1_5", "0.04.2", "00.4.2", "0.4.02", "0.4.2-rc.01", "0.4.2+build"]) {
    assert.equal(v(bad), null, bad);
  }
  assert.ok(isRelease(v("0.4.4")) && !isRelease(v("0.4.4-v1.5")));
  assert.ok(compareVersions(v("0.10.0"), v("0.9.9")) > 0 && compareVersions(v("1.2.3"), v("1.2.3")) === 0);
  const order = ["0.4.3", "0.4.4-v1.5", "0.4.4-v1.6", "0.4.4-v1.10", "0.4.4", "0.5.0-v2.1"];
  assert.deepEqual(sorted([...order].reverse()), order);
  const spec = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0"];
  assert.deepEqual(sorted([...spec].reverse()), spec);
  assert.ok(compareVersions(v("1.0.0-1"), v("1.0.0-a")) < 0);
});

test("release tags and pushes; pushes require raised tagged version, matching immutable tags, clean tree, and valid VERSION", () => {
  const { repo, remote } = setup();
  assert.equal(release(repo).status, 0);
  assert.equal(git(remote, "rev-parse", "refs/tags/v0.4.0^{commit}"), git(repo, "rev-parse", "HEAD"));
  writeFileSync(join(repo, "a.txt"), "change\n"); git(repo, "add", "a.txt"); git(repo, "commit", "-qm", "change");
  assert.match(push(repo, "main").stderr, /VERSION 0\.4\.0.*not greater.*0\.4\.0/);
  setVersion(repo, "0.4.1");
  assert.match(push(repo, "main").stderr, /tag v0\.4\.1.*pushed commit/);
  assert.equal(release(repo).status, 0);
  assert.equal(git(remote, "rev-parse", "main"), git(repo, "rev-parse", "HEAD"));

  git(repo, "tag", "v9.9.9");
  assert.match(push(repo, "refs/tags/v9.9.9").stderr, /v9\.9\.9.*VERSION.*0\.4\.1/);
  git(repo, "tag", "-f", "v0.4.0");
  assert.match(push(repo, "-f", "refs/tags/v0.4.0").stderr, /v0\.4\.0.*never moves/);
  assert.match(push(repo, ":refs/tags/v0.4.0").stderr, /never deleted/);

  writeFileSync(join(repo, "stray.txt"), "x\n");
  assert.match(release(repo).stderr, /working tree.*not clean/);
  rmSync(join(repo, "stray.txt"));
  setVersion(repo, "0.4", "bad");
  assert.match(release(repo).stderr, /VERSION "0\.4" is not X\.Y\.Z/);
});

test("local tag does not cover branch until pushed; tag-only, mixed, and unhooked releases run suite and validate VERSION", () => {
  const { repo, remote } = setup();
  git(repo, "tag", "-a", "v0.4.0", "-m", "fixture");
  assert.match(push(repo, "main").stderr, /tag v0\.4\.0.*pushed commit/);
  assert.equal(refs(remote), "");
  assert.deepEqual([push(repo, "v0.4.0").status, push(repo, "main").status], [0, 0]);

  const redRepo = setup({ suite: RED });
  git(redRepo.repo, "tag", "-a", "v0.4.0", "-m", "red");
  const redSha = git(redRepo.repo, "rev-parse", "HEAD");
  const attempt = (...a) => spawnSync("git", ["push", "origin", ...a], { cwd: redRepo.repo, encoding: "utf8", env: { ...env, SELF_LOOP_SKIP_SUITE: "1" } });
  for (const args of [["v0.4.0"], ["main", "v0.4.0"]]) {
    const r = attempt(...args);
    assert.notEqual(r.status, 0); assert.match(r.stderr, /suite.*not green/); assert.equal(refs(redRepo.remote), "");
  }
  writeFiles(redRepo.repo, { [testPath]: GREEN, VERSION: "0.4.1\n" }); git(redRepo.repo, "commit", "-qam", "green"); git(redRepo.repo, "tag", "v0.4.1");
  assert.match(attempt("main", "v0.4.1", "v0.4.0").stderr, new RegExp(`suite.*not green.*${redSha.slice(0, 7)}`));
  assert.equal(refs(redRepo.remote), "");

  const badVer = setup({ version: "wrong" }); git(badVer.repo, "tag", "vwrong");
  assert.match(push(badVer.repo, "vwrong").stderr, /VERSION.*not X\.Y\.Z/); assert.equal(refs(badVer.remote), "");

  const unhookedRed = setup({ hooks: false, suite: RED });
  assert.match(release(unhookedRed.repo).stderr, /suite.*not green/); assert.equal(refs(unhookedRed.remote), "");
});

test("release atomicity, --branch targeting, pre-commit index testing, and large SemVer comparison", () => {
  const atomic = setup();
  writeFileSync(join(atomic.remote, "hooks/update"), '#!/bin/sh\n[ "$1" != refs/heads/main ]\n', { mode: 0o755 });
  assert.notEqual(release(atomic.repo).status, 0); assert.equal(refs(atomic.remote), "");

  const branched = setup({ hooks: false });
  git(branched.repo, "branch", "maintenance");
  const selected = git(branched.repo, "rev-parse", "maintenance");
  writeFiles(branched.repo, { VERSION: "0.4.1\n", [testPath]: RED }); git(branched.repo, "commit", "-qam", "unrelated HEAD");
  assert.equal(release(branched.repo, "--branch", "maintenance").status, 0);
  assert.deepEqual([git(branched.remote, "rev-parse", "maintenance"), git(branched.remote, "rev-parse", "refs/tags/v0.4.0^{commit}")], [selected, selected]);
  assert.doesNotMatch(refs(branched.remote), /0\.4\.1/);

  const idx = setup();
  writeFileSync(join(idx.repo, testPath), RED); git(idx.repo, "add", testPath); writeFileSync(join(idx.repo, testPath), GREEN);
  const c = spawnSync("git", ["commit", "-qm", "red staged test"], { cwd: idx.repo, encoding: "utf8", env });
  assert.notEqual(c.status, 0); assert.match(c.stderr, /red fixture/); assert.match(git(idx.repo, "show", `:scripts/test/example.test.mjs`), /red fixture/);

  const big = setup({ version: "1.0.9007199254740992" });
  assert.equal(release(big.repo).status, 0);
  setVersion(big.repo, "1.0.9007199254740993", "raise");
  assert.equal(release(big.repo).status, 0);
  assert.match(refs(big.remote), /v1\.0\.9007199254740993/);
});

test("unattested remote updates stay open across subsequent releases until reconciled to committed evidence", () => {
  const { repo, remote } = setup();
  const records = makeRepo({ "decisions/D-0003.md": "# D-0003\n\nOwner approved an emergency push.\n" });
  const scan = (...a) => gate(repo, "reconcile", "--remote", "origin", "--branch", "main", "--records", records, ...a);
  assert.equal(release(repo).status, 0);
  assert.deepEqual(JSON.parse(scan().stdout), []);
  setVersion(repo, "0.4.1", "emergency");
  const unhooked = temp(); git(unhooked, "clone", "-q", "--no-hardlinks", repo, "."); git(unhooked, "push", "-q", remote, "main");
  const [finding] = JSON.parse(scan().stdout);
  assert.deepEqual([finding.ref, finding.sha], ["refs/heads/main", git(repo, "rev-parse", "HEAD")]);
  setVersion(repo, "0.4.2", "ordinary");
  assert.equal(release(repo).status, 0);
  assert.deepEqual(JSON.parse(scan().stdout).map(r => r.id), [finding.id]);
  assert.notEqual(scan("--close", finding.id, "--cite", "D-9999").status, 0);
  assert.deepEqual(JSON.parse(scan("--close", finding.id, "--cite", "D-0003").stdout), []);
  assert.deepEqual(JSON.parse(scan().stdout), []);

  for (const hooks of [true, false]) {
    const s = setup({ hooks });
    assert.equal(release(s.repo).status, 0);
    setVersion(s.repo, "0.4.1", "bypass");
    const bypassed = git(s.repo, "rev-parse", "HEAD");
    git(s.remote, "fetch", "--no-tags", s.repo, "main:refs/heads/main");
    setVersion(s.repo, "0.4.2", "ordinary");
    git(s.repo, "tag", "-a", "v0.4.2", "-m", "fixture");
    assert.equal((hooks ? push(s.repo, "main", "v0.4.2") : release(s.repo)).status, 0);
    assert.equal(git(s.remote, "rev-parse", "main"), git(s.repo, "rev-parse", "HEAD"));
    assert.deepEqual(JSON.parse(gate(s.repo, "reconcile", "--branch", "main").stdout).map(({ ref, sha }) => [ref, sha]), [["refs/heads/main", bypassed]]);
  }
});

test("prerelease VERSION precedence, immutability, and tip VERSION-only fast-forward rules", () => {
  const { repo, remote } = setup({ version: "0.4.3" });
  assert.equal(release(repo).status, 0);
  setVersion(repo, "0.4.4-v1.5");
  assert.match(push(repo, "main").stderr, /tag v0\.4\.4-v1\.5.*pushed commit/);
  assert.equal(release(repo).status, 0);
  assert.equal(git(remote, "rev-parse", "refs/tags/v0.4.4-v1.5^{commit}"), git(repo, "rev-parse", "HEAD"));
  setVersion(repo, "0.4.4-v1.6"); git(repo, "tag", "v0.4.4-v1.6");
  assert.equal(push(repo, "main", "v0.4.4-v1.6").status, 0);
  setVersion(repo, "0.4.4-v1.5.1");
  assert.match(release(repo).stderr, /VERSION 0\.4\.4-v1\.5\.1.*not greater.*0\.4\.4-v1\.6/);
  assert.equal(git(repo, "tag", "--list", "v0.4.4-v1.5.1"), "");
  git(repo, "reset", "-q", "--hard", "HEAD~1");
  setVersion(repo, "0.4.4"); assert.equal(release(repo).status, 0);
  setVersion(repo, "0.4.4-v1.7"); assert.match(release(repo).stderr, /VERSION 0\.4\.4-v1\.7.*not greater.*0\.4\.4/);
  git(repo, "reset", "-q", "--hard", "HEAD~1");
  git(repo, "tag", "-f", "v0.4.4-v1.5", "HEAD");
  assert.match(push(repo, "-f", "refs/tags/v0.4.4-v1.5").stderr, /v0\.4\.4-v1\.5.*never moves/);
  assert.match(push(repo, ":refs/tags/v0.4.4-v1.6").stderr, /v0\.4\.4-v1\.6.*never deleted/);
  setVersion(repo, "0.4.5+build.1");
  assert.match(push(repo, "main").stderr, /VERSION "0\.4\.5\+build\.1" is not X\.Y\.Z or X\.Y\.Z-<prerelease>/);

  const tipRepo = setup().repo, base = git(tipRepo, "rev-parse", "HEAD");
  writeFileSync(join(tipRepo, "VERSION"), "draft\n");
  const index = readFileSync(join(tipRepo, ".git", "index")), made = gate(tipRepo, "tip", "--version", "0.4.1");
  assert.equal(made.status, 0, made.stderr);
  const sha = made.stdout.trim();
  assert.match(sha, /^[0-9a-f]{40}$/);
  assert.deepEqual([git(tipRepo, "rev-parse", "main"), git(tipRepo, "rev-parse", `${sha}^`), git(tipRepo, "show", `${sha}:VERSION`), tipProblem(tipRepo, base, sha)], [sha, base, "0.4.1", null]);
  assert.deepEqual([readFileSync(join(tipRepo, "VERSION"), "utf8"), readFileSync(join(tipRepo, ".git", "index"))], ["draft\n", index]);
  assert.match(made.stderr, /checked out in/);
  for (const [ver, code] of [["0.4", 64], ["0.4.1-rc.01", 64], ["0.4.1", 2], ["0.4.1-rc.1", 2], ["0.3.9", 2]]) {
    assert.deepEqual([gate(tipRepo, "tip", "--version", ver).status, git(tipRepo, "rev-parse", "main")], [code, sha], ver);
  }
  assert.equal(gate(tipRepo, "tip").status, 64);
  const behind = gate(tipRepo, "tip", "--version", "0.5.0", "--on", base);
  assert.deepEqual([behind.status, git(tipRepo, "rev-parse", `${behind.stdout.trim()}^`), git(tipRepo, "rev-parse", "main")], [2, base, sha]);
  assert.match(behind.stderr, /was not moved/);
  const created = gate(tipRepo, "tip", "--version", "0.5.0", "--on", base, "--branch", "release/0.5");
  assert.deepEqual([created.status, git(tipRepo, "rev-parse", "release/0.5")], [0, created.stdout.trim()]);
  assert.doesNotMatch(created.stderr, /checked out/);
  assert.equal(gate(tipRepo, "tip", "--version", "0.6.0", "--branch", "absent").status, 64);
  git(tipRepo, "checkout", "-q", "--detach", base);
  assert.equal(gate(tipRepo, "tip", "--version", "0.6.0").status, 64);
  git(tipRepo, "rm", "-q", "--cached", "VERSION");
  const bare = git(tipRepo, "commit-tree", git(tipRepo, "write-tree"), "-p", base, "-m", "no VERSION");
  const none = gate(tipRepo, "tip", "--version", "0.6.0", "--on", bare, "--branch", "other");
  assert.equal(none.status, 2); assert.match(none.stderr, /VERSION "missing"/);
});

for (const acceptance of [false, true]) {
  test(`one tree, one suite run${acceptance ? " with acceptance cases" : ""}: pre-push and release reuse pre-commit or suite-green.mjs`, () => {
    const counter = join(temp(), "runs");
    const probe = name => `import test from 'node:test'; import { appendFileSync } from 'node:fs'; test('${name}', () => appendFileSync(${JSON.stringify(counter)}, '${name}\\n'));\n`;
    const files = { "scripts/test/helper.mjs": `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(counter)}, 'helper\\n');\n` };
    if (acceptance) Object.assign(files, { "acceptance/probe.test.mjs": probe("acceptance"), "acceptance/nested/deep.test.mjs": probe("nested") });
    const { repo, remote } = setup({ suite: probe("unit"), files });
    const command = `node --test ${testPath}${acceptance ? " acceptance/probe.test.mjs" : ""}`;
    const runs = () => (existsSync(counter) ? readFileSync(counter, "utf8").split("\n").filter(Boolean).sort() : []);
    const measured = n => Array.from({ length: n }, () => (acceptance ? ["acceptance", "unit"] : ["unit"])).flat().sort();
    const bump = (version, ...flags) => { writeFiles(repo, { "scripts/marker.mjs": `export const v = ${JSON.stringify(version)};\n`, VERSION: `${version}\n` }); git(repo, "add", "scripts/marker.mjs", "VERSION"); git(repo, "commit", "-qm", version, ...flags); };
    const reused = (r, sha) => { assert.equal(r.status, 0, r.stderr); assert.match(r.stderr, new RegExp(`version-gate: reused \\S+/self-loop-suite/\\S+ for ${sha.slice(0, 7)}`)); };

    bump("0.4.1"); assert.deepEqual(runs(), measured(1));
    git(repo, "tag", "v0.4.1"); reused(push(repo, "main", "v0.4.1"), git(repo, "rev-parse", "HEAD"));
    assert.deepEqual(runs(), measured(1));

    bump("0.4.2", "--no-verify"); const head = git(repo, "rev-parse", "HEAD");
    assert.equal(spawnSync(process.execPath, [join(repo, "scripts", "suite-green.mjs"), "--repo", repo, "--sha", head, "--command", command, "--format", "node-test"], { cwd: repo, encoding: "utf8", env }).status, 0);
    assert.deepEqual(runs(), measured(2));
    git(repo, "tag", "v0.4.2"); reused(push(repo, "main", "v0.4.2"), head);
    assert.deepEqual(runs(), measured(2));

    bump("0.4.3"); assert.deepEqual(runs(), measured(3));
    reused(release(repo), git(repo, "rev-parse", "HEAD"));
    assert.deepEqual(runs(), measured(3));
    assert.equal(git(remote, "rev-parse", "refs/tags/v0.4.3^{commit}"), git(repo, "rev-parse", "HEAD"));
  });
}

test("D-0064 T6: pre-commit fast-passes VERSION/docs-only commits and release reuses codeTree receipt", () => {
  const counter = join(temp(), "t6-runs");
  const probe = `import test from 'node:test'; import { appendFileSync } from 'node:fs'; test('unit', () => appendFileSync(${JSON.stringify(counter)}, 'run\\n'));\n`;
  const { repo, remote } = setup({ suite: probe });
  const runCount = () => (existsSync(counter) ? readFileSync(counter, "utf8").split("\n").filter(Boolean).length : 0);
  const gitCommit = (files, msg) => { writeFiles(repo, files); git(repo, "add", ...Object.keys(files)); return spawnSync("git", ["-C", repo, "commit", "-m", msg], { encoding: "utf8", env }); };

  assert.equal(gitCommit({ "scripts/code.mjs": "export const x = 1;\n" }, "code").status, 0);
  assert.equal(runCount(), 1);
  const verCommit = gitCommit({ VERSION: "0.4.1\n" }, "bump VERSION");
  assert.equal(verCommit.status, 0); assert.match(verCommit.stdout + verCommit.stderr, /pre-commit: fast-pass \(VERSION\/docs-only\)/);
  assert.equal(runCount(), 1);
  const rel = release(repo);
  assert.equal(rel.status, 0, rel.stderr); assert.match(rel.stderr, /version-gate: reused/);
  assert.deepEqual([runCount(), git(remote, "rev-parse", "refs/tags/v0.4.1^{commit}")], [1, git(repo, "rev-parse", "HEAD")]);
  const docsCommit = gitCommit({ "docs/guide.md": "# Guide\n", "README.md": "# Readme\n" }, "docs");
  assert.equal(docsCommit.status, 0); assert.match(docsCommit.stdout + docsCommit.stderr, /pre-commit: fast-pass \(VERSION\/docs-only\)/);
  assert.equal(runCount(), 1);
  const mixed = gitCommit({ VERSION: "0.4.2\n", "scripts/code.mjs": "export const x = 2;\n" }, "mixed");
  assert.equal(mixed.status, 0); assert.doesNotMatch(mixed.stdout + mixed.stderr, /fast-pass/);
  assert.equal(runCount(), 2);
});

test("R6-2 & R6-6: multi-URL refusal, measured tree checks, local replace resistance, and slash/dot remote names", async () => {
  const { pushReasons } = await import("../version-gate.mjs");
  const multi = setup(), mirror = initGitRepo({}, { prefix: "mirror-", bare: true });
  git(multi.repo, "remote", "set-url", "--add", "--push", "origin", multi.remote);
  git(multi.repo, "remote", "set-url", "--add", "--push", "origin", mirror);
  git(multi.repo, "tag", "v0.4.0");
  for (const r of [release(multi.repo), gate(multi.repo, "reconcile"), push(multi.repo, "main", "v0.4.0")]) {
    assert.notEqual(r.status, 0); assert.match(r.stderr, new RegExp(`${multi.remote}, ${mirror}`));
  }
  assert.deepEqual([release(multi.repo).status, refs(multi.remote), refs(mirror)], [2, "", ""]);
  assert.equal(spawnSync("git", ["-C", multi.repo, "push", mirror, "main", "v0.4.0"], { encoding: "utf8", env }).status, 0);
  assert.equal(git(mirror, "rev-parse", "main"), git(multi.repo, "rev-parse", "HEAD"));

  const { repo, remote } = setup(), sha = git(repo, "rev-parse", "HEAD"), tree = git(repo, "rev-parse", "HEAD^{tree}");
  const updates = [{ ref: "refs/heads/main", sha, before: "0".repeat(40) }], refMap = new Map([["refs/tags/v0.4.0", sha]]);
  const receipt = fields => () => ({ repository: repo, sha, tree, green: true, reasons: [], ...fields });
  assert.deepEqual(pushReasons(repo, updates, refMap, { suite: receipt({}) }), []);
  const empty = execFileSync("git", ["-C", repo, "mktree"], { input: "", encoding: "utf8" }).trim();
  const [reason] = pushReasons(repo, updates, refMap, { suite: receipt({ tree: empty }) });
  assert.ok(reason.includes(empty) && reason.includes(tree), reason);
  assert.match(pushReasons(repo, updates, refMap, { suite: receipt({ sha: "f".repeat(40) }) })[0], /receipt.*fffffff/);

  assert.equal(release(repo).status, 0);
  const mkC = (parent, files) => {
    git(repo, "read-tree", parent);
    for (const [p, text] of Object.entries(files)) { writeFileSync(join(repo, p), text); git(repo, "add", p); }
    const s = git(repo, "commit-tree", git(repo, "write-tree"), "-p", parent, "-m", "candidate");
    git(repo, "reset", "-q", "--hard", sha); return s;
  };
  const red = mkC(sha, { [testPath]: RED, VERSION: "0.4.1\n" }), greenSha = mkC(sha, { [testPath]: GREEN, VERSION: "0.4.1\n" });
  const same = mkC(greenSha, { "README.md": "unreleased\n" }), bumped = mkC(greenSha, { VERSION: "0.4.2\n" });
  const [redTree, greenTree] = [red, greenSha].map(s => git(repo, "rev-parse", `${s}^{tree}`));
  git(repo, "branch", "candidate", red); git(repo, "tag", "v0.4.1", red); git(repo, "replace", red, greenSha);
  const refusals = [release(repo, "--branch", "candidate"), push(repo, "candidate", "v0.4.1")];
  assert.equal(refusals[0].status, 2); assert.notEqual(refusals[1].status, 0);
  for (const r of refusals) assert.ok(r.stderr.includes(redTree) && r.stderr.includes(greenTree), r.stderr);
  assert.equal(refs(remote), "refs/heads/main\nrefs/tags/v0.4.0");
  git(repo, "tag", "-d", "v0.4.1"); git(repo, "replace", "-d", red); git(repo, "branch", "-f", "candidate", greenSha); git(repo, "replace", greenSha, red);
  assert.equal(release(repo, "--branch", "candidate").status, 0);
  assert.equal(git(remote, "rev-parse", "refs/heads/candidate^{tree}"), greenTree);
  const made = gate(repo, "tip", "--version", "0.4.2", "--on", "candidate", "--branch", "next");
  assert.deepEqual([made.status, git(repo, "--no-replace-objects", "diff", "--name-only", greenSha, made.stdout.trim())], [0, "VERSION"]);
  git(repo, "replace", same, bumped); git(repo, "tag", "v0.4.2", same);
  const unv = push(repo, `${same}:refs/heads/candidate`, "v0.4.2");
  assert.notEqual(unv.status, 0); assert.match(unv.stderr, /v0\.4\.2.*VERSION.*0\.4\.1/);
  assert.equal(git(remote, "rev-parse", "refs/heads/candidate"), greenSha);

  const slash = setup(); git(slash.repo, "remote", "rename", "origin", "team/release.v1"); setVersion(slash.repo, "0.4.1");
  assert.equal(release(slash.repo, "--remote", "team/release.v1").status, 0);
  assert.equal(git(slash.remote, "rev-parse", "refs/tags/v0.4.1^{commit}"), git(slash.repo, "rev-parse", "HEAD"));
  assert.equal(gate(slash.repo, "reconcile", "--remote", "team/release.v1", "--branch", "main").status, 0);
  const unk = release(slash.repo, "--remote", "team");
  assert.equal(unk.status, 2); assert.match(unk.stderr, /no remote/);
});
