// F-0020, P-0023, D-0057, D-0069, D-0016, R-0060-judge-frame-doc-system
import { extractMonoSubsystems, verifyDrawioParity } from "./drawio-check.mjs";
import { globMatch, validateGlob } from "./plan-globs.mjs";
import { gitRaw, SHORT_SHA_LEN, SsotConfigError } from "./ssot-git.mjs";

const DEFAULT_IGNORE_CODE_GLOBS = Object.freeze(["**/*.test.*", "**/*.spec.*", "**/__tests__/**", "**/fixtures/**"]);
const DEFAULT_BANNED_PRODUCT_DIRS = Object.freeze(["design", "decisions"]);

const MONO_KEYS = new Set(["codeGlobs", "ignoreCodeGlobs", "productDocsDir", "ignoreDocGlobs", "bannedProductDirs", "recordsDesignDir"]);
const isObj = v => v !== null && typeof v === "object" && !Array.isArray(v);
const isSafeRelPath = p => typeof p === "string" && p.length > 0 && !p.startsWith("/") && !p.endsWith("/")
  && !p.includes("\\") && !p.includes("\0") && !/[\n\r]/.test(p) && !p.includes("//")
  && p.split("/").every(s => s !== "" && s !== "." && s !== "..");

function validateGlobList(list, label, required, fail) {
  if (!Array.isArray(list) || (required && !list.length)) fail(`${label} must be ${required ? "a non-empty " : "an "}array of globs`);
  for (const g of list) { try { validateGlob(g); } catch (e) { fail(`${label} invalid glob ${JSON.stringify(g)}: ${e.message}`); } }
  return [...list];
}

export function validateMonoContractSchema(raw, source = "monoContract") {
  const fail = msg => { throw new SsotConfigError(`${source} ${msg}`); };
  if (!isObj(raw)) fail("must be an object");
  for (const k of Object.keys(raw)) if (!MONO_KEYS.has(k)) fail(`has unknown field "${k}"`);
  const codeGlobs = validateGlobList(raw.codeGlobs, "codeGlobs", true, fail);
  const ignoreCodeGlobs = validateGlobList(raw.ignoreCodeGlobs ?? [...DEFAULT_IGNORE_CODE_GLOBS], "ignoreCodeGlobs", false, fail);
  const productDocsDir = raw.productDocsDir ?? "docs";
  if (!isSafeRelPath(productDocsDir)) fail(`productDocsDir must be a safe repo-relative path, got ${JSON.stringify(productDocsDir)}`);
  const ignoreDocGlobs = validateGlobList(raw.ignoreDocGlobs ?? [], "ignoreDocGlobs", false, fail);
  const rawBanned = raw.bannedProductDirs ?? [...DEFAULT_BANNED_PRODUCT_DIRS];
  if (!Array.isArray(rawBanned) || !rawBanned.every(isSafeRelPath)) fail("bannedProductDirs must be an array of safe repo-relative directory paths");
  const recordsDesignDir = raw.recordsDesignDir ?? "design";
  if (!isSafeRelPath(recordsDesignDir)) fail(`recordsDesignDir must be a safe repo-relative path, got ${JSON.stringify(recordsDesignDir)}`);
  return { codeGlobs, ignoreCodeGlobs, productDocsDir, ignoreDocGlobs, bannedProductDirs: [...rawBanned], recordsDesignDir };
}

function listTrackedFiles(repo, sha) {
  const ls = gitRaw(repo, ["ls-tree", "-r", "--name-only", "-z", sha]);
  if (ls.status !== 0) return null;
  return ls.stdout.split("\0").filter(Boolean);
}

function readBlueprintStatuses(records) {
  if (!records) return null;
  if (gitRaw(records, ["cat-file", "-e", "HEAD:metrics/blueprint.jsonl"]).status !== 0) return new Map();
  const show = gitRaw(records, ["show", "HEAD:metrics/blueprint.jsonl"]);
  if (show.status !== 0) return new Map();
  const latest = new Map();
  for (const line of show.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row.feature === "string" && typeof row.status === "string") latest.set(row.feature, row.status);
    } catch {}
  }
  return latest;
}

