// F-0027, D-0070, D-0072
import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { checkStaged, indexOfTree } from "../records-check.mjs";
import { authorityProblems, policyProof, provePlan } from "../lib/authority-check.mjs";
import { verbatimRecord } from "../lib/blockers.mjs";
import { projectBlueprintFeature, verifyDerivationChain } from "../lib/derivation.mjs";
import { HANDOFFS } from "../lib/handoff.mjs";
import { landingProblems } from "../lib/landing-proof.mjs";
import { parsePlan } from "../lib/plan.mjs";
import { canonical } from "../lib/plan-time-evidence.mjs";
import { commitRecords, recordsSnapshot } from "../lib/records-commit.mjs";
import { scopeRevision } from "../lib/scope-change.mjs";
import { renderMetaTask, resolvePackageTask } from "../lib/task-render.mjs";
import { commitAll, git, initGitRepo, makeHandoff, runNode, sha256, writeFiles } from "./helpers.mjs";

const line = o => JSON.stringify(o) + "\n";
const from = "R-0001-reviewer-plan", ruling = "R-0002-judge-frame";
const path = "plans/PL-0001.md", feature = "blueprint/F-0001.md", tag = "evidence/0003/actor-lib-1";
const head = repo => git(repo, "rev-parse", "HEAD");
const decision = { path: "decisions/D-0001.md", claimId: "C", text: "# D-0001 Adopt\n\nid: D-0001\n" };
const purpose = { path: "purpose/P-0002.md", claimId: "C", text: "# P-0002 范围\n\nid: P-0002\n" };
const omitted = { path: "decisions/D-0002.md", claimId: "X", text: "# D-0002 No\n" };

