// Layer 2 · Oracle strength: changed-cone mutation pricing and the real-session corpus oracle.
// A probe earns its keep by killing mutants nothing else kills; a classifier earns trust by
// refusing zero authentic sessions.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as nodeModule from 'node:module';
import { execFileSync, spawn } from 'node:child_process';
import { JS_TS_FILE_RE, cleanGitEnv, inferPackageRoot, isTestFilePath, readBlobs, scopesIntersect, sha256 } from './schema.mjs';
import { traceImports } from './debt.mjs';

const REGEX_PRECEDING_WORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await',
]);

function regexMayStart(prev) {
  if (prev === '') return true;
  if (REGEX_PRECEDING_WORDS.has(prev)) return true;
  return prev.length === 1 && '(,=:[!&|?{};+-*%<>~^'.includes(prev);
}

/**
 * Returns `source` with every comment, string, template literal and regex literal blanked to
 * spaces (newlines kept), so offsets and line numbers still line up with the original.
 */
export function maskNonCode(source) {
  const src = String(source);
  const out = src.split('');
  const n = src.length;
  let i = 0;
  let prev = '';
  const blank = (from, to) => {
    for (let k = from; k < Math.min(to, n); k++) if (out[k] !== '\n') out[k] = ' ';
  };

  function scanTemplate() {
    const start = i++;
    while (i < n && src[i] !== '`') {
      if (src[i] === '\\') i += 2;
      else if (src[i] === '$' && src[i + 1] === '{') {
        i += 2;
        scanCode(true);
        i++;
      } else i++;
    }
    i++;
    blank(start, i);
  }

  function scanCode(untilClosingBrace) {
    let depth = 0;
    while (i < n) {
      const c = src[i];
      const d = src[i + 1];
      if (c === '/' && d === '/') {
        const start = i;
        while (i < n && src[i] !== '\n') i++;
        blank(start, i);
      } else if (c === '/' && d === '*') {
        const start = i;
        const end = src.indexOf('*/', i + 2);
        i = end < 0 ? n : end + 2;
        blank(start, i);
      } else if (c === '"' || c === "'") {
        const start = i++;
        while (i < n && src[i] !== c && src[i] !== '\n') i += src[i] === '\\' ? 2 : 1;
        i++;
        blank(start, i);
        prev = 'x';
      } else if (c === '`') {
        scanTemplate();
        prev = 'x';
      } else if (c === '/' && regexMayStart(prev)) {
        const start = i++;
        let inClass = false;
        while (i < n && src[i] !== '\n') {
          if (src[i] === '\\') { i += 2; continue; }
          if (src[i] === '[') inClass = true;
          else if (src[i] === ']') inClass = false;
          else if (src[i] === '/' && !inClass) break;
          i++;
        }
        i++;
        while (i < n && /[a-z]/i.test(src[i])) i++;
        blank(start, i);
        prev = 'x';
      } else if (/[A-Za-z_$]/.test(c)) {
        const start = i;
        while (i < n && /[\w$]/.test(src[i])) i++;
        prev = src.slice(start, i);
      } else if (/[0-9]/.test(c)) {
        while (i < n && /[\w.]/.test(src[i])) i++;
        prev = '0';
      } else {
        if (untilClosingBrace) {
          if (c === '{') depth++;
          else if (c === '}') {
            if (depth === 0) return;
            depth--;
          }
        }
        if (!/\s/.test(c)) prev = c;
        i++;
      }
    }
  }

  scanCode(false);
  return out.join('');
}

const TS_FILE = /\.(?:ts|mts|cts)$/i;

/** Node's own TypeScript stripper (no dependency), with its one-time ExperimentalWarning kept off stderr. */
function stripTypes(source, mode = 'strip') {
  if (typeof nodeModule.stripTypeScriptTypes !== 'function') return null;
  const emit = process.emitWarning;
  process.emitWarning = function quiet(warning, ...rest) {
    if (/stripTypeScriptTypes|type strip/i.test(String(warning?.message ?? warning))) return undefined;
    return emit.call(process, warning, ...rest);
  };
  try {
    return nodeModule.stripTypeScriptTypes(source, mode === 'strip' ? { mode } : { mode, sourceMap: false });
  } finally {
    process.emitWarning = emit;
  }
}

