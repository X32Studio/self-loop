// Layer 2 · Kernel-only probe observer.
// A Receipt is minted only from the exit code of a probe command executed inside a clean
// export of a commit, so dirty, staged or untracked workspace files can never fake a green.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { cleanGitEnv, computeEvidenceKey, diagnosticRank, mapLimit, normalizeChallenge, normalizeProbe, normalizeSetup, sha256 } from './schema.mjs';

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
      // A tracked package.json names a package directory at any depth (pnpm, nested apps).
      if (entry.path.endsWith('/package.json')) candidates.add(entry.path.slice(0, -'package.json'.length) + 'node_modules');
    }
    paths = [...candidates].filter(rel => !tracked.has(rel)).sort();
    dependencyPaths.set(tree, paths);
  }
  // Dependencies are installed in a working tree, never in a commit. A linked worktree or a
  // subdirectory has none of its own: fall back to its top level, then to the primary worktree.
  const homes = await dependencyHomes(repo);
  const roots = [];
  const links = [];
  for (const rel of paths) {
    const home = homes.find(dir => fs.statSync(path.join(dir, rel), { throwIfNoEntry: false })?.isDirectory());
    if (!home) continue;
    const absRoot = path.join(home, rel);
    const stat = fs.statSync(absRoot);
    links.push([rel, home]);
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
  // An install linked from a working tree is only evidence for a commit with the same lockfile.
  const drift = [];
  for (const [rel, home] of links.filter(([dir]) => path.basename(dir) === 'node_modules')) {
    for (const dir of new Set(['', rel.slice(0, -'node_modules'.length)])) {
      for (const name of LOCKFILES) {
        const entry = tree.find(item => item.path === dir + name);
        const file = path.join(home, dir, name);
        const stat = entry && fs.statSync(file, { throwIfNoEntry: false });
        if (!stat) continue;
        const memoKey = [file, stat.mtimeMs, stat.size, entry.oid].join('\0');
        if (!driftMemo.has(memoKey)) {
          const host = fs.readFileSync(file);
          const oid = crypto.createHash(entry.oid.length === 64 ? 'sha256' : 'sha1').update(`blob ${host.length}\0`).update(host).digest('hex');
          memoSet(driftMemo, memoKey, oid !== entry.oid
            && lockView(name, host.toString()) !== lockView(name, await git(repo, ['cat-file', 'blob', entry.oid])));
        }
        if (driftMemo.get(memoKey)) drift.push([rel, dir + name]);
      }
    }
  }
  return { roots, links, drift, digest: roots.length ? sha256(roots) : 'none' };
}

const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];
const driftMemo = new Map();
// What an install is a function of. For an npm lock that is its third-party entries: a version
// bump of the repository's own packages changes the file without changing the install.
function lockView(name, text) {
  if (!name.endsWith('.json')) return text;
  try {
    const packages = JSON.parse(text).packages ?? {};
    return JSON.stringify(Object.keys(packages).filter(key => key.includes('node_modules/') && !packages[key].link).sort()
      .map(key => [key, packages[key].version, packages[key].resolved, packages[key].integrity]));
  } catch { return text; }
}

const homesMemo = new Map();
async function dependencyHomes(repo) {
  if (!homesMemo.has(repo)) {
    const top = (await git(repo, ['rev-parse', '--show-toplevel'])).trim();
    const primary = (await git(repo, ['worktree', 'list', '--porcelain'])).split('\n')[0].replace(/^worktree /, '');
    memoSet(homesMemo, repo, [...new Set([top, primary])]);
  }
  return homesMemo.get(repo);
}

/**
 * A node_modules root is rebuilt as a private directory of links, never linked as one directory.
 * A link that leaves node_modules for the working tree (an npm/pnpm workspace package) is pointed
 * at the same path inside the clean checkout; everything else points at the installed copy. So a
 * probe can neither resolve a workspace package into a dirty tree, nor delete or rewrite installed
 * packages through the directory (`npm ci` removes every entry of node_modules).
 *
 * Node resolves from a package's real path. A third-party package that requires a workspace
 * package would therefore still find it next to its own real location, in the working tree. Such
 * packages (and whatever requires them) get a private copy here; in a pnpm store, where that
 * cannot be done by copying one directory, the root is refused (`err.dependencyLeak`).
 */
