// F-0027, D-0059, D-0070, D-0072, design/write-reservation.md#ownership
import "./unbind-git.mjs";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { git, run } from "./git-plumbing.mjs";
import { fileOverlap, globMatch, validateGlob } from "./plan-globs.mjs";

const HOST = Buffer.from(hostname()).toString("base64url");
const WAIT_MS = 30_000, POLL_MS = 15;
const PATCH = "lead-patch";
const TERMINAL = new Set(["rollback", "recorded", "rejected", "deferred", "cancelled"]);
const commonDir = repo => realpathSync(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"));
const headOf = repo => git(repo, "--no-replace-objects", "rev-parse", "--verify", "HEAD^{commit}");
const text = s => typeof s === "string" && s.trim().length > 0;

function reapMutex(lock) {
  try {
    const [owner] = readdirSync(lock);
    if (!owner) return;
    const [host, pid] = owner.split(".");
    if (host !== HOST || !/^[1-9]\d*$/.test(pid)) return;
    try { process.kill(Number(pid), 0); }
    catch (error) { if (error.code === "ESRCH") unlinkSync(join(lock, owner)); }
  } catch (error) { if (error.code !== "ENOENT") throw error; }
}

function underMutex(dir, action) {
  const lock = join(dir, "lock"), owner = [HOST, process.pid, randomUUID()].join(".");
  const wait = new Int32Array(new SharedArrayBuffer(4)), end = performance.now() + WAIT_MS;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const pending = mkdtempSync(join(dir, "pending-"));
  try {
    writeFileSync(join(pending, owner), "");
    for (;;) {
      try { renameSync(pending, lock); break; }
      catch (error) { if (!["ENOTEMPTY", "EEXIST"].includes(error.code)) throw error; }
      reapMutex(lock);
      if (performance.now() >= end) throw new Error(`writer reservation busy at ${lock}, retry after current validation`);
      Atomics.wait(wait, 0, 0, POLL_MS);
    }
  } catch (error) {
    rmSync(pending, { recursive: true, force: true });
    throw error;
  }
  try { return action(); }
  finally { unlinkSync(join(lock, owner)); }
}

function transaction(common, update) {
  const dir = join(common, "self-loop-writers"), file = join(dir, "claims.json");
  return underMutex(dir, () => {
    let claims;
    try { claims = JSON.parse(readFileSync(file, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; claims = []; }
    if (!Array.isArray(claims)) throw new Error(`invalid writer registry at ${file}`);
    const { next, result } = update(claims);
    if (next) {
      const tmp = join(dir, `claims-${randomUUID()}.tmp`);
      try {
        writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: "wx", flush: true });
        renameSync(tmp, file);
      } finally { rmSync(tmp, { force: true }); }
    }
    return result;
  });
}

function binding({ records, role, plan = null, planDigest = null, package: pkg = null, handoff, attempt, files, ws = null }) {
  if (!text(handoff) || !text(role) || !(text(attempt) || (Number.isSafeInteger(attempt) && attempt > 0)) || !Array.isArray(files))
    throw new Error("writer reservation requires handoff, role, attempt and files");
  if (plan !== null || planDigest !== null || pkg !== null || role === "actor" || role === "critic") {
    if (!/^PL-\d{4}$/.test(plan) || !text(pkg) || !/^[0-9a-f]{64}$/.test(planDigest))
      throw new Error("writer reservation requires committed plan, package and planDigest");
  }
  if (role === PATCH && !files.length) throw new Error("lead-patch requires actual paths");
  const paths = [...files].sort();
  for (const path of paths) {
    if (role === PATCH) {
      if (!text(path) || path.includes("\0") || path.split("/").some(s => !s || s === "." || s === ".."))
        throw new Error("lead-patch requires literal repository paths");
    } else validateGlob(path);
  }
  return { records: commonDir(records), role, plan, planDigest, package: pkg, handoff, attempt, files: paths, ws: ws && realpathSync(ws) };
}

function overlap(a, b) {
  if (a.role !== PATCH && b.role !== PATCH) return fileOverlap(a.files, b.files)?.left;
  const [patch, other] = a.role === PATCH ? [a, b] : [b, a];
  return patch.files.find(path => other.files.some(f => other.role === PATCH ? f === path : globMatch(f, path)));
}

function proven(claim, check) {
  const evidence = check(structuredClone(claim));
  return TERMINAL.has(evidence?.kind) && isDeepStrictEqual(evidence.token, claim.token);
}

function validateCurrent(input, claim, claims) {
  const { records, product } = input, { plan, planDigest } = claim;
  const head = headOf(records), productHead = headOf(product);
  if (plan) {
    const bytes = run("git", ["-C", records, "--no-replace-objects", "cat-file", "blob", `${head}:plans/${plan}.md`]);
    if (createHash("sha256").update(bytes).digest("hex") !== planDigest)
      throw new Error(`writer plan digest changed for ${plan}, reprepare from current HEAD`);
  }
  if (input.validate(structuredClone({ head, productHead, claim, claims })) !== true)
    throw new Error(`current writer validation refused ${claim.handoff}`);
  if (head !== headOf(records) || productHead !== headOf(product))
    throw new Error("HEAD moved during writer validation, retry from current state");
}

export function reserveWriter(input) {
  if (typeof input?.validate !== "function") throw new Error("writer reservation requires a synchronous validate callback");
  const common = commonDir(input.product);
  return transaction(common, claims => {
    const requested = binding(input);
    const checking = Object.hasOwn(input, "token");
    const own = checking && claims.find(c => isDeepStrictEqual(c.token, input.token));
    if (checking && (!own || !isDeepStrictEqual(own.binding, requested)))
      throw new Error(`stale or mismatched writer reservation for ${requested.handoff}`);
    const peers = claims.filter(c => c !== own && !(input.recover && proven(c, input.recover)));
    for (const peer of peers) {
      const held = peer.binding;
      if (held.handoff === requested.handoff) throw new Error(`writer handoff ${held.handoff} already reserved`);
      const path = overlap(requested, held);
      if (path) throw new Error(`writer overlap with ${held.handoff} on ${path}, reconcile that attempt first`);
    }
    validateCurrent(input, requested, peers);
    if (own) return { next: peers.length + 1 === claims.length ? null : [...peers, own], result: own.token };
    const token = { common, id: randomUUID() };
    const claim = { binding: requested, token, pid: process.pid, host: hostname() };
    return { next: [...peers, claim], result: token };
  });
}

export function releaseWriter(token, terminal) {
  if (!text(token?.common) || !text(token.id) || commonDir(token.common) !== token.common)
    throw new Error("invalid writer token");
  return transaction(token.common, claims => {
    const own = claims.find(c => isDeepStrictEqual(c.token, token));
    if (!own) throw new Error("stale writer token, check the current attempt");
    if (typeof terminal !== "function" || !proven(own, terminal))
      throw new Error("writer release requires terminal evidence matching this attempt token");
    return { next: claims.filter(c => c !== own), result: true };
  });
}
