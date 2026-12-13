// F-0012, F-0021
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { snapshot } from "../lib/plan.mjs";
import { loadForecastHistory, projectPlanTime } from "../lib/plan-time.mjs";
import { canonical, evaluateTimeEvidence, parseExactJSON, selectFragment, versionOnly } from "../lib/plan-time-evidence.mjs";
import { commitAll, git, initGitRepo, makeHandoff, sha256, writeFiles } from "./helpers.mjs";

test("exact JSON rejects duplicate decoded keys, nonfinite numbers and invalid Unicode", () => {
  for (const bytes of ['{"a":1,"\\u0061":2}', '{"nested":{"x":1,"x":2}}', "1e400", '"\\ud800"', "[1,]", '{"x":1} trailing', Buffer.from([0x22, 0xff, 0x22])]) {
    assert.throws(() => parseExactJSON(bytes));
  }
  assert.equal(canonical(parseExactJSON('{"z":-0,"a":[1e-7,1e+30,"😀"]}')), '{"a":[1e-7,1e+30,"😀"],"z":0}');
  assert.equal(canonical(parseExactJSON('{"__proto__":{"safe":true}}')), '{"__proto__":{"safe":true}}');
});

test("selectors resolve exact pointers and unique headings without fenced decoys", () => {
  assert.equal(selectFragment('{"a/b":{"~x":["ok"]}}', "/a~1b/~0x/0"), "ok");
  for (const [doc, sel] of [['{"x":[1]}', "/x/00"], ['{"x":1}', "/missing"], ['{"x":1}', "/~2x"], ["# Scope\na\n# Scope\nb", "# Scope"]]) {
    assert.throws(() => selectFragment(doc, sel));
  }
  assert.equal(selectFragment("# Scope\na\n## Nested\nb\n# Next\nc", "# Scope"), "a\n## Nested\nb");
  assert.equal(selectFragment("```\n# Scope\ndecoy\n```\n# Scope\nreal", "# Scope"), "real");
});

function fixture(t) {
  const repo = initGitRepo({ "docs/baseline.md": "synthetic", "owner/answers.jsonl": "" }, { prefix: "plan-evidence-synthetic-", t });
  const put = (path, bytes) => writeFiles(repo, { [path]: bytes });
  const commit = () => commitAll(repo, "synthetic archival cut");
  const ref = (path, commitSha = git(repo, "rev-parse", "HEAD")) => ({
    repository: repo, commit: commitSha, path, sha256: sha256(execFileSync("git", ["-C", repo, "show", `${commitSha}:${path}`])),
  });
  return { repo, git: (...a) => git(repo, ...a), put, commit, ref };
}

test("query ignores working-tree evidence, replacement objects, and tracks full history deletion/modification", t => {
  const f = fixture(t), q0 = f.git("rev-parse", "HEAD");
  const b = JSON.stringify({ schema: "plan-time-binding/v1", type: "release", rootRef: { path: "plans/PL-0001.md" }, claim: {} });
  const path = `evidence/0012/time-binding/TB-${sha256(b)}.json`;
  f.put(path, b); const before = f.commit();
  const r0 = evaluateTimeEvidence({ stateAtQ: { records: f.repo, revision: q0 }, plan: { time: { rootPlan: "PL-0001" } }, bindings: [{ trusted: true }] });
  assert.deepEqual([r0.releases.length, r0.findings], [0, []]);
  assert.match(evaluateTimeEvidence({ stateAtQ: { records: f.repo, revision: "HEAD" } }).findings.join(" "), /pinned/);

  f.git("replace", q0, before);
  const repl = evaluateTimeEvidence({ stateAtQ: { records: f.repo, revision: q0 }, plan: { time: { rootPlan: "PL-0001" } } });
  assert.deepEqual([repl.releases, repl.findings], [[], []]);
  f.git("replace", "-d", q0);

  f.put(path, `${b} `); f.commit(); f.git("rm", path); const q = f.commit();
  const result = evaluateTimeEvidence({ stateAtQ: { records: f.repo, revision: q }, plan: { time: { rootPlan: "PL-0001" } } });
  assert.match(result.findings.join("\n"), /modified binding/); assert.match(result.findings.join("\n"), /deleted binding/);
  assert.equal(result.releases[0].availableAt, null);
  const old = evaluateTimeEvidence({ stateAtQ: { records: f.repo, revision: before }, plan: { time: { rootPlan: "PL-0001" } } });
  assert.doesNotMatch(old.findings.join("\n"), /modified|deleted/);
});