/**
 * Whether a TypeScript mutant still parses: false only on a syntax error. Syntax the stripper will not erase
 * (an enum, a namespace) is tried in transform mode where this Node has one; otherwise it is unknown (null)
 * and the mutant is kept, as it is when there is no stripper at all.
 */
function typeScriptParses(source) {
  try {
    return stripTypes(source) === null ? null : true;
  } catch (err) {
    if (err?.code !== 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX') return false;
    try {
      stripTypes(source, 'transform');
      return true;
    } catch (inner) {
      return inner?.code === 'ERR_INVALID_TYPESCRIPT_SYNTAX' ? false : null;
    }
  }
}

/**
 * Blanks what the TypeScript stripper erases (annotations, generics, `as` casts, interfaces, type aliases),
 * offset for offset: a `<` in `Promise<boolean>` is never mutated, a `<` in `a < b && b > c` still is.
 */
function maskTypeScript(masked, source, filePath) {
  if (!TS_FILE.test(filePath)) return masked;
  let stripped;
  try { stripped = stripTypes(source); } catch { return masked; }
  if (typeof stripped !== 'string' || stripped.length !== source.length) return masked;
  const out = masked.split('');
  for (let k = 0; k < source.length; k++) if (stripped[k] !== source[k] && out[k] !== '\n') out[k] = ' ';
  return out.join('');
}

/** `throw <expr>;` -> `{}`: dropping the only assertion on a guard has to cost a kill. Lines are kept. */
function throwSites(masked, lineOf, lineStarts) {
  const sites = [];
  for (const match of masked.matchAll(/(?<![\w$.])throw(?![\w$])/g)) {
    let end = match.index + match[0].length;
    for (let depth = 0; end < masked.length; end++) {
      const c = masked[end];
      if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') { if (--depth < 0) break; } else if (depth === 0 && c === ';') { end++; break; } else if (depth === 0 && c === '\n') break;
    }
    const removed = masked.slice(match.index, end);
    const line = lineOf(match.index);
    sites.push({ op: 'throw', index: match.index, length: end - match.index, replacement: '{}' + '\n'.repeat(removed.split('\n').length - 1),
      label: "'throw <expr>' -> '{}'", line, col: match.index - lineStarts[line - 1] + 1 });
  }
  return sites;
}

const OPERATORS = [
  { op: 'eq', re: /(?<![=!])===(?!=)/g, replacement: '!==', label: "'===' -> '!=='" },
  { op: 'neq', re: /!==/g, replacement: '===', label: "'!==' -> '==='" },
  { op: 'gte', re: /(?<![>=])>=(?!=)/g, replacement: '<', label: "'>=' -> '<'" },
  { op: 'lt', re: /(?<![<])<(?![<=])/g, replacement: '>=', label: "'<' -> '>='" },
  { op: 'and', re: /&&(?!=)/g, replacement: '||', label: "'&&' -> '||'" },
  { op: 'or', re: /\|\|(?!=)/g, replacement: '&&', label: "'||' -> '&&'" },
  { op: 'true', re: /(?<![\w$.])true(?![\w$]|\s*:)/g, replacement: 'false', label: "'true' -> 'false'" },
  { op: 'false', re: /(?<![\w$.])false(?![\w$]|\s*:)/g, replacement: 'true', label: "'false' -> 'true'" },
  { op: 'return', re: /(?<![\w$.])return[ \t]+(?=[^\s;}])/g, replacement: 'return !', label: "'return <expr>' -> 'return !<expr>'" },
];

