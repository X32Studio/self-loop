// F-0027, D-0070
import assert from "node:assert/strict";
import { chmodSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { authorityCut, recordsHistory } from "../lib/authority-cut.mjs";
import { HANDOFFS } from "../lib/handoff.mjs";
import { recordsSnapshot } from "../lib/records-commit.mjs";
import { renderPruneManifest } from "../lib/prune-tombstones.mjs";
import { commitAll, git, initGitRepo, makeHandoff, mkTmp, sha256, writeFiles } from "./helpers.mjs";

const policy = "loop.json", plan = "plans/PL-0001.md", words = "owner/words.jsonl";
const prior = '{"id":"first","text":"原话"}\n';
const head = repo => git(repo, "rev-parse", "HEAD");
const commit = (repo, files) => { writeFiles(repo, files); return commitAll(repo); };
const pin = (repo, rev = head(repo)) => ({ records: repo, head: rev });
function fixture(t, genesis = false) {
  const product = initGitRepo({ readme: "base" }, { t });
  const repo = initGitRepo(genesis ? {} : { [plan]: "contract", [words]: prior, [policy]: { product } }, { t });
  const expected = { schema: "self-loop-authority/v1", records: genesis ? null : head(repo), product: head(product) };
  const config = { product, authorityCut: expected };
  const activation = commit(repo, { [policy]: config });
  return { product, repo, config, activation, expected };
}

test("the first committed activation survives local overrides, replacements and later config changes", t => {
  const { repo, product, expected, activation, config } = fixture(t);
  const later = commit(repo, { [policy]: { ...config, phase: "later" } });
  writeFiles(repo, { [policy]: {} });
  git(repo, "replace", later, expected.records);
  const state = recordsSnapshot(repo, later);
  assert.deepEqual(authorityCut({ ...state, cfg: {} }), expected);
  assert.equal(authorityCut(state).activation, activation);
  assert.equal(authorityCut(pin(repo, expected.records)), null);
  git(repo, "replace", "-d", later);
  const moved = commit(repo, { [policy]: { product } });
  commit(repo, { [policy]: config });
  assert.throws(() => authorityCut(pin(repo, moved)), /removed/);
  assert.throws(() => authorityCut(pin(repo)), /removed/);
  assert.deepEqual(authorityCut(state), expected);
});

test("null is genesis only and an activation cannot point at a chosen ancestor or change later", t => {
  const genesis = fixture(t, true);
  assert.deepEqual(authorityCut(pin(genesis.repo)), genesis.expected);
  assert.equal(authorityCut(pin(genesis.repo)).hasRecord(policy), false);
  const { repo, product, expected } = fixture(t);
  const alternate = commit(product, { readme: "later" });
  commit(repo, { [policy]: { product, authorityCut: { ...expected, product: alternate } } });
  assert.throws(() => authorityCut(pin(repo)), /moved/);
  for (const records of [null, expected.records, "HEAD"]) {
    const wrong = initGitRepo({ readme: "different" }, { t });
    commit(wrong, { [policy]: { product, authorityCut: { ...expected, records } } });
    assert.throws(() => authorityCut(pin(wrong)), /parent/);
  }
});

test("missing originals, shallow clones, duplicate keys and forked activation histories fail closed", t => {
  const { repo, expected, activation, config } = fixture(t);
  const clone = join(mkTmp("history-", t), "shallow");
  git(repo, "clone", "--quiet", "--depth=1", "file://" + repo, clone);
  assert.throws(() => authorityCut(pin(clone)), /restore-history.*shallow/);
  const other = initGitRepo({ other: "repository" }, { t });
  assert.throws(() => authorityCut({ ...pin(repo), product: other }), /restore-history/);
  const tree = git(repo, "rev-parse", activation + "^{tree}");
  const fork = git(repo, "commit-tree", tree, "-p", expected.records, "-m", "independent");
  const merge = git(repo, "commit-tree", tree, "-p", activation, "-p", fork, "-m", "merge");
  assert.throws(() => authorityCut(pin(repo, merge)), /restore-history.*forked/);
  commit(repo, { [policy]: '{"authorityCut":null,' + JSON.stringify(config).slice(1) });
  assert.throws(() => authorityCut(pin(repo)), /duplicate/);
});

test("membership requires the same original path, mode, bytes, complete log prefix and product ancestry", t => {
  const { repo, product, activation, expected } = fixture(t);
  const fresh = commit(product, { readme: "semantic suffix" });
  git(product, "replace", expected.product, fresh);
  const revision = commit(repo, { [plan]: "changed", "plans/PL-0002.md": "contract", [words]: prior + prior });
  chmodSync(join(repo, plan), 0o755);
  commit(repo, { [plan]: "contract" });
  const cut = authorityCut(pin(repo));
  assert.equal(cut.hasRecord(plan, activation), true);
  assert.equal(cut.hasRecord(plan, revision), false);
  assert.equal(cut.hasRecord(plan), false);
  assert.equal(cut.hasRecord("plans/PL-0002.md"), false);
  assert.equal(cut.prefixLength(words), Buffer.byteLength(prior));
  assert.equal(cut.hasProduct(expected.product), true);
  assert.equal(cut.hasProduct(fresh), false);
  assert.equal(cut.hasProduct("HEAD"), false);
  commit(repo, { [words]: prior.replace("first", "later") + prior });
  assert.throws(() => authorityCut(pin(repo)).prefixLength(words), /prefix/);
  rmSync(join(repo, plan));
  symlinkSync("contract", join(repo, plan));
  commitAll(repo);
  assert.equal(authorityCut(pin(repo)).hasRecord(plan), false);
});

test("first publications, original blobs and append rows are batched across a long pinned history", t => {
  const { repo, expected } = fixture(t);
  const rows = [];
  let ledger = "";
  for (let round = 1; round <= 45; round++) {
    const parent = head(repo), h = makeHandoff({ round, view: parent });
    ledger += JSON.stringify(h) + "\n";
    const commitId = commit(repo, { [h.record]: h.id, [HANDOFFS]: ledger });
    rows.push({ handoff: h, parent, commit: commitId });
  }
  const state = pin(repo), log = join(mkTmp("trace-", t), "git.jsonl");
  const previous = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = log;
  try {
    const cut = authorityCut(state);
    cut.preload(rows.map(r => r.handoff.record));
    for (const row of rows) {
      const { handoff: h, parent, commit } = row;
      assert.deepEqual(authorityCut({ ...state }), expected);
      assert.deepEqual(cut.firstPublication(h.record), { commit, parent });
      assert.deepEqual(cut.handoff(h.id), row);
      assert.equal(cut.original(h.record).toString(), h.id);
    }
  } finally {
    if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previous;
  }
  const starts = readFileSync(log, "utf8").trim().split("\n").map(JSON.parse).filter(r => r.event === "start");
  t.diagnostic("Git processes for 45 publications: " + starts.length);
  assert.ok(starts.length > 0 && starts.length <= 10, JSON.stringify(starts.map(r => r.argv)));
});

test("archived evidence needs the original blob and a verifiable file or tree tombstone", t => {
  const { repo } = fixture(t);
  const dir = "evidence/0001/reviewer-frame-1/out", path = dir + "/proposal.json", content = "{}\n";
  const originCommit = commit(repo, { [path]: content });
  const treeSha = git(repo, "rev-parse", originCommit + ":" + dir);
  const tomb = "prune/PR-0001.md";
  const manifest = rows => renderPruneManifest({ prId: "PR-0001", baseCommit: originCommit, ...rows });
  rmSync(join(repo, path));
  commitAll(repo);
  const read = () => authorityCut(pin(repo)).original(path).toString();
  assert.throws(read, /unverified/);
  for (const sha of [sha256("wrong"), sha256(content)]) {
    commit(repo, { [tomb]: manifest({ prunedFiles: [{ path, originCommit, sha256: sha, bytes: 3 }] }) });
    if (sha === sha256(content)) assert.equal(read(), content);
    else assert.throws(read, /unverified/);
  }
  for (const tree of [treeSha, "f".repeat(40)]) {
    commit(repo, { [tomb]: manifest({ prunedTrees: [{ dirPath: dir, originCommit, treeSha: tree, bytes: 3, fileCount: 1 }] }) });
    if (tree === treeSha) assert.equal(read(), content);
    else assert.throws(read, /unverified/);
  }
});

test("malformed pre-activation policy cannot conceal activation, including escaped keys", t => {
  const repo = initGitRepo({ [policy]: "{broken" }, { t });
  commit(repo, { [policy]: "null" });
  const repaired = commit(repo, { [policy]: { phase: "v1" } });
  const ambiguous = commit(repo, { [policy]: String.raw`{"authority\u0043ut":` });
  commit(repo, { [policy]: {} });
  assert.throws(() => authorityCut(pin(repo)));
  assert.throws(() => authorityCut(pin(repo, ambiguous)));
  assert.equal(authorityCut(pin(repo, repaired)), null);
  const active = fixture(t);
  commit(active.repo, { [policy]: "{broken" });
  commit(active.repo, { [policy]: active.config });
  assert.throws(() => authorityCut(pin(active.repo)));
});

test("a shared graph cannot introduce a sibling publication or expose a later revision", t => {
  const { repo, activation } = fixture(t);
  const side = commit(repo, { [plan]: "side", "side.md": "side" });
  const tree = git(repo, "rev-parse", activation + "^{tree}");
  const sibling = git(repo, "commit-tree", tree, "-p", activation, "-m", "other");
  const merge = git(repo, "commit-tree", tree, "-p", sibling, "-p", side, "-m", "merge");
  const history = recordsHistory({ records: repo, revision: merge });
  const cut = authorityCut(pin(repo, sibling));
  assert.equal(cut.firstPublication("side.md"), null);
  assert.equal(cut.ancestor(side), false);
  assert.throws(() => cut.bytesAt(plan, side));
  assert.equal(recordsHistory({ records: repo, revision: sibling }).modified(plan), false);
  assert.equal(history.modified(plan), true);
  for (const rev of [side, sibling, merge]) {
    const snap = history.snapshot(rev), expected = recordsSnapshot(repo, rev);
    assert.deepEqual(snap.entries, expected.entries);
    assert.deepEqual(snap.modes, expected.modes);
    for (const path of expected.files) assert.deepEqual(snap.bytes(path), expected.bytes(path));
  }
  assert.deepEqual([...history.events(path => path === "side.md")].map(row => [row.commit, row.changes[0][1]?.toString()]), [[side, "side"], [merge, undefined]]);
});
