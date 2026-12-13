// F-0027, D-0070
import assert from "node:assert/strict";
import test from "node:test";
import { verbatimRecord } from "../lib/blockers.mjs";
import { compilePlan } from "../lib/plan-compile.mjs";
import { projectBlueprintFeature, projectTargetWords, verifyDerivationChain } from "../lib/derivation.mjs";
import { HANDOFFS } from "../lib/handoff.mjs";
import { refreshIndex } from "../lib/owner-capture.mjs";
import { appendIntake, INTAKE, parseIntake } from "../lib/owner-intake.mjs";
import { MARKS, numberWords, WORDS } from "../lib/owner-words-core.mjs";
import { canonical } from "../lib/plan-time-evidence.mjs";
import { parsePlan, plansFrom, readyPlan, snapshot, validatePlan } from "../lib/plan.mjs";
import { renderMetaTask } from "../lib/task-render.mjs";
import { scopeInputs, wordHolds } from "../lib/word-scope.mjs";
import { check, ownerTree } from "../records-check.mjs";
import { BRIEFS, commitAll, git, initGitRepo, makeHandoff, runNode, sha256, writeFiles } from "./helpers.mjs";

const json = v => JSON.stringify(v) + "\n";
const hash = v => sha256(canonical(v));
const time = "2026-12-01T01:00:00Z";
const phase = "v1";
const pkg = (id, files = [], extra = {}) => ({ id, role: "actor", handoff: "R-0001-actor-" + id,
  files, needs: [], authority: ["D-0001"], goal: id, acceptance: "check", interface: "contract", task: import.meta.filename, ...extra });
const plan = (id, features, packages) => ({ id, scope: id, phase, features, packages });
const feature = (id, depends = "") => `# ${id} Test\nid: ${id}\nphase: v1\nrequirements: P-0001\ndepends: ${depends}\n`;
const alpha = "PL-0001/alpha";
const beta = "PL-0001/beta";

