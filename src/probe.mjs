// Layer 2 · Kernel-only probe observer.
// Receipts are minted only from commands executed inside a clean export of a commit.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile, execFileSync } from 'node:child_process';
import {
  DEFAULT_STATE_DIR_NAME, FOUR_PILLARS, SETTLED_CLAIM_STATES, TERMINAL_OR_ISOLATED_STATES,
  cleanGitEnv, collectCommitChangedLines, computeEvidenceKey, diagnosticRank, isIndependentVendor,
  isLinuxOwnerDead, listCommitTree, managedWorktreesDir, mapLimit, normalizeChallenge,
  normalizeProbe, normalizeVendor, parseWorktreePorcelain, readLinuxBootId,
  readLinuxProcessInfo, resolveReviewBase, scopeCovers, sha256,
} from './schema.mjs';

export const FLAKY_REASON = 'Non-deterministic outcome on identical input closure';
const TIMEOUT_EXIT_CODE = 124;
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MEMO_LIMIT = 4096;
const TREE_MEMO_LIMIT = 8;
const GLOBAL_VERIFY_CLAIM = 'global:verify-cmd';
const REDIRECT_GIT_ENV_RE = /^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|PREFIX|SUPER_PREFIX|SHALLOW_FILE)$/;

const commitMemo = new Map();
const treeMemo = new Map();
const closureMemo = new Map();
const homesMemo = new Map();
const commonDirs = new Map();
const requiresMemo = new Map();
const dependencyPaths = new WeakMap();
const closureFnIds = new WeakMap();
const inflight = new Map();
const refSnapshots = new Map();
const readers = new Set();
let closureFnSeq = 0;
let exclusiveTail = Promise.resolve();
let currentScratchRoot = null;
let scratchExitHookRegistered = false;

// ---- Small filesystem, path & git helpers ----

const isDir = dir => Boolean(fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory());
const isFile = file => Boolean(fs.statSync(file, { throwIfNoEntry: false })?.isFile());
const readDirSafe = (dir, withFileTypes = true) => {
  try { return fs.readdirSync(dir, withFileTypes ? { withFileTypes: true } : undefined); } catch { return []; }
};
const lstatSafe = target => { try { return fs.lstatSync(target); } catch { return null; } };
const rmSafe = target => { try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* best-effort */ } };

function isInside(root, target, allowEqual = true) {
  const rel = path.relative(root, target);
  return (allowEqual || Boolean(rel)) && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function normalizeRead(read) {
  const rel = path.posix.normalize(String(read).replaceAll('\\', '/')).replace(/^\.\//, '').replace(/\/+$/, '');
  if (rel === '..' || rel.startsWith('../') || path.posix.isAbsolute(rel)) {
    throw new RangeError(`probe.reads entry escapes the checkout: ${read}`);
  }
  return rel === '' ? '.' : rel;
}

function resolveInside(rootDir, rel) {
  const target = path.resolve(rootDir, rel || '.');
  if (!isInside(rootDir, target)) throw new RangeError(`probe.cwd escapes the clean checkout: ${rel}`);
  return target;
}

function memoSet(map, key, value, limit = MEMO_LIMIT) {
  if (map.size >= limit) map.delete(map.keys().next().value);
  map.set(key, value);
  return value;
}

function memoLookup(map, key, load, limit) {
  if (map.has(key)) return map.get(key);
  const pending = load().catch(err => {
    if (map.get(key) === pending) map.delete(key);
    throw err;
  });
  return memoSet(map, key, pending, limit);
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

function gitSync(repoDir, args, opts = {}) {
  return execFileSync('git', ['-C', repoDir, ...args], {
    env: cleanGitEnv(), encoding: 'utf8', stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'ignore'],
    maxBuffer: 512 * 1024 * 1024, ...opts,
  });
}

function dirSizeBytes(dir, { skipSymlinks = false } = {}) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    for (const ent of readDirSafe(cur)) {
      const full = path.join(cur, ent.name);
      if (skipSymlinks && ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) stack.push(full);
      else {
        const st = skipSymlinks ? fs.statSync(full, { throwIfNoEntry: false }) : lstatSafe(full);
        if (st) total += st.size;
      }
    }
  }
  return total;
}

async function resolveCommit(repo, commitSha, batch = null) {
  if (batch) return batch.commit ??= resolveCommit(repo, commitSha);
  const rev = typeof commitSha === 'string' ? commitSha.trim() : '';
  if (!rev || rev.startsWith('-')) throw new TypeError(`Invalid commitSha: ${JSON.stringify(commitSha)}`);
  const lookup = async () => {
    const [sha, tree] = (await git(repo, ['rev-parse', `${rev}^{commit}`, `${rev}^{tree}`])).trim().split('\n');
    if (!FULL_SHA.test(sha ?? '') || !FULL_SHA.test(tree ?? '')) throw new Error(`Cannot resolve commit ${rev} in ${repo}`);
    return { sha, tree };
  };
  if (FULL_SHA.test(rev)) return memoLookup(commitMemo, `${repo}\0${rev}`, lookup);
  // Never retain a branch, HEAD or abbreviated revision across calls.
  const commit = await lookup();
  return memoSet(commitMemo, `${repo}\0${commit.sha}`, commit);
}

async function listTree(repo, sha) {
  return memoLookup(treeMemo, `${repo}\0${sha}`, async () =>
    listCommitTree(repo, sha).map(({ mode, sha: oid, file }) => ({ path: file, mode, oid })), TREE_MEMO_LIMIT);
}

async function gitClosureHash(repo, commit, reads) {
  if (reads.includes('.')) return commit.tree;
  const entries = await listTree(repo, commit.sha);
  const files = new Map();
  const missing = [];
  for (const read of reads) {
    let hits = 0;
    for (const entry of entries) {
      if (scopeCovers(read, entry.path)) {
        files.set(entry.path, `${entry.mode}:${entry.oid}`);
        hits++;
      }
    }
    if (hits === 0) missing.push(read);
  }
  return sha256({ v: 1, files: [...files].sort((a, b) => (a[0] < b[0] ? -1 : 1)), missing });
}

// ---- Host dependencies & private clean checkouts ----

async function dependencyHomes(repo) {
  return memoLookup(homesMemo, repo, async () => {
    const [top, common] = (await git(repo, ['rev-parse', '--show-toplevel', '--path-format=absolute', '--git-common-dir'])).trim().split('\n');
    memoSet(commonDirs, repo, common);
    const primary = (await git(repo, ['worktree', 'list', '--porcelain'])).split('\n')[0].replace(/^worktree /, '');
    return [...new Set([top, primary])];
  });
}

