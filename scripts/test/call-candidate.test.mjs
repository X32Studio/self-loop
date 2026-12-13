// F-0027, D-0061, D-0070
import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { cancelCall, recordCall } from "../call.mjs";
import { integrateWave } from "../lib/dispatch.mjs";
import { HANDOFFS, parseHandoffs } from "../lib/handoff.mjs";
import { loadPlan, snapshot } from "../lib/plan.mjs";
import { commitAll, git, setup, sha256, writeFiles, writeJsonl } from "./helpers.mjs";

const classification = (discarded, required = []) => JSON.stringify({ discarded, required });
const claims = s => JSON.parse(readFileSync(join(s.product, ".git/self-loop-writers/claims.json"), "utf8"));
const branch = s => git(s.product, "rev-parse", s.cfg.branch);
const evidence = (s, relative) => readFileSync(join(s.records, relative));
const handoffs = s => parseHandoffs(git(s.records, "show", "HEAD:" + HANDOFFS));
const word = text => ({ id: "W-" + sha256(text).slice(0, 10), time: "2026-12-13T08:00:00Z", source: "test", session: "lead", text, sha256: sha256(text) });

async function prepared(role, suite) {
  const s = await setup({}, { agents: { [role]: { runner: "paseo", provider: "codex" } }, gates: { suite } });
  const r = s.run(role, { prepare: true });
  assert.equal(r.code, 0, r.message);
  const { ws, wt, prompt, id } = r.prepared;
  writeFiles(ws, { "out/report.md": "Changes ready.\n" });
  const transcript = writeJsonl(join(s.dir, "session.jsonl"), [
    { type: "session_meta", payload: { cwd: wt, id } },
    { type: "event_msg", payload: { type: "user_message", message: prompt } },
    { type: "event_msg", payload: { type: "task_complete" } },
  ]);
  return { ...s, ws, wt, base: branch(s), record(outside, log) {
    if (outside !== undefined) writeFiles(ws, { "out/outside.json": outside });
    return recordCall(s.cfg, ws, { transcript, log });
  } };
}

test("C8 exact classification and clean verifier bind the full outside inventory beyond the display limit", async () => {
  const s = await prepared("actor", "test -z \"$(git status --porcelain)\" && test -f src/new.js && test ! -e scratch/0");
  const paths = Array.from({ length: 52 }, (_, i) => "scratch/" + i);
  writeFiles(s.wt, { "src/new.js": "export const n = 5;\n", ...Object.fromEntries(paths.map(p => [p, "text"])) });
  for (const invalid of [undefined, classification(paths.slice(1)), classification(paths, [paths[0]]), classification([], paths),
    '{"discarded":[],"required":[],"discarded":' + JSON.stringify(paths) + "}"]) {
    const result = s.record(invalid);
    assert.equal(result.code, 7, result.message);
    assert.equal(branch(s), s.base);
    assert.ok(existsSync(s.wt));
    assert.equal(claims(s).length, 1);
  }
  const done = s.record(classification(paths));
  assert.equal(done.code, 0, done.message);
  const h = done.handoff, p = h.product, inventory = evidence(s, p.outsideEvidence);
  assert.equal(p.outside.length, 50);
  assert.equal(p.outsideCount, paths.length);
  assert.deepEqual(JSON.parse(inventory), paths.sort());
  assert.equal(p.outsideDigest, sha256(inventory));
  assert.equal(p.outsideDisposition, "discarded");
  const receipt = evidence(s, h.files.find(file => file.endsWith("/candidate-suite.json")));
  assert.equal(sha256(receipt), p.verification.receiptDigest);
  assert.equal(JSON.parse(receipt).sha, branch(s));
  assert.equal(p.verification.tree, git(s.product, "rev-parse", branch(s) + "^{tree}"));
  assert.deepEqual(claims(s), []);
});

