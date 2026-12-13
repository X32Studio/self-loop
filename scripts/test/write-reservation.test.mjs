// F-0027, D-0059, D-0070, D-0072
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { releaseWriter, reserveWriter } from "../lib/write-reservation.mjs";
import { commitAll, git, initGitRepo, mkTmp, sha256, writeFiles } from "./helpers.mjs";

const approve = () => true;
const proof = (token, kind = "recorded") => () => ({ token, kind });

function fixture(t) {
  const root = mkTmp("writers-", t);
  const product = initGitRepo({ "src/main.js": "" }, { dir: join(root, "product") });
  const linked = join(root, "linked");
  git(product, "worktree", "add", "-q", "--detach", linked);
  const plans = { "plans/PL-0001.md": "One\n", "plans/PL-0002.md": "Two\n" };
  const records = initGitRepo(plans, { dir: join(root, "records") });
  const actor = { product, records, role: "actor", plan: "PL-0001", planDigest: sha256(plans["plans/PL-0001.md"]),
    package: "build", handoff: "R-0001-actor-build", attempt: 1, files: ["src/**/{main,util}.[jt]s"] };
  const peer = { ...actor, product: linked, plan: "PL-0002", planDigest: sha256(plans["plans/PL-0002.md"]),
    package: "next", handoff: "R-0002-actor-next", files: ["src/app/m*.js"] };
  const patch = { product: linked, records, role: "lead-patch", handoff: "LP-0001", attempt: 1, files: ["src/main.js"] };
  return { actor, peer, patch, root };
}

const moduleUrl = new URL("../lib/write-reservation.mjs", import.meta.url).href;
const worker = `
  import { readFileSync, writeFileSync } from "node:fs";
  import { reserveWriter, releaseWriter } from "${moduleUrl}";
  process.once("message", ({ input, mode, manifest }) => {
    try {
      if (mode === "release") {
        releaseWriter(input, () => ({ token: input, kind: "cancelled" }));
        return process.send({ released: true });
      }
      const token = reserveWriter({ ...input,
        recover: mode === "recover" ? () => JSON.parse(readFileSync(manifest, "utf8")) : undefined,
        validate({ claims }) {
          if (mode === "crash-in-check") process.kill(process.pid, "SIGKILL");
          return mode !== "capacity" || !claims.length;
        }
      });
      if (mode === "crash-before-manifest") process.kill(process.pid, "SIGKILL");
      if (mode === "crash-after-reserve") {
        writeFileSync(manifest, JSON.stringify({ token, kind: "launch-unknown" }));
        process.kill(process.pid, "SIGKILL");
      }
      process.send({ token });
    } catch (error) { process.send({ error: error.message }); }
  });
  process.send("ready");
`;

async function race(...requests) {
  const workers = requests.map(() => spawn(process.execPath, ["--input-type=module", "-e", worker], {
    stdio: ["ignore", "ignore", "inherit", "ipc"], timeout: 45_000,
  }));
  try {
    await Promise.all(workers.map(async child => assert.equal((await once(child, "message"))[0], "ready")));
    return await Promise.all(workers.map(async (child, i) => {
      let response;
      child.once("message", answer => { response = answer; });
      const exit = once(child, "exit");
      child.send(requests[i]);
      const [code, signal] = await exit;
      if (signal) return { signal };
      assert.equal(code, 0);
      assert.ok(response);
      return response;
    }));
  } finally {
    for (const child of workers) if (child.exitCode === null && !child.signalCode) child.kill();
  }
}

test("linked worktrees race before any manifest, excluding intersections and identical handoffs", async t => {
  const { actor, peer, patch } = fixture(t);
  const otherRecords = initGitRepo({ "plans/PL-0002.md": "Two\n" }, { t });
  for (const [candidate, reason] of [
    [peer, /overlap/],
    [{ ...peer, records: otherRecords }, /overlap/],
    [patch, /overlap/],
    [{ ...peer, handoff: actor.handoff, files: [] }, /handoff/],
  ]) {
    const results = await race({ input: actor }, { input: candidate });
    const won = results.filter(r => r.token);
    assert.equal(won.length, 1, JSON.stringify(results));
    assert.match(results.find(r => r.error).error, reason);
    const [winner] = won;
    assert.deepEqual(await race({ input: winner.token, mode: "release" }), [{ released: true }]);
  }
});

test("disjoint writers and readers progress, and current capacity sees reservation-only peers", async t => {
  const { actor, peer } = fixture(t);
  const other = { ...peer, files: ["docs/"] };
  const reader = { ...peer, role: "critic", handoff: "R-0002-critic", files: [] };
  const results = await race(...[actor, other, reader].map(input => ({ input })));
  assert.ok(results.every(r => r.token), JSON.stringify(results));
  const [a, b, c] = results;
  releaseWriter(b.token, proof(b.token, "rejected"));
  assert.throws(() => reserveWriter({ ...peer, validate: approve }), /overlap/);
  releaseWriter(c.token, proof(c.token, "deferred"));
  releaseWriter(a.token, proof(a.token));
  const capacity = await race(...[actor, other].map(input => ({ input, mode: "capacity" })));
  assert.equal(capacity.filter(r => r.token).length, 1);
  assert.match(capacity.find(r => r.error).error, /validation refused/);
});

test("a killed validator leaves no claim and competing recoverers cannot remove the successor lock", async t => {
  const { actor } = fixture(t);
  const [crashed] = await race({ input: actor, mode: "crash-in-check" });
  assert.equal(crashed.signal, "SIGKILL");
  const results = await race({ input: actor }, { input: actor }, { input: actor });
  assert.equal(results.filter(r => r.token).length, 1);
  assert.equal(results.filter(r => /handoff/.test(r.error)).length, 2);
});