async function gitCommonDir(repo) {
  return commonDirs.get(repo) ?? (await git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
}

function shallowBoundary(common) {
  try { return fs.readFileSync(path.join(common, 'shallow'), 'utf8'); }
  catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return null;
  }
}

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
        if (parts[i] === 'node_modules' || parts[i] === '.venv') { tracked.add(prefix); break; }
        if (i < 2 && parts.length > i + 1) candidates.add(prefix + '/node_modules');
      }
      if (entry.path.endsWith('/package.json')) candidates.add(entry.path.slice(0, -'package.json'.length) + 'node_modules');
    }
    paths = [...candidates].filter(rel => !tracked.has(rel)).sort();
    dependencyPaths.set(tree, paths);
  }
  const homes = await dependencyHomes(repo);
  const roots = [];
  const links = [];
  for (const rel of paths) {
    const home = homes.find(dir => isDir(path.join(dir, rel)));
    if (!home) continue;
    const absRoot = path.join(home, rel);
    const stat = fs.statSync(absRoot);
    links.push([rel, home]);
    let fileCount = 0, totalSize = 0, maxMtime = stat.mtimeMs, maxCtime = stat.ctimeMs;
    const stack = [absRoot];
    while (stack.length > 0 && fileCount < 8192) {
      const cur = stack.pop();
      for (const ent of readDirSafe(cur)) {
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
  return { roots, links, digest: roots.length ? sha256(roots) : 'none' };
}

function inspectVenv(root, repo) {
  const names = dir => (isDir(dir) ? fs.readdirSync(dir) : []);
  const sites = [path.join(root, 'Lib/site-packages'), ...names(path.join(root, 'lib')).map(name => path.join(root, 'lib', name, 'site-packages'))];
  for (const site of sites) {
    for (const name of names(site)) {
      if (!/\.(pth|egg-link)$/i.test(name)) continue;
      const file = path.join(site, name);
      if (!isFile(file)) return `cannot verify ${file}`;
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      for (const raw of name.toLowerCase().endsWith('.egg-link') ? lines.slice(0, 1) : lines) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        if (/^import\s/.test(line)) {
          if (line.includes('__editable__') || line.includes(repo)) return `${file} installs an editable import hook`;
          continue;
        }
        const dest = path.resolve(site, line);
        const real = fs.existsSync(dest) ? fs.realpathSync(dest) : dest;
        if (isInside(repo, real) && !isInside(root, real)) return `${file} points into the working tree`;
      }
    }
  }
  return null;
}

function venvLeak(links) {
  for (const [rel, home] of links) {
    if (path.basename(rel) !== '.venv') continue;
    try {
      const leak = inspectVenv(fs.realpathSync(path.join(home, rel)), fs.realpathSync(home));
      if (leak) return leak;
    } catch (err) {
      return `cannot verify editable installs in ${rel} (${err.code ?? err.message})`;
    }
  }
  return null;
}

function linkDependencyRoot(hostRoot, home, target, treeDir) {
  const inRepo = (dest) => {
    const rel = path.relative(home, dest);
    return !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.split(path.sep).includes('node_modules') ? rel : null;
  };
  const packages = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(ent => (ent.isDirectory() && ent.name.startsWith('@')
    ? fs.readdirSync(path.join(dir, ent.name), { withFileTypes: true }).map(sub => [`${ent.name}/${sub.name}`, path.join(dir, ent.name, sub.name), sub])
    : [[ent.name, path.join(dir, ent.name), ent]]));
  const entries = packages(hostRoot);
  const links = new Map(entries.filter(([, , ent]) => ent.isSymbolicLink()).map(([name, from]) => [name, path.resolve(path.dirname(from), fs.readlinkSync(from))]));
  const workspace = new Set([...links].filter(([, dest]) => inRepo(dest) !== null).map(([name]) => name));
  const copied = new Set();
  const store = path.join(hostRoot, '.pnpm');
  for (const id of readDirSafe(store, false)) {
    const dir = path.join(store, id, 'node_modules');
    const back = isDir(dir) && packages(dir).find(([, from, ent]) => ent.isSymbolicLink() && inRepo(path.resolve(path.dirname(from), fs.readlinkSync(from))) !== null);
    if (back) throw Object.assign(new Error(`${id} requires the workspace package ${back[0]} through the pnpm store`), { dependencyLeak: true });
  }
  if (workspace.size) {
    const requires = (from) => {
      if (!requiresMemo.has(from)) {
        let names = [];
        try {
          const pkg = JSON.parse(fs.readFileSync(path.join(from, 'package.json'), 'utf8'));
          names = ['dependencies', 'peerDependencies', 'optionalDependencies'].flatMap(field => Object.keys(pkg[field] ?? {}));
        } catch { /* not a package */ }
        memoSet(requiresMemo, from, names, 16384);
      }
      return requiresMemo.get(from).some(dep => workspace.has(dep) || copied.has(dep));
    };
    for (let grew = true; grew;) {
      grew = false;
      for (const [name, from, ent] of entries) {
        if (ent.isDirectory() && !name.startsWith('.') && !copied.has(name) && requires(from)) grew = Boolean(copied.add(name));
      }
    }
  }
  const shadow = path.join(path.dirname(treeDir), 'deps', path.relative(treeDir, target));
  fs.rmSync(shadow, { recursive: true, force: true });
  fs.rmSync(target, { recursive: true, force: true });
  for (const [name, from, ent] of entries) {
    if (name === '.cache') continue;
    const to = path.join(shadow, name);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (links.has(name)) fs.symlinkSync(workspace.has(name) ? path.join(treeDir, inRepo(links.get(name))) : links.get(name), to);
    else if (name === '.bin' && ent.isDirectory()) {
      fs.mkdirSync(to);
      for (const bin of fs.readdirSync(from)) fs.symlinkSync(fs.realpathSync(path.join(from, bin)), path.join(to, bin));
    } else if (copied.has(name)) fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE });
    else fs.symlinkSync(from, to);
  }
  fs.mkdirSync(shadow, { recursive: true });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.symlinkSync(shadow, target, 'dir');
}

async function materializeCommit(repo, sha, deps = null, oracle = null, refs = '', batch = null) {
  repo = path.resolve(repo);
  sha = (await resolveCommit(repo, sha)).sha;
  deps ??= await dependencies(repo, sha);
  const links = deps.links ?? deps.roots.map(([rel]) => [rel, repo]);
  const leak = venvLeak(links);
  if (leak) throw Object.assign(new Error(leak), { dependencyLeak: true });
  const root = await fs.promises.mkdtemp(path.join(getManagedScratchRoot(), 'warp-probe-'));
  const treeDir = path.join(root, 'tree');
  try {
    const common = await gitCommonDir(repo);
    const gitDir = path.join(root, 'gitdir');
    await fs.promises.mkdir(treeDir);
    for (const dir of ['objects/info', 'refs/heads', 'refs/tags']) {
      await fs.promises.mkdir(path.join(gitDir, dir), { recursive: true });
    }
    await fs.promises.writeFile(path.join(gitDir, 'objects/info/alternates'), path.join(common, 'objects') + '\n');
    if (sha.length === 64) {
      await fs.promises.writeFile(path.join(gitDir, 'config'), '[core]\nrepositoryformatversion = 1\n[extensions]\nobjectformat = sha256\n');
    }
    const snapshot = !refs || typeof refs === 'string' ? { packed: refs, shallow: shallowBoundary(common) } : refs;
    if (snapshot.shallow != null) await fs.promises.writeFile(path.join(gitDir, 'shallow'), snapshot.shallow);
    if (snapshot.packed) await fs.promises.writeFile(path.join(gitDir, 'packed-refs'), snapshot.packed);
    for (const [name, target] of snapshot.symbolic ?? []) {
      const file = resolveInside(gitDir, name);
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(file, 'ref: ' + target + '\n');
    }
    await fs.promises.writeFile(path.join(gitDir, 'HEAD'), sha + '\n');
    // Only the pristine tracked tree and index can be batched; refs, pins and links stay private.
    if (batch) {
      const template = await (batch.template ??= materializeCommit(repo, sha, { links: [] }, null, { shallow: snapshot.shallow }));
      fs.cpSync(template.treeDir, treeDir, { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE });
      fs.copyFileSync(path.join(template.root, 'gitdir', 'index'), path.join(gitDir, 'index'));
    }
    await fs.promises.writeFile(path.join(treeDir, '.git'), 'gitdir: ' + gitDir + '\n');
    if (!batch) await git(treeDir, ['read-tree', '--reset', '-u', sha]);
    if (oracle) await git(treeDir, ['checkout', oracle.pinnedOracleSha, '--', ...oracle.pinnedPaths]);
    for (const [rel, home] of links) {
      if (path.basename(rel) === 'node_modules') linkDependencyRoot(path.join(home, rel), home, path.join(treeDir, rel), treeDir);
      else await fs.promises.symlink(path.join(home, rel), path.join(treeDir, rel), 'dir');
    }
    return { root, treeDir };
  } catch (err) {
    await fs.promises.rm(root, { recursive: true, force: true });
    throw err;
  }
}

async function withProbeBatch(count, run) {
  if (count < 2) return run(null);
  const batch = { tags: new Map() };
  try { return await run(batch); }
  finally {
    const template = await batch.template?.catch(() => null);
    if (template) await fs.promises.rm(template.root, { recursive: true, force: true });
  }
}

