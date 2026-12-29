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
const HOLDOUT_CLEARED_ROLES = new Set(['prober', 'blind-prober', 'blind_prober', 'kernel', 'verifier', 'judge']);

/** True iff `role` may view holdout probes. Fail-closed; `allowLead` opts in `lead` (e.g. `where`). */
export function isHoldoutClearedRole(role, { allowLead = false } = {}) {
  const name = String(role ?? '').trim().toLowerCase();
  return HOLDOUT_CLEARED_ROLES.has(name) || (allowLead && name === 'lead');
}
const CHANGE_STRATEGIES = new Set(['direct', 'repair']);
export const KERNEL_MINT = Symbol.for('self-loop-v3.kernel-mint');

const SCRUBBED_GIT_ENV_KEYS = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_SHALLOW_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_SUPER_PREFIX',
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
export const CODE_FILE_RE = /\.(?:mjs|cjs|js|jsx|ts|tsx|mts|cts|py|go|rs|swift|java|kt|lean)$/i;
export const JS_TS_FILE_RE = /\.(?:mjs|cjs|js|jsx|ts|tsx|mts|cts)$/i;
// A test directory anywhere, a `*.test.*` / `*.spec.*` / `*.probe.*` name, Go and Python test names,
// a `probes/` directory or a `probe-*` script; `probe/` and `probe.<ext>` only at the root or in scripts/ (as in v3.5).
export const TEST_FILE_RE = /(?:^|\/)(?:test|tests|__tests__|acceptance|spec|e2e|Tests|probes)\/|\.(?:test|spec|probe)\.[^/]+$|_test\.go$|(?:^|\/)tests\.rs$|_tests?\.rs$|(?:^|\/)test_[^/]*\.py$|_test\.py$|(?:^|\/)probe-[^/]*$|^(?:scripts\/)?probe(?:\/|\.[^/]+$)/;
const GENERATED_RE = /(?:^|\/)(?:dist|build|vendor|generated|\.next|coverage|target)\//;
const MIGRATION_RE = /(?:^|\/)(?:migrations|snapshots|__snapshots__|fixtures\/golden)\//;
const PACKAGE_DIRS = new Set(['packages', 'apps', 'crates', 'services']);
const NOT_A_PACKAGE = new Set(['src', 'test', 'tests', 'acceptance', 'spec']);

const slashed = (file) => String(file ?? '').replaceAll('\\', '/').replace(/^\.\//, '');

export const isCodeFilePath = (file) => CODE_FILE_RE.test(slashed(file));
export const isTestFilePath = (file) => TEST_FILE_RE.test(slashed(file));

/** `packages/<pkg>` (also apps, crates, services), `<pkg>` for `<pkg>/(src|test|tests)/...`, else `.`. */
export function inferPackageRoot(file) {
  const parts = slashed(file).replace(/^\/+/, '').split('/');
  if (parts.length >= 3 && PACKAGE_DIRS.has(parts[0])) return `${parts[0]}/${parts[1]}`;
  if (parts.length >= 3 && !NOT_A_PACKAGE.has(parts[0]) && ['src', 'test', 'tests'].includes(parts[1])) return parts[0];
  return '.';
}

/** Path classification used by entropy, cleanliness and train gates. */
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

const gitExec = (repoDir, args, { env, stderr = 'ignore', maxBuffer = 64 * 1024 * 1024 } = {}) =>
  execFileSync('git', args, { cwd: repoDir, env: cleanGitEnv(env), encoding: 'utf8', stdio: ['ignore', 'pipe', stderr], maxBuffer });

/** Read multiple blobs via one `git cat-file --batch`, omitting missing, non-blob, or binary entries. */
export function readBlobs(repoDir, specs) {
  const list = [...new Set([...(specs ?? [])].map(String).filter((s) => s && !/[\n\r]/.test(s)))];
  const out = new Map();
  if (list.length === 0) return out;
  let buf;
  try {
    buf = execFileSync('git', ['cat-file', '--batch'], {
      cwd: repoDir, env: cleanGitEnv({ GIT_OPTIONAL_LOCKS: '0' }), input: list.join('\n') + '\n', maxBuffer: 2 ** 31 - 1, stdio: ['pipe', 'pipe', 'ignore'],
    });
  } catch { return out; }
  for (let at = 0, i = 0; i < list.length; i++) {
    const nl = buf.indexOf(10, at);
    if (nl < 0) break;
    const header = buf.toString('latin1', at, nl).split(' ');
    at = nl + 1;
    const size = Number(header[2]);
    if (header.length !== 3 || !Number.isInteger(size)) continue;
    const body = buf.subarray(at, at + size);
    at += size + 1;
    if (header[1] === 'blob' && !body.includes(0)) out.set(list[i], body.toString('utf8'));
  }
  return out;
}

/** Regular/symlink entries of a commit tree via one `git ls-tree -r -z --full-tree`. */
export function listCommitTree(repoDir, commitSha) {
  const raw = gitExec(repoDir, ['ls-tree', '-r', '-z', '--full-tree', commitSha], { env: { GIT_OPTIONAL_LOCKS: '0' } });
  const out = [];
  for (const entry of raw.split('\0')) {
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, sha] = entry.slice(0, tab).trim().split(/\s+/);
    out.push({ mode, type, sha, file: entry.slice(tab + 1) });
  }
  return out;
}

