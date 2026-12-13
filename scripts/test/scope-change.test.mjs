// F-0027, D-0070, D-0072
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { projectBlueprintFeature, verifyDerivationChain } from "../lib/derivation.mjs";
import { HANDOFFS } from "../lib/handoff.mjs";
import { parsePlan, snapshot, validatePlan } from "../lib/plan.mjs";
import { compilePlan, compiledPlanProblems } from "../lib/plan-compile.mjs";
import { canonical } from "../lib/plan-time-evidence.mjs";
import { renderPruneManifest } from "../lib/prune-tombstones.mjs";
import { scopeRequestProblems, scopeRevisionProblems } from "../lib/scope-change.mjs";
import { resolvePackageTask } from "../lib/task-render.mjs";
import { releaseWriter, reserveWriter } from "../lib/write-reservation.mjs";
import { commitAll, git, initGitRepo, makeHandoff, mkTmp, runNode, sha256, writeFiles } from "./helpers.mjs";

const from = "R-0001-reviewer-plan", ruling = "R-0002-judge-frame";
const tag = "evidence/0003/actor-lib-1", path = tag + "/out/scope-change.json";
const receipt = tag + "/out/scope-change-receipt.json";
const bytes = obj => JSON.stringify(obj, null, 2) + "\n";
const pkg = (id, role, round, files, more) => ({ id, role, handoff: "R-000" + round + "-" + role + "-" + id,
  files, interface: "F-0001", goal: "Maintain behavior", acceptance: "Run tests", ...more });

function fixture(t, { active = true, ceiling = ["src/**", "tests/"] } = {}) {
  const product = initGitRepo({ "src/main": "source" }, { t }), base = git(product, "rev-parse", "HEAD");
  const proposal = { schema: "self-loop-proposal/v1", sourceWords: [], sourceDecisions: [],
    claims: [{ claimId: "api", sourceRefs: ["P-0001"], scope: "library", externalContract: "stable",
      necessity: "read", costOfInaction: "loss", simplestAlternative: "copy", falsifier: "empty", minVerification: "read", openValueQuestions: [] }],
    packages: [pkg("lib", "actor", 3, ["src/main"], { scopeFiles: ceiling }),
      pkg("side", "actor", 4, ["src/side*"]), pkg("verify", "critic", 5, [], { reviews: ["lib", "side"] }),
      pkg("join", "judge", 6, [], { needs: ["R-0005-critic-verify", "lib"] })] };
  const decision = { schema: "self-loop-ruling/v1", proposalHandoff: from, proposalDigest: sha256(canonical(proposal)),
    wordAssessments: [], claimRulings: [{ claimId: "api", disposition: "KEEP", inference: "SOUND", basis: "fit" }], admittedClaimIds: ["api"] };
  const files = { "purpose/P-0001.md": "# P-0001\n" };
  const rows = [proposal, decision].map((data, i) => {
    const step = i ? "judge-frame" : "reviewer-plan", role = step.split("-")[0], round = i + 1;
    const path = (i ? "sealed/judge/0002/" : "evidence/0001/") + step + "-1/out/" + (i ? "ruling" : "proposal") + ".json";
    files[path] = bytes(data);
    const h = makeHandoff({ role, step, round, agent: { runner: "custom", session: step, vendor: role, model: role },
      product: { base, commit: base }, artifacts: [{ path, sha256: sha256(files[path]), schema: data.schema }] });
    files[h.record] = "# " + h.id;
    h.files.push(path);
    return h;
  });
  files[HANDOFFS] = rows.map(h => JSON.stringify(h) + "\n").join("");
  const repo = initGitRepo(files, { t }), read = () => snapshot(repo);
  const save = files => { writeFiles(repo, files); return commitAll(repo); };
  const cfg = { product, records: repo, phase: "v1", owns: { actor: ["src"], critic: ["tests"] } };
  if (active) cfg.authorityCut = { schema: "self-loop-authority/v1", product: base, records: read().head };
  save({ "loop.json": cfg, "blueprint/F-0001.md": projectBlueprintFeature(verifyDerivationChain(read(), { ruling }),
    { feature: "F-0001", phase: "v1", title: "Library" }) });
  const before = read(), original = compilePlan(before, { from, ruling });
  const view = save({ [original.path]: original.text });
  const plan = original.plan, target = plan.packages[0], agent = { runner: "custom", model: "writer", session: "a" };
  const audit = { id: target.handoff, role: "actor", exit: 0, agent, attempt: 1, violations: [], nonce: "abc" };
  const attempt = { id: target.handoff, role: "actor", attempt: 1, agent, view, base, head: base, changed: [],
    dispatch: { plan: plan.id, package: target.id, files: target.files },
    task: sha256(resolvePackageTask({ plan, pkg: target, state: read() }).task), audit };
  const request = { schema: "self-loop-scope-change/v1", plan: plan.id, package: target.id, planDigest: sha256(original.text),
    handoff: target.handoff, base, addFiles: ["src/z", "src/a"], basis: "extract", contracts: ["F-0001"],
    tests: ["tests/lib"], consumers: ["verify"], results: [{ package: "verify", status: "reusable", basis: "previous review" }] };
  function defer(change = {}, edit = () => {}) {
    const data = bytes({ ...request, ...change }), log = "transcript", report = "deferred", diff = "";
    const proof = { ...attempt, schema: "self-loop-scope-receipt/v1", request: sha256(data),
      audit: sha256(bytes(audit)), log: sha256(log), report: sha256(report), diff: sha256(diff) };
    const files = { [path]: data, [tag + "-audit.json"]: bytes(audit), [tag + ".log.gz"]: log,
      [tag + "/out/report.md"]: report, [tag + "/out/scope-change.diff"]: diff };
    edit(proof, files);
    save({ ...files, [receipt]: bytes(proof) });
    return read();
  }
  const cli = (...args) => runNode("plan.mjs", ["compile", "--records", repo, "--scope-change", path, ...args]);
  return { repo, product, read, save, before, original, request, attempt, defer, cli };
}

