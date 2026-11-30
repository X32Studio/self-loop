// D-0060, D-0017, D-0058, F-0020, R-0060-judge-frame-doc-system, design/mandatory-control-plane.md#3
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { UsageError } from "../lib/args.mjs";
import { collectArchFacts, compareArchFacts, structuralBreaches } from "../lib/arch-facts.mjs";
import { CADENCE_DEFAULTS, cadenceOf, docAlignCadenceOf, docAlignState, outerLoopState } from "../lib/cadence.mjs";
import { refuseDocAlignOverdue } from "../lib/call-gates.mjs";
import { undiagnosedAlarms } from "../lib/diagnosis.mjs";
import { alarms, extinguishedCiAbsent } from "../trajectory.mjs";
import { git, repo } from "./helpers.mjs";

const linesOf = (n, prefix = "export const v") =>
  Array.from({ length: n }, (_, i) => `${prefix}_${i} = ${i};`).join("\n") + "\n";

const putCommit = (dir, files, msg) => {
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", msg);
  return git(dir, "rev-parse", "HEAD");
};

const judgeRow = (round, commit, ci, phase = "v1", extra = {}) => ({
  time: `2026-11-24T00:${String(round).padStart(2, "0")}:00Z`,
  round,
  phase,
  area: "core",
  role: "judge",
  model: "gpt-5.4",
  verdict: "CONTINUE",
  opened: "-",
  closed: "-",
  suite: "10/0",
  owner: "0",
  commit,
  ci,
  ...extra,
});

test("D-0017 amended: ancestor ci-absent extinguishes via git ancestry while earlier diverged branch and latest absent stay active", () => {
  const product = repo({ "src/app.mjs": "export const v = 0;\n" });
  const c0 = git(product, "rev-parse", "HEAD");
  const c1 = putCommit(product, { "src/app.mjs": "export const v = 1;\n" }, "C1");
  const c2 = putCommit(product, { "src/app.mjs": "export const v = 2;\n" }, "C2");
  const c3 = putCommit(product, { "src/app.mjs": "export const v = 3;\n" }, "C3");

  git(product, "checkout", "-q", "-b", "side", c0);
  const d1 = putCommit(product, { "src/side.mjs": "export const s = 1;\n" }, "D1");
  git(product, "checkout", "-q", "main");

  const rows = [
    judgeRow(1, d1, "absent"),
    judgeRow(2, c1, "absent"),
    judgeRow(3, c2, "success"),
    judgeRow(4, c3, "absent"),
    judgeRow(5, "f".repeat(40), "unknown"),
  ];

  const found = alarms(rows, { repo: product });
  const activeCi = found.filter(a => a.type === "ci-absent").map(a => a.key);
  assert.deepEqual(activeCi, ["ci-absent:v1:1", "ci-absent:v1:4", "ci-absent:v1:5"]);
  assert.equal(found.extinguished.length, 1);
  assert.equal(found.extinguished[0].key, "ci-absent:v1:2");
  assert.deepEqual(found.extinguished[0].extinguishedBy, { round: 3, commit: c2 });
  assert.deepEqual(extinguishedCiAbsent(rows, { repo: product }), found.extinguished);

  const records = repo({
    "README.md": "# records\n",
    "metrics/trajectory.jsonl": rows.map(r => JSON.stringify(r)).join("\n") + "\n",
    "metrics/handoffs.jsonl": "",
  });
  const open = undiagnosedAlarms(records, "HEAD", "v1", { repo: product });
  assert.deepEqual(open.filter(a => a.type === "ci-absent").map(a => a.key), ["ci-absent:v1:1", "ci-absent:v1:4", "ci-absent:v1:5"]);
  assert.deepEqual(open.extinguished.map(e => e.key), ["ci-absent:v1:2"]);
});

test("D-0017 amended: all-extinguished undiagnosedAlarms stays deepEqual to [] while carrying non-enumerable extinguished metadata", () => {
  const product = repo({ "src/a.mjs": "export const a = 1;\n" });
  const c1 = git(product, "rev-parse", "HEAD");
  const c2 = putCommit(product, { "src/a.mjs": "export const a = 2;\n" }, "C2");
  const rows = [judgeRow(1, c1, "absent"), judgeRow(2, c2, "success")];
  const records = repo({
    "README.md": "# records\n",
    "metrics/trajectory.jsonl": rows.map(r => JSON.stringify(r)).join("\n") + "\n",
    "metrics/handoffs.jsonl": "",
  });
  const open = undiagnosedAlarms(records, "HEAD", "v1", { repo: product });
  assert.deepEqual(open, []);
  assert.equal(open.extinguished.length, 1);
  assert.equal(open.extinguished[0].key, "ci-absent:v1:1");
});