function findMutationSites(source, filePath = '') {
  const masked = maskTypeScript(maskNonCode(source), source, filePath);
  const lineStarts = [0];
  for (let k = 0; k < source.length; k++) if (source[k] === '\n') lineStarts.push(k + 1);
  const lineOf = (index) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };

  const sites = [];
  for (const { op, re, replacement, label } of OPERATORS) {
    for (const match of masked.matchAll(re)) {
      const index = match.index;
      const line = lineOf(index);
      if (op === 'return') {
        // `!` cannot prefix an arrow function or a yield expression; leave those returns alone.
        const lineEnd = masked.indexOf('\n', index);
        const rest = masked.slice(index + match[0].length, lineEnd < 0 ? masked.length : lineEnd);
        if (rest.includes('=>') || /^(?:yield|async)\b/.test(rest)) continue;
      }
      sites.push({ op, index, length: match[0].length, replacement, label, line, col: index - lineStarts[line - 1] + 1 });
    }
  }
  sites.push(...throwSites(masked, lineOf, lineStarts));
  return sites.sort((a, b) => a.index - b.index || (a.op < b.op ? -1 : 1));
}

function sampleEvenly(items, max) {
  if (!(max >= 0) || items.length <= max) return items;
  const picked = [];
  for (let k = 0; k < max; k++) picked.push(items[Math.floor((k * items.length) / max)]);
  return picked;
}

/**
 * Comment/string-aware single-site mutants. `maxMutants` may be a number or
 * `{ maxMutants, lines }` where `lines` restricts mutation to the changed lines of the cone.
 */
export function generateConeMutants(sourceCode, filePath = 'file.mjs', maxMutants = 12) {
  const options = typeof maxMutants === 'object' && maxMutants !== null ? maxMutants : { maxMutants };
  const limit = Number.isFinite(options.maxMutants) ? Math.max(0, Math.floor(options.maxMutants)) : 12;
  const lines = options.lines ? new Set([...options.lines].map(Number)) : null;
  const source = String(sourceCode);
  const mutate = (site) => source.slice(0, site.index) + site.replacement + source.slice(site.index + site.length);
  let sites = findMutationSites(source, filePath).filter((site) => !lines || lines.has(site.line));
  let picked = sampleEvenly(sites, limit);
  // A TypeScript mutant that no longer parses measures nothing: it is struck and the sample drawn again,
  // so the stripper runs on the sampled mutants only (each pass strikes at least one site).
  if (TS_FILE.test(filePath)) {
    const parses = new Map();
    const viable = (site) => {
      if (!parses.has(site)) parses.set(site, typeScriptParses(mutate(site)) !== false);
      return parses.get(site);
    };
    while (!picked.every(viable)) {
      sites = sites.filter((site) => parses.get(site) !== false);
      picked = sampleEvenly(sites, limit);
    }
  }
  return picked.map((site) => ({
    id: `mut-${sha256([filePath, site.line, site.col, site.op].join(':')).slice(0, 10)}`,
    description: `${filePath}:${site.line}:${site.col} ${site.label}`,
    line: site.line,
    mutatedCode: mutate(site),
  }));
}

const LEAKY_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'NODE_TEST_CONTEXT'];

/** Minimal process-group runner: a mutant that loops forever is killed with all its children. */
function runInGroup(command, { cwd, timeoutMs, args = null }) {
  return new Promise((resolve) => {
    const env = { ...process.env };
    for (const key of LEAKY_ENV) delete env[key];
    const startedAt = performance.now();
    let done = false;
    let child;
    const finish = (exitCode) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already gone */ }
      resolve({ exitCode, durationMs: performance.now() - startedAt });
    };
    let timer = null;
    try {
      child = args
        ? spawn(command, args, { cwd, env, detached: true, stdio: 'ignore' })
        : spawn(command, { cwd, env, shell: true, detached: true, stdio: 'ignore' });
    } catch {
      resolve({ exitCode: 127, durationMs: 0 });
      return;
    }
    timer = setTimeout(() => finish(124), timeoutMs);
    child.on('error', () => finish(127));
    child.on('exit', (code) => finish(Number.isInteger(code) ? code : 137));
  });
}