test("VERSION receipt equivalence uses original single-parent ancestry and final exact VERSION diff", t => {
  const f = fixture(t); f.put("VERSION", "1\n"); const base = f.commit();
  f.put("VERSION", "2\n"); const tip = f.commit();
  assert.deepEqual([versionOnly(f.repo, base, tip), versionOnly(f.repo, tip, base)], [true, false]);
  f.put("docs/change.md", "code changed"); const changed = f.commit();
  assert.equal(versionOnly(f.repo, base, changed), false);
  f.git("rm", "docs/change.md"); const restored = f.commit();
  assert.equal(versionOnly(f.repo, base, restored), true);
  f.put("VERSION", "1\n"); const sameTree = f.commit();
  assert.equal(versionOnly(f.repo, base, sameTree), false);
});

const mkPkg = (id, role, handoff, needs, extra = {}) => ({
  id, needs, goal: "usable", interface: "report", acceptance: "works", handoff, role, authority: ["D-0001"], files: [], ...extra,
});

function scopeFixture(t, change = () => {}, sourceRole = null) {
  const f = fixture(t);
  writeFiles(f.repo, { "docs/criteria.md": "# Minimum\nReport works.\n", "decisions/D-0001.md": "# Optional\nby: owner\npolish optional\n", "loop.json": { gates: { require: [] } } });
  const authority = f.commit(), criteriaRef = f.ref("docs/criteria.md", authority), optionalRef = f.ref("decisions/D-0001.md", authority), policyRef = f.ref("loop.json", authority);
  const plan = {
    id: "PL-0001", scope: "synthetic", phase: "test",
    packages: [
      mkPkg("core", "actor", "R-0001-actor", [], { files: ["src/core.mjs"] }),
      mkPkg("restart", "actor", "R-0002-actor", ["core"], { files: ["src/restart.mjs"] }),
      mkPkg("polish", "actor", "R-0003-actor", [], { files: ["src/polish.mjs"] }),
      mkPkg("cr", "critic", "R-0001-critic-cr", ["core", "restart", "polish"], { reviews: ["core", "restart", "polish"], files: ["test/cr.test.mjs"] }),
      mkPkg("j", "judge", "R-0001-judge", ["cr"]),
    ],
    time: { schema: "plan-time/v2", rootPlan: "PL-0001", baseline: { minimum: { criteriaRefs: [criteriaRef] }, promises: [] } },
  };
  f.put("plans/PL-0001.md", plan); const basedOn = f.commit(), planRef = f.ref("plans/PL-0001.md", basedOn);
  const claim = {
    criteria: [{ ref: criteriaRef, selector: "# Minimum", purpose: "minimum", promiseId: null, packages: ["restart"] }],
    releasePackages: ["restart"], deferred: [{ package: "polish", authorityRef: optionalRef, selector: "# Optional", reason: "preauthorized optional" }], gatePolicyRefs: [policyRef],
  };
  change(claim);
  const b = { schema: "plan-time-binding/v1", type: "scope", rootRef: planRef, planRef, basedOn, claim, supersedes: [] };
  if (sourceRole) {
    const native = sourceRole.startsWith("native-"), role = native ? sourceRole.slice(7) : sourceRole;
    f.put("evidence/0012/source.json", { author: "synthetic-independent", role, requestId: "synthetic-request", claim });
    if (native) {
      const record = `rounds/0012-${role}.md`; f.put(record, "Synthetic public native report.");
      f.put("metrics/handoffs.jsonl", JSON.stringify(makeHandoff({ id: `R-0012-${role}`, round: 12, role, step: role, phase: "test", agent: { runner: "synthetic" }, view: basedOn, task: "a".repeat(64), record, files: ["evidence/0012/source.json", record] })) + "\n");
    }
    const sourceCut = f.commit();
    b.sourceRef = f.ref("evidence/0012/source.json", sourceCut); b.authorizationRef = optionalRef;
    b.provenanceRefs = [f.ref(native ? "metrics/handoffs.jsonl" : "evidence/0012/source.json", sourceCut)];
  }
  const bytes = JSON.stringify(b); f.put(`evidence/0012/time-binding/TB-${sha256(bytes)}.json`, bytes);
  return evaluateTimeEvidence({ stateAtQ: { records: f.repo, revision: f.commit() }, plan });
}