const requiresMemo = new Map();
function linkDependencyRoot(hostRoot, home, target, treeDir) {
  const inRepo = (dest) => {
    const rel = path.relative(home, dest);
    return !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.split(path.sep).includes('node_modules') ? rel : null;
  };
  // Every package entry of one node_modules directory, scopes flattened: [name, path, dirent].
  const packages = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(ent => (ent.isDirectory() && ent.name.startsWith('@')
    ? fs.readdirSync(path.join(dir, ent.name), { withFileTypes: true }).map(sub => [`${ent.name}/${sub.name}`, path.join(dir, ent.name, sub.name), sub])
    : [[ent.name, path.join(dir, ent.name), ent]]));
  const entries = packages(hostRoot);
  const links = new Map(entries.filter(([, , ent]) => ent.isSymbolicLink()).map(([name, from]) => [name, path.resolve(path.dirname(from), fs.readlinkSync(from))]));
  const workspace = new Set([...links].filter(([, dest]) => inRepo(dest) !== null).map(([name]) => name));
  const copied = new Set();
  const store = path.join(hostRoot, '.pnpm');
  for (const id of fs.existsSync(store) ? fs.readdirSync(store) : []) {
    const dir = path.join(store, id, 'node_modules');
    const back = fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()
      && packages(dir).find(([, from, ent]) => ent.isSymbolicLink() && inRepo(path.resolve(path.dirname(from), fs.readlinkSync(from))) !== null);
    if (back) throw Object.assign(new Error(`${id} requires the workspace package ${back[0]} through the pnpm store`), { dependencyLeak: true });
  }
  if (workspace.size) {
    const requires = (name, from) => {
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
        if (ent.isDirectory() && !name.startsWith('.') && !copied.has(name) && requires(name, from)) grew = Boolean(copied.add(name));
      }
    }
  }
  // The checkout sees one symlink (as it always has); what it points at is private to the probe.
  const shadow = path.join(path.dirname(treeDir), 'deps', path.relative(treeDir, target));
  fs.rmSync(shadow, { recursive: true, force: true });
  fs.rmSync(target, { recursive: true, force: true });
  for (const [name, from, ent] of entries) {
    const to = path.join(shadow, name);
    if (name === '.cache') continue;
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

/**
 * `refs` is a private packed-refs snapshot (see snapshotRefs): readable inside, never shared.
 * `only` projects the commit: nothing but the tracked files matching those reads is written.
 */
export async function materializeCommit(repo, sha, deps = null, oracle = null, refs = '', only = null) {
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
    // History the host does not have is a boundary, not a corrupt object: keep its shallow file.
    await fs.promises.copyFile(path.join(common, 'shallow'), path.join(gitDir, 'shallow')).catch(() => {});
    if (refs) await fs.promises.writeFile(path.join(gitDir, 'packed-refs'), refs);
    await fs.promises.writeFile(path.join(gitDir, 'HEAD'), sha + '\n');
    await fs.promises.writeFile(path.join(treeDir, '.git'), 'gitdir: ' + gitDir + '\n');
    if (only) {
      const matchers = only.map(readMatcher);
      const files = (await listTree(repo, sha)).filter(entry => matchers.some(matches => matches(entry.path))).map(entry => entry.path);
      await git(treeDir, ['read-tree', '--reset', sha]);
      execFileSync('git', ['-C', treeDir, 'checkout-index', '-f', '-z', '--stdin'], { env: cleanGitEnv(), input: files.join('\0') });
    } else {
      await git(treeDir, ['read-tree', '--reset', '-u', sha]);
    }
    if (oracle) await git(treeDir, ['checkout', oracle.pinnedOracleSha, '--', ...oracle.pinnedPaths]);
    for (const [rel, home] of deps.links ?? deps.roots.map(([rel]) => [rel, repo])) {
      if (only && !fs.existsSync(path.dirname(path.join(treeDir, rel)))) continue;
      if (path.basename(rel) === 'node_modules') linkDependencyRoot(path.join(home, rel), home, path.join(treeDir, rel), treeDir);
      else await fs.promises.symlink(path.join(home, rel), path.join(treeDir, rel), 'dir');
    }
    return { root, treeDir };
  } catch (err) {
    await fs.promises.rm(root, { recursive: true, force: true });
    throw err;
  }
}