function world(t, { duplicate = false, open = false, policy } = {}) {
  const product = initGitRepo({ "src/lib": "base" }, { t }), base = head(product);
  const pkg = { id: "lib", role: "actor", files: ["src/lib"], scopeFiles: ["src/**"], handoff: "R-0003-actor-lib",
    goal: "Extend library", acceptance: "Unit tests", interface: "F-0001", claimId: "C" };
  const claim = { sourceRefs: ["P-0001"], scope: "library", externalContract: "stable", necessity: "read", costOfInaction: "loss",
    simplestAlternative: "copy", falsifier: "empty", minVerification: "read", openValueQuestions: open ? ["unsettled"] : [] };
  const proposal = { schema: "self-loop-proposal/v1", sourceWords: [], sourceDecisions: [], title: "Library", scope: "api",
    claims: ["C", "X"].map(claimId => ({ ...claim, claimId })), packages: [pkg], authorityRecords: [policy
      ? { ...decision, text: decision.text + "policy-sha256: records.json " + sha256(canonical(policy)) + "\n" }
      : decision, purpose, omitted] };
  const judgment = { schema: "self-loop-ruling/v1", proposalHandoff: from, proposalDigest: sha256(canonical(proposal)),
    wordAssessments: [], claimRulings: [{ claimId: "C", disposition: "KEEP", inference: "SOUND", basis: "grounded" }],
    admittedClaimIds: ["C"] };
  const cfg = { phase: "v1", product, branch: "main", owns: { actor: ["src"] }, agents: {
    actor: { runner: "custom", model: "writer" }, reviewer: { runner: "custom", model: "reader" } } };
  const repo = initGitRepo({ "loop.json": cfg, "records.json": {}, "purpose/P-0001.md": "# P-0001 Original" }, { t });
  const save = files => { writeFiles(repo, files); return commitAll(repo); };
  const snap = () => recordsSnapshot(repo);
  const run = (...args) => runNode("records-check.mjs", ["--repo", repo, ...args]);
  const publish = (...args) => run("--publish-authority", "--ruling", ruling, ...args);
  const write = entries => commitRecords(repo, tx => {
    for (const [file, bytes] of Object.entries(entries)) tx.add(file, bytes);
    tx.add("INDEX.md", indexOfTree(repo, tx.tree()));
    return { message: "publish" };
  });
  for (const [i, data] of (duplicate ? [proposal, judgment, judgment] : [proposal, judgment]).entries()) {
    const step = i ? "judge-frame" : "reviewer-plan", role = step.split("-")[0], round = i + 1;
    const file = (i ? "sealed/judge/" : "evidence/") + "000" + round + "/" + step + "-1/out/" + (i ? "ruling" : "proposal") + ".json";
    const h = makeHandoff({ role, round, step, view: head(repo), exit: 0, product: { base, commit: base },
      agent: { runner: "custom", session: step + round, vendor: role, model: role },
      artifacts: [{ path: file, sha256: sha256(line(data)), schema: data.schema }] });
    h.files.push(file);
    save({ [file]: line(data), [HANDOFFS]: snap().read(HANDOFFS) + line(h), [h.record]: "# " + h.id });
  }
  const chain = verifyDerivationChain(snap(), { ruling });
  const f = projectBlueprintFeature(chain, { phase: cfg.phase, feature: "F-0001", title: proposal.title });
  const activate = run("--activate-authority", "--write");
  assert.equal(activate.status, 0, activate.stderr);
  const text = ["# PL-0001", "scope: api", "phase: v1", "source-handoff: " + from, "source-digest: " + chain.proposalDigest,
    "ruling-handoff: " + ruling, "ruling-digest: " + chain.rulingDigest, "claims: C", "features: F-0001", "product-base: " + base,
    "", "## lib", "authority: " + JSON.stringify([from, ruling]), "goal: " + pkg.goal, "files: " + JSON.stringify(pkg.files),
    "interface: F-0001", "needs: []", "role: actor", "acceptance: Unit tests", "handoff: " + pkg.handoff, ""].join("\n");
  const plan = parsePlan(text);
  const stage = files => {
    writeFiles(repo, files);
    git(repo, "add", "-A");
    const before = snap(), after = recordsSnapshot(repo, git(repo, "write-tree"));
    return authorityProblems({ before, after, changes: [] });
  };
  const prepare = () => {
    writeFiles(repo, { [feature]: f });
    git(repo, "add", feature);
    const check = run("--write");
    assert.equal(check.status, 0, check.stderr + check.stdout);
    git(repo, "add", "INDEX.md", "BLUEPRINT.md");
    assert.deepEqual(checkStaged(repo).failures, []);
    commitAll(repo);
    write({ [path]: text });
    const view = head(repo), state = snap();
    const agent = { ...cfg.agents.actor, session: "recorded-actor" };
    const dispatch = { plan: plan.id, package: pkg.id, files: pkg.files };
    const task = resolvePackageTask({ state, plan, pkg }).task;
    const audit = { id: pkg.handoff, role: pkg.role, attempt: 1, agent, exit: 0, violations: [] };
    return { task, view, agent, dispatch, audit };
  };
  return { repo, product, snap, run, publish, write, save, stage, f, text, base, pkg, prepare };
}

test("exact admitted set, no partial rewrites, independent parent evidence and idempotent CLI", t => {
  const w = world(t), initial = w.snap();
  const preview = w.publish();
  assert.equal(preview.status, 0, preview.stderr);
  assert.deepEqual(JSON.parse(preview.stdout).rows, [decision, purpose]);
  assert.equal(head(w.repo), initial.head);
  assert.equal(w.publish("--word", "W-1111111111").status, 64);
  assert.throws(() => w.write({ [purpose.path]: purpose.text }), /partial/);
  assert.throws(() => w.write({ [decision.path]: decision.text + "extra\n", [purpose.path]: purpose.text }), /authority/);
  const result = w.publish("--write");
  assert.equal(result.status, 0, result.stderr);
  const state = w.snap();
  assert.equal(state.read(purpose.path), purpose.text);
  assert.equal(state.read(decision.path), decision.text);
  assert.equal(state.files.has(omitted.path), false);
  assert.equal(state.read("INDEX.md"), indexOfTree(w.repo, state.head));
  assert.equal(w.publish("--write").status, 0);
  assert.equal(head(w.repo), state.head);
  w.save({ [decision.path]: decision.text + "extra" });
  assert.equal(w.publish("--write").status, 2);
  for (const options of [{ duplicate: true }, { open: true }]) assert.equal(world(t, options).publish("--write").status, 2);
});