test("scope validates closure, optional tokens, and refuses unauthorized or native-unauthenticated sources", t => {
  assert.doesNotMatch(scopeFixture(t).findings.join("\n"), /criterion|deferral|dependency|optional/);
  const invalid = scopeFixture(t, c => { c.releasePackages = ["core"]; c.deferred = [{ ...c.deferred[0], package: "restart" }]; });
  assert.match(invalid.findings.join("\n"), /criterion.*not covered/); assert.equal(invalid.releaseEvidence.length, 0);
  const opt = scopeFixture(t, c => { c.deferred[0].package = "core"; c.criteria[0].packages = ["polish"]; c.releasePackages = ["polish"]; });
  assert.match(opt.findings.join("\n"), /optional package.*absent/);
  assert.match(scopeFixture(t, c => { c.criteria[0].selector = "# Missing"; }).findings.join("\n"), /ambiguous heading|missing.*heading/);
  for (const [role, re] of [["actor", /exact selector|source identity/], ["reviewer", /missing exact selector/], ["native-judge", /missing exact selector/], ["native-actor", /missing exact selector|invalid native assignment/]]) {
    const r = scopeFixture(t, () => {}, role);
    assert.match(r.findings.join("\n"), re, role); assert.deepEqual(r.releaseEvidence, [], role);
  }
});