/**
 * The host refs matching `patterns`, in packed-refs format. Written into the throwaway gitdir, it
 * gives a probe `git describe`, tags and branches to read, while every ref a probe deletes, moves
 * or packs is its own copy: the host's refs directory is never part of the probe's repository.
 */
// One snapshot per (repo, commit, patterns) serves every probe of a run: the ref walk is paid once.
const refSnapshots = new Map();
function snapshotRefs(repo, patterns, sha) {
  if (!patterns.length) return '';
  const key = [repo, sha, ...patterns].join('\0');
  const hit = refSnapshots.get(key);
  if (hit && Date.now() - hit.at < 1000) return hit.rows;
  if (refSnapshots.size >= 64) refSnapshots.clear();
  const rows = readRefs(repo, patterns, sha);
  refSnapshots.set(key, { at: Date.now(), rows });
  return rows;
}
async function readRefs(repo, patterns, sha) {
  const format = '--format=%(objectname) %(refname)%(if)%(*objectname)%(then)%0a^%(*objectname)%(end)';
  const all = patterns.includes('*') || patterns.includes('refs');
  // A tag belongs to a commit's past or it does not: one on a later commit is invisible to this
  // probe and does not change its evidence. Branches are shown as they stand (opt-in).
  const isTag = pattern => pattern.startsWith('refs/tags');
  const tags = all ? [] : patterns.filter(isTag);
  const rest = all ? [] : patterns.filter(pattern => !isTag(pattern));
  const rows = [
    tags.length ? await git(repo, ['for-each-ref', format, '--merged=' + sha, ...tags]) : '',
    all || rest.length ? await git(repo, ['for-each-ref', format, ...rest]) : '',
  ].join('');
  return '# pack-refs with: peeled fully-peeled \n' + rows.split('\n').filter(Boolean).map(row => row + '\n').join('');
}

// The repo-level probe environment, declared once in <state>/config.json under `probe`.
const profileMemo = new Map();
export function probeProfile(store) {
  const file = store?.rootDir ? path.join(store.rootDir, 'config.json') : null;
  const stat = file ? fs.statSync(file, { throwIfNoEntry: false }) : null;
  const tag = stat ? stat.mtimeMs + ':' + stat.size : 'none';
  const memo = profileMemo.get(file);
  if (memo?.tag === tag) return memo.profile;
  let cfg = {};
  try { cfg = (stat && JSON.parse(fs.readFileSync(file, 'utf8')).probe) || {}; } catch { cfg = {}; }
  const profile = {
    gitRefs: Array.isArray(cfg.gitRefs) ? cfg.gitRefs.map(String) : [],
    setup: (Array.isArray(cfg.setup) ? cfg.setup : []).map(normalizeSetup),
    cacheDir: file ? path.resolve(store.rootDir, cfg.cacheDir ?? 'cache/setup') : null,
    cacheBytes: Number(cfg.cacheBytes) > 0 ? Number(cfg.cacheBytes) : 2 * 1024 ** 3,
    cacheEntries: Number(cfg.cacheEntries) > 0 ? Number(cfg.cacheEntries) : 32,
  };
  memoSet(profileMemo, file, { tag, profile }, 16);
  return profile;
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

/**
 * Setup cache: a byte- and entry-bounded LRU ring of kernel-built outputs. An entry is published
 * by one atomic rename and is immutable afterwards. Use renews its directory mtime; an entry is
 * never evicted while a live process holds a lease on it (a probe is linked into it).
 */
export function evictSetupCache(cacheDir, { maxBytes, maxEntries }) {
  const rows = [];
  for (const name of fs.readdirSync(cacheDir, { withFileTypes: true })) {
    const dir = path.join(cacheDir, name.name);
    const staging = /\.tmp-(\d+)-/.exec(name.name);
    if (staging) {
      if (!pidAlive(Number(staging[1]))) fs.rmSync(dir, { recursive: true, force: true });
      continue;
    }
    let meta = null;
    try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); } catch { /* torn entry */ }
    if (!meta) fs.rmSync(dir, { recursive: true, force: true });
    else rows.push({ dir, bytes: meta.bytes, usedAt: fs.statSync(dir).mtimeMs });
  }
  rows.sort((a, b) => b.usedAt - a.usedAt);
  let bytes = 0;
  let kept = 0;
  let evicted = 0;
  for (const row of rows) {
    // The newest entry is what the caller is about to use: it stays even if it alone is over budget.
    const fits = kept === 0 || (bytes + row.bytes <= maxBytes && kept < maxEntries);
    const leased = !fits && fs.readdirSync(row.dir).some((name) => {
      const lease = /^lease-(\d+)-/.exec(name);
      if (lease && !pidAlive(Number(lease[1]))) fs.rmSync(path.join(row.dir, name), { force: true });
      return lease && pidAlive(Number(lease[1]));
    });
    if (fits || leased) {
      bytes += row.bytes;
      kept++;
    } else {
      fs.rmSync(row.dir, { recursive: true, force: true });
      evicted++;
    }
  }
  return { entries: kept, bytes, evicted };
}

