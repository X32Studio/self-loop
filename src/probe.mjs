// Layer 2 · Kernel-only probe observer.
// A Receipt is minted only from the exit code of a probe command executed inside a clean
// export of a commit, so dirty, staged or untracked workspace files can never fake a green.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { cleanGitEnv, computeEvidenceKey, mapLimit, normalizeChallenge, normalizeProbe, sha256 } from './schema.mjs';

export const FLAKY_REASON = 'Non-deterministic outcome on identical input closure';
export const TIMEOUT_EXIT_CODE = 124;

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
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

function git(repoDir, args, extraEnv) {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', repoDir, ...args],
      { env: cleanGitEnv(extraEnv), encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 },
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

// Only link dependencies into directories present in the commit. A tracked
// dependency or symlink must never be replaced by a host directory.
const dependencyPaths = new WeakMap();
async function dependencies(repo, sha) {
  const tree = await listTree(repo, sha);
  let paths = dependencyPaths.get(tree);
  if (!paths) {
    const candidates = new Set(['node_modules', '.venv']);
    const tracked = new Set();
    for (const entry of tree) {
      const parts = entry.path.split('/', 4);
      for (let i = 0; i < Math.min(3, parts.length); i++) {
        const prefix = parts.slice(0, i + 1).join('/');
        if (parts[i] === 'node_modules' || parts[i] === '.venv') {
          tracked.add(prefix);
          break;
        }
        if (i < 2 && parts.length > i + 1) candidates.add(prefix + '/node_modules');
      }
    }
    paths = [...candidates].filter(rel => !tracked.has(rel)).sort();
    dependencyPaths.set(tree, paths);
  }
  const roots = [];
  for (const rel of paths) {
    const absRoot = path.join(repo, rel);
    const stat = fs.statSync(absRoot, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) continue;
    let fileCount = 0;
    let totalSize = 0;
    let maxMtime = stat.mtimeMs;
    let maxCtime = stat.ctimeMs;
    const stack = [absRoot];
    while (stack.length > 0 && fileCount < 8192) {
      const cur = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (ent.name === '.cache') continue;
        const full = path.join(cur, ent.name);
        const st = fs.lstatSync(full, { throwIfNoEntry: false });
        if (!st) continue;
        fileCount++;
        totalSize += st.size;
        if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
        if (st.ctimeMs > maxCtime) maxCtime = st.ctimeMs;
        if (st.isDirectory() && !st.isSymbolicLink() && fileCount < 8192) stack.push(full);
      }
    }
    roots.push([rel, stat.size, fileCount, totalSize, maxMtime, maxCtime]);
  }
  return { roots, digest: roots.length ? sha256(roots) : 'none' };
}

