// Layer 2 · Kernel-only probe observer.
// A Receipt is minted only from the exit code of a probe command executed inside a clean
// export of a commit, so dirty, staged or untracked workspace files can never fake a green.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { computeEvidenceKey, normalizeChallenge, normalizeProbe, sha256 } from './schema.mjs';

export const FLAKY_REASON = 'Non-deterministic outcome on identical input closure';
export const TIMEOUT_EXIT_CODE = 124;

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const LEAKY_ENV = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_NAMESPACE',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'NODE_TEST_CONTEXT',
];
const MEMO_LIMIT = 4096;
const TREE_MEMO_LIMIT = 8;

// A commit SHA names immutable content, so everything derived from it is safe to memoize in-process.
const commitMemo = new Map();
const treeMemo = new Map();
const closureMemo = new Map();
const closureFnIds = new WeakMap();
const inflight = new Map();
let closureFnSeq = 0;

function memoSet(map, key, value, limit = MEMO_LIMIT) {
  if (map.size >= limit) map.delete(map.keys().next().value);
  map.set(key, value);
  return value;
}

function sanitizedEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of LEAKY_ENV) delete env[key];
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined && value !== null) env[key] = String(value);
  }
  return env;
}

function git(repoDir, args, extraEnv) {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', repoDir, ...args],
      { env: sanitizedEnv(extraEnv), encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) reject(new Error(`git ${args[0]} failed in ${repoDir}: ${String(stderr || err.message).trim()}`));
        else resolve(stdout);
      },
    );
  });
}

async function resolveCommit(repo, commitSha) {
  const rev = typeof commitSha === 'string' ? commitSha.trim() : '';
  if (!rev || rev.startsWith('-')) throw new TypeError(`Invalid commitSha: ${JSON.stringify(commitSha)}`);
  const memoKey = `${repo}\0${rev}`;
  if (FULL_SHA.test(rev) && commitMemo.has(memoKey)) return commitMemo.get(memoKey);
  const [sha, tree] = (await git(repo, ['rev-parse', `${rev}^{commit}`, `${rev}^{tree}`])).trim().split('\n');
  if (!FULL_SHA.test(sha ?? '') || !FULL_SHA.test(tree ?? '')) throw new Error(`Cannot resolve commit ${rev} in ${repo}`);
  return memoSet(commitMemo, `${repo}\0${sha}`, { sha, tree });
}

async function listTree(repo, sha) {
  const key = `${repo}\0${sha}`;
  if (treeMemo.has(key)) return treeMemo.get(key);
  const out = await git(repo, ['ls-tree', '-r', '-z', '--full-tree', sha]);
  const entries = out.split('\0').filter(Boolean).map((row) => {
    const tab = row.indexOf('\t');
    const [mode, , oid] = row.slice(0, tab).split(' ');
    return { path: row.slice(tab + 1), mode, oid };
  });
  return memoSet(treeMemo, key, entries, TREE_MEMO_LIMIT);
}

function normalizeRead(read) {
  const rel = path.posix.normalize(String(read).replaceAll('\\', '/')).replace(/^\.\//, '').replace(/\/+$/, '');
  if (rel === '..' || rel.startsWith('../') || path.posix.isAbsolute(rel)) {
    throw new RangeError(`probe.reads entry escapes the checkout: ${read}`);
  }
  return rel === '' ? '.' : rel;
}

function readMatcher(read) {
  if (!/[*?]/.test(read)) return (p) => p === read || p.startsWith(`${read}/`);
  const source = read
    .split(/(\*\*\/|\*\*|\*|\?)/)
    .map((part) => {
      if (part === '**/') return '(?:.*/)?';
      if (part === '**') return '.*';
      if (part === '*') return '[^/]*';
      if (part === '?') return '[^/]';
      return part.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    })
    .join('');
  const re = new RegExp(`^${source}(?:/.*)?$`);
  return (p) => re.test(p);
}

/**
 * Built-in input closure: SHA-256 over the (path, mode, blob id) of every file the clean checkout
 * of `commit` holds under `reads`. Blob ids are content hashes of exactly those files, so this is
 * the same identity a reader over the extracted files would compute, without paying for the
 * extraction on the cache-hit path.
 */
async function gitClosureHash(repo, commit, reads) {
  if (reads.includes('.')) return commit.tree;
  const entries = await listTree(repo, commit.sha);
  const files = new Map();
  const missing = [];
  for (const read of reads) {
    const matches = readMatcher(read);
    let hits = 0;
    for (const entry of entries) {
      if (matches(entry.path)) {
        files.set(entry.path, `${entry.mode}:${entry.oid}`);
        hits++;
      }
    }
    if (hits === 0) missing.push(read);
  }
  return sha256({ v: 1, files: [...files].sort((a, b) => (a[0] < b[0] ? -1 : 1)), missing });
}

async function materializeCommit(repo, sha) {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'warp-probe-'));
  const treeDir = path.join(root, 'tree');
  try {
    await fs.promises.mkdir(treeDir);
    // Private throwaway index: the repository's own index and working tree are never read or written.
    const env = { GIT_INDEX_FILE: path.join(root, 'index') };
    await git(repo, ['read-tree', sha], env);
    await git(repo, ['checkout-index', '--all', '--force', `--prefix=${treeDir}${path.sep}`], env);
    for (const depDir of ['node_modules', '.venv']) {
      const srcDep = path.join(repo, depDir);
      const dstDep = path.join(treeDir, depDir);
      if (fs.existsSync(srcDep) && !fs.existsSync(dstDep)) {
        await fs.promises.symlink(srcDep, dstDep, 'dir');
      }
    }
    const pkgsDir = path.join(repo, 'packages');
    if (fs.existsSync(pkgsDir) && fs.existsSync(path.join(treeDir, 'packages'))) {
      for (const ent of fs.readdirSync(pkgsDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const subSrc = path.join(pkgsDir, ent.name, 'node_modules');
        const subDst = path.join(treeDir, 'packages', ent.name, 'node_modules');
        if (fs.existsSync(subSrc) && fs.existsSync(path.dirname(subDst)) && !fs.existsSync(subDst)) {
          await fs.promises.symlink(subSrc, subDst, 'dir');
        }
      }
    }
    return { root, treeDir };
  } catch (err) {
    await fs.promises.rm(root, { recursive: true, force: true });
    throw err;
  }
}