async function snapshotRefs(repo, patterns, sha, batch) {
  const shallow = shallowBoundary(await gitCommonDir(repo));
  if (!patterns.length) return { shallow };
  const key = [repo, sha, shallow, ...patterns].join('\0');
  const tags = batch && patterns.every(p => p === 'refs/tags' || p.startsWith('refs/tags/')) ? batch.tags : null;
  if (tags?.has(key)) return tags.get(key);
  if (!refSnapshots.has(key)) {
    const format = '--format=%(objectname)%00%(refname)%00%(*objectname)%00%(symref)';
    const all = patterns.includes('*') || patterns.includes('refs');
    const isTag = pattern => pattern.startsWith('refs/tags');
    const tagPats = all ? [] : patterns.filter(isTag);
    const rest = all ? [] : patterns.filter(pattern => !isTag(pattern));
    refSnapshots.set(key, (async () => {
      const rows = [
        tagPats.length ? await git(repo, ['for-each-ref', format, '--merged=' + sha, '--', ...tagPats]) : '',
        all || rest.length ? await git(repo, ['for-each-ref', format, '--', ...rest]) : '',
      ].join('');
      const symbolic = [];
      const direct = new Map();
      for (const row of rows.split('\n').filter(Boolean)) {
        const [oid, name, peeled, target] = row.split('\0');
        if (target) symbolic.push([name, target]);
        direct.set(target || name, oid + ' ' + (target || name) + '\n' + (peeled ? '^' + peeled + '\n' : ''));
      }
      return { packed: '# pack-refs with: peeled fully-peeled \n' + [...direct.values()].join(''), symbolic };
    })().finally(() => refSnapshots.delete(key)));
  }
  const snapshot = { shallow, ...await refSnapshots.get(key) };
  tags?.set(key, snapshot);
  return snapshot;
}

// ---- Certification session ----

function initCertificationSession(session) {
  session.verifiedEvidence ??= new Map();
  session.inflightEvidence ??= new Map();
  const s = session.stats ??= {};
  for (const k of ['trials', 'probeRuns', 'sessionCacheHits', 'totalDurationMs']) s[k] ??= 0;
  return session;
}

export function createCertificationSession() {
  return initCertificationSession({ id: crypto.randomUUID() });
}

// ---- Process execution & witness capture ----

function killGroup(child) {
  if (!child.pid) return;
  try { process.kill(-child.pid, 'SIGKILL'); }
  catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
}

function witnessStream() {
  const limit = 4096;
  let head = Buffer.alloc(0), tail = Buffer.alloc(0), size = 0, partial = '';
  let best = { rank: 0, line: '' };
  const consider = (line) => {
    const rank = best.rank < 2 && line.length <= 2048 ? diagnosticRank(line.trim()) : 0;
    if (rank > best.rank) best = { rank, line: line.trim().slice(0, 500) };
  };
  return {
    diagnostic() { consider(partial); return best; },
    write(data) {
      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
      size += chunk.length;
      if (best.rank < 2) {
        const lines = (partial + chunk.toString()).split(/\r?\n/);
        partial = lines.pop().slice(-2048);
        lines.forEach(consider);
      }
      const n = Math.min(chunk.length, limit - head.length);
      if (n) head = Buffer.concat([head, chunk.subarray(0, n)]);
      if (n < chunk.length) tail = Buffer.concat([tail, chunk.subarray(n)]).subarray(-limit);
    },
    text() {
      return size <= 2 * limit ? Buffer.concat([head, tail]).toString() : head.toString() + '\n…[truncated]…\n' + tail.toString();
    },
  };
}

function runShellCommand({ command, cwd, timeoutMs = 30_000, env = {} }) {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const digest = crypto.createHash('sha256');
    const stdout = witnessStream();
    const stderr = witnessStream();
    let timedOut = false, settled = false, timer = null, graceTimer = null, exitCode = null;
    const finish = (code, spawnError = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      resolve({
        exitCode: timedOut ? TIMEOUT_EXIT_CODE : code,
        timedOut, spawnError,
        durationMs: Math.round(performance.now() - startedAt),
        stdoutDigest: digest.digest('hex'),
        stdout: stdout.text(),
        stderr: stderr.text(),
        diagnostic: [stderr.diagnostic(), stdout.diagnostic()].sort((a, b) => b.rank - a.rank)[0].line,
      });
    };
    let child;
    try {
      const extra = { ...env, NODE_TEST_CONTEXT: null };
      for (const key of Object.keys(extra)) if (REDIRECT_GIT_ENV_RE.test(key)) delete extra[key];
      child = spawn(command, { cwd, env: cleanGitEnv(extra), shell: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      stderr.write(`spawn failed: ${err.message}`);
      finish(127, true);
      return;
    }
    const exitCodeOf = (code, signal) => (Number.isInteger(code) ? code : 128 + (os.constants.signals[signal] ?? 0));
    child.stdout.on('data', chunk => { digest.update(chunk); stdout.write(chunk); });
    child.stderr.on('data', stderr.write);
    child.on('error', err => { stderr.write(`spawn failed: ${err.message}`); finish(127, true); });
    child.on('exit', (code, signal) => {
      exitCode = exitCodeOf(code, signal);
      graceTimer = setTimeout(() => { killGroup(child); child.stdout.destroy(); child.stderr.destroy(); finish(exitCode); }, 250);
    });
    child.on('close', (code, signal) => { killGroup(child); finish(exitCode ?? exitCodeOf(code, signal)); });
    timer = setTimeout(() => { timedOut = true; stderr.write(`\n[kernel] probe timed out after ${timeoutMs}ms`); killGroup(child); }, timeoutMs);
  });
}

function preview(stream) {
  const text = stream.trim();
  return text.length > 500 ? text.slice(0, 249) + '…' + text.slice(-250) : text;
}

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

// ---- Probe & claim observation ----

export async function evaluateProbe(options) {
  return observeProbe(options, null, options.session);
}