test("staging compares exact feature metadata, source membership, ordinary compiler bytes and both rename ends", t => {
  const w = world(t);
  assert.deepEqual(w.stage({ [feature]: w.f }), []);
  assert.match(w.stage({ [feature]: w.f.replace("Library", "Arbitrary") })[0].detail, /authorized/);
  w.save({ [feature]: w.f });
  assert.deepEqual(w.stage({ [path]: w.text }), []);
  assert.match(w.stage({ [path]: w.text + "ignored prose\n" })[0].detail, /differs/);
  writeFiles(w.repo, { [path]: w.text });
  assert.equal(checkStaged(w.repo).ok, false);
  assert.ok(w.stage({ [path]: w.text.replace(/source-handoff: .*\n/, "") }).length);
  assert.ok(w.stage({ [path]: w.text.replace("scope: api", "scope: unknown") }).length);
});

function attempt(w, edit = () => {}, outside = false) {
  const { product, snap, prepare } = w;
  const { task, view, agent, dispatch, audit } = prepare();
  writeFiles(product, { "src/independent": "integrated" });
  const parent = commitAll(product);
  writeFiles(product, { [outside ? "src/peer" : "src/lib"]: "change" });
  const commit = commitAll(product), tree = git(product, "rev-parse", commit + "^{tree}");
  const h = makeHandoff({ round: 3, role: "actor", step: "actor-lib", view, agent, dispatch, product: { base: parent, commit },
    briefs: ["engines/shared.md", "engines/actor.md"], features: ["F-0001"], exit: 0, audit: { file: tag + "-audit.json", violations: 0 },
    task: sha256(task) });
  const record = verbatimRecord(["# " + h.id, "", "phase: v1", "role: actor", "agent: custom writer", "view: records@" + view,
    "briefs: " + h.briefs.join(", "), "product: " + parent + " -> " + commit, "audit: 0 violations (" + h.audit.file + ")"], task, "result");
  const files = { [h.record]: record, [h.audit.file]: line(audit), [tag + ".log.gz"]: gzipSync("host log") };
  h.files = Object.keys(files);
  edit(h, files);
  const entries = { ...files, [HANDOFFS]: snap().read(HANDOFFS) + line(h) };
  return { entries, product, handoff: h, candidate: { base: parent, commit, tree } };
}

test("publication, replay and use resolve Git parent and tree, preserve a descendant base and recheck present authority", t => {
  const w = world(t), a = attempt(w);
  w.write(a.entries);
  const input = { ...a, state: w.snap() };
  assert.deepEqual(landingProblems({ ...input, mode: "replay" }), []);
  assert.deepEqual(landingProblems({ ...input, mode: "use" }), []);
  for (const tweak of [{ mode: "unknown" }, { candidate: {} }, { handoff: { ...a.handoff, phase: "other" } },
    { candidate: { ...a.candidate, tree: "0".repeat(40) } }, { candidate: { ...a.candidate, base: w.base } }])
    assert.ok(landingProblems({ ...input, mode: "use", ...tweak }).length);
  w.save({ [path]: w.text + "unbound\n" });
  assert.ok(landingProblems({ ...input, mode: "use", state: w.snap() }).length);
  assert.deepEqual(landingProblems({ ...input, mode: "replay", state: w.snap() }), []);
  assert.deepEqual(landingProblems({ ...input, mode: "use" }), []);
});

test("candidate proof rejects out-of-domain changes, substituted attempts, features, settings and mismatched packages", t => {
  const w = world(t), a = attempt(w);
  for (const edit of [
    h => h.task = sha256("free"), h => h.features = ["F-0002"], h => h.dispatch.files.push("src/**"),
    h => h.agent.model = "other", h => h.files.pop(), h => h.view = "a".repeat(40),
  ]) {
    const h = structuredClone(a.handoff);
    edit(h);
    assert.throws(() => w.write({ ...a.entries, [HANDOFFS]: w.snap().read(HANDOFFS) + line(h) }), /authority/);
  }
  const other = world(t);
  assert.throws(() => other.write(attempt(other, undefined, true).entries), /outside role or package/);
});