function resolveInside(rootDir, rel) {
  const target = path.resolve(rootDir, rel || '.');
  const back = path.relative(rootDir, target);
  if (back === '..' || back.startsWith(`..${path.sep}`) || path.isAbsolute(back)) {
    throw new RangeError(`probe.cwd escapes the clean checkout: ${rel}`);
  }
  return target;
}

function killGroup(child) {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }
}

/** Runs a shell command in its own process group; the whole group is killed on timeout and on exit. */
export function runShellCommand({ command, cwd, timeoutMs = 30_000, env = {} }) {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const digest = crypto.createHash('sha256');
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer = null;
    let graceTimer = null;

    const finish = (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      resolve({
        exitCode,
        timedOut,
        durationMs: Math.round(performance.now() - startedAt),
        stdoutDigest: digest.digest('hex'),
        stderr,
      });
    };

    let child;
    try {
      child = spawn(command, { cwd, env: sanitizedEnv(env), shell: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      stderr = `spawn failed: ${err.message}`;
      finish(127);
      return;
    }

    const exitCodeOf = (code, signal) => {
      if (timedOut) return TIMEOUT_EXIT_CODE;
      if (Number.isInteger(code)) return code;
      return 128 + (os.constants.signals[signal] ?? 0);
    };
    let exitCode = null;

    child.stdout.on('data', (chunk) => digest.update(chunk));
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-8192);
    });
    child.on('error', (err) => {
      stderr += `spawn failed: ${err.message}`;
      finish(127);
    });
    child.on('exit', (code, signal) => {
      exitCode = exitCodeOf(code, signal);
      // A probe may leave a background process holding the pipes open; do not wait for it forever.
      graceTimer = setTimeout(() => {
        killGroup(child);
        child.stdout.destroy();
        child.stderr.destroy();
        finish(exitCode);
      }, 250);
    });
    child.on('close', (code, signal) => {
      killGroup(child);
      finish(exitCode ?? exitCodeOf(code, signal));
    });
    timer = setTimeout(() => {
      timedOut = true;
      stderr += `\n[kernel] probe timed out after ${timeoutMs}ms`;
      killGroup(child);
    }, timeoutMs);
  });
}

function stderrPreview(stderr) {
  const text = String(stderr ?? '').trim();
  return text.length > 500 ? `…${text.slice(-499)}` : text;
}

function closureFnId(fn) {
  if (!fn) return 'git';
  if (!closureFnIds.has(fn)) closureFnIds.set(fn, `fn${++closureFnSeq}`);
  return closureFnIds.get(fn);
}

/**
 * Observe one probe at one commit.
 * `computeClosureHashFn(cleanDir, reads)` is optional (e.g. `graph.computeInputClosureHash`); it is
 * always handed the clean checkout, never the live workspace.
 */