// 'pass', 'fail' (a kill), or 'infra': a timeout or a signal (exit >= 124) says nothing about the mutant.
function interpretOutcome(outcome) {
  if (typeof outcome === 'boolean') return outcome ? 'pass' : 'fail';
  const exitCode = Number.isInteger(outcome?.exitCode) ? outcome.exitCode : null;
  if (exitCode !== null && exitCode >= 124) return 'infra';
  if (outcome && typeof outcome.passed === 'boolean') return outcome.passed ? 'pass' : 'fail';
  return exitCode === 0 ? 'pass' : 'fail';
}

async function copyWorkDir(workDir, label) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `warp-mutant-${label}-`));
  await fs.promises.cp(workDir, dir, { recursive: true, filter: (src) => path.basename(src) !== '.git' });
  return dir;
}

function relativeInside(workDir, file) {
  const rel = path.relative(workDir, path.resolve(workDir, file));
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) throw new RangeError(`targetFile is outside workDir: ${file}`);
  return rel;
}

/**
 * Prices the probe set against single-site mutants of the changed cone.
 * `runProbeCmdFn({ probe, cwd, workDir, mutant, timeoutMs })` may return a boolean, `{ passed }` or
 * `{ exitCode }`; by default the probe command runs in a shell inside the isolated copy.
 * With `computeZeroRent` (default) the full probe x mutant matrix is observed; otherwise each
 * mutant stops at its first kill and `zeroRentProbeIds` stays empty.
 */
async function execProbe(runProbeCmdFn, probe, dir, mutant, timeoutMs) {
  const cwd = path.join(dir, probe.cwd || '.');
  if (runProbeCmdFn) return interpretOutcome(await runProbeCmdFn({ probe, cwd, workDir: dir, mutant, timeoutMs }));
  return interpretOutcome(await runInGroup(probe.command, { cwd, timeoutMs }));
}

