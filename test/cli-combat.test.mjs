import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createTempGitRepoFixture } from './helpers/repo-fixture.mjs';
import { openStore } from '../src/store.mjs';

const warpBin = path.resolve('bin/self-loop');

function warp(cwd, args) {
  return JSON.parse(execFileSync(warpBin, [...args, '--json'], { cwd, encoding: 'utf8' }));
}

const noProc = process.platform !== 'linux' || !fs.existsSync('/proc/self/environ');

test('task sweep stops detached services on both success and failure, excluding concurrent work', { skip: noProc }, t => {
  const { repoDir, write } = createTempGitRepoFixture(t);
  write('leak.cjs', `
    const { spawn, execFileSync } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore', detached: true });
    child.unref();
    const peers = JSON.parse(execFileSync(process.env.TEST_BIN, ['sweep', '--json']));
    require('node:fs').writeFileSync('child.json', JSON.stringify({ pid: child.pid, peers }));
    console.log('ready');
    process.exitCode = Number(process.argv[2]);
  `);
  for (const code of [0, 1]) {
    const run = spawnSync(warpBin, ['watch', '--json', '--max-gap-ms', '5000', '--min-events', '1', '--', 'node', 'leak.cjs', String(code)],
      { cwd: repoDir, encoding: 'utf8', env: { ...process.env, TEST_BIN: warpBin } });
    assert.equal(run.status, code, run.stderr);
    assert.equal(JSON.parse(run.stdout).exitCode, code);
    const { pid, peers } = JSON.parse(fs.readFileSync(path.join(repoDir, 'child.json')));
    assert.deepEqual(peers.candidates, [], 'a concurrent sweep preserves the live owner');
    assert.ok(run.stderr.includes('[sweep after] signaled=' + pid), run.stderr);
    assert.equal(fs.existsSync(`/proc/${pid}/exe`), false);
  }
});

test('task sweep previews abandoned tasks, preserves foreign and unmarked services, and reports survivors', { skip: noProc }, async t => {
  const { repoDir, write } = createTempGitRepoFixture(t);
  const other = createTempGitRepoFixture(t).repoDir;
  write('save.cjs', "require('node:fs').writeFileSync('owner', process.env.SELF_LOOP_TASK); console.log('ready')");
  execFileSync(warpBin, ['watch', '--max-gap-ms', '5000', '--min-events', '1', '--', 'node', 'save.cjs'], { cwd: repoDir });
  const marker = fs.readFileSync(path.join(repoDir, 'owner'), 'utf8');
  // The caller's shell can itself lead a detached session, even with an inherited stale marker.
  for (const tag of [undefined, marker]) {
    const caller = spawnSync('sh', ['-c', `sh -c '"$TEST_BIN" sweep --json; exit'; exit`], {
      cwd: repoDir, detached: true, encoding: 'utf8', env: { ...process.env, TEST_BIN: warpBin, SELF_LOOP_TASK: tag },
    });
    assert.equal(caller.status, 0, caller.stderr);
    const report = JSON.parse(caller.stdout);
    assert.equal(report.supported, true);
    assert.deepEqual([report.reportOnly, report.candidates, report.signaled], [[], [], []]);
  }
  const launch = async (cwd, task, stubborn = false) => {
    const service = spawn(process.execPath, ['-e', (stubborn ? "process.on('SIGTERM', () => {});" : '') + "console.log('ready'); setTimeout(() => {}, 15000)"],
      { cwd, detached: true, env: { ...process.env, SELF_LOOP_TASK: task } });
    t.after(() => service.kill('SIGKILL'));
    await once(service.stdout, 'data');
    return service.pid;
  };
  const deleted = path.join(repoDir, 'old');
  fs.mkdirSync(deleted);
  const unknown = await launch(deleted, undefined);
  fs.rmdirSync(deleted);
  const detached = await launch(repoDir, undefined);
  const observed = warp(repoDir, ['sweep']);
  assert.ok(observed.reportOnly.some(r => r.pid === detached && r.reason === 'detached-session'));
  assert.deepEqual(observed.signaled, []);
  assert.deepEqual(warp(other, ['sweep']).reportOnly, []);
  const pid = await launch(repoDir, marker);
  const preview = warp(repoDir, ['sweep', '--dry-run']);
  assert.deepEqual(preview.candidates, [pid]);
  assert.deepEqual(preview.signaled, []);
  assert.ok(preview.reportOnly.some(r => r.pid === unknown && r.reason === 'deleted-cwd'));
  assert.deepEqual(warp(other, ['sweep']).candidates, []);
  assert.deepEqual(warp(repoDir, ['sweep', '--dry-run']).candidates, [pid]);
  const init = spawnSync(warpBin, ['init', '--json'], { cwd: repoDir, encoding: 'utf8' });
  assert.equal(JSON.parse(init.stdout).ok, true);
  assert.ok(init.stderr.includes('[sweep before] signaled=' + pid), init.stderr);
  assert.deepEqual(warp(repoDir, ['sweep']).candidates, [], 'idempotent');
  assert.equal(fs.existsSync(`/proc/${pid}/exe`), false);
  const survivor = await launch(repoDir, marker, true);
  const result = spawnSync(warpBin, ['sweep', '--json'], { cwd: repoDir, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout).survivors, [survivor]);
  assert.ok(fs.existsSync(`/proc/${unknown}/exe`));
  assert.ok(fs.existsSync(`/proc/${detached}/exe`));
});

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