export async function evaluateProbe({ store, repoDir, commitSha, probe, computeClosureHashFn, env = {}, forceRun = false }) {
  if (!store) throw new TypeError('evaluateProbe requires a store');
  const p = normalizeProbe(probe);
  const repo = path.resolve(repoDir);
  const commit = await resolveCommit(repo, commitSha);

  let checkout = null;
  const ensureCheckout = async () => (checkout ??= await materializeCommit(repo, commit.sha));

  try {
    let inputClosureHash;
    if (p.reads.length === 0) {
      inputClosureHash = commit.tree;
    } else {
      const memoKey = [repo, commit.sha, closureFnId(computeClosureHashFn), JSON.stringify(p.reads)].join('\0');
      inputClosureHash = closureMemo.get(memoKey);
      if (!inputClosureHash) {
        const computed = computeClosureHashFn
          ? await computeClosureHashFn((await ensureCheckout()).treeDir, p.reads)
          : await gitClosureHash(repo, commit, [...new Set(p.reads.map(normalizeRead))].sort());
        if (typeof computed !== 'string' || !computed) throw new TypeError('computeClosureHashFn must return a non-empty string');
        inputClosureHash = memoSet(closureMemo, memoKey, computed);
      }
    }

    const envHash = Object.keys(env).length > 0 ? sha256(env) : 'default';
    const evidenceKey = computeEvidenceKey({ probeId: p.id, command: p.command, inputClosureHash, envHash });
    // The store is the authority on quarantine: a stale probe object must not revive a flaky cache.
    const knownFlaky = p.flaky || store.getProbe(p.id)?.flaky === true;
    const cacheable = p.pure !== false && !knownFlaky;
    const prior = store.getCachedReceipt(evidenceKey);
    if (cacheable && prior && forceRun !== true) {
      return { receipt: prior, cacheHit: true, flakyQuarantined: false };
    }

    const flightKey = `${store.dbPath ?? ''}\0${evidenceKey}`;
    if (cacheable && forceRun !== true && inflight.has(flightKey)) {
      return { ...(await inflight.get(flightKey)), cacheHit: true };
    }

    const execution = (async () => {
      const { treeDir, root } = await ensureCheckout();
      const cwd = resolveInside(treeDir, p.cwd);
      const run = await runShellCommand({
        command: p.command,
        cwd,
        timeoutMs: p.timeoutMs,
        env: { ...env, GIT_CEILING_DIRECTORIES: root },
      });
      const passed = run.exitCode === 0;
      let flakyQuarantined = false;
      const before = store.getCachedReceipt(evidenceKey);
      if (before && before.passed !== passed) {
        store.markProbeFlaky(p.id, FLAKY_REASON);
        flakyQuarantined = true;
      }
      const receipt = store.mintAndStoreReceipt({
        evidenceKey,
        commitSha: commit.sha,
        probeId: p.id,
        exitCode: run.exitCode,
        durationMs: run.durationMs,
        stdoutDigest: run.stdoutDigest,
        stderrPreview: stderrPreview(run.stderr),
        inputClosureHash,
        envHash,
      });
      return { receipt, cacheHit: false, flakyQuarantined };
    })();

    if (cacheable) inflight.set(flightKey, execution);
    try {
      return await execution;
    } finally {
      if (inflight.get(flightKey) === execution) inflight.delete(flightKey);
    }
  } finally {
    if (checkout) await fs.promises.rm(checkout.root, { recursive: true, force: true });
  }
}

/**
 * Observe every required probe of a claim. Fail-closed: a required probe missing from the store,
 * or a claim that produced no receipt at all, is never green.
 */
export async function evaluateClaimProbes({ store, repoDir, commitSha, claim, includeHoldout = true, computeClosureHashFn, env = {} }) {
  const missingProbeIds = [];
  const skippedFlakyIds = [];
  const visible = [];
  const holdout = [];
  for (const id of claim?.requiredProbeIds ?? []) {
    const probe = store.getProbe(id);
    if (!probe) missingProbeIds.push(id);
    else if (probe.flaky === true) skippedFlakyIds.push(id);
    else (probe.holdout ? holdout : visible).push(probe);
  }

  const receipts = [];
  const failedProbeIds = [];
  let cacheHits = 0;
  const runSet = async (probes) => {
    let allPassed = true;
    for (const probe of probes) {
      const result = await evaluateProbe({ store, repoDir, commitSha, probe, computeClosureHashFn, env });
      if (result.flakyQuarantined) {
        // Quarantined during this very evaluation: its outcome is noise, neither green nor red.
        skippedFlakyIds.push(probe.id);
        continue;
      }
      receipts.push(result.receipt);
      if (result.cacheHit) cacheHits++;
      if (!result.receipt.passed) {
        allPassed = false;
        failedProbeIds.push(probe.id);
      }
    }
    return allPassed;
  };

  const visibleGreen = await runSet(visible);
  const holdoutGreen = includeHoldout ? await runSet(holdout) : false;

  const visiblePassed = visibleGreen && missingProbeIds.length === 0 && receipts.length > 0;
  const holdoutPassed = includeHoldout && holdoutGreen;
  return {
    passed: visiblePassed && (!includeHoldout || holdoutPassed),
    visiblePassed,
    holdoutPassed,
    holdoutEvaluated: includeHoldout,
    overfitDetected: visiblePassed && includeHoldout && !holdoutPassed,
    receipts,
    cacheHits,
    failedProbeIds,
    missingProbeIds,
    skippedFlakyIds,
  };
}

