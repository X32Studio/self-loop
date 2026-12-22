import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const DECISION_KINDS = new Set(['goal', 'non-goal', 'invariant', 'journey', 'preference', 'threat']);
const DECISION_TIERS = new Set(['owner_directive', 'approved_principle', 'derived_policy', 'hypothesis']);
const DECISION_STATUSES = new Set(['live', 'assumed', 'superseded']);
const PROBE_SURFACES = new Set(['cli', 'http', 'ui', 'lib', 'corpus', 'static']);
const PROBE_VERDICTS = new Set(['PASS', 'FAIL', 'UNKNOWN']);
// How often a probe is owed: `active` at every certification, `demoted` and `soak` only when asked for.
export const PROBE_TIERS = Object.freeze(['active', 'demoted', 'soak']);
export const CLAIM_STATES = new Set(['OPEN', 'ARMED', 'RACING', 'REPAIR', 'PROVEN', 'LANDED', 'QUARANTINE', 'MOOT', 'CONTESTED', 'RETIRED']);
export const ISOLATED_CLAIM_STATES = new Set(['QUARANTINE', 'RETIRED']);
export const SETTLED_CLAIM_STATES = new Set(['LANDED', 'MOOT', 'QUARANTINE', 'RETIRED']);
export const TERMINAL_OR_ISOLATED_STATES = new Set(['LANDED', 'MOOT', 'QUARANTINE', 'RETIRED', 'CONTESTED']);
// Fail-closed: holdout probes are disclosed only to roles that never write the implementation.
export const HOLDOUT_CLEARED_ROLES = new Set(['prober', 'blind-prober', 'blind_prober', 'kernel', 'verifier', 'judge']);

/** True iff `role` may view holdout probes. Fail-closed; `allowLead` opts in `lead` (e.g. `where`). */
export function isHoldoutClearedRole(role, { allowLead = false } = {}) {
  const name = String(role ?? '').trim().toLowerCase();
  return HOLDOUT_CLEARED_ROLES.has(name) || (allowLead && name === 'lead');
}
const CHANGE_STRATEGIES = new Set(['direct', 'arena_primary', 'arena_lubricate', 'repair']);
export const KERNEL_MINT = Symbol.for('self-loop-v3.kernel-mint');

const SCRUBBED_GIT_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_SHALLOW_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_SUPER_PREFIX',
];

export function cleanGitEnv(extraEnv = {}) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of SCRUBBED_GIT_ENV_KEYS) delete env[key];
  for (const [k, v] of Object.entries(extraEnv || {})) {
    if (v === undefined || v === null) delete env[k];
    else env[k] = String(v);
  }
  return env;
}

// ---- What a path is, in any language. One answer for the entropy sensor, cleanliness, dominance and the train.
export const CODE_FILE_RE = /\.(?:mjs|cjs|js|jsx|ts|tsx|mts|cts|py|go|rs|swift|java|kt)$/i;
export const JS_TS_FILE_RE = /\.(?:mjs|cjs|js|jsx|ts|tsx|mts|cts)$/i;
// A test directory anywhere, a `*.test.*` / `*.spec.*` / `*.probe.*` name, Go and Python test names,
// a `probes/` directory or a `probe-*` script; `probe/` and `probe.<ext>` only at the root or in scripts/ (as in v3.5).
export const TEST_FILE_RE = /(?:^|\/)(?:test|tests|__tests__|acceptance|spec|e2e|Tests|probes)\/|\.(?:test|spec|probe)\.[^/]+$|_test\.go$|(?:^|\/)tests\.rs$|_tests?\.rs$|(?:^|\/)test_[^/]*\.py$|_test\.py$|(?:^|\/)probe-[^/]*$|^(?:scripts\/)?probe(?:\/|\.[^/]+$)/;
const GENERATED_RE = /(?:^|\/)(?:dist|build|vendor|generated|\.next|coverage|target)\//;
const MIGRATION_RE = /(?:^|\/)(?:migrations|snapshots|__snapshots__|fixtures\/golden)\//;
const PACKAGE_DIRS = new Set(['packages', 'apps', 'crates', 'services']);
const NOT_A_PACKAGE = new Set(['src', 'test', 'tests', 'acceptance', 'spec']);

