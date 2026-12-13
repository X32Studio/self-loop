#!/usr/bin/env node
// D-0016, D-0060, D-0064, F-0016
import "./lib/unbind-git.mjs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { load, Stop } from "./call.mjs";
import { cli, need, parseArgs, UsageError } from "./lib/args.mjs";
import { inspectPatch, nextPatch, PATCH_LIMITS } from "./lib/patch-coverage.mjs";
import { reserveWriter, releaseWriter } from "./lib/write-reservation.mjs";
import { globMatch } from "./lib/plan-globs.mjs";
import { preparedIn } from "./lib/paseo-child.mjs";
import { indexOfTree, ownerTree } from "./records-check.mjs";
import { git, gitOk, run } from "./lib/git-plumbing.mjs";
import { HANDOFFS } from "./lib/handoff.mjs";
import { verifyProvenance, parseProvenanceHandoffs, validateLeadPatchHandoff } from "./lib/provenance.mjs";
import { appendJsonLines, commitRecords, recordsSnapshot, RecordsConflict } from "./lib/records-commit.mjs";

export { PATCH_LIMITS };
const USAGE = 'self-loop.mjs patch --records <dir> --reason "<why>" --verify "<cmd>" [--diff <file|-> | --files <p1,p2>] [--dry-run] [--json]';
const cleanEnv = env => Object.fromEntries(Object.entries(env).filter(([k]) => k !== "NODE_TEST_CONTEXT"));
const gitRun = (repo, argv, env, opts = {}) =>
  spawnSync("git", ["-C", repo, ...argv], { encoding: "utf8", maxBuffer: 1 << 28, env: { GIT_TERMINAL_PROMPT: "0", ...env }, ...opts });

function withNoGitMaintenance(env) {
  const out = cleanEnv(env), cur = Number(out.GIT_CONFIG_COUNT ?? 0), base = Number.isInteger(cur) && cur > 0 ? cur : 0;
  return {
    ...out,
    [`GIT_CONFIG_KEY_${base}`]: "gc.auto", [`GIT_CONFIG_VALUE_${base}`]: "0",
    [`GIT_CONFIG_KEY_${base + 1}`]: "maintenance.auto", [`GIT_CONFIG_VALUE_${base + 1}`]: "false",
    GIT_CONFIG_COUNT: String(base + 2),
  };
}

function normalizeRelPath(raw) {
  const p = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!p || p.startsWith("/") || p.split("/").includes("..")) throw new UsageError(`invalid relative path: ${raw}`);
  return p;
}

function readDiffInput({ diff, diffText, stdin, cwd }) {
  let raw;
  if (diffText !== null && diffText !== undefined) {
    if (typeof diffText !== "string") throw new UsageError("diffText must be a string");
    raw = diffText;
  } else if (diff === "-") {
    raw = stdin !== null && stdin !== undefined ? (Buffer.isBuffer(stdin) ? stdin.toString("utf8") : String(stdin)) : readFileSync(0, "utf8");
  } else if (typeof diff === "string" && diff.trim()) {
    try { raw = readFileSync(resolve(cwd, diff), "utf8"); } catch (e) { throw new UsageError(`cannot read --diff ${diff}: ${e.message}`); }
  } else throw new UsageError("--diff requires a file path or -");
  if (!raw.trim()) throw new UsageError("--diff input is empty");
  return raw;
}

function statusEntries(repo) {
  const out = spawnSync("git", ["-C", repo, "status", "--porcelain=v1", "-z", "--untracked-files=all"], { encoding: "utf8", maxBuffer: 1 << 28 });
  if (out.status !== 0) throw new Error(`git status failed: ${(out.stderr || "").trim()}`);
  const tracked = new Set(), untracked = new Set();
  for (let i = 0, tokens = out.stdout.split("\0").filter(Boolean); i < tokens.length; i++) {
    const code = tokens[i].slice(0, 2), path = tokens[i].slice(3);
    if (code === "??") untracked.add(path); else { tracked.add(path); if (/[RC]/.test(code)) tracked.add(tokens[++i]); }
  }
  return { tracked, untracked };
}