test("host and replay bind one actual audited actor attempt before considering any expansion", t => {
  const { read, request, attempt } = fixture(t), state = read();
  const problems = (r, a) => scopeRequestProblems({ state, request: { ...request, ...r }, attempt: { ...attempt, ...a } });
  assert.deepEqual(problems(), []);
  assert.deepEqual(problems({ addFiles: ["tests/new"] }), []);
  assert.deepEqual(problems({}, { changed: ["src/main"] }), []);
  for (const extra of [{ goal: "other" }, { basis: "" }, { contracts: [null] }, { package: "side" }, { handoff: "R-0004-actor-side" },
    { planDigest: sha256("fake") }, { results: [{ package: "verify", status: "pass", basis: "new" }] },
    ...[[], ["src/a", "src/a"], ["src/../other"], ["src//x"], ["src/"], ["C:/a"], ["src/*.js"], [".git/config"]].map(addFiles => ({ addFiles }))])
    assert.ok(problems(extra).length, JSON.stringify(extra));
  for (const change of [{ task: sha256("free") }, { role: "critic" }, { attempt: 2 }, { view: "e".repeat(40) }, { head: "a".repeat(40) },
    { audit: { ...attempt.audit, violations: ["edit"] } }, { changed: ["src/z"] }, { changed: ["src/side"] },
    { dispatch: { ...attempt.dispatch, files: ["src/**"] } }]) assert.ok(problems({}, change).length, JSON.stringify(change));
});