const slashed = (file) => String(file ?? '').replaceAll('\\', '/').replace(/^\.\//, '');

export function isCodeFilePath(file) {
  return CODE_FILE_RE.test(slashed(file));
}

export function isTestFilePath(file) {
  return TEST_FILE_RE.test(slashed(file));
}

/** `packages/<pkg>` (also apps, crates, services), `<pkg>` for `<pkg>/(src|test|tests)/...`, else `.`. */
export function inferPackageRoot(file) {
  const parts = slashed(file).replace(/^\/+/, '').split('/');
  if (parts.length >= 3 && PACKAGE_DIRS.has(parts[0])) return `${parts[0]}/${parts[1]}`;
  if (parts.length >= 3 && !NOT_A_PACKAGE.has(parts[0]) && ['src', 'test', 'tests'].includes(parts[1])) return parts[0];
  return '.';
}

/**
 * The class a path is measured in. Generated output is a class of its own, never invisible: code moved
 * into `dist/` still weighs. Frozen snapshots and style sheets are classes too, so a copy there is said, not refused.
 */
export function classifyPath(file) {
  const f = slashed(file);
  if (GENERATED_RE.test(f)) return 'generated';
  if (MIGRATION_RE.test(f)) return 'migration';
  if (/\.(?:css|scss|less)$/i.test(f)) return 'style';
  if (isTestFilePath(f)) return 'test';
  if (isCodeFilePath(f)) return 'src';
  if (/\.(?:json|yaml|yml|toml)$/i.test(f)) return 'data';
  if (/\.(?:md|mdx|rst|txt)$/i.test(f)) return 'doc';
  return 'other';
}

/**
 * Many blobs through one `git cat-file --batch`. `specs` (any iterable) are `<rev>:<path>` or object names;
 * the map is keyed by spec. A missing object, a non-blob or binary content (a NUL byte) is left out.
 */
export function readBlobs(repoDir, specs) {
  const list = [...new Set([...(specs ?? [])].map(String).filter((s) => s && !/[\n\r]/.test(s)))];
  const out = new Map();
  if (list.length === 0) return out;
  let buf;
  try {
    buf = execFileSync('git', ['cat-file', '--batch'], {
      cwd: repoDir, env: cleanGitEnv({ GIT_OPTIONAL_LOCKS: '0' }), input: list.join('\n') + '\n', maxBuffer: 2 ** 31 - 1, stdio: ['pipe', 'pipe', 'ignore'],
    });
  } catch {
    return out;
  }
  let at = 0;
  for (const spec of list) {
    const nl = buf.indexOf(10, at);
    if (nl < 0) break;
    const header = buf.toString('latin1', at, nl).split(' ');
    at = nl + 1;
    const size = Number(header[2]);
    if (header.length !== 3 || !Number.isInteger(size)) continue; // `<spec> missing` / `ambiguous`: no body follows
    const body = buf.subarray(at, at + size);
    at += size + 1;
    if (header[1] === 'blob' && !body.includes(0)) out.set(spec, body.toString('utf8'));
  }
  return out;
}

/**
 * Every path whose content, mode or type differs between two commits: what a write fence, a contract
 * surface and a bisection suspect are judged on. The trees are compared by plumbing, so nothing a
 * builder can configure hides a path: `-z` keeps it byte-exact (spaces, tabs, quotes, newlines,
 * non-ASCII names), `--no-renames` lists a move on both sides (the path it left is written too), a
 * mode-only or type change is a change, and `--ignore-submodules=none` overrides an in-tree
 * `.gitmodules` that says `ignore = all`, which would otherwise drop a moved submodule pointer.
 * Without `fromSha` the commit is compared with its first parent, and a root commit with nothing.
 */
export function collectCommitChangedPaths(repoDir, fromSha, toSha) {
  const from = fromSha ? String(fromSha) : null;
  const to = toSha ? String(toSha) : '';
  if (!to || to.startsWith('-') || from?.startsWith('-')) throw new RangeError('collectCommitChangedPaths requires a commit to compare');
  if (from === to) return [];
  const git = (args, stdio = 'pipe') => execFileSync('git', args, {
    cwd: repoDir, env: cleanGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', stdio], maxBuffer: 64 * 1024 * 1024,
  });
  let parent = from;
  if (!parent) {
    try { parent = git(['rev-parse', '--verify', '--quiet', `${to}^1^{commit}`], 'ignore').trim(); } catch { parent = null; }
  }
  const trees = parent ? [`${parent}^{commit}`, `${to}^{commit}`] : ['--root', `${to}^{commit}`];
  const out = git(['diff-tree', '-r', '--no-commit-id', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', ...trees]);
  return [...new Set(out.split('\0').filter(Boolean))].sort();
}

/**
 * 1-indexed line numbers added or modified in `file` between `baseSha` and `headSha`
 * (`git diff -U0 --no-renames`). Returns `[]` when the diff cannot be computed.
 */
export function collectCommitChangedLines(repoDir, baseSha, headSha, file) {
  let diff;
  try {
    diff = execFileSync('git', ['diff', '-U0', '--no-renames', baseSha, headSha, '--', file], {
      cwd: repoDir, env: cleanGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return [];
  }
  const lines = [];
  for (const hunk of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    for (let line = start; line < start + count; line++) lines.push(line);
  }
  return lines;
}

/**
 * Resolve the single diff base commit for a review or challenge against `candidateSha`.
 * Explicit `explicitBase` wins when supplied; otherwise picks the first valid commit among
 * `changeBase`, `${candidateSha}^1`, and `verifiedHead` (excluding `candidateSha` itself).
 */
export function resolveReviewBase(repoDir, candidateSha, { explicitBase = null, changeBase = null, verifiedHead = null } = {}) {
  const resolve = (ref) => {
    const s = ref == null ? '' : String(ref).trim();
    if (!repoDir || !s || s.startsWith('-')) return null;
    try {
      return execFileSync('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', `${s}^{commit}`], {
        cwd: repoDir, env: cleanGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || null;
    } catch {
      return null;
    }
  };
  if (explicitBase != null && String(explicitBase).trim() !== '') return resolve(explicitBase);
  const cand = resolve(candidateSha);
  for (const ref of [changeBase, cand ? `${cand}^1` : null, verifiedHead]) {
    const sha = resolve(ref);
    if (sha && sha !== cand) return sha;
  }
  return null;
}

/** Canonical vendor identifier (trimmed, lowercase); null/undefined becomes `''`. */
export function normalizeVendor(vendor) {
  return vendor == null ? '' : String(vendor).trim().toLowerCase();
}

/** True iff `proberVendor` is identified (non-empty, not `'unknown'`) and absent from `excludedVendors`. */
export function isIndependentVendor(proberVendor, excludedVendors) {
  const prober = normalizeVendor(proberVendor);
  if (!prober || prober === 'unknown') return false;
  const list = excludedVendors instanceof Set || Array.isArray(excludedVendors)
    ? [...excludedVendors]
    : [excludedVendors];
  const excluded = new Set(list.map(normalizeVendor).filter((v) => v && v !== 'unknown'));
  return !excluded.has(prober);
}

/** The one commit a candidate lands as: what the claim is, then what it changed, deleted and retired. */
export function formatClaimCommitMessage({ claim, writes = [], deleted = [], testAdded = 0, testDeleted = 0, srcAdded = 0, srcDeleted = 0 } = {}) {
  const id = claim?.id ?? 'change';
  const title = claim?.title?.replace(/\s+/g, ' ').trim() || ('claim ' + id);
  return `${title} [${id}]\n\n`
    + `Changed: ${writes.length} file(s) (${writes.slice(0, 6).join(', ')})\n`
    + `Deleted: ${deleted.join(', ') || 'none'}\n`
    + `Retired: ${(claim?.retire ?? []).join(', ') || 'none'}\n`
    + `Tests: +${testAdded}/-${testDeleted} lines | Src: +${srcAdded}/-${srcDeleted} lines`;
}

/** A landed candidate is exactly one commit with a structured, non-procedural message. */
export function validateCommitShape(repoDir, baseCommit, headCommit) {
  if ([baseCommit, headCommit].some((ref) => !ref || String(ref).startsWith('-'))) throw new RangeError('validateCommitShape requires two commits');
  const git = args => execFileSync('git', args, { cwd: repoDir, env: cleanGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commitCount = Number(git(['rev-list', '--count', `${baseCommit}..${headCommit}`]));
  const message = git(['log', '-1', '--format=%B', headCommit]);
  const subject = message.split('\n')[0];
  const body = message.slice(subject.length);
  const reason = commitCount !== 1 ? `expected 1 commit, found ${commitCount}`
    : /^(?:warp\(|wip\b)/i.test(subject) ? `procedural subject: ${subject}`
      : !(body.includes('Changed:') && body.includes('Deleted:')) ? 'message body lacks Changed:/Deleted: lines' : null;
  return { ok: !reason, reason, commitCount, message };
}

export function normalizeScopePath(raw) {
  const s = String(raw ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!s || s === '.' || s === '*' || s === '**' || s === '**/*') return '*';
  return s.replace(/\/+\*\*$/, '').replace(/\/+\*$/, '').replace(/\/+$/, '') || '*';
}

export function scopeCovers(pattern, targetPath) {
  const rawPat = String(pattern ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  const normPat = normalizeScopePath(rawPat);
  const normTarget = normalizeScopePath(targetPath);
  if (normPat === '*') return true;
  if (normTarget === '*') return false;
  if (rawPat.includes('*')) {
    const escaped = rawPat
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*\//g, '(?:.+/)?')
      .replace(/\*\*/g, '.*')
      .replace(/\*/g, '[^/]*');
    if (new RegExp(`^${escaped}$`).test(normTarget)) return true;
  }
  return normTarget === normPat || normTarget.startsWith(`${normPat}/`);
}

export function scopesIntersect(scopeA = [], scopeB = []) {
  const listA = Array.isArray(scopeA) ? scopeA : [scopeA];
  const listB = Array.isArray(scopeB) ? scopeB : [scopeB];
  if (listA.length === 0 || listB.length === 0) return false;
  for (const a of listA) {
    for (const b of listB) {
      if (scopeCovers(a, b) || scopeCovers(b, a)) return true;
    }
  }
  return false;
}

export async function mapLimit(items, limit, workerFn) {
  const list = Array.from(items);
  if (list.length === 0) return [];
  const concurrency = Math.max(1, Math.min(list.length, Math.floor(Number(limit) || 1)));
  const results = new Array(list.length);
  let nextIdx = 0;
  let firstErr = null;
  const workers = Array.from({ length: concurrency }, async () => {
    while (firstErr === null) {
      const idx = nextIdx++;
      if (idx >= list.length) break;
      try {
        results[idx] = await workerFn(list[idx], idx);
      } catch (err) {
        if (firstErr === null) firstErr = err;
      }
    }
  });
  await Promise.allSettled(workers);
  if (firstErr !== null) throw firstErr;
  return results;
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((item) => canonicalJson(item ?? null)).join(',') + ']';
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

export function sha256(input) {
  const buf = typeof input === 'string' || Buffer.isBuffer(input) ? input : canonicalJson(input);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function computeEvidenceKey({
  probeId, command, inputClosureHash, envHash = 'default', cwd = '.', timeoutMs = 30_000, dependencyDigest = 'none', ratchet = null,
}) {
  assertNonEmpty(probeId, 'probeId');
  assertNonEmpty(command, 'command');
  assertNonEmpty(inputClosureHash, 'inputClosureHash');
  return sha256({ v: 3, probeId: String(probeId).trim(), command: String(command).trim(), inputClosureHash, envHash, cwd, timeoutMs, dependencyDigest,
    ...(ratchet ? { ratchet } : {}) });
}

function assertNonEmpty(val, name) {
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new TypeError(`Invalid ${name}: expected non-empty string`);
  }
  return val.trim();
}

const finiteOrNull = (v) => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

// A ratchet probe prints a number as its last stdout line; it may never move past the bound in `direction`.
function normalizeRatchet(raw) {
  if (!raw) return null;
  if (raw === true) return { direction: 'down', target: null };
  if (typeof raw !== 'object') throw new TypeError('probe.ratchet must be true or an object');
  const direction = raw.direction ?? 'down';
  if (direction !== 'down' && direction !== 'up') throw new RangeError(`Unsupported probe.ratchet.direction: ${direction}`);
  return { direction, target: finiteOrNull(raw.target) };
}

function cleanArray(arr) {
  if (!arr) return [];
  if (!Array.isArray(arr)) throw new TypeError('Expected array');
  return [...new Set(arr.map((x) => String(x).trim()).filter(Boolean))];
}

export function normalizeDecision(input) {
  if (!input || typeof input !== 'object') throw new TypeError('Decision must be an object');
  const id = assertNonEmpty(input.id, 'decision.id');
  const kind = assertNonEmpty(input.kind ?? 'goal', 'decision.kind');
  if (!DECISION_KINDS.has(kind)) throw new RangeError(`Unsupported decision.kind: ${kind}`);
  const tier = assertNonEmpty(input.tier ?? 'derived_policy', 'decision.tier');
  if (!DECISION_TIERS.has(tier)) throw new RangeError(`Unsupported decision.tier: ${tier}`);
  const status = assertNonEmpty(input.status ?? 'live', 'decision.status');
  if (!DECISION_STATUSES.has(status)) throw new RangeError(`Unsupported decision.status: ${status}`);
  const text = assertNonEmpty(input.text, 'decision.text');
  if ((tier === 'owner_directive' || tier === 'approved_principle') && !input.sourceWordId) {
    throw new TypeError(`Decision tier ${tier} requires sourceWordId`);
  }
  return {
    id,
    kind,
    tier,
    text,
    sourceWordId: input.sourceWordId ? String(input.sourceWordId).trim() : null,
    sourceSha256: input.sourceSha256 ? String(input.sourceSha256).trim() : sha256(text),
    scope: cleanArray(input.scope),
    probeIds: cleanArray(input.probeIds),
    // A boundary that is certain enough to be code: no admitted change may write these paths.
    denyWrites: cleanArray(input.denyWrites),
    supersedes: input.supersedes ? String(input.supersedes).trim() : null,
    status,
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
}

export function normalizeContract(input) {
  if (!input || typeof input !== 'object') throw new TypeError('Contract must be an object');
  const id = assertNonEmpty(input.id, 'contract.id');
  const owns = cleanArray(input.owns);
  const exportsList = cleanArray(input.exports);
  const depends = cleanArray(input.depends);
  const clauses = (input.clauses ?? []).map((c, idx) => ({
    id: assertNonEmpty(c.id ?? `${id}-clause-${idx + 1}`, 'clause.id'),
    text: assertNonEmpty(c.text, 'clause.text'),
    severity: c.severity === 'soft' ? 'soft' : 'hard',
  }));
  const hash = input.hash ?? sha256({ id, owns, exports: exportsList, clauses, depends });
  return {
    id, owns, exports: exportsList, clauses, depends, hash,
    frozen: input.frozen !== false,
    pinnedSha: input.pinnedSha ? String(input.pinnedSha).trim() : null,
    surfaceExports: input.surfaceExports && typeof input.surfaceExports === 'object' ? input.surfaceExports : null,
    ...(input.surfaceSignatures && typeof input.surfaceSignatures === 'object' ? { surfaceSignatures: input.surfaceSignatures } : {}),
  };
}

export function normalizeProbe(input) {
  if (!input || typeof input !== 'object') throw new TypeError('Probe must be an object');
  const id = assertNonEmpty(input.id, 'probe.id');
  const surface = assertNonEmpty(input.surface ?? 'cli', 'probe.surface');
  if (!PROBE_SURFACES.has(surface)) throw new RangeError(`Unsupported probe.surface: ${surface}`);
  const command = assertNonEmpty(input.command, 'probe.command');
  const timeoutMs = Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? Math.floor(input.timeoutMs) : 30_000;
  return {
    id,
    clauseId: input.clauseId ? String(input.clauseId).trim() : null,
    decisionId: input.decisionId ? String(input.decisionId).trim() : null,
    surface,
    command,
    cwd: input.cwd ? String(input.cwd).trim() : '.',
    reads: cleanArray(input.reads),
    pure: input.pure !== false,
    shareable: Boolean(input.shareable),
    exclusive: Boolean(input.exclusive),
    holdout: Boolean(input.holdout),
    flaky: Boolean(input.flaky),
    tier: PROBE_TIERS.includes(input.tier) ? input.tier : 'active',
    timeoutMs,
    gitRefs: cleanArray(input.gitRefs),
    twinCassette: input.twinCassette ? String(input.twinCassette).trim() : null,
    pinnedOracleSha: input.pinnedOracleSha ? String(input.pinnedOracleSha).trim() : null,
    pinnedPaths: cleanArray(input.pinnedPaths),
    ratchet: normalizeRatchet(input.ratchet),
    supersedes: input.supersedes ? String(input.supersedes).trim() : null,
    supersededBy: input.supersededBy ? String(input.supersededBy).trim() : null,
  };
}

/** A kernel-run build step whose declared outputs are cached by the commit content it reads. */
export function normalizeSetup(input) {
  if (!input || typeof input !== 'object') throw new TypeError('Setup must be an object');
  const outputs = cleanArray(input.outputs).map(raw => {
    const rel = raw.replaceAll('\\', '/');
    const out = path.posix.normalize(rel).replace(/\/$/, '');
    if (!out || out === '.' || path.win32.isAbsolute(rel) || rel.includes('\0')
        || rel.split('/').some(part => part === '..' || part.toLowerCase() === '.git')) {
      throw new RangeError(`Invalid setup output path: ${raw}`);
    }
    return out;
  });
  if (outputs.length === 0) throw new TypeError('setup.outputs must name at least one path');
  return {
    id: assertNonEmpty(input.id, 'setup.id'),
    command: assertNonEmpty(input.command, 'setup.command'),
    cwd: input.cwd ? String(input.cwd).trim() : '.',
    reads: cleanArray(input.reads),
    outputs,
    allowTrackedOutputs: input.allowTrackedOutputs === true,
    timeoutMs: Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? Math.floor(input.timeoutMs) : 600_000,
  };
}

export function normalizeClaim(input) {
  if (!input || typeof input !== 'object') throw new TypeError('Claim must be an object');
  const id = assertNonEmpty(input.id, 'claim.id');
  const title = assertNonEmpty(input.title ?? id, 'claim.title');
  const state = assertNonEmpty(input.state ?? 'OPEN', 'claim.state');
  if (!CLAIM_STATES.has(state)) throw new RangeError(`Unsupported claim.state: ${state}`);
  const repairBudget = input.repairBudgetRemaining ?? 1;
  if (!Number.isInteger(repairBudget) || repairBudget < 0 || repairBudget > 1) {
    throw new RangeError(`Monotonic repairBudgetRemaining must be 0 or 1, got ${repairBudget}`);
  }
  const risk = Number.isFinite(input.risk) ? Math.min(1, Math.max(0, Number(input.risk))) : 0.2;
  return {
    id,
    title,
    goalDecisionIds: cleanArray(input.goalDecisionIds),
    requiredProbeIds: cleanArray(input.requiredProbeIds),
    scope: cleanArray(input.scope),
    writeScope: cleanArray(input.writeScope),
    after: cleanArray(input.after),
    contracts: cleanArray(input.contracts),
    allowContractUpdate: Boolean(input.allowContractUpdate),
    consolidate: Boolean(input.consolidate),
    // The subtraction contract (`subtract`, `retire`, `minTokens`), its red witness (`bad`), the mutation
    // targets a consolidation is priced on (`mutate`) and the one exemption from the clone gate (`allowClone`).
    subtract: Boolean(input.subtract),
    retire: cleanArray(input.retire ?? input.retires ?? input.retireTargets),
    bad: input.bad ? String(input.bad).trim() : null,
    minTokens: Number.isFinite(Number(input.minTokens)) && Number(input.minTokens) > 0 ? Math.floor(Number(input.minTokens)) : 1,
    mutate: cleanArray(input.mutate),
    allowClone: Boolean(input.allowClone),
    testBudget: finiteOrNull(input.testBudget),
    retireTests: input.retireTests === true,
    risk,
    declaredRisk: Number.isFinite(input.declaredRisk) ? Math.min(1, Math.max(0, Number(input.declaredRisk))) : risk,
    lastWitnessPath: input.lastWitnessPath ? String(input.lastWitnessPath).trim() : null,
    lastFailureSummary: typeof input.lastFailureSummary === 'string' ? input.lastFailureSummary.slice(0, 2000) : null,
    riskBreakdown: input.riskBreakdown && typeof input.riskBreakdown === 'object' ? { ...input.riskBreakdown } : {},
    state,
    rootCauseCluster: input.rootCauseCluster ? String(input.rootCauseCluster).trim() : null,
    provisionalAt: input.provisionalAt ? String(input.provisionalAt).trim() : null,
    allowOracleUpdate: Boolean(input.allowOracleUpdate),
    repairBudgetRemaining: repairBudget,
    tokenBudget: Number.isFinite(input.tokenBudget) && input.tokenBudget > 0 ? Math.floor(input.tokenBudget) : 80_000,
    tokensUsed: Number.isFinite(input.tokensUsed) && input.tokensUsed >= 0 ? Math.floor(input.tokensUsed) : 0,
    handoffsUsed: Number.isFinite(input.handoffsUsed) && input.handoffsUsed >= 0 ? Math.floor(input.handoffsUsed) : 0,
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
}

export function normalizeChange(input) {
  if (!input || typeof input !== 'object') throw new TypeError('Change must be an object');
  const id = assertNonEmpty(input.id, 'change.id');
  const claimId = assertNonEmpty(input.claimId, 'change.claimId');
  const strategy = assertNonEmpty(input.strategy ?? 'direct', 'change.strategy');
  if (!CHANGE_STRATEGIES.has(strategy)) throw new RangeError(`Unsupported change.strategy: ${strategy}`);
  const baseCommit = assertNonEmpty(input.baseCommit, 'change.baseCommit');
  const headCommit = assertNonEmpty(input.headCommit, 'change.headCommit');
  return {
    id,
    claimId,
    strategy,
    baseCommit,
    headCommit,
    diffSha256: input.diffSha256 ? String(input.diffSha256).trim() : sha256(`${baseCommit}..${headCommit}`),
    diffLinesAdded: Math.max(0, Math.floor(input.diffLinesAdded ?? 0)),
    diffLinesDeleted: Math.max(0, Math.floor(input.diffLinesDeleted ?? 0)),
    publicSymbolsDelta: Math.floor(input.publicSymbolsDelta ?? 0),
    reads: cleanArray(input.reads),
    writes: cleanArray(input.writes),
    contractHashes: input.contractHashes && typeof input.contractHashes === 'object' ? { ...input.contractHashes } : {},
    model: input.model ? String(input.model).trim() : 'unknown',
    vendor: input.vendor ? String(input.vendor).trim() : 'unknown',
    tokensUsed: input.tokensUsed === null ? null : Math.max(0, Math.floor(input.tokensUsed ?? 0)),
    durationMs: Math.max(0, Math.floor(input.durationMs ?? 0)),
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
}

// What a package manager or script runner prints around a failure. Never the failure itself.
export const NOISE = /^(?:(?:added|removed|changed|audited) \d+ packages?\b|up to date\b|found \d+ vulnerabilit|\d+ packages? are looking for funding|run `npm fund`|npm (?:warn|notice|info|http|error|ERR!)|> \S|\$ \S|yarn (?:run|install)\b|Done in \d|Progress: |Lockfile is up to date|\[kernel\] |\[setup std(?:out|err)\]|node:internal\/\S+:\d+$|\^+$|Node\.js v\d|triggerUncaughtException\()/i;
// A line that states a failure, strongest reading first: an error class or compiler code, then any mention.
export const DIAGNOSTICS = [
  /^(?:Uncaught )?(?:\w+\.)*\w*(?:Error|Exception)\b(?: \[\w+\])?:|\berror TS\d+|: error\b|^(?:FAIL|not ok|panic)\b|^thread '.*' panicked/,
  /\b\w*(?:Error|Exception)\b|\berror\b|\bFAIL(?:ED|URE)?\b|\bnot ok\b|\bpanic(?:ked)?\b|\bassert/i,
];
/** 2: states a failure, 1: mentions one, 0: neither (or runner noise). */
export function diagnosticRank(line) {
  if (!line || NOISE.test(line)) return 0;
  return DIAGNOSTICS[0].test(line) ? 2 : DIAGNOSTICS[1].test(line) ? 1 : 0;
}

export function normalizeReceipt(input, mintToken) {
  if (mintToken !== KERNEL_MINT) {
    throw new Error('Security invariant violation: only the deterministic Kernel may mint Receipt objects');
  }
  const id = assertNonEmpty(input.id ?? `rcpt-${sha256(input).slice(0, 12)}`, 'receipt.id');
  const evidenceKey = assertNonEmpty(input.evidenceKey, 'receipt.evidenceKey');
  const commitSha = assertNonEmpty(input.commitSha, 'receipt.commitSha');
  const probeId = assertNonEmpty(input.probeId, 'receipt.probeId');
  const exitCode = Number.isInteger(input.exitCode) ? input.exitCode : 1;
  const timedOut = Boolean(input.timedOut);
  const passed = !timedOut && exitCode === 0 && input.passed !== false;
  const verdict = PROBE_VERDICTS.has(input.verdict)
    ? input.verdict
    : (timedOut ? 'UNKNOWN' : (passed ? 'PASS' : 'FAIL'));
  return {
    id,
    evidenceKey,
    commitSha,
    probeId,
    exitCode,
    timedOut,
    ...(input.setupFailed === true ? { setupFailed: true } : {}),
    passed,
    verdict,
    durationMs: Math.max(0, Math.floor(input.durationMs ?? 0)),
    stdoutDigest: input.stdoutDigest ? String(input.stdoutDigest) : sha256(''),
    stdoutPreview: typeof input.stdoutPreview === 'string' ? input.stdoutPreview.slice(0, 500) : '',
    stderrPreview: typeof input.stderrPreview === 'string' ? input.stderrPreview.slice(0, 500) : '',
    diagnostic: typeof input.diagnostic === 'string' ? input.diagnostic.slice(0, 500) : '',
    inputClosureHash: assertNonEmpty(input.inputClosureHash ?? 'untracked', 'receipt.inputClosureHash'),
    envHash: input.envHash ? String(input.envHash).trim() : 'default',
    witnessPath: input.witnessPath ? String(input.witnessPath).trim() : null,
    dependencyDigest: input.dependencyDigest ? String(input.dependencyDigest).trim() : 'none',
    ratchetValue: finiteOrNull(input.ratchetValue),
    observedAt: input.observedAt ?? new Date().toISOString(),
  };
}

export const FOUR_PILLARS = new Set(['case-overfit', 'boundary-coupling', 'dual-truth', 'dual-control-plane', 'sham-verification']);

export function normalizeChallenge(input) {
  if (!input || typeof input !== 'object') throw new TypeError('Challenge must be an object');
  // Constitutional Law: Nitpicking is unrepresentable. Any free-text blocker/verdict fields supplied by an LLM are stripped.
  const id = assertNonEmpty(input.id, 'challenge.id');
  const claimId = assertNonEmpty(input.claimId, 'challenge.claimId');
  const proberVendor = assertNonEmpty(input.proberVendor ?? 'unknown', 'challenge.proberVendor');
  const proberModel = assertNonEmpty(input.proberModel ?? 'unknown', 'challenge.proberModel');
  let probe = null;
  if (input.probe && typeof input.probe === 'object') {
    probe = normalizeProbe(input.probe);
  }
  const pillar = typeof input.pillar === 'string' && FOUR_PILLARS.has(input.pillar.trim()) ? input.pillar.trim() : null;
  const evidence = typeof input.evidence === 'string' && input.evidence.trim() ? input.evidence.trim().slice(0, 2000) : null;
  const baseSha = typeof input.baseSha === 'string' && input.baseSha.trim() ? input.baseSha.trim() : null;
  return {
    id,
    claimId,
    proberVendor,
    proberModel,
    candidateSha: input.candidateSha ?? null,
    ...(baseSha ? { baseSha } : {}),
    probe,
    ...(pillar ? { pillar } : {}),
    ...(evidence ? { evidence } : {}),
    notes: typeof input.notes === 'string' ? input.notes.trim().slice(0, 2000) : '',
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
}

// ---- Pure Linux /proc/<pid>/stat liveness & feedback text helpers ----

export function readLinuxBootId() {
  if (process.platform !== 'linux') return null;
  try {
    return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null;
  } catch {
    return null;
  }
}

export function readLinuxProcessInfo(pid) {
  if (process.platform !== 'linux') return null;
  const line = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = line.slice(line.lastIndexOf(')') + 2).split(' ');
  const state = fields[0] ?? '';
  const start = Number(fields[19]);
  if (!Number.isSafeInteger(start) || start < 0) throw new Error('Unreadable process start time');
  const parent = Number(fields[1]);
  const pgrp = Number(fields[2]);
  const session = Number(fields[3]);
  const detached = session === pid && fields[4] === '0';
  return { state, exited: state === 'Z' || state === 'X', parent, pgrp, session, start, detached };
}

export function isLinuxOwnerDead(pid, startTicks = null, bootId = null) {
  if (process.platform !== 'linux') return false;
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  const bootNow = readLinuxBootId();
  if (bootId && bootNow && bootId !== bootNow) return true;
  try {
    const info = readLinuxProcessInfo(pid);
    if (info.exited) return true;
    if (startTicks != null && info.start !== startTicks) return true;
    return false;
  } catch (err) {
    if (err?.code !== 'ENOENT') return false;
    try { process.kill(pid, 0); return false; } catch (kerr) { return kerr.code === 'ESRCH'; }
  }
}

function tmpdirRoots() {
  const roots = new Set([path.resolve(os.tmpdir())]);
  try { roots.add(fs.realpathSync(os.tmpdir())); } catch { /* ignore */ }
  return [...roots];
}

export const FEEDBACK_KINDS = new Set(['bug', 'rigidity', 'missing-primitive', 'oracle-conflict', 'friction', 'integrity-violation']);
export const FEEDBACK_STATUSES = Object.freeze(['open', 'promoted', 'resolved']);

export function scrubFeedbackText(text) {
  let out = String(text ?? '');
  const home = os.homedir();
  if (home) out = out.replaceAll(home, '~');
  for (const tmp of tmpdirRoots()) {
    if (!tmp) continue;
    const prefix = tmp.endsWith(path.sep) ? tmp : tmp + path.sep;
    let idx = out.indexOf(prefix);
    while (idx !== -1) {
      let end = idx + prefix.length;
      while (end < out.length && !/[\s'"`()[\]{},;:<>]/.test(out[end])) end++;
      out = out.slice(0, idx) + '<tmp>' + out.slice(end);
      idx = out.indexOf(prefix, idx + 5);
    }
    out = out.replaceAll(tmp, '<tmp>');
  }
  return out.trim().slice(0, 2000);
}

export const DEFAULT_STATE_DIR_NAME = '.warp';

export function managedWorktreesDir(stateDir) {
  return path.join(path.resolve(stateDir), 'worktrees');
}

export function parseWorktreePorcelain(raw) {
  const entries = [];
  let cur = null;
  for (const line of String(raw ?? '').split('\n')) {
    if (!line.trim()) {
      if (cur) { entries.push(cur); cur = null; }
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (cur) entries.push(cur);
      cur = { path: line.slice('worktree '.length).trim(), prunable: false };
    } else if (cur && line.startsWith('prunable')) {
      cur.prunable = true;
    }
  }
  if (cur) entries.push(cur);
  return entries;
}