/** Moves a finished staging directory into the cache under `key`, then makes room. */
export function publishSetupEntry(cacheDir, key, stage, meta, limits) {
  let bytes = 0;
  const stack = [stage];
  while (stack.length) {
    const dir = stack.pop();
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else bytes += fs.lstatSync(full).size;
    }
  }
  fs.writeFileSync(path.join(stage, 'meta.json'), JSON.stringify({ ...meta, key, bytes, createdAt: new Date().toISOString() }));
  const entry = path.join(cacheDir, key);
  fs.rmSync(entry, { recursive: true, force: true });
  fs.renameSync(stage, entry);
  return { entry, bytes, ...evictSetupCache(cacheDir, limits) };
}

const setupFlights = new Map();
const freshSetups = new Set(); // keys rebuilt from a clean tree by this process (certification)
let leaseSeq = 0;

/** What each setup's outputs are a function of: its definition, the commit content it reads, and everything before it. */
async function planSetups(repo, commit, deps, profile) {
  const plan = [];
  let prior = null;
  for (const setup of profile.setup) {
    const closure = setup.reads.length
      ? await gitClosureHash(repo, commit, [...new Set(setup.reads.map(normalizeRead))].sort()) : commit.tree;
    prior = sha256({ v: 1, setup, closure, deps: deps.digest, prior, host: [process.platform, process.arch, process.versions.node.split('.')[0]] });
    plan.push({ ...setup, key: prior });
  }
  return plan;
}

const setupFailure = (setup, run, why) => ({ ...run, exitCode: run.exitCode || 1,
  stderr: `[kernel] setup ${setup.id} ${why}\n[setup stdout]\n${run.stdout}\n[setup stderr]\n${run.stderr}` });

/**
 * Builds one setup in a clean checkout of the commit that holds nothing but the commit, its
 * dependency links and the outputs of the setups before it. The host working tree is never read.
 */