function runVerify(verifyCmd, cwd, env) {
  const r = spawnSync("sh", ["-c", verifyCmd], { cwd, encoding: "utf8", env, maxBuffer: 1 << 26 });
  if (r.status === 0) return null;
  const tail = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().slice(-600);
  return `--verify command exited ${r.status ?? -1}: ${verifyCmd}${tail ? `\n${tail}` : ""}`;
}

export function leadPatch(cfg, { reason, verify, files = null, diff = null, diffText = null, stdin = null, dryRun = false, cwd = process.cwd(), env = process.env, now = () => new Date() } = {}) {
  const fail = message => ({ ok: false, code: 2, message });
  if (typeof reason !== "string" || !reason.trim()) throw new UsageError("--reason must be non-empty");
  if (typeof verify !== "string" || !verify.trim()) throw new UsageError("--verify must be non-empty");
  const diffMode = (diff !== null && diff !== undefined) || (diffText !== null && diffText !== undefined);
  if (diffMode && files !== null && files !== undefined) throw new UsageError("--diff and --files cannot be combined");
  if (typeof diff === "string" && diff !== "-" && existsSync(resolve(cwd, diff)) && existsSync(cfg.workDir)
    && realpathSync(resolve(cwd, diff)).startsWith(realpathSync(cfg.workDir) + sep))
    return fail("use --diff - or a scratch file outside the workspace root");
  const rawDiff = diffMode ? readDiffInput({ diff, diffText, stdin, cwd }) : null;
  const cleanReason = reason.trim().replace(/\s+/g, " "), verifyCmd = verify.trim();
  const branchRes = spawnSync("git", ["-C", cfg.product, "symbolic-ref", "--short", "-q", "HEAD"], { encoding: "utf8" });
  const currentBranch = branchRes.status === 0 ? branchRes.stdout.trim() : "";
  if (!currentBranch) return fail("HEAD is detached; switch to the loop working branch before patching");
  if (!cfg.branch) return fail("loop.json has no working branch configured");
  if (cfg.protected.includes(currentBranch) || cfg.protected.includes(cfg.branch))
    return fail(`branch ${currentBranch} is protected; lead-patch is only allowed on the loop working branch`);
  if (currentBranch !== cfg.branch) return fail(`product is on ${currentBranch}, expected working branch ${cfg.branch}`);
  const handoffsDirty = spawnSync("git", ["-C", cfg.records, "status", "--porcelain=v1", "--", HANDOFFS], { encoding: "utf8" });
  if (!dryRun && handoffsDirty.status === 0 && handoffsDirty.stdout.trim())
    return fail(`${HANDOFFS} has uncommitted changes; commit or discard them first`);

  try {
    const { tracked, untracked } = statusEntries(cfg.product);
    if (diffMode && tracked.size) return fail("product repository has uncommitted tracked changes, commit or discard them before using --diff");
    const dirty = new Set([...tracked, ...untracked]);
    const selected = files?.length ? [...new Set(files.map(normalizeRelPath))].sort() : [...dirty].sort();
    if (!diffMode && !selected.length) return fail("no changed files in product repository");
    if (!diffMode && selected.some(p => !dirty.has(p))) return fail("requested file(s) have no uncommitted changes");
    const raw = rawDiff === null ? {} : { diffMode: true, diffSha256: createHash("sha256").update(rawDiff).digest("hex") };
    return preparePatch(cfg, { rawDiff, raw, selected, verifyCmd, cleanReason, currentBranch, dryRun, env, now });
  } catch (e) { return fail(e.message); }
}

function selectedTree(repo, base, selected, index, env) {
  const staged = { ...env, GIT_INDEX_FILE: index, GIT_LITERAL_PATHSPECS: "1" };
  const g = (...args) => run("git", ["--no-replace-objects", "-C", repo, ...args], { env: staged, encoding: "utf8" }).trim();
  g("read-tree", base);
  g("add", "-A", "--", ...selected);
  return g("write-tree");
}

function collision(product, base, files) {
  for (const path of files) {
    if (gitOk(product, "--no-replace-objects", "cat-file", "-e", base + ":" + path)) continue;
    const parts = path.split("/");
    for (let k = 1; k <= parts.length; k++) {
      const prefix = parts.slice(0, k).join("/"), st = lstatSync(join(product, prefix), { throwIfNoEntry: false });
      if (st && (k === parts.length || !st.isDirectory())) throw new Error("untracked file collision in product repository: " + prefix);
    }
  }
}

