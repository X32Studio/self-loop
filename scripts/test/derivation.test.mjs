// F-0027, D-0030, D-0070
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { extractHandoffArtifacts, projectAuthorityRecords, projectBlueprintFeature, projectTargetWords, readProposal, verifyDerivationChain } from "../lib/derivation.mjs";
import { canonical } from "../lib/plan-time-evidence.mjs";
import { verbatimRecord } from "../lib/blockers.mjs";
import { renderMetaTask } from "../lib/task-render.mjs";
import { renderPruneManifest } from "../lib/prune-tombstones.mjs";
import { HANDOFFS, parseHandoffs, validateHandoff } from "../lib/handoff.mjs";
import { compilePlan, compiledPlanProblems } from "../lib/plan-compile.mjs";
import { parsePlan, snapshot, validatePlan } from "../lib/plan.mjs";
import { commitAll, git, initGitRepo, makeHandoff, runNode, sha256, writeFiles } from "./helpers.mjs";

const word = "W-1234567890", base = "a".repeat(40);
const from = "R-0001-reviewer-plan", ruling = "R-0002-judge-frame-scope";
const claim = {
  claimId: "C1", sourceRefs: [word, "P-0001"], necessity: "Keep the owner's exact wording.",
  costOfInaction: "Missing constraints", simplestAlternative: "Manual comparison", falsifier: "A changed term",
  minVerification: ["verify /use/exactly"], scope: "CLI", externalContract: "Use --exact='中文 a,b' and keep  two spaces.", openValueQuestions: [],
};
const proposal = () => ({
  schema: "self-loop-proposal/v1", sourceWords: [word], sourceDecisions: [],
  claims: [claim, { ...claim, claimId: "C2", necessity: "Unapproved change" }],
  packages: [
    { id: "build", role: "actor", goal: claim.externalContract, files: ["cli.mjs"], interface: "F-0002",
      acceptance: "Keep literal options", claimIds: ["C1"], handoff: "R-0003-actor-cli" },
    { id: "check", role: "critic", goal: "Check the CLI", files: ["acceptance/"], interface: "F-0002",
      acceptance: "Run tests", needs: ["build"], claimIds: ["C1"], handoff: "R-0004-critic-cli" },
  ],
});
const decision = p => ({
  schema: "self-loop-ruling/v1", proposalHandoff: from, proposalDigest: sha256(canonical(p)),
  wordAssessments: [{ id: word, assessment: "captured", basis: "literal CLI option" }],
  claimRulings: [
    { claimId: "C1", inference: "SOUND", disposition: "KEEP", basis: "specified" },
    { claimId: "C2", inference: "UNSUPPORTED", disposition: "AMEND", basis: "unrequested" },
  ],
  admittedClaimIds: ["C1"],
});
const identity = role => ({ runner: "custom", model: role, vendor: role, session: "session-" + role });
const sourceOf = p => ({ handoff: { agent: identity("reviewer") }, proposal: p, proposalDigest: sha256(canonical(p)), proposalHandoff: from });
const generation = { role: "reviewer", step: "reviewer-plan", tag: "evidence/0001/reviewer-plan-1" };
const judgment = { agent: identity("judge"), role: "judge", step: "judge-frame-scope", tag: "sealed/judge/0002/judge-frame-scope-1" };
const output = (name, data) => [[name + ".json", Buffer.from(JSON.stringify(data, null, 2) + "\n")]];
const extractProposal = p => extractHandoffArtifacts({ ...generation, outputs: output("proposal", p) });
const extractRuling = (p, r) => extractHandoffArtifacts({ ...judgment, outputs: output("ruling", r), source: sourceOf(p) });

function records(t, p = proposal(), r = decision(p), reviewer = generation) {
  const files = { "purpose/P-0001.md": "# P-0001 CLI\n" };
  const rows = [reviewer, judgment].map(({ role, step }, i) => {
    const artifacts = i ? extractHandoffArtifacts({ ...judgment, outputs: output("ruling", r),
      source: { ...sourceOf(p), proposalHandoff: r.proposalHandoff } })
      : extractHandoffArtifacts({ ...reviewer, outputs: output("proposal", p) });
    const agent = identity(role);
    const h = makeHandoff({ role, step, round: i + 1, product: { base, commit: base }, agent, artifacts });
    h.files.push(artifacts[0].path);
    files[h.record] = "# " + h.id + "\n";
    files[artifacts[0].path] = output("", i ? r : p)[0][1];
    return h;
  });
  files[HANDOFFS] = rows.map(h => JSON.stringify(h)).join("\n") + "\n";
  return { repo: initGitRepo(files, { t }), rows, files };
}

