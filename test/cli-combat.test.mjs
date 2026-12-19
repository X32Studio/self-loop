import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createTempGitRepoFixture } from './helpers/repo-fixture.mjs';
import { openStore } from '../src/store.mjs';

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

// The gates below run the CLI in a private repo whose HOME has no owner trust root (an unenrolled repo).
function gateRepo(t, files) {
  const fx = createTempGitRepoFixture(t, files);
  const stateDir = path.join(fx.repoDir, '.warp');
  const run = (args, expect = 0) => {
    const r = spawnSync(warpBin, [...args, '--repo', fx.repoDir], { cwd: fx.repoDir, encoding: 'utf8', env: { ...process.env, HOME: fx.root } });
    assert.equal(r.status, expect, `${args.join(' ')}\n${r.stdout}${r.stderr}`);
    return { ...r, json: args.includes('--json') ? JSON.parse(r.stdout) : null };
  };
  // A builder commit on the candidate head, made off the lead's checked-out branch.
  const side = (name, updates, removes = []) => {
    fx.git('checkout', '-q', '-b', name, fx.git('rev-parse', 'refs/warp/candidate'));
    for (const f of removes) fx.git('rm', '-q', f);
    const sha = fx.commit(name, updates);
    fx.git('checkout', '-q', 'main');
    return sha;
  };
  const inStore = (fn) => {
    const s = openStore(stateDir);
    try { return fn(s); } finally { s.close(); }
  };
  run(['init']);
  fx.git('update-ref', 'refs/warp/candidate', fx.baseSha);
  return { ...fx, stateDir, run, side, inStore };
}

test('retire owes file deletions: new claims are refused until a claim executes it; procedural titles and unverified words are refused', (t) => {
  const { run, side, inStore, root, stateDir } = gateRepo(t, { 'legacy.mjs': 'export const legacy = () => 1;\n', 'lib/old/a.mjs': 'export const a = 2;\n', 'keep.mjs': 'export const keep = 3;\n' });
  run(['fix', '--id', 'OLD-1', '--title', 'Legacy path answers', '--probe', 'true']);
  for (const title of ['wave 3 cleanup', 'v38-gates', 'S5-T4 split', 'Track 2', 'clean-up']) {
    assert.equal(run(['fix', '--id', 'CLEAN-UP', '--title', title, '--probe', 'true', '--json'], 1).json.reason, 'procedural-title', title);
  }
  const rec = run(['retire', '--id', 'R-1', '--claims', 'OLD-*', '--files', 'legacy.mjs,lib/old,nothing/*.mjs', '--text', 'the legacy path is gone', '--json']).json;
  assert.deepEqual([rec.claimIds, rec.files, rec.unsealed, rec.text], [['OLD-1'], ['legacy.mjs', 'lib/old/a.mjs'], true, 'the legacy path is gone']);
  assert.equal(inStore((s) => s.getClaim('OLD-1').state), 'RETIRED');

  const locked = run(['fix', '--id', 'NEW', '--title', 'New behavior answers', '--probe', 'true', '--json'], 1).json;
  assert.deepEqual([locked.reason, locked.pendingFiles], ['unexecuted-retirement', ['legacy.mjs', 'lib/old/a.mjs']]);
  assert.match(run(['claim', 'add', '--id', 'NEW', '--probes', 'P-OLD-1'], 1).stderr, /unexecuted-retirement/);
  fs.writeFileSync(path.join(root, 'plan.json'), JSON.stringify({ claims: [{ id: 'NEW', title: 'New behavior answers', probe: 'true' }] }));
  assert.equal(run(['wave', '--file', path.join(root, 'plan.json'), '--json'], 1).json.reason, 'unexecuted-retirement');
  assert.equal(inStore((s) => s.getClaim('NEW')), null);

  // The claim that executes it registers; once its deletion is the candidate, the lock lifts.
  run(['fix', '--id', 'DROP-LEGACY', '--title', 'Legacy modules are deleted', '--probe', 'test ! -e legacy.mjs && test ! -e lib/old/a.mjs',
    '--retire', 'legacy.mjs,lib/old/a.mjs', '--scope', 'legacy.mjs,lib/old']);
  assert.equal(run(['admit', '--claim', 'DROP-LEGACY', '--commit', side('drop', {}, ['legacy.mjs', 'lib/old/a.mjs']), '--json']).json.admitted, true);
  run(['fix', '--id', 'NEW', '--title', 'New behavior answers', '--probe', 'true']);

  // An enforced repo takes a retirement only on an owner word found in the ledger.
  const cfgPath = path.join(stateDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgPath, 'utf8')), intent: { gate: 'enforce' } }));
  assert.equal(run(['retire', '--id', 'R-2', '--claims', 'NEW', '--word', 'OW-404', '--json'], 1).json.error, 'unverified-retire-word');
  assert.equal(inStore((s) => s.getClaim('NEW').state), 'OPEN');
});

