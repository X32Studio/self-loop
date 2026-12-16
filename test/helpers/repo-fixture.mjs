import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanGitEnv } from '../../src/schema.mjs';

/** A private main branch with a committed baseline, even for an empty fixture. */
export function createTempGitRepoFixture(t, initialFiles = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-repo-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(repoDir);
  const git = (...args) => execFileSync('git', args, {
    cwd: repoDir, encoding: 'utf8', env: cleanGitEnv(), stdio: 'pipe',
  }).trim();
  const write = (file, data) => {
    const target = path.join(repoDir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  };
  const commit = (message, updates = {}) => {
    for (const [file, data] of Object.entries(updates)) write(file, data);
    git('add', '-A');
    git('commit', '--allow-empty', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Self-Loop Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  const baseSha = commit('base', initialFiles);
  return { root, repoDir, git, write, commit, baseSha };
}