// Two modules moved out from under one caller: a retirement also writes every direct caller of what it retires.
const coneFiles = {
  'src/a.mjs': 'export const a = 1;\n', 'src/b.mjs': 'export const b = 2;\n', 'src/ui.mjs': 'export const ui = 3;\n', 'src/c.mjs': 'export const c = 4;\n',
  'src/app.mjs': "import { a } from './a.mjs';\nimport { b } from './b.mjs';\nexport const app = a + b;\n",
};

test('wave refuses same-level claims whose write cones meet (shared write scope or a common caller of retired modules) until "after" serializes them', (t) => {
  const { run, inStore, root } = gateRepo(t, coneFiles);
  const wave = (claims, extra = [], expect = 0) => {
    fs.writeFileSync(path.join(root, 'plan.json'), JSON.stringify({ claims: claims.map((c) => ({ probe: 'true', ...c })) }));
    return run(['wave', '--file', path.join(root, 'plan.json'), ...extra, '--json'], expect).json;
  };
  const ui = [{ id: 'UI-1', title: 'Header renders', writeScope: ['src/ui.mjs'] }, { id: 'UI-2', title: 'Footer renders', writeScope: ['src/ui.mjs', 'src/c.mjs'] }];
  const shared = wave(ui, [], 1);
  assert.deepEqual([shared.ok, shared.reason, shared.collisions], [false, 'wave-write-collision', [{ claimA: 'UI-1', claimB: 'UI-2', sharedPaths: ['src/ui.mjs'] }]]);
  const moves = [{ id: 'MOVE-A', title: 'Module a is gone', retire: ['src/a.mjs#a'], scope: ['src/a.mjs'] }, { id: 'MOVE-B', title: 'Module b is gone', retire: ['src/b.mjs:b'] }];
  const cone = wave(moves, [], 1);
  assert.deepEqual([cone.reason, cone.collisions], ['wave-write-collision', [{ claimA: 'MOVE-A', claimB: 'MOVE-B', sharedPaths: ['src/app.mjs'] }]]);
  const subs = wave([{ id: 'SUB-A', title: 'Module a shrinks', subtract: true, scope: ['src/a.mjs'] }, { id: 'SUB-B', title: 'Module b shrinks', subtract: true, scope: ['src/b.mjs'] }], [], 1);
  assert.deepEqual([subs.reason, subs.collisions], ['wave-write-collision', [{ claimA: 'SUB-A', claimB: 'SUB-B', sharedPaths: ['src/app.mjs'] }]]);
  assert.match(run(['wave', '--file', path.join(root, 'plan.json')], 1).stderr, /^WAVE REFUSED \(wave-write-collision\): SUB-A x SUB-B on src\/app\.mjs: add "after"/);
  const star = wave([{ id: 'ALL', title: 'Everything is linted', writeScope: ['*'] }, { id: 'FREE', title: 'Free claim answers' }], [], 1);
  assert.deepEqual(star.collisions.map((c) => c.sharedPaths), [['*']]);
  assert.equal(inStore((s) => s.listClaims().length), 0, 'a refused wave registers nothing');

  const forced = wave([{ id: 'OV-1', title: 'Overlap one answers', writeScope: ['src/c.mjs'] }, { id: 'OV-2', title: 'Overlap two answers', writeScope: ['src/c.mjs'] }], ['--allow-overlap']);
  assert.deepEqual([forced.levels, forced.maxParallelWidth], [[['OV-1', 'OV-2']], 1]);
  // Claims with no declared write scope do not block each other; "after" puts colliding claims on separate levels.
  const ok = wave([...ui.map((c, i) => (i ? { ...c, after: 'UI-1' } : c)), moves[0], { ...moves[1], after: 'MOVE-A' }, { id: 'FREE', title: 'Free claim answers' }, { id: 'FREE-2', title: 'Other free claim answers' }], ['--allow-overlap']);
  assert.deepEqual([ok.levels, ok.maxParallelWidth], [[['UI-1', 'MOVE-A', 'FREE', 'FREE-2'], ['UI-2', 'MOVE-B']], 5]);
});