const publish = (repo, ...args) => runNode("blueprint.mjs", ["publish", "--records", repo, "--ruling", ruling,
  "--feature", "F-0002", "--phase", "v1", "--title", "命令行", ...args]);
const featurePath = "blueprint/F-0002.md";

test("artifact extraction hashes original bytes and refuses duplicate JSON keys", () => {
  const p = proposal(), [artifact] = extractProposal(p);
  assert.equal(artifact.path, generation.tag + "/out/proposal.json");
  assert.equal(artifact.sha256, sha256(output("proposal", p)[0][1]));
  assert.deepEqual(extractHandoffArtifacts({ outputs: [["report.md", "text"]] }), []);
  assert.throws(() => extractHandoffArtifacts({ ...generation, outputs: [["proposal.json", '{"x":1,"x":2}']] }), /duplicate/);
});

test("proposal validation accepts reasoned no-change and checks every required field", () => {
  const p = proposal();
  for (const key of ["schema", "sourceWords", "sourceDecisions", "claims"])
    assert.throws(() => extractProposal({ ...p, [key]: undefined }));
  for (const key of Object.keys(claim)) assert.throws(() => extractProposal({ ...p, claims: [{ ...claim, [key]: undefined }] }));
  assert.throws(() => extractProposal({ ...p, claims: [claim, claim] }));
  assert.throws(() => extractProposal({ ...p, packages: [{ id: "other", claimIds: ["C3"] }] }));
  assert.throws(() => extractProposal({ ...p, packages: [{ id: "not a section" }] }));
  const unchanged = { ...p, packages: [], claims: [] };
  assert.throws(() => extractProposal(unchanged));
  assert.equal(extractProposal({ ...unchanged, noChangeReason: "Already available" }).length, 1);
});

test("only a proposed, unambiguous SOUND KEEP ruling can admit an ID", () => {
  const p = proposal(), r = decision(p);
  for (const key of Object.keys(r)) assert.throws(() => extractRuling(p, { ...r, [key]: undefined }));
  for (const disposition of ["AMEND", "REJECT", "OTHER"])
    assert.throws(() => extractRuling(p, { ...r, claimRulings: [{ ...r.claimRulings[0], disposition }] }));
  for (const inference of ["UNSOUND", "UNSUPPORTED", "OTHER"])
    assert.throws(() => extractRuling(p, { ...r, claimRulings: [{ ...r.claimRulings[0], inference }] }));
  for (const change of [
    { admittedClaimIds: ["C3"] }, { admittedClaimIds: ["C1", "C1"] }, { claimRulings: [] },
    { claimRulings: [...r.claimRulings, r.claimRulings[0]] }, { claimRulings: [{ ...r.claimRulings[0], basis: "" }] },
    { claimRulings: [{ ...r.claimRulings[0], claimId: "C3" }], admittedClaimIds: ["C3"] },
    { wordAssessments: [{ id: word, assessment: "unknown", basis: "..." }] },
    { proposalDigest: "0".repeat(64) }, { proposalHandoff: "R-0005-reviewer-frame" },
  ]) assert.throws(() => extractRuling(p, { ...r, ...change }));
  assert.throws(() => extractHandoffArtifacts({ ...judgment, agent: identity("reviewer"), source: sourceOf(p), outputs: output("ruling", r) }), /vendor/);
  for (const args of [{ ...judgment }, { ...judgment, source: sourceOf(p), step: "judge-code" }, { ...generation, source: sourceOf(p) }])
    assert.throws(() => extractHandoffArtifacts({ ...args, outputs: output("ruling", r) }));
});

