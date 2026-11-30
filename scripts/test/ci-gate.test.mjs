// D-0014, D-0016, D-0064, F-0021
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { policyOf } from "../gated-push.mjs";
import { ciWord, requiredChecks } from "../lib/check-runs.mjs";
import { readCi } from "../lib/ci-receipt.mjs";
import { ciDestination, ciGreen, criticConvergedAccepted, DestinationError, hasConvergence, parseDestination, pushCommit, pushDestination } from "../lib/ci.mjs";
import { commitAll, fixtures, git, green, initGitRepo, makeHandoff, makeRecordsRepo, redOn, repo, runNode, s4History, temp, writeFiles } from "./helpers.mjs";

process.env.SELF_LOOP_LOAD_DIR = temp("self-loop-load-");

const treeOf = (dir, sha) => git(dir, "--no-replace-objects", "rev-parse", `${sha}^{tree}`);
const suiteFor = (dir, sha) => ({ repository: dir, sha, tree: treeOf(dir, sha), green: true });
const writeReceipt = obj => { const f = join(temp("rcpt-"), "suite.json"); writeFileSync(f, JSON.stringify(obj)); return f; };
const bareRemote = (prefix = "bare-") => initGitRepo({}, { prefix, bare: true });
const refSha = (bare, ref) => spawnSync("git", ["-C", bare, "rev-parse", "--verify", "-q", ref], { encoding: "utf8" }).stdout.trim();
const ciGreenCli = (args, env) => runNode("ci-green.mjs", args, { env });
const pushGate = (product, store, branch, receipt, extra = [], env = process.env) =>
  runNode("gated-push.mjs", ["--repo", product, "--owner-store", store, "--branch", branch, "--suite-receipt", receipt, ...extra], { env });
const dryPush = (product, records, sha, ov = {}) =>
  pushCommit({ repo: product, records, sha, branch: "main", protectedBranches: ["main"], require: [], suite: suiteFor(product, sha), dry: true, ...ov });

function makeProduct(remote = "bare", files = { "a.txt": "1\n" }) {
  const bare = remote === "bare" ? bareRemote() : null, product = initGitRepo(files, { remote: bare ?? remote });
  const sha = git(product, "rev-parse", "HEAD");
  return { product, sha, bare, suite: suiteFor(product, sha) };
}
function runSuite(product, sha, cmd, ...extra) {
  const out = join(temp("suite-"), "suite"), r = runNode("suite-green.mjs", ["--repo", product, "--sha", sha, "--command", cmd, "--out", out, ...extra]);
  assert.equal(r.status, 0, r.stderr);
  return `${out}.json`;
}
const rawLoop = (product, fields, files = {}, storeName = "product") =>
  makeRecordsRepo(files, { loop: { product, records: ".", workDir: temp("work-"), phase: "S5", briefs: {}, agents: {}, ...fields }, storeName });
const registeredLoop = (product, { files = {}, protectedBranches = ["main"], require = ["github-actions/verify"], remote, name = "product" } = {}) =>
  rawLoop(product, { protected: protectedBranches, gates: { require, ...(remote ? { remote } : {}) } }, files, name);
const convergence = (commit, fields = {}) => JSON.stringify({ round: 1, phase: "S5", role: "judge", verdict: "CONVERGED", commit, ...fields }) + "\n";