export async function measureMutationStrength({
  workDir,
  targetFiles,
  probes,
  runProbeCmdFn,
  maxMutants = 12,
  changedLines = null,
  computeZeroRent = true,
  concurrency = Math.max(1, Math.min(4, os.availableParallelism() - 1)),
}) {
  const root = path.resolve(workDir);
  const activeProbes = (probes ?? []).filter((p) => p && p.flaky !== true);
  const runProbe = (probe, dir, mutant, timeoutMs) => execProbe(runProbeCmdFn, probe, dir, mutant, timeoutMs);

  // Baseline: a probe that is already red on unmutated code would "kill" everything and prove nothing.
  const baselineFailedProbeIds = [];
  const judges = [];
  const baselineDir = await copyWorkDir(root, 'base');
  try {
    for (const probe of activeProbes) {
      const startedAt = performance.now();
      const green = (await runProbe(probe, baselineDir, null, probe.timeoutMs ?? 30_000)) === 'pass';
      const elapsed = performance.now() - startedAt;
      if (!green) baselineFailedProbeIds.push(probe.id);
      else judges.push({ probe, timeoutMs: Math.min(probe.timeoutMs ?? 30_000, Math.max(2_000, Math.ceil(elapsed * 5) + 1_000)) });
    }
  } finally {
    await fs.promises.rm(baselineDir, { recursive: true, force: true });
  }

  let mutants = [];
  for (const file of targetFiles ?? []) {
    const rel = relativeInside(root, file);
    const source = await fs.promises.readFile(path.join(root, rel), 'utf8');
    const lines = changedLines?.[file] ?? changedLines?.[rel] ?? null;
    for (const mutant of generateConeMutants(source, rel, { maxMutants, lines })) mutants.push({ ...mutant, file: rel });
  }
  mutants = sampleEvenly(mutants, maxMutants);

  const killsByMutant = new Map();
  const stillborn = [];
  const infra = new Set();
  const queue = [...mutants];
  const worker = async () => {
    for (let mutant = queue.shift(); mutant; mutant = queue.shift()) {
      const dir = await copyWorkDir(root, mutant.id);
      try {
        const target = path.join(dir, mutant.file);
        await fs.promises.writeFile(target, mutant.mutatedCode, 'utf8');
        // A mutant that does not parse measures nothing about the probes; discard, do not count it.
        if (/\.[cm]?js$/.test(mutant.file)) {
          const check = await runInGroup(process.execPath, { cwd: dir, timeoutMs: 20_000, args: ['--check', target] });
          if (check.exitCode !== 0) {
            stillborn.push(mutant.id);
            continue;
          }
        } else if (TS_FILE.test(mutant.file) && typeScriptParses(mutant.mutatedCode) === false) {
          stillborn.push(mutant.id);
          continue;
        }
        const killers = [];
        for (const { probe, timeoutMs } of judges) {
          const verdict = await runProbe(probe, dir, mutant, timeoutMs);
          if (verdict === 'infra') infra.add(mutant.id);
          if (verdict === 'fail') {
            killers.push(probe.id);
            if (!computeZeroRent) break;
          }
        }
        killsByMutant.set(mutant.id, killers);
      } finally {
        await fs.promises.rm(dir, { recursive: true, force: true });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, mutants.length)) }, worker));

  const viable = mutants.filter((m) => killsByMutant.has(m.id));
  const probeKills = Object.fromEntries(activeProbes.map((p) => [p.id, []]));
  for (const mutant of viable) for (const probeId of killsByMutant.get(mutant.id)) probeKills[probeId].push(mutant.id);
  const surviving = viable
    .filter((m) => killsByMutant.get(m.id).length === 0)
    .map(({ id, description, line, file }) => ({ id, description, line, file }));
  const killed = viable.length - surviving.length;

  // Zero-rent: greedy set cover. Decision-anchored probes are kept unconditionally; every other
  // probe must add at least one mutant kill that the probes kept before it do not already provide.
  const zeroRentProbeIds = [];
  if (computeZeroRent) {
    const covered = new Set();
    const candidates = [];
    for (const { probe } of judges) {
      if (probe.decisionId) for (const id of probeKills[probe.id]) covered.add(id);
      else candidates.push(probe.id);
    }
    while (candidates.length > 0) {
      let best = -1;
      let bestGain = 0;
      candidates.forEach((id, idx) => {
        const gain = probeKills[id].filter((m) => !covered.has(m)).length;
        if (gain > bestGain) { best = idx; bestGain = gain; }
      });
      if (best < 0) break;
      for (const id of probeKills[candidates[best]]) covered.add(id);
      candidates.splice(best, 1);
    }
    zeroRentProbeIds.push(...candidates);
  }

  return {
    total: viable.length,
    killed,
    killRate: viable.length > 0 ? killed / viable.length : 0,
    surviving,
    zeroRentProbeIds,
    probeKills,
    baselineFailedProbeIds,
    stillbornMutantIds: stillborn,
    infraMutantIds: [...infra],
  };
}

const isProbeFile = isTestFilePath;
const UNMUTATED = /(?:^|\/)(?:dist|build|node_modules|vendor|coverage|generated|\.next)\/|\.d\.[cm]?ts$/;

/**
 * Default mutation targets: every non-test JS/TS file of the packages whose tests the change touches, plus
 * what those tests import (before and after), across packages and workspaces. Without a base, every
 * non-test JS/TS file. A test deleted from package A that exercised package B still prices B.
 */
