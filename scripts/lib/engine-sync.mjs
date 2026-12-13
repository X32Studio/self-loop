// F-0027, D-0070, D-0072
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { authorityCut } from "./authority-cut.mjs";
import { git, gitOk } from "./git-plumbing.mjs";
import { HANDOFFS, parseHandoffs, parseUniqueJSON } from "./handoff.mjs";
import { sha } from "./owner-words-core.mjs";
import { preparedIn } from "./paseo-child.mjs";
import { treeEntries } from "./records-stage.mjs";
import { verifyProvenance } from "./provenance.mjs";

const engines = { shared: "shared", reviewer: "frame-reviewer", actor: "actor", critic: "critic", judge: "judge" };
const requireThat = (ok, message) => { if (!ok) throw new Error(message); };
const pair = (records, product) => ({ schema: "self-loop-authority/v1", records, product });
const config = state => parseUniqueJSON(state.read("loop.json"));
const asset = name => readFileSync(new URL("../../assets/brief-" + name + ".md", import.meta.url));
const regular = (state, path) => state.modes.get(path)?.mode === "100644";

function paths(cfg) {
  const paths = Object.entries(engines).map(([role, name]) => {
    const path = cfg.briefs?.[role] ?? "engines/" + name + ".md";
    requireThat(typeof path === "string" && /^engines\/[\w.-]+\.md$/.test(path), "invalid brief path for " + role);
    return { role, name, path };
  });
  requireThat(new Set(paths.map(p => p.path)).size === paths.length, "duplicate engine paths");
  return paths;
}

export function initEngines(records, product, cfg) {
  const head = releaseTip(product);
  cfg.authorityCut = pair(null, head);
  cfg.engineDigests = {};
  const files = [];
  for (const { role, name, path } of paths(cfg)) {
    const bytes = asset(name);
    mkdirSync(dirname(join(records, path)), { recursive: true });
    writeFileSync(join(records, path), bytes, { flag: "wx" });
    cfg.briefs[role] = path;
    cfg.engineDigests[role] = sha(bytes);
    files.push(path);
  }
  return files;
}

function releaseTip(product, branch) {
  requireThat(realpathSync(git(product, "rev-parse", "--show-toplevel")) === realpathSync(product), "expected product root");
  requireThat(git(product, "rev-parse", "--is-shallow-repository") === "false", "restore-history: shallow product");
  const ref = branch ? "refs/heads/" + branch : "HEAD";
  if (branch) git(product, "check-ref-format", ref);
  requireThat(gitOk(product, "--no-replace-objects", "rev-parse", "--verify", ref + "^{commit}"),
    "commit an initial verified product base before activation or init: " + ref);
  const tip = git(product, "--no-replace-objects", "rev-parse", "--verify", ref + "^{commit}");
  git(product, "--no-replace-objects", "rev-list", "--count", tip, "--");
  return tip;
}

function ready(before, cfg) {
  const records = before.records, product = resolve(records, cfg.product);
  requireThat(realpathSync(product) !== records, "product and records must be distinct repositories");
  const tip = releaseTip(product, cfg.branch);
  requireThat(!cfg.records || realpathSync(resolve(records, cfg.records)) === records, "records path must resolve to this repository");
  requireThat(before.modes.get("loop.json")?.mode === "100644"
    && (!before.modes.has("records.json") || regular(before, "records.json")), "expected regular policy files");
  if (before.files.has("records.json")) parseUniqueJSON(before.read("records.json"));
  const claims = join(git(product, "rev-parse", "--path-format=absolute", "--git-common-dir"), "self-loop-writers/claims.json");
  if (existsSync(claims)) {
    const active = parseUniqueJSON(readFileSync(claims, "utf8"));
    requireThat(Array.isArray(active) && active.length === 0, "reconcile unresolved writer reservations before activation");
  }
  if (cfg.workDir) {
    const ids = new Set(parseHandoffs(before.read(HANDOFFS)).map(h => h.id));
    const prepared = preparedIn({ ...cfg, records, product, workDir: resolve(records, cfg.workDir) }, { includeStale: true });
    requireThat(!prepared.some(p => !p.recorded && !p.cancelled && !p.deferred && !ids.has(p.id)),
      "resolve or cancel outstanding preparations before activation");
  }
  const proof = verifyProvenance({ repo: product, records, sha: tip, branch: cfg.branch, cfg });
  requireThat(proof.ok, "previous provenance failed: " + proof.reasons.join(", "));
  requireThat(git(records, "rev-parse", "HEAD") === before.head, "records moved during activation, retry");
  return tip;
}

export function migration(before, { sync = false, authorized = {}, checkClean = false } = {}) {
  const cfg = config(before), cut = authorityCut(before);
  const next = { ...cfg, briefs: { ...cfg.briefs }, engineDigests: {} };
  const writes = new Map(), preview = [];
  const blocked = [];
  for (const { role, name, path } of paths(cfg)) {
    const template = asset(name), digest = sha(template);
    const present = before.modes.has(path);
    requireThat(!present || regular(before, path), "not a regular brief: " + path);
    const current = present ? sha(before.bytes(path)) : null;
    const custom = current && authorized[role] === current;
    const target = custom ? current : digest;
    next.briefs[role] = path;
    next.engineDigests[role] = target;
    preview.push({ path, current, target });
    if (current === target) continue;
    if (present && !(cut && cfg.engineDigests?.[role] === current && !custom && sync)) blocked.push(path);
    else writes.set(path, template);
  }
  if (blocked.length) throw new Error("customized engines require an admitted migration: " + JSON.stringify(preview));
  if (checkClean) {
    const changes = git(before.records, "--no-optional-locks", "status", "--porcelain", "--untracked-files=all",
      "--", "loop.json", "records.json", "engines", ".githooks", "INDEX.md");
    requireThat(!changes, "commit or restore local policy changes before migration: " + changes);
  }
  if (!sync && !cut) next.authorityCut = pair(before.head, ready(before, cfg));
  if (!isDeepStrictEqual(next, cfg)) writes.set("loop.json", Buffer.from(JSON.stringify(next, null, 2) + "\n"));
  return { writes, preview, authorityCut: next.authorityCut };
}

export function engineProblems(state) {
  try {
    const cut = authorityCut(state);
    if (!cut) return [];
    const cfg = parseUniqueJSON(cut.bytesAt("loop.json").toString());
    const modes = treeEntries(state.records, state.head ?? state.revision);
    const original = parseUniqueJSON(cut.bytesAt("loop.json", cut.activation).toString());
    requireThat(isDeepStrictEqual(cfg.briefs, original.briefs), "brief pointers changed after activation");
    for (const { role, name, path } of paths(cfg)) {
      const actual = cut.bytesAt(path);
      requireThat(cfg.briefs?.[role] === path && actual && modes.get(path)?.mode === "100644", "missing configured engine " + path);
      const digest = sha(actual);
      requireThat(digest === cfg.engineDigests?.[role] && (digest === original.engineDigests?.[role] || digest === sha(asset(name))),
        "engine digest mismatch at " + path);
    }
    return [];
  } catch (e) { return [{ rule: "authority-engine", path: "loop.json", detail: e.message }]; }
}