function positiveEvidence(t, {
  mode = "external", at = "2026-11-22T11:50:00Z", event = true, mutate = () => {}, regression = false,
  conflict = false, forecast = null, patchPlan = () => {}, patchScope = () => {}, beforePlan = () => {},
  requireChecks = ["actions/linux"], candidateDest = { host: "github.com", repository: "synthetic/product" }, ciReceipt = null,
} = {}) {
  const f = fixture(t), product = fixture(t);
  product.put("artifact.txt", "usable artifact");
  const sha = product.commit(), tree = product.git("rev-parse", `${sha}^{tree}`);
  const authTokens = [];
  for (const type of ["scope", "release", "event"]) {
    const kind = type === "scope" ? "scope-assess" : type === "release" ? "release-assess" : "event-attest";
    for (let i = 0; i < 4; i++) authTokens.push(`observer judge req-${type}-${i} R-${String(12 + i).padStart(4, "0")}-judge-${type} ${sha256(`task-${type}-${i}`)} ${kind}`);
  }
  const log = "# tests 2\n# pass 2\n# fail 0\n# cancelled 0\n";
  writeFiles(f.repo, {
    "decisions/D-0001.md": `# Authorization\nby: owner\n${authTokens.join("\n")}\n# Optional\npolish optional\n`,
    "docs/criteria.md": "# Minimum\nA usable report\n", "evidence/0012/artifact.txt": "usable artifact",
    "loop.json": { gates: { require: requireChecks, suite: "node --test synthetic.mjs" } },
    "evidence/0012/suite.log": log,
    "evidence/0012/suite.json": { repository: product.repo, sha, tree, command: "node --test synthetic.mjs", green: true, exit: 0, summary: { tests: 2, fail: 0, cancelled: 0 }, log: { sha256: sha256(log), bytes: Buffer.byteLength(log) } },
    "evidence/0012/ci.json": ciReceipt ? { ...ciReceipt, sha } : { host: "github.com", repository: "synthetic/product", sha, ci: "success", ok: true, missing: [], conclusions: { "actions/linux": "success" } },
  });
  const initial = f.commit(), authority = f.ref("decisions/D-0001.md", initial), criterion = f.ref("docs/criteria.md", initial), policy = f.ref("loop.json", initial), artifact = f.ref("evidence/0012/artifact.txt", initial);
  const plan = {
    id: "PL-0001", scope: "synthetic", phase: "test", packages: [mkPkg("core", "actor", "R-0001-actor", [], { files: ["src/core.mjs"] })],
    time: { schema: "plan-time/v2", rootPlan: "PL-0001", baseline: { minimum: { outcome: "usable report", criteriaRefs: [criterion] }, promises: [] } },
  };
  if (forecast) {
    Object.assign(plan.time.baseline, { previousRoot: null, startedAt: "2026-11-22T09:00:00Z", startRefs: [authority], deadline: { at: "2026-11-22T14:00:00Z", authorityRefs: [authority] }, minimum: { ...plan.time.baseline.minimum, authorityRefs: [authority] } });
    plan.packages.push(...["restart", "polish"].map(id => mkPkg(id, "actor", `R-0002-actor-${id}`, id === "restart" ? ["core"] : [], { files: [`src/${id}.mjs`] })));
  }
  const actorIds = plan.packages.map(p => p.id);
  plan.packages.push(mkPkg("cr", "critic", "R-0001-critic-cr", actorIds, { reviews: actorIds, files: ["test/cr.test.mjs"] }), mkPkg("j", "judge", "R-0001-judge", ["cr"]));
  beforePlan(f);
  patchPlan(plan);
  f.put("plans/PL-0001.md", plan);
  const basedOn = f.commit(), planRef = f.ref("plans/PL-0001.md", basedOn), counts = { scope: 0, release: 0, event: 0 }, ledgerRows = [];
  function bind(type, claim, supersedes = []) {
    const i = counts[type]++, dir = `evidence/0012/archive-${type}-${i}`;
    const b = { schema: "plan-time-binding/v1", type, rootRef: planRef, planRef, basedOn, claim, authorizationRef: authority, authorizationSelector: "# Authorization", supersedes };
    const digest = sha256(canonical({ type, rootRef: planRef, planRef, basedOn, claim }));
    const source = { author: "observer", role: "judge", requestId: `req-${type}-${i}`, endorsesClaim: digest };
    f.put(`${dir}/source.json`, source);
    if (mode === "native") {
      const record = `rounds/${String(12 + i).padStart(4, "0")}-judge-${type}.md`;
      f.put(record, `Synthetic public report endorses ${digest}`);
      ledgerRows.push(makeHandoff({
        id: `R-${String(12 + i).padStart(4, "0")}-judge-${type}`, round: 12 + i, role: "judge", step: `judge-${type}`,
        phase: "test", agent: { runner: "synthetic" }, view: basedOn, task: sha256(`task-${type}-${i}`),
        record, files: [`${dir}/source.json`, record],
      }));
      f.put("metrics/handoffs.jsonl", ledgerRows.map(x => JSON.stringify(x)).join("\n") + "\n");
    } else {
      const platform = JSON.stringify({ taskId: source.requestId, childThreadId: source.author, childRunId: `run-${type}-${i}`, latestTerminalRunId: `run-${type}-${i}`, status: "completed", latestTerminalStatus: "completed", hasPendingChildRuns: false });
      f.put(`${dir}/platform.json`, platform);
      f.put(`${dir}/archive-hashes.json`, { "source.json": sha256(JSON.stringify(source)), "platform.json": sha256(platform) });
    }
    const sourceCut = f.commit();
    b.sourceRef = f.ref(`${dir}/source.json`, sourceCut);
    b.provenanceRefs = mode === "native" ? [f.ref("metrics/handoffs.jsonl", sourceCut)] : [f.ref(`${dir}/platform.json`, sourceCut), f.ref(`${dir}/archive-hashes.json`, sourceCut)];
    mutate(type, b, f);
    const bytes = JSON.stringify(b), path = `evidence/0012/time-binding/TB-${sha256(bytes)}.json`;
    f.put(path, bytes);
    return f.ref(path, f.commit());
  }
  const sc = { criteria: [{ ref: criterion, selector: "# Minimum", purpose: "minimum", promiseId: null, packages: ["core"] }], releasePackages: ["core"], deferred: [], gatePolicyRefs: [policy] };
  let forecastPath;
  if (forecast) {
    sc.criteria[0].packages = ["restart"]; sc.releasePackages = forecast.approved ?? ["restart"];
    sc.deferred = [{ package: "polish", authorityRef: authority, selector: "# Optional", reason: "optional" }];
    const asOf = "2026-11-22T10:00:00Z", est = (lowSeconds, highSeconds) => ({ asOf, remaining: { lowSeconds, highSeconds }, availableAfter: { lowSeconds: 0, highSeconds: 0 }, basisRefs: [authority], assumptions: [], unknowns: [] });
    const o = {
      schema: "plan-forecast/v1", rootRef: planRef, planRef, parents: [], promisesAdded: [],
      outlook: {
        asOf, basedOn: forecast.wrongCut ? initial : basedOn, observation: { observedAt: asOf, recordedAt: asOf, evidenceRefs: [authority] }, inputs: [authority],
        releasePackages: forecast.packages, reserve: { remaining: { lowSeconds: 0, highSeconds: 0 }, covers: [], basisRefs: [authority], assumptions: [] },
        checkpointAt: "2026-11-22T14:00:00Z", change: { reason: "synthetic forecast", authorityRefs: [authority], deferredPackages: forecast.deferred ?? [] }, outcome: { state: "active", evidenceRefs: [], deliveredAt: null },
      },
      estimates: { core: est(1800, 2400), restart: est(1800, 2400), polish: est(60, 120) },
    };
    const bytes = JSON.stringify(o); forecastPath = `forecasts/FO-${sha256(bytes)}.json`; f.put(forecastPath, bytes); f.commit();
  }
  patchScope(sc);
  const scope = bind("scope", sc);
  const rc = {
    scopeRef: scope, candidate: { repository: product.repo, sha, tree, destination: candidateDest }, recipient: "owner", channel: "public",
    gateRefs: [{ kind: "ci", ref: f.ref("evidence/0012/ci.json", initial) }, { kind: "suite", ref: f.ref("evidence/0012/suite.json", initial) }],
    criteriaResults: [{ criterion: { ref: criterion, selector: "# Minimum" }, evidenceRefs: [artifact], availability: { artifactSha256: artifact.sha256, recipient: "owner", channel: "public", usable: true }, result: "pass" }],
  };
  const release = bind("release", rc);
  if (event) bind("event", { event: "release-available", subjectRef: release, at, basisRefs: [release] });
  const beforeRegression = f.git("rev-parse", "HEAD");
  if (regression === true) bind("release", { ...rc, criteriaResults: rc.criteriaResults.map(x => ({ ...x, result: "fail", availability: { ...x.availability, usable: false } })) }, [release]);
  if (typeof regression === "string") {
    const [kind, status] = regression.split("-"), receipt = JSON.parse(f.git("show", `${initial}:evidence/0012/${kind}.json`));
    if (kind === "ci") { receipt.ok = false; receipt.ci = "failure"; receipt.conclusions["actions/linux"] = "failure"; }
    else { receipt.green = false; receipt.exit = 1; receipt.summary.fail = 1; const rlog = "# tests 2\n# pass 1\n# fail 1\n# cancelled 0\n"; f.put("evidence/0012/later-suite.log", rlog); receipt.log = { sha256: sha256(rlog), bytes: Buffer.byteLength(rlog) }; }
    if (status === "unknown") delete receipt[kind === "ci" ? "conclusions" : "summary"];
    if (status === "mismatch") receipt.sha = "e".repeat(40);
    const rpath = `evidence/0012/later-${kind}.json`; f.put(rpath, receipt); const cut = f.commit();
    bind("release", { ...rc, gateRefs: rc.gateRefs.map(g => (g.kind === kind ? { kind, ref: f.ref(rpath, cut) } : g)) }, [release]);
  }
  if (conflict) bind("event", { event: "release-available", subjectRef: release, at: "2026-11-22T12:10:00Z", basisRefs: [release] });
  const args = { stateAtQ: { records: f.repo, revision: f.git("rev-parse", "HEAD") }, plan, now: "2026-11-22T13:00:00Z", clockMode: "simulation" };
  return { f, args, release, beforeRegression, forecastPath, result: evaluateTimeEvidence(args) };
}