/** Plumbing diff of every path whose content, mode or type changed between two commits (`--no-renames`, `-z`). */
export function collectCommitChangedPaths(repoDir, fromSha, toSha) {
  const from = fromSha ? String(fromSha) : null;
  const to = toSha ? String(toSha) : '';
  if (!to || to.startsWith('-') || from?.startsWith('-')) throw new RangeError('collectCommitChangedPaths requires a commit to compare');
  if (from === to) return [];
  let parent = from;
  if (!parent) {
    try { parent = gitExec(repoDir, ['rev-parse', '--verify', '--quiet', `${to}^1^{commit}`]).trim(); } catch { parent = null; }
  }
  const trees = parent ? [`${parent}^{commit}`, `${to}^{commit}`] : ['--root', `${to}^{commit}`];
  const out = gitExec(repoDir, ['diff-tree', '-r', '--no-commit-id', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', ...trees], { stderr: 'pipe' });
  return [...new Set(out.split('\0').filter(Boolean))].sort();
}

/** 1-indexed line numbers added or modified in `file` between `baseSha` and `headSha`. */
export function collectCommitChangedLines(repoDir, baseSha, headSha, file) {
  let diff;
  try { diff = gitExec(repoDir, ['diff', '-U0', '--no-renames', baseSha, headSha, '--', file]); } catch { return []; }
  const lines = [];
  for (const hunk of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    for (let line = start; line < start + count; line++) lines.push(line);
  }
  return lines;
}

/** Resolve the single diff base commit for a review or challenge against `candidateSha`. */
export function resolveReviewBase(repoDir, candidateSha, { explicitBase = null, changeBase = null, verifiedHead = null } = {}) {
  const resolve = (ref) => {
    const s = ref == null ? '' : String(ref).trim();
    if (!repoDir || !s || s.startsWith('-')) return null;
    try { return gitExec(repoDir, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${s}^{commit}`]).trim() || null; } catch { return null; }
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
  const list = excludedVendors instanceof Set || Array.isArray(excludedVendors) ? [...excludedVendors] : [excludedVendors];
  return !new Set(list.map(normalizeVendor).filter((v) => v && v !== 'unknown')).has(prober);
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
  const commitCount = Number(gitExec(repoDir, ['rev-list', '--count', `${baseCommit}..${headCommit}`], { stderr: 'pipe' }).trim());
  const message = gitExec(repoDir, ['log', '-1', '--format=%B', headCommit], { stderr: 'pipe' }).trim();
  const subject = message.split('\n')[0];
  const body = message.slice(subject.length);
  const reason = commitCount !== 1 ? `expected 1 commit, found ${commitCount}`
    : /^(?:warp\(|wip\b)/i.test(subject) ? `procedural subject: ${subject}`
      : !(body.includes('Changed:') && body.includes('Deleted:')) ? 'message body lacks Changed:/Deleted: lines' : null;
  return { ok: !reason, reason, commitCount, message };
}

export function normalizeScopePath(raw) {
  const s = slashed(String(raw ?? '').trim());
  if (!s || s === '.' || s === '*' || s === '**' || s === '**/*') return '*';
  return s.replace(/\/+\*\*$/, '').replace(/\/+\*$/, '').replace(/\/+$/, '') || '*';
}

export function scopeCovers(pattern, targetPath) {
  const rawPat = slashed(String(pattern ?? '').trim());
  const normPat = normalizeScopePath(rawPat);
  const normTarget = normalizeScopePath(targetPath);
  if (normPat === '*') return true;
  if (normTarget === '*') return false;
  if (rawPat.includes('*') || rawPat.includes('?')) {
    // One pass, so a translated `**` is never re-read as `*` or `?`.
    const escaped = rawPat.replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (m) => (m === '**/' ? '(?:.+/)?' : m === '**' ? '.*' : m === '*' ? '[^/]*' : m === '?' ? '[^/]' : `\\${m}`));
    if (new RegExp(`^${escaped}(?:/.*)?$`).test(normTarget)) return true;
  }
  return normTarget === normPat || normTarget.startsWith(`${normPat}/`);
}

export function scopesIntersect(scopeA = [], scopeB = []) {
  const listA = Array.isArray(scopeA) ? scopeA : [scopeA];
  const listB = Array.isArray(scopeB) ? scopeB : [scopeB];
  return listA.some((a) => listB.some((b) => scopeCovers(a, b) || scopeCovers(b, a)));
}

export async function mapLimit(items, limit, workerFn) {
  const list = Array.from(items);
  if (list.length === 0) return [];
  const concurrency = Math.max(1, Math.min(list.length, Math.floor(Number(limit) || 1)));
  const results = new Array(list.length);
  let nextIdx = 0;
  let firstErr = null;
  await Promise.allSettled(Array.from({ length: concurrency }, async () => {
    while (firstErr === null) {
      const idx = nextIdx++;
      if (idx >= list.length) break;
      try { results[idx] = await workerFn(list[idx], idx); } catch (err) { if (firstErr === null) firstErr = err; }
    }
  }));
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
  return crypto.createHash('sha256').update(typeof input === 'string' || Buffer.isBuffer(input) ? input : canonicalJson(input)).digest('hex');
}

export function computeEvidenceKey({
  probeId, command, inputClosureHash, envHash = 'default', cwd = '.', timeoutMs = 30_000, dependencyDigest = 'none', ratchet = null,
}) {
  assertNonEmpty(probeId, 'probeId');
  assertNonEmpty(command, 'command');
  assertNonEmpty(inputClosureHash, 'inputClosureHash');
  return sha256({
    v: 3, probeId: String(probeId).trim(), command: String(command).trim(), inputClosureHash, envHash, cwd, timeoutMs, dependencyDigest,
    ...(ratchet ? { ratchet } : {}),
  });
}

function assertNonEmpty(val, name) {
  if (typeof val !== 'string' || val.trim().length === 0) throw new TypeError(`Invalid ${name}: expected non-empty string`);
  return val.trim();
}
const assertObj = (val, label) => { if (!val || typeof val !== 'object') throw new TypeError(`${label} must be an object`); };
const assertEnum = (val, allowed, name, fallback) => {
  const v = assertNonEmpty(val ?? fallback, name);
  if (!allowed.has(v)) throw new RangeError(`Unsupported ${name}: ${v}`);
  return v;
};
const optStr = (v, fallback = null) => (v ? String(v).trim() : fallback);
const optTrimStr = (v, max = Infinity) => {
  const s = typeof v === 'string' ? v.trim() : '';
  return s ? s.slice(0, max) : null;
};
const posInt = (v, fallback) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback);
const nonNegInt = (v, fallback = 0) => (Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback);
const floorNonNeg = (v) => Math.max(0, Math.floor(v ?? 0));
const clampUnit = (v, fallback) => (Number.isFinite(v) ? Math.min(1, Math.max(0, Number(v))) : fallback);
const strCap = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const finiteOrNull = (v) => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

// A ratchet probe prints a number as its last stdout line; it may never move past the bound in `direction`.
function normalizeRatchet(raw) {
  if (!raw) return null;
  if (raw === true) return { direction: 'down', target: null };
  assertObj(raw, 'probe.ratchet');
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
  assertObj(input, 'Decision');
  const id = assertNonEmpty(input.id, 'decision.id');
  const kind = assertEnum(input.kind, DECISION_KINDS, 'decision.kind', 'goal');
  const tier = assertEnum(input.tier, DECISION_TIERS, 'decision.tier', 'derived_policy');
  const status = assertEnum(input.status, DECISION_STATUSES, 'decision.status', 'live');
  const text = assertNonEmpty(input.text, 'decision.text');
  if ((tier === 'owner_directive' || tier === 'approved_principle') && !input.sourceWordId) {
    throw new TypeError(`Decision tier ${tier} requires sourceWordId`);
  }
  return {
    id, kind, tier, text, status,
    sourceWordId: optStr(input.sourceWordId), sourceSha256: optStr(input.sourceSha256) ?? sha256(text),
    scope: cleanArray(input.scope), probeIds: cleanArray(input.probeIds), denyWrites: cleanArray(input.denyWrites),
    supersedes: optStr(input.supersedes), createdAt: input.createdAt ?? new Date().toISOString(),
  };
}

export function normalizeContract(input) {
  assertObj(input, 'Contract');
  const id = assertNonEmpty(input.id, 'contract.id');
  const [owns, exportsList, depends] = [cleanArray(input.owns), cleanArray(input.exports), cleanArray(input.depends)];
  const clauses = (input.clauses ?? []).map((c, idx) => ({
    id: assertNonEmpty(c.id ?? `${id}-clause-${idx + 1}`, 'clause.id'),
    text: assertNonEmpty(c.text, 'clause.text'),
    severity: c.severity === 'soft' ? 'soft' : 'hard',
  }));
  return {
    id, owns, exports: exportsList, clauses, depends,
    hash: input.hash ?? sha256({ id, owns, exports: exportsList, clauses, depends }),
    frozen: input.frozen !== false, pinnedSha: optStr(input.pinnedSha),
    surfaceExports: input.surfaceExports && typeof input.surfaceExports === 'object' ? input.surfaceExports : null,
    ...(input.surfaceSignatures && typeof input.surfaceSignatures === 'object' ? { surfaceSignatures: input.surfaceSignatures } : {}),
  };
}

export function normalizeProbe(input) {
  assertObj(input, 'Probe');
  const pure = input.pure !== false;
  return {
    id: assertNonEmpty(input.id, 'probe.id'),
    surface: assertEnum(input.surface, PROBE_SURFACES, 'probe.surface', 'cli'),
    command: assertNonEmpty(input.command, 'probe.command'),
    clauseId: optStr(input.clauseId), decisionId: optStr(input.decisionId), cwd: optStr(input.cwd, '.'),
    reads: cleanArray(input.reads), gitRefs: cleanArray(input.gitRefs), pinnedPaths: cleanArray(input.pinnedPaths),
    pure, shareable: input.shareable !== undefined ? Boolean(input.shareable) : pure, exclusive: Boolean(input.exclusive),
    holdout: Boolean(input.holdout), flaky: Boolean(input.flaky),
    tier: PROBE_TIERS.includes(input.tier) ? input.tier : 'active',
    timeoutMs: posInt(input.timeoutMs, 30_000),
    pinnedOracleSha: optStr(input.pinnedOracleSha), ratchet: normalizeRatchet(input.ratchet),
    supersedes: optStr(input.supersedes), supersededBy: optStr(input.supersededBy),
  };
}

export function normalizeClaim(input) {
  assertObj(input, 'Claim');
  const id = assertNonEmpty(input.id, 'claim.id');
  const repairBudget = input.repairBudgetRemaining ?? 1;
  if (!Number.isInteger(repairBudget) || repairBudget < 0 || repairBudget > 1) {
    throw new RangeError(`Monotonic repairBudgetRemaining must be 0 or 1, got ${repairBudget}`);
  }
  const risk = clampUnit(input.risk, 0.2);
  return {
    id, title: assertNonEmpty(input.title ?? id, 'claim.title'),
    state: assertEnum(input.state, CLAIM_STATES, 'claim.state', 'OPEN'),
    risk, declaredRisk: clampUnit(input.declaredRisk, risk),
    goalDecisionIds: cleanArray(input.goalDecisionIds), requiredProbeIds: cleanArray(input.requiredProbeIds),
    scope: cleanArray(input.scope), writeScope: cleanArray(input.writeScope),
    after: cleanArray(input.after), contracts: cleanArray(input.contracts), mutate: cleanArray(input.mutate),
    retire: cleanArray(input.retire ?? input.retires ?? input.retireTargets),
    allowContractUpdate: Boolean(input.allowContractUpdate), consolidate: Boolean(input.consolidate),
    subtract: Boolean(input.subtract),
    retireTests: input.retireTests === true, allowOracleUpdate: Boolean(input.allowOracleUpdate),
    bad: optStr(input.bad), minTokens: posInt(Number(input.minTokens), 1), testBudget: finiteOrNull(input.testBudget),
    lastWitnessPath: optStr(input.lastWitnessPath),
    lastFailureSummary: typeof input.lastFailureSummary === 'string' ? input.lastFailureSummary.slice(0, 2000) : null,
    rootCauseCluster: optStr(input.rootCauseCluster), provisionalAt: optStr(input.provisionalAt),
    repairBudgetRemaining: repairBudget, tokenBudget: posInt(input.tokenBudget, 80_000),
    tokensUsed: nonNegInt(input.tokensUsed), handoffsUsed: nonNegInt(input.handoffsUsed),
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
}

export function normalizeChange(input) {
  assertObj(input, 'Change');
  const baseCommit = assertNonEmpty(input.baseCommit, 'change.baseCommit');
  const headCommit = assertNonEmpty(input.headCommit, 'change.headCommit');
  return {
    id: assertNonEmpty(input.id, 'change.id'), claimId: assertNonEmpty(input.claimId, 'change.claimId'),
    strategy: assertEnum(input.strategy, CHANGE_STRATEGIES, 'change.strategy', 'direct'),
    baseCommit, headCommit,
    diffSha256: optStr(input.diffSha256) ?? sha256(`${baseCommit}..${headCommit}`),
    diffLinesAdded: floorNonNeg(input.diffLinesAdded), diffLinesDeleted: floorNonNeg(input.diffLinesDeleted),
    publicSymbolsDelta: Math.floor(input.publicSymbolsDelta ?? 0),
    reads: cleanArray(input.reads), writes: cleanArray(input.writes),
    contractHashes: input.contractHashes && typeof input.contractHashes === 'object' ? { ...input.contractHashes } : {},
    model: optStr(input.model, 'unknown'), vendor: optStr(input.vendor, 'unknown'),
    tokensUsed: input.tokensUsed === null ? null : floorNonNeg(input.tokensUsed),
    durationMs: floorNonNeg(input.durationMs), createdAt: input.createdAt ?? new Date().toISOString(),
  };
}

// What a package manager or script runner prints around a failure. Never the failure itself.
export const NOISE = /^(?:(?:added|removed|changed|audited) \d+ packages?\b|up to date\b|found \d+ vulnerabilit|\d+ packages? are looking for funding|run `npm fund`|npm (?:warn|notice|info|http|error|ERR!)|> \S|\$ \S|yarn (?:run|install)\b|Done in \d|Progress: |Lockfile is up to date|\[kernel\] |\[setup std(?:out|err)\]|node:internal\/\S+:\d+$|\^+$|Node\.js v\d|triggerUncaughtException\()/i;
export const DIAGNOSTICS = [
  /^(?:Uncaught )?(?:\w+\.)*\w*(?:Error|Exception)\b(?: \[\w+\])?:|\berror TS\d+|: error\b|^(?:FAIL|not ok|panic)\b|^thread '.*' panicked/,
  /\b\w*(?:Error|Exception)\b|\berror\b|\bFAIL(?:ED|URE)?\b|\bnot ok\b|\bpanic(?:ked)?\b|\bassert/i,
];
/** 2: states a failure, 1: mentions one, 0: neither (or runner noise). */
export const diagnosticRank = (line) => (!line || NOISE.test(line) ? 0 : DIAGNOSTICS[0].test(line) ? 2 : DIAGNOSTICS[1].test(line) ? 1 : 0);

export function normalizeReceipt(input, mintToken) {
  if (mintToken !== KERNEL_MINT) {
    throw new Error('Security invariant violation: only the deterministic Kernel may mint Receipt objects');
  }
  const exitCode = Number.isInteger(input.exitCode) ? input.exitCode : 1;
  const timedOut = Boolean(input.timedOut);
  const passed = !timedOut && exitCode === 0 && input.passed !== false;
  return {
    id: assertNonEmpty(input.id ?? `rcpt-${sha256(input).slice(0, 12)}`, 'receipt.id'),
    evidenceKey: assertNonEmpty(input.evidenceKey, 'receipt.evidenceKey'),
    commitSha: assertNonEmpty(input.commitSha, 'receipt.commitSha'),
    probeId: assertNonEmpty(input.probeId, 'receipt.probeId'),
    exitCode, timedOut, passed,
    verdict: PROBE_VERDICTS.has(input.verdict) ? input.verdict : (timedOut ? 'UNKNOWN' : (passed ? 'PASS' : 'FAIL')),
    ...(input.setupFailed === true ? { setupFailed: true } : {}),
    durationMs: floorNonNeg(input.durationMs),
    stdoutDigest: input.stdoutDigest ? String(input.stdoutDigest) : sha256(''),
    stdoutPreview: strCap(input.stdoutPreview, 500), stderrPreview: strCap(input.stderrPreview, 500),
    diagnostic: strCap(input.diagnostic, 500),
    inputClosureHash: assertNonEmpty(input.inputClosureHash ?? 'untracked', 'receipt.inputClosureHash'),
    envHash: optStr(input.envHash, 'default'), witnessPath: optStr(input.witnessPath),
    dependencyDigest: optStr(input.dependencyDigest, 'none'),
    ratchetValue: finiteOrNull(input.ratchetValue), observedAt: input.observedAt ?? new Date().toISOString(),
  };
}

export const FOUR_PILLARS = new Set(['case-overfit', 'boundary-coupling', 'dual-truth', 'dual-control-plane', 'sham-verification']);

export function normalizeChallenge(input) {
  assertObj(input, 'Challenge');
  // Constitutional Law: Nitpicking is unrepresentable. Free-text blocker/verdict fields are stripped.
  const pillar = optTrimStr(input.pillar);
  const evidence = optTrimStr(input.evidence, 2000);
  const baseSha = optTrimStr(input.baseSha);
  return {
    id: assertNonEmpty(input.id, 'challenge.id'), claimId: assertNonEmpty(input.claimId, 'challenge.claimId'),
    proberVendor: assertNonEmpty(input.proberVendor ?? 'unknown', 'challenge.proberVendor'),
    proberModel: assertNonEmpty(input.proberModel ?? 'unknown', 'challenge.proberModel'),
    probe: input.probe && typeof input.probe === 'object' ? normalizeProbe(input.probe) : null,
    candidateSha: input.candidateSha ?? null,
    ...(baseSha ? { baseSha } : {}),
    ...(pillar && FOUR_PILLARS.has(pillar) ? { pillar } : {}),
    ...(evidence ? { evidence } : {}),
    notes: typeof input.notes === 'string' ? input.notes.trim().slice(0, 2000) : '',
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
}

// ---- Pure Linux /proc/<pid>/stat liveness & feedback text helpers ----

export function readLinuxBootId() {
  if (process.platform !== 'linux') return null;
  try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null; } catch { return null; }
}

export function readLinuxProcessInfo(pid) {
  if (process.platform !== 'linux') return null;
  const line = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = line.slice(line.lastIndexOf(')') + 2).split(' ');
  const state = fields[0] ?? '';
  const start = Number(fields[19]);
  if (!Number.isSafeInteger(start) || start < 0) throw new Error('Unreadable process start time');
  const session = Number(fields[3]);
  return { state, exited: state === 'Z' || state === 'X', parent: Number(fields[1]), pgrp: Number(fields[2]), session, start, detached: session === pid && fields[4] === '0' };
}

export function isLinuxOwnerDead(pid, startTicks = null, bootId = null) {
  if (process.platform !== 'linux' || !Number.isSafeInteger(pid) || pid <= 0) return false;
  const bootNow = readLinuxBootId();
  if (bootId && bootNow && bootId !== bootNow) return true;
  try {
    const info = readLinuxProcessInfo(pid);
    return info.exited || (startTicks != null && info.start !== startTicks);
  } catch (err) {
    if (err?.code !== 'ENOENT') return false;
    try { process.kill(pid, 0); return false; } catch (kerr) { return kerr.code === 'ESRCH'; }
  }
}

export const FEEDBACK_KINDS = new Set(['bug', 'rigidity', 'missing-primitive', 'oracle-conflict', 'friction', 'integrity-violation']);
export const FEEDBACK_STATUSES = Object.freeze(['open', 'promoted', 'resolved']);

export function scrubFeedbackText(text) {
  let out = String(text ?? '');
  const home = os.homedir();
  if (home) out = out.replaceAll(home, '~');
  const roots = new Set([path.resolve(os.tmpdir())]);
  try { roots.add(fs.realpathSync(os.tmpdir())); } catch { /* ignore */ }
  for (const tmp of roots) {
    if (!tmp) continue;
    const prefix = tmp.endsWith(path.sep) ? tmp : tmp + path.sep;
    for (let idx = out.indexOf(prefix); idx !== -1; idx = out.indexOf(prefix, idx + 5)) {
      let end = idx + prefix.length;
      while (end < out.length && !/[\s'"`()[\]{},;:<>]/.test(out[end])) end++;
      out = out.slice(0, idx) + '<tmp>' + out.slice(end);
    }
    out = out.replaceAll(tmp, '<tmp>');
  }
  return out.trim().slice(0, 2000);
}

export const DEFAULT_STATE_DIR_NAME = '.warp';
export const managedWorktreesDir = (stateDir) => path.join(path.resolve(stateDir), 'worktrees');

export function parseWorktreePorcelain(raw) {
  const entries = [];
  let cur = null;
  const flush = () => { if (cur) { entries.push(cur); cur = null; } };
  for (const line of String(raw ?? '').split('\n')) {
    if (!line.trim()) flush();
    else if (line.startsWith('worktree ')) { flush(); cur = { path: line.slice(9).trim(), prunable: false }; }
    else if (cur && line.startsWith('prunable')) cur.prunable = true;
  }
  flush();
  return entries;
}

// ---- Single canonical multi-language code lexer (shared by graph & debt) ----

const LEX_JS_EXT = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts']);
const LEX_TS_EXT = new Set(['.ts', '.tsx', '.mts', '.cts']);
const LEX_SLASH_EXT = new Set([...LEX_JS_EXT, '.go', '.rs', '.swift', '.java', '.kt', '.kts', '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.scala',
  '.php', '.dart', '.m', '.mm', '.proto', '.scss', '.less', '.groovy', '.gradle']);
const LEX_HASH_EXT = new Set(['.py', '.rb', '.sh', '.bash', '.zsh', '.pl', '.r', '.ex', '.exs']);
const LEX_OPS = new Set(['>>>=', '...', '===', '!==', '**=', '<<=', '>>=', '>>>', '&&=', '||=', '??=', '<=>', '=>', '==', '!=', '<=', '>=',
  '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '**', '<<', '>>', '::', '->', ':=']);
const LEX_REGEX_WORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
export const LEX_KINDS = Object.freeze({ W: 1, N: 2, O: 3, D: 4, S: 5, R: 6 });
const isLexWordCode = (c) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36 || c > 127;

export function langOfExt(ext, text = '') {
  const e = String(ext ?? '').toLowerCase();
  if (LEX_JS_EXT.has(e)) return { code: true, slash: true, js: true, ts: LEX_TS_EXT.has(e), ext: e };
  if (LEX_SLASH_EXT.has(e)) return { code: true, slash: true, ...(e === '.go' ? { go: true } : e === '.rs' ? { rust: true } : {}), ext: e };
  if (LEX_HASH_EXT.has(e)) return { code: true, hash: true, ...(e === '.py' ? { py: true } : {}), ext: e };
  if (e === '.css' || e === '.sql') return { code: true, block: true, ...(e === '.sql' ? { dash: true } : {}), ext: e };
  // Lean 4: `--` line comments, nested `/- -/` block comments, `"` strings, `'c'` chars, primes in names.
  if (e === '.lean') return { code: true, dash: true, lean: true, ext: e };
  if (!e) {
    const nl = text.indexOf('\n');
    const first = text.slice(0, nl < 0 ? 200 : Math.min(nl, 200));
    return first.startsWith('#!') && !/\b(?:node|deno|bun)\b/.test(first) ? { code: true, hash: true, ext: e } : { code: true, slash: true, js: true, ext: e };
  }
  return { code: false, ext: e };
}

function innerRuns(text, from, to) {
  let runs = 0;
  for (let j = from, run = 0; j < to; j++) {
    const s = text.charCodeAt(j);
    if (s === 92) { j++; run = 0; continue; }
    const kind = s <= 32 ? 0 : isLexWordCode(s) ? 1 : 2;
    if (kind && kind !== run) runs++;
    run = kind;
  }
  return runs;
}

export function lexCode(text, langOrExt, opts = {}) {
  const lang = typeof langOrExt === 'string' ? langOfExt(langOrExt, text) : langOrExt;
  const { W, N, O, D, S, R } = LEX_KINDS;
  const toks = [], kinds = [], wts = [], lines = [], starts = [];
  const n = text.length;
  let line = 1, regexes = 0, i = 0;
  const push = (t, k, w, at) => { toks.push(t); kinds.push(k); wts.push(w); lines.push(line); starts.push(at); };
  const eol = (from) => { const at = text.indexOf('\n', from); return at < 0 ? n : at; };
  const advance = (from, to) => { for (let k = from; k < to; k++) if (text.charCodeAt(k) === 10) line++; return to; };
  const simpleString = (at, q) => {
    let j = at + 1;
    while (j < n) {
      const s = text.charCodeAt(j);
      if (s === 92) { j += 2; continue; }
      if (s === q) return j + 1;
      if (s === 10 && !((lang.rust || lang.lean) && q === 34)) return j;
      j++;
    }
    return n;
  };
  const templateEnd = (at) => {
    let j = at + 1;
    while (j < n) {
      const s = text.charCodeAt(j);
      if (s === 92) { j += 2; continue; }
      if (s === 96) return j + 1;
      if (s === 36 && text.charCodeAt(j + 1) === 123) {
        j += 2;
        for (let depth = 1; j < n;) {
          const e = text.charCodeAt(j);
          if (e === 34 || e === 39) { j = simpleString(j, e); continue; }
          if (e === 96) { j = templateEnd(j); continue; }
          if (e === 47 && text.charCodeAt(j + 1) === 47) { j = eol(j); continue; }
          if (e === 47 && text.charCodeAt(j + 1) === 42) { const end = text.indexOf('*/', j + 2); j = end < 0 ? n : end + 2; continue; }
          if (e === 123) depth++;
          else if (e === 125 && --depth === 0) { j++; break; }
          j++;
        }
        continue;
      }
      j++;
    }
    return n;
  };
  const regexMayStart = () => {
    if (!toks.length) return true;
    const k = kinds.at(-1), t = toks.at(-1);
    if (k === O) return t !== '++' && t !== '--';
    if (k === D) return '([{,;}'.includes(t);
    return k === W && LEX_REGEX_WORDS.has(t);
  };
  if (text.startsWith('#!')) i = eol(0);
  function scan(interpolation = false) {
    let depth = 0;
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 10) { line++; i++; continue; }
      if (c <= 32) { i++; continue; }
      const d = text.charCodeAt(i + 1);
      if ((lang.slash || lang.block) && c === 47 && d === 42) {
        let j = i + 2, nesting = 1;
        while (j < n && nesting) {
          if (text.charCodeAt(j) === 42 && text.charCodeAt(j + 1) === 47) { nesting--; j += 2; }
          else if (lang.rust && text.charCodeAt(j) === 47 && text.charCodeAt(j + 1) === 42) { nesting++; j += 2; }
          else j++;
        }
        i = advance(i, j);
        continue;
      }
      if (lang.lean && c === 47 && d === 45) {
        let j = i + 2, nesting = 1;
        while (j < n && nesting) {
          const e = text.charCodeAt(j), f = text.charCodeAt(j + 1);
          if (e === 45 && f === 47) { nesting--; j += 2; } else if (e === 47 && f === 45) { nesting++; j += 2; } else j++;
        }
        // Unterminated `/-` is no comment (Lean rejects the file): lex on so it cannot blind the gates to the rest.
        if (!nesting) { i = advance(i, j); continue; }
      }
      if (lang.slash && c === 47 && d === 47) { i = eol(i); continue; }
      if (lang.hash && c === 35 && (lang.py || i === 0 || text.charCodeAt(i - 1) <= 32)) { i = eol(i); continue; }
      if (lang.dash && c === 45 && d === 45) { i = eol(i); continue; }
      if (lang.js && c === 47 && regexMayStart()) {
        let j = i + 1;
        for (let cls = false; j < n && text.charCodeAt(j) !== 10; j++) {
          const r = text.charCodeAt(j);
          if (r === 92) j++;
          else if (r === 91) cls = true;
          else if (r === 93) cls = false;
          else if (r === 47 && !cls) break;
        }
        if (j < n && text.charCodeAt(j) === 47 && j > i + 1) {
          let end = j + 1;
          while (end < n && /[a-z]/i.test(text[end])) end++;
          push(opts.splitOps ? '/regex/' : text.slice(i, end), R, 1 + innerRuns(text, i + 1, j), i);
          regexes++;
          i = end;
          continue;
        }
      }
      if (lang.rust && (c === 114 || c === 98 || c === 99)) {
        const p = i + ((c === 98 || c === 99) && d === 114 ? 2 : 1);
        const isRaw = text.charCodeAt(p - 1) === 114;
        let hashes = 0;
        if (isRaw) while (p + hashes < n && text.charCodeAt(p + hashes) === 35) hashes++;
        const qAt = p + hashes, q = text.charCodeAt(qAt);
        if (q === 34 || (!isRaw && hashes === 0 && q === 39 && !(isLexWordCode(text.charCodeAt(qAt + 1)) && text.charCodeAt(qAt + 2) !== 39))) {
          const closeSeq = isRaw ? '"' + '#'.repeat(hashes) : '';
          const close = isRaw ? text.indexOf(closeSeq, qAt + 1) : -1;
          const end = isRaw ? (close < 0 ? n : close + closeSeq.length) : simpleString(qAt, q);
          const closeLen = isRaw ? 1 + hashes : 1;
          const closed = end <= n && end - closeLen > qAt && text.charCodeAt(end - closeLen) === q;
          push(text.slice(i, end), S, 1 + innerRuns(text, qAt + 1, closed ? end - closeLen : end), i);
          i = advance(i, end);
          continue;
        }
      }
      if (lang.lean && c === 96) { i++; continue; }
      if (c === 34 || c === 39 || c === 96) {
        if (lang.rust && c === 39 && isLexWordCode(d) && text.charCodeAt(i + 2) !== 39) { i++; continue; }
        if (c === 96 && lang.js && opts.expandTemplates) {
          const start = i++;
          let dynamic = false;
          while (i < n && text.charCodeAt(i) !== 96) {
            if (text.charCodeAt(i) === 36 && text.charCodeAt(i + 1) === 123) {
              dynamic = true;
              i += 2;
              push('{', D, 0, i - 1);
              scan(true);
              push('}', D, 0, i - 1);
            } else if (text.charCodeAt(i) === 92) {
              if (text.charCodeAt(i + 1) === 10) line++;
              i += 2;
            } else {
              if (text.charCodeAt(i) === 10) line++;
              i++;
            }
          }
          if (i < n) i++;
          push(dynamic ? '<template>' : text.slice(start, i), S, 1, dynamic ? i - 1 : start);
          continue;
        }
        let end, open = 1;
        if (lang.py && d === c && text.charCodeAt(i + 2) === c) {
          const close = text.indexOf(text.slice(i, i + 3), i + 3);
          end = close < 0 ? n : close + 3;
          open = 3;
        } else if (c === 96 && lang.js) end = templateEnd(i);
        else if (c === 96) { const close = text.indexOf('`', i + 1); end = close < 0 ? n : close + 1; } else end = simpleString(i, c);
        const closed = end <= n && end - open > i && text.charCodeAt(end - 1) === c;
        push(text.slice(i, end), S, 1 + innerRuns(text, i + open, closed ? end - open : end), i);
        i = advance(i, end);
        continue;
      }
      if (c >= 48 && c <= 57) {
        let j = i + 1;
        while (j < n) {
          const s = text.charCodeAt(j);
          if (isLexWordCode(s) || (s === 46 && text.charCodeAt(j + 1) >= 48 && text.charCodeAt(j + 1) <= 57)) j++;
          else break;
        }
        push(text.slice(i, j), N, 1, i);
        i = j;
        continue;
      }
      if (isLexWordCode(c)) {
        let j = i + 1;
        while (j < n && (isLexWordCode(text.charCodeAt(j)) || (lang.lean && text.charCodeAt(j) === 39))) j++;
        push(text.slice(i, j), W, 1, i);
        i = j;
        continue;
      }
      if (c === 123) depth++;
      if (c === 125 && --depth < 0 && interpolation) { i++; return; }
      if (!opts.splitOps && c === 46 && d === 46 && text.charCodeAt(i + 2) === 46) { push('...', O, 1, i); i += 3; continue; }
      if (c === 123 || c === 125 || c === 40 || c === 41 || c === 91 || c === 93 || c === 59 || c === 44 || c === 46) {
        push(text[i], D, 0, i);
        i++;
        continue;
      }
      let tok = text[i];
      if (!opts.splitOps) {
        for (const len of [4, 3, 2]) {
          const cand = text.slice(i, i + len);
          if (LEX_OPS.has(cand) || (lang.py && cand === '//')) { tok = cand; break; }
        }
      }
      push(tok, O, 1, i);
      i += tok.length;
    }
  }
  scan(false);
  return { toks, kinds, wts, lines, starts, regexes };
}