test('ratchet probes hold against the parent at admit and the watermark at promote; bound probes are append-only until superseded', (t) => {
  const { run, side, inStore, git } = gateRepo(t, { 'n.txt': '10\n', 'app.mjs': 'export const n = 10;\n' });
  const measure = 'node -e "console.log(require(\'fs\').readFileSync(\'n.txt\',\'utf8\').trim())"';
  assert.equal(run(['fix', '--id', 'LOOSE', '--title', 'Counter may grow', '--probe', measure, '--ratchet', '--allow-oracle-update', '--json'], 1).json.reason, 'unverified-oracle-update');
  run(['fix', '--id', 'SHRINK', '--title', 'Counter shrinks', '--probe', measure, '--ratchet', '--ratchet-target', '0']);
  assert.deepEqual(inStore((s) => s.getProbe('P-SHRINK').ratchet), { direction: 'down', target: 0 });

  assert.equal(run(['admit', '--claim', 'SHRINK', '--commit', side('grow', { 'n.txt': '12\n' }), '--json'], 1).json.reason, 'ratchet-regressed');
  assert.equal(run(['admit', '--claim', 'SHRINK', '--commit', side('shrink', { 'n.txt': '7\n' }), '--json']).json.admitted, true);

  // PROVEN binds the oracle: rewriting it in place is refused, superseding it is not.
  assert.match(run(['probe', 'add', '--id', 'P-SHRINK', '--cmd', 'true'], 1).stderr, /probe-immutable/);
  const prom = run(['promote', '--json']).json;
  assert.ok(prom.advancedTo);
  assert.equal(inStore((s) => s.getProbeWatermark('P-SHRINK')), 7);
  assert.equal(run(['probe', 'add', '--id', 'P-SHRINK', '--cmd', 'true', '--json'], 1).json.reason, 'probe-immutable');

  // A change green on its own probes that pushes the counter back up is not promoted.
  run(['fix', '--id', 'OTHER', '--title', 'Other file exists', '--probe', 'test -f other.txt']);
  assert.equal(run(['admit', '--claim', 'OTHER', '--commit', side('other', { 'other.txt': 'x\n', 'n.txt': '9\n' }), '--json']).json.admitted, true);
  const refused = run(['promote', '--json'], 1).json;
  assert.deepEqual([refused.reason, refused.probeId, refused.bound, refused.value], ['ratchet-regressed', 'P-SHRINK', 7, 9]);
  assert.equal(git('rev-parse', 'refs/warp/verified'), prom.advancedTo);

  const sup = run(['probe', 'add', '--id', 'P-SHRINK-2', '--cmd', measure, '--ratchet', '--supersedes', 'P-SHRINK', '--json']).json;
  assert.equal(sup.supersedes, 'P-SHRINK');
  assert.equal(inStore((s) => s.getProbe('P-SHRINK').tier), 'demoted');
});

test('a dispatched worktree lands as one structured commit; promote --require-review wants a cross-vendor challenge and prints the test:src ratio', (t) => {
  const { run, git, inStore } = gateRepo(t, { 'calc.mjs': 'export const add = (a, b) => a - b;\n', 'calc.test.mjs': 'import "./calc.mjs";\n' });
  run(['fix', '--id', 'ADD', '--title', 'add sums two numbers', '--probe', 'node -e "import(\'./calc.mjs\').then(m => process.exit(m.add(2, 3) === 5 ? 0 : 1))"', '--scope', 'calc.mjs']);
  const { worktree } = run(['dispatch', '--claim', 'ADD', '--json']).json;
  fs.writeFileSync(path.join(worktree, 'calc.mjs'), 'export const add = (a, b) => a + b;\n');
  const adm = run(['admit', '--claim', 'ADD', '--json']).json;
  assert.equal(adm.admitted, true);
  const head = inStore((s) => s.getChange(adm.changeId).headCommit);
  assert.match(git('log', '-1', '--format=%an%n%B', head), /^Self-Loop Kernel\nadd sums two numbers \[ADD\]\n\nChanged: 1 file\(s\) \(calc\.mjs\)\nDeleted: none\n/);

  const unreviewed = run(['promote', '--require-review', '--json'], 1).json;
  assert.deepEqual([unreviewed.reason, unreviewed.unreviewed.map((u) => u.claimId)], ['missing-independent-review', ['ADD']]);
  // A review is a runnable probe on the change's own commit, from a vendor other than its builder.
  const review = (vendor, a) => run(['challenge', '--claim', 'ADD', '--commit', head, '--vendor', vendor, '--cmd', `node -e "import('./calc.mjs').then(m => process.exit(m.add(${a}, 1) === ${a} + 1 ? 0 : 1))"`]);
  review('subagent', 1);
  assert.equal(run(['promote', '--require-review', '--json'], 1).json.reason, 'missing-independent-review');
  review('codex', -4);
  const [status, ratio] = run(['promote', '--require-review']).stdout.split('\n');
  assert.match(status, /^PROMOTED [0-9a-f]{40}$/);
  assert.match(ratio, /^ {2}TEST:SRC RATIO: 1:1 \(1x\)$/);
});