async function observeProbe({
  store, repoDir, commitSha, probe, computeClosureHashFn, env = {}, forceRun = false,
  allowOracleUpdate = false, writeGreenWitness = false, ratchetBound = undefined, evidenceOnly = false,
}, batch = null, session = null) {
  if (!store) throw new TypeError('evaluateProbe requires a store');
  const p = normalizeProbe(probe);
  const repo = path.resolve(repoDir);
  const commit = await resolveCommit(repo, commitSha, batch);

  const deps = await dependencies(repo, commit.sha);
  const { pinnedPaths } = p;
  const restore = p.pinnedOracleSha && pinnedPaths.length && !allowOracleUpdate;
  const pinnedOracleSha = restore ? (await resolveCommit(repo, p.pinnedOracleSha)).sha : p.pinnedOracleSha;
  const oracle = pinnedOracleSha || pinnedPaths.length || allowOracleUpdate
    ? { pinnedOracleSha, pinnedPaths, allowOracleUpdate: Boolean(allowOracleUpdate) } : null;
  const defaultGitRefs = () => {
    if (!store?.rootDir) return [];
    try { const r = JSON.parse(fs.readFileSync(path.join(store.rootDir, 'config.json'), 'utf8'))?.probe?.gitRefs; return Array.isArray(r) ? r.map(String) : []; } catch { return []; }
  };
  const refs = await snapshotRefs(repo, p.gitRefs.length ? p.gitRefs : defaultGitRefs(), commit.sha, batch);
  const leak = venvLeak(deps.links);
  if (leak) {
    deps.digest = sha256({ dependencies: deps.digest, leak });
    forceRun = true;
  }
  let checkout = null;
  const ensureCheckout = async () => (checkout ??= await materializeCommit(repo, commit.sha, deps, restore ? oracle : null, refs, batch));

  try {
    const storedProbe = store.getProbe(p.id);
    const readsUnsound = Boolean(storedProbe?.readsUnsound);
    let rawClosure;
    if (p.reads.length === 0 || readsUnsound || leak) {
      rawClosure = commit.tree;
    } else {
      const memoKey = [repo, commit.sha, closureFnId(computeClosureHashFn), JSON.stringify([p.reads, oracle])].join('\0');
      rawClosure = closureMemo.get(memoKey);
      if (!rawClosure) {
        const computed = computeClosureHashFn
          ? await computeClosureHashFn((await ensureCheckout()).treeDir, p.reads)
          : await gitClosureHash(repo, commit, [...new Set(p.reads.map(normalizeRead))].sort());
        if (typeof computed !== 'string' || !computed) throw new TypeError('computeClosureHashFn must return a non-empty string');
        rawClosure = memoSet(closureMemo, memoKey, computed);
      }
    }

    const finalizeClosure = (raw) => {
      const h = oracle ? sha256({ inputClosureHash: raw, oracle }) : raw;
      return refs.packed || refs.shallow !== null
        ? sha256({ inputClosureHash: h, refs: { ...refs, shallow: refs.shallow ?? 'unshallow' } }) : h;
    };
    const inputClosureHash = finalizeClosure(rawClosure);
    const envHash = Object.keys(env).length > 0 ? sha256(env) : 'default';
    const bound = !p.ratchet ? null : ratchetBound !== undefined ? ratchetBound
      : (typeof store.getProbeWatermark === 'function' ? store.getProbeWatermark(p.id) : null);
    const keyForClosure = (closure) => computeEvidenceKey({
      probeId: p.id, command: p.command, inputClosureHash: closure, envHash,
      cwd: p.cwd, timeoutMs: p.timeoutMs, dependencyDigest: deps.digest,
      ratchet: p.ratchet && { ...p.ratchet, bound: Number.isFinite(bound) ? bound : null },
    });
    const evidenceKey = keyForClosure(inputClosureHash);
    if (evidenceOnly) return evidenceKey;

    const knownFlaky = p.flaky || storedProbe?.flaky === true;
    const cacheable = p.pure !== false && !knownFlaky;
    const shareableInTrial = p.pure !== false || Boolean(p.shareable);
    const reuse = session && cacheable && !leak;
    const hit = receipt => ({ receipt, cacheHit: true, flakyQuarantined: false, consumerExecuted: false });
    if (reuse) {
      const verified = session.verifiedEvidence.get(evidenceKey);
      if (verified && (!forceRun || !verified.imported)) return hit(verified.receipt);
      if (shareableInTrial && session.inflightEvidence.has(evidenceKey)) {
        return { ...await session.inflightEvidence.get(evidenceKey), cacheHit: true, consumerExecuted: false };
      }
    }
    const prior = !forceRun ? store.getCachedReceipt(evidenceKey) : null;
    if (writeGreenWitness === true && !prior?.witnessPath) forceRun = true;
    else if (reuse && !forceRun && prior) {
      if (prior.verdict === 'PASS') {
        session.verifiedEvidence.set(evidenceKey, { receipt: prior, imported: true });
        return hit(prior);
      }
      forceRun = true;
    } else if (!reuse && cacheable && prior?.verdict && prior.verdict !== 'UNKNOWN' && forceRun !== true) {
      return hit(prior);
    }

    const flightKey = `${store.dbPath ?? ''}\0${evidenceKey}`;
    if (cacheable && forceRun !== true && inflight.has(flightKey)) {
      return { ...(await inflight.get(flightKey)), cacheHit: true, consumerExecuted: false };
    }

    const execution = (async () => {
      let dependencyLeak = leak;
      const { treeDir, root } = await ensureCheckout().catch((err) => {
        if (!err.dependencyLeak) throw err;
        dependencyLeak = err.message;
        return { treeDir: os.tmpdir(), root: os.tmpdir() };
      });
      const cwd = dependencyLeak ? treeDir : resolveInside(treeDir, p.cwd);
      const leaked = dependencyLeak ? {
        exitCode: 127, spawnError: true, timedOut: false, durationMs: 0, stdoutDigest: sha256(''), stdout: '',
        stderr: `[kernel] dependency leak: ${dependencyLeak}, which resolves it outside the checkout. Neither green nor red can be trusted. Remove editable workspace links, use node-linker=hoisted for pnpm, or install inside the probe command.`,
      } : null;
      const run = leaked ?? await inProbeLane(p.exclusive, () => runShellCommand({
        command: p.command, cwd, timeoutMs: p.timeoutMs, env: { ...env, GIT_CEILING_DIRECTORIES: root },
      }));
      let verdict = run.timedOut || run.spawnError ? 'UNKNOWN' : run.exitCode === 0 ? 'PASS' : 'FAIL';
      let ratchetValue = null, ratchetWhy = '';
      if (p.ratchet && verdict === 'PASS') {
        const line = run.stdout.split('\n').map(l => l.trim()).filter(Boolean).at(-1);
        const val = line === undefined ? NaN : Number(line);
        if (!Number.isFinite(val)) {
          verdict = 'FAIL';
          ratchetWhy = `ratchet: last stdout line ${JSON.stringify(line ?? '')} is not a number`;
        } else {
          ratchetValue = val;
          if (Number.isFinite(bound) && !(p.ratchet.direction === 'up' ? val >= bound : val <= bound)) {
            verdict = 'FAIL';
            ratchetWhy = `ratchet: ${val} moved ${p.ratchet.direction === 'up' ? 'below' : 'above'} the bound ${bound}`;
          }
        }
      }
      const passed = verdict === 'PASS';
      let flakyQuarantined = false, readsWidened = false;
      let receiptClosure = inputClosureHash, receiptKey = evidenceKey;
      const before = store.getCachedReceipt(evidenceKey);
      // Same-commit flip quarantines flaky; cross-commit flip under narrow reads widens future closures to the full tree.
      const sameTreeOrFullClosure = !before?.commitSha || before.commitSha === commit.sha || !p.reads?.length || readsUnsound;
      if (p.pure !== false && !before?.setupFailed && before?.verdict && before.verdict !== 'UNKNOWN'
          && verdict !== 'UNKNOWN' && before.passed !== passed) {
        if (sameTreeOrFullClosure) {
          store.markProbeFlaky(p.id, FLAKY_REASON);
          flakyQuarantined = true;
        } else {
          readsWidened = true;
          store.markProbeReadsUnsound?.(p.id, { commitA: before.commitSha, commitB: commit.sha, reads: p.reads });
          receiptClosure = finalizeClosure(commit.tree);
          receiptKey = keyForClosure(receiptClosure);
        }
      }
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
        id, witnessPath, dependencyDigest: deps.digest, evidenceKey: receiptKey, commitSha: commit.sha, probeId: p.id,
        exitCode: run.exitCode, durationMs: run.durationMs, stdoutDigest: run.stdoutDigest,
        stdoutPreview: preview(stdout), stderrPreview: preview(stderr),
        diagnostic: passed ? '' : ratchetWhy || scrub(run.diagnostic ?? ''), timedOut: run.timedOut,
        ...(ratchetWhy ? { passed: false } : {}), ratchetValue,
        verdict, inputClosureHash: receiptClosure, envHash,
      });
      return { receipt, cacheHit: false, flakyQuarantined, consumerExecuted: !leaked, readsWidened };
    })();

    if (cacheable && !forceRun) inflight.set(flightKey, execution);
    if (reuse && shareableInTrial) session.inflightEvidence.set(evidenceKey, execution);
    try {
      const { readsWidened, ...result } = await execution;
      if (readsWidened && session) {
        session.verifiedEvidence.delete(evidenceKey);
        if (reuse && result.receipt.verdict !== 'UNKNOWN') {
          session.verifiedEvidence.set(result.receipt.evidenceKey, { receipt: result.receipt, imported: false });
        }
      } else if (reuse && !result.flakyQuarantined && result.receipt.verdict !== 'UNKNOWN') {
        session.verifiedEvidence.set(evidenceKey, { receipt: result.receipt, imported: false });
      }
      return result;
    } finally {
      if (inflight.get(flightKey) === execution) inflight.delete(flightKey);
      if (reuse && shareableInTrial) session.inflightEvidence.delete(evidenceKey);
    }
  } finally {
    if (checkout) await fs.promises.rm(checkout.root, { recursive: true, force: true });
  }
}

export async function evaluateClaimProbes(options) {
  const { store, repoDir, commitSha, claim, computeClosureHashFn, env, forceRun, writeGreenWitness } = options;
  return withProbeBatch(claim?.requiredProbeIds?.length, batch => observeClaim(options, probe => (options.observe ?? observeProbe)({
    store, repoDir, commitSha, probe, computeClosureHashFn, env, forceRun, writeGreenWitness,
    allowOracleUpdate: claim?.allowOracleUpdate,
  }, batch)));
}