test("C8 Critic crop cannot borrow a green base or dirty experiment and missing verifier grants nothing", async () => {
  const s = await prepared("critic", "test ! -e test/added.js || test -e prototype");
  const file = "test/added.js";
  writeFiles(s.wt, { [file]: "export const testCase = 1;\n", prototype: "needed for green" });
  const red = s.record(classification(["prototype"]));
  assert.equal(red.code, 7, red.message);
  const receipt = JSON.parse(git(s.records, "show", "HEAD:evidence/0001/critic-1/out/candidate-suite.json"));
  assert.equal(receipt.green, false);
  assert.equal(receipt.exit, 1);
  assert.equal(git(s.product, "rev-parse", receipt.sha + "^"), s.base);
  assert.equal(receipt.tree, git(s.product, "rev-parse", receipt.sha + "^{tree}"));
  assert.equal(git(s.product, "diff", "--name-only", s.base, receipt.sha), file);
  assert.equal(handoffs(s).some(h => h.role === "critic"), false);
  assert.equal(branch(s), s.base);
  delete s.cfg.gates.suite;
  const missing = s.record();
  assert.equal(missing.code, 7);
  assert.ok(existsSync(join(s.records, "evidence/0001/critic-2-audit.json")));
  assert.ok(!existsSync(join(s.records, "evidence/0001/critic-2/out/candidate-suite.json")));
  assert.equal(handoffs(s).some(h => h.role === "critic"), false);
  assert.equal(claims(s).length, 1);
  assert.equal(branch(s), s.base);
  s.cfg.gates.suite = "test -f test/added.js && test ! -e prototype";
  const retry = s.record();
  assert.equal(retry.code, 0, retry.message);
  assert.equal(retry.handoff.product.verification.green, true);
  assert.equal(retry.handoff.product.verification.tree, receipt.tree);
  assert.equal(retry.handoff.product.commit, branch(s));
  assert.deepEqual(claims(s), []);
});

test("C7 current word blocks successful record and stale-snapshot integration", async () => {
  const s = await prepared("actor");
  writeFiles(s.wt, { "src/a.js": "export const a = 9;\n" });
  const w = word("Hold all work pending clarification of the delivery requirements.");
  writeJsonl(join(s.records, "owner/words.jsonl"), [w]);
  commitAll(s.records);
  const refused = s.record();
  assert.equal(refused.code, 7);
  assert.ok(refused.message.includes(w.id));
  assert.equal(branch(s), s.base);
  assert.equal(claims(s).length, 1);
  const v = await setup({ actor: [{ write: { "src/a.js": "export const a = 12;\n" } }] });
  const ok = v.run("actor");
  assert.equal(ok.code, 0, ok.message);
  const state = snapshot(v.records), plan = loadPlan(state, ok.handoff.dispatch.plan);
  git(v.product, "update-ref", "refs/heads/" + v.cfg.branch, ok.handoff.product.base);
  writeJsonl(join(v.records, "owner/words.jsonl"), [w]);
  commitAll(v.records);
  const merge = integrateWave({ cfg: v.cfg, state, plan, apply: true });
  assert.equal(merge.ok, false);
  assert.ok(merge.message.includes(w.id), merge.message);
  assert.equal(branch(v), ok.handoff.product.base);
});

test("only the host can contribute a scope receipt even on a failed attempt", async () => {
  const s = await prepared("actor");
  writeFiles(s.ws, { "out/scope-change-receipt.json": "{}" });
  const result = s.record();
  assert.equal(result.code, 7, result.message);
  assert.equal(handoffs(s).some(h => h.role === "actor"), false);
  assert.doesNotMatch(git(s.records, "ls-tree", "-r", "--name-only", "HEAD"), /scope-change-receipt/);
  assert.deepEqual(claims(s), []);
});

test("record and confirmed cancellation cannot both settle the same prepared workspace", async () => {
  const s = await prepared("actor");
  let cancelled;
  const done = s.record(undefined, () => { cancelled ??= cancelCall(s.cfg, s.ws, { reason: "concurrent request" }); });
  assert.equal(cancelled.code, 7);
  assert.equal(done.code, 0, done.message);
  const manifest = JSON.parse(readFileSync(join(s.ws, "call.json")));
  assert.equal(manifest.recorded, true);
  assert.ok(!manifest.cancelled);
  assert.deepEqual(handoffs(s).filter(h => h.id === manifest.id), [done.handoff]);
  assert.deepEqual(claims(s), []);
});

test("a rename outside ownership requires both ends even if Git detects a single move", async () => {
  const s = await prepared("actor", "test -f docs/PURPOSE.md && test ! -e renamed");
  const old = "docs/PURPOSE.md";
  renameSync(join(s.wt, old), join(s.wt, "renamed"));
  writeFiles(s.wt, { "src/a.js": "export const a = 23;\n" });
  assert.equal(s.record(classification(["renamed"])).code, 7);
  const done = s.record(classification([old, "renamed"]));
  assert.equal(done.code, 0, done.message);
  assert.deepEqual(done.handoff.product.outside, [old, "renamed"]);
});