test("a crash before manifest publication needs proven rollback and survives a failed retry", async t => {
  const { actor, root } = fixture(t);
  const input = { ...actor, ws: root };
  assert.deepEqual(await race({ input, mode: "crash-before-manifest" }), [{ signal: "SIGKILL" }]);
  const retry = { ...input, attempt: 2, validate: approve };
  const recover = ({ binding, pid, token }) => {
    assert.equal(binding.ws, root);
    assert.equal(binding.attempt, 1);
    assert.equal(binding.handoff, actor.handoff);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.throws(() => readFileSync(join(root, "call.json")), { code: "ENOENT" });
    return { token, kind: "rollback" };
  };
  assert.throws(() => reserveWriter({ ...retry, recover, validate: () => false }), /validation refused/);
  assert.throws(() => reserveWriter(retry), /already reserved/);
  const replacement = reserveWriter({ ...retry, recover });
  assert.deepEqual(reserveWriter({ ...retry, token: replacement }), replacement);
});

test("crashed publisher remains reserved until matching terminal evidence, even across retry and stale release", async t => {
  const { actor, peer, root } = fixture(t);
  const manifest = join(root, "host.json");
  const [crashed] = await race({ input: actor, mode: "crash-after-reserve", manifest });
  assert.equal(crashed.signal, "SIGKILL");
  const { token } = JSON.parse(readFileSync(manifest, "utf8"));
  const request = { input: { ...actor, attempt: 2 }, mode: "recover", manifest };
  for (const evidence of [null, { token: { ...token, id: "wrong" }, kind: "cancelled" }]) {
    if (evidence) writeFileSync(manifest, JSON.stringify(evidence));
    const [blocked] = await race(request);
    assert.match(blocked.error, /handoff/);
  }
  writeFileSync(manifest, JSON.stringify({ token, kind: "rollback" }));
  const [retry] = await race(request);
  assert.ok(retry.token);
  assert.notDeepEqual(retry.token, token);
  const [stale, conflict] = await race({ input: token, mode: "release" }, { input: peer });
  assert.match(stale.error, /stale/);
  assert.match(conflict.error, /overlap/);
  assert.throws(() => releaseWriter(retry.token, proof(token)), /terminal evidence/);
  assert.throws(() => releaseWriter(retry.token, proof(retry.token, "unknown")), /terminal evidence/);
  releaseWriter(retry.token, proof(retry.token, "cancelled"));
  assert.ok(reserveWriter({ ...peer, validate: approve }));
});

test("current validation is mandatory and pinned to fresh HEAD, plan bytes and exact attempt on every recheck", t => {
  const { actor, peer } = fixture(t);
  const { records, product } = actor;
  assert.throws(() => reserveWriter(actor), /validate callback/);
  for (const validate of [() => false, () => {}, () => ({ ok: false }), async () => true])
    assert.throws(() => reserveWriter({ ...actor, validate }), /validation refused/);
  assert.throws(() => reserveWriter({ ...actor, validate() { throw new Error("word hold"); } }), /word hold/);
  assert.throws(() => reserveWriter({ ...actor, plan: null, package: null, planDigest: null, validate: approve }), /committed plan/);
  assert.throws(() => reserveWriter({ ...actor, planDigest: peer.planDigest, validate: approve }), /digest changed/);
  assert.throws(() => reserveWriter({ ...actor, files: ["../x"], validate: approve }), /repository-relative/);
  for (const dir of [records, product]) {
    assert.throws(() => reserveWriter({ ...actor, validate() {
      writeFiles(dir, { "changed.txt": "new state" });
      commitAll(dir);
      return true;
    } }), /HEAD moved/);
  }
  const token = reserveWriter({ ...actor, validate({ claims, head, productHead, claim }) {
    assert.equal(head, git(records, "rev-parse", "HEAD"));
    assert.equal(productHead, git(product, "rev-parse", "HEAD"));
    assert.deepEqual(claims, []);
    claim.files.length = 0;
    return true;
  } });
  assert.throws(() => reserveWriter({ ...peer, validate: approve }), /overlap/);
  for (const edit of [{ attempt: 2 }, { package: "other" }, { files: [] }, { token: null }])
    assert.throws(() => reserveWriter({ ...actor, validate: approve, token, ...edit }), /mismatched/);
  assert.throws(() => reserveWriter({ ...actor, token, validate: () => false }), /validation refused/);
  assert.deepEqual(reserveWriter({ ...actor, token, validate: ({ claims }) => !claims.length }), token);
  releaseWriter(token, proof(token, "rollback"));
  assert.throws(() => reserveWriter({ ...actor, token, validate: approve }), /stale/);
});

test("LP paths are literal, including glob punctuation, and other products remain independent", t => {
  const { actor, patch } = fixture(t);
  const { product } = fixture(t).actor;
  assert.throws(() => reserveWriter({ ...patch, files: [], validate: approve }), /actual paths/);
  const literal = "src/[id].js";
  const token = reserveWriter({ ...patch, files: [literal], validate: approve });
  assert.throws(() => reserveWriter({ ...actor, files: ["src/*.js"], validate: approve }), /overlap/);
  assert.ok(reserveWriter({ ...actor, files: ["src/i.js"], validate: approve }));
  assert.ok(reserveWriter({ ...patch, files: [literal], product, validate: approve }));
  releaseWriter(token, proof(token));
});