async function observeClaim({ store, claim, includeHoldout = true, requireComplete = false, jobs = 1, owed = null, shouldStop = null }, observe) {
  const missingProbeIds = [], skippedFlakyIds = [], visible = [], holdout = [];
  let hasHoldouts = false;
  for (const id of claim?.requiredProbeIds ?? []) {
    const probe = store.getProbe(id);
    if (probe && owed && !owed(probe)) continue;
    if (probe?.holdout) { if (!includeHoldout) continue; hasHoldouts = true; }
    if (!probe) missingProbeIds.push(id);
    else if (probe.flaky) skippedFlakyIds.push(id);
    else (probe.holdout ? holdout : visible).push(probe);
  }
  const probes = [...visible, ...holdout];
  let skippedByStop = false;
  const results = await mapLimit(probes, jobs, async probe => (shouldStop?.() ? (skippedByStop = true, null) : observe(probe)));
  const receipts = [], failedProbeIds = [];
  let cacheHits = 0, holdoutCount = 0, visibleRed = false, visibleUnknown = false, holdoutUnknown = false, holdoutRed = false;
  for (const [i, res] of results.entries()) {
    if (!res) continue;
    const { receipt, cacheHit, flakyQuarantined } = res;
    const probe = probes[i];
    if (flakyQuarantined) { skippedFlakyIds.push(probe.id); continue; }
    receipts.push(receipt);
    if (cacheHit) cacheHits++;
    if (probe.holdout) holdoutCount++;
    if (receipt.verdict === 'UNKNOWN') { if (probe.holdout) holdoutUnknown = true; else visibleUnknown = true; }
    else if (!receipt.passed) { failedProbeIds.push(probe.id); if (probe.holdout) holdoutRed = true; else visibleRed = true; }
  }
  const hasUnknown = visibleUnknown || holdoutUnknown || missingProbeIds.length > 0 || skippedFlakyIds.length > 0 || (hasHoldouts && !holdoutCount);
  const aborted = Boolean(skippedByStop && !failedProbeIds.length && !hasUnknown);
  const verdict = failedProbeIds.length ? 'FAIL' : (!hasUnknown && receipts.length > 0) ? 'PASS' : 'UNKNOWN';
  const complete = !hasUnknown && !aborted && receipts.length > 0;
  const partial = !requireComplete && !aborted && !visibleUnknown && !holdoutUnknown && !missingProbeIds.length
    && !failedProbeIds.length && receipts.length > 0 && !(hasHoldouts && !holdoutCount)
    && (!claim.state || claim.state === 'OPEN');
  const outcome = partial ? 'PASS' : verdict;
  const visiblePassed = !visibleRed && !visibleUnknown && !missingProbeIds.length && receipts.length > 0;
  return {
    passed: outcome === 'PASS', verdict, complete, aborted, outcome, visiblePassed,
    holdoutPassed: includeHoldout && !holdoutUnknown && !holdoutRed && (!hasHoldouts || holdoutCount > 0),
    holdoutEvaluated: includeHoldout, overfitDetected: visiblePassed && holdoutRed,
    receipts, cacheHits, failedProbeIds, missingProbeIds, skippedFlakyIds,
  };
}

// ---- Standing certification ----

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

export const isProbeOffDuty = (p, { includeDemoted = false } = {}) =>
  !p || Boolean(p.supersededBy) || (!includeDemoted && (p.tier === 'demoted' || p.tier === 'soak'));

const offDuty = p => isProbeOffDuty(p, { includeDemoted: false });

export async function certifyStanding(options) {
  const startedAt = performance.now();
  const {
    session = null, store, claims = null, pendingChanges = [], includedChangeIds = null,
    verifyCmd, onlyClaimIds = null, includeDemoted = false,
  } = options;
  const isPrefix = includedChangeIds !== null;
  const active = session ? initCertificationSession(session) : createCertificationSession();
  const only = onlyClaimIds == null ? null : new Set(onlyClaimIds);
  const dormant = new Set();
  const trial = trialClaims(store, claims, pendingChanges, includedChangeIds).filter(claim => {
    if (only && !only.has(claim.id)) return false;
    const ids = claim.requiredProbeIds ?? [];
    if (ids.length > 0 && ids.every(id => Boolean(store.getProbe(id)?.supersededBy))) {
      if (only) { dormant.add(claim.id); return true; }
      return false;
    }
    if (includeDemoted || !(ids.length > 0 && ids.every(id => offDuty(store.getProbe(id))))) return true;
    if (only) dormant.add(claim.id);
    return Boolean(only);
  });
  const owed = claim => probe => (dormant.has(claim.id) ? true : (includeDemoted ? !probe?.supersededBy : !offDuty(probe)));
  const scoped = {
    ...options,
    forceRun: options.forceRun !== undefined ? Boolean(options.forceRun) : (session ? Boolean(includeDemoted) : true),
    failFast: options.failFast !== undefined ? Boolean(options.failFast) : isPrefix,
    isFullTrial: !isPrefix && only === null,
    verifyCmd: only && !only.has(GLOBAL_VERIFY_CLAIM) ? null : verifyCmd,
  };
  const count = trial.reduce((n, claim) => n + (claim.requiredProbeIds?.length ?? 0), scoped.verifyCmd ? 1 : 0);
  const result = await withProbeBatch(count, batch => certifyTrial(scoped, trial, batch, owed));
  const durationMs = performance.now() - startedAt;
  const { stats } = active;
  stats.trials++;
  stats.probeRuns += result.probeRuns;
  stats.sessionCacheHits += result.sessionCacheHits;
  stats.totalDurationMs += durationMs;
  return { ...result, durationMs, probesPerSec: durationMs > 0 ? result.probeRuns * 1000 / durationMs : 0 };
}

function failureRecord(claimId, probe, receipt, flakyQuarantined = false) {
  const verdict = flakyQuarantined ? 'UNKNOWN' : receipt.verdict;
  const diagnostic = probe.holdout ? '' : flakyQuarantined ? FLAKY_REASON : receipt.diagnostic;
  return {
    claimId, probeId: probe.id, verdict, diagnostic,
    summary: probe.holdout ? 'Holdout failed'
      : `Probe ${probe.id} ${verdict === 'FAIL' ? 'failed' : 'is unknown'} (exit ${receipt.exitCode}): ${diagnostic || receipt.stderrPreview || receipt.stdoutPreview}`,
    witnessPath: probe.holdout ? null : receipt.witnessPath,
    durationMs: receipt.durationMs,
  };
}

