// Layer 2 · Kernel-only probe observer.
// A Receipt is minted only from the exit code of a probe command executed inside a clean
// export of a commit, so dirty, staged or untracked workspace files can never fake a green.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { DEFAULT_STATE_DIR_NAME, FOUR_PILLARS, SETTLED_CLAIM_STATES, TERMINAL_OR_ISOLATED_STATES, cleanGitEnv, collectCommitChangedLines, computeEvidenceKey, diagnosticRank, isIndependentVendor, isLinuxOwnerDead, managedWorktreesDir, mapLimit, normalizeChallenge, normalizeProbe, normalizeSetup, normalizeVendor, parseWorktreePorcelain, readLinuxBootId, readLinuxProcessInfo, resolveReviewBase, sha256 } from './schema.mjs';

export const FLAKY_REASON = 'Non-deterministic outcome on identical input closure';
const TIMEOUT_EXIT_CODE = 124;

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

// Publish the promise before the first await so parallel probes share cold Git lookups.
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
  return memoLookup(treeMemo, `${repo}\0${sha}`, async () => {
    const out = await git(repo, ['ls-tree', '-r', '-z', '--full-tree', sha]);
    return out.split('\0').filter(Boolean).map((row) => {
      const tab = row.indexOf('\t');
      const [mode, , oid] = row.slice(0, tab).split(' ');
      return { path: row.slice(tab + 1), mode, oid };
    });
  }, TREE_MEMO_LIMIT);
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
          memoSet(driftMemo, memoKey, blobOid(host, entry.oid) !== entry.oid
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

// The id Git gives these bytes as a blob, in the object format of the id it is compared with.
function blobOid(data, like) {
  return crypto.createHash(like.length === 64 ? 'sha256' : 'sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
}

// Every lockfile with the host installs that are a function of it. Only an install the kernel links
// into a checkout can drift from a commit: `node_modules` and `.venv` (see `dependencies`). A native
// build (napi, maturin) is installed into either, so Cargo.lock binds both.
const EPOCH_LOCKFILES = [
  ...LOCKFILES.map(name => [name, ['node_modules']]),
  ['Cargo.lock', ['node_modules', '.venv']],
  ['uv.lock', ['.venv']],
];

/**
 * Where the lockfile epoch of the host install begins in an ordered chain of commits. `entries` are
 * commit SHAs or `{ sha, parentSha }` rows, oldest first. `floorIndex` is the shortest prefix length
 * `k` such that every prefix from `k` up to the tip carries the lockfiles the host install was made
 * from while the prefix before it (the base when `k` is 1) carried another: below `k` the linked
 * install is not evidence, so neither green nor red can be observed there. It is 0 when the whole
 * chain and its base agree with the host, when the host has no install to drift from, and when the
 * tip itself disagrees (`hostMatchedAtTip: false`: no prefix can be vouched for from here).
 *
 * A lockfile whose install a setup builds per commit (`ownedRoots`, the setup outputs) cannot drift:
 * `owned` says nothing else was left to compare. Blobs are read from Git objects; no tree is checked
 * out. "Carries the same lockfile" is the kernel's own drift rule: the same install view, and a
 * commit that does not track the lockfile at all is not held against the host.
 */
export function detectLockfileEpochFloor(repoDir, entries, { ownedRoots = [] } = {}) {
  const repo = path.resolve(repoDir);
  const owned = new Set(ownedRoots.map(root => String(root).replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '')));
  const settled = (floorIndex, lockfiles = [], hostMatchedAtTip = true) => ({
    floorIndex, lockfiles, hostMatchedAtTip, owned: lockfiles.length === 0 && (owned.has('node_modules') || owned.has('.venv')),
  });
  const revs = entries.map(entry => (typeof entry === 'string' ? entry : entry?.sha));
  if (revs.some(rev => typeof rev !== 'string' || !rev || rev.startsWith('-') || /\s/.test(rev))) {
    throw new TypeError('detectLockfileEpochFloor requires commit SHAs');
  }
  if (!revs.length) return settled(0);
  const gitSync = (args, input) => execFileSync('git', ['-C', repo, ...args], {
    env: cleanGitEnv(), encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: 512 * 1024 * 1024,
  });
  // Dependencies are installed in a working tree: this one, else the primary worktree.
  let homes;
  try {
    homes = [...new Set([
      gitSync(['rev-parse', '--show-toplevel']).trim(),
      gitSync(['worktree', 'list', '--porcelain']).split('\n')[0].replace(/^worktree /, ''),
    ])];
  } catch { return settled(0); }
  const isDir = dir => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory();
  const locks = [];
  for (const [name, roots] of EPOCH_LOCKFILES) {
    const home = homes.find(dir => roots.some(root => !owned.has(root) && isDir(path.join(dir, root))));
    const file = home && path.join(home, name);
    if (file && fs.statSync(file, { throwIfNoEntry: false })?.isFile()) locks.push({ name, host: fs.readFileSync(file) });
  }
  if (!locks.length) return settled(0);

  // One Git process names the lockfile blob of the base and of every entry.
  const first = entries[0];
  const base = typeof first === 'object' && first.parentSha ? String(first.parentSha) : `${revs[0]}^1`;
  const points = [base, ...revs];
  const rows = gitSync(['cat-file', '--batch-check'], points.flatMap(rev => locks.map(lock => `${rev}:${lock.name}\n`)).join('')).split('\n');
  const views = new Map();
  const agrees = (lock, row) => {
    const [oid, type] = row.split(' ');
    if (type !== 'blob') return true; // not tracked here
    if (oid === (lock.oid ??= blobOid(lock.host, oid))) return true;
    if (!views.has(oid)) views.set(oid, lockView(lock.name, gitSync(['cat-file', 'blob', oid])));
    return views.get(oid) === (lock.view ??= lockView(lock.name, lock.host.toString()));
  };
  const matches = point => locks.every((lock, i) => agrees(lock, rows[point * locks.length + i] ?? ''));
  const lockfiles = locks.map(lock => lock.name);
  if (!matches(revs.length)) return settled(0, lockfiles, false);
  let floorIndex = revs.length;
  while (floorIndex > 0 && matches(floorIndex - 1)) floorIndex--;
  return settled(floorIndex, lockfiles);
}

/**
 * The install a repository's lockfile implies, for a setup that builds it per commit: `owns` is the
 * root such a setup takes over from the host (its `outputs`, and the `ownedRoots` above).
 */
export function defaultLockfileSetup(repoDir) {
  const has = name => fs.existsSync(path.join(repoDir, name));
  const [lock, cmd] = [
    ['pnpm-lock.yaml', 'pnpm install --frozen-lockfile --prefer-offline'],
    ['yarn.lock', has('.yarnrc.yml') ? 'yarn install --immutable' : 'yarn install --frozen-lockfile --prefer-offline'],
    ['package-lock.json', 'npm ci --prefer-offline --no-audit --no-fund'],
  ].find(([name]) => has(name)) ?? [];
  if (!lock) return null;
  // A setup runs in a projection of its reads: a workspace install also needs every member manifest.
  let workspaces = has('pnpm-workspace.yaml');
  try { workspaces ||= Boolean(JSON.parse(fs.readFileSync(path.join(repoDir, 'package.json'), 'utf8')).workspaces); } catch { /* no manifest */ }
  const reads = [lock, 'package.json', ...(has('pnpm-workspace.yaml') ? ['pnpm-workspace.yaml'] : []), ...(workspaces ? ['**/package.json'] : [])];
  return { id: 'deps', cmd, reads, owns: ['node_modules'] };
}

const homesMemo = new Map();
const commonDirs = new Map();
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

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

// Python resolves relative .pth and .egg-link entries from site-packages. Check these
// independently of the bounded dependency walk, including on the receipt cache-hit path.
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

function inspectVenv(root, repo) {
  const names = dir => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? fs.readdirSync(dir) : [];
  const lib = path.join(root, 'lib');
  const sites = [path.join(root, 'Lib/site-packages'), ...names(lib).map(name => path.join(lib, name, 'site-packages'))];
  for (const site of sites) {
    for (const name of names(site)) {
      if (!/\.(pth|egg-link)$/i.test(name)) continue;
      const file = path.join(site, name);
      if (!fs.statSync(file).isFile()) return `cannot verify ${file}`;
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      for (const raw of name.toLowerCase().endsWith('.egg-link') ? lines.slice(0, 1) : lines) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        if (/^import\s/.test(line)) {
          // PEP 660 finders can inject the source tree without spelling its path here.
          if (line.includes('__editable__') || line.includes(repo)) return `${file} installs an editable import hook`;
          continue;
        }
        const dest = path.resolve(site, line);
        const real = fs.existsSync(dest) ? fs.realpathSync(dest) : dest;
        if (inside(repo, real) && !inside(root, real)) return `${file} points into the working tree`;
      }
    }
  }
  return null;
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
 * `refs` accepts a packed-refs string or the private snapshot from snapshotRefs.
 * `only` projects the commit: nothing but the tracked files matching those reads is written.
 */
export async function materializeCommit(repo, sha, deps = null, oracle = null, refs = '', only = null, batch = null) {
  repo = path.resolve(repo);
  sha = (await resolveCommit(repo, sha)).sha;
  deps ??= await dependencies(repo, sha);
  const links = deps.links ?? deps.roots.map(([rel]) => [rel, repo]);
  const leak = venvLeak(links);
  if (leak) throw Object.assign(new Error(leak), { dependencyLeak: true });
  const root = await createManagedTempDir('warp-probe-');
  const treeDir = path.join(root, 'tree');
  try {
    const common = await gitCommonDir(repo);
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
    // Use the exact history boundary hashed into the receipt, even if a fetch just finished.
    const snapshot = !refs || typeof refs === 'string' ? { packed: refs, shallow: shallowBoundary(common) } : refs;
    if (snapshot.shallow != null) await fs.promises.writeFile(path.join(gitDir, 'shallow'), snapshot.shallow);
    if (snapshot.packed) await fs.promises.writeFile(path.join(gitDir, 'packed-refs'), snapshot.packed);
    for (const [name, target] of snapshot.symbolic ?? []) {
      const file = resolveInside(gitDir, name);
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(file, 'ref: ' + target + '\n');
    }
    await fs.promises.writeFile(path.join(gitDir, 'HEAD'), sha + '\n');
    // Only the pristine tracked tree and index can be batched. Never hand the template
    // to a probe: refs, pins, dependency links and restored outputs are private writes.
    if (batch) {
      const template = await (batch.template ??= materializeCommit(repo, sha, { links: [] }, null, { shallow: snapshot.shallow }));
      fs.cpSync(template.treeDir, treeDir, { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE });
      fs.copyFileSync(path.join(template.root, 'gitdir', 'index'), path.join(gitDir, 'index'));
    }
    await fs.promises.writeFile(path.join(treeDir, '.git'), 'gitdir: ' + gitDir + '\n');
    if (only) {
      const matchers = only.map(readMatcher);
      const files = (await listTree(repo, sha)).filter(entry => matchers.some(matches => matches(entry.path))).map(entry => entry.path);
      await git(treeDir, ['read-tree', '--reset', sha]);
      execFileSync('git', ['-C', treeDir, 'checkout-index', '-f', '-z', '--stdin'], { env: cleanGitEnv(), input: files.join('\0') });
    } else if (!batch) {
      await git(treeDir, ['read-tree', '--reset', '-u', sha]);
    }
    if (oracle) await git(treeDir, ['checkout', oracle.pinnedOracleSha, '--', ...oracle.pinnedPaths]);
    for (const [rel, home] of links) {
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

// A batch spans one call at one commit. No working-tree or mutable ref state survives it.
async function withProbeBatch(count, run) {
  if (count < 2) return run(null);
  const batch = { tags: new Map() };
  try {
    return await run(batch);
  } finally {
    const template = await batch.template?.catch(() => null);
    if (template) await fs.promises.rm(template.root, { recursive: true, force: true });
  }
}

// Across calls share only concurrent walks. A fetch can change tags or retarget a symref.
const refSnapshots = new Map();
async function snapshotRefs(repo, patterns, sha, batch) {
  const shallow = shallowBoundary(await gitCommonDir(repo));
  if (!patterns.length) return { shallow };
  const key = [repo, sha, shallow, ...patterns].join('\0');
  const tags = batch && patterns.every(p => p === 'refs/tags' || p.startsWith('refs/tags/')) ? batch.tags : null;
  if (tags?.has(key)) return tags.get(key);
  if (!refSnapshots.has(key)) {
    refSnapshots.set(key, readRefs(repo, patterns, sha).finally(() => refSnapshots.delete(key)));
  }
  const snapshot = { shallow, ...await refSnapshots.get(key) };
  tags?.set(key, snapshot);
  return snapshot;
}
async function readRefs(repo, patterns, sha) {
  const format = '--format=%(objectname)%00%(refname)%00%(*objectname)%00%(symref)';
  const all = patterns.includes('*') || patterns.includes('refs');
  // A tag belongs to a commit's past or it does not: one on a later commit is invisible to this
  // probe and does not change its evidence. Branches are shown as they stand (opt-in).
  const isTag = pattern => pattern.startsWith('refs/tags');
  const tags = all ? [] : patterns.filter(isTag);
  const rest = all ? [] : patterns.filter(pattern => !isTag(pattern));
  const rows = [
    tags.length ? await git(repo, ['for-each-ref', format, '--merged=' + sha, '--', ...tags]) : '',
    all || rest.length ? await git(repo, ['for-each-ref', format, '--', ...rest]) : '',
  ].join('');
  // packed-refs cannot represent a symbolic ref. Store it loose and include its referent
  // even for an exact pattern like refs/remotes/origin/HEAD so rev-parse also works.
  const symbolic = [];
  const direct = new Map();
  for (const row of rows.split('\n').filter(Boolean)) {
    const [oid, name, peeled, target] = row.split('\0');
    if (target) symbolic.push([name, target]);
    direct.set(target || name, oid + ' ' + (target || name) + '\n' + (peeled ? '^' + peeled + '\n' : ''));
  }
  return { packed: '# pack-refs with: peeled fully-peeled \n' + [...direct.values()].join(''), symbolic };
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
 * never evicted while a live process holds a lease on it.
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
let leaseSeq = 0;

function initSetupTrial(trial = {}) {
  trial.entries ??= new Set();
  trial.builds ??= new Map();
  return trial;
}

// Explicit sessions outlive a single call. Reclaim private outputs when the session is
// dropped, or at process exit if a short-lived CLI never collects it.
const retainedSetups = new Set();
function releaseSetups(entries) {
  retainedSetups.delete(entries);
  if (!retainedSetups.size) process.off('exit', releaseAllSetups);
  for (const entry of entries) fs.rmSync(entry, { recursive: true, force: true });
}
const setupCleanup = new FinalizationRegistry(releaseSetups);
function retainSetups(trial) {
  if (!trial.entries.size || retainedSetups.has(trial.entries)) return;
  if (!retainedSetups.size) process.once('exit', releaseAllSetups);
  retainedSetups.add(trial.entries);
  setupCleanup.register(trial, trial.entries);
}
function releaseAllSetups() {
  for (const entries of retainedSetups) releaseSetups(entries);
}

function initCertificationSession(session) {
  initSetupTrial(session.setupTrial ??= {});
  session.verifiedEvidence ??= new Map();
  session.inflightEvidence ??= new Map();
  const stats = session.stats ??= {};
  stats.trials ??= 0;
  stats.probeRuns ??= 0;
  stats.sessionCacheHits ??= 0;
  stats.setupsBuilt ??= 0;
  stats.totalDurationMs ??= 0;
  return session;
}

export function createCertificationSession() {
  return initCertificationSession({ id: crypto.randomUUID() });
}

// One-shot callers can discard their outputs immediately, including on exceptions.
async function withFreshSetups(run, trial = initSetupTrial()) {
  try {
    return await run(trial);
  } finally {
    for (const entry of trial.entries) await fs.promises.rm(entry, { recursive: true, force: true });
  }
}

/** What each setup's outputs are a function of: its definition, the commit content it reads, and everything before it. */
async function planSetups(repo, commit, deps, profile, shallow, oracle) {
  const plan = [];
  let prior = null;
  for (const setup of profile.setup) {
    for (const rel of setup.outputs) {
      const overlaps = file => file === rel || file.startsWith(rel + '/') || rel.startsWith(file + '/');
      if (oracle?.pinnedPaths.map(normalizeRead).some(file => file === '.' || overlaps(file) || readMatcher(file)(rel))) {
        throw new RangeError(`Setup output overlaps pinned oracle: ${rel}`);
      }
      if (!setup.allowTrackedOutputs && (await listTree(repo, commit.sha)).some(file => overlaps(file.path))) {
        throw new RangeError(`Setup output overlaps tracked files: ${rel}`);
      }
    }
    const closure = setup.reads.length
      ? await gitClosureHash(repo, commit, [...new Set(setup.reads.map(normalizeRead))].sort()) : commit.tree;
    prior = sha256({ v: 2, setup, closure, deps: deps.digest, prior, shallow, host: [process.platform, process.arch, process.versions.node.split('.')[0]] });
    plan.push({ ...setup, key: prior });
  }
  return plan;
}

const setupFailure = (setup, run, why) => ({ ...run, exitCode: run.exitCode || 1,
  stderr: `[kernel] setup ${setup.id} ${why}\n[setup stdout]\n${run.stdout}\n[setup stderr]\n${run.stderr}` });

// Never follow a parent link when removing an old output or capturing a new one.
function outputPath(root, rel) {
  root = path.resolve(root);
  const target = resolveInside(root, rel);
  if (target === root) throw new RangeError('Setup output cannot replace the checkout');
  for (let dir = path.dirname(target); dir !== root; dir = path.dirname(dir)) {
    if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new RangeError(`Setup output traverses a symlink: ${rel}`);
    }
  }
  return target;
}

// Copy regular files (including installed packages) onto private, writable inodes.
// Keep relative workspace and .bin links relocatable, never a link back to the cache.
function copyOutput(from, to, sourceRoot, restoredLinks = null) {
  const stat = fs.lstatSync(from);
  if (stat.isDirectory()) {
    fs.mkdirSync(to, { recursive: true });
    for (const name of fs.readdirSync(from)) copyOutput(path.join(from, name), path.join(to, name), sourceRoot, restoredLinks);
  } else if (stat.isSymbolicLink()) {
    const link = fs.readlinkSync(from);
    const dest = path.resolve(path.dirname(from), link);
    if (!inside(sourceRoot, dest) || (!restoredLinks && !inside(fs.realpathSync(sourceRoot), fs.realpathSync(from)))) {
      throw new RangeError(`Setup output symlink escapes the checkout: ${from}`);
    }
    fs.symlinkSync(path.relative(path.dirname(from), dest) || '.', to);
    restoredLinks?.push(to);
  } else if (stat.isFile()) {
    fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE);
    if (!(stat.mode & 0o200)) fs.chmodSync(to, (stat.mode & 0o777) | 0o200);
  } else throw new RangeError(`Unsupported setup output: ${from}`);
}

/**
 * Builds one setup in a clean checkout of the commit that holds nothing but the commit, its
 * dependency links and the outputs of the setups before it. The host working tree is never read.
 */
async function buildSetup(ctx, index) {
  const setup = ctx.plan[index];
  // Declared reads are all the build may see: an input missing from them fails here, loudly,
  // instead of being left out of the key and served stale. No reads: the whole commit, keyed whole.
  const reads = setup.reads.map(normalizeRead);
  const only = reads.length && !reads.includes('.') ? reads : null;
  const { root, treeDir } = await materializeCommit(ctx.repo, ctx.commit.sha, ctx.deps, null, { shallow: ctx.shallow }, only);
  const leases = [];
  let stage;
  try {
    const before = await restoreSetups(ctx, treeDir, leases, index);
    if (before) return { failed: before };
    const run = await runShellCommand({
      command: setup.command, cwd: resolveInside(treeDir, setup.cwd), timeoutMs: setup.timeoutMs, env: { GIT_CEILING_DIRECTORIES: root },
    });
    if (run.timedOut || run.exitCode !== 0) return { failed: setupFailure(setup, run, run.timedOut ? 'timed out' : `failed (exit ${run.exitCode})`) };
    stage = ctx.trial
      ? createManagedTempDirSync(`${setup.key}.tmp-${process.pid}-`)
      : (() => { fs.mkdirSync(ctx.profile.cacheDir, { recursive: true }); return fs.mkdtempSync(path.join(ctx.profile.cacheDir, `${setup.key}.tmp-${process.pid}-`)); })();
    const out = path.join(stage, 'out');
    for (const rel of setup.outputs) {
      const from = outputPath(treeDir, rel);
      if (!fs.existsSync(from)) {
        return { failed: setupFailure(setup, run, `did not produce its declared output ${rel}`) };
      }
      const to = outputPath(out, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      copyOutput(from, to, treeDir);
    }
    if (ctx.trial) ctx.trial.entries.add(stage);
    const entry = ctx.trial ? stage : publishSetupEntry(ctx.profile.cacheDir, setup.key, stage, { id: setup.id, commitSha: ctx.commit.sha },
      { maxBytes: ctx.profile.cacheBytes, maxEntries: ctx.profile.cacheEntries }).entry;
    stage = null;
    ctx.built?.push(setup.id);
    return { entry };
  } finally {
    if (stage) fs.rmSync(stage, { recursive: true, force: true });
    for (const lease of leases) fs.rmSync(lease, { force: true });
    await fs.promises.rm(root, { recursive: true, force: true });
  }
}

/** Puts the outputs of setups [0, upTo) into `treeDir`. Returns a failed run, or null. */
async function restoreSetups(ctx, treeDir, leases, upTo = ctx.plan.length) {
  const restoredLinks = [];
  for (let index = 0; index < upTo; index++) {
    const setup = ctx.plan[index];
    let entry = path.join(ctx.profile.cacheDir, setup.key);
    if (ctx.trial) {
      const { builds } = ctx.trial;
      if (!builds.has(setup.key)) builds.set(setup.key, buildSetup(ctx, index));
      const built = await builds.get(setup.key);
      if (built.failed) return built.failed;
      entry = built.entry;
    }
    for (let attempt = 0; ; attempt++) {
      if (!ctx.trial && !fs.existsSync(path.join(entry, 'meta.json'))) {
        let flight = setupFlights.get(entry);
        if (!flight) {
          flight = buildSetup(ctx, index).finally(() => setupFlights.delete(entry));
          setupFlights.set(entry, flight);
        }
        const built = await flight;
        if (built.failed) return built.failed;
      }
      const lease = path.join(entry, `lease-${process.pid}-${++leaseSeq}`);
      try {
        if (!ctx.trial) {
          fs.writeFileSync(lease, '');
          leases.push(lease);
        }
        const out = path.join(entry, 'out');
        for (const rel of setup.outputs) {
          const from = outputPath(out, rel);
          const to = outputPath(treeDir, rel);
          fs.rmSync(to, { recursive: true, force: true });
          fs.mkdirSync(path.dirname(to), { recursive: true });
          copyOutput(from, to, out, restoredLinks);
        }
        break;
      } catch (err) {
        // Evicted under us by another process: build it again, once.
        if (ctx.trial || attempt > 0 || err.code !== 'ENOENT') throw err;
        fs.rmSync(entry, { recursive: true, force: true });
      }
    }
  }
  // Workspace link targets may only exist in the checkout, or in a later output.
  for (const link of restoredLinks) {
    if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() && !inside(fs.realpathSync(treeDir), fs.realpathSync(link))) {
      throw new RangeError(`Restored setup symlink escapes the checkout: ${link}`);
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
        if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|PREFIX|SUPER_PREFIX|SHALLOW_FILE)$/.test(key)) delete extra[key];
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
export async function evaluateProbe(options) {
  if (options.freshSetup && !options.setupTrial) {
    return withFreshSetups(setupTrial => observeProbe({ ...options, setupTrial }));
  }
  return observeProbe(options, null, options.session);
}

async function observeProbe({
  store, repoDir, commitSha, probe, computeClosureHashFn, env = {}, forceRun = false,
  allowOracleUpdate = false, writeGreenWitness = false, freshSetup = false, setupTrial = null, ratchetBound = undefined, evidenceOnly = false,
}, batch = null, session = null) {
  if (!store) throw new TypeError('evaluateProbe requires a store');
  const p = normalizeProbe(probe);
  const repo = path.resolve(repoDir);
  const commit = await resolveCommit(repo, commitSha, batch);

  let deps = await dependencies(repo, commit.sha);
  const { pinnedPaths } = p;
  const restore = p.pinnedOracleSha && pinnedPaths.length && !allowOracleUpdate;
  const pinnedOracleSha = restore ? (await resolveCommit(repo, p.pinnedOracleSha)).sha : p.pinnedOracleSha;
  const oracle = pinnedOracleSha || pinnedPaths.length || allowOracleUpdate
    ? { pinnedOracleSha, pinnedPaths, allowOracleUpdate: Boolean(allowOracleUpdate) } : null;
  const profile = probeProfile(store);
  const refs = await snapshotRefs(repo, p.gitRefs.length ? p.gitRefs : profile.gitRefs, commit.sha, batch);
  // A root that a setup installs is that setup's output: the host's copy is neither linked nor evidence.
  const owned = new Set(profile.setup.flatMap(setup => setup.outputs));
  if (deps.roots.some(([rel]) => owned.has(rel))) {
    const keep = ([rel]) => !owned.has(rel);
    deps = { roots: deps.roots.filter(keep), links: deps.links.filter(keep), drift: deps.drift.filter(keep) };
    deps.digest = deps.roots.length ? sha256(deps.roots) : 'none';
  }
  const leak = venvLeak(deps.links);
  if (leak) deps.digest = sha256({ dependencies: deps.digest, leak });
  const plan = await planSetups(repo, commit, deps, profile, refs.shallow, restore ? oracle : null);
  if ((freshSetup && plan.length) || leak || deps.drift.length) forceRun = true;
  const built = [];
  const leases = [];
  let checkout = null;
  const ensureCheckout = async () => (checkout ??= await materializeCommit(repo, commit.sha, deps, restore ? oracle : null, refs, null, batch));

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
      let h = oracle ? sha256({ inputClosureHash: raw, oracle }) : raw;
      // Whatever else the probe can observe is part of its identity: the setup outputs restored into
      // its checkout and the refs it may read. A probe that uses neither keeps its v3.2 evidence key.
      if (plan.length || refs.packed || refs.shallow !== null) {
        h = sha256({ inputClosureHash: h, setups: plan.map(s => s.key), refs: { ...refs, shallow: refs.shallow ?? 'unshallow' } });
      }
      return h;
    };
    const inputClosureHash = finalizeClosure(rawClosure);

    let envHash = Object.keys(env).length > 0 ? sha256(env) : 'default';
    if (p.twinCassette) {
      const cassette = path.resolve(repo, p.twinCassette);
      env = { ...env, WARP_TWIN_CASSETTE: cassette };
      envHash = sha256({ env, cassetteHash: sha256(await fs.promises.readFile(cassette)) });
    }
    // A ratchet verdict depends on the bound it was held to, so the bound is part of the evidence.
    const bound = !p.ratchet ? null : ratchetBound !== undefined ? ratchetBound
      : (typeof store.getProbeWatermark === 'function' ? store.getProbeWatermark(p.id) : null);
    const keyForClosure = (closure) => computeEvidenceKey({
      probeId: p.id, command: p.command, inputClosureHash: closure, envHash,
      cwd: p.cwd, timeoutMs: p.timeoutMs, dependencyDigest: deps.digest,
      ratchet: p.ratchet && { ...p.ratchet, bound: Number.isFinite(bound) ? bound : null },
    });
    const evidenceKey = keyForClosure(inputClosureHash);
    if (evidenceOnly) return evidenceKey;
    // The store is the authority on quarantine: a stale probe object must not revive a flaky cache.
    const knownFlaky = p.flaky || storedProbe?.flaky === true;
    const cacheable = p.pure !== false && !knownFlaky;
    // Only evidence observed in this session (or imported PASS when !forceRun) can satisfy another prefix.
    // Do this after computing all inputs, including setup keys, refs and the oracle pin.
    const reuse = session && cacheable && !leak && !deps.drift.length;
    if (reuse) {
      const verified = session.verifiedEvidence.get(evidenceKey);
      if (verified && (!forceRun || !verified.imported)) {
        return { receipt: verified.receipt, cacheHit: true, flakyQuarantined: false, consumerExecuted: false };
      }
      if (p.shareable && session.inflightEvidence.has(evidenceKey)) {
        return { ...await session.inflightEvidence.get(evidenceKey), cacheHit: true, consumerExecuted: false };
      }
      if (!forceRun) {
        const prior = store.getCachedReceipt(evidenceKey);
        if (writeGreenWitness === true && !prior?.witnessPath) forceRun = true;
        else if (prior?.verdict === 'PASS') {
          session.verifiedEvidence.set(evidenceKey, { receipt: prior, imported: true });
          return { receipt: prior, cacheHit: true, flakyQuarantined: false, consumerExecuted: false };
        } else if (prior) {
          forceRun = true;
        }
      }
    } else {
      const prior = forceRun ? null : store.getCachedReceipt(evidenceKey);
      if (writeGreenWitness === true && !prior?.witnessPath) forceRun = true;
      if (cacheable && prior?.verdict && prior.verdict !== 'UNKNOWN' && forceRun !== true) {
        return { receipt: prior, cacheHit: true, flakyQuarantined: false, consumerExecuted: false };
      }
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
      // An environment the kernel cannot vouch for is UNKNOWN: never a verdict about the commit.
      const unknown = (why, remedy) => ({
        exitCode: 127, spawnError: true, timedOut: false, durationMs: 0, stdoutDigest: sha256(''), stdout: '',
        stderr: `[kernel] ${why}. Neither green nor red can be trusted. ${remedy}`,
      });
      const leaked = message => unknown(`dependency leak: ${message}, which resolves it outside the checkout`,
        'Remove editable workspace links, use node-linker=hoisted for pnpm, or install inside the probe command.');
      const drifted = dependencyLeak ? leaked(dependencyLeak) : deps.drift.length ? unknown(
        `dependency drift: ${[...new Set(deps.drift.map(([, lock]) => lock))].join(', ')} of ${commit.sha.slice(0, 10)} differs from the install linked from the working tree`,
        'Declare the install as a probe.setup step with outputs ["node_modules"], or install this commit\'s lockfile in the working tree.') : null;
      // A setup that fails is the commit's own build failing: the probe is red with that output.
      const setupFailed = plan.length && !drifted
        ? await restoreSetups({ repo, commit, deps, plan, profile, shallow: refs.shallow, trial: freshSetup ? setupTrial : null, built }, treeDir, leases).catch((err) => {
          if (!err.dependencyLeak) throw err;
          return leaked(err.message);
        }) : null;
      const run = drifted ?? setupFailed ?? await inProbeLane(p.exclusive, () => runShellCommand({
        command: p.command,
        cwd,
        timeoutMs: p.timeoutMs,
        env: { ...env, GIT_CEILING_DIRECTORIES: root },
      }));
      let verdict = run.timedOut || run.spawnError ? 'UNKNOWN' : run.exitCode === 0 ? 'PASS' : 'FAIL';
      let ratchetValue = null;
      let ratchetWhy = '';
      if (p.ratchet && verdict === 'PASS' && !setupFailed) {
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
      let flakyQuarantined = false;
      let readsWidened = false;
      let receiptClosure = inputClosureHash;
      let receiptKey = evidenceKey;
      const before = store.getCachedReceipt(evidenceKey);
      // A failed producer is a build failure. The consumer never ran, so there is no
      // observation of its behavior to compare or quarantine. Non-pure probes (live LLM/service) are stochastic by contract.
      // Only a flip on the same commit (or full-tree closure) proves non-determinism; a cross-commit flip under narrow
      // `reads` falsifies that read set, so we permanently widen future evidence keys to the full tree (fail-closed)
      // without falsely quarantining the probe as flaky.
      const sameTreeOrFullClosure = !before?.commitSha || before.commitSha === commit.sha || !p.reads?.length || readsUnsound;
      if (p.pure !== false && !setupFailed && !before?.setupFailed && before?.verdict && before.verdict !== 'UNKNOWN'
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
        evidenceKey: receiptKey,
        commitSha: commit.sha,
        probeId: p.id,
        exitCode: run.exitCode,
        durationMs: run.durationMs,
        stdoutDigest: run.stdoutDigest,
        stdoutPreview: preview(stdout),
        stderrPreview: preview(stderr),
        diagnostic: passed ? '' : ratchetWhy || scrub(run.diagnostic ?? ''),
        timedOut: run.timedOut,
        ...(ratchetWhy ? { passed: false } : {}),
        ratchetValue,
        setupFailed: Boolean(setupFailed),
        verdict,
        inputClosureHash: receiptClosure,
        envHash,
      });
      const consumerExecuted = !drifted && !setupFailed;
      return { receipt, cacheHit: false, flakyQuarantined, setupsBuilt: built, consumerExecuted, readsWidened };
    })();

    if (cacheable && !forceRun) inflight.set(flightKey, execution);
    if (reuse && p.shareable) session.inflightEvidence.set(evidenceKey, execution);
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
      if (reuse && p.shareable) session.inflightEvidence.delete(evidenceKey);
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
  const { store, repoDir, commitSha, claim, computeClosureHashFn, env, forceRun, writeGreenWitness, freshSetup, setupTrial } = options;
  if (freshSetup && !setupTrial) return withFreshSetups(trial => evaluateClaimProbes({ ...options, setupTrial: trial }));
  return withProbeBatch(claim?.requiredProbeIds?.length, batch => observeClaim(options, probe => (options.observe ?? observeProbe)({
    store, repoDir, commitSha, probe, computeClosureHashFn, env, forceRun, writeGreenWitness, freshSetup, setupTrial,
    allowOracleUpdate: claim?.allowOracleUpdate,
  }, batch)));
}

async function observeClaim({ store, claim, includeHoldout = true, requireComplete = false, jobs = 1, owed = null, shouldStop = null }, observe) {
  const missingProbeIds = [];
  const skippedFlakyIds = [];
  const visible = [];
  const holdout = [];
  let hasHoldouts = false;
  for (const id of claim?.requiredProbeIds ?? []) {
    const probe = store.getProbe(id);
    if (probe && owed && !owed(probe)) continue;
    if (probe?.holdout) {
      if (!includeHoldout) continue;
      hasHoldouts = true;
    }
    if (!probe) missingProbeIds.push(id);
    else if (probe.flaky) skippedFlakyIds.push(id);
    else (probe.holdout ? holdout : visible).push(probe);
  }

  const probes = [...visible, ...holdout];
  let skippedByStop = false;
  const results = await mapLimit(probes, jobs, async (probe) => {
    if (shouldStop?.()) { skippedByStop = true; return null; }
    return observe(probe);
  });
  const receipts = [];
  const failedProbeIds = [];
  let cacheHits = 0;
  let holdoutCount = 0;
  let visibleRed = false;
  let visibleUnknown = false;
  let holdoutUnknown = false;
  let holdoutRed = false;
  for (const [i, res] of results.entries()) {
    if (!res) continue;
    const { receipt, cacheHit, flakyQuarantined } = res;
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
  const hasUnknown = visibleUnknown || holdoutUnknown || missingProbeIds.length > 0 || skippedFlakyIds.length > 0 || (hasHoldouts && !holdoutCount);
  const aborted = Boolean(skippedByStop && !failedProbeIds.length && !hasUnknown);
  const verdict = failedProbeIds.length ? 'FAIL' : (!hasUnknown && receipts.length > 0) ? 'PASS' : 'UNKNOWN';
  const complete = !hasUnknown && !aborted && receipts.length > 0;
  // v3.1 permits partial visible evidence for non-strict callers. Certification always uses verdict.
  const partial = !requireComplete && !aborted && !visibleUnknown && !holdoutUnknown && !missingProbeIds.length
    && !failedProbeIds.length && receipts.length > 0 && !(hasHoldouts && !holdoutCount)
    && (!claim.state || claim.state === 'OPEN');
  const outcome = partial ? 'PASS' : verdict;
  const visiblePassed = !visibleRed && !visibleUnknown && !missingProbeIds.length && receipts.length > 0;
  return {
    passed: outcome === 'PASS',
    verdict,
    complete,
    aborted,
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

const GLOBAL_VERIFY_CLAIM = 'global:verify-cmd';
const offDuty = p => p?.tier === 'demoted' || p?.tier === 'soak' || Boolean(p?.supersededBy);

/**
 * Certify the standing obligations at one commit.
 *
 * `onlyClaimIds` (array or set) narrows the trial to those claims: the red set a bisection is
 * searching for. The global `verifyCmd` then runs only if `'global:verify-cmd'` is among them.
 * A `demoted` or `soak` probe is owed only with `includeDemoted`; superseded probes are permanently
 * retired and excluded even under `includeDemoted`. A claim left with no probe owed is not part of
 * a routine certification; asked for by name it is observed on the non-retired probes it has, so a
 * named claim is never passed for want of evidence.
 * `onFailure({ claimId, probeId, verdict, diagnostic, summary, witnessPath, durationMs })` is called
 * the moment an observation ends anything but PASS; the same records are returned as `failures`.
 */
export async function certifyStanding(options) {
  const startedAt = performance.now();
  const {
    session = null, store, claims = null, pendingChanges = [], includedChangeIds = null, verifyCmd,
    onlyClaimIds = null, includeDemoted = false,
  } = options;
  const isPrefix = includedChangeIds !== null;
  const active = session ? initCertificationSession(session) : createCertificationSession();
  const only = onlyClaimIds == null ? null : new Set(onlyClaimIds);
  const isFullTrial = !isPrefix && only === null;
  const forceRun = options.forceRun !== undefined ? Boolean(options.forceRun) : (session ? Boolean(includeDemoted) : true);
  const failFast = options.failFast !== undefined ? Boolean(options.failFast) : isPrefix;
  const dormant = new Set(); // named claims whose every probe is off-duty or superseded
  const trial = trialClaims(store, claims, pendingChanges, includedChangeIds).filter(claim => {
    if (only && !only.has(claim.id)) return false;
    const allSuperseded = claim.requiredProbeIds?.length > 0 && claim.requiredProbeIds.every(id => Boolean(store.getProbe(id)?.supersededBy));
    const allOffDuty = claim.requiredProbeIds?.length > 0 && claim.requiredProbeIds.every(id => offDuty(store.getProbe(id)));
    if (allSuperseded) {
      if (only) { dormant.add(claim.id); return true; }
      return false;
    }
    if (includeDemoted || !allOffDuty) return true;
    if (only) dormant.add(claim.id);
    return Boolean(only);
  });
  const owed = claim => probe => (dormant.has(claim.id) ? true : (includeDemoted ? !probe?.supersededBy : !offDuty(probe)));
  const scoped = {
    ...options,
    forceRun,
    failFast,
    isFullTrial,
    verifyCmd: only && !only.has(GLOBAL_VERIFY_CLAIM) ? null : verifyCmd,
  };
  const count = trial.reduce((n, claim) => n + (claim.requiredProbeIds?.length ?? 0), scoped.verifyCmd ? 1 : 0);
  const run = () => withProbeBatch(count, batch => certifyTrial(scoped, active.setupTrial, trial, batch, owed));
  try {
    const result = session ? await run() : await withFreshSetups(run, active.setupTrial);
    const durationMs = performance.now() - startedAt;
    const { stats } = active;
    stats.trials++;
    stats.probeRuns += result.probeRuns;
    stats.sessionCacheHits += result.sessionCacheHits;
    stats.setupsBuilt = active.setupTrial.entries.size;
    stats.totalDurationMs += durationMs;
    return { ...result, durationMs, probesPerSec: durationMs > 0 ? result.probeRuns * 1000 / durationMs : 0 };
  } finally {
    if (session) retainSetups(session.setupTrial);
  }
}

// What a red or unknown observation tells its listener. A holdout's output is never quoted.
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
  verifyCmd = null, verifyTimeoutMs = undefined, jobs = 4, forceRun = true, preferClaimIds = null, failFast = false,
  isFullTrial = includedChangeIds === null, onFailure = null,
}, setupTrial, trial, batch, owed = null) {
  const stageProvisionals = store.beginCertification?.(commitSha);
  const preferred = new Set(preferClaimIds);
  if (preferred.size) trial.sort((a, b) => Number(preferred.has(b.id)) - Number(preferred.has(a.id)));
  const failures = [];
  const observedVerdict = ({ receipt, flakyQuarantined }) => (flakyQuarantined ? 'UNKNOWN' : receipt.verdict);
  const report = (claimId, probe, result) => {
    if (observedVerdict(result) === 'PASS') return;
    const failure = failureRecord(claimId, probe, result.receipt, result.flakyQuarantined);
    failures.push(failure);
    onFailure?.(failure);
  };

  const observations = new Map();
  const executedReceiptIds = [];
  let probeRuns = 0;
  let sessionCacheHits = 0;
  function observe(probe, allowOracleUpdate) {
    const key = JSON.stringify([probe, allowOracleUpdate]);
    const prior = observations.get(key);
    if (prior && probe.shareable) {
      if (!session || probe.pure === false) return prior;
      sessionCacheHits++;
      return prior.then(result => ({ ...result, cacheHit: true, consumerExecuted: false }));
    }
    // A second private subscriber must bypass both the receipt cache and in-flight deduplication.
    const observation = observeProbe({
      store, repoDir, commitSha, probe, allowOracleUpdate, forceRun: forceRun || Boolean(prior), freshSetup: true, setupTrial,
    }, batch, prior ? null : session).then(result => {
      if (!result.cacheHit) {
        probeRuns++;
        if (result.consumerExecuted !== false && result.receipt?.id) executedReceiptIds.push(result.receipt.id);
      } else if (session) sessionCacheHits++;
      return result;
    });
    observations.set(key, observation);
    return observation;
  }

  // When prioritizing red claims under failFast, run sequentially so the preferred claim stops first.
  const width = (failFast && preferred.size > 0) ? 1 : Math.max(1, Math.min(trial.length, jobs));
  let stopped = false;
  const results = await mapLimit(trial, width, async claim => {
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
  });
  const evaluated = results.filter(Boolean);
  const ids = verdict => evaluated.filter(r => r.verdict === verdict).map(r => r.id);
  const passedClaimIds = ids('PASS');
  const failedClaimIds = ids('FAIL');
  const unknownClaimIds = ids('UNKNOWN');
  let globalReceipt = null;
  if (verifyCmd && !stopped) {
    const probe = { id: 'P-GLOBAL-VERIFY-CMD', command: verifyCmd, pure: false, exclusive: true, timeoutMs: verifyTimeoutMs };
    ({ receipt: globalReceipt } = await observeProbe({ store, repoDir, commitSha, probe, forceRun: true, freshSetup: true, setupTrial }, batch));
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
    passed: verdict === 'PASS', verdict, passedClaimIds, failedClaimIds, unknownClaimIds, failures, probeRuns, sessionCacheHits, globalReceipt,
    executedReceiptIds,
    evaluatedClaimIds: evaluated.map(r => r.id),
    receiptsByClaim: Object.fromEntries(evaluated.map(r => [r.id, r.receipts])),
  };
}

function dedupKey(probe) {
  return `${probe.cwd || '.'}\0${probe.command.trim().replace(/\s+/g, ' ')}`;
}

/**
 * Zero Prose Veto: a challenge blocks only through an executable probe that is reproducibly red on
 * the candidate commit, or through a kernel-verified cross-vendor Four-Pillars diff violation
 * anchored to a real added/modified line (capped at 1 repair round before escalating to CONTESTED).
 * Everything else is recorded as a NOTE (or DEDUP) and never stops a claim.
 */
export async function adjudicateChallenge({ store, repoDir, candidateSha, baseSha, challenge,
  siblingCandidateShas = [], computeClosureHashFn, requireGreenWitness = false, builderVendor = null }) {
  let norm;
  try {
    norm = normalizeChallenge(challenge);
  } catch (err) {
    // An unparseable probe is not an executable probe; identity errors (id / claimId) still throw.
    norm = normalizeChallenge({ ...challenge, probe: null });
    store.putChallenge(norm, 'NOTE');
    return { disposition: 'NOTE', reason: 'invalid-probe-not-executable', detail: err.message };
  }
  const lookupReviewBase = (cand) => {
    const changes = typeof store.listChangesForClaim === 'function' ? store.listChangesForClaim(norm.claimId) : [];
    const matchedChange = changes.findLast((ch) => ch.headCommit === cand) ?? null;
    const verifiedHead = typeof store.getFrontier === 'function' ? store.getFrontier()?.verifiedHead ?? null : null;
    const diffBase = resolveReviewBase(path.resolve(repoDir), cand, {
      explicitBase: baseSha ?? null,
      changeBase: matchedChange?.baseCommit ?? null,
      verifiedHead,
    });
    return { matchedChange, diffBase };
  };
  const hasPillarInput = challenge && (challenge.pillar != null || challenge.evidence != null);
  if (!norm.probe && !hasPillarInput) {
    if (candidateSha && repoDir) {
      try { norm.candidateSha = (await resolveCommit(path.resolve(repoDir), candidateSha)).sha; } catch { /* keep null */ }
      if (norm.candidateSha) {
        const { diffBase } = lookupReviewBase(norm.candidateSha);
        if (diffBase) norm.baseSha = diffBase;
      }
    }
    store.putChallenge(norm, 'NOTE');
    return { disposition: 'NOTE', reason: 'prose-only-no-executable-probe' };
  }

  candidateSha = (await resolveCommit(path.resolve(repoDir), candidateSha)).sha;
  norm.candidateSha = candidateSha;

  if (!norm.probe && hasPillarInput) {
    const { matchedChange, diffBase } = lookupReviewBase(candidateSha);
    if (diffBase) norm.baseSha = diffBase;
    const rawPillar = typeof challenge.pillar === 'string' ? challenge.pillar.trim() : '';
    if (!FOUR_PILLARS.has(rawPillar)) {
      store.putChallenge(norm, 'NOTE');
      return { disposition: 'NOTE', reason: 'invalid-four-pillars-category' };
    }
    const proberNorm = normalizeVendor(norm.proberVendor);
    const explicitVendor = normalizeVendor(builderVendor);
    const candVendor = explicitVendor && explicitVendor !== 'unknown'
      ? explicitVendor
      : normalizeVendor(matchedChange?.builderVendor ?? matchedChange?.vendor ?? null);
    const validProber = Boolean(proberNorm && proberNorm !== 'unknown');
    const hasBuilderVendor = Boolean(candVendor && candVendor !== 'unknown');
    if (!validProber || (hasBuilderVendor && !isIndependentVendor(proberNorm, [candVendor]))) {
      store.putChallenge(norm, 'NOTE');
      return {
        disposition: 'NOTE',
        reason: !validProber ? 'unknown-prober-vendor' : 'same-vendor-self-review',
        pillar: norm.pillar,
        evidence: norm.evidence,
      };
    }
    const claim = typeof store.getClaim === 'function' ? store.getClaim(norm.claimId) : null;
    const evText = norm.evidence ?? '';
    const lineAnchor = /^([^\s:]+):(\d+)\b/.exec(evText);
    const lineAnchored = Boolean(lineAnchor && diffBase && collectCommitChangedLines(repoDir, diffBase, candidateSha, lineAnchor[1]).includes(Number(lineAnchor[2])));
    let entityAnchored = false;
    if (rawPillar === 'sham-verification' && !lineAnchored) {
      const trimmed = evText.trim();
      let end = 0;
      while (end < trimmed.length && trimmed.charCodeAt(end) > 32) end++;
      const token = trimmed.slice(0, end);
      const sep = token.indexOf(':');
      if (sep > 0) {
        const kind = token.slice(0, sep);
        const targetId = token.slice(sep + 1);
        if (kind === 'probe' && targetId && !targetId.includes(':')) {
          const pr = typeof store.getProbe === 'function' ? store.getProbe(targetId) : null;
          const bound = !claim || (claim.requiredProbeIds ?? []).includes(targetId)
            || (claim.goalDecisionIds ?? []).some((did) => (store.getDecision?.(did)?.probeIds ?? []).includes(targetId));
          entityAnchored = Boolean(pr && !pr.holdout && bound);
        } else if (kind === 'decision' && targetId && !targetId.includes(':')) {
          const dec = typeof store.getDecision === 'function' ? store.getDecision(targetId) : null;
          entityAnchored = Boolean(dec && (dec.status === 'live' || dec.status === 'assumed'));
        }
      }
    }
    if (!lineAnchored && !entityAnchored) {
      store.putChallenge(norm, 'NOTE');
      return { disposition: 'NOTE', reason: 'evidence-outside-diff', pillar: norm.pillar, evidence: norm.evidence };
    }
    if (rawPillar === 'sham-verification') {
      const priorSham = store.listChallenges(norm.claimId).filter(
        (c) => c.pillar === 'sham-verification' && (c.disposition === 'BLOCK' || c.disposition === 'CONTESTED'),
      );
      const priorByCommit = new Map();
      for (const c of priorSham) {
        const key = c.candidateSha ?? c.id;
        if (!priorByCommit.has(key)) priorByCommit.set(key, c);
      }
      const changeOrder = new Map(
        (typeof store.listChangesForClaim === 'function' ? store.listChangesForClaim(norm.claimId) : [])
          .map((ch, idx) => [ch.headCommit, idx]),
      );
      const candOrder = changeOrder.get(candidateSha);
      const siblingSet = new Set([candidateSha, ...(siblingCandidateShas ?? [])]);
      const priorOtherCommits = [...priorByCommit.entries()]
        .filter(([sha]) => !siblingSet.has(sha) && (candOrder === undefined || !changeOrder.has(sha) || changeOrder.get(sha) < candOrder))
        .map(([, c]) => c);
      if (priorOtherCommits.length >= 2) {
        const history = [...priorOtherCommits.slice(0, 2).map((c, idx) => `Strike ${idx + 1} (${String(c.candidateSha ?? '').slice(0, 10)}): ${c.evidence}`), `Final failure (${candidateSha.slice(0, 10)}): ${norm.evidence}`];
        const summary = `[HOST-AGENT ESCALATION — 2 RECTIFICATIONS FAILED] Agent failed 2 mandatory sham-verification rectifications across distinct commits (${history.join(' | ')}). `
          + 'Subagent loop halted; existing worktree & partial code preserved for Host Agent takeover, vendor swap, or Owner ruling.';
        store.putChallenge(norm, 'CONTESTED');
        if (claim && !SETTLED_CLAIM_STATES.has(claim.state)) {
          store.transitionClaim(claim.id, 'CONTESTED', { lastFailureSummary: summary }, { spendBudget: false, cause: 'sham-verification-host-escalation' });
        }
        store.appendEvent?.('claim.escalated_to_host', {
          claimId: norm.claimId, candidateSha, proberVendor: norm.proberVendor, proberModel: norm.proberModel, strikes: 2, history, worktreePreserved: true,
        });
        return {
          disposition: 'CONTESTED', reason: 'sham-verification-host-escalation', pillar: norm.pillar, evidence: norm.evidence,
          escalatedToHost: true, strikes: 2, history, worktreePreserved: true, summary,
        };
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
      return {
        disposition: 'BLOCK', reason: 'sham-verification-reprimand', pillar: norm.pillar, evidence: norm.evidence,
        strike, rectificationAttempt: strike, maxRectifications: 2, worktreePreserved: true, reprimand,
      };
    }
    const priorBlocks = store.listChallenges(norm.claimId).filter((c) => c.disposition === 'BLOCK' && c.pillar && c.pillar !== 'sham-verification');
    if (priorBlocks.length > 0 || (claim && claim.repairBudgetRemaining <= 0)) {
      store.putChallenge(norm, 'CONTESTED');
      if (claim && !SETTLED_CLAIM_STATES.has(claim.state)) {
        store.transitionClaim(claim.id, 'CONTESTED', {
          lastFailureSummary: `CONTESTED ${norm.pillar}: ${norm.evidence}`,
        }, { spendBudget: false, cause: 'four-pillars-contested' });
      }
      return { disposition: 'CONTESTED', reason: 'four-pillars-dispute-cap', pillar: norm.pillar, evidence: norm.evidence };
    }
    store.putChallenge(norm, 'BLOCK');
    if (claim && !TERMINAL_OR_ISOLATED_STATES.has(claim.state) && claim.state !== 'REPAIR') {
      store.transitionClaim(claim.id, 'REPAIR', {
        lastFailureSummary: `FOUR-PILLARS BLOCK [${norm.pillar}]: ${norm.evidence}`,
      }, { cause: 'four-pillars-block' });
    }
    return { disposition: 'BLOCK', reason: 'four-pillars-violation', pillar: norm.pillar, evidence: norm.evidence };
  }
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
  // A blocking probe binds the claim: it stays required until the claim is green on it.
  const claim = typeof store.getClaim === 'function' ? store.getClaim(norm.claimId) : null;
  if (claim && !claim.requiredProbeIds.includes(probe.id)) store.putClaim({ ...claim, requiredProbeIds: [...claim.requiredProbeIds, probe.id] });
  return verdict;
}

// ---- Managed PID-stamped scratch root & physical resource reconciliation ----

function pathWithin(parent, target) {
  const rel = path.relative(parent, target);
  return Boolean(rel) && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

export function managedRuntimeBaseDir() {
  if (process.env.SELF_LOOP_RUNTIME_DIR) return path.resolve(process.env.SELF_LOOP_RUNTIME_DIR);
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'local';
  return path.join(os.tmpdir(), `self-loop-runtime-${uid}`);
}

function assertOwnedRuntimeBase(base) {
  const st = fs.lstatSync(base);
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (st.isSymbolicLink() || !st.isDirectory() || (myUid !== null && st.uid !== myUid)) {
    throw new Error('Unsafe shared runtime directory ownership: ' + base);
  }
  return st;
}

export function ensureSafeRuntimeBaseDir(base = managedRuntimeBaseDir()) {
  let exists = false;
  try {
    fs.lstatSync(base);
    exists = true;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (!exists) {
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  }
  let st = assertOwnedRuntimeBase(base);
  if ((st.mode & 0o077) !== 0) {
    fs.chmodSync(base, 0o700);
    st = assertOwnedRuntimeBase(base);
    if ((st.mode & 0o077) !== 0) {
      throw new Error('Unsafe shared runtime directory permissions: ' + base);
    }
  }
  return base;
}

let currentScratchRoot = null;
let scratchExitHookRegistered = false;

export function getManagedScratchRoot() {
  if (currentScratchRoot && fs.existsSync(currentScratchRoot)) return currentScratchRoot;
  let startTicks = null;
  try { startTicks = readLinuxProcessInfo(process.pid)?.start ?? null; } catch { startTicks = null; }
  const bootId = readLinuxBootId();
  const dir = path.join(ensureSafeRuntimeBaseDir(), `${process.pid}-${startTicks ?? 'na'}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ownerFile = path.join(dir, '.owner.json');
  if (!fs.existsSync(ownerFile)) {
    fs.writeFileSync(ownerFile, JSON.stringify({
      pid: process.pid,
      startTicks,
      bootId,
      cwd: process.cwd(),
      createdAt: new Date().toISOString(),
    }) + '\n', { mode: 0o600 });
  }
  currentScratchRoot = dir;
  if (!scratchExitHookRegistered) {
    scratchExitHookRegistered = true;
    process.once('exit', () => {
      if (!currentScratchRoot) return;
      try {
        fs.rmSync(currentScratchRoot, { recursive: true, force: true });
      } catch { /* best-effort */ }
    });
  }
  return dir;
}

export async function createManagedTempDir(prefix = 'warp-probe-') {
  return fs.promises.mkdtemp(path.join(getManagedScratchRoot(), prefix));
}

export function createManagedTempDirSync(prefix = 'warp-probe-') {
  return fs.mkdtempSync(path.join(getManagedScratchRoot(), prefix));
}

function dirSizeBytes(dir) {
  let total = 0;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    try {
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) total += dirSizeBytes(full);
      else total += fs.statSync(full).size;
    } catch { /* ignore disappearing files */ }
  }
  return total;
}

function pruneMissingManagedWorktrees(repoDir, managedRoot) {
  let pruned = 0;
  let commonGitDir;
  try {
    const rawCommon = execFileSync('git', ['-C', repoDir, 'rev-parse', '--git-common-dir'], {
      env: cleanGitEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!rawCommon) return 0;
    commonGitDir = path.resolve(repoDir, rawCommon);
  } catch {
    return 0;
  }
  const wtAdminDir = path.join(commonGitDir, 'worktrees');
  let entries;
  try { entries = fs.readdirSync(wtAdminDir, { withFileTypes: true }); } catch { return 0; }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const entryDir = path.join(wtAdminDir, ent.name);
    let locked = false;
    try {
      fs.lstatSync(path.join(entryDir, 'locked'));
      locked = true;
    } catch (err) {
      if (err?.code !== 'ENOENT') locked = true;
    }
    if (locked) continue;
    let wtGitFile;
    try { wtGitFile = fs.readFileSync(path.join(entryDir, 'gitdir'), 'utf8').trim(); } catch { continue; }
    if (!wtGitFile) continue;
    const wtRoot = path.dirname(path.resolve(entryDir, wtGitFile));
    if (!pathWithin(managedRoot, wtRoot)) continue;
    if (fs.existsSync(wtRoot)) continue;
    try {
      fs.rmSync(entryDir, { recursive: true, force: true });
      pruned++;
    } catch { /* best-effort */ }
  }
  return pruned;
}

export function reconcileWorkspaceResources(repoDir, stateDir = path.join(repoDir, DEFAULT_STATE_DIR_NAME), { reclaim = false } = {}) {
  const resolvedRepo = path.resolve(repoDir);
  const resolvedState = path.resolve(stateDir);
  const managedRoot = managedWorktreesDir(resolvedState);
  const managedWorktrees = [];
  const unmanagedWorktrees = [];
  const prunableWorktrees = [];
  let prunableManagedCount = 0;

  try {
    const raw = execFileSync('git', ['-C', resolvedRepo, 'worktree', 'list', '--porcelain'], {
      env: cleanGitEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const entries = parseWorktreePorcelain(raw);
    const mainPath = entries.length ? path.resolve(entries[0].path) : resolvedRepo;
    for (const entry of entries) {
      const wtPath = path.resolve(entry.path);
      if (wtPath === mainPath) continue;
      const isManaged = pathWithin(managedRoot, wtPath);
      if (entry.prunable) {
        prunableWorktrees.push(wtPath);
        if (isManaged) prunableManagedCount++;
        continue;
      }
      if (isManaged) managedWorktrees.push(wtPath);
      else unmanagedWorktrees.push(wtPath);
    }
  } catch { /* not a git repo or git unavailable */ }

  const prunedManagedRegistrations = reclaim ? pruneMissingManagedWorktrees(resolvedRepo, managedRoot) : 0;

  const shadowStateDirs = [];
  const activeSqlite = path.resolve(resolvedState, 'warp.sqlite');
  const dotWarp = path.resolve(resolvedRepo, DEFAULT_STATE_DIR_NAME);
  const scanShadow = (dir, depth) => {
    if (depth > 2) return;
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      if (!ent.isDirectory() && !ent.isFile()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isFile() && ent.name === 'warp.sqlite') {
        if (path.resolve(full) !== activeSqlite) shadowStateDirs.push(path.resolve(dir));
      } else if (ent.isDirectory() && ent.name !== 'worktrees') {
        scanShadow(full, depth + 1);
      }
    }
  };
  scanShadow(dotWarp, 0);
  let wtEnts = [];
  try { wtEnts = fs.readdirSync(managedRoot, { withFileTypes: true }); } catch { wtEnts = []; }
  for (const wt of wtEnts) {
    if (!wt.isDirectory()) continue;
    const wtWarp = path.join(managedRoot, wt.name, DEFAULT_STATE_DIR_NAME);
    const wtSqlite = path.join(wtWarp, 'warp.sqlite');
    try {
      if (fs.lstatSync(wtSqlite).isFile() && path.resolve(wtSqlite) !== activeSqlite) {
        shadowStateDirs.push(path.resolve(wtWarp));
      }
    } catch { /* absent */ }
  }

  const reclaimableScratchDirs = [];
  let reclaimedScratchDirs = 0;
  let reclaimedBytes = 0;
  let unsafeRuntimeBase = false;
  const runtimeBase = managedRuntimeBaseDir();
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  let safeRuntimeBase = null;
  try {
    const st = fs.lstatSync(runtimeBase);
    if (st.isSymbolicLink() || !st.isDirectory() || (myUid !== null && st.uid !== myUid) || (st.mode & 0o077) !== 0) {
      unsafeRuntimeBase = true;
    } else {
      safeRuntimeBase = runtimeBase;
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') unsafeRuntimeBase = true;
  }
  let allocEnts = [];
  if (safeRuntimeBase) {
    try { allocEnts = fs.readdirSync(safeRuntimeBase, { withFileTypes: true }); } catch { allocEnts = []; }
  }
  for (const ent of allocEnts) {
    const allocDir = path.join(safeRuntimeBase, ent.name);
    let childSt;
    try { childSt = fs.lstatSync(allocDir); } catch { continue; }
    if (childSt.isSymbolicLink() || !childSt.isDirectory() || (myUid !== null && childSt.uid !== myUid)) continue;
    let owner = null;
    try { owner = JSON.parse(fs.readFileSync(path.join(allocDir, '.owner.json'), 'utf8')); } catch { owner = null; }
    if (!owner || typeof owner !== 'object' || !isLinuxOwnerDead(owner.pid, owner.startTicks ?? null, owner.bootId ?? null)) continue;
    const ownerCwd = typeof owner.cwd === 'string' && owner.cwd.trim() ? path.resolve(owner.cwd) : null;
    const belongsToRepo = !ownerCwd || ownerCwd === resolvedRepo || pathWithin(resolvedRepo, ownerCwd) || pathWithin(resolvedState, ownerCwd);
    if (!reclaim && !belongsToRepo) continue;
    reclaimableScratchDirs.push(allocDir);
    if (reclaim) {
      const bytes = dirSizeBytes(allocDir);
      try {
        fs.rmSync(allocDir, { recursive: true, force: true });
        reclaimedScratchDirs++;
        reclaimedBytes += bytes;
      } catch { /* best-effort */ }
    }
  }

  return {
    managedWorktrees,
    unmanagedWorktrees,
    unmanagedWorktreeCount: unmanagedWorktrees.length,
    prunableWorktrees,
    prunableManagedCount,
    prunedManagedRegistrations,
    shadowStateDirs: [...new Set(shadowStateDirs)],
    shadowStateDirCount: new Set(shadowStateDirs).size,
    reclaimableScratchDirs,
    reclaimableScratchCount: reclaimableScratchDirs.length,
    reclaimedScratchDirs,
    reclaimedBytes,
    unsafeRuntimeBase,
  };
}