test("projection admits only targeted or open words and omits private fields in every mode", () => {
  const words = [word, "W-1111111111"].map((id, i) => {
    const text = "原话\n " + i;
    return { id, time: "now", source: "agent", session: "private", text, sha256: sha256(text) };
  });
  const intakes = [{ id: word, status: "received" }];
  const args = { words, intakes, open: [words[1]] };
  for (const step of ["reviewer-distill", "reviewer-frame-blind", "judge-frame-x"]) {
    const role = step.split("-")[0];
    const { json, md, projectedWordsDigest } = projectTargetWords({ ...args, role, step, ids: [word] });
    const [entry] = JSON.parse(json);
    assert.equal(entry.text, words[0].text);
    assert.deepEqual(entry.intake, intakes[0]);
    assert.equal(projectedWordsDigest, sha256(json));
    assert.ok(md.includes(words[0].text));
    assert.doesNotMatch(json + md, /private|W-1111111111/);
    assert.deepEqual(JSON.parse(projectTargetWords({ ...args, role, step }).json).map(w => w.id), [words[1].id]);
  }
  for (const step of ["actor", "critic", "judge", "judge-comments", "reviewer-architecture", "reviewer-plan", "reviewer-diagnosis", "reviewer-subtraction"])
    assert.equal(projectTargetWords({ ...args, role: step.split("-")[0], step }), null);
  assert.equal(projectTargetWords({ ...args, role: "actor", step: "judge-frame" }), null);
});

test("committed proof pins the proposal, both artifact hashes and independent agent identities", t => {
  const { repo, files, rows } = records(t);
  const state = snapshot(repo), check = () => verifyDerivationChain(snapshot(repo), { from, ruling });
  const source = readProposal(state, from);
  assert.deepEqual(source.bytes, files[rows[0].artifacts[0].path]);
  assert.equal(source.proposalDigest, sha256(canonical(proposal())));
  assert.notEqual(source.proposalDigest, sha256(source.bytes));
  assert.deepEqual(check().claims.map(c => c.claimId), ["C1"]);
  for (const [field, value, error] of [["vendor", "reviewer", /vendor/], ["session", "session-reviewer", /session/], ["session", "", /session/]]) {
    const edited = structuredClone(rows);
    edited[1].agent[field] = value;
    writeFiles(repo, { [HANDOFFS]: edited.map(h => JSON.stringify(h)).join("\n") });
    commitAll(repo);
    assert.throws(check, error);
  }
  for (const { artifacts: [{ path }] } of rows) {
    writeFiles(repo, { ...files, [path]: files[path] + " " });
    commitAll(repo);
    assert.throws(check, /sha256/);
    assert.notEqual(publish(repo, "--write").status, 0);
    assert.ok(!existsSync(join(repo, featurePath)));
  }
  const path = rows[0].artifacts[0].path;
  const edited = files[path].toString().replace("Keep the owner", "Drop the owner");
  rows[0].artifacts[0].sha256 = sha256(edited);
  writeFiles(repo, { ...files, [path]: edited, [HANDOFFS]: rows.map(h => JSON.stringify(h)).join("\n") });
  commitAll(repo);
  assert.throws(check, /proposalDigest/);
  assert.deepEqual(verifyDerivationChain(state, { ruling }).claims.map(c => c.claimId), ["C1"]);
});