async function certifyTrial({
  store, repoDir, commitSha, pendingChanges = [], includedChangeIds = null, session = null,
  verifyCmd = null, verifyTimeoutMs = undefined, jobs = 4, forceRun = true, preferClaimIds = null,
  failFast = false, isFullTrial = includedChangeIds === null, onFailure = null,
}, trial, batch, owed = null) {
  const stageProvisionals = store.beginCertification?.(commitSha);
  const preferred = new Set(preferClaimIds);
  if (preferred.size) trial.sort((a, b) => Number(preferred.has(b.id)) - Number(preferred.has(a.id)));
  const failures = [], observations = new Map(), executedReceiptIds = [];
  let probeRuns = 0, sessionCacheHits = 0, stopped = false;
  const observedVerdict = ({ receipt, flakyQuarantined }) => (flakyQuarantined ? 'UNKNOWN' : receipt.verdict);
  const report = (claimId, probe, result) => {
    if (observedVerdict(result) === 'PASS') return;
    const failure = failureRecord(claimId, probe, result.receipt, result.flakyQuarantined);
    failures.push(failure);
    onFailure?.(failure);
  };
  const observe = (probe, allowOracleUpdate) => {
    const key = JSON.stringify([probe.id, probe.command, probe.cwd, probe.reads, probe.pinnedOracleSha, probe.pinnedPaths, probe.ratchet, Boolean(allowOracleUpdate)]);
    const prior = observations.get(key);
    if (prior && (probe.pure !== false || probe.shareable)) {
      if (!session || probe.pure === false) return prior;
      sessionCacheHits++;
      return prior.then(result => ({ ...result, cacheHit: true, consumerExecuted: false }));
    }
    const observation = observeProbe({
      store, repoDir, commitSha, probe, allowOracleUpdate, forceRun: forceRun || Boolean(prior),
    }, batch, prior ? null : session).then(result => {
      if (!result.cacheHit) {
        probeRuns++;
        if (result.consumerExecuted !== false && result.receipt?.id) executedReceiptIds.push(result.receipt.id);
      } else if (session) sessionCacheHits++;
      return result;
    });
    observations.set(key, observation);
    return observation;
  };
  const width = (failFast && preferred.size > 0) ? 1 : Math.max(1, Math.min(trial.length, jobs));
  const evaluated = (await mapLimit(trial, width, async claim => {
    if (stopped) return;
    const probes = [];
    const { verdict, receipts, aborted } = await observeClaim(
      { store, claim, requireComplete: true, jobs: jobs / width, owed: owed?.(claim), shouldStop: () => stopped },
      async probe => {
        probes.push(probe);
        const result = await observe(probe, Boolean(claim.allowOracleUpdate));
        report(claim.id, probe, result);
        const v = observedVerdict(result);
        if (v === 'UNKNOWN' || (failFast && v !== 'PASS')) stopped = true;
        return result;
      },
    );
    if (aborted) return;
    if (verdict === 'UNKNOWN' || (failFast && verdict !== 'PASS')) stopped = true;
    return { id: claim.id, verdict, receipts, claim, probes };
  })).filter(Boolean);
  const ids = v => evaluated.filter(r => r.verdict === v).map(r => r.id);
  const passedClaimIds = ids('PASS'), failedClaimIds = ids('FAIL'), unknownClaimIds = ids('UNKNOWN');
  let globalReceipt = null;
  if (verifyCmd && !stopped) {
    const probe = { id: 'P-GLOBAL-VERIFY-CMD', command: verifyCmd, pure: false, exclusive: true, timeoutMs: verifyTimeoutMs };
    ({ receipt: globalReceipt } = await observeProbe({ store, repoDir, commitSha, probe, forceRun: true }, batch));
    probeRuns++;
    report(GLOBAL_VERIFY_CLAIM, probe, { receipt: globalReceipt });
  }
  const verdict = failedClaimIds.length || globalReceipt?.verdict === 'FAIL' ? 'FAIL'
    : unknownClaimIds.length || globalReceipt?.verdict === 'UNKNOWN' ? 'UNKNOWN' : 'PASS';
  if (verdict === 'PASS' && isFullTrial && pendingChanges.length) {
    const admitted = new Set(pendingChanges.map(ch => ch.claimId));
    stageProvisionals?.(evaluated.filter(({ claim }) =>
      claim.provisionalAt && ['PROVEN', 'MOOT'].includes(claim.state) && !admitted.has(claim.id)));
  }
  return {
    passed: verdict === 'PASS', verdict, passedClaimIds, failedClaimIds, unknownClaimIds, failures,
    probeRuns, sessionCacheHits, globalReceipt, executedReceiptIds,
    evaluatedClaimIds: evaluated.map(r => r.id),
    receiptsByClaim: Object.fromEntries(evaluated.map(r => [r.id, r.receipts])),
  };
}

// ---- Challenge adjudication (Zero Prose Veto + Four-Pillars + 2-strike sham escalation) ----

const dedupKey = probe => `${probe.cwd || '.'}\0${probe.command.trim().replace(/\s+/g, ' ')}`;