function world(t, { count = 1, activate = true, dependency = "", change = () => {} } = {}) {
  const product = initGitRepo({ README: "test" }, { t });
  const base = git(product, "rev-parse", "HEAD");
  const cfg = { phase, product, branch: "main", owns: { actor: ["src"] } };
  const first = plan("PL-0001", "F-0001", [
    pkg("alpha", ["src/{one,two}/**"]), pkg("beta", ["src/free.js"]),
    pkg("consumer", [], { needs: ["R-0001-actor-alpha"] }),
    pkg("review", [], { role: "critic", handoff: "R-0001-critic-review", reviews: ["consumer", "beta", "alpha"] }),
  ]);
  const second = plan("PL-0002", "F-0002", [
    pkg("independent", ["docs/"]), pkg("writer", ["src/one/*.js"]), pkg("foreign", [], { needs: ["R-0001-actor-consumer"] }),
    pkg("after", [], { needs: ["writer"] }), pkg("entire", [], { needs: ["PL-0001"] }),
    pkg("check", [], { role: "critic", handoff: "R-0001-critic-check", reviews: ["after"] }),
  ]);
  change(first, second);
  const repo = initGitRepo({ "loop.json": cfg, "purpose/P-0001.md": "# P-0001 Test\n", "decisions/D-0001.md": "# D-0001\nby: owner\n",
    "plans/PL-0001.md": first, "plans/PL-0002.md": second, "blueprint/F-0001.md": feature("F-0001"),
    "blueprint/F-0002.md": feature("F-0002", dependency) }, { t });
  const state = () => snapshot(repo);
  const put = files => {
    writeFiles(repo, files);
    if (Object.keys(files).some(p => p.startsWith("blueprint/"))) {
      git(repo, "add", "blueprint");
      assert.deepEqual(check(repo, { write: true }).failures, []);
    }
    return commitAll(repo);
  };
  if (activate) {
    assert.deepEqual(check(repo, { write: true }).failures, []);
    const parent = commitAll(repo);
    const result = runNode("records-check.mjs", ["--repo", repo, "--activate-authority", "--write"]);
    assert.equal(result.status, 0, result.stderr);
    Object.assign(cfg, JSON.parse(state().read("loop.json")));
    assert.deepEqual(cfg.briefs, BRIEFS);
    assert.deepEqual(cfg.authorityCut, { schema: "self-loop-authority/v1", records: parent, product: base });
  }
  const words = numberWords("human", Array.from({ length: count }, (_, i) => ({ text: "Change behavior " + i, time })), "claude");
  put({ [WORDS]: words.map(json).join("") });
  const intake = (options = {}) => appendIntake(repo, words.map(w => w.id), { refreshIndex, ...options });
  const inputs = () => scopeInputs(state(), { phase });
  const holds = () => wordHolds(state(), { phase });
  let round = 1;
  function emit(role, step, data, ids, binding, mutate) {
    const view = state(), judge = role === "judge";
    const tag = (judge ? "sealed/judge/" : "evidence/") + String(++round).padStart(4, "0") + "/" + step + "-1";
    const path = tag + "/out/" + (judge ? "ruling" : "proposal") + ".json";
    const agent = { runner: "custom", vendor: role, model: role, session: "sess-" + round };
    const file = tag + "-audit.json";
    const { projectedWordsDigest } = projectTargetWords({ role, step, words, ids, intakes: parseIntake(view.read(INTAKE)) });
    const task = renderMetaTask({ step, base, intakeIds: ids, ...binding });
    const h = makeHandoff({ role, step, round, view: view.head, exit: 0, agent, projectedWordsDigest, task: sha256(task),
      product: { base, commit: base }, audit: { file, violations: 0 }, artifacts: [{ path, sha256: sha256(json(data)), schema: data.schema }] });
    const full = judge ? tag + ".md" : h.record;
    h.files.push(file, path);
    if (judge) h.files.push(full);
    mutate(h);
    const audit = { id: h.id, role, attempt: 1, exit: 0, agent, violations: [] };
    const record = verbatimRecord(["# " + h.id, "", "phase: v1", "role: " + role, "agent: custom", "view: records@" + h.view], task, "done");
    put({ [h.record]: "# " + h.id, [full]: record, [file]: audit, [path]: json(data), [HANDOFFS]: view.read(HANDOFFS) + json(h) });
    return h;
  }
  function assess({ index = 0, scope = {}, disposition = "KEEP", mutate = () => {}, settle = false,
    proposalFields = {}, rulingFields = {}, manifest = inputs() } = {}) {
    const { id } = words[index], ids = [id];
    const row = { ...manifest.words.find(w => w.id === id), graphDigest: manifest.graphDigest, impact: "local",
      packages: [alpha], features: [], files: [], basis: "only this track", ...scope };
    const p = { schema: "self-loop-proposal/v1", sourceWords: ids, sourceDecisions: [], claims: [], packages: [],
      noChangeReason: "no new claim", ...(!settle ? { wordScopes: [row] } : {}), ...proposalFields };
    const from = emit("reviewer", "reviewer-distill", p, ids, {}, mutate);
    const binding = { proposalHandoff: from.id, proposalDigest: hash(p) };
    const r = { schema: "self-loop-ruling/v1", ...binding, claimRulings: [], admittedClaimIds: [],
      wordAssessments: settle ? [{ id, assessment: "captured", basis: "complete" }] : [],
      ...(!settle ? { scopeRulings: [{ id, scopeDigest: hash(row), disposition, basis: "independent" }] } : {}), ...rulingFields };
    return emit("judge", "judge-frame", r, ids, binding, mutate);
  }
  return { repo, cfg, state, put, words, inputs, holds, intake, assess };
}

test("global until intake and independent localization, then hold through writers, alias needs, plan dependencies and read-only reviews", t => {
  const f = world(t), id = f.words[0].id;
  assert.equal(f.inputs().words[0].intakeDigest, null);
  assert.deepEqual(f.holds().global, [id]);
  f.intake();
  const prior = f.state();
  assert.match(validatePlan(plansFrom(prior)[0], prior).join(), new RegExp(id));
  const h = f.assess();
  const s = f.state(), plans = plansFrom(s), first = plans[0];
  assert.equal(verifyDerivationChain(s, { ruling: h.id }).proposal.wordScopes[0].id, id);
  const result = wordHolds(s, { phase, plans });
  assert.deepEqual(result.global, []);
  assert.deepEqual([...result.byPackage.keys()].sort(), [alpha, "PL-0001/consumer", "PL-0001/review",
    "PL-0002/after", "PL-0002/check", "PL-0002/entire", "PL-0002/foreign", "PL-0002/writer"]);
  assert.deepEqual(result.byPackage.get("PL-0002/check")[0], { id, path: [id, alpha, "PL-0002/writer", "PL-0002/after", "PL-0002/check"] });
  assert.deepEqual(validatePlan(first, s), []);
  const context = { plans, prepared: [], handoffs: [], trajectory: [], cfg: { ...f.cfg, agents: {}, records: f.repo, workDir: f.repo, configFile: "loop.json" } };
  const ready = () => readyPlan(s, first, { context, host: { admits: true, over: [] } });
  assert.deepEqual(ready().ready, ["beta"]);
  const row = ready().packages[0];
  assert.equal(row.command, undefined);
  assert.equal(row.holds.find(h => h.kind === "word").target, id);
  context.prepared.push({ id: row.handoff, liveWorkspace: true, ws: f.repo });
  assert.equal(ready().packages[0].status, "running");
  assert.equal(ready().packages[0].holds[0].kind, "word");
  assert.deepEqual(ownerTree(s).undecided.map(w => w.id), [id]);
  assert.deepEqual(wordHolds(prior, { phase }).global, [id]);
  const completed = makeHandoff({ role: "actor", step: "actor-alpha", view: s.head });
  f.put({ [completed.record]: "# " + completed.id, [HANDOFFS]: s.read(HANDOFFS) + json(completed) });
  const done = readyPlan(f.state(), first, { context: { ...context, handoffs: [completed] }, host: { admits: true } });
  assert.equal(done.packages[0].status, "done");
  assert.equal(done.packages[2].holds[0].kind, "word");
  assert.deepEqual(f.holds(), result);
});