test("revision uses the original parent, recomputes the review closure and preserves the sibling", t => {
  const f = fixture(t);
  f.defer();
  f.save({ "rounds/0043-reviewer-frame.md": "# later", "plans/PL-0017.md": "# PL-0017\nphase: v1\nscope: other\n" });
  const before = f.read(), options = { "scope-change": path };
  const result = compilePlan(before, options), { plan, text } = result;
  assert.deepEqual(compilePlan(before, options), result);
  assert.equal(plan.id, "PL-0018");
  assert.equal(plan.supersedes, f.original.plan.id);
  assert.deepEqual(plan.packages[0].files, ["src/main", "src/a", "src/z"]);
  assert.deepEqual(plan.packages[1], f.original.plan.packages[1]);
  assert.deepEqual(plan.packages.map(p => p.handoff), ["R-0044-actor-lib", "R-0004-actor-side", "R-0045-critic-verify", "R-0046-judge-join"]);
  assert.deepEqual(plan.packages.at(-1).needs, ["R-0045-critic-verify", "lib"]);
  assert.deepEqual(JSON.parse(plan.results).map(r => r.status), ["redo", "redo", "redo"]);
  assert.equal(plan["scope-digest"], sha256(before.bytes(path)));
  assert.deepEqual(scopeRevisionProblems({ before, path: result.path, text }), []);
  for (const altered of [text.trim(), text + "extra\n", text.replace("src/z", "src/x"), text.replace(/^scope-change:.*\n/m, ""),
    text.replace("redo", "reusable"), text.replace("0044", "0042"), text.replace(plan["scope-digest"], sha256("fake"))])
    assert.ok(scopeRevisionProblems({ before, path: result.path, text: altered }).length);
  assert.ok(scopeRevisionProblems({ before, path: f.original.path, text }).length);
  f.save({ [result.path]: text });
  f.save({ "rounds/0120-reviewer.md": "# unrelated", "plans/PL-0200.md": "# PL-0200\nphase: v1\nscope: later\n" });
  const state = f.read();
  assert.deepEqual(validatePlan(plan, state), []);
  assert.deepEqual(compilePlan(state, options), result);
  const task = resolvePackageTask({ state, plan, pkg: plan.packages[0] }).task;
  for (const s of [path, sha256(text), plan["scope-digest"]]) assert.ok(task.includes(s));
  f.save({ [receipt]: "{}" });
  assert.ok(compiledPlanProblems(plan, f.read()).length);
  assert.deepEqual(compiledPlanProblems(plan, state), []);
  f.save({ [receipt]: state.bytes(receipt), [result.path]: text + "extra\n" });
  assert.ok(compiledPlanProblems(plan, f.read()).length);
});

test("CLI separates scope arguments, reads committed attempts only and refuses conflicting drafts", t => {
  const f = fixture(t, { active: false });
  assert.equal(f.cli().status, 1);
  f.defer();
  for (const key of ["from", "ruling", "scope", "plan", "phase", "base", "supersedes"]) assert.equal(f.cli("--" + key, "override").status, 64);
  writeFiles(f.repo, { [path]: "{}" });
  const first = f.cli("--json");
  assert.equal(first.status, 0, first.stderr);
  const result = JSON.parse(first.stdout);
  assert.equal(f.cli("--write", "--json").stdout, first.stdout);
  assert.equal(f.cli("--write", "--json").stdout, first.stdout);
  writeFiles(f.repo, { [path]: bytes(f.request), [result.path]: "different" });
  assert.equal(f.cli("--write").status, 1);
  f.save({ [result.path]: result.text });
  assert.deepEqual(compiledPlanProblems(result.plan, f.read()), []);
  assert.equal(f.cli("--json").stdout, first.stdout);
});

test("bound additions must fit the admitted ceiling, role, peer and other current domains", t => {
  for (const [ceiling, file] of [[[], "src/new"], [null, "src/new"], [["src/z"], "src/new"], [undefined, "tests/new"], [undefined, "src/side-1"]]) {
    const f = fixture(t, { ceiling }), state = f.defer({ addFiles: [file] });
    assert.throws(() => compilePlan(state, { scopeChange: path }), /reviewer-plan/);
  }
  const f = fixture(t);
  f.defer();
  f.save({ "plans/PL-0002.md": "# PL-0002\nphase: v1\nscope: other\n## peer\nfiles: src/[ab]\n" });
  assert.throws(() => compilePlan(f.read(), { scopeChange: path }), /src\/a/);
});