export async function adjudicateChallenge({
  store, repoDir, candidateSha, baseSha, challenge,
  siblingCandidateShas = [], computeClosureHashFn, requireGreenWitness = false, builderVendor = null,
}) {
  let norm;
  const note = (reason, extra = {}) => {
    store.putChallenge(norm, 'NOTE');
    return { disposition: 'NOTE', reason, ...extra };
  };
  try {
    norm = normalizeChallenge(challenge);
  } catch (err) {
    norm = normalizeChallenge({ ...challenge, probe: null });
    return note('invalid-probe-not-executable', { detail: err.message });
  }
  const lookupReviewBase = (cand) => {
    const changes = typeof store.listChangesForClaim === 'function' ? store.listChangesForClaim(norm.claimId) : [];
    const matchedChange = changes.findLast((ch) => ch.headCommit === cand) ?? null;
    const verifiedHead = typeof store.getFrontier === 'function' ? store.getFrontier()?.verifiedHead ?? null : null;
    const diffBase = resolveReviewBase(path.resolve(repoDir), cand, {
      explicitBase: baseSha ?? null, changeBase: matchedChange?.baseCommit ?? null, verifiedHead,
    });
    return { matchedChange, diffBase };
  };
  const hasPillarInput = challenge && (challenge.pillar != null || challenge.evidence != null);
  if (!norm.probe && !hasPillarInput) {
    if (candidateSha && repoDir) {
      try { norm.candidateSha = (await resolveCommit(path.resolve(repoDir), candidateSha)).sha; } catch { /* keep null */ }
      const diffBase = norm.candidateSha && lookupReviewBase(norm.candidateSha).diffBase;
      if (diffBase) norm.baseSha = diffBase;
    }
    return note('prose-only-no-executable-probe');
  }

  candidateSha = (await resolveCommit(path.resolve(repoDir), candidateSha)).sha;
  norm.candidateSha = candidateSha;

  if (!norm.probe && hasPillarInput) {
    const { matchedChange, diffBase } = lookupReviewBase(candidateSha);
    if (diffBase) norm.baseSha = diffBase;
    const rawPillar = typeof challenge.pillar === 'string' ? challenge.pillar.trim() : '';
    if (!FOUR_PILLARS.has(rawPillar)) return note('invalid-four-pillars-category');
    const proberNorm = normalizeVendor(norm.proberVendor);
    const explicitVendor = normalizeVendor(builderVendor);
    const candVendor = explicitVendor && explicitVendor !== 'unknown'
      ? explicitVendor : normalizeVendor(matchedChange?.builderVendor ?? matchedChange?.vendor ?? null);
    const validProber = Boolean(proberNorm && proberNorm !== 'unknown');
    if (!validProber || (candVendor && candVendor !== 'unknown' && !isIndependentVendor(proberNorm, [candVendor]))) {
      return note(!validProber ? 'unknown-prober-vendor' : 'same-vendor-self-review', { pillar: norm.pillar, evidence: norm.evidence });
    }
    const claim = typeof store.getClaim === 'function' ? store.getClaim(norm.claimId) : null;
    const evText = norm.evidence ?? '';
    const lineAnchor = /^([^\s:]+):(\d+)\b/.exec(evText);
    const lineAnchored = Boolean(lineAnchor && diffBase && collectCommitChangedLines(repoDir, diffBase, candidateSha, lineAnchor[1]).includes(Number(lineAnchor[2])));
    let entityAnchored = false;
    if (rawPillar === 'sham-verification' && !lineAnchored) {
      const m = /^(probe|decision):([^:\s]+)(?:\s|$)/.exec(evText.trim());
      if (m) {
        const [, kind, targetId] = m;
        if (kind === 'probe') {
          const pr = store.getProbe?.(targetId);
          const bound = !claim || (claim.requiredProbeIds ?? []).includes(targetId)
            || (claim.goalDecisionIds ?? []).some((did) => (store.getDecision?.(did)?.probeIds ?? []).includes(targetId));
          entityAnchored = Boolean(pr && !pr.holdout && bound);
        } else {
          const dec = store.getDecision?.(targetId);
          entityAnchored = Boolean(dec && (dec.status === 'live' || dec.status === 'assumed'));
        }
      }
    }
    if (!lineAnchored && !entityAnchored) return note('evidence-outside-diff', { pillar: norm.pillar, evidence: norm.evidence });
    const baseOut = { pillar: norm.pillar, evidence: norm.evidence };
    if (rawPillar === 'sham-verification') {
      const priorByCommit = new Map();
      for (const c of store.listChallenges(norm.claimId)) {
        if (c.pillar === 'sham-verification' && (c.disposition === 'BLOCK' || c.disposition === 'CONTESTED')) {
          const key = c.candidateSha ?? c.id;
          if (!priorByCommit.has(key)) priorByCommit.set(key, c);
        }
      }
      const changeOrder = new Map((store.listChangesForClaim?.(norm.claimId) ?? []).map((ch, idx) => [ch.headCommit, idx]));
      const candOrder = changeOrder.get(candidateSha);
      const siblingSet = new Set([candidateSha, ...(siblingCandidateShas ?? [])]);
      const priorOtherCommits = [...priorByCommit.entries()]
        .filter(([sha]) => !siblingSet.has(sha) && (candOrder === undefined || !changeOrder.has(sha) || changeOrder.get(sha) < candOrder))
        .map(([, c]) => c);
      if (priorOtherCommits.length >= 2) {
        const history = [
          ...priorOtherCommits.slice(0, 2).map((c, idx) => `Strike ${idx + 1} (${String(c.candidateSha ?? '').slice(0, 10)}): ${c.evidence}`),
          `Final failure (${candidateSha.slice(0, 10)}): ${norm.evidence}`,
        ];
        const summary = `[HOST-AGENT ESCALATION — 2 RECTIFICATIONS FAILED] Agent failed 2 mandatory sham-verification rectifications across distinct commits (${history.join(' | ')}). `
          + 'Subagent loop halted; existing worktree & partial code preserved for Host Agent takeover, vendor swap, or Owner ruling.';
        store.putChallenge(norm, 'CONTESTED');
        if (claim && !SETTLED_CLAIM_STATES.has(claim.state)) {
          store.transitionClaim(claim.id, 'CONTESTED', { lastFailureSummary: summary }, { spendBudget: false, cause: 'sham-verification-host-escalation' });
        }
        store.appendEvent?.('claim.escalated_to_host', {
          claimId: norm.claimId, candidateSha, proberVendor: norm.proberVendor, proberModel: norm.proberModel, strikes: 2, history, worktreePreserved: true,
        });
        return { disposition: 'CONTESTED', reason: 'sham-verification-host-escalation', ...baseOut, escalatedToHost: true, strikes: 2, history, worktreePreserved: true, summary };
      }
      const strike = priorOtherCommits.length + 1;
      const reprimand = `[SEVERE INTEGRITY REPRIMAND ${strike}/2 — MANDATORY RECTIFICATION] `
        + `Impartial cross-vendor auditor convicted sham/perfunctory verification or intent evasion: ${norm.evidence}. `
        + 'Your worktree is preserved, NOT discarded. Falsify the implicit premise of your previous attempt with a direct command before patching; '
        + 'rip out every mock/stub, canned passphrase, vacuous probe, or rigid shortcut and prove real end-to-end NORTH_STAR behavior now '
        + `(${strike === 1 ? 'rectification attempt 1 of 2' : 'FINAL rectification attempt 2 of 2 — failing again halts your loop and hands your worktree & violation dossier to the Host Agent'}).`;
      store.putChallenge(norm, 'BLOCK');
      if (claim && !SETTLED_CLAIM_STATES.has(claim.state) && claim.state !== 'CONTESTED') {
        store.transitionClaim(claim.id, 'REPAIR', { lastFailureSummary: reprimand }, { spendBudget: false, cause: `sham-verification-reprimand-${strike}` });
      }
      store.appendEvent?.('claim.sham_reprimanded', {
        claimId: norm.claimId, candidateSha, proberVendor: norm.proberVendor, proberModel: norm.proberModel, strike, evidence: norm.evidence,
      });
      return { disposition: 'BLOCK', reason: 'sham-verification-reprimand', ...baseOut, strike, rectificationAttempt: strike, maxRectifications: 2, worktreePreserved: true, reprimand };
    }
    const priorBlocks = store.listChallenges(norm.claimId).filter(c => c.disposition === 'BLOCK' && c.pillar && c.pillar !== 'sham-verification');
    if (priorBlocks.length > 0 || (claim && claim.repairBudgetRemaining <= 0)) {
      store.putChallenge(norm, 'CONTESTED');
      if (claim && !SETTLED_CLAIM_STATES.has(claim.state)) {
        store.transitionClaim(claim.id, 'CONTESTED', { lastFailureSummary: `CONTESTED ${norm.pillar}: ${norm.evidence}` }, { spendBudget: false, cause: 'four-pillars-contested' });
      }
      return { disposition: 'CONTESTED', reason: 'four-pillars-dispute-cap', ...baseOut };
    }
    store.putChallenge(norm, 'BLOCK');
    if (claim && !TERMINAL_OR_ISOLATED_STATES.has(claim.state) && claim.state !== 'REPAIR') {
      store.transitionClaim(claim.id, 'REPAIR', { lastFailureSummary: `FOUR-PILLARS BLOCK [${norm.pillar}]: ${norm.evidence}` }, { cause: 'four-pillars-block' });
    }
    return { disposition: 'BLOCK', reason: 'four-pillars-violation', ...baseOut };
  }

  const key = dedupKey(norm.probe);
  const duplicate = store.listChallenges(norm.claimId)
    .find(c => c.candidateSha === candidateSha && c.id !== norm.id && c.disposition !== 'DEDUP' && c.probe && dedupKey(c.probe) === key);
  if (duplicate) {
    store.putChallenge(norm, 'DEDUP');
    return { disposition: 'DEDUP', reason: 'duplicate-probe-command', duplicateOf: duplicate.id };
  }

  let probe = { ...norm.probe, flaky: false, reads: computeClosureHashFn ? norm.probe.reads : [] };
  let registered = false;
  const existing = store.getProbe(probe.id);
  if (existing) {
    if (dedupKey(existing) === key) { probe = existing; registered = true; }
    else probe = { ...probe, id: `${probe.id}@${sha256(key).slice(0, 8)}` };
  }
  norm = { ...norm, probe };

  let result;
  try {
    result = await evaluateProbe({ store, repoDir, commitSha: candidateSha, probe, computeClosureHashFn });
    if (result.receipt.verdict === 'FAIL' && !result.cacheHit && !result.flakyQuarantined && !existing?.flaky) {
      const confirm = await evaluateProbe({ store, repoDir, commitSha: candidateSha, probe, computeClosureHashFn, forceRun: true });
      result = { ...confirm, flakyQuarantined: result.flakyQuarantined || confirm.flakyQuarantined };
    }
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    return note('invalid-probe-not-executable', { detail: err.message });
  }
  const { receipt, flakyQuarantined } = result;
  if (flakyQuarantined || existing?.flaky) return note('flaky-probe-not-reproducible', { receipt });
  if (receipt.verdict === 'UNKNOWN') return note('verification-unknown', { receipt });
  if (receipt.passed) return note('probe-passes-on-candidate', { receipt });

  const verdict = { disposition: 'BLOCK', receipt, reason: 'reproducible-red-probe-on-candidate', probeId: probe.id, siblingPassed: false };
  if (baseSha) {
    const base = await evaluateProbe({ store, repoDir, commitSha: baseSha, probe, computeClosureHashFn });
    verdict.basePassed = base.receipt.passed && !base.flakyQuarantined;
    verdict.regression = verdict.basePassed;
  }
  for (const commitSha of new Set(siblingCandidateShas)) {
    if (commitSha === candidateSha) continue;
    const sibling = await evaluateProbe({ store, repoDir, commitSha, probe, computeClosureHashFn });
    if (sibling.receipt.passed && !sibling.flakyQuarantined) { verdict.siblingPassed = true; break; }
  }
  verdict.greenWitness = Boolean(verdict.basePassed || verdict.siblingPassed);
  if (requireGreenWitness && !verdict.greenWitness) return { ...verdict, ...note('unwitnessed-red-probe') };
  if (!registered) store.putProbe(probe);
  store.putChallenge(norm, 'BLOCK');
  const claim = store.getClaim?.(norm.claimId);
  if (claim && !claim.requiredProbeIds.includes(probe.id)) store.putClaim({ ...claim, requiredProbeIds: [...claim.requiredProbeIds, probe.id] });
  return verdict;
}

// ---- Managed PID-stamped scratch root & physical resource reconciliation ----

