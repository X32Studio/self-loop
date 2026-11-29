// F-0019, P-0022, D-0016, D-0069
import { collectArchFacts } from "./arch-facts.mjs";
import { git } from "./git-plumbing.mjs";

export const DEFAULT_LIB_CEILING = 500;
const DEFAULT_LIB_PREFIX = "scripts/lib/";
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;

const cleanPath = p => String(p).trim().replace(/^\.\//, "");

export function normalizeRatchetConfig(raw) {
  const base = { enabled: false, maxLibLines: DEFAULT_LIB_CEILING, libPrefix: DEFAULT_LIB_PREFIX, waivedLibs: [] };
  if (raw === true) return { ...base, enabled: true };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const enabled = raw.enabled !== false;
  const maxLibLines = typeof raw.maxLibLines === "number" && Number.isFinite(raw.maxLibLines) && raw.maxLibLines > 0
    ? Math.floor(raw.maxLibLines)
    : DEFAULT_LIB_CEILING;
  const libPrefix = typeof raw.libPrefix === "string" && raw.libPrefix.length > 0
    ? raw.libPrefix
    : DEFAULT_LIB_PREFIX;
  const waivedLibs = Array.isArray(raw.waivedLibs)
    ? raw.waivedLibs.filter(item => typeof item === "string" && item.trim().length > 0).map(cleanPath)
    : [];
  return { enabled, maxLibLines, libPrefix, waivedLibs };
}

function fileEntriesOf(facts) {
  if (facts?.fileLines && typeof facts.fileLines === "object") {
    return Object.entries(facts.fileLines)
      .filter(([, lines]) => typeof lines === "number")
      .map(([path, lines]) => ({ path, lines }))
      .sort((a, b) => a.path.localeCompare(b.path));
  }
  const list = Array.isArray(facts?.files) ? facts.files : Array.isArray(facts?.largestFiles) ? facts.largestFiles : [];
  return list
    .filter(f => f && typeof f.path === "string" && typeof f.lines === "number")
    .map(({ path, lines }) => ({ path, lines }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

export function evaluateAntiRotRatchet(
  productRepo,
  sha,
  { maxLibLines = DEFAULT_LIB_CEILING, libPrefix = DEFAULT_LIB_PREFIX, waivedLibs = [], cache = true, facts = null } = {},
) {
  const ceiling = typeof maxLibLines === "number" && Number.isFinite(maxLibLines) && maxLibLines > 0
    ? Math.floor(maxLibLines)
    : DEFAULT_LIB_CEILING;
  const prefix = typeof libPrefix === "string" && libPrefix.length > 0 ? libPrefix : DEFAULT_LIB_PREFIX;
  const waived = new Set((Array.isArray(waivedLibs) ? waivedLibs : []).map(cleanPath));
  const resolvedSha = facts?.sha
    ?? (productRepo && sha && !FULL_SHA_RE.test(sha)
      ? git(productRepo, "--no-replace-objects", "rev-parse", `${sha}^{commit}`)
      : sha);
  const arch = facts ?? collectArchFacts(productRepo, resolvedSha, { cache });
  const antiRot = arch?.antiRot ?? {};
  const violations = [];
  let commentBloat = 0;
  let libSoftBreach = 0;
  let hardcodedLiterals = 0;
  let testRot = 0;

  for (const item of antiRot.commentBloat ?? []) {
    commentBloat++;
    violations.push({
      kind: "comment-bloat",
      path: item.path,
      detail: `${item.proseLines} prose lines (${Math.round((item.ratio ?? 0) * 100)}%)`,
    });
  }

  for (const { path, lines } of fileEntriesOf(arch)) {
    if (!path.startsWith(prefix) || !path.endsWith(".mjs")) continue;
    if (lines < ceiling || waived.has(path)) continue;
    libSoftBreach++;
    violations.push({
      kind: "lib-soft-breach",
      path,
      detail: `${lines}L >= ${ceiling}L ceiling`,
    });
  }

  for (const item of antiRot.hardcodedLiterals ?? []) {
    hardcodedLiterals++;
    violations.push({
      kind: "hardcoded-literal",
      path: item.path,
      detail: `${item.kind} "${item.match}" at line ${item.line}`,
    });
  }

  for (const item of antiRot.testRot ?? []) {
    testRot++;
    violations.push({
      kind: "test-rot",
      path: item.path,
      detail: `${item.kind} test at line ${item.line}`,
    });
  }

  return {
    ok: violations.length === 0,
    sha: arch?.sha ?? resolvedSha,
    violations,
    counts: { commentBloat, libSoftBreach, hardcodedLiterals, testRot },
  };
}

export function formatAntiRotFindings(result, limit = 6) {
  const items = Array.isArray(result?.violations) ? result.violations : [];
  if (!items.length) return "clean";
  const max = Number.isInteger(limit) && limit > 0 ? limit : 6;
  const shown = items.slice(0, max).map(v => `${v.kind} ${v.path} (${v.detail})`);
  if (items.length > max) shown.push(`+${items.length - max} more`);
  return shown.join("; ");
}