test("live claims block expansion only at compilation, never during first-publication replay", t => {
  const f = fixture(t), before = f.defer(), result = compilePlan(before, { scopeChange: path });
  const token = reserveWriter({ product: f.product, records: f.repo, role: "lead-patch", handoff: "LP-0001",
    attempt: 1, files: ["src/z"], validate: () => true });
  try {
    assert.throws(() => compilePlan(before, { scopeChange: path }), /src\/z/);
    assert.deepEqual(scopeRevisionProblems({ before, path: result.path, text: result.text }), []);
  } finally { releaseWriter(token, claim => ({ kind: "cancelled", token: claim.token })); }
});

test("reject changed or incomplete evidence, a superseded predecessor and caller-selected publication fields", t => {
  const f = fixture(t);
  for (const overrides of [{ scope: "invented" }, { phase: "other" }, { base: "f".repeat(40) }, { plan: "PL-0023" }, { supersedes: "PL-0001" }])
    assert.throws(() => compilePlan(f.before, { from, ruling, ...overrides }));
  const state = f.defer();
  assert.ok(compiledPlanProblems(f.original.plan, state, { text: f.original.text + "ignored" }).length);
  for (const file of [receipt, path, tag + ".log.gz", tag + "-audit.json", tag + "/out/report.md"]) {
    f.save({ [file]: "{}" });
    assert.throws(() => compilePlan(f.read(), { scopeChange: path }));
    f.save({ [file]: state.bytes(file) });
  }
  f.save({ "plans/PL-0002.md": "# PL-0002\nphase: v1\nscope: other\nsupersedes: PL-0001\n" });
  assert.throws(() => compilePlan(f.read(), { scopeChange: path }), /superseded|current/);
  const invalid = fixture(t);
  invalid.defer({}, proof => { proof.task = sha256("unbound"); });
  assert.throws(() => compilePlan(invalid.read(), { scopeChange: path }), /task/);
});

test("the number of later publications cannot change historical allocation or cause a Git scan per commit", t => {
  const f = fixture(t), result = compilePlan(f.defer(), { scopeChange: path });
  f.save({ [result.path]: result.text });
  const measure = state => {
    const file = join(mkTmp("trace-", t), "git.log"), previous = process.env.GIT_TRACE2_EVENT;
    process.env.GIT_TRACE2_EVENT = file;
    try {
      assert.deepEqual(compiledPlanProblems(result.plan, state), []);
    } finally {
      if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
      else process.env.GIT_TRACE2_EVENT = previous;
    }
    return readFileSync(file, "utf8").trim().split("\n").map(JSON.parse).filter(r => r.event === "start").length;
  };
  const initial = measure(f.read());
  for (let i = 10; i < 51; i++) f.save({ ["rounds/00" + i + "-reviewer.md"]: "# review" });
  const later = measure(f.read());
  t.diagnostic("Git starts for revision replay before and after 41 later rounds: " + [initial, later].join(", "));
  assert.ok(later > 0 && later <= initial);
});

test("an archived applied revision replays only with its tombstone and never recreates the file", t => {
  const f = fixture(t), result = compilePlan(f.defer(), { scopeChange: path });
  const originCommit = f.save({ [result.path]: result.text });
  const file = join(f.repo, result.path);
  rmSync(file);
  const successor = "# PL-0003\nscope: " + result.plan.scope + "\nphase: v1\nsupersedes: " + result.plan.id + "\n";
  f.save({ "plans/PL-0003.md": successor });
  assert.equal(f.cli().status, 1);
  const manifest = renderPruneManifest({ prId: "PR-0001", baseCommit: originCommit, archivedHistory: [{
    path: result.path, originCommit, sha256: sha256(result.text), bytes: Buffer.byteLength(result.text) }] });
  f.save({ "prune/PR-0001.md": manifest });
  const repeat = f.cli("--write");
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.equal(repeat.stdout, result.text);
  assert.equal(existsSync(file), false);
});