function resolveExtTarget(extRepos, name) {
  if (!extRepos) return null;
  const target = extRepos instanceof Map ? extRepos.get(name) : (Object.hasOwn(extRepos, name) ? extRepos[name] : null);
  if (!target) return null;
  if (typeof target === "string") return { gitTop: target, prefix: "" };
  return target.gitTop ? { gitTop: target.gitTop, prefix: target.prefix ?? "" } : null;
}

export function verifyMonoContract({ product, records = null, extRepos = null, sha, entry, monoText, drawioText = null }) {
  const entryId = entry?.id ?? "mono";
  const doc = entry?.doc ?? "docs/MONO.md";
  const repo = entry?.repo ?? "product";
  const mode = entry?.mode ?? "same-batch";
  const shortSha = typeof sha === "string" ? sha.slice(0, SHORT_SHA_LEN) : "HEAD";
  const failures = [], drift = [], warnings = [];

  if (entry?.diagram) {
    if (drawioText === null || drawioText === undefined) {
      failures.push({ entryId, kind: "drawio-missing-file", code: "drawio-missing-file", doc: entry.diagram,
        detail: `${entry.diagram} is missing at ${shortSha}` });
    } else {
      const parity = verifyDrawioParity({ monoText, drawioText, monoPath: doc, drawioPath: entry.diagram });
      for (const f of parity.failures) failures.push({ entryId, ...f });
      for (const w of parity.warnings) warnings.push({ entryId, ...w });
    }
  }

  if (!entry?.monoContract) return { ok: failures.length === 0, failures, drift, warnings };

  const mc = {
    codeGlobs: entry.monoContract.codeGlobs ?? [],
    ignoreCodeGlobs: entry.monoContract.ignoreCodeGlobs ?? [...DEFAULT_IGNORE_CODE_GLOBS],
    productDocsDir: entry.monoContract.productDocsDir ?? "docs",
    ignoreDocGlobs: entry.monoContract.ignoreDocGlobs ?? [],
    bannedProductDirs: entry.monoContract.bannedProductDirs ?? [...DEFAULT_BANNED_PRODUCT_DIRS],
    recordsDesignDir: entry.monoContract.recordsDesignDir ?? "design",
  };
  const tracked = listTrackedFiles(product, sha || "HEAD");
  if (!tracked) {
    failures.push({ entryId, kind: "mono-git-error", code: "mono-git-error", doc, detail: `git ls-tree failed for ${product} at ${shortSha}` });
    return { ok: false, failures, drift, warnings };
  }
  const trackedSet = new Set(tracked);
  const mono = extractMonoSubsystems(monoText);

  const validCodePatterns = [];
  for (const row of mono.implemented) {
    for (const pattern of row.codeModules) {
      let matched = false;
      try {
        validateGlob(pattern);
        validCodePatterns.push(pattern);
        matched = trackedSet.has(pattern) || tracked.some(f => globMatch(pattern, f));
      } catch {
        matched = false;
      }
      if (!matched) {
        failures.push({ entryId, kind: "mono-missing-module", code: "mono-missing-module", doc, subsystemId: row.id, pattern,
          detail: `${doc} [IMPLEMENTED] subsystem "${row.id}" references "${pattern}" matching 0 tracked files at ${shortSha}` });
      }
    }
  }

  const repoFilesCache = new Map();
  const repoHas = (key, target, relPath) => {
    if (!repoFilesCache.has(key)) {
      const list = listTrackedFiles(target.gitTop, "HEAD");
      repoFilesCache.set(key, list ? new Set(list) : null);
    }
    const set = repoFilesCache.get(key);
    if (!set) return false;
    const full = target.prefix ? `${target.prefix}/${relPath}` : relPath;
    return set.has(full);
  };

  const indexedProductSpecs = new Set();
  for (const spec of mono.specs) {
    const specRepo = spec.repo || "product";
    if (specRepo === "product") {
      indexedProductSpecs.add(spec.path);
      if (!trackedSet.has(spec.path)) {
        failures.push({ entryId, kind: "mono-missing-spec", code: "mono-missing-spec", doc, repo: "product", path: spec.path,
          detail: `${doc} §3 spec "${spec.path}" (Repo=product) is missing at ${shortSha}` });
      }
    } else if (specRepo === "records") {
      if (!records) continue;
      if (!repoHas("records", { gitTop: records, prefix: "" }, spec.path)) {
        failures.push({ entryId, kind: "mono-missing-spec", code: "mono-missing-spec", doc, repo: "records", path: spec.path,
          detail: `${doc} §3 spec "${spec.path}" (Repo=records) is missing in records HEAD` });
      }
    } else {
      const ext = resolveExtTarget(extRepos, specRepo);
      if (!ext) continue;
      if (!repoHas(`ext:${specRepo}`, ext, spec.path)) {
        failures.push({ entryId, kind: "mono-missing-spec", code: "mono-missing-spec", doc, repo: specRepo, path: spec.path,
          detail: `${doc} §3 spec "${spec.path}" (Repo=${specRepo}) is missing in ${specRepo} HEAD` });
      }
    }
  }

  const docsPrefix = `${mc.productDocsDir}/`;
  for (const f of tracked) {
    if (f.startsWith(docsPrefix) && f.endsWith(".md") && f !== doc
        && !mc.ignoreDocGlobs.some(g => globMatch(g, f)) && !indexedProductSpecs.has(f)) {
      failures.push({ entryId, kind: "mono-orphan-doc", code: "mono-orphan-doc", doc, path: f,
        detail: `orphan doc "${f}" under ${docsPrefix} is not listed in ${doc} §3` });
    }
  }

  for (const dir of mc.bannedProductDirs) {
    const prefix = `${dir}/`;
    for (const f of tracked) {
      if (f.startsWith(prefix)) {
        failures.push({ entryId, kind: "mono-banned-product-dir", code: "mono-banned-product-dir", doc, dir, path: f,
          detail: `tracked file "${f}" sits in banned product directory "${prefix}"` });
      }
    }
  }

  const unregistered = [];
  for (const f of tracked) {
    if (!mc.codeGlobs.some(g => globMatch(g, f))) continue;
    if (mc.ignoreCodeGlobs.some(g => globMatch(g, f))) continue;
    if (!validCodePatterns.some(p => p === f || globMatch(p, f))) unregistered.push(f);
  }
  if (unregistered.length) {
    unregistered.sort();
    drift.push({
      id: entryId, entryId, kind: "mono-unregistered-module", code: "mono-unregistered-module", doc, repo, mode,
      behindCommits: 0, changedPaths: unregistered, files: unregistered,
      reason: `unregistered code module(s): ${unregistered.join(", ")}`,
      detail: `${doc} §1 missing tracked module(s): ${unregistered.join(", ")}`,
    });
  }

  const bpStatuses = readBlueprintStatuses(records);
  if (bpStatuses && bpStatuses.size) {
    for (const row of mono.unimplemented) {
      if (row.status !== "unimplemented" || row.featureIds.length !== 1) continue;
      const fid = row.featureIds[0];
      if (bpStatuses.get(fid) === "done") {
        drift.push({
          id: entryId, entryId, kind: "mono-stale-unimplemented", code: "mono-stale-unimplemented", doc, repo, mode,
          subsystemId: row.id, feature: fid, behindCommits: 0, changedPaths: [],
          reason: `subsystem "${row.id}" remains UNIMPLEMENTED though ${fid} is done`,
          detail: `${doc} §2 subsystem "${row.id}" remains UNIMPLEMENTED though its sole governing feature ${fid} is done in metrics/blueprint.jsonl`,
        });
      }
    }
  }

  return { ok: failures.length === 0, failures, drift, warnings };
}
