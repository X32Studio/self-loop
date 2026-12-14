// D-0016, D-0060, D-0064, F-0016, design/mandatory-control-plane.md#1
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { hasConvergence, withVerifiedArchivedHistory } from "../lib/ci.mjs";
import { firstMergeBetweenFast, hasCommitFast, isAncestorFast as dagIsAncestorFast, parentsOfFast } from "../lib/dag.mjs";
import {
  DEFAULT_LEAD_PATHS, evaluateCertifiedWaveCoverage, isAncestorFast, isCleanWaveMerge,
  isExactRevertOfAttested, isLeadOnlyCommit, readProvenanceBaseline, verifyProvenance, verifyWaveGate,
} from "../lib/provenance.mjs";
import { recordsSnapshot } from "../lib/records-commit.mjs";
import { pruneAndCompactRecords } from "../lib/records-prune.mjs";
import { commitAll, git, makeHandoff, repo, runNode, scripts, skill, temp, writeFiles } from "./helpers.mjs";

const ag = (runner, model, session = null) => ({ runner, model, observedModel: model, observedModels: [model], ...(session ? { session } : {}) });
const CLAUDE = ag("paseo:claude", "claude-opus-4-6"), CLAUDE_ALT = ag("paseo:claude", "claude-haiku-4-5"), CODEX = ag("paseo:codex", "gpt-5.4");
const pad = n => String(n).padStart(4, "0");
const put = (root, rel, content) => writeFiles(root, { [rel]: content });
const commitFile = (root, rel, content, msg = rel) => { put(root, rel, content); return commitAll(root, msg); };
const vp = (fx, sha, branch, extra = {}) => verifyProvenance({ repo: fx.product, records: fx.records, sha, branch, ...extra });
const vw = (fx, sha, branch) => verifyWaveGate({ repo: fx.product, records: fx.records, sha, branch });
const cov = (fx, targetCommit, extra = {}) => evaluateCertifiedWaveCoverage({ repo: fx.product, records: fx.records, targetCommit, ...extra });
const gatesOk = (fx, sha, branch = "main") => [vp(fx, sha, branch).ok, vw(fx, sha, branch).ok];
const mergeCommit = (r, a, b, parents, msg) => git(r, "commit-tree", git(r, "merge-tree", "--write-tree", a, b).split("\n")[0].trim(), ...parents.flatMap(p => ["-p", p]), "-m", msg);