for (const mode of ["native", "external"]) {
  test(`${mode} independently authorized exact archive establishes real positive release operands`, t => {
    const { result } = positiveEvidence(t, { mode });
    assert.deepEqual([result.releaseEvidence.length, result.releases[0].verification, result.releases[0].availableAt], [1, "verified", "2026-11-22T11:50:00Z"], result.findings.join("\n"));
  });
}

test("late, untimed, conflicting, unauthorized, and unendorsed positive releases stay fail-closed", t => {
  assert.equal(positiveEvidence(t, { at: "2026-11-22T12:10:00Z" }).result.releases[0].availableAt, "2026-11-22T12:10:00Z");
  const untimed = positiveEvidence(t, { event: false }).result;
  assert.deepEqual([untimed.releaseEvidence.length, untimed.releases[0].availableAt], [1, null]);
  const conf = positiveEvidence(t, { conflict: true }).result;
  assert.equal(conf.releases[0].availableAt, null); assert.match(conf.findings.join("\n"), /evidence-conflict/);
  for (const defect of ["selector", "archive"]) {
    const { result } = positiveEvidence(t, { mutate: (type, b) => { if (type === "release") { if (defect === "selector") b.authorizationSelector = "# Absent"; else b.provenanceRefs = b.provenanceRefs.slice(0, 1); } } });
    assert.deepEqual([result.releaseEvidence.length, result.releases[0].availableAt], [0, null], defect);
  }
  const { result: unendorsed } = positiveEvidence(t, {
    mode: "native",
    mutate: (type, b, f) => {
      if (type !== "scope") return;
      const rows = JSON.parse(f.git("show", `${b.provenanceRefs[0].commit}:metrics/handoffs.jsonl`));
      f.put(rows.record, "Unrelated public report"); const cut = f.commit();
      b.provenanceRefs = b.provenanceRefs.map(r => ({ ...r, commit: cut }));
    },
  });
  assert.deepEqual(unendorsed.releaseEvidence, []); assert.match(unendorsed.findings.join("\n"), /public report.*not endorse/);
});