function validatePatch(cfg, snapshot, id, files) {
  const policy = JSON.parse(snapshot.read("loop.json") || "{}");
  if (policy.phase && policy.phase !== cfg.phase || policy.branch && policy.branch !== cfg.branch
      || policy.protected?.includes(cfg.branch) || git(cfg.product, "symbolic-ref", "-q", "HEAD") !== "refs/heads/" + cfg.branch)
    throw new RecordsConflict("working branch or phase changed, recheck the patch");
  const handoffs = parseProvenanceHandoffs(snapshot.read(HANDOFFS));
  if (nextPatch(handoffs, cfg.phase) !== id) throw new RecordsConflict("patch sequence changed, retry on the new head");
  const pending = ownerTree(snapshot).undecided;
  if (pending.length) throw new RecordsConflict("settle undecided owner words before unplanned patch: " + pending.map(w => w.id).join(", "));
  const current = policy.workDir ? { ...cfg, workDir: resolve(cfg.records, policy.workDir) } : cfg;
  for (const p of preparedIn(current, { includeStale: true })) {
    if (p.cancelled || p.recorded || p.deferred || handoffs.some(h => h.id === p.id)) continue;
    if (p.dispatch?.files?.some(pattern => files.some(path => globMatch(pattern, path))))
      throw new RecordsConflict("writer overlap with " + p.id + ", reconcile that attempt first");
  }
}

function preparePatch(cfg, { rawDiff, raw, selected, verifyCmd, cleanReason, currentBranch, dryRun, env, now }) {
  const { product, records, phase } = cfg;
  const base = git(product, "--no-replace-objects", "rev-parse", "HEAD");
  const handoffs = parseProvenanceHandoffs(recordsSnapshot(records).read(HANDOFFS));
  const id = nextPatch(handoffs, phase);
  const tmp = mkdtempSync(join(tmpdir(), "self-loop-lead-patch-"));
  const wt = raw.diffMode ? join(tmp, "wt") : product, gitEnv = { ...withNoGitMaintenance(env), GIT_NO_REPLACE_OBJECTS: "1" };
  const index = join(tmp, "index");
  let token, added = false, recorded = false;
  try {
    if (raw.diffMode) {
      const worktree = gitRun(product, ["worktree", "add", "-q", "--detach", wt, base], gitEnv);
      if (worktree.status !== 0) throw new Error("git worktree add failed: " + worktree.stderr);
      added = true;
      const apply = gitRun(wt, ["apply", "--index", "--whitespace=nowarn", "-"], gitEnv, { input: rawDiff });
      if (apply.status !== 0) throw new Error("git apply failed: " + apply.stderr);
    }
    const snapshotTree = () => raw.diffMode ? git(wt, "write-tree") : selectedTree(wt, base, selected, index, gitEnv);
    const tree = snapshotTree();
    const { files, stats } = inspectPatch(wt, base, tree);
    if (!raw.diffMode && JSON.stringify(files) !== JSON.stringify(selected)) throw new Error("actual patch paths differ from selected files");
    if (raw.diffMode) collision(product, base, files);
    const request = { records, product, role: "lead-patch", handoff: id, attempt: 1, files,
      validate({ head, productHead }) {
        if (productHead !== base) throw new RecordsConflict("product HEAD changed, retry the patch");
        validatePatch(cfg, recordsSnapshot(records, head), id, files);
        const proof = verifyProvenance({ repo: product, records, sha: base, cfg, mode: "base" });
        if (!proof.ok) throw new RecordsConflict(proof.reasons.join(", "));
        return true;
      } };
    token = reserveWriter(request);
    const error = runVerify(verifyCmd, wt, gitEnv);
    if (error) throw new Error(error);
    reserveWriter({ ...request, token });
    if (git(wt, "rev-parse", "HEAD") !== base || snapshotTree() !== tree
      || (raw.diffMode && (!gitOk(wt, "diff", "--quiet", "--") || statusEntries(product).tracked.size)))
      throw new RecordsConflict("patch changed during verification, restore the intended diff and retry");
    if (raw.diffMode) collision(product, base, files);
    inspectPatch(wt, base, tree);
    const verify = { command: verifyCmd, exit: 0 };
    const result = { ok: true, code: 0, dryRun, ...raw, branch: currentBranch };
    if (dryRun) return { ...result, base, files, lines: stats, verify };
    const commit = git(product, "--no-replace-objects", "commit-tree", tree, "-p", base, "-m", `loop(${phase}): lead-patch - ${cleanReason}`);
    const criticFiles = files.filter(p => cfg.owns?.critic?.some(path => path === p || p.startsWith(path.replace(/\/$/, "") + "/")));
    const entry = validateLeadPatchHandoff({ id, time: now().toISOString().slice(0, 19) + "Z", phase, role: "lead-patch",
      product: { base, commit }, files, lines: stats, reason: cleanReason, verify, audit: { violations: 0, tree }, criticFiles, ...raw });
    const branch = "refs/heads/" + currentBranch;
    git(product, "update-ref", branch, commit, base);
    try {
      const publication = commitRecords(records, snapshot => {
        validatePatch(cfg, snapshot, id, files);
        if (git(product, "rev-parse", "HEAD") !== commit) throw new RecordsConflict("product HEAD moved before patch publication");
        snapshot.add(HANDOFFS, appendJsonLines(snapshot.read(HANDOFFS), [entry]));
        if (snapshot.files.has("INDEX.md")) {
          const index = indexOfTree(records, snapshot.tree(), { before: snapshot });
          if (index !== snapshot.read("INDEX.md")) snapshot.add("INDEX.md", index);
        }
        return { message: `${cfg.commitPrefix ?? "self-loop"}: ${id} lead-patch` };
      });
      recorded = true;
      if (git(product, "rev-parse", "HEAD") !== commit) throw new Error(id + " recorded but HEAD changed, reconcile the checkout");
      git(product, "--literal-pathspecs", "restore", "--source=" + commit, "--staged", ...(raw.diffMode ? ["--worktree"] : []), "--", ...files);
      return { ...result, handoff: entry, recordsCommit: publication.commit };
    } catch (e) {
      if (recorded) throw e;
      git(product, "update-ref", branch, base, commit);
      throw new RecordsConflict("records commit failed (product commit rolled back): " + e.message);
    }
  } finally {
    if (added) gitRun(product, ["worktree", "remove", "--force", wt], gitEnv);
    rmSync(tmp, { recursive: true, force: true });
    if (token) releaseWriter(token, () => ({ token, kind: recorded ? "recorded" : "rollback" }));
  }
}