test('dispatch refuses a builder whose write cone meets one in flight (write-collision) and one past --max-concurrency (concurrency-cap); disjoint builders run in parallel', (t) => {
  const { run } = gateRepo(t, coneFiles);
  const fix = (id, title, ...flags) => run(['fix', '--id', id, '--title', title, '--probe', 'true', ...flags]);
  fix('UI-1', 'Header renders', '--scope', 'src/ui.mjs');
  fix('UI-2', 'Footer renders', '--scope', 'src/ui.mjs');
  fix('MOVE-A', 'Module a is gone', '--retire', 'src/a.mjs#a', '--scope', 'src/a.mjs');
  fix('MOVE-B', 'Module b is gone', '--retire', 'src/b.mjs:b');
  fix('C-1', 'Module c answers', '--scope', 'src/c.mjs');
  fix('ALL', 'Everything is linted', '--write-scope', '*');
  fix('FREE', 'Free claim answers');
  const dispatch = (id, expect = 0, ...extra) => run(['dispatch', '--claim', id, ...extra, '--json'], expect).json;

  assert.equal(dispatch('UI-1').claimId, 'UI-1');
  const scope = dispatch('UI-2', 1);
  assert.deepEqual([scope.dispatched, scope.reason, scope.collisions], [false, 'write-collision', [{ claimA: 'UI-1', claimB: 'UI-2', sharedPaths: ['src/ui.mjs'] }]]);
  assert.equal(dispatch('MOVE-A').claimId, 'MOVE-A', 'disjoint from UI-1');
  const cone = dispatch('MOVE-B', 1);
  assert.deepEqual([cone.reason, cone.collisions], ['write-collision', [{ claimA: 'MOVE-A', claimB: 'MOVE-B', sharedPaths: ['src/app.mjs'] }]]);
  assert.match(run(['dispatch', '--claim', 'MOVE-B'], 1).stdout, /^DISPATCH REFUSED \(write-collision\): MOVE-B shares a write cone/);
  assert.deepEqual(dispatch('ALL', 1).collisions.map((c) => [c.claimA, c.sharedPaths]), [['MOVE-A', ['*']], ['UI-1', ['*']]]);

  const capped = dispatch('C-1', 1, '--max-concurrency', '2');
  assert.deepEqual([capped.dispatched, capped.reason, capped.activeClaimIds, capped.maxInFlight], [false, 'concurrency-cap', ['MOVE-A', 'UI-1'], 2]);
  assert.match(run(['dispatch', '--claim', 'C-1', '--max-concurrency', '2'], 1).stdout, /^DISPATCH REFUSED \(concurrency-cap\): 2 builder\(s\) already in flight/);
  assert.equal(dispatch('UI-1', 0, '--reset', '--max-concurrency', '2').claimId, 'UI-1', 'a re-dispatch does not count itself');
  assert.equal(dispatch('C-1').claimId, 'C-1');
  assert.equal(dispatch('FREE').claimId, 'FREE', 'a claim with no declared scope collides with nothing');
  assert.equal(dispatch('UI-2', 0, '--allow-overlap').claimId, 'UI-2');
  assert.equal(dispatch('MOVE-B', 0, '--role', 'prober').role, 'prober', 'a prober writes nothing');
});