test("the graph binds exact candidate bytes, feature dependencies and ownership, independent of later ledger events", t => {
  const f = world(t, { dependency: "F-0001" });
  f.intake();
  const start = f.inputs();
  assert.equal(start.graphDigest, hash(start.manifest));
  const s = f.state(), first = plansFrom(s)[0];
  const text = json({ ...first, supersedes: first.id, id: "PL-0003" });
  const draft = bytes => scopeInputs(s, { phase, plans: [parsePlan(bytes)] });
  assert.deepEqual(draft(text).manifest.plans.map(p => p.id), ["PL-0002", "PL-0003"]);
  assert.equal(draft(text).manifest.plans[1].sha256, sha256(text));
  assert.notEqual(draft(text).graphDigest, draft(text + "\n").graphDigest);
  f.assess({ scope: { packages: [], features: ["F-0001"] } });
  assert.equal(f.holds().byPackage.size, 10);
  f.put({ "metrics/trajectory.jsonl": json({ time }), "loop.json": { ...f.cfg, timeoutMin: 105 } });
  assert.deepEqual(f.inputs(), start);
  assert.equal(f.holds().byPackage.size, 10);
  f.put({ "loop.json": { ...f.cfg, owns: { actor: ["src", "docs"] } } });
  assert.deepEqual(f.holds().global, [f.words[0].id]);
});

test("successors must name the prior ruling for that word and cover the latest intake", t => {
  const f = world(t, { count: 2 });
  f.intake();
  const a = f.assess({ scope: { impact: "unknown" } });
  f.assess({ index: 1, scope: { packages: [], files: ["src/two/a.js"] } });
  assert.deepEqual(f.holds().global, [f.words[0].id]);
  f.assess({ scope: { supersedes: a.id } });
  assert.deepEqual(f.holds().byPackage.get(alpha).map(h => h.id), f.words.map(w => w.id));
  assert.deepEqual(f.holds().global, []);
  f.assess({ scope: { supersedes: a.id, packages: [beta] } });
  assert.deepEqual(f.holds().global, [f.words[0].id]);
  f.intake({ facts: ["new evidence"] });
  assert.deepEqual(f.holds().global, f.words.map(w => w.id));
});

test("bad evidence cannot localize, including a broken later chain beside valid scope", t => {
  for (const options of [
    { scope: { impact: "global" } }, { disposition: "REJECT" }, { scope: { basis: "" } },
    { scope: { packages: ["PL-0002/absent"] } }, { scope: { files: ["../a"] } },
    { scope: { features: ["F-0003"] } }, { scope: { files: ["src/["] } },
    { scope: { wordSha256: sha256("wrong") } }, { scope: { intakeDigest: sha256("wrong") } },
    { mutate(h) { h.agent.vendor = "same"; } }, { mutate(h) { h.agent.session = "same"; } },
    { mutate(h) { h.projectedWordsDigest = sha256("wrong"); } }, { rulingFields: { scopeRulings: [] } },
  ]) {
    const f = world(t);
    f.intake();
    f.assess(options);
    assert.deepEqual(f.holds().global, [f.words[0].id], JSON.stringify(options));
  }
  const f = world(t);
  f.intake();
  f.assess();
  f.assess({ scope: { basis: "" } });
  assert.deepEqual(f.holds().global, [f.words[0].id]);
});