test("D-0017 amended: without repo, cross-phase green row never extinguishes and same-phase later green round extinguishes", () => {
  const s1 = "1".repeat(40), s2 = "2".repeat(40), s3 = "3".repeat(40);
  const crossRows = [judgeRow(1, s1, "absent", "v1"), judgeRow(2, s2, "success", "v2")];
  const recCross = repo({
    "README.md": "# records\n",
    "metrics/trajectory.jsonl": crossRows.map(r => JSON.stringify(r)).join("\n") + "\n",
    "metrics/handoffs.jsonl": "",
  });
  assert.deepEqual(undiagnosedAlarms(recCross, "HEAD", "v1").map(a => a.key), ["ci-absent:v1:1"]);

  const sameRows = [judgeRow(1, s1, "unknown", "v1"), judgeRow(2, s2, "success", "v1"), judgeRow(3, s3, "absent", "v1")];
  const recSame = repo({
    "README.md": "# records\n",
    "metrics/trajectory.jsonl": sameRows.map(r => JSON.stringify(r)).join("\n") + "\n",
    "metrics/handoffs.jsonl": "",
  });
  const open = undiagnosedAlarms(recSame, "HEAD", "v1");
  assert.deepEqual(open.filter(a => a.type === "ci-absent").map(a => a.key), ["ci-absent:v1:3"]);
  assert.deepEqual(open.extinguished.map(e => e.key), ["ci-absent:v1:1"]);
});

test("D-0058 amended: compareArchFacts delegates to structuralBreaches when baselineFacts is null and isolates delta across all kinds", () => {
  const prose = n => Array.from({ length: n }, (_, i) => `// Prose explanation line ${i + 1} for baseline.`).join("\n");
  const r = repo({
    "src/big.mjs": linesOf(840, "export const b"),
    "src/bridge.mjs": "export const legacyName = 1;\n",
    "src/host.mjs": 'export const dir = "/home/bob/data";\n',
    "src/commented.mjs": `${prose(14)}\nexport const c = 1;\n`,
    "src/grow.mjs": linesOf(200, "export const g"),
    "src/hot.mjs": linesOf(20, "export const h"),
    "test/existing.test.mjs": 'import test from "node:test";\ntest.skip("old", () => {});\n',
  });
  const baseSha = git(r, "rev-parse", "HEAD");
  const baseline = collectArchFacts(r, baseSha);

  assert.deepEqual(compareArchFacts(baseline, null), structuralBreaches(baseline));
  assert.deepEqual(compareArchFacts(baseline, undefined), structuralBreaches(baseline));
  assert.deepEqual(compareArchFacts(null, baseline), []);
  assert.deepEqual(compareArchFacts(baseline, baseline), []);

  const cShift = putCommit(r, {
    "src/bridge.mjs": "\n\nexport const legacyName = 1;\n",
    "src/host.mjs": '\nexport const dir = "/home/bob/data";\n',
    "test/existing.test.mjs": 'import test from "node:test";\n\n\ntest.skip("old", () => {});\n',
  }, "shift lines only");
  const shifted = collectArchFacts(r, cShift, { baselineSha: baseSha });
  assert.deepEqual(compareArchFacts(shifted, baseline), []);

  const cShrink = putCommit(r, { "src/big.mjs": linesOf(820, "export const b") }, "shrink slightly");
  assert.deepEqual(compareArchFacts(collectArchFacts(r, cShrink, { baselineSha: baseSha }), baseline), []);

  putCommit(r, { "src/hot.mjs": linesOf(21, "export const h") }, "hot 1");
  putCommit(r, { "src/hot.mjs": linesOf(22, "export const h") }, "hot 2");
  const cWorse = putCommit(r, {
    "src/hot.mjs": linesOf(23, "export const h"),
    "src/grow.mjs": linesOf(280, "export const g"),
    "src/commented.mjs": `${prose(15)}\nexport const c = 1;\n`,
    "src/host.mjs": 'export const dir = "/home/bob/data";\nexport const port = "localhost:8080";\n',
    "test/existing.test.mjs": 'import test from "node:test";\ntest.skip("old", () => {});\ntest.skip("added", () => {});\n',
  }, "worsen multiple metrics");
  const worse = collectArchFacts(r, cWorse, { baselineSha: baseSha });
  const delta = compareArchFacts(worse, baseline);
  const pairs = delta.map(b => `${b.kind}:${b.path}`).sort();
  assert.deepEqual(pairs, [
    "churn-hotspot:src/hot.mjs",
    "comment-bloat:src/commented.mjs",
    "file-growth:src/grow.mjs",
    "hardcoded-literal:src/host.mjs",
    "test-rot:test/existing.test.mjs",
  ]);
});