test('check --context flags dead script paths, conflicting <500 lines rules and shadow shared-brief.md; check --json always reports domains and strict ratchets deep-import growth', (t) => {
  const domains = {
    domains: {
      billing: { home: 'src/billing/', entry: ['index.mjs'] },
      users: { home: 'src/users/', entry: ['api.mjs'] },
    },
    adapters: ['src/cli.mjs'],
  };
  const { run, write, baseSha } = gateRepo(t, {
    'AGENTS.md': '# Agents\nFollow token-mass and domain cohesion.\n',
    'domains.json': JSON.stringify(domains, null, 2) + '\n',
    'src/billing/index.mjs': "export { charge } from './internal.mjs';\n",
    'src/billing/internal.mjs': 'export const charge = (n) => n * 2;\n',
    'src/users/api.mjs': "import { charge } from '../billing/index.mjs';\nexport const bill = (n) => charge(n);\n",
    'src/cli.mjs': "import { bill } from './users/api.mjs';\nexport const main = () => bill(1);\n",
  });

  const clean = run(['check', '--context', '--json']).json;
  assert.equal(clean.ok, true);
  assert.deepEqual(clean.context, { ok: true, issues: [], scannedFiles: ['AGENTS.md'] });
  assert.deepEqual(clean.domains, {
    configured: true, deepImports: 0, deepImportEdges: [], unownedFiles: 0, homonyms: 0, unresolvedSpecifiers: 0,
  });

  // Inject dead path, conflicting <500 lines rule, and shadow shared-brief.md.
  write('CLAUDE.md', 'Run /home/nobody-here/bin/dead-script.sh first.\nKeep every file < 500 lines.\n');
  write('shared-brief.md', 'ad-hoc shadow brief\n');
  const dirty = run(['check', '--context', '--json'], 1).json;
  assert.equal(dirty.ok, false);
  assert.equal(dirty.context.ok, false);
  assert.deepEqual(dirty.context.issues.map((i) => [i.kind, i.file]), [
    ['dead-path', 'CLAUDE.md'],
    ['conflicting-rules', 'CLAUDE.md'],
    ['shadow-brief', 'shared-brief.md'],
  ]);
  const textOut = run(['check', '--context'], 1).stdout;
  assert.match(textOut, /WARP CHECK FAILED:/);
  assert.match(textOut, /dead-script\.sh/);
  assert.match(textOut, /500-line file cap/);
  assert.match(textOut, /shared-brief\.md/);

  // Deep-import growth past domain entry fails check --strict --base <baseSha>.
  write('src/users/api.mjs', "import { charge } from '../billing/internal.mjs';\nexport const bill = (n) => charge(n);\n");
  const deep = run(['check', '--strict', '--base', baseSha, '--json'], 1).json;
  assert.equal(deep.ok, false);
  assert.equal(deep.domains.deepImports, 1);
  assert.ok(deep.findings.some((f) => f.kind === 'domain-deep-import-growth'));
});