test("later regressions preserve historical delivery and separate unavailable vs unverified", t => {
  const { result, args, beforeRegression } = positiveEvidence(t, { regression: true });
  const original = result.releases.find(r => r.availableAt === "2026-11-22T11:50:00Z");
  assert.equal(original?.currentAvailability, "unavailable", result.findings.join("\n"));
  assert.equal(evaluateTimeEvidence({ ...args, stateAtQ: { ...args.stateAtQ, revision: beforeRegression } }).releases[0].currentAvailability, "verified");
  for (const kind of ["ci", "suite"]) {
    for (const status of ["red", "unknown", "mismatch"]) {
      const res = positiveEvidence(t, { regression: `${kind}-${status}` }).result;
      const hit = res.releases.find(r => r.availableAt === "2026-11-22T11:50:00Z");
      assert.equal(hit?.currentAvailability, status === "red" ? "unavailable" : "unverified", `${kind}/${status}`);
    }
  }
});

for (const scenario of [
  { name: "matching closure", packages: ["restart"], verified: true },
  { name: "explicit dependency in reverse order", packages: ["restart", "core"], verified: true },
  { name: "explicit dependency in forward order", packages: ["core", "restart"], verified: true },
  { name: "authorized optional omission", packages: ["restart"], deferred: ["polish"], verified: true },
  { name: "smaller required closure", packages: ["core"], problem: /omits approved release closure package: restart/ },
  { name: "different closure", packages: ["polish"], problem: /omits approved release closure/ },
  { name: "larger unapproved closure", packages: ["restart", "polish"], problem: /includes unapproved release closure/ },
  { name: "required deferral", packages: ["core"], deferred: ["restart"], problem: /defers release closure package/ },
  { name: "unknown deferral", packages: ["restart"], deferred: ["foreign"], problem: /deferral lacks scope authorization/ },
  { name: "wrong cut", packages: ["restart"], wrongCut: true, problem: /scope evidence unavailable/ },
]) {
  test(`forecast Scope correspondence: ${scenario.name}`, t => {
    const { f, args, result, forecastPath } = positiveEvidence(t, { forecast: scenario });
    const scope = result.scopeByObservation[forecastPath];
    assert.equal(scope.verification, scenario.verified ? "verified" : "unverified", JSON.stringify(scope));
    if (scenario.problem) assert.match(scope.findings.join("\n"), scenario.problem);
    assert.deepEqual([result.releases[0].verification, result.releases[0].availableAt], ["verified", "2026-11-22T11:50:00Z"]);
    const state = snapshot(f.repo, args.stateAtQ.revision), history = loadForecastHistory(f.repo, state.revision, args.plan.id);
    if (!scenario.wrongCut) assert.deepEqual(history.errors, []);
    const view = projectPlanTime(state, args.plan, { now: args.now, clockMode: "simulation", forecastHistory: history });
    assert.deepEqual([view.forecast.releaseEta.evidenceStatus, view.forecast.releaseEta.latestAt, view.progress.releaseEvidence.length], [scenario.verified ? "verified" : "unverified", scenario.verified ? "2026-11-22T11:20:00.000Z" : null, 1]);
    if (scenario.name === "smaller required closure") assert.equal(view.forecast.latestAt, "2026-11-22T10:40:00.000Z");
  });
}