test("scope does not settle a decision, marks and citations do not grant it, and a verified no-change ruling does", t => {
  const f = world(t), id = f.words[0].id;
  f.intake();
  f.put({ [MARKS]: json({ id, as: "routine" }), "purpose/P-0002.md": "# P-0002\nwords: " + id });
  f.assess();
  const scoped = f.state();
  assert.deepEqual(ownerTree(scoped).undecided, f.words);
  const judge = f.assess({ settle: true });
  const settled = f.state();
  assert.deepEqual(ownerTree(settled).undecided, []);
  const path = judge.artifacts[0].path;
  f.put({ [path]: settled.read(path) + " " });
  assert.deepEqual(ownerTree(f.state()).undecided, f.words);
  assert.deepEqual(ownerTree(settled).undecided, []);
  assert.deepEqual(ownerTree(scoped).undecided, f.words);
});

test("activation, unique identities and a current graph are prerequisites for independence", t => {
  const legacy = world(t, { activate: false });
  legacy.intake();
  legacy.assess();
  assert.deepEqual(legacy.holds().global, [legacy.words[0].id]);
  const collision = world(t, { change(first, second) { second.packages[0].handoff = first.packages[0].handoff; } });
  collision.intake();
  collision.assess();
  assert.deepEqual(collision.holds().global, [collision.words[0].id]);
  const f = world(t);
  f.intake();
  f.assess();
  const original = f.state();
  f.put({ "plans/PL-0003.md": plan("PL-0003", "F-0001", [pkg("new")]) });
  assert.deepEqual(f.holds().global, [f.words[0].id]);
  assert.deepEqual(wordHolds(original, { phase }).global, []);
});

test("a captured word requires a relevant admitted claim and resolution of value questions", t => {
  const f = world(t), id = f.words[0].id;
  f.intake();
  const claim = { claimId: "C1", sourceRefs: [id], necessity: "required", costOfInaction: "missing",
    simplestAlternative: "omit", falsifier: "counterexample", minVerification: "check", scope: "one", externalContract: "keep" };
  const assess = (fields, admittedClaimIds = ["C1"]) => f.assess({ settle: true,
    proposalFields: { claims: [{ ...claim, openValueQuestions: [], ...fields }] },
    rulingFields: { claimRulings: [{ claimId: "C1", disposition: "KEEP", inference: "SOUND", basis: "valid" }], admittedClaimIds } });
  assess({ sourceRefs: ["P-0001"] });
  assess({ openValueQuestions: ["Which track?"] });
  assess({}, []);
  assert.deepEqual(ownerTree(f.state()).undecided, f.words);
  assess({});
  assert.deepEqual(ownerTree(f.state()).undecided, []);
});

test("a dry-run candidate can be independently scoped before publication and reproduces the same graph when committed", t => {
  const f = world(t);
  f.intake();
  const claim = { claimId: "C1", sourceRefs: [f.words[0].id], necessity: "required", costOfInaction: "missing",
    simplestAlternative: "omit", falsifier: "counterexample", minVerification: "check", scope: "one", externalContract: "keep", openValueQuestions: [] };
  const candidate = pkg("inspect", [], { role: "critic", handoff: "R-0004-critic-inspect" });
  const judge = f.assess({ settle: true, proposalFields: { claims: [claim], packages: [candidate] },
    rulingFields: { claimRulings: [{ claimId: "C1", disposition: "KEEP", inference: "SOUND", basis: "valid" }], admittedClaimIds: ["C1"] } });
  const chain = verifyDerivationChain(f.state(), { ruling: judge.id });
  f.put({ "blueprint/F-0003.md": projectBlueprintFeature(chain, { feature: "F-0003", phase, title: "Inspection" }) });
  const opts = { from: chain.proposalHandoff, ruling: judge.id };
  const draft = compilePlan(f.state(), opts);
  f.words.push(...numberWords("human", [{ time, text: "Clarify inspection goals" }], "claude"));
  f.put({ [WORDS]: f.words.map(json).join("") });
  f.intake();
  const manifest = scopeInputs(f.state(), { phase, plans: [draft.plan] });
  assert.deepEqual(manifest.words.map(w => w.id), [f.words[1].id]);
  assert.throws(() => compilePlan(f.state(), opts), /open substantive/);
  f.assess({ index: 1, manifest, scope: { packages: [draft.plan.id + "/inspect"] } });
  assert.deepEqual(f.holds().global, [f.words[1].id]);
  assert.equal(compilePlan(f.state(), opts).text, draft.text);
  f.put({ [draft.path]: draft.text });
  assert.deepEqual(f.inputs(), manifest);
  assert.deepEqual(f.holds().global, []);
  assert.deepEqual([...f.holds().byPackage.keys()], [draft.plan.id + "/inspect"]);
});
