import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const warpBin = path.resolve('bin/self-loop');

function warp(cwd, args) {
  return JSON.parse(execFileSync(warpBin, [...args, '--json'], { cwd, encoding: 'utf8' }));
}

test('Real-combat CLI workflow: init (.git/info/exclude), fix, matrix (MOOT + cluster), pack, subagent commit, challenge, admit (OCC + collateral sweep), and promote (--target dev)', () => {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-combat-'));
  try {
    execFileSync('git', ['init', '-b', 'dev'], { cwd: proj });
    fs.writeFileSync(path.join(proj, 'auth.mjs'), 'export const checkToken = (t) => { throw new Error("AUTH_CRASH"); };\n', 'utf8');
    fs.writeFileSync(path.join(proj, 'ok.mjs'), 'export const healthy = () => 42;\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: proj });
    execFileSync('git', ['-c', 'user.name=Dev', '-c', 'user.email=d@local', 'commit', '-m', 'initial dev'], { cwd: proj });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: proj, encoding: 'utf8' }).trim();

    // 1. warp init must keep git status 100% clean via .git/info/exclude!
    const initRes = warp(proj, ['init']);
    assert.equal(initRes.ok, true);
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: proj, encoding: 'utf8' }).trim(), '');

    // 2. Register 1 already-fixed bug + 2 symptoms of the same AUTH_CRASH root cause (1 with a holdout probe!)
    warp(proj, ['fix', '--id', 'BUG-OK', '--title', 'Already green', '--probe', 'node -e "import(\'./ok.mjs\').then(m => process.exit(m.healthy()===42?0:1))"', '--scope', 'ok.mjs']);
    warp(proj, [
      'fix', '--id', 'BUG-AUTH-1', '--title', 'Login token crash',
      '--probe', "node -e \"import('./auth.mjs').then(m => process.exit(m.checkToken('abc')===true?0:1))\"",
      '--holdout-probe', "node -e \"import('./auth.mjs').then(m => process.exit(m.checkToken('')===false?0:1))\"",
      '--scope', 'auth.mjs',
    ]);
    warp(proj, [
      'fix', '--id', 'BUG-AUTH-2', '--title', 'Refresh token crash',
      '--probe', "node -e \"import('./auth.mjs').then(m => process.exit(m.checkToken('xyz')===true?0:1))\"",
      '--scope', 'auth.mjs',
    ]);

    // 3. warp matrix auto-MOOTs BUG-OK and clusters BUG-AUTH-1 + BUG-AUTH-2 into 1 root cause!
    const mat = warp(proj, ['matrix']);
    assert.deepEqual(mat.alreadySatisfiedClaimIds, ['BUG-OK']);
    assert.equal(mat.clusters.length, 1);
    assert.equal(mat.clusters[0].claimIds.length, 2);

    // 4. warp pack hides the holdout probe from builder!
    const pack = warp(proj, ['pack', '--claim', 'BUG-AUTH-1', '--role', 'builder']);
    assert.equal(pack.dynamicTask.includes('P-BUG-AUTH-1-holdout'), false);
    assert.equal(pack.visibleProbes.some((p) => p.holdout), false);

    // 5. Simulate subagent fixing auth.mjs in a detached worktree commit
    const wtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-sub-wt-'));
    execFileSync('git', ['worktree', 'add', '--detach', wtDir, baseSha], { cwd: proj });
    fs.writeFileSync(path.join(wtDir, 'auth.mjs'), 'export const checkToken = (t) => Boolean(t && t.length > 0);\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: wtDir });
    execFileSync('git', ['-c', 'user.name=Sub', '-c', 'user.email=s@local', 'commit', '-m', 'fix auth token check'], { cwd: wtDir });
    const fixSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wtDir, encoding: 'utf8' }).trim();
    execFileSync('git', ['worktree', 'remove', '--force', wtDir], { cwd: proj });

    // 6. Prose-only nitpick challenge is downgraded to NOTE
    const chal = warp(proj, ['challenge', '--claim', 'BUG-AUTH-1', '--commit', fixSha, '--notes', 'Use strict typeof string check']);
    assert.equal(chal.disposition, 'NOTE');

    // 7. warp admit admits BUG-AUTH-1 AND sweeps collateral BUG-AUTH-2 automatically!
    const adm = warp(proj, ['admit', '--claim', 'BUG-AUTH-1', '--commit', fixSha, '--tokens', '1500', '--cache-tokens', '1100']);
    assert.equal(adm.admitted, true);
    assert.deepEqual(adm.collateralSaved, ['BUG-AUTH-2']);

    // 8. warp promote advances Verified Head AND updates checked-out `dev` branch!
    const prom = warp(proj, ['promote', '--target', 'dev']);
    assert.ok(prom.advancedTo);
    const devHead = execFileSync('git', ['rev-parse', 'dev'], { cwd: proj, encoding: 'utf8' }).trim();
    assert.equal(devHead, prom.advancedTo);

    const status = warp(proj, ['status']);
    assert.equal(status.verifiedCount, 2);
    assert.equal(status.mootCount, 1);
    assert.equal(status.duplicateWorkSavedCount, 1);
    assert.equal(status.nitpickNotesIgnored, 1);
  } finally {
    fs.rmSync(proj, { recursive: true, force: true });
  }
});
