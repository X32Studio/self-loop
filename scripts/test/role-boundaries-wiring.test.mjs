// F-0027, D-0070
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { projectBlueprintFeature, verifyDerivationChain } from "../lib/derivation.mjs";
import { extractMonoSubsystems, verifyDrawioParity } from "../lib/drawio-check.mjs";
import { HANDOFFS } from "../lib/handoff.mjs";
import { appendIntake } from "../lib/owner-intake.mjs";
import { WORDS } from "../lib/owner-words.mjs";
import { compilePlan } from "../lib/plan-compile.mjs";
import { canonical } from "../lib/plan-time-evidence.mjs";
import { snapshot } from "../lib/plan.mjs";
import { commitAll, git, isolatedEnv, loopProduct, makeHandoff, roomyStore, runNode, sha256, skill, writeFiles } from "./helpers.mjs";

const doc = path => readFileSync(join(skill, path), "utf8");
const lines = rows => rows.map(row => JSON.stringify(row)).join("\n") + "\n";

function fixture() {
  const { product, records } = loopProduct();
  const env = isolatedEnv({ SELF_LOOP_OWNER_STORE: roomyStore() });
  const save = files => { writeFiles(records, files); commitAll(records); };
  const next = () => {
    const head = git(records, "rev-parse", "HEAD");
    const result = runNode("loop.mjs", ["next", "--config", join(records, "loop.json")], { env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(git(records, "rev-parse", "HEAD"), head);
    return result.stdout;
  };
  return { records, save, next, base: git(product, "rev-parse", "HEAD") };
}

test("intake and decision actions track overlapping sets and only decision debt holds convergence", () => {
  const { records, save, next } = fixture();
  const word = (id, text) => ({ id, time: "2026-12-01T00:00:00Z", text, sha256: sha256(text) });
  const ack = word("W-a000000001", "ok"), change = word("W-b000000002", "Preserve the exported text.");
  const intake = s => s.split("\n").find(row => row.includes("owner-words.mjs intake"));
  save({ [WORDS]: lines([ack]) });
  const first = next();
  assert.ok(intake(first).includes(ack.id));
  assert.doesNotMatch(first, /reviewer-distill|open words \(owner\/words/);
  save({ [WORDS]: lines([ack, change]) });
  const both = next();
  assert.ok(intake(both).includes(change.id));
  assert.match(both, /--step reviewer-distill/);
  appendIntake(records, [change.id]);
  save({ "purpose/P-0002.md": "# P-0002 Export\nwords: " + change.id + "\n" });
  const after = next();
  assert.ok(intake(after).includes(ack.id) && !intake(after).includes(change.id));
  assert.match(after, /decision debt:.*W-b000000002/i);
  assert.match(after, /open words \(owner\/words/);
  appendIntake(records, [ack.id]);
  assert.equal(intake(next()), undefined);
});

function derivation(base, admittedClaimIds = ["export", "export.pdf"]) {
  const proposal = {
    schema: "self-loop-proposal/v1", sourceWords: [], sourceDecisions: [],
    claims: ["export", "export.pdf", "print"].map(claimId => ({
      claimId, sourceRefs: ["P-0001"], necessity: "Offline access", costOfInaction: "Data loss",
      simplestAlternative: "Copy", falsifier: "Blank file", minVerification: "Read output",
      scope: "file", externalContract: "Preserve text", openValueQuestions: [],
    })),
    packages: [
      { id: "save", role: "actor", files: ["src/a.js"], goal: "Export text", interface: "F-0002", acceptance: "Read text", claimIds: ["export"] },
      { id: "check", role: "critic", files: ["acceptance/"], goal: "Check text", interface: "F-0002", acceptance: "Verify text", claimIds: ["export"], needs: ["save"] },
    ],
  };
  const files = {};
  function artifact(role, step, round, path, data) {
    const bytes = JSON.stringify(data) + "\n";
    files[path] = bytes;
    const h = makeHandoff({ role, step, round, product: { base, commit: base },
      agent: { runner: "custom", vendor: role, model: role, session: role },
      artifacts: [{ path, sha256: sha256(bytes), schema: data.schema }] });
    h.files.push(path);
    files[h.record] = "# " + h.id + "\n";
    return h;
  }
  const source = artifact("reviewer", "reviewer-plan", 1, "evidence/0001/reviewer-plan-1/out/proposal.json", proposal);
  const ruling = {
    schema: "self-loop-ruling/v1", proposalHandoff: source.id, proposalDigest: sha256(canonical(proposal)),
    wordAssessments: [], admittedClaimIds,
    claimRulings: proposal.claims.map(({ claimId }) => ({ claimId, inference: "SOUND", disposition: claimId === "print" ? "REJECT" : "KEEP", basis: "scope" })),
  };
  const judge = artifact("judge", "judge-frame-plan", 2, "sealed/judge/0002/judge-frame-plan-1/out/ruling.json", ruling);
  files[HANDOFFS] = lines([source, judge]);
  return { files, from: source.id, ruling: judge.id, path: judge.artifacts[0].path };
}

test("next offers verified claims, subtracts only committed compiled coverage and renders by package", () => {
  const { records, save, next, base } = fixture();
  const { files, from, ruling, path } = derivation(base);
  save(files);
  const chain = verifyDerivationChain(snapshot(records), { ruling });
  const feature = projectBlueprintFeature(chain, { feature: "F-0002", phase: "v1", title: "Export" });
  save({ "blueprint/F-0002.md": feature });
  const compiled = compilePlan(snapshot(records), { from, ruling });
  writeFiles(records, { [compiled.path]: compiled.text });
  const before = next();
  assert.ok(before.includes("--from " + from + " --ruling " + ruling));
  const pending = output => output.split("\n").find(row => row.includes("[" + ruling + "]") && row.includes("export"));
  assert.match(pending(before), /\bexport\b(?!\.)/);
  assert.doesNotMatch(pending(before), /print/);
  assert.doesNotMatch(before, /plan\.mjs render-task/);
  commitAll(records);
  const after = next();
  assert.match(pending(after), /export\.pdf/);
  assert.match(after, /reviewer-plan.*export\.pdf/);
  assert.doesNotMatch(pending(after), /\bexport\b(?!\.)/);
  for (const pkg of compiled.plan.packages)
    assert.ok(after.split("\n").some(line => line.includes("plan.mjs render-task") && line.includes("--plan " + compiled.plan.id + " --package " + pkg.id)));
  save({ [path]: files[path] + " " });
  assert.doesNotMatch(next(), /plan\.mjs compile/);
});

test("a complete plan closes only its own ruling even when another ruling admits the same IDs", () => {
  const { records, save, next, base } = fixture();
  const { files, from, ruling, path } = derivation(base, ["export"]);
  save(files);
  const chain = verifyDerivationChain(snapshot(records), { ruling });
  save({ "blueprint/F-0002.md": projectBlueprintFeature(chain, { feature: "F-0002", phase: "v1", title: "Export" }) });
  const compiled = compilePlan(snapshot(records), { from, ruling });
  save({ [compiled.path]: compiled.text });
  assert.doesNotMatch(next(), /plan\.mjs compile/);
  const secondPath = "sealed/judge/0003/judge-frame-1/out/ruling.json";
  const second = makeHandoff({ role: "judge", step: "judge-frame", round: 3, agent: chain.judge.agent,
    artifacts: [{ ...chain.judge.artifacts[0], path: secondPath }] });
  second.files.push(secondPath);
  save({ [HANDOFFS]: files[HANDOFFS] + lines([second]), [second.record]: "# " + second.id, [secondPath]: files[path] });
  const commands = next().split("\n").filter(line => line.includes("plan.mjs compile"));
  assert.equal(commands.length, 1);
  assert.ok(commands[0].includes("--ruling " + second.id));
});

test("record schemas and operator entry points expose the derivation and task contracts", () => {
  const records = doc("RECORDS.md"), cli = doc("assets/reference-cli-and-gates.md");
  const plan = records.split("### Plans")[1].split("\n### ")[0];
  for (const field of ["source-handoff", "source-digest", "ruling-handoff", "ruling-digest", "claims", "features", "product-base"])
    assert.ok(plan.includes(field + ":"), field);
  for (const field of ["artifacts[]", "projectedWordsDigest", "self-loop-proposal/v1", "self-loop-ruling/v1", "derivation:"])
    assert.ok(records.includes(field), field);
  for (const token of ["owner-words.mjs intake", "blueprint.mjs publish", "plan.mjs compile", "plan.mjs render-task", "--proposal", "--render-task", "--strict-tasks", "roleBoundaries", "shell-read-audit"])
    assert.ok(cli.includes(token), token);
});

test("role boundary modules and deferred claims share the architecture ledger and diagram", () => {
  const monoText = doc("docs/MONO.md"), drawioText = doc("docs/architecture.drawio");
  const { implemented, unimplemented } = extractMonoSubsystems(monoText);
  const modules = implemented.flatMap(row => row.codeModules);
  for (const name of ["owner-intake", "derivation", "plan-compile", "task-render", "shell-read-audit"])
    assert.ok(modules.includes("scripts/lib/" + name + ".mjs"), name);
  const stage = unimplemented.find(row => row.id === "role-boundaries-stage2");
  assert.equal(stage?.status, "partial");
  for (const id of ["C7", "C8", "C9", "C10"]) assert.ok(stage.scope.includes(id), id);
  assert.deepEqual(verifyDrawioParity({ monoText, drawioText }).failures, []);
});