test("D-0058 amended: outerLoopState evaluates delta via baselineFacts and scopes blocking by hotspotPaths when reviewer-architecture is active", () => {
  const r = repo({
    "scripts/existing.mjs": linesOf(850, "export const e"),
    "scripts/hotspot.mjs": linesOf(30, "export const h"),
    "scripts/clean.mjs": linesOf(30, "export const c"),
  });
  const baseSha = git(r, "rev-parse", "HEAD");
  const baseline = collectArchFacts(r, baseSha);

  const cTouch = putCommit(r, { "scripts/clean.mjs": linesOf(35, "export const c") }, "touch clean");
  const cleanFacts = collectArchFacts(r, cTouch, { baselineSha: baseSha });
  const handoffs = [
    { id: "R-0001-reviewer-architecture", phase: "v1", round: 1, step: "reviewer-architecture", role: "reviewer", product: { base: baseSha, commit: baseSha } },
    { id: "R-0002-actor", phase: "v1", round: 2, step: "actor", role: "actor", product: { base: baseSha, commit: cTouch } },
  ];

  const okState = outerLoopState({
    handoffs,
    archBreaches: structuralBreaches(cleanFacts),
    baselineFacts: baseline,
    currentFacts: cleanFacts,
    deliveries: 10,
    outerGrace: 1,
    phase: "v1",
    targetSha: cTouch,
  });
  assert.equal(okState.status, "ok");
  assert.equal(okState.t3Due, false);
  assert.equal(okState.blocked, false);
  assert.deepEqual(okState.hotspotPaths, []);

  const cHot = putCommit(r, { "scripts/hotspot.mjs": linesOf(830, "export const h") }, "grow hotspot");
  const hotFacts = collectArchFacts(r, cHot, { baselineSha: baseSha });
  const hotHandoffs = [
    ...handoffs.slice(0, 1),
    { id: "R-0002-actor", phase: "v1", round: 2, step: "actor", role: "actor", product: { base: baseSha, commit: cHot } },
  ];

  const inactivePrepared = [
    { id: "R-0003-reviewer-architecture", phase: "v2", round: 3, step: "reviewer-architecture", role: "reviewer" },
    { id: "R-0004-reviewer-architecture", phase: "v1", round: 4, step: "reviewer-architecture", role: "reviewer", cancelled: true },
  ];
  const stillBlocked = outerLoopState({
    handoffs: hotHandoffs,
    baselineFacts: baseline,
    facts: hotFacts,
    prepared: inactivePrepared,
    packageFiles: ["scripts/clean.mjs"],
    deliveries: 10,
    outerGrace: 1,
    phase: "v1",
    targetSha: cHot,
  });
  assert.equal(stillBlocked.archReviewActive, false);
  assert.equal(stillBlocked.status, "hard-due");
  assert.equal(stillBlocked.blocked, true);

  const activePrepared = [
    { id: "R-0003-reviewer-architecture", phase: "v1", round: 3, step: "reviewer-architecture", role: "reviewer", liveWorkspace: true },
  ];
  const disjoint = outerLoopState({
    handoffs: hotHandoffs,
    baselineFacts: baseline,
    facts: hotFacts,
    prepared: activePrepared,
    packageFiles: ["scripts/clean.mjs", "docs/**"],
    deliveries: 10,
    outerGrace: 1,
    phase: "v1",
    targetSha: cHot,
  });
  assert.equal(disjoint.archReviewActive, true);
  assert.deepEqual(disjoint.hotspotPaths, ["scripts/hotspot.mjs"]);
  assert.equal(disjoint.blocked, false);

  const dirOverlap = outerLoopState({
    handoffs: hotHandoffs,
    baselineFacts: baseline,
    facts: hotFacts,
    prepared: activePrepared,
    packageFiles: ["scripts/"],
    deliveries: 10,
    outerGrace: 1,
    phase: "v1",
    targetSha: cHot,
  });
  assert.equal(dirOverlap.blocked, true);

  const t1Hard = outerLoopState({
    handoffs: [
      handoffs[0],
      { id: "R-0002-actor", phase: "v1", round: 2, step: "actor", role: "actor" },
      { id: "R-0003-actor", phase: "v1", round: 3, step: "actor", role: "actor" },
      { id: "R-0004-actor", phase: "v1", round: 4, step: "actor", role: "actor" },
    ],
    prepared: activePrepared,
    packageFiles: ["scripts/clean.mjs"],
    deliveries: 2,
    outerGrace: 1,
    phase: "v1",
  });
  assert.equal(t1Hard.status, "hard-due");
  assert.equal(t1Hard.t1Due, true);
  assert.equal(t1Hard.t3Due, false);
  assert.equal(t1Hard.blocked, true);
});