test("AC-26: CodeCommit plan-time CI evidence accepts matching host/repository/account and refuses host, repository, or account drift", t => {
  const baseDest = { host: "git-codecommit.us-east-1.amazonaws.com", repository: "MyRepo", account: "123456789012" };
  const baseReceipt = {
    forge: "codecommit", host: baseDest.host, region: "us-east-1", account: baseDest.account, repository: "MyRepo",
    ci: "success", ok: true, missing: [], source: "live", conclusions: { "codebuild/verify": "success" },
    runs: { "codebuild/verify": { id: 7, build_id: "verify:00000000-0000-0000-0000-000000000007", status: "completed", conclusion: "success", started_at: "2026-11-22T11:00:00.000Z" } },
  };
  const runCc = ({ candidateDest = baseDest, ciPatch = {} } = {}) =>
    positiveEvidence(t, { requireChecks: ["codebuild/verify"], candidateDest, ciReceipt: { ...baseReceipt, ...ciPatch } }).result;
  const ok = runCc();
  assert.deepEqual([ok.releaseEvidence.length, ok.releases[0].verification], [1, "verified"], ok.findings.join("\n"));
  for (const [opts, re] of [
    [{ ciPatch: { account: "999999999999" } }, /account mismatch/],
    [{ ciPatch: { account: null } }, /account mismatch/],
    [{ candidateDest: { host: baseDest.host, repository: "MyRepo" } }, /invalid candidate.*account/],
    [{ candidateDest: { host: baseDest.host, repository: "MyRepo", account: "12345" } }, /invalid candidate.*account/],
    [{ ciPatch: { host: "git-codecommit.eu-west-1.amazonaws.com" } }, /candidate\/destination\/verdict mismatch/],
    [{ ciPatch: { repository: "myrepo" } }, /candidate\/destination\/verdict mismatch/],
  ]) {
    const r = runCc(opts);
    assert.equal(r.releaseEvidence.length, 0); assert.match(r.findings.join("\n"), re);
  }
});