async function buildSetup(ctx, index) {
  const setup = ctx.plan[index];
  // Declared reads are all the build may see: an input missing from them fails here, loudly,
  // instead of being left out of the key and served stale. No reads: the whole commit, keyed whole.
  const only = setup.reads.length ? setup.reads.map(normalizeRead) : null;
  const { root, treeDir } = await materializeCommit(ctx.repo, ctx.commit.sha, ctx.deps, null, '', only);
  const leases = [];
  try {
    const before = await restoreSetups(ctx, treeDir, leases, index);
    if (before) return { failed: before };
    const run = await runShellCommand({
      command: setup.command, cwd: resolveInside(treeDir, setup.cwd), timeoutMs: setup.timeoutMs, env: { GIT_CEILING_DIRECTORIES: root },
    });
    if (run.timedOut || run.exitCode !== 0) return { failed: setupFailure(setup, run, run.timedOut ? 'timed out' : `failed (exit ${run.exitCode})`) };
    fs.mkdirSync(ctx.profile.cacheDir, { recursive: true });
    const stage = path.join(ctx.profile.cacheDir, `${setup.key}.tmp-${process.pid}-${++leaseSeq}`);
    for (const rel of setup.outputs) {
      const from = resolveInside(treeDir, rel);
      if (!fs.existsSync(from)) {
        fs.rmSync(stage, { recursive: true, force: true });
        return { failed: setupFailure(setup, run, `did not produce its declared output ${rel}`) };
      }
      await fs.promises.cp(from, path.join(stage, 'out', rel), { recursive: true, verbatimSymlinks: true });
    }
    const { entry } = publishSetupEntry(ctx.profile.cacheDir, setup.key, stage, { id: setup.id, commitSha: ctx.commit.sha },
      { maxBytes: ctx.profile.cacheBytes, maxEntries: ctx.profile.cacheEntries });
    ctx.built?.push(setup.id);
    return { entry };
  } finally {
    for (const lease of leases) fs.rmSync(lease, { force: true });
    await fs.promises.rm(root, { recursive: true, force: true });
  }
}