test("publish and compile share a committed, verbatim feature and attest the full package contract", t => {
  const { repo } = records(t);
  const preview = publish(repo);
  assert.equal(preview.status, 0, preview.stderr);
  assert.ok(!existsSync(join(repo, featurePath)));
  assert.deepEqual(JSON.parse(preview.stdout.split("```json\n")[1].split("\n```")[0]), [claim]);
  assert.doesNotMatch(preview.stdout, /C2|Unapproved change/);
  const written = publish(repo, "--write");
  assert.equal(written.status, 0, written.stderr);
  assert.equal(readFileSync(join(repo, featurePath), "utf8"), preview.stdout);
  const options = { from, ruling };
  assert.throws(() => compilePlan(snapshot(repo), options), /publish/);
  commitAll(repo);
  const state = snapshot(repo);
  assert.throws(() => compilePlan(state, { from }), /ruling/);
  assert.throws(() => compilePlan(state, { ...options, scope: "new\n## other" }), /scope/);
  const { text, plan, path } = compilePlan(state, options);
  assert.equal(path, "plans/PL-0001.md");
  assert.equal(text, compilePlan(snapshot(repo), options).text);
  assert.deepEqual(validatePlan(parsePlan(text), state), []);
  assert.deepEqual(compiledPlanProblems(plan, state), []);
  assert.deepEqual(compiledPlanProblems({ id: "PL-0001" }), []);
  assert.equal(plan.features, "F-0002");
  assert.equal(plan.claims, "C1");
  assert.equal(plan["product-base"], base);
  assert.equal(plan.packages[0].goal, claim.externalContract);
  for (const key of ["claims", "source-digest", "ruling-digest", "features", "source-handoff", "ruling-handoff"])
    assert.ok(compiledPlanProblems({ ...plan, [key]: "altered" }, state).length);
  for (const key of ["goal", "files", "interface", "needs", "authority", "task", "acceptance", "handoff"]) {
    const changed = structuredClone(plan);
    changed.packages[0][key] = ["invented"];
    assert.ok(compiledPlanProblems(changed, state).length);
  }
  writeFiles(repo, { [featurePath]: written.stdout.replace("Keep the owner", "Drop the owner") });
  assert.notEqual(publish(repo, "--write").status, 0);
  commitAll(repo);
  assert.throws(() => compilePlan(snapshot(repo), options), /projection/);
});

test("mixed admission cannot publish an empty selection or compile an unadmitted package", t => {
  const p = proposal();
  p.packages[1].claimIds = ["C2"];
  const { repo } = records(t, p);
  assert.throws(() => compilePlan(snapshot(repo), { from, ruling }), /C2/);
  const denied = records(t, p, { ...decision(p), admittedClaimIds: [] });
  assert.notEqual(publish(denied.repo, "--write").status, 0);
  assert.ok(!existsSync(join(denied.repo, featurePath)));
});

const purpose = { path: "purpose/P-0002.md", claimId: "C1", text: "# P-0002  字节  \r\n\r\n原话\r\n" };
const grant = { path: "decisions/D-0003.md", claimId: "C1", text: "# D-0003 Test\n\nid: D-0003\n" };
const withheld = { path: "decisions/D-0004.md", claimId: "C2", text: "# D-0004 Test" };
const proposalWithRecords = () => ({ ...proposal(), authorityRecords: [purpose, withheld, grant] });

test("authority projection requires a verified binding, preserves bytes and omits unadmitted claims", t => {
  const { repo } = records(t, proposalWithRecords());
  const chain = verifyDerivationChain(snapshot(repo), { ruling });
  assert.deepEqual(projectAuthorityRecords(chain), [grant, purpose]);
  assert.throws(() => projectAuthorityRecords({ ...chain }), /verified/);
  chain.proposal.authorityRecords[0].text += "amended";
  assert.throws(() => projectAuthorityRecords(chain), /verified/);
  const denied = records(t, { ...proposal(), authorityRecords: [withheld] });
  assert.throws(() => projectAuthorityRecords(verifyDerivationChain(snapshot(denied.repo), { ruling })), /no admitted/);
  for (const row of [grant, { ...purpose, path: "purpose/../purpose/P-0002.md" }, { ...purpose, text: "# P-0003 Other" },
    { ...purpose, claimId: "C3" }, { ...purpose, text: "# P-0002 Test\nid: P-0003\n" }, { ...purpose, path: "decisions/P-0002.md" }])
    assert.throws(() => extractProposal({ ...proposal(), authorityRecords: [grant, row] }), /authorityRecords/);
});