function managedRuntimeBaseDir() {
  if (process.env.SELF_LOOP_RUNTIME_DIR) return path.resolve(process.env.SELF_LOOP_RUNTIME_DIR);
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'local';
  return path.join(os.tmpdir(), `self-loop-runtime-${uid}`);
}

function isOwnedDir(st, myUid) {
  return Boolean(st && !st.isSymbolicLink() && st.isDirectory() && (myUid === null || st.uid === myUid));
}

function assertOwnedRuntimeBase(base) {
  const st = fs.lstatSync(base);
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (!isOwnedDir(st, myUid)) throw new Error('Unsafe shared runtime directory ownership: ' + base);
  return st;
}

export function ensureSafeRuntimeBaseDir(base = managedRuntimeBaseDir()) {
  if (!lstatSafe(base)) {
    try { fs.mkdirSync(base, { recursive: true, mode: 0o700 }); }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
  let st = assertOwnedRuntimeBase(base);
  if ((st.mode & 0o077) !== 0) {
    fs.chmodSync(base, 0o700);
    st = assertOwnedRuntimeBase(base);
    if ((st.mode & 0o077) !== 0) throw new Error('Unsafe shared runtime directory permissions: ' + base);
  }
  return base;
}

function getManagedScratchRoot() {
  if (currentScratchRoot && fs.existsSync(currentScratchRoot)) return currentScratchRoot;
  let startTicks = null;
  try { startTicks = readLinuxProcessInfo(process.pid)?.start ?? null; } catch { startTicks = null; }
  const dir = path.join(ensureSafeRuntimeBaseDir(), `${process.pid}-${startTicks ?? 'na'}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ownerFile = path.join(dir, '.owner.json');
  if (!fs.existsSync(ownerFile)) {
    fs.writeFileSync(ownerFile, JSON.stringify({
      pid: process.pid, startTicks, bootId: readLinuxBootId(), cwd: process.cwd(), createdAt: new Date().toISOString(),
    }) + '\n', { mode: 0o600 });
  }
  currentScratchRoot = dir;
  if (!scratchExitHookRegistered) {
    scratchExitHookRegistered = true;
    process.once('exit', () => { if (currentScratchRoot) rmSafe(currentScratchRoot); });
  }
  return dir;
}

function pruneMissingManagedWorktrees(repoDir, managedRoot) {
  let pruned = 0, commonGitDir;
  try {
    const raw = gitSync(repoDir, ['rev-parse', '--git-common-dir']).trim();
    if (!raw) return 0;
    commonGitDir = path.resolve(repoDir, raw);
  } catch { return 0; }
  const wtAdminDir = path.join(commonGitDir, 'worktrees');
  for (const ent of readDirSafe(wtAdminDir)) {
    if (!ent.isDirectory()) continue;
    const entryDir = path.join(wtAdminDir, ent.name);
    let locked = false;
    try { fs.lstatSync(path.join(entryDir, 'locked')); locked = true; }
    catch (err) { if (err?.code !== 'ENOENT') locked = true; }
    if (locked) continue;
    let wtGitFile;
    try { wtGitFile = fs.readFileSync(path.join(entryDir, 'gitdir'), 'utf8').trim(); } catch { continue; }
    const wtRoot = wtGitFile && path.dirname(path.resolve(entryDir, wtGitFile));
    if (!wtRoot || !isInside(managedRoot, wtRoot, false) || fs.existsSync(wtRoot)) continue;
    try { fs.rmSync(entryDir, { recursive: true, force: true }); pruned++; } catch { /* best-effort */ }
  }
  return pruned;
}

export function reconcileWorkspaceResources(repoDir, stateDir = path.join(repoDir, DEFAULT_STATE_DIR_NAME), { reclaim = false } = {}) {
  const resolvedRepo = path.resolve(repoDir);
  const resolvedState = path.resolve(stateDir);
  const managedRoot = managedWorktreesDir(resolvedState);
  const managedWorktrees = [], unmanagedWorktrees = [], prunableWorktrees = [];
  let prunableManagedCount = 0;
  try {
    const entries = parseWorktreePorcelain(gitSync(resolvedRepo, ['worktree', 'list', '--porcelain']));
    const mainPath = entries.length ? path.resolve(entries[0].path) : resolvedRepo;
    for (const entry of entries) {
      const wtPath = path.resolve(entry.path);
      if (wtPath === mainPath) continue;
      const isManaged = isInside(managedRoot, wtPath, false);
      if (entry.prunable) {
        prunableWorktrees.push(wtPath);
        if (isManaged) prunableManagedCount++;
      } else (isManaged ? managedWorktrees : unmanagedWorktrees).push(wtPath);
    }
  } catch { /* not a git repo or git unavailable */ }
  const prunedManagedRegistrations = reclaim ? pruneMissingManagedWorktrees(resolvedRepo, managedRoot) : 0;

  const shadowDirs = new Set();
  const activeSqlite = path.resolve(resolvedState, 'warp.sqlite');
  const recordShadow = (sqlitePath) => {
    if (lstatSafe(sqlitePath)?.isFile() && path.resolve(sqlitePath) !== activeSqlite) shadowDirs.add(path.resolve(path.dirname(sqlitePath)));
  };
  const scanShadow = (dir, depth) => {
    if (depth > 2) return;
    for (const ent of readDirSafe(dir)) {
      const full = path.join(dir, ent.name);
      if (ent.isFile() && ent.name === 'warp.sqlite') recordShadow(full);
      else if (ent.isDirectory() && ent.name !== 'worktrees') scanShadow(full, depth + 1);
    }
  };
  scanShadow(path.resolve(resolvedRepo, DEFAULT_STATE_DIR_NAME), 0);
  for (const wt of readDirSafe(managedRoot)) {
    if (wt.isDirectory()) recordShadow(path.join(managedRoot, wt.name, DEFAULT_STATE_DIR_NAME, 'warp.sqlite'));
  }

  const reclaimableScratchDirs = [];
  let reclaimedScratchDirs = 0, reclaimedBytes = 0, unsafeRuntimeBase = false;
  const runtimeBase = managedRuntimeBaseDir();
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  let safeRuntimeBase = null;
  try {
    const st = fs.lstatSync(runtimeBase);
    if (!isOwnedDir(st, myUid) || (st.mode & 0o077) !== 0) unsafeRuntimeBase = true;
    else safeRuntimeBase = runtimeBase;
  } catch (err) {
    if (err?.code !== 'ENOENT') unsafeRuntimeBase = true;
  }
  for (const ent of safeRuntimeBase ? readDirSafe(safeRuntimeBase) : []) {
    const allocDir = path.join(safeRuntimeBase, ent.name);
    if (!isOwnedDir(lstatSafe(allocDir), myUid)) continue;
    let owner = null;
    try { owner = JSON.parse(fs.readFileSync(path.join(allocDir, '.owner.json'), 'utf8')); } catch { owner = null; }
    if (!owner || typeof owner !== 'object' || !isLinuxOwnerDead(owner.pid, owner.startTicks ?? null, owner.bootId ?? null)) continue;
    const ownerCwd = typeof owner.cwd === 'string' && owner.cwd.trim() ? path.resolve(owner.cwd) : null;
    const belongs = !ownerCwd || ownerCwd === resolvedRepo || isInside(resolvedRepo, ownerCwd, false) || isInside(resolvedState, ownerCwd, false);
    if (!reclaim && !belongs) continue;
    reclaimableScratchDirs.push(allocDir);
    if (reclaim) {
      const bytes = dirSizeBytes(allocDir, { skipSymlinks: true });
      try { fs.rmSync(allocDir, { recursive: true, force: true }); reclaimedScratchDirs++; reclaimedBytes += bytes; } catch { /* best-effort */ }
    }
  }
  const shadowStateDirs = [...shadowDirs];
  return {
    managedWorktrees, unmanagedWorktrees, unmanagedWorktreeCount: unmanagedWorktrees.length,
    prunableWorktrees, prunableManagedCount, prunedManagedRegistrations,
    shadowStateDirs, shadowStateDirCount: shadowStateDirs.length,
    reclaimableScratchDirs, reclaimableScratchCount: reclaimableScratchDirs.length,
    reclaimedScratchDirs, reclaimedBytes, unsafeRuntimeBase,
  };
}