function discoverMutationTargets(git, repoDir, base, head) {
  const all = git(['ls-tree', '-r', '-z', '--full-tree', head]).split('\0').filter((entry) => entry.startsWith('100'))
    .map((entry) => entry.slice(entry.indexOf('\t') + 1)).filter((file) => JS_TS_FILE_RE.test(file) && !isProbeFile(file) && !UNMUTATED.test(file));
  if (!base) return all;
  const touched = changedFiles(git, base, head).filter((file) => isProbeFile(file) && JS_TS_FILE_RE.test(file));
  if (!touched.length) return all;
  const packages = new Set(touched.map(inferPackageRoot));
  const specs = touched.flatMap((file) => [`${base}:${file}`, `${head}:${file}`]);
  const texts = readBlobs(repoDir, specs);
  const seeds = specs.filter((spec) => texts.has(spec)).map((spec) => ({ file: spec.slice(spec.indexOf(':') + 1), text: texts.get(spec) }));
  let reached = [];
  try { reached = traceImports(repoDir, { commitSha: head, seeds }); } catch { reached = []; }
  const mutable = new Set(all);
  const files = [...new Set([...all.filter((file) => packages.has(inferPackageRoot(file))), ...reached.filter((file) => mutable.has(file))])].sort();
  return files.length ? files : all;
}

// Use a private index so a removed test can still judge today's product, and today's
// consolidated tests can judge historical products even if those tests did not exist yet.
async function withProbeTree(git, product, tests, visit) {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'warp-dominance-'));
  const tree = path.join(fs.realpathSync(root), 'tree');
  const env = cleanGitEnv({ GIT_INDEX_FILE: path.join(root, 'index'), GIT_WORK_TREE: tree });
  try {
    fs.mkdirSync(tree);
    git(['read-tree', product], { env });
    if (tests && tests !== product) {
      const paths = changedFiles(git, product, tests).filter(isProbeFile);
      if (paths.length) {
        git(['--literal-pathspecs', 'restore', '--staged', '--source', tests, '--pathspec-from-file=-', '--pathspec-file-nul'],
          { env, input: paths.join('\0') + '\0' });
      }
    }
    git(['checkout-index', '--all', '--prefix=' + tree + path.sep], { env });
    return await visit(tree);
  } finally {
    await fs.promises.rm(root, { recursive: true, force: true });
  }
}

function changedFiles(git, from, to) {
  return git(['diff', '--no-renames', '--ignore-submodules=none', '--name-only', '-z', from, to, '--']).split('\0').filter(Boolean);
}