test("scope-only evidence binds distinct assessed rows without settling or publishing", t => {
  const row = { id: word, wordSha256: sha256("word"), graphDigest: sha256("graph"), intakeDigest: sha256("intake"),
    impact: "local", packages: ["PL-0001/build"], features: [], files: [], basis: "one package" };
  const p = { ...proposal(), wordScopes: [row], claims: [], packages: [], noChangeReason: "pending decision" };
  const frame = { role: "reviewer", step: "reviewer-frame", tag: "evidence/0001/reviewer-frame-1" };
  const propose = data => extractHandoffArtifacts({ ...frame, outputs: output("proposal", data) });
  const r = { ...decision(p), claimRulings: [], wordAssessments: [], admittedClaimIds: [],
    scopeRulings: [{ id: word, scopeDigest: sha256(canonical(row)), disposition: "KEEP", basis: "verified" }] };
  assert.equal(propose(p).length, 1);
  assert.equal(extractRuling(p, r).length, 1);
  assert.throws(() => extractProposal(p), /scope-only/);
  for (const bad of [{ packages: [] }, { id: "W-1111111111" }, { graphDigest: "stale" }, { files: ["src/../out"] }])
    assert.throws(() => propose({ ...p, wordScopes: [{ ...row, ...bad }] }));
  assert.throws(() => extractRuling(p, { ...r, scopeRulings: [{ ...r.scopeRulings[0], scopeDigest: sha256("other") }] }));
  assert.throws(() => extractRuling(p, { ...r, wordAssessments: decision(p).wordAssessments }));
  const { repo } = records(t, p, { ...r, proposalHandoff: "R-0001-reviewer-frame" }, frame);
  assert.throws(() => compilePlan(snapshot(repo), { from: "R-0001-reviewer-frame", ruling }), /packages/);
  assert.throws(() => projectBlueprintFeature(verifyDerivationChain(snapshot(repo), { ruling }), {}), /no admitted/);
});

test("exact decision and deferred request bytes have attempt-specific metadata and no duplicate keys", () => {
  for (const options of [generation, judgment]) {
    const outputs = output("decisions", [{ question: "Which?", options: ["yes", "no"], recommendation: "yes" }]);
    const [artifact] = extractHandoffArtifacts({ ...options, outputs });
    assert.deepEqual(artifact, { schema: "self-loop-decisions/v1", path: options.tag + "/out/decisions.json", sha256: sha256(outputs[0][1]) });
    assert.throws(() => extractHandoffArtifacts({ ...options, outputs: [...outputs, ...outputs] }), /duplicate/);
    assert.throws(() => extractHandoffArtifacts({ ...options, outputs, tag: options.tag + "/.." }), /path/);
    const h = makeHandoff({ role: options.role, step: options.step, round: options === generation ? 1 : 2, artifacts: [artifact] });
    assert.throws(() => validateHandoff(h), /artifacts/);
    h.files.push(artifact.path);
    const line = JSON.stringify(validateHandoff(h));
    assert.throws(() => validateHandoff({ ...h, attempt: 2 }), /artifacts/);
    assert.throws(() => parseHandoffs(line + "\n" + line), /duplicate/);
    assert.throws(() => parseHandoffs(line.replace('"attempt":1', '"attempt":2,"attempt":1')), /duplicate/);
  }
  const schema = "self-loop-scope-change/v1", outputs = output("scope-change", { schema, basis: "needs another path" });
  const [artifact] = extractHandoffArtifacts({ outputs, tag: "", step: "actor", role: "actor" });
  assert.deepEqual(artifact, { schema, path: "/out/scope-change.json", sha256: sha256(outputs[0][1]) });
  assert.throws(() => extractHandoffArtifacts({ ...judgment, outputs }));
});

function activeHistory(t, change = () => {}) {
  const product = initGitRepo({ readme: "product" }, { t }), base = git(product, "rev-parse", "HEAD");
  const repo = initGitRepo({ "loop.json": { product, authorityCut: { schema: "self-loop-authority/v1", product: base, records: null } } }, { t });
  const p = proposalWithRecords(), rows = [];
  let view = git(repo, "rev-parse", "HEAD");
  for (const [i, { tag, role, step }] of [generation, judgment].entries()) {
    const agent = identity(role), attempt = 1, file = tag + "-audit.json";
    const artifacts = i ? extractRuling(p, decision(p)) : extractProposal(p), path = artifacts[0].path;
    const task = renderMetaTask({ step, base, ...(i ? { proposalHandoff: from, proposalDigest: sha256(canonical(p)) } : {}) });
    const h = makeHandoff({ round: i + 1, role, step, view, exit: 0, task: sha256(task), product: { base, commit: base },
      agent, attempt, audit: { file, violations: 0 }, artifacts });
    const full = i ? tag + ".md" : h.record;
    const audit = { id: h.id, role, attempt, exit: 0, agent: { ...agent }, violations: [] };
    h.files.push(file, path);
    if (i) h.files.push(full);
    change(h, audit, rows);
    const record = verbatimRecord(["# " + h.id, "", "phase: v1", "role: " + role, "agent: custom", "view: records@" + h.view], task, "done");
    rows.push(h);
    writeFiles(repo, { [h.record]: "# " + h.id, [full]: record, [file]: audit,
      [path]: output("", i ? decision(p) : p)[0][1], [HANDOFFS]: rows.map(row => JSON.stringify(row) + "\n").join("") });
    view = commitAll(repo);
  }
  return { repo, rows, view };
}