test("a committed scope receipt grants exactly the rendered revision at its own parent", t => {
  const w = world(t), { task, view, agent, dispatch, audit } = w.prepare();
  const file = tag + "/out/scope-change.json";
  const request = { schema: "self-loop-scope-change/v1", plan: dispatch.plan, planDigest: sha256(w.text), package: dispatch.package,
    handoff: w.pkg.handoff, base: w.base, addFiles: ["src/extra"], basis: "extract", contracts: ["F-0001"], tests: ["test"],
    consumers: ["src/lib"], results: [] };
  const log = gzipSync("log"), report = "defer", diff = "";
  const receipt = { schema: "self-loop-scope-receipt/v1", id: request.handoff, role: "actor", attempt: 1, agent, view,
    base: w.base, head: w.base, changed: [], dispatch, task: sha256(task), request: sha256(line(request)), audit: sha256(line(audit)),
    log: sha256(log), report: sha256(report), diff: sha256(diff) };
  w.write({ [file]: line(request), [tag + "-audit.json"]: line(audit), [tag + ".log.gz"]: log,
    [tag + "/out/report.md"]: report, [tag + "/out/scope-change.diff"]: diff, [tag + "/out/scope-change-receipt.json"]: line(receipt) });
  const revision = scopeRevision(w.snap(), file);
  for (const text of [revision.text + "extra", revision.text.replace(/scope-change: .*\n/, ""), revision.text.replace("src/extra", "src/private")])
    assert.throws(() => w.write({ [revision.path]: text }), /authority/);
  w.write({ [revision.path]: revision.text });
  assert.equal(w.snap().read(revision.path), revision.text);
  w.write({ "loop.json": line({ ...JSON.parse(w.snap().read("loop.json")), tick: 4 }) });
  const plan = parsePlan(revision.text);
  assert.doesNotThrow(() => provePlan(w.snap(), plan, revision.text, { published: true }));
  assert.throws(() => provePlan(w.snap(), plan, revision.text + "extra", { published: true }), /differs/);
});

test("a policy grant binds the complete protected object and must already be published", t => {
  const policy = { extraKinds: [] }, w = world(t, { policy });
  assert.throws(() => w.write({ "records.json": line(policy) }), /unauthorized policy/);
  assert.equal(w.publish("--write").status, 0);
  w.write({ "records.json": line(policy) });
  assert.throws(() => w.write({ "records.json": line({ ...policy, allow: ["*"] }) }), /unauthorized policy/);
  assert.equal(w.publish("--write").status, 0);
  const admitted = w.snap();
  w.save({ "records.json": line({ ...policy, allow: ["*"] }) });
  assert.throws(() => policyProof(w.snap()), /unauthorized policy/);
  assert.doesNotThrow(() => policyProof(admitted));
});

test("active reviewer publication re-renders the structured task from its view through both entry points", t => {
  const w = world(t), view = w.snap(), step = "reviewer-frame", base = w.base;
  const task = renderMetaTask({ state: view, step, base });
  const prefix = "evidence/0003/reviewer-frame-1", agent = { runner: "custom", model: "reader", session: "review" };
  const h = makeHandoff({ round: 3, role: "reviewer", step, view: view.head, agent, product: { base, commit: base },
    briefs: ["engines/shared.md", "engines/frame-reviewer.md"], features: [], exit: 0,
    audit: { file: prefix + "-audit.json", violations: 0 } });
  function rows(text) {
    const record = verbatimRecord(["# " + h.id, "", "phase: v1", "role: reviewer", "agent: custom reader",
      "view: records@" + view.head, "briefs: " + h.briefs.join(", "), "product: " + base,
      "audit: 0 violations (" + h.audit.file + ")"], text, "result");
    const files = { [h.record]: record, [prefix + ".log.gz"]: gzipSync("review"),
      [h.audit.file]: line({ id: h.id, role: h.role, attempt: 1, agent, exit: 0, violations: [] }) };
    return { ...files, [HANDOFFS]: view.read(HANDOFFS) + line({ ...h, task: sha256(text), files: Object.keys(files) }) };
  }
  assert.throws(() => w.write(rows(task + "free instruction\n")), /unbound meta task/);
  const entries = rows(task);
  writeFiles(w.repo, entries);
  git(w.repo, "add", "-A");
  writeFiles(w.repo, { "INDEX.md": indexOfTree(w.repo, git(w.repo, "write-tree")) });
  git(w.repo, "add", "INDEX.md");
  const checked = w.run("--staged");
  assert.equal(checked.status, 0, checked.stderr);
});