export async function materializeCommit(repo, sha, deps = null, oracle = null) {
  repo = path.resolve(repo);
  sha = (await resolveCommit(repo, sha)).sha;
  deps ??= await dependencies(repo, sha);
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'warp-probe-'));
  const treeDir = path.join(root, 'tree');
  try {
    const common = (await git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
    const gitDir = path.join(root, 'gitdir');
    await fs.promises.mkdir(treeDir);
    // Borrow immutable objects for reads. Every ref, pack and loose object written here is private.
    for (const dir of ['objects/info', 'refs/heads', 'refs/tags']) {
      await fs.promises.mkdir(path.join(gitDir, dir), { recursive: true });
    }
    await fs.promises.writeFile(path.join(gitDir, 'objects/info/alternates'), path.join(common, 'objects') + '\n');
    if (sha.length === 64) {
      await fs.promises.writeFile(path.join(gitDir, 'config'), '[core]\nrepositoryformatversion = 1\n[extensions]\nobjectformat = sha256\n');
    }
    await fs.promises.writeFile(path.join(gitDir, 'HEAD'), sha + '\n');
    await fs.promises.writeFile(path.join(treeDir, '.git'), 'gitdir: ' + gitDir + '\n');
    await git(treeDir, ['read-tree', '--reset', '-u', sha]);
    if (oracle) await git(treeDir, ['checkout', oracle.pinnedOracleSha, '--', ...oracle.pinnedPaths]);
    for (const [rel] of deps.roots) {
      await fs.promises.symlink(path.join(repo, rel), path.join(treeDir, rel), 'dir');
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

// Retain both ends of each stream with bounded memory, even for a noisy child.
function witnessStream() {
  const limit = 4096;
  let head = Buffer.alloc(0);
  let tail = Buffer.alloc(0);
  let size = 0;
  return {
    write(data) {
      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
      size += chunk.length;
      const n = Math.min(chunk.length, limit - head.length);
      if (n) head = Buffer.concat([head, chunk.subarray(0, n)]);
      if (n < chunk.length) tail = Buffer.concat([tail, chunk.subarray(n)]).subarray(-limit);
    },
    text() {
      if (size <= 2 * limit) return Buffer.concat([head, tail]).toString();
      return head.toString() + '\n…[truncated]…\n' + tail.toString();
    },
  };
}

/** Runs a shell command in its own process group; the whole group is killed on timeout and on exit. */
export function runShellCommand({ command, cwd, timeoutMs = 30_000, env = {} }) {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const digest = crypto.createHash('sha256');
    const stdout = witnessStream();
    const stderr = witnessStream();
    let timedOut = false;
    let settled = false;
    let timer = null;
    let graceTimer = null;

    const finish = (exitCode, spawnError = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      resolve({
        exitCode: timedOut ? TIMEOUT_EXIT_CODE : exitCode,
        timedOut,
        spawnError,
        durationMs: Math.round(performance.now() - startedAt),
        stdoutDigest: digest.digest('hex'),
        stdout: stdout.text(),
        stderr: stderr.text(),
      });
    };

    let child;
    try {
      // cleanGitEnv trusts explicit overrides. A forwarded environment must not redirect Git either.
      const extra = { ...env, NODE_TEST_CONTEXT: null };
      for (const key of Object.keys(extra)) {
        if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|PREFIX|SUPER_PREFIX)$/.test(key)) delete extra[key];
      }
      child = spawn(command, {
        cwd, env: cleanGitEnv(extra), shell: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      stderr.write(`spawn failed: ${err.message}`);
      finish(127, true);
      return;
    }

    const exitCodeOf = (code, signal) => {
      if (Number.isInteger(code)) return code;
      return 128 + (os.constants.signals[signal] ?? 0);
    };
    let exitCode = null;

    child.stdout.on('data', chunk => {
      digest.update(chunk);
      stdout.write(chunk);
    });
    child.stderr.on('data', stderr.write);
    child.on('error', (err) => {
      stderr.write(`spawn failed: ${err.message}`);
      finish(127, true);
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
      stderr.write(`\n[kernel] probe timed out after ${timeoutMs}ms`);
      killGroup(child);
    }, timeoutMs);
  });
}

function preview(stream) {
  const text = stream.trim();
  return text.length > 500 ? text.slice(0, 249) + '…' + text.slice(-250) : text;
}

// A writer waits for all earlier readers and fences off every later reader, across calls.
let exclusiveTail = Promise.resolve();
const readers = new Set();
function inProbeLane(exclusive, run) {
  if (exclusive) {
    const result = Promise.allSettled([exclusiveTail, ...readers]).then(run);
    exclusiveTail = result.then(() => {}, () => {});
    return result;
  }
  const result = exclusiveTail.then(run);
  readers.add(result);
  return result.finally(() => readers.delete(result));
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
export async function evaluateProbe({
  store, repoDir, commitSha, probe, computeClosureHashFn, env = {}, forceRun = false,
  allowOracleUpdate = false, writeGreenWitness = false,
}) {
  if (!store) throw new TypeError('evaluateProbe requires a store');
  const p = normalizeProbe(probe);
  const repo = path.resolve(repoDir);
  const commit = await resolveCommit(repo, commitSha);

  const deps = await dependencies(repo, commit.sha);
  const { pinnedPaths } = p;
  const restore = p.pinnedOracleSha && pinnedPaths.length && !allowOracleUpdate;
  const pinnedOracleSha = restore ? (await resolveCommit(repo, p.pinnedOracleSha)).sha : p.pinnedOracleSha;
  const oracle = pinnedOracleSha || pinnedPaths.length || allowOracleUpdate
    ? { pinnedOracleSha, pinnedPaths, allowOracleUpdate: Boolean(allowOracleUpdate) } : null;
  let checkout = null;
  const ensureCheckout = async () => (checkout ??= await materializeCommit(repo, commit.sha, deps, restore ? oracle : null));

  try {
    let inputClosureHash;
    if (p.reads.length === 0) {
      inputClosureHash = commit.tree;
    } else {
      const memoKey = [repo, commit.sha, closureFnId(computeClosureHashFn), JSON.stringify([p.reads, oracle])].join('\0');
      inputClosureHash = closureMemo.get(memoKey);
      if (!inputClosureHash) {
        const computed = computeClosureHashFn
          ? await computeClosureHashFn((await ensureCheckout()).treeDir, p.reads)
          : await gitClosureHash(repo, commit, [...new Set(p.reads.map(normalizeRead))].sort());
        if (typeof computed !== 'string' || !computed) throw new TypeError('computeClosureHashFn must return a non-empty string');
        inputClosureHash = memoSet(closureMemo, memoKey, computed);
      }
    }

    if (oracle) inputClosureHash = sha256({ inputClosureHash, oracle });

    let envHash = Object.keys(env).length > 0 ? sha256(env) : 'default';
    if (p.twinCassette) {
      const cassette = path.resolve(repo, p.twinCassette);
      env = { ...env, WARP_TWIN_CASSETTE: cassette };
      envHash = sha256({ env, cassetteHash: sha256(await fs.promises.readFile(cassette)) });
    }
    const evidenceKey = computeEvidenceKey({
      probeId: p.id, command: p.command, inputClosureHash, envHash,
      cwd: p.cwd, timeoutMs: p.timeoutMs, dependencyDigest: deps.digest,
    });
    // The store is the authority on quarantine: a stale probe object must not revive a flaky cache.
    const knownFlaky = p.flaky || store.getProbe(p.id)?.flaky === true;
    const cacheable = p.pure !== false && !knownFlaky;
    const prior = store.getCachedReceipt(evidenceKey);
    if (writeGreenWitness === true && !prior?.witnessPath) forceRun = true;
    if (cacheable && prior?.verdict && prior.verdict !== 'UNKNOWN' && forceRun !== true) {
      return { receipt: prior, cacheHit: true, flakyQuarantined: false };
    }

    const flightKey = `${store.dbPath ?? ''}\0${evidenceKey}`;
    if (cacheable && forceRun !== true && inflight.has(flightKey)) {
      return { ...(await inflight.get(flightKey)), cacheHit: true };
    }

    const execution = (async () => {
      const { treeDir, root } = await ensureCheckout();
      const cwd = resolveInside(treeDir, p.cwd);
      const run = await inProbeLane(p.exclusive, () => runShellCommand({
        command: p.command,
        cwd,
        timeoutMs: p.timeoutMs,
        env: { ...env, GIT_CEILING_DIRECTORIES: root },
      }));
      const verdict = run.timedOut || run.spawnError ? 'UNKNOWN' : run.exitCode === 0 ? 'PASS' : 'FAIL';
      const passed = verdict === 'PASS';
      let flakyQuarantined = false;
      const before = store.getCachedReceipt(evidenceKey);
      if (before?.verdict && before.verdict !== 'UNKNOWN' && verdict !== 'UNKNOWN' && before.passed !== passed) {
        store.markProbeFlaky(p.id, FLAKY_REASON);
        flakyQuarantined = true;
      }
      // macOS may resolve /var to /private/var in diagnostics.
      const realRoot = fs.realpathSync(root);
      const paths = [treeDir, root, path.join(realRoot, 'tree'), realRoot].sort((a, b) => b.length - a.length);
      const scrub = text => paths.reduce((s, dir) => s.replaceAll(dir, '<checkout>'), text);
      const stdout = scrub(run.stdout);
      const stderr = scrub(run.stderr);
      const id = 'rcpt-' + crypto.randomUUID();
      let witnessPath = null;
      if (store.rootDir && (!passed || writeGreenWitness === true)) {
        witnessPath = path.resolve(store.rootDir, 'witness', id + '.log');
        fs.mkdirSync(path.dirname(witnessPath), { recursive: true });
        fs.writeFileSync(witnessPath, `[stdout]\n${stdout}\n[stderr]\n${stderr}\n`, { mode: 0o600 });
      }
      const receipt = store.mintAndStoreReceipt({
        id,
        witnessPath,
        dependencyDigest: deps.digest,
        evidenceKey,
        commitSha: commit.sha,
        probeId: p.id,
        exitCode: run.exitCode,
        durationMs: run.durationMs,
        stdoutDigest: run.stdoutDigest,
        stdoutPreview: preview(stdout),
        stderrPreview: preview(stderr),
        timedOut: run.timedOut,
        verdict,
        inputClosureHash,
        envHash,
      });
      return { receipt, cacheHit: false, flakyQuarantined };
    })();

    if (cacheable && !forceRun) inflight.set(flightKey, execution);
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
export async function evaluateClaimProbes(options) {
  const { store, repoDir, commitSha, claim, computeClosureHashFn, env, forceRun, writeGreenWitness } = options;
  return observeClaim(options, probe => evaluateProbe({
    store, repoDir, commitSha, probe, computeClosureHashFn, env, forceRun, writeGreenWitness,
    allowOracleUpdate: claim?.allowOracleUpdate,
  }));
}

async function observeClaim({ store, claim, includeHoldout = true, requireComplete = false, jobs = 1 }, observe) {
  const missingProbeIds = [];
  const skippedFlakyIds = [];
  const visible = [];
  const holdout = [];
  let hasHoldouts = false;
  for (const id of claim?.requiredProbeIds ?? []) {
    const probe = store.getProbe(id);
    if (probe?.holdout) {
      if (!includeHoldout) continue;
      hasHoldouts = true;
    }
    if (!probe) missingProbeIds.push(id);
    else if (probe.flaky) skippedFlakyIds.push(id);
    else (probe.holdout ? holdout : visible).push(probe);
  }

  const probes = [...visible, ...holdout];
  const results = await mapLimit(probes, jobs, observe);
  const receipts = [];
  const failedProbeIds = [];
  let cacheHits = 0;
  let holdoutCount = 0;
  let visibleRed = false;
  let visibleUnknown = false;
  let holdoutUnknown = false;
  let holdoutRed = false;
  for (const [i, { receipt, cacheHit, flakyQuarantined }] of results.entries()) {
    const probe = probes[i];
    if (flakyQuarantined) {
      skippedFlakyIds.push(probe.id);
      continue;
    }
    receipts.push(receipt);
    if (cacheHit) cacheHits++;
    if (probe.holdout) holdoutCount++;
    if (receipt.verdict === 'UNKNOWN') {
      if (probe.holdout) holdoutUnknown = true;
      else visibleUnknown = true;
    } else if (!receipt.passed) {
      failedProbeIds.push(probe.id);
      if (probe.holdout) holdoutRed = true;
      else visibleRed = true;
    }
  }
  const unknown = visibleUnknown || holdoutUnknown || missingProbeIds.length || !receipts.length
    || (hasHoldouts && !holdoutCount);
  const complete = !unknown && !skippedFlakyIds.length;
  const verdict = failedProbeIds.length ? 'FAIL' : complete ? 'PASS' : 'UNKNOWN';
  // v3.1 permits partial visible evidence for non-strict callers. Certification always uses verdict.
  const partial = !requireComplete && !unknown && !failedProbeIds.length && (!claim.state || claim.state === 'OPEN');
  const outcome = partial ? 'PASS' : verdict;
  const visiblePassed = !visibleRed && !visibleUnknown && !missingProbeIds.length && receipts.length > 0;
  return {
    passed: outcome === 'PASS',
    verdict,
    complete,
    outcome,
    visiblePassed,
    holdoutPassed: includeHoldout && !holdoutUnknown && !holdoutRed && (!hasHoldouts || holdoutCount > 0),
    holdoutEvaluated: includeHoldout,
    overfitDetected: visiblePassed && holdoutRed,
    receipts,
    cacheHits,
    failedProbeIds,
    missingProbeIds,
    skippedFlakyIds,
  };
}

// Only a change present in the trial can be held to its new obligations.
function trialClaims(store, claims, pendingChanges, includedChangeIds) {
  const standing = claims ?? store.listClaims().filter(c => ['MOOT', 'LANDED', 'PROVEN'].includes(c.state));
  const active = standing.filter(c => c.state !== 'RETIRED');
  if (includedChangeIds === null) return active;
  const included = new Set(includedChangeIds);
  const pending = new Map(pendingChanges.map(ch => [ch.claimId, ch.id]));
  const savings = typeof store.listSavings === 'function' ? store.listSavings() : [];
  const savedBy = new Map(savings.map(s => [s.claimId, s.savedByChangeId]));
  return active.filter(c => {
    if (c.state === 'PROVEN') return included.has(pending.get(c.id));
    if (c.state !== 'MOOT' || pending.has(c.id)) return true;
    return !c.provisionalAt && (!savedBy.has(c.id) || included.has(savedBy.get(c.id)));
  });
}

export async function certifyStanding({
  store, repoDir, commitSha, claims = null, pendingChanges = [], includedChangeIds = null,
  verifyCmd = null, jobs = 4, forceRun = true, preferClaimIds = null, failFast = false,
}) {
  const trial = trialClaims(store, claims, pendingChanges, includedChangeIds);
  const preferred = new Set(preferClaimIds);
  if (preferred.size) trial.sort((a, b) => Number(preferred.has(b.id)) - Number(preferred.has(a.id)));

  const observations = new Map();
  let probeRuns = 0;
  function observe(probe, allowOracleUpdate) {
    const key = JSON.stringify([probe.id, allowOracleUpdate]);
    const prior = observations.get(key);
    if (prior && probe.shareable) return prior;
    // A second private subscriber must bypass both the receipt cache and in-flight deduplication.
    const observation = evaluateProbe({
      store, repoDir, commitSha, probe, allowOracleUpdate, forceRun: forceRun || Boolean(prior),
    }).then(result => {
      if (!result.cacheHit) probeRuns++;
      return result;
    });
    observations.set(key, observation);
    return observation;
  }

  // Prefix trials admit one claim at a time. Parallelize its probes within the same jobs budget.
  const width = failFast ? 1 : Math.max(1, Math.min(trial.length, jobs));
  let stopped = false;
  const results = await mapLimit(trial, width, async claim => {
    if (stopped) return;
    const { verdict, receipts } = await observeClaim(
      { store, claim, requireComplete: true, jobs: jobs / width },
      probe => observe(probe, Boolean(claim.allowOracleUpdate)),
    );
    if (failFast && verdict === 'FAIL') stopped = true;
    return { id: claim.id, verdict, receipts };
  });
  const evaluated = results.filter(Boolean);
  const ids = verdict => evaluated.filter(r => r.verdict === verdict).map(r => r.id);
  const failedClaimIds = ids('FAIL');
  const unknownClaimIds = ids('UNKNOWN');
  let globalReceipt = null;
  if (verifyCmd && !stopped) {
    const probe = { id: 'P-GLOBAL-VERIFY-CMD', command: verifyCmd, pure: false, exclusive: true };
    ({ receipt: globalReceipt } = await evaluateProbe({ store, repoDir, commitSha, probe, forceRun: true }));
    probeRuns++;
  }
  const verdict = failedClaimIds.length || globalReceipt?.verdict === 'FAIL' ? 'FAIL'
    : unknownClaimIds.length || globalReceipt?.verdict === 'UNKNOWN' ? 'UNKNOWN' : 'PASS';
  return {
    passed: verdict === 'PASS', verdict, failedClaimIds, unknownClaimIds, probeRuns, globalReceipt,
    evaluatedClaimIds: evaluated.map(r => r.id),
    receiptsByClaim: Object.fromEntries(evaluated.map(r => [r.id, r.receipts])),
  };
}

function dedupKey(probe) {
  return `${probe.cwd || '.'}\0${probe.command.trim().replace(/\s+/g, ' ')}`;
}

/**
 * Zero Prose Veto: a challenge blocks only through an executable probe that is reproducibly red on
 * the candidate commit. Everything else is recorded as a NOTE (or DEDUP) and never stops a claim.
 */
export async function adjudicateChallenge({ store, repoDir, candidateSha, baseSha, challenge,
  siblingCandidateShas = [], computeClosureHashFn, requireGreenWitness = false }) {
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

  candidateSha = (await resolveCommit(path.resolve(repoDir), candidateSha)).sha;
  norm.candidateSha = candidateSha;
  const key = dedupKey(norm.probe);
  // Only a challenge that actually ran the command counts; a DEDUP record never executed anything.
  const duplicate = store
    .listChallenges(norm.claimId)
    .find((c) => c.candidateSha === candidateSha && c.id !== norm.id && c.disposition !== 'DEDUP' && c.probe && dedupKey(c.probe) === key);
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
    if (result.receipt.verdict === 'FAIL' && !result.cacheHit && !result.flakyQuarantined && !existing?.flaky) {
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
  if (receipt.verdict === 'UNKNOWN') {
    store.putChallenge(norm, 'NOTE');
    return { disposition: 'NOTE', receipt, reason: 'verification-unknown' };
  }
  if (receipt.passed) {
    store.putChallenge(norm, 'NOTE');
    return { disposition: 'NOTE', receipt, reason: 'probe-passes-on-candidate' };
  }

  const verdict = { disposition: 'BLOCK', receipt, reason: 'reproducible-red-probe-on-candidate', probeId: probe.id };
  if (baseSha) {
    const base = await evaluateProbe({ store, repoDir, commitSha: baseSha, probe, computeClosureHashFn });
    verdict.basePassed = base.receipt.passed && !base.flakyQuarantined;
    verdict.regression = verdict.basePassed;
  }
  verdict.siblingPassed = false;
  for (const commitSha of new Set(siblingCandidateShas)) {
    if (commitSha === candidateSha) continue;
    const sibling = await evaluateProbe({ store, repoDir, commitSha, probe, computeClosureHashFn });
    if (sibling.receipt.passed && !sibling.flakyQuarantined) {
      verdict.siblingPassed = true;
      break;
    }
  }
  verdict.greenWitness = Boolean(verdict.basePassed || verdict.siblingPassed);
  if (requireGreenWitness && !verdict.greenWitness) {
    store.putChallenge(norm, 'NOTE');
    return { ...verdict, disposition: 'NOTE', reason: 'unwitnessed-red-probe' };
  }
  if (!registered) store.putProbe(probe);
  store.putChallenge(norm, 'BLOCK');
  return verdict;
}