test("F-0020 A5: CADENCE_DEFAULTS, cadenceOf, docAlignCadenceOf, and docAlignState track opt-in proposal cadence from baselines", () => {
  assert.deepEqual(CADENCE_DEFAULTS, { adversarial: 3, deliveries: 4, outerGrace: 2, docAlign: 6, docAlignGrace: 2 });
  assert.deepEqual(cadenceOf({}), { adversarial: 3, source: "default" });
  assert.deepEqual(cadenceOf({ cadence: { docAlign: 5, docAlignGrace: 1 } }), { adversarial: 3, source: "loop.json", docAlign: 5, docAlignGrace: 1 });
  for (const bad of [{ docAlign: 0 }, { docAlign: 1.5 }, { docAlignGrace: -1 }, { docAlignGrace: "2" }]) {
    assert.throws(() => cadenceOf({ cadence: bad, configFile: "/x/loop.json" }), UsageError);
  }
  assert.deepEqual(docAlignCadenceOf({}), { docAlign: 6, docAlignGrace: 2, configured: false, source: "default" });
  const monoCfg = {
    phase: "v1",
    ssot: { entries: [{ id: "mono", doc: "docs/MONO.md", diagram: "docs/architecture.drawio", monoContract: { codeGlobs: ["scripts/*.mjs"] } }] },
  };
  assert.deepEqual(docAlignCadenceOf(monoCfg), { docAlign: 6, docAlignGrace: 2, configured: true, source: "default" });

  const makePlan = (n, round) => ({ id: `PL-${String(n).padStart(4, "0")}`, packages: [{ id: "pkg-a", handoff: `R-${String(round).padStart(4, "0")}-actor-p${n}` }] });
  const makeH = (n, round, extra = {}) => ({
    id: `R-${String(round).padStart(4, "0")}-actor-p${n}`, round, step: `actor-p${n}`, role: "actor",
    time: `2026-11-28T${String(round).padStart(2, "0")}:00:00Z`, files: [`rounds/${String(round).padStart(4, "0")}-actor-p${n}.md`], ...extra,
  });
  const plans = [1, 2, 3, 4, 5, 6, 7, 8].map(i => makePlan(i, i));
  const handoffs = [1, 2, 3, 4, 5, 6, 7, 8].map(i => makeH(i, i));
  plans.push({ id: "PL-0009", packages: [{ id: "pkg-a", handoff: "R-0009-actor-missing" }] });

  const unconfigured = docAlignState({ cfg: { phase: "v1" }, handoffs, plans });
  assert.equal(unconfigured.enabled, false);
  assert.equal(unconfigured.due, false);
  assert.equal(unconfigured.overdue, false);

  const fullOverdue = docAlignState({ cfg: monoCfg, handoffs, plans });
  assert.equal(fullOverdue.enabled, true);
  assert.equal(fullOverdue.completedProposals, 8);
  assert.equal(fullOverdue.due, true);
  assert.equal(fullOverdue.overdue, true);
  assert.equal(fullOverdue.baseline, null);

  const withSync = docAlignState({
    cfg: monoCfg, handoffs, plans,
    ssotSyncRows: [{ id: "mono", round: 2, time: "2026-11-28T02:30:00Z", productSha: "a".repeat(40), docRepoSha: "a".repeat(40), disposition: "updated" }],
  });
  assert.equal(withSync.completedProposals, 6);
  assert.equal(withSync.due, true);
  assert.equal(withSync.overdue, false);
  assert.equal(withSync.baseline.kind, "ssot-sync");

  const withStepBaseline = docAlignState({
    cfg: monoCfg,
    handoffs: [...handoffs.slice(0, 2), { ...makeH(3, 3), step: "actor-doc-align" }, ...handoffs.slice(3)],
    plans,
  });
  assert.equal(withStepBaseline.completedProposals, 5);
  assert.equal(withStepBaseline.due, false);
  assert.equal(withStepBaseline.baseline.kind, "handoff");

  const prod = repo({ "docs/MONO.md": "# MONO\n" });
  const c0 = git(prod, "rev-parse", "HEAD");
  const cDoc = putCommit(prod, { "docs/MONO.md": "# MONO v2\n" }, "align mono");
  const withProdCommit = docAlignState({
    cfg: monoCfg, productRepo: prod,
    handoffs: [...handoffs.slice(0, 3), { ...makeH(4, 4), product: { base: c0, commit: cDoc } }, ...handoffs.slice(4)],
    plans,
  });
  assert.equal(withProdCommit.completedProposals, 4);
  assert.equal(withProdCommit.baseline.round, 4);

  const trajRows = [1, 2, 3, 4, 5, 6].map(r => judgeRow(r, `${r}`.repeat(40), "success", "v1", { verdict: r % 2 ? "CONVERGED" : "PASS" }));
  const trajState = docAlignState({ cfg: { phase: "v1", cadence: { docAlign: 5, docAlignGrace: 1 } }, rows: trajRows, plans: [] });
  assert.equal(trajState.enabled, true);
  assert.equal(trajState.completedProposals, 6);
  assert.equal(trajState.due, true);
  assert.equal(trajState.overdue, true);
});