function dedupKey(probe) {
  return `${probe.cwd || '.'}\0${probe.command.trim().replace(/\s+/g, ' ')}`;
}

/**
 * Zero Prose Veto: a challenge blocks only through an executable probe that is reproducibly red on
 * the candidate commit. Everything else is recorded as a NOTE (or DEDUP) and never stops a claim.
 */
export async function adjudicateChallenge({ store, repoDir, candidateSha, baseSha, challenge, computeClosureHashFn }) {
  let norm;
  try {
    norm = normalizeChallenge(challenge);
  } catch (err) {
    // An unparseable probe is not an executable probe; identity errors (id / claimId) still throw.
    norm = normalizeChallenge({ ...challenge, probe: null });
    store.putChallenge(norm, 'NOTE');
    return { disposition: 'NOTE', reason: 'invalid-probe-not-executable', detail: err.message };
  }
  if (!norm.probe) {
    store.putChallenge(norm, 'NOTE');
    return { disposition: 'NOTE', reason: 'prose-only-no-executable-probe' };
  }

  const key = dedupKey(norm.probe);
  // Only a challenge that actually ran the command counts; a DEDUP record never executed anything.
  const duplicate = store
    .listChallenges(norm.claimId)
    .find((c) => c.id !== norm.id && c.disposition !== 'DEDUP' && c.probe && dedupKey(c.probe) === key);
  if (duplicate) {
    store.putChallenge(norm, 'DEDUP');
    return { disposition: 'DEDUP', reason: 'duplicate-probe-command', duplicateOf: duplicate.id };
  }

  // The Kernel, not the prober, decides flakiness. Prober-declared `reads` are trusted only when a
  // closure function can expand them; otherwise the whole tree is the closure, so an under-declared
  // read set can never pin a stale red receipt onto a later, fixed commit.
  let probe = { ...norm.probe, flaky: false, reads: computeClosureHashFn ? norm.probe.reads : [] };
  let registered = false;
  const existing = store.getProbe(probe.id);
  if (existing) {
    if (dedupKey(existing) === key) {
      probe = existing;
      registered = true;
    } else {
      // Never let a challenge overwrite a different probe that happens to share its id.
      probe = { ...probe, id: `${probe.id}@${sha256(key).slice(0, 8)}` };
    }
  }
  norm = { ...norm, probe };

  let result;
  try {
    result = await evaluateProbe({ store, repoDir, commitSha: candidateSha, probe, computeClosureHashFn });
    if (!result.receipt.passed && !result.cacheHit && !result.flakyQuarantined && !existing?.flaky) {
      // "Reproducible" is observed, not assumed: a fresh red must stay red on an immediate rerun.
      const confirm = await evaluateProbe({ store, repoDir, commitSha: candidateSha, probe, computeClosureHashFn, forceRun: true });
      result = { ...confirm, flakyQuarantined: result.flakyQuarantined || confirm.flakyQuarantined };
    }
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    store.putChallenge(norm, 'NOTE');
    return { disposition: 'NOTE', reason: 'invalid-probe-not-executable', detail: err.message };
  }

  const { receipt, flakyQuarantined } = result;
  if (flakyQuarantined || existing?.flaky) {
    store.putChallenge(norm, 'NOTE');
    return { disposition: 'NOTE', receipt, reason: 'flaky-probe-not-reproducible' };
  }
  if (receipt.passed) {
    store.putChallenge(norm, 'NOTE');
    return { disposition: 'NOTE', receipt, reason: 'probe-passes-on-candidate' };
  }

  if (!registered) store.putProbe(probe);
  store.putChallenge(norm, 'BLOCK');
  const verdict = { disposition: 'BLOCK', receipt, reason: 'reproducible-red-probe-on-candidate', probeId: probe.id };
  if (baseSha) {
    // Informational only: tells the repairer whether the candidate broke this or never satisfied it.
    const base = await evaluateProbe({ store, repoDir, commitSha: baseSha, probe, computeClosureHashFn });
    verdict.basePassed = base.receipt.passed;
    verdict.regression = base.receipt.passed === true;
  }
  return verdict;
}