function roleEvidence(role, base, commit, {
  round = 1, phase = "S5", step = role, sealed = true, audit = { violations: 0 },
  agent = role === "judge" ? { runner: "claude" } : { runner: "paseo:codex", model: "gpt-5.4", observedModel: "gpt-5.4", observedModels: ["gpt-5.4"] },
  task = role === "judge" ? "VERDICT: CONVERGED\nACCEPTANCE: pass" : "VERDICT: PASS\nACCEPTANCE: pass",
  report = role === "judge" ? "VERDICT: CONVERGED\nACCEPTANCE: pass" : "VERDICT: PASS\nACCEPTANCE: pass\nDISPUTES: -\nOPENED: -",
} = {}) {
  const n = String(round).padStart(4, "0"), record = `rounds/${n}-${step}.md`, sealedPath = `sealed/${role}/${n}/${step}-1.md`;
  const body = `# ${role}\n\n## Task (verbatim)\n\n\`\`\`text\n${task}\n\`\`\`\n\n## Report (verbatim)\n\n${report}\n`;
  const handoff = makeHandoff({ round, role, step, phase, record, files: sealed ? [record, sealedPath] : [record], product: { base, commit }, agent, audit });
  return { handoff, files: { [record]: sealed ? "# Public\n" : body, ...(sealed ? { [sealedPath]: body } : {}) } };
}
const judgedFiles = (commit, opts = {}) => {
  const ev = roleEvidence("judge", commit, commit, opts);
  return { "metrics/trajectory.jsonl": convergence(commit, opts.traj), "metrics/handoffs.jsonl": JSON.stringify(ev.handoff) + "\n", ...ev.files };
};
function hostGh(served) {
  const bin = temp("gh-hosts-"), log = join(bin, "log");
  writeFileSync(join(bin, "runs.json"), JSON.stringify(served));
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require("node:fs");
const a = process.argv.slice(2), f = a.indexOf("--hostname"), host = f >= 0 ? a[f + 1] : process.env.GH_HOST || "github.com";
const m = /^repos\\/([^/]+\\/[^/]+)\\/commits\\/([0-9a-f]{40})\\/check-runs\\?/.exec(a.find(x => x.startsWith("repos/")) ?? "");
if (a[0] !== "api" || !m) process.exit(78);
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ host, repository: m[1], sha: m[2] }) + "\\n");
const runs = JSON.parse(readFileSync(${JSON.stringify(join(bin, "runs.json"))}, "utf8"))[host]?.[m[1]]?.[m[2]];
if (!Array.isArray(runs)) process.exit(1);
for (const r of runs) console.log(JSON.stringify(r));
`, { mode: 0o755 });
  const reads = () => { try { return readFileSync(log, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
  return { env: extra => ({ ...process.env, PATH: `${bin}:${process.env.PATH}`, ...extra }), reads };
}
function childCommit(product, base, files) {
  git(product, "read-tree", base);
  writeFiles(product, files); for (const p of Object.keys(files)) git(product, "add", p);
  const sha = git(product, "commit-tree", git(product, "write-tree"), "-p", base, "-m", Object.values(files).join(" ").trim());
  git(product, "read-tree", "HEAD"); git(product, "checkout", "-q", "--", ".");
  return sha;
}

const samples = JSON.parse(readFileSync(join(fixtures, "s4-check-runs.json"), "utf8")).samples.map(s => ({ ...s, check_runs: s.check_runs.map(r => ({ app: "github-actions", ...r })) }));
const NAMES = ["verify", "linux-host", "sandbox"], CURRENT = NAMES.map(n => `github-actions/${n}`), firstSeen = {};
for (const s of samples) for (const r of s.check_runs) if (!firstSeen[r.name] || r.started_at < firstSeen[r.name]) firstSeen[r.name] = r.started_at;
const requiredAt = s => { const t = s.check_runs.map(r => r.started_at).sort()[0]; return t ? NAMES.filter(n => firstSeen[n] <= t).map(n => `github-actions/${n}`) : CURRENT; };

test("S4 check-runs, ordering rules, and parseDestination normalization", () => {
  for (const short of ["7da50ab", "c6dff19", "6506fa8", "c7d752c"]) {
    const s = samples.find(x => x.sha.startsWith(short)), v = requiredChecks(s.check_runs, CURRENT, s.sha);
    assert.deepEqual([v.ok, ciWord(v)], [false, "failure"], short);
    assert.match(v.missing.join(), /github-actions\/verify: completed\/failure/);
  }
  const absent = samples.find(x => x.sha.startsWith("9fc7a06"));
  assert.deepEqual([requiredChecks(absent.check_runs, CURRENT, absent.sha).ok, ciWord(requiredChecks(absent.check_runs, CURRENT, absent.sha))], [false, "absent"]);
  let okCount = 0, redCount = 0;
  for (const s of samples) { const v = requiredChecks(s.check_runs, requiredAt(s), s.sha); assert.equal(v.ok, s.workflow === "success"); v.ok ? okCount++ : redCount++; }
  assert.deepEqual([okCount, redCount], [6, 8]);

  assert.deepEqual(redOn("ci-reruns"), { queuedRerunOk: true, failedRerunOk: false });
  const req = ["github-actions/verify"], ok = green("verify", "github-actions", "success", "2026-11-20T01:00:00Z"), fail = green("verify", "github-actions", "failure", "2026-11-20T02:00:00Z");
  const queued = { app: "github-actions", name: "verify", status: "queued", conclusion: null, started_at: null };
  assert.deepEqual([
    requiredChecks([green("verify", "github-actions", "failure", "2026-11-20T01:00:00Z"), green("verify", "github-actions", "success", "2026-11-20T02:00:00Z")], req).ok,
    requiredChecks([ok, fail], req).ok,
    ciWord(requiredChecks([{ app: "github-actions", name: "verify", status: "in_progress", conclusion: null, started_at: "x" }], req)),
    ciWord(requiredChecks([ok, queued], req)), ciWord(requiredChecks([queued, ok], req)), ciWord(requiredChecks([ok, fail], req)),
    requiredChecks([{ ...fail, id: 7 }, { ...ok, id: 9, started_at: "2026-11-19T00:00:00Z" }], req).ok,
    requiredChecks([{ ...ok, id: 9 }, { ...fail, id: 9 }], req).ok, requiredChecks([], []).ok,
  ], [true, false, "pending", "pending", "pending", "failure", true, false, false]);

  const dest = (forge, host, repository = "example/product") => ({ forge, host, region: null, repository, profile: null });
  for (const url of [
    "https://github.com/example/product.git", "https://x-access-token:secret@GitHub.com/example/product", "ssh://git@github.com/example/product.git",
    "git@github.com:example/product.git", "https://GitHub.com:443/Example/Product.git", "ssh://git@github.com:22/example/product.git", "https://github.com./example/product/",
  ]) assert.deepEqual(parseDestination(url), dest("github", "github.com"), url);
  for (const [urls, exp] of [
    [["https://github.com/example-org/example-app.git\n", "git@github.com:example-org/example-app.git"], dest("github", "github.com", "example-org/example-app")],
    [["https://gitlab.com/a/b.git"], dest(null, "gitlab.com", "a/b")], [["https://github.com.evil.example/a/b.git"], dest(null, "github.com.evil.example", "a/b")],
    [["https://ghe.example.com/example/product.git", "git@ghe.example.com:example/product.git"], dest(null, "ghe.example.com")],
    [["https://github.com:8443/example/product.git"], dest(null, "github.com:8443")], [["ssh://git@github.com:2222/example/product"], dest(null, "github.com:2222")],
    [["/srv/git/github.com/a/b.git", "file:///srv/git/example/product.git", "https://github.com/example/product/extra"], null],
  ]) for (const u of urls) assert.deepEqual(parseDestination(u), exp, u);
});

test("push destination CI routing, ci-green CLI exit/receipts, S4 gated-push, and suite-green binding", () => {
  assert.deepEqual(redOn("push-destination"), { queried: ["example/fetch"], pushed: false, refused: null });
  const { product, sha, suite } = makeProduct("https://github.com/example/fetch.git"), req = ["github-actions/verify"];
  git(product, "remote", "set-url", "--push", "origin", "https://github.com/example/push.git");
  const records = repo(judgedFiles(sha)), queried = [];
  const fetchRuns = d => { queried.push(d.repository); return d.repository === "example/push" ? [green()] : [green("verify", "github-actions", "failure")]; };
  assert.equal(dryPush(product, records, sha, { require: req, fetchRuns }).refused, undefined);
  assert.deepEqual(queried, ["example/push"]);
  assert.deepEqual([ciGreen({ repo: product, sha: sha.slice(0, 7), require: req, fetchRuns }).repository, ciGreen({ repo: product, sha, require: req, fetchRuns }).sha], ["example/push", sha]);
  const bare = bareRemote();
  git(product, "config", "--unset", "remote.origin.pushurl"); git(product, "config", `url.${bare}.pushInsteadOf`, "https://github.com/example/fetch.git");
  assert.throws(() => ciDestination(product), DestinationError);
  assert.ok(dryPush(product, records, sha, { require: req, fetchRuns: () => [green()], dry: false }).refused);
  assert.equal(refSha(bare, "refs/heads/main"), "");
  assert.deepEqual([pushCommit({ repo: product, sha, suite, branch: "work", protectedBranches: ["main"] }).pushed, git(bare, "rev-parse", "refs/heads/work")], [true, sha]);

  const cliP = makeProduct("https://github.com/example/product.git"), dir = temp(), runsFile = join(dir, "runs.json");
  const runCli = (checks, ...extra) => { writeFileSync(runsFile, JSON.stringify({ check_runs: checks })); return ciGreenCli(["--repo", cliP.product, "--sha", "HEAD", "--from-json", runsFile, ...extra]); };
  const ok = runCli([green()], "--require", "github-actions/verify");
  assert.deepEqual([ok.status, JSON.parse(ok.stdout).sha, JSON.parse(ok.stdout).repository], [0, cliP.sha, "example/product"]);
  assert.deepEqual([runCli([green("verify", "github-actions", "failure")], "--require", "github-actions/verify").status, runCli([], "--require", "github-actions/verify").status, runCli([green()]).status], [2, 2, 64]);
  const good = join(dir, "evidence/0001/ci-green"), bad = join(dir, "evidence/0001/ci-red");
  const g = runCli([green()], "--require", "github-actions/verify", "--out", good), b = runCli([], "--require", "github-actions/verify", "--out", bad);
  assert.deepEqual([g.status, readFileSync(`${good}.json`, "utf8"), b.status, JSON.parse(b.stdout).ci, readFileSync(`${bad}.json`, "utf8")], [0, g.stdout, 2, "absent", b.stdout]);
  const col = runCli([], "--require", "github-actions/verify", "--out", good);
  assert.deepEqual([col.status, readFileSync(`${good}.json`, "utf8")], [64, g.stdout]); assert.match(col.stderr, /never overwritten/);
  assert.equal(runCli([green()], "--require", "github-actions/verify", "--out").status, 64);

  const { product: s4p, commits } = s4History();
  const failed = [...commits].find(([s]) => s.startsWith("c7d752c"))[1], rewrite = commits.get("a69e4eb083d505cd413bd2a7e62032e77f2a624c");
  const gh = hostGh({ "github.com": { "example-org/example-app": Object.fromEntries(samples.filter(s => commits.has(s.sha)).map(s => [commits.get(s.sha), s.check_runs])) } });
  const j1 = judgedFiles(failed), j2 = judgedFiles(rewrite, { round: 2, traj: { round: 2 } });
  const s4Files = {
    ...j1, ...j2,
    "metrics/trajectory.jsonl": j1["metrics/trajectory.jsonl"] + j2["metrics/trajectory.jsonl"],
    "metrics/handoffs.jsonl": j1["metrics/handoffs.jsonl"] + j2["metrics/handoffs.jsonl"],
  };
  const { store: s4s } = registeredLoop(s4p, { protectedBranches: ["rewrite", "main"], require: CURRENT, files: s4Files });
  const s4Push = (s, br = "rewrite") => pushGate(s4p, s4s, br, writeReceipt(suiteFor(s4p, s)), ["--sha", s, "--dry-run"], gh.env());
  assert.equal(s4Push(failed).status, 2); assert.match(s4Push(failed).stderr, /github-actions\/verify: completed\/failure/);
  const okS4 = s4Push(rewrite);
  assert.equal(okS4.status, 0); assert.ok(okS4.stdout.includes(rewrite.slice(0, 7))); assert.equal(s4Push(failed, "loop/work").status, 0);

  const sp = makeProduct("bare"), other = repo({ "b.txt": "2\n" });
  for (const [sObj, token] of [
    [undefined, /no suite receipt/], [{ repository: sp.product, sha: sp.sha, green: false, reasons: ["2 test(s) failed"] }, /2 test\(s\) failed/],
    [{ repository: sp.product, sha: "f".repeat(40), green: true }, /fffffff/], [{ repository: other, sha: sp.sha, green: true }, /receipt/],
  ]) assert.match(pushCommit({ repo: sp.product, sha: sp.sha, suite: sObj, branch: "work" }).refused, token);
  assert.equal(refSha(sp.bare, "refs/heads/work"), "");
  writeFiles(sp.product, { "t.test.mjs": "import test from 'node:test';\ntest('ok', () => {});\n" });
  const head = commitAll(sp.product, "test"), rcpt = runSuite(sp.product, head, "node --test"), { store } = registeredLoop(sp.product);
  assert.deepEqual([pushGate(sp.product, store, "work", rcpt).status, git(sp.bare, "rev-parse", "refs/heads/work"), pushGate(sp.product, store, "work", rcpt, ["--sha", sp.sha]).status], [0, head, 2]);
});

test("protected push convergence, second-parent same-tree merge, multi-URL refusal, and registered-loop policy", () => {
  const { product, sha } = makeProduct("https://github.com/example/product.git", { "product.txt": "work\n" });
  const records = repo({ "metrics/trajectory.jsonl": convergence(sha, { verdict: "CONTINUE" }) });
  const push = (ov = {}) => dryPush(product, records, sha, { require: ["github-actions/verify"], fetchRuns: () => [green()], ...ov });
  assert.match(push().refused, /CONVERGED/); assert.match(push({ records: undefined }).refused, /no records repository/); assert.match(push({ require: null }).refused, /gates\.require/);
  writeFiles(records, { "metrics/trajectory.jsonl": convergence(sha) }); assert.match(push().refused, /CONVERGED/);
  for (const [body, msg] of [[convergence(sha, { role: "reviewer" }) + convergence("a".repeat(40)), "other"], [convergence(sha), "traj only"]]) {
    writeFiles(records, { "metrics/trajectory.jsonl": body }); commitAll(records, msg); assert.match(push().refused, /CONVERGED/, msg);
  }
  const publish = (fields, msg) => { writeFiles(records, judgedFiles(sha, fields)); commitAll(records, msg); };
  for (const [fields, msg] of [[{ phase: "S4" }, "phase"], [{ report: "VERDICT: CONTINUE\nACCEPTANCE: pass" }, "cont"], [{ report: "VERDICT: CONVERGED\nACCEPTANCE: fail" }, "fail"], [{ report: "VERDICT: CONVERGED\nVERDICT: CONTINUE\nACCEPTANCE: pass" }, "conflict"]]) {
    publish(fields, msg); assert.match(push().refused, /CONVERGED/, msg);
  }
  publish({}, "valid");
  assert.equal(push().refused, undefined); assert.equal(push({ require: [], fetchRuns: () => assert.fail("no read") }).verdict, undefined); assert.ok(push({ fetchRuns: () => [] }).refused);

  const tree = git(product, "rev-parse", "HEAD^{tree}"), other = git(product, "commit-tree", tree, "-m", "other");
  const merge = git(product, "commit-tree", tree, "-p", other, "-p", sha, "-m", "same-tree"), reversed = git(product, "commit-tree", tree, "-p", sha, "-p", other, "-m", "reversed");
  writeFiles(product, { "product.txt": "changed\n" }); git(product, "add", "product.txt");
  const changed = git(product, "commit-tree", git(product, "write-tree"), "-p", other, "-p", sha, "-m", "changed"), queried = [];
  const pushM = s => push({ sha: s, suite: suiteFor(product, s), fetchRuns: (_, c) => { queried.push(c); return [green()]; } });
  assert.equal(pushM(merge).refused, undefined); assert.match(pushM(reversed).refused, /CONVERGED/); assert.match(pushM(changed).refused, /CONVERGED/); assert.deepEqual(queried, [merge]);

  const mp = makeProduct("https://github.com/example/fetch.git"), [first, second] = [bareRemote("first-"), bareRemote("second-")];
  git(mp.product, "remote", "set-url", "--push", "origin", "https://github.com/example/push.git");
  git(mp.product, "remote", "set-url", "--add", "--push", "origin", "git@github.com:example/mirror.git");
  assert.throws(() => pushDestination(mp.product), e => e instanceof DestinationError && e.message.includes("example/push.git, git@github.com:example/mirror.git") && /its own remote/.test(e.message));
  const rd = ciGreen({ repo: mp.product, sha: mp.sha, require: ["github-actions/verify"], fetchRuns: () => [green()] });
  assert.deepEqual([rd.ci, rd.ok, rd.repository, rd.sha, rd.missing], ["unknown", false, null, mp.sha, [rd.error]]); assert.match(rd.error, /example\/mirror\.git/);
  assert.match(pushCommit({ repo: mp.product, sha: mp.sha, suite: mp.suite, branch: "work" }).refused, /2 push URLs/);
  git(mp.product, "config", "--unset-all", "remote.origin.pushurl");
  git(mp.product, "remote", "set-url", "--push", "origin", first); git(mp.product, "remote", "set-url", "--add", "--push", "origin", second);
  assert.match(pushCommit({ repo: mp.product, sha: mp.sha, suite: mp.suite, branch: "work" }).refused, /2 push URLs/);
  assert.deepEqual([git(first, "for-each-ref"), git(second, "for-each-ref")], ["", ""]);
  git(mp.product, "remote", "set-url", "--delete", "--push", "origin", second);
  assert.deepEqual([pushDestination(mp.product), pushCommit({ repo: mp.product, sha: mp.sha, suite: mp.suite, branch: "work" }).pushed, git(first, "rev-parse", "work"), git(second, "for-each-ref")], [first, true, mp.sha, ""]);
  for (const bad of ["absent", "--all"]) assert.throws(() => pushDestination(mp.product, bad), DestinationError);

  const rp = makeProduct("bare"), mirror = bareRemote("m-"); git(rp.product, "remote", "add", "mirror", mirror);
  const rcpt = writeReceipt(rp.suite), { store, records: rRecs } = registeredLoop(rp.product, { remote: "mirror" });
  for (const [flag, val] of [["--protected", "release"], ["--require", "github-actions/other"], ["--remote", "origin"], ["--records", rRecs]]) {
    const r = pushGate(rp.product, store, "work", rcpt, [flag, val]);
    assert.equal(r.status, 64); assert.match(r.stderr, new RegExp(`${flag} was removed`));
  }
  assert.equal(pushGate(rp.product, store, "work", rcpt, ["--force"]).status, 64);
  assert.deepEqual([git(rp.bare, "for-each-ref"), git(mirror, "for-each-ref")], ["", ""]);
  const mainR = pushGate(rp.product, store, "main", rcpt); assert.equal(mainR.status, 2); assert.match(mainR.stderr, /CONVERGED/);
  assert.deepEqual([pushGate(rp.product, store, "work", rcpt).status, git(rp.bare, "for-each-ref"), git(mirror, "rev-parse", "work")], [0, "", rp.sha]);
  const empty = temp("empty-store-"); writeFileSync(join(empty, "products.json"), JSON.stringify({ products: [] }));
  assert.match(pushGate(rp.product, empty, "work", rcpt).stderr, /loop\.json/);
  assert.match(pushGate(rp.product, temp("no-store-"), "work", rcpt).stderr, /no product registry/);
  const linked = join(temp(), "linked"); git(rp.product, "worktree", "add", "-q", "--detach", linked, rp.sha);
  const sec = registeredLoop(linked, { name: "second" });
  writeFileSync(join(store, "products.json"), JSON.stringify({ products: [{ name: "product", records: rRecs }, { name: "second", records: sec.records }] }));
  assert.match(pushGate(rp.product, store, "work", rcpt).stderr, /2 registered loops: product \(.*\), second \(/);
  writeFileSync(join(sec.records, "loop.json"), JSON.stringify({ product: linked }));
  writeFileSync(join(store, "products.json"), JSON.stringify({ products: [{ name: "second", records: sec.records }] }));
  assert.match(pushGate(rp.product, store, "work", rcpt).stderr, /"records"/);
});

test("R6-1, R6-2, R6-6, R6-7: host pinning, varied trees, replace resistance, remote names, and policyOf", () => {
  const { product, sha, suite } = makeProduct("https://github.com/example/product.git");
  const gh = hostGh({ "github.com": { "example/product": { [sha]: [green("verify", "github-actions", "failure")] } }, "ghe.example.com": { "example/product": { [sha]: [green()] } } });
  const reqArgs = ["--repo", product, "--sha", sha, "--require", "github-actions/verify"];
  for (const extra of [{ GH_HOST: "ghe.example.com" }, {}]) {
    const r = ciGreenCli(reqArgs, gh.env(extra)), rd = JSON.parse(r.stdout);
    assert.deepEqual([r.status, rd.host, rd.repository, rd.ci], [2, "github.com", "example/product", "failure"]);
  }
  assert.deepEqual(gh.reads().map(r => r.host), ["github.com", "github.com"]);
  const files = judgedFiles(sha), records = repo(files), { store } = registeredLoop(product, { files }), receipt = writeReceipt(suite);
  assert.match(pushGate(product, store, "main", receipt, ["--dry-run"], gh.env({ GH_HOST: "ghe.example.com" })).stderr, /github\.com\/example\/product/);
  git(product, "remote", "set-url", "origin", "https://ghe.example.com/example/product.git");
  const before = gh.reads().length, other = ciGreenCli(reqArgs, gh.env({ GH_HOST: "ghe.example.com" })), unread = JSON.parse(other.stdout);
  assert.deepEqual([other.status, unread.ci, unread.host, unread.repository, gh.reads().length], [2, "unknown", null, null, before]);
  assert.match(unread.error, /ghe\.example\.com/);
  assert.match(pushGate(product, store, "main", receipt, ["--dry-run"], gh.env({ GH_HOST: "ghe.example.com" })).stderr, /ghe\.example\.com/);
  assert.deepEqual([dryPush(product, records, sha, { branch: "work", require: ["github-actions/verify"] }).refused, readCi({ product, remote: "origin", require: ["github-actions/verify"] }, sha).ci], [undefined, "unknown"]);
  git(product, "remote", "set-url", "origin", "https://ops:secret@ghe.example.com/example/product.git");
  assert.doesNotMatch(JSON.parse(ciGreenCli(reqArgs, gh.env()).stdout).error, /secret/);

  const vp = makeProduct("bare", { VERSION: "1.0.0\n", "a.txt": "1\n" }), { store: vStore } = registeredLoop(vp.product);
  const varied = runSuite(vp.product, vp.sha, "test -f a.txt", "--vary-version", "1.0.1-rc.1"), variedTree = JSON.parse(readFileSync(varied, "utf8")).tree;
  const plain = runSuite(vp.product, vp.sha, "test -f a.txt");
  const tip = childCommit(vp.product, vp.sha, { VERSION: "1.0.1-rc.1\n" }), otherC = childCommit(vp.product, vp.sha, { VERSION: "1.0.1-rc.2\n" }), more = childCommit(vp.product, vp.sha, { VERSION: "1.0.1-rc.1\n", "a.txt": "2\n" });
  const forged = writeReceipt({ ...JSON.parse(readFileSync(plain, "utf8")), tree: treeOf(vp.product, tip) });
  const mismatchCases = [
    [vp.sha, varied, variedTree, treeOf(vp.product, vp.sha)],
    [otherC, varied, variedTree, treeOf(vp.product, otherC)],
    [more, varied, variedTree, treeOf(vp.product, more)],
    [tip, plain, treeOf(vp.product, vp.sha), treeOf(vp.product, tip)],
    [vp.sha, forged, treeOf(vp.product, tip), treeOf(vp.product, vp.sha)],
  ];
  for (const [s, rec, t1, t2] of mismatchCases) {
    const r = pushGate(vp.product, vStore, "work", rec, ["--sha", s]);
    assert.equal(r.status, 2); assert.ok(r.stderr.includes(t1) && r.stderr.includes(t2));
  }
  assert.equal(refSha(vp.bare, "refs/heads/work"), "");
  for (const old of [{ repository: vp.product, sha: vp.sha, green: true }, { repository: vp.product, sha: vp.sha, green: true, versionVaried: "1.0.0" }]) {
    assert.match(pushCommit({ repo: vp.product, sha: vp.sha, suite: old, branch: "work", dry: true }).refused, /none named/);
  }
  const [tipTree, moreTree] = [treeOf(vp.product, tip), treeOf(vp.product, more)];
  git(vp.product, "replace", more, tip);
  const repl = pushGate(vp.product, vStore, "work", varied, ["--sha", more]);
  assert.equal(repl.status, 2); assert.ok(repl.stderr.includes(moreTree) && repl.stderr.includes(tipTree));
  git(vp.product, "replace", "-d", more); git(vp.product, "replace", tip, more);
  const measured = JSON.parse(readFileSync(runSuite(vp.product, tip, "test -f a.txt"), "utf8")); assert.equal(measured.tree, tipTree);
  const stale = pushGate(vp.product, vStore, "work", writeReceipt({ ...measured, tree: moreTree }), ["--sha", tip]);
  assert.equal(stale.status, 2); assert.ok(stale.stderr.includes(moreTree) && stale.stderr.includes(tipTree));
  const tipGate = pushGate(vp.product, vStore, "work", runSuite(vp.product, tip, "test -f a.txt"), ["--sha", tip]);
  assert.deepEqual(
    [pushGate(vp.product, vStore, "work", varied, ["--sha", tip]).status, git(vp.bare, "rev-parse", "refs/heads/work^{tree}"), tipGate.status, refSha(vp.bare, "refs/heads/work")],
    [0, tipTree, 0, tip],
  );
  const jRecs = repo(judgedFiles(vp.sha));
  git(vp.product, "replace", "-d", tip); git(vp.product, "replace", more, tip); assert.match(dryPush(vp.product, jRecs, more).refused, /CONVERGED/);
  git(vp.product, "replace", "-d", more); git(vp.product, "replace", tip, more); assert.equal(dryPush(vp.product, jRecs, tip).refused, undefined);

  const np = makeProduct(null), bares = ["t", "m", "d"].map(n => bareRemote(`${n}-`));
  git(np.product, "remote", "add", "team/origin", bares[0]); git(np.product, "remote", "add", "my.mirror.v2", bares[1]); git(np.product, "config", "remote.-dash.url", bares[2]);
  for (const [remote, bare] of [["team/origin", bares[0]], ["my.mirror.v2", bares[1]], ["-dash", bares[2]]]) {
    assert.deepEqual([pushDestination(np.product, remote), pushCommit({ repo: np.product, remote, sha: np.sha, suite: np.suite, branch: "work" }).pushed, git(bare, "rev-parse", "work")], [bare, true, np.sha]);
  }
  for (const bad of ["team", "absent/remote", "--all", ""]) assert.throws(() => pushDestination(np.product, bad), DestinationError);
  git(np.product, "remote", "add", "fork/gh", "https://github.com/example/fork.git");
  const frd = ciGreen({ repo: np.product, remote: "fork/gh", sha: np.sha, require: ["github-actions/verify"], fetchRuns: d => (d.repository === "example/fork" ? [green()] : []) });
  assert.deepEqual([frd.host, frd.repository, frd.ci], ["github.com", "example/fork", "success"]);
  assert.deepEqual([pushGate(np.product, registeredLoop(np.product, { remote: "team/origin" }).store, "next", writeReceipt(np.suite)).status, git(bares[0], "rev-parse", "next")], [0, np.sha]);

  const pp = makeProduct("bare"), pRcpt = writeReceipt(pp.suite), require = ["github-actions/verify"];
  for (const [fields, missing] of [[{ gates: { require } }, /"protected"/], [{ protected: ["main"] }, /"gates\.require"/], [{ protected: ["main"], gates: { remote: "origin" } }, /"gates\.require"/], [{}, /"protected".*"gates\.require"/]]) {
    for (const br of ["main", "work"]) { const r = pushGate(pp.product, rawLoop(pp.product, fields).store, br, pRcpt); assert.equal(r.status, 2); assert.match(r.stderr, /unconfigured/); assert.match(r.stderr, missing); }
  }
  for (const fields of [{ protected: null, gates: { require } }, { protected: "main", gates: { require } }, { protected: ["main"], gates: { require: null } }]) {
    const r = pushGate(pp.product, rawLoop(pp.product, fields).store, "work", pRcpt); assert.equal(r.status, 2); assert.match(r.stderr, /list/);
  }
  assert.deepEqual([git(pp.bare, "for-each-ref"), pushGate(pp.product, rawLoop(pp.product, { protected: [], gates: { require } }).store, "main", pRcpt).status, git(pp.bare, "rev-parse", "main")], ["", 0, pp.sha]);
  const gh0 = hostGh({}), judged = rawLoop(pp.product, { protected: ["release"], gates: { require: [] } }, judgedFiles(pp.sha));
  assert.deepEqual([pushGate(pp.product, judged.store, "release", pRcpt, [], gh0.env()).status, gh0.reads()], [0, []]);
  assert.match(pushGate(pp.product, rawLoop(pp.product, { protected: ["release"], gates: { require: [] } }).store, "release", pRcpt, [], gh0.env()).stderr, /CONVERGED/);
  assert.deepEqual(policyOf({ protected: ["main"], gates: { require } }), { remote: "origin", require, protected: ["main"] });
  assert.deepEqual(policyOf({ protected: [], gates: { require: [], remote: "team/origin" } }), { remote: "team/origin", require: [], protected: [] });
  assert.deepEqual(policyOf({ protected: ["main"], gates: { require: "github-actions/verify, github-actions/lint" } }).require, ["github-actions/verify", "github-actions/lint"]);
  for (const raw of [{}, { protected: ["main"] }, { gates: { require } }, { protected: ["main"], gates: null }]) assert.match(policyOf(raw).refused, /unconfigured/);
  assert.match(policyOf({ protected: ["main", 3], gates: { require } }).refused, /list/);
  assert.match(policyOf({ protected: ["main"], gates: { require, remote: 7 } }).refused, /remote/);
});

test("D-0064 T10: criticConvergedAccepted and independent no-dispute critic convergence", () => {
  const sha = "1".repeat(40), check = opts => { const ev = roleEvidence("critic", sha, sha, opts), m = new Map(Object.entries(ev.files)); return criticConvergedAccepted(ev.handoff, { has: p => m.has(p), read: p => m.get(p) ?? "" }); };
  for (const [opts, exp] of [
    [{ report: "VERDICT: PASS\nACCEPTANCE: pass" }, true], [{ report: "VERDICT: CONVERGED\nACCEPTANCE: pass\nDISPUTES: none\nOPENED: None" }, true],
    [{ report: "VERDICT: PASS\nACCEPTANCE: pass\nDISPUTES: -\nOPENED: -", sealed: false }, true], [{ report: "VERDICT: CONTINUE\nACCEPTANCE: pass" }, false],
    [{ report: "VERDICT: PASS\nACCEPTANCE: fail" }, false], [{ report: "VERDICT: PASS\nVERDICT: CONTINUE\nACCEPTANCE: pass" }, false],
    [{ report: "VERDICT: PASS\nACCEPTANCE: pass\nDISPUTES: x" }, false], [{ report: "VERDICT: PASS\nACCEPTANCE: pass\nDISPUTES:" }, false],
    [{ report: "VERDICT: PASS\nACCEPTANCE: pass\nOPENED: gate:R1-1" }, false], [{ report: "All probes passed." }, false],
    [{ audit: { violations: 1 } }, false], [{ task: "VERDICT: PASS\nACCEPTANCE: pass", report: "VERDICT: CONTINUE\nACCEPTANCE: fail", sealed: false }, false],
  ]) assert.equal(check(opts), exp, JSON.stringify(opts));
  const miss = roleEvidence("critic", sha, sha, { sealed: true });
  assert.equal(criticConvergedAccepted(miss.handoff, { has: p => p === miss.handoff.record, read: () => "# Public\n" }), false);
  assert.equal(criticConvergedAccepted({ ...miss.handoff, role: "actor" }, { has: () => true, read: () => "VERDICT: PASS\nACCEPTANCE: pass\n" }), false);

  const { product, sha: initSha, bare } = makeProduct("bare", { VERSION: "1.0.0\n", "scripts/app.mjs": "export const v = 1;\n" });
  const actorSha = childCommit(product, initSha, { "scripts/app.mjs": "export const v = 2;\n" });
  mkdirSync(join(product, "acceptance"), { recursive: true });
  const criticSha = childCommit(product, actorSha, { "acceptance/app.test.mjs": "import test from 'node:test';\ntest('ok', () => {});\n" });
  const criticTip = childCommit(product, criticSha, { VERSION: "1.0.1\n" }), actorTip = childCommit(product, actorSha, { VERSION: "1.0.1\n" });
  const other = git(product, "commit-tree", treeOf(product, initSha), "-m", "other");
  const mergeCritic = git(product, "commit-tree", treeOf(product, criticSha), "-p", other, "-p", criticSha, "-m", "mc");
  const mergeActor = git(product, "commit-tree", treeOf(product, actorSha), "-p", other, "-p", actorSha, "-m", "ma");
  const ag = (runner, model, session) => ({ runner, model, observedModel: model, observedModels: [model], session });
  const actorFlash = ag("paseo:better-paseo-antigravity", "gemini-2.5-flash", "sess-a"), criticPro = ag("paseo:better-paseo-antigravity", "gemini-2.5-pro", "sess-c");
  const actorH = makeHandoff({ round: 1, phase: "S5", role: "actor", step: "actor", product: { base: initSha, commit: actorSha }, agent: actorFlash });
  const mk = ({ cBase = actorSha, cCommit = actorSha, criticOpts = {}, policy, trajectory = "", provenanceBaseline } = {}) => {
    const ev = roleEvidence("critic", cBase, cCommit, { round: 1, phase: "S5", ...criticOpts });
    return rawLoop(product, { protected: ["main"], gates: { require: [] }, ...(policy !== undefined ? { judgeIndependence: policy } : {}), ...(provenanceBaseline !== undefined ? { provenanceBaseline } : {}) },
      { "rounds/0001-actor.md": "# a\n", "metrics/handoffs.jsonl": `${JSON.stringify(actorH)}\n${JSON.stringify(ev.handoff)}\n`, "metrics/trajectory.jsonl": trajectory, ...ev.files });
  };
  const cross = mk({ criticOpts: { agent: ag("paseo:codex", "gpt-5.4", "sess-codex") } });
  assert.deepEqual([hasConvergence(product, cross.records, actorSha), dryPush(product, cross.records, actorSha).refused], [true, undefined]);
  const modelOk = mk({ policy: "model", criticOpts: { agent: criticPro, report: "VERDICT: CONVERGED\nACCEPTANCE: pass", sealed: false } });
  assert.deepEqual([hasConvergence(product, modelOk.records, actorSha), hasConvergence(product, modelOk.records, actorTip)], [true, true]);
  const actorRcpt = writeReceipt(suiteFor(product, actorSha));
  assert.deepEqual([pushGate(product, modelOk.store, "main", actorRcpt, ["--sha", actorSha]).status, git(bare, "rev-parse", "refs/heads/main")], [0, actorSha]);
  for (const cfg of [
    { policy: "vendor", criticOpts: { agent: criticPro } }, { policy: "model", criticOpts: { agent: { ...actorFlash, session: "sess-o" } } },
    { policy: "model", criticOpts: { agent: { ...criticPro, session: "sess-a" } } }, { policy: "model", criticOpts: { agent: criticPro, report: "VERDICT: PASS\nACCEPTANCE: pass\nOPENED: ci:R1-1" } },
    { policy: "model", criticOpts: { agent: criticPro }, trajectory: convergence(actorSha, { verdict: "CONTINUE" }) },
  ]) assert.equal(hasConvergence(product, mk(cfg).records, actorSha), false, JSON.stringify(cfg));
  const disp = mk({ policy: "model", criticOpts: { agent: criticPro, report: "VERDICT: PASS\nACCEPTANCE: pass\nDISPUTES: x" } }), cli = pushGate(product, disp.store, "main", actorRcpt, ["--sha", actorSha]);
  assert.deepEqual([hasConvergence(product, disp.records, actorSha), cli.status], [false, 2]); assert.match(cli.stderr, /PASS\/CONVERGED/);

  const mkScope = cCommit => mk({ cBase: actorSha, cCommit, policy: "model", provenanceBaseline: null, criticOpts: { agent: criticPro, sealed: false } });
  const writing = mkScope(criticSha), ro = mkScope(actorSha), unrel = mkScope(other);
  for (const s of [actorSha, actorTip, mergeActor]) assert.deepEqual([hasConvergence(product, writing.records, s), hasConvergence(product, ro.records, s)], [false, true]);
  for (const s of [criticSha, criticTip, mergeCritic]) assert.equal(hasConvergence(product, writing.records, s), true);
  assert.match(dryPush(product, writing.records, actorSha).refused, /CONVERGED/);
  assert.deepEqual([dryPush(product, writing.records, criticSha).refused, dryPush(product, ro.records, actorSha).refused], [undefined, undefined]);
  assert.deepEqual([pushGate(product, writing.store, "main", actorRcpt, ["--sha", actorSha]).status, pushGate(product, writing.store, "main", writeReceipt(suiteFor(product, criticSha)), ["--sha", criticSha]).status, git(bare, "rev-parse", "refs/heads/main")], [2, 0, criticSha]);
  assert.deepEqual([hasConvergence(product, unrel.records, other), hasConvergence(product, unrel.records, actorSha)], [false, false]);
});