/** Compare kill identities on one immutable product revision, then replay real regressions. */
export async function verifyConsolidationDominance({
  repoDir, commitSha = 'HEAD', baseSha = null, targetFiles = null, mutate = null, claim = null, beforeProbes = [], afterProbes = [],
  historicalWitnesses = [], maxMutants = 20, concurrency = 4, allowSourceEdits = false, timeoutMs = null, runProbeCmdFn = null,
}) {
  const git = (args, opts) => execFileSync('git', args, {
    cwd: repoDir, encoding: 'utf8', env: cleanGitEnv(), maxBuffer: 64 * 1024 * 1024, ...opts,
  });
  const resolve = ref => git(['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']).trim();
  const head = resolve(commitSha);
  const base = baseSha && resolve(baseSha);
  if (base && !allowSourceEdits) {
    const modifiedSourceFiles = changedFiles(git, base, head).filter(file => !isProbeFile(file));
    if (modifiedSourceFiles.length) return {
      ok: false, dominated: false, reason: 'source-modified-in-test-consolidation', modifiedSourceFiles,
      beforeKills: [], afterKills: [], lostKills: [], gainedKills: [], witnessResults: [],
    };
  }

  const named = [targetFiles, mutate, claim?.mutate].find((files) => Array.isArray(files) && files.length);
  const files = named ?? (targetFiles ? [] : discoverMutationTargets(git, repoDir, base, head));
  const touchedTests = base ? changedFiles(git, base, head).filter(isProbeFile) : [];
  const relevantPaths = [...files, ...touchedTests];
  const inScope = (p) => !relevantPaths.length || !p?.reads?.length || p.readsUnsound || scopesIntersect(p.reads, relevantPaths);
  const timed = probes => probes.map(p => {
    const cwd = path.relative(repoDir, path.resolve(repoDir, p.cwd || '.'));
    if (cwd) relativeInside(repoDir, cwd);
    const own = Number.isFinite(p.timeoutMs) && p.timeoutMs > 0 ? p.timeoutMs : null;
    const cap = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, own ?? timeoutMs) : (own ?? 30_000);
    return { ...p, cwd, timeoutMs: cap };
  });
  const afterAll = timed(afterProbes);
  const measure = (probes, tests) => withProbeTree(git, head, tests, workDir => {
    for (const file of files) {
      const target = path.join(workDir, relativeInside(workDir, file));
      if (fs.realpathSync(target) !== target) throw new RangeError(`Cannot mutate a symlink: ${file}`);
    }
    return measureMutationStrength({ workDir, targetFiles: files, probes, runProbeCmdFn, maxMutants, concurrency, computeZeroRent: true });
  });
  const beforeStrength = await measure(timed(beforeProbes).filter(inScope), base);
  const afterStrength = await measure(afterAll.filter(inScope), head);
  const kills = strength => [...new Set(Object.values(strength.probeKills).flat())].sort();
  const beforeKills = kills(beforeStrength);
  const afterKills = kills(afterStrength);
  const beforeSet = new Set(beforeKills);
  const afterSet = new Set(afterKills);
  const lostKills = beforeKills.filter(id => !afterSet.has(id));
  const gainedKills = afterKills.filter(id => !beforeSet.has(id));

  const replay = ref => withProbeTree(git, resolve(ref), head, async dir => {
    for (const probe of afterAll) {
      if (probe.flaky) continue;
      if (await execProbe(runProbeCmdFn, probe, dir, null, probe.timeoutMs) !== 'pass') return false;
    }
    return true;
  });
  const witnessResults = [];
  for (const { id, badSha, fixedParentSha } of historicalWitnesses) {
    const expired = fixedParentSha && !(await replay(fixedParentSha));
    const status = expired ? 'expired' : (await replay(badSha)) ? 'missed' : 'caught';
    witnessResults.push({ id, status });
  }
  const dominated = lostKills.length === 0;
  return {
    ok: dominated && !witnessResults.some(w => w.status === 'missed'),
    dominated, totalMutants: afterStrength.total, beforeKills, afterKills, lostKills, gainedKills,
    zeroRentProbeIds: afterStrength.zeroRentProbeIds, witnessResults,
  };
}

/**
 * Replays a labelled corpus of real sessions through a classifier.
 * Corpus entry: `{ id?, text, meta?, authentic: boolean }` (`expected: 'accept' | 'reject'` also accepted).
 * A false refusal is an authentic entry the classifier rejected; a false accept is the reverse.
 */
export function evaluateSessionCorpus({ corpus, classifier }) {
  if (typeof classifier !== 'function') throw new TypeError('evaluateSessionCorpus requires a classifier function');
  const failures = [];
  let authenticTotal = 0;
  let falseRefusals = 0;
  let falseAccepts = 0;
  const entries = corpus ?? [];
  entries.forEach((entry, index) => {
    const authentic = typeof entry.authentic === 'boolean' ? entry.authentic : entry.expected === 'accept';
    const verdict = classifier(entry.text, entry.meta ?? {});
    const accepted = typeof verdict === 'boolean' ? verdict : Boolean(verdict?.ok);
    if (authentic) authenticTotal++;
    if (authentic && !accepted) {
      falseRefusals++;
      failures.push({ id: entry.id ?? `#${index}`, kind: 'false-refusal', reason: verdict?.reason ?? null });
    } else if (!authentic && accepted) {
      falseAccepts++;
      failures.push({ id: entry.id ?? `#${index}`, kind: 'false-accept', reason: null });
    }
  });
  return {
    total: entries.length,
    falseRefusals,
    falseAccepts,
    falseRefusalRate: authenticTotal > 0 ? falseRefusals / authenticTotal : 0,
    passed: falseRefusals === 0 && falseAccepts === 0,
    failures,
  };
}