export function main(argv, { env = process.env, cwd = process.cwd(), stdin = null } = {}) {
  const args = parseArgs(argv);
  if (args._.length) throw new UsageError(USAGE);
  if ("diff" in args && "files" in args) throw new UsageError("--diff and --files cannot be combined");
  if ("diff" in args && !args.diff) throw new UsageError("--diff requires a file path or -");
  if ("dry-run" in args && args["dry-run"] !== "") throw new UsageError("--dry-run takes no value");
  if ("json" in args && args.json !== "") throw new UsageError("--json takes no value");
  need(args, "reason", "verify");
  const configPath = args.config ? resolve(cwd, args.config) : args.records ? join(resolve(cwd, args.records), "loop.json") : null;
  if (!configPath || !existsSync(configPath)) throw new UsageError(`--records or --config must name a loop.json (${USAGE})`);
  let cfg;
  try { cfg = load(configPath); } catch (e) { throw new UsageError(e instanceof Stop ? e.message : `${configPath}: ${e.message}`); }
  const files = args.files ? String(args.files).split(",").map(s => s.trim()).filter(Boolean) : null;
  const res = leadPatch(cfg, { reason: args.reason, verify: args.verify, files, diff: "diff" in args ? args.diff : null, stdin, dryRun: "dry-run" in args, cwd, env });
  if ("json" in args) console.log(JSON.stringify(res, null, 2));
  else if (!res.ok) console.error(`lead-patch: ${res.message}`);
  else if (res.dryRun) console.log(`lead-patch dry-run ok on ${res.branch} (${res.files.length} file(s), ${res.lines.total} line(s))`);
  else console.log(`${res.handoff.id} committed ${res.handoff.product.commit.slice(0, 7)} on ${res.branch} (records ${res.recordsCommit.slice(0, 7)})`);
  return res.code;
}

const invokedAsScript = () => {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
};
if (invokedAsScript()) cli(() => main(process.argv.slice(2)));