test('contest CLI, context-blind reviewer pack, four-pillars challenge adjudication, promote --require-review, and entropy breaker CLI', t => {
  const { repoDir, baseSha, commit } = createTempGitRepoFixture(t, {
    'domains.json': JSON.stringify({ domains: { core: { home: 'src/', entry: ['index.mjs'] } } }),
    'src/index.mjs': 'export const value = 1;\n',
  });
  const cli = (args, expect = 0) => {
    const res = spawnSync(warpBin, [...args, '--repo', repoDir], { encoding: 'utf8' });
    assert.equal(res.status, expect, `${args.join(' ')}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
    return res;
  };
  const cliJson = (args, expect = 0) => JSON.parse(cli([...args, '--json'], expect).stdout);

  cliJson(['init']);
  cliJson(['fix', '--id', 'CONTEST-1', '--title', 'Update value', '--scope', 'src/index.mjs', '--probe', 'node -e "process.exit(0)"']);
  const contested = cliJson(['contest', '--claim', 'CONTEST-1', '--probe', 'P-CONTEST-1', '--reason', 'stale standing expectation']);
  assert.equal(contested.state, 'CONTESTED');
  assert.equal(contested.repairBudgetRemaining, 1);
  assert.equal(contested.lastFailureSummary, 'CONTESTED P-CONTEST-1: stale standing expectation');

  cliJson(['fix', '--id', 'REV-1', '--title', 'Increment value', '--scope', 'src/index.mjs', '--probe', 'node -e "process.exit(0)"', '--holdout-probe', 'node -e "process.exit(0)"']);
  const head = commit('rev change', { 'src/index.mjs': 'export const value = 2;\nexport const shadow = 3;\n' });
  const adm = cliJson(['admit', '--claim', 'REV-1', '--commit', head, '--base', baseSha, '--vendor', 'alpha', '--allow-green-base']);
  assert.equal(adm.admitted, true);

  const pack = cliJson(['pack', '--claim', 'REV-1', '--role', 'reviewer', '--commit', head, '--base', baseSha]);
  assert.equal(pack.role, 'reviewer');
  assert.equal(pack.failureWitness, '');
  assert.ok(pack.dynamicTask.includes('Four-Pillars Blind White-Box Diff Review Protocol'));
  assert.ok(pack.dynamicTask.includes('@DOMAINS'));
  assert.ok(pack.dynamicTask.includes(`--base ${baseSha}`));
  assert.ok(pack.dynamicTask.includes('+export const shadow = 3;'));
  assert.equal(pack.dynamicTask.includes('P-REV-1-holdout'), false);

  // Same-vendor, bad category, and unanchored evidence downgrade to NOTE.
  assert.equal(cliJson(['challenge', '--claim', 'REV-1', '--commit', head, '--vendor', 'alpha', '--pillar', 'dual-truth', '--evidence', 'src/index.mjs:2 dup']).reason, 'same-vendor-self-review');
  assert.equal(cliJson(['challenge', '--claim', 'REV-1', '--commit', head, '--vendor', 'beta', '--pillar', 'style', '--evidence', 'src/index.mjs:2 dup']).reason, 'invalid-four-pillars-category');
  assert.equal(cliJson(['challenge', '--claim', 'REV-1', '--commit', head, '--vendor', 'beta', '--pillar', 'dual-truth', '--evidence', 'src/index.mjs:99 dup']).reason, 'evidence-outside-diff');

  // Downgraded four-pillars BLOCK attempts (NOTE with pillar/evidence) never satisfy promote --require-review.
  const downgradedPromo = cliJson(['promote', '--require-review'], 1);
  assert.equal(downgradedPromo.reason, 'missing-independent-review');
  assert.deepEqual(downgradedPromo.unreviewed.map((u) => u.claimId), ['REV-1']);

  // Valid cross-vendor violation: round 1 BLOCK -> REPAIR, round 2 CONTESTED (no budget spend).
  const first = cliJson(['challenge', '--id', 'fp-1', '--claim', 'REV-1', '--commit', head, '--vendor', 'beta', '--pillar', 'dual-truth', '--evidence', 'src/index.mjs:2 duplicate constant']);
  assert.equal(first.disposition, 'BLOCK');
  const blockedPromo = cliJson(['promote', '--require-review'], 1);
  assert.equal(blockedPromo.reason, 'unresolved-challenge');
  assert.equal(blockedPromo.unresolved[0].pillar, 'dual-truth');

  const second = cliJson(['challenge', '--id', 'fp-2', '--claim', 'REV-1', '--commit', head, '--vendor', 'beta', '--pillar', 'dual-truth', '--evidence', 'src/index.mjs:2 still duplicate']);
  assert.equal(second.disposition, 'CONTESTED');
  const store = openStore(path.join(repoDir, '.warp'));
  try {
    assert.equal(store.getClaim('REV-1').state, 'CONTESTED');
    assert.equal(store.listChallenges('REV-1').find((c) => c.id === 'fp-1')?.baseSha, baseSha);
    store.recordWaveEntropy({ baseSha, headSha: baseSha, netSrcTokens: 20000 });
    store.putClaim({ id: 'BRK-ADD', title: 'New feature', state: 'ARMED', scope: ['src/index.mjs'], requiredProbeIds: ['P-REV-1'] });
    store.putClaim({ id: 'BRK-SUB', title: 'Trim dead code', state: 'ARMED', scope: ['src/index.mjs'], subtract: true, requiredProbeIds: ['P-REV-1'] });
    store.putDecision({ id: 'D-BRK', kind: 'goal', tier: 'owner_directive', status: 'live', sourceWordId: 'W-brk', text: 'Allow temporary growth' }, { caller: 'owner' });
    store.putDecision({ id: 'D-POLICY', kind: 'goal', tier: 'derived_policy', status: 'live', text: 'Not an owner directive' }, { caller: 'owner' });
    store.putDecision({ id: 'D-STALE', kind: 'goal', tier: 'owner_directive', status: 'superseded', sourceWordId: 'W-stale', text: 'Superseded directive' }, { caller: 'owner' });
  } finally {
    store.close();
  }
  assert.equal(cliJson(['dispatch', '--claim', 'BRK-ADD'], 1).reason, 'entropy-breaker');
  assert.equal(cliJson(['promote'], 1).reason, 'entropy-breaker');
  const forgedPromo = cliJson(['promote', '--budget-decision', 'D-FORGED'], 1);
  assert.deepEqual([forgedPromo.reason, forgedPromo.authReason], ['entropy-breaker', 'invalid-budget-decision']);
  const policyPromo = cliJson(['promote', '--budget-decision', 'D-POLICY'], 1);
  assert.deepEqual([policyPromo.reason, policyPromo.authReason], ['entropy-breaker', 'invalid-budget-decision']);
  const stalePromo = cliJson(['promote', '--budget-decision', 'D-STALE'], 1);
  assert.deepEqual([stalePromo.reason, stalePromo.authReason], ['entropy-breaker', 'invalid-budget-decision']);
  const subDispatch = cliJson(['dispatch', '--claim', 'BRK-SUB']);
  assert.equal(subDispatch.claimId, 'BRK-SUB');
  const authDispatch = cliJson(['dispatch', '--claim', 'BRK-ADD', '--budget-decision', 'D-BRK', '--allow-overlap']);
  assert.equal(authDispatch.claimId, 'BRK-ADD');
});
