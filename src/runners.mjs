import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { cleanGitEnv, collectCommitChangedPaths, formatClaimCommitMessage, isTestFilePath, parseWorktreePorcelain, sha256 } from './schema.mjs';
import { SELFCHECK_MANIFEST_FILENAME } from './pack.mjs';

export { formatClaimCommitMessage, validateCommitShape } from './schema.mjs';

export function gitSha(repoDir, ref = 'HEAD') {
  return git(repoDir, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']);
}
export function updateGitRef(repoDir, refName, sha) {
  if (sha) try { git(repoDir, ['update-ref', refName, sha]); } catch { /* a repository without refs */ }
}
export function gitRaw(cwd, args, env) {
  return execFileSync('git', args, { cwd, env: cleanGitEnv(env), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 512 * 1024 * 1024 });
}

function git(cwd, args) {
  return gitRaw(cwd, args).trim();
}

/** The write set of a change: `schema.collectCommitChangedPaths`, which here always has both of its commits. */
export function collectChangedFiles(repoDir, baseCommit, headCommit) {
  if ([baseCommit, headCommit].some((ref) => !ref || String(ref).startsWith('-'))) throw new RangeError('collectChangedFiles requires two commits');
  return collectCommitChangedPaths(repoDir, baseCommit, headCommit);
}

export function inspectCommitDiff(repoDir, baseCommit, headCommit) {
  const fullBase = git(repoDir, ['rev-parse', `${baseCommit}^{commit}`]);
  const fullHead = git(repoDir, ['rev-parse', `${headCommit}^{commit}`]);
  const rawDiff = git(repoDir, ['diff', '--no-renames', fullBase, fullHead]);
  // The write set is the tree comparison; the porcelain diff only counts lines, in records of the
  // one shape "added<TAB>deleted<TAB>path<NUL>".
  const writes = collectChangedFiles(repoDir, fullBase, fullHead);
  const numstat = gitRaw(repoDir, ['diff', '--numstat', '-z', '--no-renames', fullBase, fullHead]);
  let diffLinesAdded = 0;
  let diffLinesDeleted = 0;
  for (const row of numstat.split('\0')) {
    const first = row.indexOf('\t');
    const second = row.indexOf('\t', first + 1);
    if (first < 0 || second < 0) continue;
    const added = row.slice(0, first);
    const deleted = row.slice(first + 1, second);
    if (added !== '-') diffLinesAdded += Number(added) || 0;
    if (deleted !== '-') diffLinesDeleted += Number(deleted) || 0;
  }
  return {
    changed: fullHead !== fullBase && writes.length > 0,
    baseCommit: fullBase,
    headCommit: fullHead,
    diffSha256: sha256(rawDiff),
    writes,
    diffLinesAdded,
    diffLinesDeleted,
  };
}

export function snapshotWorktree(repoDir, tmp, excluded, base, message) {
  const indexEnv = { GIT_INDEX_FILE: path.join(tmp, 'index') };
  const run = args => gitRaw(repoDir, args, indexEnv);
  const parent = base ?? gitSha(repoDir);
  run(['read-tree', 'HEAD']);
  const excludes = [...new Set(excluded.map(file => path.relative(repoDir, file)))]
    .filter(rel => rel && !rel.startsWith('..' + path.sep) && rel !== '..')
    .filter(rel => spawnSync('git', ['check-ignore', '-q', '--', rel], { cwd: repoDir, env: cleanGitEnv(indexEnv) }).status !== 0);
  run(['add', '-A', '--', '.', ...excludes.map(rel => ':(exclude,literal)' + rel)]);
  if (base && excludes.length) run(['update-index', '--force-remove', '--', ...excludes]);
  const tree = run(['write-tree']).trim();
  if (base && tree === git(repoDir, ['rev-parse', parent + '^{tree}'])) return parent;
  return run(['-c', 'user.name=Self-Loop Kernel', '-c', 'user.email=self-loop@local',
    'commit-tree', tree, '-p', parent, '-m', message ? message(run) : 'Self-check snapshot']).trim();
}

export function createWorktreePool(repoDir, workRoot) {
  fs.mkdirSync(workRoot, { recursive: true });

  function acquire(slotId, baseSha) {
    const safeId = String(slotId).replace(/[^a-zA-Z0-9._-]/g, '_');
    const wtDir = path.join(workRoot, `${safeId}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    git(repoDir, ['worktree', 'add', '--detach', wtDir, baseSha]);
    return { slotId, wtDir, baseSha };
  }

  // The Kernel, not the builder, writes the commit: dirty edits and any builder commits are squashed
  // into one commit on the base with a structured message.
  function extractDiff(wt, commitMessage = 'self-loop: candidate patch') {
    // Snapshot without resetting HEAD, staging edits, or removing the manifest in a rejected builder.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'builder-index-'));
    try {
      const excluded = git(wt.wtDir, ['ls-tree', '--name-only', wt.baseSha, '--', SELFCHECK_MANIFEST_FILENAME])
        ? [] : [path.join(wt.wtDir, SELFCHECK_MANIFEST_FILENAME)];
      const head = snapshotWorktree(wt.wtDir, dir, excluded, wt.baseSha, run => {
        const names = (...extra) => run(['diff', '--cached', '--no-renames', '--name-only', '-z', ...extra, wt.baseSha]).split('\0').filter(Boolean);
        const stats = { testAdded: 0, testDeleted: 0, srcAdded: 0, srcDeleted: 0 };
        for (const row of run(['diff', '--cached', '--no-renames', '--numstat', '-z', wt.baseSha]).split('\0')) {
          const [added, deleted, file] = row.split('\t');
          if (!file) continue;
          const kind = isTestFilePath(file) ? 'test' : 'src';
          stats[kind + 'Added'] += Number(added) || 0;
          stats[kind + 'Deleted'] += Number(deleted) || 0;
        }
        const raw = typeof commitMessage === 'string' ? commitMessage : '';
        const claim = (commitMessage && typeof commitMessage === 'object' ? commitMessage.claim : null) ?? wt.claim ?? null;
        // A procedural message such as `warp(<id>): direct` still names the claim it was made for.
        const subject = raw.split('\n')[0];
        const label = /^(?:warp|wip|self-loop)\b(?:\(([^)\s]+)\))?:?\s*/i.exec(subject);
        const named = { id: label?.[1], title: subject.slice(label?.[0].length ?? 0) };
        return !claim && raw.includes('\n\nChanged:') ? raw
          : formatClaimCommitMessage({ claim: claim ?? named, writes: names(), deleted: names('--diff-filter=D'), ...stats });
      });
      return inspectCommitDiff(wt.wtDir, wt.baseSha, head);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  function release(wt) {
    if (!wt || !wt.wtDir) return;
    const poolDir = path.resolve(workRoot);
    const resolvedWt = path.resolve(wt.wtDir);
    if (!resolvedWt.startsWith(poolDir + path.sep)) return;
    try {
      git(repoDir, ['worktree', 'remove', '--force', resolvedWt]);
    } catch {
      let registered = false;
      try {
        const list = git(repoDir, ['worktree', 'list', '--porcelain']);
        registered = parseWorktreePorcelain(list)
          .some((entry) => path.resolve(entry.path) === resolvedWt);
      } catch {
        // If we cannot confirm registration status, avoid blindly deleting a potentially active worktree.
        return;
      }
      if (!registered) fs.rmSync(resolvedWt, { recursive: true, force: true });
    }
  }

  return { acquire, extractDiff, release };
}