function makeFixture({ extraFiles = {}, withHooks = false, policy } = {}) {
  const product = repo({ "README.md": "# Target\n", VERSION: "0.0.1\n", "scripts/test/smoke.test.mjs": "import test from 'node:test';\ntest('ok', () => {});\n", ...extraFiles });
  if (withHooks) {
    cpSync(scripts, join(product, "scripts"), { recursive: true, filter: f => f !== join(scripts, "test") });
    cpSync(join(skill, ".githooks"), join(product, ".githooks"), { recursive: true });
    for (const h of ["pre-push", "pre-commit"]) chmodSync(join(product, ".githooks", h), 0o755);
    commitAll(product, "Install hooks");
  }
  const baseline = git(product, "rev-parse", "HEAD"), workDir = temp("prov-work-");
  git(product, "branch", "-f", "loop/v1", baseline);
  const records = repo({
    "records.json": "{}\n", "decisions/D-0060.md": "# D-0060\n\nid: D-0060\nstatus: active\n",
    "plans/PL-0001.md": "# PL-0001\n\nscope: unit\nphase: v1\n", "plans/PL-0002.md": "# PL-0002\n\nscope: unit-two\nphase: v1\n",
    "metrics/handoffs.jsonl": "", "metrics/trajectory.jsonl": "",
  });
  const baseLoop = {
    product, records, workDir, branch: "loop/v1", phase: "v1", briefs: {}, agents: { actor: CLAUDE, critic: CODEX, judge: CODEX },
    protected: ["main"], gates: { remote: "origin", require: [] }, provenanceBaseline: baseline, ...(policy !== undefined ? { judgeIndependence: policy } : {}),
  };
  commitFile(records, "loop.json", JSON.stringify(baseLoop, null, 2) + "\n", "Init records");

  const setPolicy = val => { const cur = { ...baseLoop }; if (val === undefined) delete cur.judgeIndependence; else cur.judgeIndependence = val; commitFile(records, "loop.json", JSON.stringify(cur, null, 2) + "\n", `policy ${val}`); };
  const appendTraj = (round, commit, extra = {}) => {
    const row = { round, phase: "v1", role: "judge", area: "policy", verdict: "CONVERGED", commit, suite: "1/0", ci: "success", time: "2026-11-26T00:00:00Z", ...extra };
    commitFile(records, "metrics/trajectory.jsonl", readFileSync(join(records, "metrics/trajectory.jsonl"), "utf8") + JSON.stringify(row) + "\n", `row ${round}`);
  };
  const handoffById = id => readFileSync(join(records, "metrics/handoffs.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l)).find(h => h.id === id);

  const rec = (round, role, step, base, commit, agent, { plan = "PL-0001", pkg = step, files = [], verdict = "CONVERGED", acceptance = "pass", report = null, sealed = true } = {}) => {
    const view = git(records, "rev-parse", "HEAD"), id = `R-${pad(round)}-${step}`, rPath = `rounds/${pad(round)}-${step}.md`, own = [rPath];
    const toWrite = { [rPath]: `# ${id}\n\nphase: v1\nrole: ${role}\n` };
    if (role === "judge") {
      const sp = `sealed/judge/${pad(round)}/${step}-1.md`; own.push(sp);
      toWrite[sp] = `# ${id}\n\n## Task (verbatim)\n\n\`\`\`text\nJudge\n\`\`\`\n\n## Report (verbatim)\n\nVERDICT: ${verdict}\nACCEPTANCE: ${acceptance}\n`;
    } else if (role === "critic" && report !== null) {
      const sp = `sealed/critic/${pad(round)}/${step}-1.md`, body = `# ${id}\n\n## Task (verbatim)\n\n\`\`\`text\nCritic task\n\`\`\`\n\n## Report (verbatim)\n\n${report}\n`;
      if (sealed) { own.push(sp); toWrite[sp] = body; } else toWrite[rPath] = body;
    }
    const entry = makeHandoff({
      id, time: "2026-11-24T00:00:00Z", phase: "v1", round, step, role, agent, view, features: ["F-0004"], briefs: [], task: "0".repeat(64),
      product: { base, commit }, exit: 0, audit: { violations: 0, denied: 0, flags: 0, unrecognized: 0, file: `evidence/${pad(round)}/${step}-1-audit.json` },
      record: rPath, files: own, ...(plan ? { dispatch: { plan, package: pkg, files } } : {}),
    });
    toWrite["metrics/handoffs.jsonl"] = readFileSync(join(records, "metrics/handoffs.jsonl"), "utf8") + JSON.stringify(entry) + "\n";
    writeFiles(records, toWrite); commitAll(records, `Record ${id}`);
  };
  const openWindow = ({ horizon = 3, startRound = 1 } = {}) => assert.equal(runNode("window.mjs", ["open", "--records", records, "--phase", "v1", "--start-round", String(startRound), "--horizon", String(horizon), "--goal", "Refactor", "--invariant", "Green"]).status, 0);
  return { product, records, baseline, rec, openWindow, setPolicy, appendTraj, handoffById };
}

test("DEFAULT_LEAD_PATHS, readProvenanceBaseline, and isLeadOnlyCommit handle lead paths, merges, and git replace spoofs", () => {
  assert.deepEqual([...DEFAULT_LEAD_PATHS], ["VERSION"]);
  const { product, records, baseline } = makeFixture(), other = "b".repeat(40);
  assert.deepEqual([
    readProvenanceBaseline({}), readProvenanceBaseline({ cfg: { provenanceBaseline: "not-a-sha" } }),
    readProvenanceBaseline({ records }), readProvenanceBaseline({ cfg: { provenanceBaseline: other }, records }), readProvenanceBaseline({ cfg: { provenanceBaseline: null }, records }),
  ], [null, null, baseline, other, null]);

  const docsSha = commitFile(product, "docs/guide.md", "# Guide\n"), verSha = commitFile(product, "VERSION", "0.0.2\n");
  assert.deepEqual([isLeadOnlyCommit(product, docsSha), isLeadOnlyCommit(product, docsSha, ["VERSION"]), isLeadOnlyCommit(product, verSha)], [false, false, true]);
  writeFiles(product, { "docs/note.md": "# Note\n", "scripts/x.mjs": "export const x = 1;\n" });
  const mixedSha = commitAll(product, "mixed");
  assert.equal(isLeadOnlyCommit(product, mixedSha), false);
  git(product, "replace", mixedSha, docsSha); assert.equal(isLeadOnlyCommit(product, mixedSha), false); git(product, "replace", "-d", mixedSha);

  git(product, "checkout", "-q", "--detach", baseline); const bA = commitFile(product, "docs/a.md", "a\n");
  git(product, "checkout", "-q", "--detach", baseline); const bB = commitFile(product, "docs/b.md", "b\n");
  assert.equal(isLeadOnlyCommit(product, mergeCommit(product, bA, bB, [bA, bB], "merge docs")), false);
});

test("isCleanWaveMerge validates 2/3-parent merges and rejects evil merges; isExactRevertOfAttested validates pure reverts", () => {
  const { product, baseline } = makeFixture(), branchCommit = (file, body) => { git(product, "checkout", "-q", "--detach", baseline); return commitFile(product, file, body); };
  const a = branchCommit("scripts/a.mjs", "export const a = 1;\n"), b = branchCommit("scripts/b.mjs", "export const b = 2;\n"), c = branchCommit("scripts/c.mjs", "export const c = 3;\n");
  const m2 = mergeCommit(product, a, b, [a, b], "m2"), m3 = mergeCommit(product, m2, c, [a, b, c], "m3");
  assert.deepEqual([isCleanWaveMerge(product, m2, new Set([a, b])), isCleanWaveMerge(product, m2, new Set([a])), isCleanWaveMerge(product, a, new Set([baseline, a])), isCleanWaveMerge(product, m3, new Set([a, b, c]))], [true, false, false, true]);

  git(product, "checkout", "-q", m2); put(product, "scripts/smuggled.mjs", "export const bad = 1;\n"); git(product, "add", "scripts/smuggled.mjs");
  const evil = git(product, "commit-tree", git(product, "write-tree"), "-p", a, "-p", b, "-m", "evil");
  git(product, "reset", "-q", "--hard", m2);
  assert.equal(isCleanWaveMerge(product, evil, new Set([a, b])), false);
  git(product, "replace", evil, m2); assert.equal(isCleanWaveMerge(product, evil, new Set([a, b])), false); git(product, "replace", "-d", evil);

  const fx = makeFixture(), rA = commitFile(fx.product, "scripts/a.mjs", "export const a = 1;\n", "Add a"), rB = commitFile(fx.product, "scripts/b.mjs", "export const b = 2;\n", "Add b"), attested = new Set([rA, rB]);
  git(fx.product, "revert", "--no-edit", rA); const nonTip = git(fx.product, "rev-parse", "HEAD");
  assert.deepEqual([isExactRevertOfAttested(fx.product, nonTip, attested), isExactRevertOfAttested(fx.product, nonTip, new Set([rB]))], [true, false]);
  git(fx.product, "checkout", "-q", "--detach", rB); git(fx.product, "revert", "--no-commit", rB); git(fx.product, "commit", "-qm", "undo");
  assert.equal(isExactRevertOfAttested(fx.product, git(fx.product, "rev-parse", "HEAD"), attested), true);
  git(fx.product, "checkout", "-q", "--detach", rB); git(fx.product, "revert", "--no-commit", rA);
  assert.equal(isExactRevertOfAttested(fx.product, commitFile(fx.product, "scripts/extra.mjs", "export const e = 1;\n", "impure"), attested), false);
  git(fx.product, "checkout", "-q", "--detach", rB); git(fx.product, "commit", "--allow-empty", "-qm", "noop");
  assert.equal(isExactRevertOfAttested(fx.product, git(fx.product, "rev-parse", "HEAD"), attested), false);
});

test("verifyProvenance handles baseline, disconnected history, unplanned actor, TDD critic, vendor rotation, and open windows", () => {
  const fx = makeFixture(), { product, baseline, rec, openWindow } = fx;
  const noBase = vp(fx, baseline, "loop/v1", { cfg: { provenanceBaseline: null } });
  assert.deepEqual([noBase.ok, noBase.enforced, vp(fx, baseline, "loop/v1", { cfg: { provenanceBaseline: "bad" } }).ok], [true, false, false]);
  const orphanRes = vp(fx, git(product, "commit-tree", git(product, "rev-parse", `${baseline}^{tree}`), "-m", "orphan"), "loop/v1");
  assert.equal(orphanRes.ok, false); assert.match(orphanRes.reasons.join("; "), /does not descend/);

  const unplanned = commitFile(product, "scripts/unplanned.mjs", "export const u = 1;\n");
  rec(1, "actor", "actor-u", baseline, unplanned, CLAUDE, { plan: null });
  const unpRes = vp(fx, unplanned, "loop/v1");
  assert.deepEqual([unpRes.ok, unpRes.unattested], [false, [unplanned]]);

  git(product, "checkout", "-q", "--detach", baseline);
  const cSha = commitFile(product, "acceptance/tdd.test.mjs", "import test from 'node:test';\ntest('tdd', () => {});\n");
  rec(2, "critic", "critic-tdd", baseline, cSha, CODEX);
  const aSha = commitFile(product, "scripts/tdd.mjs", "export const tdd = 1;\n");
  rec(2, "actor", "actor-tdd", cSha, aSha, CLAUDE);
  assert.deepEqual([vp(fx, aSha, "ci/R-0002-actor-tdd").ok, vp(fx, aSha, "ci/R-9999-missing").ok], [true, false]);
  rec(2, "judge", "judge", aSha, aSha, CODEX);
  assert.equal(vp(fx, aSha, "loop/v1").ok, true);

  const w2 = commitFile(product, "scripts/w2.mjs", "export const w2 = 2;\n");
  rec(3, "actor", "actor-two", aSha, w2, CODEX, { plan: "PL-0002" });
  rec(3, "critic", "critic-two", w2, w2, CLAUDE, { plan: "PL-0002" });
  rec(3, "judge", "judge-two", w2, w2, CLAUDE_ALT, { plan: "PL-0002" });
  assert.equal(vw(fx, w2, "loop/v1").ok, true);

  openWindow({ horizon: 5, startRound: 4 });
  const w3 = commitFile(product, "scripts/w3.mjs", "export const w3 = 3;\n");
  rec(4, "actor", "actor-three", w2, w3, CLAUDE, { plan: "PL-0002" });
  const deferred = vw(fx, w3, "loop/v1");
  assert.deepEqual([deferred.ok, deferred.deferredByWindow, vw(fx, w3, "main").ok], [true, "W-0001", false]);
});

test(".githooks/pre-push preserves stdin for both provenance and D-0004 version-gate checks", () => {
  const { product, records, baseline, rec } = makeFixture({ withHooks: true }), remote = temp("remote-"), store = temp("store-");
  git(remote, "init", "-q", "--bare"); git(product, "remote", "add", "origin", remote);
  git(product, "tag", "v0.0.1", baseline); git(product, "push", "-q", "origin", `${baseline}:refs/heads/loop/v1`, "refs/tags/v0.0.1");
  git(product, "config", "core.hooksPath", ".githooks");
  put(store, "products.json", JSON.stringify({ products: [{ name: "prov", records }] }) + "\n");
  const env = { ...process.env, SELF_LOOP_OWNER_STORE: store, SELF_LOOP_LOAD_DIR: temp("load-") }; delete env.NODE_TEST_CONTEXT;

  const actorSha = commitFile(product, "scripts/attested.mjs", "export const ok = 1;\n");
  rec(1, "actor", "actor-a", baseline, actorSha, CLAUDE); rec(1, "critic", "critic-a", actorSha, actorSha, CODEX); rec(1, "judge", "judge", actorSha, actorSha, CODEX);
  const push = (...refs) => spawnSync("git", ["-C", product, "push", "origin", ...refs], { encoding: "utf8", env });
  const unbumped = push(`${actorSha}:refs/heads/loop/v1`);
  assert.notEqual(unbumped.status, 0); assert.match(unbumped.stderr, /VERSION 0\.0\.1/);
  const bumped = commitFile(product, "VERSION", "0.0.2\n"); git(product, "tag", "v0.0.2", bumped);
  assert.deepEqual([push(`${bumped}:refs/heads/loop/v1`, "refs/tags/v0.0.2").status, git(remote, "rev-parse", "refs/heads/loop/v1")], [0, bumped]);
  git(product, "branch", "temp-del", bumped); git(product, "push", "-q", "--no-verify", "origin", "temp-del");
  assert.equal(push(":refs/heads/temp-del").status, 0);
});

test("evaluateCertifiedWaveCoverage authenticates historical loop.json, fails closed on corruption/mid-round switches, and walks lead-only tips", () => {
  const pro = ag("paseo:better-paseo-antigravity", "gemini-2.5-pro"), flash = ag("paseo:better-paseo-antigravity", "gemini-2.5-flash"), codexNoObs = { runner: "codex", model: "gpt-5.4", observedModel: null };
  const makeHistory = ({ corruptWave1 = null, midRoundSwitch = false } = {}) => {
    const fx = makeFixture(), w1 = commitFile(fx.product, "scripts/w1.mjs", "export const w1 = 1;\n");
    const w2 = commitFile(fx.product, "scripts/w2.mjs", "export const w2 = 2;\n"), tip = commitFile(fx.product, "VERSION", "0.0.2\n");
    fx.rec(1, "actor", "actor-a", fx.baseline, w1, pro);
    const viewBefore = git(fx.records, "rev-parse", "HEAD");
    if (corruptWave1 === "json") commitFile(fx.records, "loop.json", "{corrupt", "corrupt");
    else if (corruptWave1 === "invalid-policy") fx.setPolicy("bogus");
    else if (midRoundSwitch) fx.setPolicy("model");
    fx.rec(1, "judge", "judge-a", w1, w1, codexNoObs);
    if (midRoundSwitch) {
      const lines = readFileSync(join(fx.records, "metrics/handoffs.jsonl"), "utf8").trim().split("\n");
      const last = JSON.parse(lines.pop()); last.view = viewBefore; lines.push(JSON.stringify(last));
      commitFile(fx.records, "metrics/handoffs.jsonl", lines.join("\n") + "\n", "pre-switch view");
    }
    fx.appendTraj(1, w1); if (!midRoundSwitch) fx.setPolicy("model");
    fx.rec(2, "actor", "actor-b", w1, w2, flash, { plan: "PL-0002" }); fx.rec(2, "judge", "judge-b", w2, w2, pro, { plan: "PL-0002" }); fx.appendTraj(2, w2);
    return { ...fx, w1, w2, tip, judge2: fx.handoffById("R-0002-judge-b") };
  };

  const ok = makeHistory(), covOk = cov(ok, ok.tip, { judge: ok.judge2 });
  assert.deepEqual([covOk.ok, covOk.judgedCommit, covOk.priorConverged, covOk.actors.map(a => a.id)], [true, ok.w2, [ok.w1], ["R-0002-actor-b"]]);
  for (const mode of ["json", "invalid-policy"]) {
    const bad = makeHistory({ corruptWave1: mode }), covBad = cov(bad, bad.w2, { judge: bad.judge2 });
    assert.deepEqual([covBad.ok, covBad.priorConverged, covBad.actors.map(a => a.id)], [false, [], ["R-0001-actor-a", "R-0002-actor-b"]], mode);
  }
  const mid = makeHistory({ midRoundSwitch: true }), covMid = cov(mid, mid.w2, { judge: mid.judge2 });
  assert.deepEqual([covMid.ok, covMid.priorConverged], [false, []]);
});

test("effectiveJudgedCommit preserves attested leadPaths targets, strips unattested lead suffixes, and refuses unjudged doc waves", () => {
  const flash = ag("paseo:better-paseo-antigravity", "gemini-2.5-flash"), pro = ag("paseo:better-paseo-antigravity", "gemini-2.5-pro"), fx = makeFixture({ policy: "model" });
  const doc1 = commitFile(fx.product, "docs/guide.md", "# Guide v1\n", "doc wave 1");
  fx.rec(1, "actor", "actor-doc-a", fx.baseline, doc1, flash); fx.rec(1, "critic", "critic-doc-a", doc1, doc1, CODEX); fx.rec(1, "judge", "judge-doc-a", doc1, doc1, pro);
  const tip1 = commitFile(fx.product, "VERSION", "0.0.2\n", "tip 1"); fx.appendTraj(1, doc1, { area: "docs", tip: tip1 });
  const j1 = fx.handoffById("R-0001-judge-doc-a");
  fx.rec(1, "reviewer", "reviewer-tip", tip1, tip1, CLAUDE, { plan: null }); fx.rec(1, "critic", "critic-tip-ro", tip1, tip1, CODEX);
  const leadDoc = commitFile(fx.product, "docs/lead-note.md", "# Lead note\n", "lead doc");
  for (const target of [doc1, tip1, leadDoc]) { const r = cov(fx, target, { judge: j1 }); assert.deepEqual([r.ok, r.judgedCommit, ...gatesOk(fx, target)], [true, doc1, true, true]); }

  const criticDoc = commitFile(fx.product, "docs/spec.md", "# Spec\n", "critic doc");
  fx.rec(2, "critic", "critic-spec", leadDoc, criticDoc, CODEX, { plan: "PL-0002" });
  assert.deepEqual([cov(fx, criticDoc, { evaluateJudge: false }).judgedCommit, ...gatesOk(fx, criticDoc)], [criticDoc, false, false]);

  const doc2 = commitFile(fx.product, "docs/guide.md", "# Guide v2\n", "doc wave 2");
  fx.rec(2, "actor", "actor-doc-b", criticDoc, doc2, pro, { plan: "PL-0002" });
  const tip2 = commitFile(fx.product, "VERSION", "0.0.3\n", "tip 2"), covUnj = cov(fx, tip2, { evaluateJudge: false });
  assert.deepEqual([covUnj.judgedCommit, covUnj.priorConverged, covUnj.actors.map(a => a.id), ...gatesOk(fx, doc2), ...gatesOk(fx, tip2)], [doc2, [doc1], ["R-0002-actor-doc-b"], false, false, false, false]);

  fx.rec(2, "judge", "judge-doc-b", doc2, doc2, flash, { plan: "PL-0002" }); fx.appendTraj(2, doc2, { area: "docs", tip: tip2 });
  const cov2 = cov(fx, tip2, { judge: fx.handoffById("R-0002-judge-doc-b") });
  assert.deepEqual([cov2.ok, cov2.judgedCommit, cov2.priorConverged, cov2.actors.map(a => a.id), ...gatesOk(fx, tip2)], [true, doc2, [doc1], ["R-0002-actor-doc-b"], true, true]);
});

test("provenance.mjs and window.mjs form a strict acyclic DAG via window-state.mjs", () => {
  const importsOf = rel => [...readFileSync(join(scripts, rel), "utf8").matchAll(/(?:import|export)\s+(?:[^;{}'"\n]*|\{[^}]*\})\s+from\s+["'](\.[^"']+)["']/gm)].map(m => m[1]);
  const provImports = importsOf("lib/provenance.mjs"), winImports = importsOf("lib/window.mjs"), visited = new Set(), queue = ["lib/provenance.mjs"];
  assert.deepEqual([importsOf("lib/window-state.mjs"), importsOf("lib/dag.mjs"), isAncestorFast], [[], [], dagIsAncestorFast]);
  assert.deepEqual([provImports.includes("./dag.mjs"), provImports.includes("./window-state.mjs"), provImports.includes("./window.mjs"), winImports.includes("./window-state.mjs"), winImports.includes("./provenance.mjs")], [true, true, false, true, true]);
  while (queue.length) {
    const cur = queue.shift(); if (visited.has(cur)) continue; visited.add(cur);
    for (const spec of importsOf(cur)) { const res = join(dirname(cur), spec).replaceAll("\\", "/"); if (!res.startsWith("..")) queue.push(res); }
  }
  assert.equal(visited.has("lib/window.mjs"), false);
});

test("D-0064 T10 & T5: independent no-dispute critic and lead-patch provenance enforcement", () => {
  const flash = ag("paseo:better-paseo-antigravity", "gemini-2.5-flash", "sess-flash"), pro = ag("paseo:better-paseo-antigravity", "gemini-2.5-pro", "sess-pro"), ok = makeFixture({ policy: "model" });
  const w1 = commitFile(ok.product, "scripts/w1.mjs", "export const w1 = 1;\n");
  ok.rec(1, "actor", "actor-a", ok.baseline, w1, flash);
  ok.rec(1, "critic", "critic-a", w1, w1, pro, { report: "VERDICT: PASS\nACCEPTANCE: pass\nDISPUTES: -\nOPENED: -" });
  assert.deepEqual([vp(ok, w1, "main").ok, vw(ok, w1, "loop/v1").ok], [true, true]);
  const tip1 = commitFile(ok.product, "VERSION", "0.0.2\n"); assert.equal(vp(ok, tip1, "main").ok, true);
  const w2 = commitFile(ok.product, "scripts/w2.mjs", "export const w2 = 2;\n"); ok.rec(2, "actor", "actor-b", tip1, w2, pro, { plan: "PL-0002" });
  const w2Test = commitFile(ok.product, "acceptance/w2.test.mjs", "import test from 'node:test';\ntest('w2', () => {});\n");
  ok.rec(2, "critic", "critic-b", w2, w2Test, flash, { plan: "PL-0002", report: "VERDICT: CONVERGED\nACCEPTANCE: pass\nDISPUTES: none", sealed: false });
  const cov2 = cov(ok, w2Test, { evaluateJudge: false });
  assert.deepEqual([cov2.priorConverged, cov2.actors.map(a => a.id), ...gatesOk(ok, w2Test)], [[w1], ["R-0002-actor-b"], true, true]);
  const stale = commitFile(ok.product, "scripts/w3.mjs", "export const w3 = 3;\n"); ok.rec(3, "actor", "actor-c", w2Test, stale, flash, { plan: "PL-0002" });
  assert.equal(vp(ok, stale, "main").ok, false);

  for (const [label, policy, criticAgent, report, traj] of [
    ["same-model", "model", ag("paseo:better-paseo-antigravity", "gemini-2.5-flash", "sess-other"), "VERDICT: PASS\nACCEPTANCE: pass", null],
    ["same-vendor", "vendor", pro, "VERDICT: PASS\nACCEPTANCE: pass", null], ["shared-session", "model", ag("paseo:better-paseo-antigravity", "gemini-2.5-pro", "sess-flash"), "VERDICT: PASS\nACCEPTANCE: pass", null],
    ["disputed", "model", pro, "VERDICT: PASS\nACCEPTANCE: pass\nDISPUTES: x", null], ["opened", "model", pro, "VERDICT: PASS\nACCEPTANCE: pass\nOPENED: gate:R1-1", null],
    ["continue", "model", pro, "VERDICT: CONTINUE\nACCEPTANCE: pass", null], ["fail-acceptance", "model", pro, "VERDICT: PASS\nACCEPTANCE: fail", null],
    ["narrative-only", "model", pro, "No issues found.", null], ["trajectory-contradicted", "model", pro, "VERDICT: PASS\nACCEPTANCE: pass", "CONTINUE"],
  ]) {
    const fx = makeFixture({ policy }), a1 = commitFile(fx.product, "scripts/x.mjs", "export const x = 1;\n");
    fx.rec(1, "actor", "actor-x", fx.baseline, a1, flash); fx.rec(1, "critic", "critic-x", a1, a1, criticAgent, { report });
    if (traj) fx.appendTraj(1, a1, { verdict: traj });
    assert.equal(vp(fx, a1, "main").ok, false, label);
  }

  const lp = makeFixture(); git(lp.product, "checkout", "-q", "loop/v1"); put(lp.product, "scripts/fix.mjs", "export const fixed = true;\n");
  const runPatch = runNode("self-loop.mjs", ["patch", "--records", lp.records, "--reason", "add tiny helper", "--verify", "node -e 'process.exit(0)'", "--json"]);
  assert.equal(runPatch.status, 0, runPatch.stderr);
  const patchSha = JSON.parse(runPatch.stdout).handoff.product.commit, baseCheck = vp(lp, patchSha, undefined, { mode: "base" }), beforeConv = vp(lp, patchSha, "main");
  assert.deepEqual([baseCheck.ok, baseCheck.unattested, beforeConv.ok, beforeConv.unattested], [true, [], false, []]);
  lp.rec(1, "critic", "critic-lp", patchSha, patchSha, CODEX); lp.rec(1, "judge", "judge-lp", patchSha, patchSha, CODEX);
  assert.equal(vp(lp, patchSha, "main").ok, true);
  const badSha = commitFile(lp.product, "scripts/bad.mjs", "export const bad = 1;\n");
  commitFile(lp.records, "metrics/handoffs.jsonl", readFileSync(join(lp.records, "metrics/handoffs.jsonl"), "utf8") + JSON.stringify({
    id: "LP-0099", time: "2026-11-27T00:00:00Z", phase: "v1", role: "lead-patch", product: { base: patchSha, commit: badSha },
    files: ["scripts/bad.mjs"], reason: "tampered", verify: { command: "true", exit: 1 }, audit: { violations: 0 },
  }) + "\n", "tampered lead-patch");
  assert.equal(vp(lp, badSha, undefined, { mode: "base" }).ok, false);
});

test("F-0016 A6: isAncestorFast serves linear, merge, unrelated, refresh, replace-resistant, and unreachable queries in < 2 git calls", () => {
  const r = repo({ "a.txt": "0\n" }), c0 = git(r, "rev-parse", "HEAD"), c1 = commitFile(r, "a.txt", "1\n", "c1"), c2 = commitFile(r, "a.txt", "2\n", "c2");
  git(r, "checkout", "-q", "-b", "side-b", c0); const b1 = commitFile(r, "b.txt", "b1\n", "b1");
  git(r, "checkout", "-q", "-b", "side-c", c0); const s1 = commitFile(r, "c.txt", "s1\n", "s1");
  git(r, "checkout", "-q", "side-b"); git(r, "merge", "-q", "--no-edit", c2);
  const m2 = git(r, "rev-parse", "HEAD"), m3 = mergeCommit(r, m2, s1, [c2, b1, s1], "octo"); git(r, "branch", "-f", "octo", m3);
  const orphanTree = git(r, "rev-parse", `${c0}^{tree}`), orphanRoot = git(r, "commit-tree", orphanTree, "-m", "or");
  const orphanChild = git(r, "commit-tree", orphanTree, "-p", orphanRoot, "-m", "oc"), unreachChild = git(r, "commit-tree", orphanTree, "-p", c2, "-m", "uc");

  const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim(), binDir = temp("git-spy-"), logFile = join(binDir, "calls.log"), spy = join(binDir, "git");
  writeFileSync(spy, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(logFile)}\nexec ${JSON.stringify(realGit)} "$@"\n`); chmodSync(spy, 0o755);
  const origPath = process.env.PATH; process.env.PATH = `${binDir}${delimiter}${origPath}`;
  try {
    const nodes = [c0, c1, c2, b1, s1, m2, m3], expected = [
      [c0, c2, true], [c1, c2, true], [c2, c0, false], [c1, c1, true], [c0, m2, true], [c2, m2, true], [b1, m2, true], [s1, m2, false],
      [b1, c2, false], [c2, b1, false], [s1, b1, false], [c0, m3, true], [c1, m3, true], [c2, m3, true], [b1, m3, true], [s1, m3, true], [m2, m3, false],
    ];
    for (let round = 0; round < 3; round++) { for (const [anc, desc, want] of expected) assert.equal(isAncestorFast(r, anc, desc), want); for (const n of nodes) assert.equal(isAncestorFast(r, n, n), true); }
    const calls = existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean) : [];
    assert.ok(calls.length < 2 && calls.every(l => !l.includes("merge-base")), calls.join(" | "));
  } finally { process.env.PATH = origPath; }

  for (const [anc, desc, want] of [
    [orphanRoot, orphanChild, true], [orphanChild, orphanRoot, false], [c0, orphanRoot, false], [orphanRoot, m3, false],
    [c0, unreachChild, true], [c2, unreachChild, true], [b1, unreachChild, false], ["f".repeat(40), "f".repeat(40), false], ["", c2, false],
  ]) assert.equal(isAncestorFast(r, anc, desc), want);

  git(r, "checkout", "-q", "--detach", m2); const cNew = commitFile(r, "fresh.txt", "fresh\n", "fresh");
  assert.deepEqual([isAncestorFast(r, c0, cNew), isAncestorFast(r, b1, cNew), isAncestorFast(r, s1, cNew)], [true, true, false]);
  git(r, "replace", cNew, s1);
  try { assert.deepEqual([isAncestorFast(r, b1, cNew), isAncestorFast(r, s1, cNew)], [true, false]); } finally { git(r, "replace", "-d", cNew); }

  const unreachMerge = git(r, "commit-tree", orphanTree, "-p", c2, "-p", b1, "-m", "um");
  assert.deepEqual([hasCommitFast(r, c2), hasCommitFast(r, unreachChild), hasCommitFast(r, "f".repeat(40))], [c2, unreachChild, null]);
  assert.deepEqual([parentsOfFast(r, c0), parentsOfFast(r, c2), parentsOfFast(r, m3), parentsOfFast(r, unreachChild)], [[], [c1], [c2, b1, s1], [c2]]);
  const fm = (a, b) => firstMergeBetweenFast(r, a, b);
  assert.deepEqual([fm(c0, c2), fm(c0, m2), fm(c0, cNew), fm(m2, cNew), fm(c2, c0), fm(c0, unreachMerge)], [null, m2, m2, null, null, unreachMerge]);
});

test("F-0021 R63-3: provenance, waveGate, and hasConvergence resolve archived rounds and plans via verified tombstones and fail closed on tamper", () => {
  const flash = ag("paseo:better-paseo-antigravity", "gemini-2.5-flash", "s-flash"), pro = ag("paseo:better-paseo-antigravity", "gemini-2.5-pro", "s-pro");
  const fx = makeFixture({ policy: "model" }), loopCfg = JSON.parse(readFileSync(join(fx.records, "loop.json"), "utf8"));
  commitFile(fx.records, "loop.json", JSON.stringify({ ...loopCfg, ssot: { retainedDesigns: [] } }, null, 2) + "\n", "enable archiveHistory");
  const waves = [];
  let prev = fx.baseline;
  for (let round = 1; round <= 7; round++) {
    const planId = `PL-${pad(round)}`;
    if (round > 1) commitFile(fx.records, `plans/${planId}.md`, `# ${planId}\n\nscope: unit\nphase: v1\nsupersedes: PL-${pad(round - 1)}\n`, planId);
    const sha = commitFile(fx.product, `scripts/w${round}.mjs`, `export const w${round} = ${round};\n`, `wave ${round}`);
    fx.rec(round, "actor", "actor", prev, sha, flash, { plan: planId });
    if (round === 2) {
      fx.rec(round, "critic", "critic", sha, sha, pro, { plan: planId, report: "VERDICT: PASS\nACCEPTANCE: pass\nDISPUTES: -\nOPENED: -", sealed: false });
    } else {
      fx.rec(round, "critic", "critic", sha, sha, CODEX, { plan: planId });
      fx.rec(round, "judge", "judge", sha, sha, pro, { plan: planId });
      fx.appendTraj(round, sha);
    }
    waves.push(sha);
    prev = sha;
  }
  const [w1, w2] = waves, tip7 = waves.at(-1);
  assert.deepEqual([...gatesOk(fx, tip7), hasConvergence(fx.product, fx.records, w1), hasConvergence(fx.product, fx.records, w2)], [true, true, true, true]);

  const pruned = pruneAndCompactRecords(fx.records, { retainRounds: 3, apply: true });
  assert.equal(pruned.tombstonePath, "prune/PR-0001.md");
  for (const archived of ["rounds/0001-actor.md", "rounds/0001-judge.md", "rounds/0002-critic.md", "plans/PL-0001.md", "plans/PL-0002.md"])
    assert.equal(existsSync(join(fx.records, archived)), false, archived);
  assert.deepEqual(
    [vp(fx, tip7, "main").ok, vp(fx, tip7, "main").unattested, vw(fx, tip7, "main").ok, hasConvergence(fx.product, fx.records, w1), hasConvergence(fx.product, fx.records, w2), hasConvergence(fx.product, fx.records, tip7)],
    [true, [], true, true, true, true],
  );

  const goodPr = readFileSync(join(fx.records, "prune/PR-0001.md"), "utf8");
  const badTree = goodPr.replace(/(\| `rounds` \| prune-tree \| `)[0-9a-f]{40}(`)/, `$1${"0".repeat(40)}$2`);
  assert.notEqual(badTree, goodPr);
  commitFile(fx.records, "prune/PR-0001.md", badTree, "tamper treeSha");
  assert.deepEqual([vp(fx, tip7, "main").ok, vw(fx, w1, "main").ok, vw(fx, w2, "main").ok, hasConvergence(fx.product, fx.records, w1), hasConvergence(fx.product, fx.records, w2)], [false, false, false, false, false]);

  const orphanTree = git(fx.records, "rev-parse", "HEAD^{tree}");
  const orphanCommit = git(fx.records, "commit-tree", orphanTree, "-m", "orphan");
  const badOrigin = goodPr.replace(/(\| `rounds` \| prune-tree \| `[0-9a-f]{40}` \| `\d+` \| `)[0-9a-f]{40}(`)/, `$1${orphanCommit}$2`);
  commitFile(fx.records, "prune/PR-0001.md", badOrigin, "tamper originCommit");
  assert.deepEqual([vp(fx, tip7, "main").ok, vw(fx, w1, "main").ok, hasConvergence(fx.product, fx.records, w1)], [false, false, false]);

  commitFile(fx.records, "prune/PR-0001.md", goodPr, "restore valid tombstone");
  assert.deepEqual([...gatesOk(fx, tip7), vw(fx, w1, "main").ok, vw(fx, w2, "main").ok, hasConvergence(fx.product, fx.records, w2)], [true, true, true, true, true]);

  commitFile(fx.records, "plans/PL-0008.md", "# PL-0008\n\nscope: unit\nphase: v1\nsupersedes: PL-0007\n", "PL-0008");
  const singlePr = pruneAndCompactRecords(fx.records, { retainRounds: 3, apply: true });
  assert.equal(singlePr.tombstonePath, "prune/PR-0002.md");
  assert.equal(existsSync(join(fx.records, "plans/PL-0007.md")), false);
  assert.equal(vp(fx, tip7, "main").ok, true);
  const pr2 = readFileSync(join(fx.records, "prune/PR-0002.md"), "utf8");
  const badPr2 = pr2.replace(/(\| `plans\/PL-0007\.md` \| archive-history \| `)[0-9a-f]{64}(`)/, `$1${"f".repeat(64)}$2`);
  assert.notEqual(badPr2, pr2);
  commitFile(fx.records, "prune/PR-0002.md", badPr2, "tamper archive-history sha256");
  assert.equal(vp(fx, tip7, "main").ok, false);

  commitFile(fx.records, "prune/PR-0002.md", pr2, "restore PR-0002");
  assert.equal(vp(fx, tip7, "main").ok, true);
  git(fx.records, "rm", "-q", "prune/PR-0001.md");
  git(fx.records, "commit", "-qm", "drop PR-0001");
  assert.deepEqual([vp(fx, tip7, "main").ok, vw(fx, w1, "main").ok, hasConvergence(fx.product, fx.records, w1)], [false, false, false]);
});

test("F-0021 R64-3: evaluateCertifiedWaveCoverage wraps explicit live-only files through withVerifiedArchivedHistory and agrees with verifyProvenance", () => {
  const fx = makeFixture(), loopCfg = JSON.parse(readFileSync(join(fx.records, "loop.json"), "utf8"));
  put(fx.records, "blueprint/F-0002.md", "# F-0002\n\nid: F-0002\nphase: v1\nrequirements: P-0001\n");
  put(fx.records, "metrics/blueprint.jsonl", JSON.stringify({ feature: "F-0002", phase: "v1", status: "building", time: "2026-11-24T00:00:00Z", by: "lead", note: "open", evidence: {} }) + "\n");
  commitFile(fx.records, "loop.json", JSON.stringify({ ...loopCfg, ssot: { retainedDesigns: [] } }, null, 2) + "\n", "enable archiveHistory");
  const w1 = commitFile(fx.product, "scripts/p1.mjs", "export const p1 = 1;\n", "p1");
  fx.rec(2, "actor", "actor", fx.baseline, w1, CLAUDE, { plan: "PL-0001" });
  const hLines = readFileSync(join(fx.records, "metrics/handoffs.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  hLines.at(-1).features = ["F-0002"];
  commitFile(fx.records, "metrics/handoffs.jsonl", hLines.map(h => JSON.stringify(h)).join("\n") + "\n", "tag F-0002");
  fx.rec(2, "critic", "critic", w1, w1, CODEX, { plan: "PL-0001" });
  fx.rec(2, "judge", "judge", w1, w1, CODEX, { plan: "PL-0001" });
  fx.appendTraj(2, w1);
  for (let round = 3; round <= 6; round++) fx.rec(round, "reviewer", "reviewer", w1, w1, CLAUDE, { plan: null });
  const w7 = commitFile(fx.product, "scripts/p7.mjs", "export const p7 = 7;\n", "p7");
  fx.rec(7, "actor", "actor", w1, w7, CODEX, { plan: "PL-0002" });
  fx.rec(7, "critic", "critic", w7, w7, CLAUDE, { plan: "PL-0002" });
  fx.rec(7, "judge", "judge", w7, w7, CLAUDE, { plan: "PL-0002" });
  fx.appendTraj(7, w7);
  const j7 = fx.handoffById("R-0007-judge");
  const pruned = pruneAndCompactRecords(fx.records, { retainRounds: 2, apply: true });
  assert.equal(pruned.tombstonePath, "prune/PR-0001.md");
  assert.deepEqual([existsSync(join(fx.records, "rounds/0002-actor.md")), existsSync(join(fx.records, "rounds/0002-judge.md"))], [true, false]);

  const liveSnap = recordsSnapshot(fx.records, "HEAD");
  const hA = withVerifiedArchivedHistory(fx.records, liveSnap), hB = withVerifiedArchivedHistory(fx.records, liveSnap);
  assert.equal(hA, hB);
  const explicit = cov(fx, w7, { revision: "HEAD", files: new Set(liveSnap.files.keys()), read: liveSnap.read, judge: j7 });
  assert.deepEqual([vp(fx, w7, "main").ok, explicit.ok, explicit.actors.map(a => a.id)], [true, true, ["R-0007-actor"]]);

  const goodPr = readFileSync(join(fx.records, "prune/PR-0001.md"), "utf8");
  commitFile(fx.records, "prune/PR-0001.md", goodPr.replace(/(\| `rounds` \| prune-tree \| `)[0-9a-f]{40}(`)/, `$1${"0".repeat(40)}$2`), "tamper PR-0001");
  const badSnap = recordsSnapshot(fx.records, "HEAD");
  const badExplicit = cov(fx, w7, { revision: "HEAD", files: new Set(badSnap.files.keys()), read: badSnap.read, judge: j7 });
  assert.deepEqual([vp(fx, w7, "main").ok, badExplicit.ok], [false, false]);
});

test("F-0027 active cut preserves exact historical documentation and refuses new uses, including caller-filtered wave lists", () => {
  const w = makeFixture(), { product, records, baseline } = w;
  const docs = commitFile(product, "docs/history.md", "# History\n");
  git(product, "branch", "-f", "loop/v1", docs);
  const result = runNode("records-check.mjs", ["--repo", records, "--activate-authority", "--write"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(vp(w, docs, "main").ok, true);
  const cfg = { provenanceBaseline: null, leadPaths: ["docs/"] };
  const tip = commitFile(product, "VERSION", "0.0.2\n");
  assert.equal(vp(w, tip, "main", { cfg }).ok, true);
  const bad = commitFile(product, "docs/history.md", "# Altered\n");
  assert.equal(vp(w, bad, "main", { cfg }).ok, false);
  const old = recordsSnapshot(records);
  w.rec(1, "actor", "actor-doc", tip, bad, CLAUDE);
  w.rec(1, "judge", "judge", bad, bad, CODEX);
  w.appendTraj(1, bad);
  const ruling = w.handoffById("R-0001-judge");
  const fake = { cfg, snap: old, actors: [], allHandoffs: [ruling], judge: ruling, requireActor: false };
  assert.match(cov(w, bad, fake).problem, /landing-proof/);
  assert.equal(hasConvergence(product, records, bad, cfg), false);
  assert.equal(vw(w, bad, "main").ok, false);
  assert.equal(vp(w, bad, undefined, { mode: "base", cfg }).ok, false);
  assert.equal(vp(w, docs).ok, true);
  const loop = JSON.parse(old.read("loop.json"));
  delete loop.authorityCut;
  commitFile(records, "loop.json", JSON.stringify(loop));
  assert.match(vp(w, baseline, "main").reasons.join(), /authorityCut/);
});

test("F-0027 a historical plan retains its cut bytes and a new writer cannot borrow a baseline commit", () => {
  const w = makeFixture();
  const actor = commitFile(w.product, "scripts/x.mjs", "export const x = 1;\n");
  w.rec(1, "actor", "actor", w.baseline, actor, CLAUDE);
  w.rec(1, "critic", "critic", actor, actor, CODEX);
  w.rec(1, "judge", "judge", actor, actor, CODEX);
  git(w.product, "branch", "-f", "loop/v1", actor);
  const activation = runNode("records-check.mjs", ["--repo", w.records, "--activate-authority", "--write"]);
  assert.equal(activation.status, 0, activation.stderr);
  assert.equal(vp(w, actor).ok, true);
  commitFile(w.records, "plans/PL-0001.md", "# edited\n");
  assert.match(vp(w, actor).reasons.join(), /PL-0001/);
  w.rec(2, "actor", "actor", w.baseline, w.baseline, CLAUDE);
  assert.match(vp(w, w.baseline).reasons.join(), /landing-proof/);
});

test("F-0027 a code ruling cannot substitute for a post-patch critic, even on a VERSION change", () => {
  const w = makeFixture();
  git(w.product, "checkout", "-q", "loop/v1");
  w.rec(1, "critic", "critic-before", w.baseline, w.baseline, CODEX);
  put(w.product, "VERSION", "0.0.2\n");
  const result = runNode("lead-patch.mjs", ["--records", w.records, "--files", "VERSION", "--verify", "true", "--reason", "bump"]);
  assert.equal(result.status, 0, result.stderr);
  const patch = git(w.product, "rev-parse", "HEAD");
  w.rec(2, "judge", "judge", patch, patch, CLAUDE);
  w.appendTraj(2, patch);
  const judge = w.handoffById("R-0002-judge");
  assert.equal(vp(w, patch, null, { mode: "base" }).ok, true);
  assert.deepEqual([...gatesOk(w, patch), hasConvergence(w.product, w.records, patch)], [false, false, false]);
  assert.match(cov(w, patch, { judge, allHandoffs: [], critics: [] }).problem, /LP-0001/);
  const later = { phase: "v2", evaluateJudge: false };
  assert.match(cov(w, patch, later).problem, /LP-0001/);
  w.rec(3, "critic", "critic-after", patch, patch, CODEX);
  assert.deepEqual([...gatesOk(w, patch), hasConvergence(w.product, w.records, patch)], [true, true, true]);
  const next = commitFile(w.product, "VERSION", "0.0.3\n");
  assert.equal(vp(w, next, "main").ok, true);
  const replay = cov(w, next, later);
  assert.equal(replay.problem, null);
  assert.equal(replay.patchWave, false);
  assert.deepEqual(replay.priorConverged, []);
  assert.deepEqual(vp(w, next, "main", { cfg: { phase: "v2" } }).waveGate.missing, ["critic", "judge"]);
  const log = "metrics/handoffs.jsonl";
  commitFile(w.records, log, recordsSnapshot(w.records).read(log).replace('"files":["VERSION"]', '"files":["README.md"]'));
  assert.match(vp(w, patch, "main").reasons.join(), /actual paths/);
});