test("PLB-15: scope and forecast verification resolve same-plan handoff aliases identically while rejecting missing refs, alias duplicates, and cycles", t => {
  const runView = opts => {
    const { f, args, result, forecastPath } = positiveEvidence(t, opts);
    const state = snapshot(f.repo, args.stateAtQ.revision), history = loadForecastHistory(f.repo, state.revision, args.plan.id);
    return { result, scope: result.scopeByObservation[forecastPath], view: projectPlanTime(state, args.plan, { now: args.now, clockMode: "simulation", forecastHistory: history }) };
  };
  const handoffPlan = plan => {
    plan.packages.find(p => p.id === "restart").needs = ["R-0001-actor"];
    plan.packages.find(p => p.id === "cr").needs = ["R-0001-actor", "R-0002-actor-restart", "R-0002-actor-polish"];
    plan.packages.find(p => p.id === "j").needs = ["R-0001-critic-cr"];
  };
  const pkgRun = runView({ forecast: { packages: ["restart"], deferred: ["polish"] } });
  const handoffRun = runView({
    forecast: { packages: ["R-0002-actor-restart"], deferred: ["R-0002-actor-polish"] }, patchPlan: handoffPlan,
    patchScope: sc => { sc.criteria[0].packages = ["R-0002-actor-restart"]; sc.releasePackages = ["R-0002-actor-restart"]; sc.deferred[0].package = "R-0002-actor-polish"; },
  });
  assert.deepEqual([pkgRun.scope.verification, handoffRun.scope.verification, handoffRun.scope.releasePackages, handoffRun.scope.findings, handoffRun.result.findings], ["verified", "verified", pkgRun.scope.releasePackages, [], []]);
  assert.deepEqual(handoffRun.view.forecast.releaseEta, pkgRun.view.forecast.releaseEta);
  assert.equal(handoffRun.view.forecast.releaseEta.evidenceStatus, "verified");
  const extNeed = runView({ forecast: { packages: ["R-0002-actor-restart"], deferred: ["R-0002-actor-polish"] }, patchPlan: p => { handoffPlan(p); p.packages.find(x => x.id === "restart").needs.push("D-0001"); } });
  assert.deepEqual([extNeed.scope.verification, extNeed.result.findings], ["verified", []]);
  const missingRef = runView({ forecast: { packages: ["ghost-pkg"] }, patchPlan: handoffPlan });
  assert.deepEqual([missingRef.scope.verification, missingRef.view.forecast.releaseEta.evidenceStatus], ["unverified", "unverified"]);
  assert.match(missingRef.scope.findings.join("\n"), /missing dependency|cycle/);
  const dupAlias = runView({ forecast: { packages: ["restart", "R-0002-actor-restart"] }, patchPlan: handoffPlan });
  assert.equal(dupAlias.scope.verification, "unverified"); assert.match(dupAlias.scope.findings.join("\n"), /invalid package list/);
  const cyclic = runView({
    forecast: { packages: ["restart"] },
    patchPlan: p => { p.packages.find(x => x.id === "core").needs = ["R-0002-actor-restart"]; p.packages.find(x => x.id === "restart").needs = ["R-0001-actor"]; },
  });
  assert.deepEqual([cyclic.scope.verification, cyclic.view.forecast.releaseEta.evidenceStatus], ["unverified", "unverified"]);
  assert.match(cyclic.result.findings.join("\n"), /invalid execution plan\/contract/);
});

test("old scope validation and positive release operands survive activation, later debt, replacement plan and answer changes", t => {
  const { f, args, result } = positiveEvidence(t, { forecast: { packages: ["restart"] } });
  assert.equal(result.releases[0].verification, "verified");
  const product = initGitRepo({ README: "product" }, { t });
  const authorityCut = { schema: "self-loop-authority/v1", records: args.stateAtQ.revision, product: git(product, "rev-parse", "HEAD") };
  f.put("loop.json", { product, authorityCut });
  f.commit();
  f.put("owner/words.jsonl", JSON.stringify({ id: "W-1111111111", text: "Review release criteria" }) + "\n");
  f.put("owner/answers.jsonl", JSON.stringify({ batch: "B-0001", time: args.now, words: "changed" }) + "\n");
  f.put("plans/PL-0002.md", { ...args.plan, id: "PL-0002", supersedes: args.plan.id });
  const later = f.commit();
  assert.deepEqual(evaluateTimeEvidence(args), result);
  const latest = evaluateTimeEvidence({ ...args, stateAtQ: { ...args.stateAtQ, revision: later } });
  assert.deepEqual(latest.releases, result.releases);
  assert.deepEqual(latest.scopeByObservation, result.scopeByObservation);
});

test("an unresolved owner word at the binding cut invalidates the scope even if absent at query time", t => {
  const { f, args, forecastPath } = positiveEvidence(t, {
    forecast: { packages: ["restart"] },
    beforePlan: f => f.put("owner/words.jsonl", JSON.stringify({ id: "W-1111111111", text: "Review release criteria" }) + "\n"),
  });
  f.git("rm", "owner/words.jsonl");
  const revision = f.commit();
  const replay = evaluateTimeEvidence({ ...args, stateAtQ: { records: f.repo, revision } });
  assert.equal(replay.scopeByObservation[forecastPath].verification, "unverified");
  assert.deepEqual(replay.releaseEvidence, []);
  assert.match(loadForecastHistory(f.repo, revision, args.plan.id).errors.join(), /W-1111111111/);
});