/** Puts the outputs of setups [0, upTo) into `treeDir`. Returns a failed run, or null. */
async function restoreSetups(ctx, treeDir, leases, upTo = ctx.plan.length) {
  for (let index = 0; index < upTo; index++) {
    const setup = ctx.plan[index];
    const entry = path.join(ctx.profile.cacheDir, setup.key);
    for (let attempt = 0; ; attempt++) {
      const stale = ctx.fresh && !freshSetups.has(entry);
      if (stale || !fs.existsSync(path.join(entry, 'meta.json'))) {
        let flight = setupFlights.get(entry);
        if (!flight) {
          flight = buildSetup(ctx, index).finally(() => setupFlights.delete(entry));
          setupFlights.set(entry, flight);
        }
        const built = await flight;
        if (built.failed) return built.failed;
        freshSetups.add(entry);
      }
      const lease = path.join(entry, `lease-${process.pid}-${++leaseSeq}`);
      try {
        fs.writeFileSync(lease, '');
        leases.push(lease);
        for (const rel of setup.outputs) {
          const from = path.join(entry, 'out', rel);
          const to = path.join(treeDir, rel);
          await fs.promises.rm(to, { recursive: true, force: true });
          await fs.promises.mkdir(path.dirname(to), { recursive: true });
          // Dependencies are linked (and their workspace links re-pointed at this checkout); builds are private copies.
          if (path.basename(rel) === 'node_modules') linkDependencyRoot(from, path.join(entry, 'out'), to, treeDir);
          else await fs.promises.cp(from, to, { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE });
        }
        break;
      } catch (err) {
        // Evicted under us by another process: build it again, once.
        if (attempt > 0) throw err;
        fs.rmSync(entry, { recursive: true, force: true });
      }
    }
  }
  return null;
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
  // The first line that states a failure, wherever in the stream it is: head and tail can miss it.
  let partial = '';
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
        diagnostic: [stderr.diagnostic(), stdout.diagnostic()].sort((a, b) => b.rank - a.rank)[0].line,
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
  allowOracleUpdate = false, writeGreenWitness = false, freshSetup = false,
}) {
  if (!store) throw new TypeError('evaluateProbe requires a store');
  const p = normalizeProbe(probe);
  const repo = path.resolve(repoDir);
  const commit = await resolveCommit(repo, commitSha);

  let deps = await dependencies(repo, commit.sha);
  const { pinnedPaths } = p;
  const restore = p.pinnedOracleSha && pinnedPaths.length && !allowOracleUpdate;
  const pinnedOracleSha = restore ? (await resolveCommit(repo, p.pinnedOracleSha)).sha : p.pinnedOracleSha;
  const oracle = pinnedOracleSha || pinnedPaths.length || allowOracleUpdate
    ? { pinnedOracleSha, pinnedPaths, allowOracleUpdate: Boolean(allowOracleUpdate) } : null;
  const profile = probeProfile(store);
  const refs = await snapshotRefs(repo, p.gitRefs.length ? p.gitRefs : profile.gitRefs, commit.sha);
  // A root that a setup installs is that setup's output: the host's copy is neither linked nor evidence.
  const owned = new Set(profile.setup.flatMap(setup => setup.outputs));
  if (deps.roots.some(([rel]) => owned.has(rel))) {
    const keep = ([rel]) => !owned.has(rel);
    deps = { roots: deps.roots.filter(keep), links: deps.links.filter(keep), drift: deps.drift.filter(keep) };
    deps.digest = deps.roots.length ? sha256(deps.roots) : 'none';
  }
  const plan = await planSetups(repo, commit, deps, profile);
  const built = [];
  const leases = [];
  let checkout = null;
  const ensureCheckout = async () => (checkout ??= await materializeCommit(repo, commit.sha, deps, restore ? oracle : null, refs));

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
    // Whatever else the probe can observe is part of its identity: the setup outputs restored into
    // its checkout and the refs it may read. A probe that uses neither keeps its v3.2 evidence key.
    if (plan.length || refs) inputClosureHash = sha256({ inputClosureHash, setups: plan.map(s => s.key), refs: refs && sha256(refs) });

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
      let leak = null;
      const { treeDir, root } = await ensureCheckout().catch((err) => {
        if (!err.dependencyLeak) throw err;
        leak = err.message;
        return { treeDir: os.tmpdir(), root: os.tmpdir() };
      });
      const cwd = leak ? treeDir : resolveInside(treeDir, p.cwd);
      // An environment the kernel cannot vouch for is UNKNOWN: never a verdict about the commit.
      const unknown = (why, remedy) => ({
        exitCode: 127, spawnError: true, timedOut: false, durationMs: 0, stdoutDigest: sha256(''), stdout: '',
        stderr: `[kernel] ${why}. Neither green nor red can be trusted. ${remedy}`,
      });
      const leaked = message => unknown(`dependency leak: ${message}, which resolves it outside the checkout`,
        'A pnpm store cannot be isolated by linking: set node-linker=hoisted, or install inside the probe command.');
      const drifted = leak ? leaked(leak) : deps.drift.length ? unknown(
        `dependency drift: ${[...new Set(deps.drift.map(([, lock]) => lock))].join(', ')} of ${commit.sha.slice(0, 10)} differs from the install linked from the working tree`,
        'Declare the install as a probe.setup step with outputs ["node_modules"], or install this commit\'s lockfile in the working tree.') : null;
      // A setup that fails is the commit's own build failing: the probe is red with that output.
      const setupFailed = plan.length && !drifted
        ? await restoreSetups({ repo, commit, deps, plan, profile, fresh: freshSetup, built }, treeDir, leases).catch((err) => {
          if (!err.dependencyLeak) throw err;
          return leaked(err.message);
        }) : null;
      const run = drifted ?? setupFailed ?? await inProbeLane(p.exclusive, () => runShellCommand({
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
        diagnostic: passed ? '' : scrub(run.diagnostic ?? ''),
        timedOut: run.timedOut,
        verdict,
        inputClosureHash,
        envHash,
      });
      return { receipt, cacheHit: false, flakyQuarantined, setupsBuilt: built };
    })();

    if (cacheable && !forceRun) inflight.set(flightKey, execution);
    try {
      return await execution;
    } finally {
      if (inflight.get(flightKey) === execution) inflight.delete(flightKey);
    }
  } finally {
    for (const lease of leases) fs.rmSync(lease, { force: true });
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
  verifyCmd = null, verifyTimeoutMs = undefined, jobs = 4, forceRun = true, preferClaimIds = null, failFast = false,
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
      store, repoDir, commitSha, probe, allowOracleUpdate, forceRun: forceRun || Boolean(prior), freshSetup: forceRun,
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
    const probe = { id: 'P-GLOBAL-VERIFY-CMD', command: verifyCmd, pure: false, exclusive: true, timeoutMs: verifyTimeoutMs };
    ({ receipt: globalReceipt } = await evaluateProbe({ store, repoDir, commitSha, probe, forceRun: true, freshSetup: true }));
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