test("active proofs bind original audit, task, attempt and proposal availability in the judge's view", t => {
  const { repo, rows, view } = activeHistory(t);
  const read = state => projectAuthorityRecords(verifyDerivationChain(state, { ruling }));
  assert.deepEqual(read(snapshot(repo)), [grant, purpose]);
  writeFiles(repo, { "owner/words.jsonl": "unrelated later word", "plans/PL-0042.md": "later plan" });
  commitAll(repo);
  assert.deepEqual(read(snapshot(repo)), [grant, purpose]);
  const path = rows[0].artifacts[0].path;
  const updated = readFileSync(join(repo, path), "utf8") + " ";
  rows[0].artifacts[0].sha256 = sha256(updated);
  writeFiles(repo, { [path]: updated, [HANDOFFS]: rows.map(h => JSON.stringify(h) + "\n").join("") });
  commitAll(repo);
  assert.throws(() => read(snapshot(repo)), /changed original/);
  assert.deepEqual(read(snapshot(repo, view)), [grant, purpose]);
  for (const mutate of [(h, a) => a.violations.push({}), h => h.task = sha256("free text"),
    (h, a) => a.agent.session = "different", (h, a, rows) => { if (rows.length) h.view = rows[0].view; }]) {
    const bad = activeHistory(t, mutate);
    assert.throws(() => read(snapshot(bad.repo)), /audit|task|ruling view/);
  }
});

test("pre-cut handoffs replay through exact file-list compaction and verified historical artifact recovery", t => {
  const { repo, rows, files } = records(t, proposalWithRecords());
  const originCommit = git(repo, "rev-parse", "HEAD"), product = initGitRepo({ file: "product" }, { t });
  const path = rows[0].artifacts[0].path;
  writeFiles(repo, { "loop.json": { product, authorityCut: { schema: "self-loop-authority/v1", records: originCommit, product: git(product, "rev-parse", "HEAD") } } });
  commitAll(repo);
  const h = rows[0];
  h.filesCompacted = { count: h.files.length, sha256: sha256(JSON.stringify([...h.files].sort())), tombstone: "PR-0001" };
  h.files = [h.record];
  rmSync(join(repo, path));
  writeFiles(repo, { [HANDOFFS]: rows.map(row => JSON.stringify(row) + "\n").join(""),
    "prune/PR-0001.md": renderPruneManifest({ prId: "PR-0001", baseCommit: originCommit,
      prunedFiles: [{ path, originCommit, sha256: sha256(files[path]), bytes: files[path].length }] }) });
  commitAll(repo);
  assert.deepEqual(projectAuthorityRecords(verifyDerivationChain(snapshot(repo), { ruling })), [grant, purpose]);
  h.filesCompacted.sha256 = sha256("false");
  writeFiles(repo, { [HANDOFFS]: rows.map(row => JSON.stringify(row) + "\n").join("") });
  commitAll(repo);
  assert.throws(() => verifyDerivationChain(snapshot(repo), { ruling }), /filesCompacted/);
});

test("a Git replacement cannot supply different pre-activation proposal or ruling bytes", t => {
  const { repo, rows } = records(t);
  const original = git(repo, "rev-parse", "HEAD");
  writeFiles(repo, { [rows[0].artifacts[0].path]: "{}" });
  const bad = commitAll(repo);
  git(repo, "replace", bad, original);
  assert.throws(() => verifyDerivationChain(snapshot(repo), { ruling }), /sha256/);
  assert.equal(verifyDerivationChain(snapshot(repo, original), { ruling }).proposalHandoff, from);
});