test("F-0020 A5: refuseDocAlignOverdue blocks unrelated actors with EXIT.records (7), defers in W-NNNN windows, and admits entry.doc / entry.diagram packages", () => {
  const monoCfg = {
    phase: "v1",
    configFile: "/work/loop.json",
    cadence: { docAlign: 2, docAlignGrace: 1 },
    ssot: { entries: [{ id: "mono", doc: "docs/MONO.md", diagram: "docs/architecture.drawio", monoContract: { codeGlobs: ["scripts/*.mjs"] } }] },
  };
  const plans = [1, 2, 3].map(i => ({ id: `PL-000${i}`, packages: [{ id: "p", handoff: `R-000${i}-actor` }] }));
  const handoffs = [1, 2, 3].map(i => ({ id: `R-000${i}-actor`, round: i, step: "actor", role: "actor", time: `2026-11-28T0${i}:00:00Z`, files: [] }));
  const view = "b".repeat(40);

  assert.doesNotThrow(() => refuseDocAlignOverdue({ phase: "v1" }, view, { handoffs, plans, role: "actor", pkgFiles: ["scripts/a.mjs"] }));
  assert.doesNotThrow(() => refuseDocAlignOverdue(monoCfg, view, { handoffs: handoffs.slice(0, 2), plans: plans.slice(0, 2), role: "actor", pkgFiles: ["scripts/a.mjs"] }));
  assert.doesNotThrow(() => refuseDocAlignOverdue(monoCfg, view, { handoffs, plans, role: "critic", pkgFiles: ["acceptance/a.test.mjs"] }));
  assert.doesNotThrow(() => refuseDocAlignOverdue(monoCfg, view, { handoffs, plans, activeWindow: { mode: "slack" }, role: "actor", pkgFiles: ["scripts/a.mjs"] }));
  assert.doesNotThrow(() => refuseDocAlignOverdue(monoCfg, view, { handoffs, plans, activeWindow: { mode: "converging" }, role: "actor", pkgFiles: ["scripts/a.mjs"] }));
  assert.doesNotThrow(() => refuseDocAlignOverdue(monoCfg, view, { handoffs, plans, role: "actor", pkgFiles: ["docs/MONO.md"] }));
  assert.doesNotThrow(() => refuseDocAlignOverdue(monoCfg, view, { handoffs, plans, role: "actor", pkgFiles: ["docs/*.drawio"] }));

  assert.throws(
    () => refuseDocAlignOverdue(monoCfg, view, { handoffs, plans, role: "actor", pkgFiles: ["scripts/lib/unrelated.mjs"] }),
    err => err.code === 7 && /self-loop\.mjs doc-align/.test(err.message) && /docs\/MONO\.md/.test(err.message) && /docs\/architecture\.drawio/.test(err.message),
  );
});
