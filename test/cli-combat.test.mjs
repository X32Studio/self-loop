import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { createTempGitRepoFixture } from './helpers/repo-fixture.mjs';
import { openStore } from '../src/store.mjs';
import { evaluateProbe } from '../src/probe.mjs';

const warpBin = path.resolve('bin/self-loop');

function warp(cwd, args) {
  return JSON.parse(execFileSync(warpBin, [...args, '--json'], { cwd, encoding: 'utf8' }));
}

const noProc = process.platform !== 'linux' || !fs.existsSync('/proc/self/environ');

test('task sweep stops detached services on both success and failure, excluding concurrent work', { skip: noProc }, t => {
  const { repoDir } = createTempGitRepoFixture(t, {
    'leak.cjs': `
      const { spawn, execFileSync } = require('node:child_process');
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore', detached: true });
      child.unref();
      const peers = JSON.parse(execFileSync(process.env.TEST_BIN, ['sweep', '--json', '--repo', process.env.HOST_REPO]));
      require('node:fs').writeFileSync(process.env.OUT_FILE, JSON.stringify({ pid: child.pid, peers }));
      console.log('ready');
      process.exitCode = Number(process.argv[2]);
    `,
  });
  const outFile = path.join(repoDir, 'child.json');
  warp(repoDir, ['init']);
  for (const code of [0, 1]) {
    const id = `SWEEP-${code}`;
    warp(repoDir, ['fix', '--id', id, '--probe', `node leak.cjs ${code}`]);
    const run = spawnSync(warpBin, ['matrix', '--json'],
      { cwd: repoDir, encoding: 'utf8', env: { ...process.env, TEST_BIN: warpBin, HOST_REPO: repoDir, OUT_FILE: outFile } });
    assert.equal(run.status, 0, run.stderr);
    const { pid, peers } = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.deepEqual(peers.candidates, [], 'a concurrent sweep preserves the live owner');
    assert.ok(run.stderr.includes('[sweep after] signaled=' + pid), run.stderr);
    assert.equal(fs.existsSync(`/proc/${pid}/exe`), false);
    warp(repoDir, ['retire', '--id', `R-${id}`, '--claims', id]);
  }
});

test('task sweep previews abandoned tasks, preserves foreign and unmarked services, and reports survivors', { skip: noProc }, async t => {
  const { repoDir } = createTempGitRepoFixture(t, {
    'save.cjs': "require('node:fs').writeFileSync(process.env.OUT_FILE, process.env.SELF_LOOP_TASK); console.log('ready')",
  });
  const other = createTempGitRepoFixture(t).repoDir;
  const ownerFile = path.join(repoDir, 'owner');
  warp(repoDir, ['init']);
  warp(repoDir, ['fix', '--id', 'SAVE', '--probe', 'node save.cjs']);
  const run = spawnSync(warpBin, ['matrix', '--json'],
    { cwd: repoDir, encoding: 'utf8', env: { ...process.env, OUT_FILE: ownerFile } });
  assert.equal(run.status, 0, run.stderr);
  const marker = fs.readFileSync(ownerFile, 'utf8');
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

test('Real-combat CLI workflow: init (.git/info/exclude), fix, matrix (MOOT + cluster), pack, subagent commit, challenge, admit (OCC + collateral sweep), and promote (--target dev)', (t) => {
  const { repoDir: proj, git, baseSha, root } = createTempGitRepoFixture(t, {
    'auth.mjs': 'export const checkToken = (t) => { throw new Error("AUTH_CRASH"); };\n',
    'ok.mjs': 'export const healthy = () => 42;\n',
  });
  git('branch', '-M', 'dev');
  assert.equal(warp(proj, ['init']).ok, true);
  assert.equal(git('status', '--porcelain'), '');

  warp(proj, ['fix', '--id', 'BUG-OK', '--title', 'Already green', '--probe', 'node -e "import(\'./ok.mjs\').then(m => process.exit(m.healthy()===42?0:1))"', '--scope', 'ok.mjs']);
  warp(proj, ['fix', '--id', 'BUG-AUTH-1', '--title', 'Login token crash', '--probe', "node -e \"import('./auth.mjs').then(m => process.exit(m.checkToken('abc')===true?0:1))\"",
    '--holdout-probe', "node -e \"import('./auth.mjs').then(m => process.exit(m.checkToken('')===false?0:1))\"", '--scope', 'auth.mjs']);
  warp(proj, ['fix', '--id', 'BUG-AUTH-2', '--title', 'Refresh token crash', '--probe', "node -e \"import('./auth.mjs').then(m => process.exit(m.checkToken('xyz')===true?0:1))\"", '--scope', 'auth.mjs']);

  const mat = warp(proj, ['matrix']);
  assert.deepEqual(mat.alreadySatisfiedClaimIds, ['BUG-OK']);
  assert.deepEqual([mat.clusters.length, mat.clusters[0].claimIds.length], [1, 2]);

  const pack = warp(proj, ['pack', '--claim', 'BUG-AUTH-1', '--role', 'builder']);
  assert.equal(pack.dynamicTask.includes('P-BUG-AUTH-1-holdout'), false);
  assert.equal(pack.visibleProbes.some((p) => p.holdout), false);

  const wtDir = path.join(root, 'sub-wt');
  git('worktree', 'add', '--detach', wtDir, baseSha);
  fs.writeFileSync(path.join(wtDir, 'auth.mjs'), 'export const checkToken = (t) => Boolean(t && t.length > 0);\n');
  execFileSync('git', ['add', '-A'], { cwd: wtDir });
  execFileSync('git', ['-c', 'user.name=Sub', '-c', 'user.email=s@local', 'commit', '-qm', 'fix auth token check'], { cwd: wtDir });
  const fixSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wtDir, encoding: 'utf8' }).trim();
  git('worktree', 'remove', '--force', wtDir);

  assert.equal(warp(proj, ['challenge', '--claim', 'BUG-AUTH-1', '--commit', fixSha, '--notes', 'Use strict typeof string check']).disposition, 'NOTE');
  const adm = warp(proj, ['admit', '--claim', 'BUG-AUTH-1', '--commit', fixSha, '--tokens', '1500', '--cache-tokens', '1100']);
  assert.deepEqual([adm.admitted, adm.collateralSaved], [true, ['BUG-AUTH-2']]);
  const prom = warp(proj, ['promote', '--target', 'dev']);
  assert.equal(git('rev-parse', 'dev'), prom.advancedTo);
  const status = warp(proj, ['status']);
  assert.deepEqual([status.verifiedCount, status.mootCount, status.duplicateWorkSavedCount, status.nitpickNotesIgnored], [2, 1, 1, 1]);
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
  assert.deepEqual([rec.claimIds, rec.files, rec.text], [['OLD-1'], ['legacy.mjs', 'lib/old/a.mjs'], 'the legacy path is gone']);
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

  // Unified 2-strike architectural Four-Pillars reprimand -> Host-Agent escalation across distinct commits.
  const first = cliJson(['challenge', '--id', 'fp-1', '--claim', 'REV-1', '--commit', head, '--vendor', 'beta', '--pillar', 'dual-truth', '--evidence', 'src/index.mjs:2 duplicate constant']);
  assert.equal(first.disposition, 'BLOCK');
  assert.equal(first.reason, 'four-pillars-reprimand');
  assert.equal(first.strike, 1);
  assert.equal(first.worktreePreserved, true);
  assert.ok(first.reprimand.includes('SEVERE INTEGRITY REPRIMAND 1/2') && first.reprimand.includes('[dual-truth]'));
  const firstDup = cliJson(['challenge', '--id', 'fp-1b', '--claim', 'REV-1', '--commit', head, '--vendor', 'gamma', '--pillar', 'boundary-coupling', '--evidence', 'src/index.mjs:2 duplicate challenge on same commit']);
  assert.deepEqual([firstDup.disposition, firstDup.reason, firstDup.strike], ['BLOCK', 'four-pillars-reprimand', 1]);
  const blockedPromo = cliJson(['promote'], 1);
  assert.equal(blockedPromo.reason, 'unresolved-challenge');
  assert.equal(blockedPromo.unresolved[0].pillar, 'dual-truth');

  // Rectification commit #2 requires independent cross-vendor re-review even without --require-review, and 2nd pillar conviction records strike 2.
  const head2 = commit('rev change 2', { 'src/index.mjs': 'export const value = 2;\nexport const secondGate = () => value;\n' });
  assert.equal(cliJson(['admit', '--claim', 'REV-1', '--commit', head2, '--base', head, '--vendor', 'alpha', '--allow-green-base']).admitted, true);
  const unrev2 = cliJson(['promote'], 1);
  assert.equal(unrev2.reason, 'missing-independent-review');
  assert.deepEqual(unrev2.unreviewed.map((u) => u.claimId), ['REV-1']);
  const second = cliJson(['challenge', '--id', 'fp-2', '--claim', 'REV-1', '--commit', head2, '--vendor', 'beta', '--pillar', 'dual-control-plane', '--evidence', 'src/index.mjs:2 parallel control gate']);
  assert.deepEqual([second.disposition, second.reason, second.strike], ['BLOCK', 'four-pillars-reprimand', 2]);
  assert.ok(second.reprimand.includes('FINAL rectification attempt 2 of 2') && second.reprimand.includes('[dual-control-plane]'));

  // Commit #3 failing 2nd architectural rectification triggers Host-Agent escalation (CONTESTED, escalatedToHost: true).
  const head3 = commit('rev change 3', { 'src/index.mjs': 'export const value = 2;\nexport const coupled = () => value;\n' });
  assert.equal(cliJson(['admit', '--claim', 'REV-1', '--commit', head3, '--base', head2, '--vendor', 'alpha', '--allow-green-base']).admitted, true);
  const third = cliJson(['challenge', '--id', 'fp-3', '--claim', 'REV-1', '--commit', head3, '--vendor', 'gamma', '--pillar', 'boundary-coupling', '--evidence', 'src/index.mjs:2 cross-boundary bypass']);
  assert.deepEqual([third.disposition, third.reason, third.escalatedToHost, third.strikes, third.worktreePreserved],
    ['CONTESTED', 'four-pillars-host-escalation', true, 2, true]);
  assert.ok(third.summary.includes('HOST-AGENT ESCALATION — 2 RECTIFICATIONS FAILED'));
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
  const contestedPromo = cliJson(['promote'], 1);
  assert.equal(contestedPromo.reason, 'contested-claim');
  assert.equal(contestedPromo.contested[0].escalatedToHost, true);
  // Test entropy-breaker directly by dropping the contested REV-1 challenge/admission in the fixture store.
  const clearStore = openStore(path.join(repoDir, '.warp'));
  try {
    clearStore.transitionClaim('REV-1', 'QUARANTINE', {}, { spendBudget: false, cause: 'test-clear' });
  } finally {
    clearStore.close();
  }
  const rawDb = new DatabaseSync(path.join(repoDir, '.warp', 'warp.sqlite'));
  try {
    rawDb.prepare('DELETE FROM challenges WHERE claim_id = ?').run('REV-1');
    rawDb.prepare('DELETE FROM admissions WHERE claim_id = ?').run('REV-1');
  } finally {
    rawDb.close();
  }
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

test('authoritative worktree contest, dirty worktree preservation, repair claim amendment, gc reconciliation, and closed-loop feedback inbox', t => {
  const { repoDir, baseSha, commit } = createTempGitRepoFixture(t, {
    'src/index.mjs': 'export const value = 1;\n',
    'src/other.mjs': 'export const other = 1;\n',
  });
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-loop-fb-test-'));
  const unmanagedWt = fs.mkdtempSync(path.join(path.dirname(repoDir), 'unmanaged-wt-test-'));
  fs.rmSync(unmanagedWt, { recursive: true, force: true });
  t.after(() => {
    fs.rmSync(feedbackDir, { recursive: true, force: true });
    try { execFileSync('git', ['-C', repoDir, 'worktree', 'remove', '--force', unmanagedWt], { stdio: 'ignore' }); } catch {}
    fs.rmSync(unmanagedWt, { recursive: true, force: true });
  });
  const env = { ...process.env, SELF_LOOP_FEEDBACK_DIR: feedbackDir };
  const cliIn = (cwd, args, expect = 0) => {
    const res = spawnSync(warpBin, args, { cwd, env, encoding: 'utf8' });
    assert.equal(res.status, expect, `${args.join(' ')}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
    return res;
  };
  const cliJson = (args, expect = 0, cwd = repoDir) => JSON.parse(cliIn(cwd, [...args, '--json'], expect).stdout);

  cliJson(['init']);
  cliJson(['fix', '--id', 'WT-CONTEST', '--title', 'Change index', '--scope', 'src/index.mjs', '--probe', 'node -e "process.exit(0)"']);
  const disp = cliJson(['dispatch', '--claim', 'WT-CONTEST']);
  const wtDir = disp.worktree;
  const inStore = (fn) => { const s = openStore(path.join(repoDir, '.warp')); try { return fn(s); } finally { s.close(); } };
  // Make dirty unharvested edits in the worktree and run contest FROM <wtDir>/src without --repo!
  fs.writeFileSync(path.join(wtDir, 'src/index.mjs'), 'export const value = 42;\n');
  const contested = cliJson(['contest', '--claim', 'WT-CONTEST', '--probe', 'P-WT-CONTEST', '--reason', 'obsolete expectation'], 0, path.join(wtDir, 'src'));
  assert.equal(contested.state, 'CONTESTED');
  assert.equal(fs.existsSync(path.join(wtDir, '.warp', 'warp.sqlite')), false, 'no shadow warp.sqlite inside worktree');
  // Even with a rogue <wtDir>/.warp/warp.sqlite present, running status --json from <wtDir>/src resolves to repoDir.
  fs.mkdirSync(path.join(wtDir, '.warp'), { recursive: true });
  fs.writeFileSync(path.join(wtDir, '.warp', 'warp.sqlite'), 'rogue');
  const wtStatus = cliJson(['status'], 0, path.join(wtDir, 'src'));
  assert.equal(wtStatus.frontier.verifiedHead, baseSha);
  assert.ok(wtStatus.outcomes.shadowStateDirs.includes(path.join(wtDir, '.warp')), 'rogue worktree .warp/warp.sqlite must be detected in shadowStateDirs');
  fs.rmSync(path.join(wtDir, '.warp'), { recursive: true, force: true });

  // Worktree and dirty edits survive gc, and promote refuses contested-claim.
  const gc1 = cliJson(['gc']);
  assert.ok(fs.existsSync(wtDir), 'contested worktree preserved across gc');
  assert.equal(fs.readFileSync(path.join(wtDir, 'src/index.mjs'), 'utf8'), 'export const value = 42;\n');

  // claim add widening --write-scope on a REPAIR claim with repairBudgetRemaining: 0 succeeds without monotonic budget error.
  cliJson(['fix', '--id', 'REP-1', '--title', 'Repair claim', '--scope', 'src/index.mjs', '--probe', 'node -e "process.exit(0)"']);
  inStore((st) => {
    st.transitionClaim('REP-1', 'REPAIR', { lastFailureSummary: 'red' }, { spendBudget: true, cause: 'test' });
    assert.equal(st.getClaim('REP-1').repairBudgetRemaining, 0);
  });
  const amended = cliJson(['claim', 'add', '--id', 'REP-1', '--probes', 'P-REP-1', '--scope', 'src/index.mjs,src/other.mjs', '--write-scope', 'src/index.mjs,src/other.mjs']);
  assert.deepEqual([amended.state, amended.repairBudgetRemaining, amended.writeScope], ['REPAIR', 0, ['src/index.mjs', 'src/other.mjs']]);

  // Supersede P-WT-CONTEST and verify old probe is marked supersededBy and never resurrected.
  assert.equal(cliJson(['probe', 'add', '--id', 'P-WT-CONTEST-V2', '--supersedes', 'P-WT-CONTEST', '--cmd', 'node -e "process.exit(0)"']).supersedes, 'P-WT-CONTEST');
  inStore((st2) => {
    assert.equal(st2.getProbe('P-WT-CONTEST').supersededBy, 'P-WT-CONTEST-V2');
    assert.deepEqual(st2.getClaim('WT-CONTEST').requiredProbeIds, ['P-WT-CONTEST-V2']);
    st2.transitionClaim('WT-CONTEST', 'QUARANTINE', {}, { spendBudget: false, cause: 'test-settle' });
  });
  // Dirty QUARANTINE worktree is still preserved by passive gc.
  cliJson(['gc']);
  assert.ok(fs.existsSync(wtDir), 'dirty QUARANTINE worktree preserved during passive gc');

  // Dead-owner scratch dir is reclaimed by gc; live-owner scratch dir is preserved.
  const childTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'self-loop-child-tmp-'));
  const childRuntimeBase = path.join(childTmp, `self-loop-runtime-${typeof process.getuid === 'function' ? process.getuid() : 'local'}`);
  const deadScratchChild = path.join(childRuntimeBase, '99999999-1');
  const liveScratchChild = path.join(childRuntimeBase, `${process.pid}-live-test`);
  t.after(() => fs.rmSync(childTmp, { recursive: true, force: true }));
  fs.mkdirSync(childRuntimeBase, { recursive: true, mode: 0o700 });
  fs.chmodSync(childRuntimeBase, 0o700);
  fs.mkdirSync(deadScratchChild, { recursive: true });
  fs.writeFileSync(path.join(deadScratchChild, '.owner.json'), JSON.stringify({ pid: 99999999, startTicks: 1, bootId: 'stale-boot', createdAt: new Date().toISOString() }));
  fs.writeFileSync(path.join(deadScratchChild, 'junk.txt'), 'hello');
  fs.mkdirSync(liveScratchChild, { recursive: true });
  fs.writeFileSync(path.join(liveScratchChild, '.owner.json'), JSON.stringify({ pid: process.pid, startTicks: null, bootId: null, createdAt: new Date().toISOString() }));
  // Add a shadow warp.sqlite under .warp/shadow and a git worktree outside child's TMPDIR and outside .warp/worktrees.
  fs.mkdirSync(path.join(repoDir, '.warp', 'shadow'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.warp', 'shadow', 'warp.sqlite'), 'shadow');
  execFileSync('git', ['-C', repoDir, 'worktree', 'add', '--detach', unmanagedWt, baseSha], { stdio: 'ignore' });
  // check is 100% read-only: must not record feedback items even when anomalies exist.
  const fbFile = path.join(feedbackDir, 'feedback.sqlite');
  const beforeCheck = fs.existsSync(fbFile) ? fs.readFileSync(fbFile, 'utf8') : null;
  cliIn(repoDir, ['check']);
  const afterCheck = fs.existsSync(fbFile) ? fs.readFileSync(fbFile, 'utf8') : null;
  assert.equal(afterCheck, beforeCheck, 'check must be strictly read-only');
  const gc2Run = spawnSync(warpBin, ['gc', '--json'], { cwd: repoDir, env: { ...env, TMPDIR: childTmp }, encoding: 'utf8' });
  assert.equal(gc2Run.status, 0, gc2Run.stderr || gc2Run.stdout);
  const gc2 = JSON.parse(gc2Run.stdout);
  assert.equal(fs.lstatSync(childRuntimeBase).mode & 0o077, 0, 'gc keeps 0o700 managed runtime base dir');
  assert.equal(gc2.resources.unsafeRuntimeBase, false);
  assert.equal(fs.existsSync(deadScratchChild), false, 'dead-owner scratch reclaimed');
  assert.equal(fs.existsSync(liveScratchChild), true, 'live-owner scratch preserved');
  assert.ok(gc2.resources.reclaimedScratchDirs >= 1);
  assert.equal(gc2.resources.shadowStateDirCount, 1);
  assert.equal(gc2.resources.unmanagedWorktreeCount, 1);
  assert.ok(fs.existsSync(unmanagedWt), 'unmanaged worktree is reported, never auto-deleted');
  assert.ok(gc1.outcomes);

  // Unsafe runtime base dir (mode 0o755) is NEVER chmodded, traversed, deleted, or thrown by status/gc.
  const unsafeTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'self-loop-unsafe-tmp-'));
  const unsafeRuntimeBase = path.join(unsafeTmp, `self-loop-runtime-${typeof process.getuid === 'function' ? process.getuid() : 'local'}`);
  const unsafeDeadChild = path.join(unsafeRuntimeBase, '99999999-unsafe');
  t.after(() => fs.rmSync(unsafeTmp, { recursive: true, force: true }));
  fs.mkdirSync(unsafeDeadChild, { recursive: true });
  fs.writeFileSync(path.join(unsafeDeadChild, '.owner.json'), JSON.stringify({ pid: 99999999, startTicks: 1, bootId: 'stale-boot', createdAt: new Date().toISOString() }));
  fs.chmodSync(unsafeRuntimeBase, 0o755);
  const unsafeEnv = { ...env, TMPDIR: unsafeTmp };
  for (const args of [['status', '--json'], ['gc', '--json']]) {
    const r = spawnSync(warpBin, args, { cwd: repoDir, env: unsafeEnv, encoding: 'utf8' });
    assert.equal(r.status, 0, `${args.join(' ')} must not crash on unsafe runtime base: ${r.stderr || r.stdout}`);
    assert.equal(fs.lstatSync(unsafeRuntimeBase).mode & 0o777, 0o755, `${args.join(' ')} must not chmod unsafe runtime base`);
    assert.equal(fs.existsSync(unsafeDeadChild), true, `${args.join(' ')} must not traverse/delete inside unsafe runtime base`);
    if (args[0] === 'gc') {
      const parsed = JSON.parse(r.stdout);
      assert.equal(parsed.resources.unsafeRuntimeBase, true);
      assert.equal(parsed.resources.reclaimableScratchCount, 0);
      assert.equal(parsed.resources.reclaimedScratchDirs, 0);
    }
  }

  // Targeted managed-only worktree registration cleanup: gc prunes ONLY missing managed registrations, keeping missing unmanaged registrations intact.
  const missingManagedWt = path.join(repoDir, '.warp', 'worktrees', 'missing-managed-wt');
  const missingUnmanagedWt = fs.mkdtempSync(path.join(path.dirname(repoDir), 'missing-unmanaged-wt-'));
  fs.rmSync(missingUnmanagedWt, { recursive: true, force: true });
  t.after(() => {
    try { execFileSync('git', ['-C', repoDir, 'worktree', 'prune'], { stdio: 'ignore' }); } catch {}
    fs.rmSync(missingManagedWt, { recursive: true, force: true });
    fs.rmSync(missingUnmanagedWt, { recursive: true, force: true });
  });
  execFileSync('git', ['-C', repoDir, 'worktree', 'add', '--detach', missingManagedWt, baseSha], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'worktree', 'add', '--detach', missingUnmanagedWt, baseSha], { stdio: 'ignore' });
  fs.rmSync(missingManagedWt, { recursive: true, force: true });
  fs.rmSync(missingUnmanagedWt, { recursive: true, force: true });
  const gcPrune = cliJson(['gc']);
  assert.equal(gcPrune.resources.prunedManagedRegistrations, 1, 'gc must prune the single missing managed worktree registration');
  const porcelainAfterGc = execFileSync('git', ['-C', repoDir, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  assert.equal(porcelainAfterGc.includes(missingManagedWt), false, 'missing managed worktree registration must be pruned');
  assert.equal(porcelainAfterGc.includes(missingUnmanagedWt), true, 'missing unmanaged worktree registration must stay intact');
  // Custom --state treats repo/.warp/worktrees entries as unmanaged (single managedWorktreesDir definition).
  const altStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-loop-alt-state-'));
  t.after(() => fs.rmSync(altStateDir, { recursive: true, force: true }));
  cliJson(['init', '--state', altStateDir]);
  const altStatus = cliJson(['status', '--state', altStateDir]);
  assert.ok(altStatus.outcomes.unmanagedWorktrees.includes(wtDir), 'worktree under .warp/worktrees must be unmanaged for custom --state');
  // Clean up missing unmanaged registration now so later assertions see clean state.
  execFileSync('git', ['-C', repoDir, 'worktree', 'prune'], { stdio: 'ignore' });

  // Closed-loop feedback: UNKNOWN timeout captures feedback, normal product FAIL does NOT.
  cliJson(['fix', '--id', 'FB-FAIL', '--scope', 'src/index.mjs', '--probe', 'node -e "process.exit(1)"']);
  const failHead = commit('product fail', { 'src/index.mjs': 'export const value = 99;\n' });
  cliJson(['admit', '--claim', 'FB-FAIL', '--commit', failHead, '--base', baseSha], 1);
  const beforeUnknown = cliJson(['feedback', 'list']);
  assert.equal(beforeUnknown.items.some((i) => i.reason === 'verification-unknown'), false, 'ordinary product FAIL must not file feedback');

  // Trigger UNKNOWN on promote via missing cwd probe.
  cliJson(['fix', '--id', 'FB-UNK', '--scope', 'src/other.mjs', '--probe', 'true']);
  const st3 = openStore(path.join(repoDir, '.warp'));
  try {
    st3.putProbe({ id: 'P-MISSING-CWD', command: 'true', cwd: 'no-such-dir' });
    st3.putClaim({ ...st3.getClaim('FB-UNK'), state: 'PROVEN', requiredProbeIds: ['P-MISSING-CWD'] }, { allowAmend: true });
  } finally {
    st3.close();
  }
  const unkProm = cliJson(['promote'], 1);
  assert.equal(unkProm.infraBlocked, true);
  const afterUnknown = cliJson(['feedback', 'list']);
  assert.ok(afterUnknown.items.some((i) => i.reason === 'verification-unknown'), 'promote UNKNOWN captures feedback');

  // Active report + cross-repo dedup + status visibility + promote-claim + resolve + reopen on recurrence.
  const rep1 = cliJson(['feedback', 'report', '--kind', 'rigidity', '--operation', 'promote', '--reason', 'demo-dup', '--title', 'Repeated rigidity issue', '--summary', 'seen in repo 1']);
  const repo2 = createTempGitRepoFixture(t, { 'a.txt': '1\n' }).repoDir;
  const rep2 = cliJson(['feedback', 'report', '--kind', 'rigidity', '--operation', 'promote', '--reason', 'demo-dup', '--title', 'Repeated rigidity issue', '--summary', 'seen in repo 2'], 0, repo2);
  assert.equal(rep1.item.id, rep2.item.id);
  assert.equal(rep2.item.occurrences, 2);
  assert.equal(rep2.item.affectedRepos.length, 2);

  const statusText = cliIn(repoDir, ['status']).stdout;
  assert.match(statusText, /UPSTREAM ISSUES :/);

  const prom = cliJson(['feedback', 'promote-claim', '--id', rep1.item.id, '--claim-id', 'UP-FIX-1', '--probes', 'P-WT-CONTEST-V2', '--scope', 'src/index.mjs']);
  assert.equal(prom.item.status, 'promoted');
  assert.equal(prom.item.linkedClaimId, 'UP-FIX-1');

  const res = cliJson(['feedback', 'resolve', '--id', rep1.item.id, '--note', 'Fixed upstream']);
  assert.equal(res.item.status, 'resolved');

  const recur = cliJson(['feedback', 'report', '--kind', 'rigidity', '--operation', 'promote', '--reason', 'demo-dup', '--title', 'Repeated rigidity issue']);
  assert.equal(recur.item.status, 'open');
  assert.equal(recur.item.recurrencesAfterFix, 1);

  // --publish-gh receives scrubbed title, summary, operation, and reason (no home dir or tmpdir leak).
  const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'self-loop-fake-gh-'));
  const ghArgsFile = path.join(fakeBin, 'gh-args.json');
  t.after(() => fs.rmSync(fakeBin, { recursive: true, force: true }));
  fs.writeFileSync(path.join(fakeBin, 'gh'), `#!/usr/bin/env node\nimport fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(ghArgsFile)}, JSON.stringify(process.argv.slice(2)));\nconsole.log('https://example.invalid/issues/42');\n`, { mode: 0o755 });
  const rawHome = os.homedir();
  const rawTmpToken = path.join(os.tmpdir(), 'raw-token-123');
  const ghRes = spawnSync(warpBin, [
    'feedback', 'report', '--kind', 'bug',
    '--operation', `op:${rawHome}/secret-op`,
    '--reason', `why:${rawHome}/secret`,
    '--title', `Leak ${rawHome}/secret`,
    '--summary', `Path ${rawTmpToken} and ${rawHome}/x`,
    '--publish-gh', '--gh-repo', 'org/repo', '--json',
  ], {
    cwd: repoDir,
    env: { ...env, PATH: `${fakeBin}:${process.env.PATH}` },
    encoding: 'utf8',
  });
  assert.equal(ghRes.status, 0, ghRes.stderr || ghRes.stdout);
  const ghArgs = JSON.parse(fs.readFileSync(ghArgsFile, 'utf8')).join(' ');
  const ghItem = JSON.parse(ghRes.stdout).item;
  assert.equal(ghArgs.includes(rawHome), false, 'gh args must not contain raw homedir');
  assert.equal(ghArgs.includes(rawTmpToken), false, 'gh args must not contain raw tmpdir path');
  assert.equal(ghItem.operation.includes(rawHome), false, 'stored operation must be scrubbed');
  assert.equal(ghItem.reason.includes(rawHome), false, 'stored reason must be scrubbed');
  assert.equal(ghItem.upstreamIssueUrl, 'https://example.invalid/issues/42');

  // Corrupt feedback.sqlite fails closed on both list and report without wiping or overwriting the file.
  const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-loop-fb-corrupt-'));
  const corruptFile = path.join(corruptDir, 'feedback.sqlite');
  t.after(() => fs.rmSync(corruptDir, { recursive: true, force: true }));
  fs.writeFileSync(corruptFile, 'CORRUPT-NOT-SQLITE-PAYLOAD');
  const corruptList = spawnSync(warpBin, ['feedback', 'list', '--dir', corruptDir, '--json'], { cwd: repoDir, env, encoding: 'utf8' });
  assert.notEqual(corruptList.status, 0, 'corrupt feedback.sqlite must fail closed on list');
  assert.equal(fs.readFileSync(corruptFile, 'utf8'), 'CORRUPT-NOT-SQLITE-PAYLOAD', 'corrupt file must remain untouched after list');
  const corruptReport = spawnSync(warpBin, ['feedback', 'report', '--dir', corruptDir, '--kind', 'bug', '--title', 'Should fail', '--json'], { cwd: repoDir, env, encoding: 'utf8' });
  assert.notEqual(corruptReport.status, 0, 'corrupt feedback.sqlite must fail closed on report');
  assert.equal(fs.readFileSync(corruptFile, 'utf8'), 'CORRUPT-NOT-SQLITE-PAYLOAD', 'corrupt file must remain untouched after report');

  // Passive feedback side-channel must NOT crash primary control commands when SELF_LOOP_FEEDBACK_DIR is corrupt.
  const corruptEnv = { ...process.env, SELF_LOOP_FEEDBACK_DIR: corruptDir };
  const passiveStatus = spawnSync(warpBin, ['status', '--json'], { cwd: repoDir, env: corruptEnv, encoding: 'utf8' });
  assert.equal(passiveStatus.status, 0, `status must succeed with corrupt feedback dir: ${passiveStatus.stderr || passiveStatus.stdout}`);
  assert.equal(JSON.parse(passiveStatus.stdout).outcomes.openFeedbackCount, null);
  const passiveContest = spawnSync(warpBin, ['contest', '--claim', 'FB-UNK', '--probe', 'P-FB-UNK', '--reason', 'still works with corrupt feedback', '--json'], { cwd: repoDir, env: corruptEnv, encoding: 'utf8' });
  assert.equal(passiveContest.status, 0, `contest must succeed with corrupt feedback dir: ${passiveContest.stderr || passiveContest.stdout}`);
  assert.equal(JSON.parse(passiveContest.stdout).state, 'CONTESTED');
  const directListWithCorruptEnv = spawnSync(warpBin, ['feedback', 'list', '--json'], { cwd: repoDir, env: corruptEnv, encoding: 'utf8' });
  assert.equal(directListWithCorruptEnv.status, 1, 'direct feedback list must still fail closed');
  assert.equal(fs.readFileSync(corruptFile, 'utf8'), 'CORRUPT-NOT-SQLITE-PAYLOAD', 'corrupt file must remain untouched');

  // Dispatched claim admitted and promoted (LANDED) has its worktree deleted even with .warp-selfcheck.json present.
  // Clear pending FB-UNK first so promote succeeds cleanly.
  const stClean = openStore(path.join(repoDir, '.warp'));
  try { stClean.transitionClaim('FB-UNK', 'QUARANTINE', {}, { spendBudget: false, cause: 'clear-unk' }); } finally { stClean.close(); }
  cliJson(['fix', '--id', 'WT-LAND', '--title', 'Update other to 2', '--scope', 'src/other.mjs', '--probe', 'node -e "import(\'./src/other.mjs\').then(m => process.exit(m.other === 2 ? 0 : 1))"']);
  const landDisp = cliJson(['dispatch', '--claim', 'WT-LAND']);
  const landWt = landDisp.worktree;
  assert.ok(fs.existsSync(path.join(landWt, '.warp-selfcheck.json')));
  fs.writeFileSync(path.join(landWt, 'src/other.mjs'), 'export const other = 2;\n');
  execFileSync('git', ['-C', landWt, 'add', 'src/other.mjs'], { stdio: 'ignore' });
  execFileSync('git', ['-C', landWt, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'set other=2'], { stdio: 'ignore' });
  cliJson(['admit', '--claim', 'WT-LAND']);
  const landProm = cliJson(['promote']);
  assert.ok(landProm.advancedTo, 'WT-LAND promoted');
  assert.equal(fs.existsSync(landWt), false, 'LANDED worktree must be deleted even with .warp-selfcheck.json');
  const gcLanded = cliJson(['gc']);
  assert.deepEqual(gcLanded.resources.managedWorktrees, [wtDir], 'only the intentionally dirty WT-CONTEST worktree remains');
  // Once WT-CONTEST's dirty file is reverted (leaving only .warp-selfcheck.json), gc reaps it too.
  execFileSync('git', ['-C', wtDir, 'checkout', '--', 'src/index.mjs'], { stdio: 'ignore' });
  const gcClean = cliJson(['gc']);
  assert.equal(fs.existsSync(wtDir), false, 'worktree with only .warp-selfcheck.json must be reaped');
  assert.equal(gcClean.resources.managedWorktrees.length, 0, 'gc reports 0 managed worktrees after reaping');

  // Invalid --kind / --status fail closed with exit code 1 and JSON error.
  const badKind = cliJson(['feedback', 'report', '--kind', 'bogus', '--title', 'Bad kind'], 1);
  assert.equal(badKind.ok, false);
  assert.match(badKind.error, /Invalid feedback kind/);
  const badStatus = cliJson(['feedback', 'list', '--status', 'bogus'], 1);
  assert.equal(badStatus.ok, false);
  assert.match(badStatus.error, /Invalid feedback status/);

  // feedback promote-claim refuses rewinding a LANDED claim without --allow-amend.
  const rewindRefused = cliIn(repoDir, ['feedback', 'promote-claim', '--id', rep1.item.id, '--claim-id', 'WT-LAND', '--probes', 'P-WT-LAND', '--scope', 'src/other.mjs', '--json'], 1);
  assert.match(rewindRefused.stderr + rewindRefused.stdout, /Cannot rewind terminal claim WT-LAND/);
});

test('batch admission isolates fence, vacuous and merge failures while publishing compatible changes once', t => {
  const { run, git, inStore } = gateRepo(t, { shared: 'base\n', stable: 'original\n' });
  const cli = (args, code) => run([...args, '--json'], code).json;
  for (const [id, file, probe, reads] of [
    ['one', 'shared', 'grep first shared'], ['two', 'shared', 'grep second shared'],
    ['fenced', 'allowed', 'test -s outside'], ['blind', 'unseen', 'test -f stable', 'stable'],
    ['other', 'independent', 'test -s independent'],
  ]) cli(['fix', '--id', id, '--write-scope', file, '--probe', probe, ...(reads ? ['--reads', reads] : [])]);
  const names = 'one,two,fenced,blind,other';
  assert.equal(cli(['dispatch', '--claims', names], 1).reason, 'write-collision');
  const wave = cli(['dispatch', '--claim', names, '--allow-overlap', '--max-concurrency', '5']);
  const dirs = Object.fromEntries(wave.workers.map(w => [w.claimId, w.worktree]));
  for (const [id, file, value] of [['one', 'shared', 'first'], ['two', 'shared', 'second'],
    ['fenced', 'outside', 'blocked'], ['blind', 'unseen', 'ignored'], ['other', 'independent', 'ok']]) {
    fs.writeFileSync(path.join(dirs[id], file), value + '\n');
  }
  const out = cli(['admit', '--claim', names], 1);
  assert.deepEqual([out.admitted, out.ok, out.admittedClaimIds, out.deferredRebaseClaimIds], [true, false, ['one', 'other'], ['two']]);
  assert.deepEqual(out.rejected.map(r => [r.reason, r.state]), [['fence-violation', 'REPAIR'], ['vacuous-claim', 'ARMED']]);
  assert.equal(git('show', out.newCandidateHead + ':shared'), 'first');
  assert.equal(git('show', out.newCandidateHead + ':independent'), 'ok');
  for (const id of ['blind', 'two']) assert.equal(inStore(s => s.getClaim(id).repairBudgetRemaining), 1);
  for (const [id, dir] of Object.entries(dirs)) assert.equal(fs.existsSync(dir), !out.admittedClaimIds.includes(id));
  assert.deepEqual(cli(['promote']).promotedIds, out.changeIds);
});

test('ready admission finds committed and dirty builders and checks a shared obligation on the combined tip', t => {
  const { run, inStore, root } = gateRepo(t, {});
  const cli = (args, code) => run([...args, '--json'], code).json;
  const log = path.join(root, 'calls');
  cli(['probe', 'add', '--id', 'both', '--cmd', 'echo call >> "' + log + '" && test -s A && test -s B']);
  for (const id of ['A', 'B']) cli(['claim', 'add', '--id', id, '--probes', 'both', '--scope', id]);
  const { workers } = cli(['dispatch', '--ready']);
  assert.equal(workers.length, 2);
  assert.deepEqual(cli(['dispatch', '--ready']).dispatchedClaimIds, [], 'in-flight clean worktrees are not re-dispatched');
  assert.equal(inStore(s => s.oracleMetrics().totalReceipts), 0);
  assert.equal(cli(['admit', '--ready'], 1).reason, 'no-ready-claims');
  for (const { worktree, claimId } of workers) fs.writeFileSync(path.join(worktree, claimId), 'done');
  const cwd = workers[0].worktree;
  execFileSync('git', ['add', workers[0].claimId], { cwd });
  execFileSync('git', ['commit', '-qm', 'builder work'], { cwd });
  const out = cli(['admit', '--ready']);
  assert.deepEqual(out.admittedClaimIds.sort(), ['A', 'B']);
  assert.equal(out.probeRuns, 1);
  assert.equal(fs.readFileSync(log, 'utf8'), 'call\n');
});

test('wave preflights the entire plan against declared ownership, including directory scopes', t => {
  const { root, run, inStore } = gateRepo(t, {
    'domains.json': JSON.stringify({ domains: { first: { home: 'src/a' }, second: { owns: ['src/b'] } }, adapters: ['src/b/link'] }),
  });
  const file = path.join(root, 'plan.json');
  const claims = [{ id: 'local', scope: ['src/a', 'src/b/link'], probe: 'test -s local' },
    { id: 'wide', after: ['local'], scope: ['src'], probe: 'test -s wide' }];
  const register = code => {
    fs.writeFileSync(file, JSON.stringify({ claims }));
    return run(['wave', '--file', file, '--json'], code).json;
  };
  const r = register(1);
  assert.deepEqual([r.error, r.claimId, r.domains], ['cross-domain-monolith', 'wide', ['first', 'second']]);
  assert.equal(inStore(s => s.listClaims().length), 0);
  claims[1].allowCrossDomain = true;
  assert.deepEqual(register(0).levels, [['local'], ['wide']]);
});

test('impartial full-visibility reviewer pack, 2-strike sham-verification reprimand -> Host-Agent escalation, RETIRED admission eviction, and non-pure non-flaky probes', async t => {
  const { root, run, inStore } = gateRepo(t, {
    'src/agent.mjs': 'export const reply = () => "base";\n',
    'src/sibling.mjs': 'export const ok = 1;\n',
    'src/sole.mjs': 'export const sole = 1;\n',
  });
  const cli = (args, code = 0) => run([...args, '--json'], code).json;
  const flipFile = path.join(root, 'live-flip');
  fs.writeFileSync(flipFile, '0');

  // 1. Non-pure live smoke probe (--pure false) never gets quarantined as flaky when outcomes vary across calls.
  cli(['probe', 'add', '--id', 'P-LIVE-LLM', '--pure', 'false', '--cmd',
    `node -e "const fs=require('node:fs'); const n=Number(fs.readFileSync('${flipFile}','utf8')); fs.writeFileSync('${flipFile}',String(n+1)); process.exit(n%2===0?0:1)"`]);
  cli(['claim', 'add', '--id', 'LIVE-CHECK', '--probes', 'P-LIVE-LLM', '--scope', 'src/agent.mjs']);
  const liveStore = openStore(path.join(root, 'repo', '.warp'));
  try {
    const commitSha = liveStore.getFrontier().verifiedHead;
    const probe = liveStore.getProbe('P-LIVE-LLM');
    assert.equal((await evaluateProbe({ store: liveStore, repoDir: path.join(root, 'repo'), commitSha, probe })).receipt.passed, true);
    assert.equal((await evaluateProbe({ store: liveStore, repoDir: path.join(root, 'repo'), commitSha, probe })).receipt.passed, false);
    assert.equal(liveStore.getProbe('P-LIVE-LLM').flaky, false, 'non-pure live probes must not be branded flaky');
  } finally { liveStore.close(); }

  // 2. Full-visibility reviewer pack sorts UNCHECKED directives to the top (never dropped past 16 checked directives), exposes visible probe commands & observed receipts, while keeping holdout hidden.
  cli(['probe', 'add', '--id', 'P-CHK-OK', '--shareable', '--cmd', 'test -f src/agent.mjs']);
  for (let i = 1; i <= 18; i++) {
    const num = String(i).padStart(2, '0');
    cli(['intent', 'add', '--id', `D-AAA-CHECKED-${num}`, '--word', `W-c-${num}`, '--kind', 'goal', '--probes', 'P-CHK-OK', '--text', `Checked goal ${num}`]);
  }
  cli(['intent', 'add', '--id', 'D-ZZZ-LIVE-NO-MOCK', '--word', 'W-no-mock', '--kind', 'invariant', '--text', 'Zero mocks: connect to real model only']);
  cli(['fix', '--id', 'SHAM-CLAIM', '--title', 'Agent dialogue', '--scope', 'src/agent.mjs',
    '--probe', 'node -e "console.log(\\"MOCK_STUB_OK\\")"', '--holdout-probe', 'node -e "process.exit(0)"']);
  const disp1 = cli(['dispatch', '--claim', 'SHAM-CLAIM']);
  fs.writeFileSync(path.join(disp1.worktree, 'src/agent.mjs'), 'export const reply = () => "hardcoded-passphrase";\n');
  assert.ok(fs.readFileSync(disp1.packFile, 'utf8').includes('2 sham reprimands -> Host-Agent escalation'));
  const adm1 = cli(['admit', '--claim', 'SHAM-CLAIM', '--vendor', 'alpha']);
  assert.equal(adm1.admitted, true);

  const revPack = cli(['pack', '--claim', 'SHAM-CLAIM', '--role', 'reviewer', '--commit', adm1.newCandidateHead]);
  assert.ok(revPack.dynamicTask.includes('D-ZZZ-LIVE-NO-MOCK') && revPack.dynamicTask.includes('UNCHECKED (0 probes, 0 fences)'));
  assert.ok(revPack.dynamicTask.indexOf('D-ZZZ-LIVE-NO-MOCK') < revPack.dynamicTask.indexOf('D-AAA-CHECKED-01'), 'UNCHECKED directives appear first');
  assert.ok(revPack.dynamicTask.includes('more checked directive(s); see NORTH_STAR.md'));
  assert.ok(revPack.dynamicTask.includes('P-SHAM-CLAIM') && revPack.dynamicTask.includes('MOCK_STUB_OK'));
  assert.ok(revPack.dynamicTask.includes('--cmd "<executable-downstream-repro>"'), 'reviewer pack exposes cross-boundary blast-radius --cmd probe option');
  assert.equal(revPack.dynamicTask.includes('alpha'), false, 'builder vendor identity is blinded from reviewer pack');
  assert.equal(revPack.dynamicTask.includes('P-SHAM-CLAIM-holdout'), false, 'holdout probe stays hidden');

  // Unanchored / nonexistent probe or same-vendor sham-verification downgrades to NOTE.
  assert.equal(cli(['challenge', '--claim', 'SHAM-CLAIM', '--commit', adm1.newCandidateHead, '--vendor', 'alpha', '--pillar', 'sham-verification', '--evidence', 'probe:P-SHAM-CLAIM mock']).reason, 'same-vendor-self-review');
  assert.equal(cli(['challenge', '--claim', 'SHAM-CLAIM', '--commit', adm1.newCandidateHead, '--vendor', 'beta', '--pillar', 'sham-verification', '--evidence', 'probe:P-NO-SUCH mock']).reason, 'evidence-outside-diff');
  assert.equal(cli(['challenge', '--claim', 'SHAM-CLAIM', '--commit', adm1.newCandidateHead, '--vendor', 'beta', '--pillar', 'sham-verification', '--evidence', 'probe:P-CHK-OK unrelated probe']).reason, 'evidence-outside-diff');

  // Strike 1 (anchored to probe:<id>): severe reprimand #1, claim -> REPAIR, promote blocked even WITHOUT --require-review.
  // A second auditor challenging the SAME unchanged commit stays at strike 1 without prematurely burning Strike 2!
  const strike1 = cli(['challenge', '--id', 'sham-1', '--claim', 'SHAM-CLAIM', '--commit', adm1.newCandidateHead, '--vendor', 'beta', '--pillar', 'sham-verification', '--evidence', 'probe:P-SHAM-CLAIM probe echoes MOCK_STUB_OK without testing agent']);
  assert.equal(strike1.disposition, 'BLOCK');
  assert.equal(strike1.reason, 'sham-verification-reprimand');
  assert.equal(strike1.strike, 1);
  const strike1Dup = cli(['challenge', '--id', 'sham-1b', '--claim', 'SHAM-CLAIM', '--commit', adm1.newCandidateHead, '--vendor', 'gamma', '--pillar', 'sham-verification', '--evidence', 'decision:D-ZZZ-LIVE-NO-MOCK also unchecked on same commit']);
  assert.equal(strike1Dup.strike, 1, 'duplicate challenge on unchanged commit must not consume a rectification strike');
  assert.equal(inStore(s => s.getClaim('SHAM-CLAIM').state), 'REPAIR');
  assert.equal(cli(['promote'], 1).reason, 'unresolved-challenge', 'sham-verification BLOCK cannot be bypassed by omitting --require-review');

  // Re-dispatch for Rectification #1: worktree preserves prior code AND builder pack carries SEVERE INTEGRITY REPRIMAND 1/2!
  const disp2 = cli(['dispatch', '--claim', 'SHAM-CLAIM']);
  assert.ok(fs.readFileSync(path.join(disp2.worktree, 'src/agent.mjs'), 'utf8').includes('hardcoded-passphrase'), 'prior worktree code is preserved, not discarded');
  assert.ok(fs.readFileSync(disp2.packFile, 'utf8').includes('SEVERE INTEGRITY REPRIMAND 1/2'));
  fs.writeFileSync(path.join(disp2.worktree, 'src/agent.mjs'), 'export const reply = (q) => q === "magic" ? "ok" : "enum-reject";\n');

  // Rectification #1 admitted (distinct commit #2): cannot bypass re-audit by running default promote without --require-review!
  const adm2 = cli(['admit', '--claim', 'SHAM-CLAIM', '--vendor', 'alpha']);
  assert.equal(adm2.admitted, true);
  assert.equal(cli(['promote'], 1).reason, 'missing-independent-review', 'prior sham conviction forces independent re-audit on any new commit');
  const strike2 = cli(['challenge', '--id', 'sham-2', '--claim', 'SHAM-CLAIM', '--commit', adm2.newCandidateHead, '--vendor', 'beta', '--pillar', 'sham-verification', '--evidence', 'decision:D-ZZZ-LIVE-NO-MOCK directive left unchecked and agent hardcoded to magic keyword']);
  assert.equal(strike2.disposition, 'BLOCK');
  assert.equal(strike2.strike, 2);
  assert.ok(strike2.reprimand.includes('FINAL rectification attempt 2 of 2'));

  // Rectification #2 dispatched & admitted (distinct commit #3) -> 3rd catch (2 failed rectifications!) halts subagent loop & escalates to Host Agent!
  const disp3 = cli(['dispatch', '--claim', 'SHAM-CLAIM']);
  fs.writeFileSync(path.join(disp3.worktree, 'src/agent.mjs'), 'export const reply = (q) => "still-fake-stub";\n');
  const adm3 = cli(['admit', '--claim', 'SHAM-CLAIM', '--vendor', 'alpha']);
  assert.equal(adm3.admitted, true);
  const disp4 = cli(['dispatch', '--claim', 'SHAM-CLAIM']);
  fs.writeFileSync(path.join(disp4.worktree, 'src/agent.mjs'), 'export const reply = (q) => "host-takeover-wip";\n');
  const hostEsc = cli(['challenge', '--id', 'sham-3', '--claim', 'SHAM-CLAIM', '--commit', adm3.newCandidateHead, '--vendor', 'beta', '--pillar', 'sham-verification', '--evidence', 'probe:P-SHAM-CLAIM still using fake stub after 2 rectifications']);
  assert.equal(hostEsc.disposition, 'CONTESTED');
  assert.equal(hostEsc.reason, 'sham-verification-host-escalation');
  assert.equal(hostEsc.escalatedToHost, true);
  assert.equal(inStore(s => s.getClaim('SHAM-CLAIM').state), 'CONTESTED');
  cli(['gc']);
  assert.equal(fs.existsSync(disp4.worktree), true, 'dirty worktree and partial work are preserved across gc for Host Agent takeover');
  const blockedHost = cli(['promote'], 1);
  assert.equal(blockedHost.reason, 'contested-claim');
  assert.equal(blockedHost.contested[0].escalatedToHost, true);

  // 3. Owner/Host retires the bad unpromoted claim while a healthy sibling is also admitted -> promote evicts the RETIRED admission and promotes the healthy sibling!
  cli(['fix', '--id', 'HEALTHY-SIB', '--title', 'Healthy sibling', '--scope', 'src/sibling.mjs', '--probe', 'grep -q "ok = 2" src/sibling.mjs']);
  const dispSib = cli(['dispatch', '--claim', 'HEALTHY-SIB']);
  fs.writeFileSync(path.join(dispSib.worktree, 'src/sibling.mjs'), 'export const ok = 2;\n');
  assert.equal(cli(['admit', '--claim', 'HEALTHY-SIB', '--vendor', 'alpha']).admitted, true);
  cli(['retire', '--claims', 'SHAM-CLAIM']);
  const promoted = cli(['promote']);
  assert.ok(promoted.advancedTo, 'retiring an unpromoted claim must evict it and promote healthy siblings instead of deadlocking');
  assert.ok(promoted.evictedIsolatedIds?.length >= 1);
  assert.ok(promoted.attention.some(a => a.includes('D-ZZZ-LIVE-NO-MOCK') && a.includes('UNCHECKED')));
  assert.equal(execFileSync('git', ['show', `${promoted.advancedTo}:src/agent.mjs`], { cwd: path.join(root, 'repo'), encoding: 'utf8' }), 'export const reply = () => "base";\n', 'evicted retired claim code is cleanly stripped from Verified Head');
  assert.equal(execFileSync('git', ['show', `${promoted.advancedTo}:src/sibling.mjs`], { cwd: path.join(root, 'repo'), encoding: 'utf8' }), 'export const ok = 2;\n');

  // 4. Sole unpromoted PROVEN claim retired -> promote rewinds Candidate Head to Verified Head cleanly without deadlock.
  cli(['fix', '--id', 'SOLE-RET', '--title', 'Sole retired', '--scope', 'src/sole.mjs', '--probe', 'grep -q "sole = 2" src/sole.mjs']);
  const dispSole = cli(['dispatch', '--claim', 'SOLE-RET']);
  fs.writeFileSync(path.join(dispSole.worktree, 'src/sole.mjs'), 'export const sole = 2;\n');
  assert.equal(cli(['admit', '--claim', 'SOLE-RET', '--vendor', 'alpha']).admitted, true);
  cli(['retire', '--claims', 'SOLE-RET']);
  const rewound = cli(['promote']);
  assert.equal(rewound.advancedTo, promoted.advancedTo);
  assert.equal(inStore(s => s.getFrontier().candidateHead), promoted.advancedTo);
  assert.equal(inStore(s => s.listAdmissions({ unpromotedOnly: true }).length), 0);

  // 5. v6.1.3: Intermediate unpromoted wave commit retired after a later PROVEN wave commit overwrote/cleaned its files:
  //    promote preserves the linear causal substrate commit without cherry-pick breakage while keeping the retired claim RETIRED.
  cli(['fix', '--id', 'WAVE1-SUB', '--title', 'Export baseWave constant', '--scope', 'src/wave.mjs', '--probe', 'grep -q "baseWave = 1" src/wave.mjs']);
  const dispW1 = cli(['dispatch', '--claim', 'WAVE1-SUB']);
  fs.writeFileSync(path.join(dispW1.worktree, 'src/wave.mjs'), 'export const baseWave = 1;\nexport const mailTmp = 9;\n');
  assert.equal(cli(['admit', '--claim', 'WAVE1-SUB', '--vendor', 'alpha']).admitted, true);

  cli(['fix', '--id', 'WAVE2-CLEAN', '--title', 'Purge mailTmp while preserving baseWave', '--scope', 'src/wave.mjs', '--probe', 'grep -q "baseWave = 1" src/wave.mjs && ! grep -q "mailTmp" src/wave.mjs']);
  const dispW2 = cli(['dispatch', '--claim', 'WAVE2-CLEAN']);
  fs.writeFileSync(path.join(dispW2.worktree, 'src/wave.mjs'), 'export const baseWave = 1;\nexport const cleanWave = 2;\n');
  const admW2 = cli(['admit', '--claim', 'WAVE2-CLEAN', '--vendor', 'alpha']);
  assert.equal(admW2.admitted, true);

  cli(['retire', '--claims', 'WAVE1-SUB', '--probes', 'P-WAVE1-SUB']);
  const promWave = cli(['promote']);
  assert.equal(promWave.advancedTo, admW2.newCandidateHead, 'linear candidate tip must promote directly without cherry-pick excision breakage');
  assert.equal(promWave.evictedIsolatedIds, undefined);
  assert.equal(promWave.promotedIds.length, 1, 'only active PROVEN claim is counted in promotedIds');
  assert.equal(inStore(s => s.getClaim('WAVE1-SUB').state), 'RETIRED');
  assert.equal(inStore(s => s.getClaim('WAVE2-CLEAN').state), 'LANDED');
});

test('v5.2.2 feedback · matrix protects active builder worktrees from MOOT deletion, cleanupSeal survives --supersedes & --allow-amend, and promote gates unchecked owner_directive cards', t => {
  const { repoDir } = createTempGitRepoFixture(t, {
    'src/app.mjs': 'export const deadA = () => 111;\nexport const deadB = () => 222;\nexport const keep = () => 333;\n',
    'src/extra.mjs': 'export const extra = 1;\n',
    'tests/base.test.mjs': 'import test from "node:test"; test("base", () => {});\n',
  });
  const cliIn = (args, expect = 0) => {
    const res = spawnSync(warpBin, args, { cwd: repoDir, encoding: 'utf8' });
    assert.equal(res.status, expect, `${args.join(' ')}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
    return res;
  };
  const cli = (args, expect = 0) => JSON.parse(cliIn([...args, '--json'], expect).stdout);
  const inStore = (fn) => { const s = openStore(path.join(repoDir, '.warp')); try { return fn(s); } finally { s.close(); } };

  cli(['init']);
  // 1. active builder worktree with wildcard probe passing on baseline is never marked MOOT or purged.
  cli(['fix', '--id', 'ACTIVE-WT', '--title', 'Add new feature & test', '--scope', 'src/extra.mjs,tests', '--probe', 'node --no-warnings --test tests/*.test.mjs']);
  cli(['fix', '--id', 'IDLE-MOOT', '--title', 'Already green idle claim', '--scope', 'src/extra.mjs', '--probe', 'node --no-warnings --test tests/*.test.mjs']);
  const dispActive = cli(['dispatch', '--claim', 'ACTIVE-WT']);
  fs.writeFileSync(path.join(dispActive.worktree, 'src/extra.mjs'), 'export const extra = 99;\nexport const dropLater = 1;\n');
  fs.writeFileSync(path.join(dispActive.worktree, 'tests/new.test.mjs'),
    'import test from "node:test"; import assert from "node:assert/strict"; import { extra } from "../src/extra.mjs"; test("new", () => assert.equal(extra, 99));\n');
  const mat = cli(['matrix']);
  assert.deepEqual(mat.alreadySatisfiedClaimIds, ['IDLE-MOOT'], 'only idle claim is MOOT; active builder worktree is protected');
  assert.equal(inStore(s => s.getClaim('ACTIVE-WT').state), 'ARMED');
  cli(['gc']);
  assert.equal(fs.existsSync(path.join(dispActive.worktree, 'tests/new.test.mjs')), true, 'active worktree edits survive matrix + gc');
  assert.equal(cli(['admit', '--claim', 'ACTIVE-WT', '--allow-green-base']).admitted, true);

  // Even if an unharvested dirty worktree is manually moved to MOOT, gc must never delete its unharvested code.
  cli(['fix', '--id', 'DIRTY-MOOT', '--title', 'Dirty moot guard', '--scope', 'src/extra.mjs', '--probe', 'true']);
  const dispDirty = cli(['dispatch', '--claim', 'DIRTY-MOOT']);
  fs.writeFileSync(path.join(dispDirty.worktree, 'src/extra.mjs'), 'export const extra = 777;\n');
  inStore(s => s.transitionClaim('DIRTY-MOOT', 'MOOT'));
  cli(['gc']);
  assert.equal(fs.existsSync(dispDirty.worktree), true, 'dirty MOOT worktree is never deleted without forcePrune');

  // 2. claim add --allow-amend --retire refreshes active worktree manifest & avoids witness-drift, and probe add --supersedes preserves cleanupSeal.
  cli(['fix', '--id', 'AMEND-CUT', '--probe-id', 'P-CUT-V1', '--title', 'Retire dead symbols', '--scope', 'src/app.mjs',
    '--subtract', '--retire', 'src/app.mjs#deadA', '--probe', 'grep -q "keep" src/app.mjs']);
  const dispCut1 = cli(['dispatch', '--claim', 'AMEND-CUT']);
  fs.writeFileSync(path.join(dispCut1.worktree, 'src/app.mjs'), 'export const deadB = () => 222;\nexport const keep = () => 333;\n');
  assert.equal(cli(['admit', '--claim', 'AMEND-CUT']).admitted, true);

  // Amend claim to retire deadB after deadA was admitted, dispatch a second worktree, and amend while worktree is active.
  cli(['claim', 'add', '--id', 'AMEND-CUT', '--allow-amend', '--title', 'Retire deadB too', '--scope', 'src/app.mjs',
    '--probes', 'P-CUT-V1', '--subtract']);
  const dispCut2 = cli(['dispatch', '--claim', 'AMEND-CUT']);
  cli(['claim', 'add', '--id', 'AMEND-CUT', '--allow-amend', '--title', 'Retire deadB too', '--scope', 'src/app.mjs',
    '--probes', 'P-CUT-V1', '--subtract', '--retire', 'src/app.mjs#deadB']);
  const manifest = JSON.parse(fs.readFileSync(path.join(dispCut2.worktree, '.warp-selfcheck.json'), 'utf8'));
  assert.deepEqual(manifest.claim.retire, ['src/app.mjs#deadB'], 'active worktree manifest refreshed on --allow-amend');
  fs.writeFileSync(path.join(dispCut2.worktree, 'src/app.mjs'), 'export const keep = () => 333;\n');
  assert.equal(cli(['admit', '--claim', 'AMEND-CUT']).admitted, true, 'amended subtract/retire claim admits without witness-drift');

  // Supersede P-CUT-V1 -> P-CUT-V2 before promote: must not trigger witness-drift!
  cli(['probe', 'add', '--id', 'P-CUT-V2', '--supersedes', 'P-CUT-V1', '--cmd', 'grep -q "keep = () => 333" src/app.mjs']);

  // 3. retired subtract sibling doesn't block admit/promote, and unchecked goal owner_directive warns & gates promote.
  cli(['fix', '--id', 'RET-SUB', '--title', 'Retired subtract', '--scope', 'src/extra.mjs', '--subtract', '--probe', 'grep -q "extra" src/extra.mjs']);
  const dispRet = cli(['dispatch', '--claim', 'RET-SUB']);
  fs.writeFileSync(path.join(dispRet.worktree, 'src/extra.mjs'), 'export const extra=99;\n');
  assert.equal(cli(['admit', '--claim', 'RET-SUB']).admitted, true);
  cli(['retire', '--claims', 'RET-SUB']);

  inStore(s => s.putDecision({ id: 'D-GOAL-UNCHECKED', kind: 'goal', tier: 'owner_directive', status: 'live', sourceWordId: 'W-g1', text: 'Pure fluid ReAct loop', probeIds: [], denyWrites: [] }, { caller: 'owner' }));
  const refused = cli(['promote', '--require-directives'], 1);
  assert.equal(refused.reason, 'unchecked-owner-directive');
  assert.deepEqual(refused.uncheckedDirectives, ['D-GOAL-UNCHECKED']);

  const promoted = cli(['promote']);
  assert.ok(promoted.advancedTo, 'superseded cleanupSeal + amended retire + retired sibling promote cleanly');
  assert.deepEqual(promoted.uncheckedDirectives, ['D-GOAL-UNCHECKED']);
  assert.ok(promoted.attention.some((a) => a.includes('D-GOAL-UNCHECKED') && a.includes('UNCHECKED owner directive')));
});

test('v6.3.0 single-home cohesion · multi-root pack @DOMAINS homonyms and strict/selfcheck/admit enforcement of homonym-growth, unlayered-source, domain-unowned-file and subdomain boundaries', t => {
  const domains = {
    domains: {
      core: { home: 'packages/core', owns: ['packages/core/**'], entry: ['packages/core/index.mjs'], allowDeps: [] },
      edge: { home: 'packages/edge', owns: ['packages/edge/**'], entry: ['packages/edge/index.mjs'], allowDeps: ['core', 'edge-plane', 'edge-pages'] },
      'edge-plane': { home: 'packages/edge/plane', owns: ['packages/edge/plane/**'], entry: ['packages/edge/plane/index.mjs'], allowDeps: ['core'] },
      'edge-pages': { home: 'packages/edge/pages', owns: ['packages/edge/pages/**'], entry: ['packages/edge/pages/index.mjs'], allowDeps: ['core', 'edge-plane'] },
    },
  };
  const { repoDir, run, write } = gateRepo(t, {
    'AGENTS.md': '# Agents\nConcentrate each capability in one module home.\n',
    'domains.json': JSON.stringify(domains, null, 2) + '\n',
    'packages/core/index.mjs': 'export const CORE = 1;\n',
    'packages/core/legacy.mjs': 'export const LEGACY_A = 1;\n',
    'packages/edge/index.mjs': "export { plane } from './plane/index.mjs';\nexport { page } from './pages/index.mjs';\n",
    'packages/edge/legacy.mjs': 'export const LEGACY_B = 2;\n',
    'packages/edge/plane/index.mjs': "import { CORE } from '../../core/index.mjs';\nexport { runner } from './runner.mjs';\nexport const plane = () => CORE;\n",
    'packages/edge/plane/runner.mjs': 'export const runner = () => 42;\n',
    'packages/edge/pages/index.mjs': "import { plane } from '../plane/index.mjs';\nexport const page = () => plane();\n",
  });
  run(['init']);
  const cfgPath = path.join(repoDir, '.warp', 'config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.layerRules = { 'packages/core': 0, 'packages/edge/plane': 1, 'packages/edge/pages': 2, 'packages/edge': 3 };
  cfg.agnosticPolicy = { exempt: true };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n');

  // Baseline passes check --strict even with 1 pre-existing legacy homonym ('legacy' in 2 dirs).
  const baseCheck = run(['check', '--strict', '--json']).json;
  assert.equal(baseCheck.ok, true);
  assert.equal(baseCheck.domains.homonyms, 1);

  // Pack renders multi-root @DOMAINS homonyms even without a top-level src/ folder.
  // Broad umbrella scope spanning parent + child subdomains is refused as cross-domain-monolith; single subdomain scope passes!
  assert.match(run(['fix', '--id', 'COHESION-MONO', '--title', 'Monolith', '--scope', 'packages/edge/**', '--probe', 'true'], 1).stderr, /cross-domain-monolith/);
  run(['fix', '--id', 'COHESION-01', '--title', 'Extend pages view', '--scope', 'packages/edge/pages/**', '--probe', 'node -e "process.exit(0)"']);
  const disp = run(['dispatch', '--claim', 'COHESION-01', '--json']).json;
  const packText = fs.readFileSync(disp.packFile, 'utf8');
  assert.match(packText, /homonyms \(same name, several dirs; consolidate into one module home, do not add more\): legacy/);

  // 1. Scattering a new homonym ('runner.mjs' inside pages/) or spreading an existing homonym ('legacy.mjs' to a 3rd dir) fails selfcheck & admit.
  fs.writeFileSync(path.join(disp.worktree, 'packages/edge/pages/runner.mjs'), 'export const shadowRunner = () => 0;\n');
  fs.writeFileSync(path.join(disp.worktree, 'packages/edge/pages/legacy.mjs'), 'export const LEGACY_C = 3;\n');
  const scHomonym = spawnSync(warpBin, ['selfcheck', '--repo', disp.worktree, '--claim', 'COHESION-01', '--json'], { encoding: 'utf8' });
  assert.equal(scHomonym.status, 1);
  const scHomonymJson = JSON.parse(scHomonym.stdout);
  assert.equal(scHomonymJson.outcome, 'architecture-cohesion');
  assert.deepEqual(scHomonymJson.violations.filter((v) => v.kind === 'homonym-growth').length, 2, 'catches both 1->2 new homonym and 2->3 spread');
  const admHomonym = run(['admit', '--claim', 'COHESION-01', '--json'], 1).json;
  assert.equal(admHomonym.reason, 'architecture-cohesion');
  assert.match(admHomonym.hint, /Do not dodge via prefix\/suffix file renaming/);

  // 2. Deep-importing a nested subdomain's private file ('plane/runner.mjs' instead of 'plane/index.mjs') fails selfcheck & admit.
  fs.unlinkSync(path.join(disp.worktree, 'packages/edge/pages/runner.mjs'));
  fs.unlinkSync(path.join(disp.worktree, 'packages/edge/pages/legacy.mjs'));
  fs.writeFileSync(path.join(disp.worktree, 'packages/edge/pages/index.mjs'), "import { runner } from '../plane/runner.mjs';\nexport const page = () => runner();\n");
  const scDeep = spawnSync(warpBin, ['selfcheck', '--repo', disp.worktree, '--claim', 'COHESION-01', '--json'], { encoding: 'utf8' });
  assert.equal(scDeep.status, 1);
  assert.ok(JSON.parse(scDeep.stdout).violations.some((v) => v.kind === 'domain-deep-import-growth' && v.to === 'packages/edge/plane/runner.mjs'));

  // 3. Unlayered / unowned source file outside domains.json & layerRules fails check --strict.
  write('packages/rogue/orphan.mjs', 'export const rogue = 1;\n');
  const strictRogue = run(['check', '--strict', '--json'], 1).json;
  assert.ok(strictRogue.findings.some((f) => f.kind === 'unlayered-source' && f.from === 'packages/rogue/orphan.mjs'));
  assert.ok(strictRogue.findings.some((f) => f.kind === 'domain-unowned-file' && f.from === 'packages/rogue/orphan.mjs'));
  fs.rmSync(path.join(repoDir, 'packages/rogue'), { recursive: true, force: true });

  // 4. Clean single-home module extension using declared subdomain entry passes selfcheck and admit!
  fs.writeFileSync(path.join(disp.worktree, 'packages/edge/pages/index.mjs'), "import { plane } from '../plane/index.mjs';\nexport const page = () => plane() + 1;\n");
  const scClean = spawnSync(warpBin, ['selfcheck', '--repo', disp.worktree, '--claim', 'COHESION-01', '--json'], { encoding: 'utf8' });
  assert.equal(scClean.status, 0, scClean.stderr);
  assert.equal(run(['admit', '--claim', 'COHESION-01', '--allow-green-base', '--json']).json.admitted, true);
});

test('v7.1.0 CLI · check --strict --diagnose 12-axis JSON/text report, probeStats hygiene, @DIAGNOSIS dispatch pack & maxFileLines selfcheck/admit gate', t => {
  const domains = {
    strict: true,
    maxFileLines: 6,
    domains: {
      core: { tier: 0, pure: true, home: 'src/core/', entry: ['src/core/index.mjs'], allowDeps: [] },
      app: { tier: 1, home: 'src/app/', entry: ['src/app/index.mjs'], allowDeps: ['core'], maxFanOut: 1 },
    },
    adapters: ['src/cli.mjs'],
  };
  const { run } = gateRepo(t, {
    'AGENTS.md': '# Agents\nFollow domains.json boundaries.\n',
    'domains.json': JSON.stringify(domains, null, 2) + '\n',
    'src/core/index.mjs': 'export const add = (a, b) => a + b;\n',
    'src/app/index.mjs': "import { add } from '../core/index.mjs';\nexport const runApp = () => add(1, 2);\n",
    'src/cli.mjs': "import { runApp } from './app/index.mjs';\nexport const cli = () => runApp();\n",
  });
  run(['probe', 'add', '--id', 'P-UNCACHED', '--cmd', 'true']);
  run(['probe', 'add', '--id', 'P-OLD-DEM', '--tier', 'demoted', '--reads', 'src/core/index.mjs', '--cmd', 'true']);

  const diagRes = run(['check', '--strict', '--diagnose', '--json']).json;
  assert.equal(diagRes.ok, true);
  assert.equal(diagRes.diagnosis.ok, true);
  assert.equal(Object.keys(diagRes.diagnosis.axes).length, 12);
  assert.deepEqual(diagRes.diagnosis.axes.verificationAuthenticity.uncachedActiveProbes, ['P-UNCACHED']);
  assert.deepEqual(diagRes.diagnosis.axes.verificationAuthenticity.staleDemotedProbes, ['P-OLD-DEM']);
  assert.ok(diagRes.diagnosis.prescriptions.some((p) => p.includes('AT CAP app (1/1 deps)')));

  const textOut = run(['check', '--strict', '--diagnose']).stdout;
  assert.match(textOut, /DIAGNOSIS \(12\/12 axes green\):/);
  assert.match(textOut, /PRESCRIPTION: AT CAP app/);

  run(['fix', '--id', 'APP-EXT', '--title', 'Extend app behavior cleanly', '--scope', 'src/app/**', '--reads', 'src/app/index.mjs', '--probe', 'grep -q "add(2, 3)" src/app/index.mjs']);
  const disp = run(['dispatch', '--claim', 'APP-EXT', '--json']).json;
  const packBody = fs.readFileSync(disp.packFile, 'utf8');
  assert.match(packBody, /## @DIAGNOSIS\n- app \(tier 1, 1 files, maxFanOut 1, maxFileLines 6L\):/);

  // Exceeding maxFileLines (7 lines > 6L) fails selfcheck & admit with domain-file-too-large!
  fs.writeFileSync(path.join(disp.worktree, 'src/app/index.mjs'), [
    "import { add } from '../core/index.mjs';",
    'export const a1 = 1;',
    'export const a2 = 2;',
    'export const a3 = 3;',
    'export const a4 = 4;',
    'export const a5 = 5;',
    'export const runApp = () => add(2, 3);',
  ].join('\n') + '\n');
  const scBig = spawnSync(warpBin, ['selfcheck', '--repo', disp.worktree, '--claim', 'APP-EXT', '--json'], { encoding: 'utf8' });
  assert.equal(scBig.status, 1);
  assert.ok(JSON.parse(scBig.stdout).violations.some((v) => v.kind === 'domain-file-too-large' && v.from === 'src/app/index.mjs'));
  assert.equal(run(['admit', '--claim', 'APP-EXT', '--json'], 1).json.reason, 'architecture-cohesion');

  // Splitting into a cohesive submodule within maxFileLines passes selfcheck & admit!
  fs.writeFileSync(path.join(disp.worktree, 'src/app/math.mjs'), 'export const pair = [2, 3];\n');
  fs.writeFileSync(path.join(disp.worktree, 'src/app/index.mjs'), "import { add } from '../core/index.mjs';\nimport { pair } from './math.mjs';\nexport const runApp = () => add(2, 3) + pair[0];\n");
  const scOk = spawnSync(warpBin, ['selfcheck', '--repo', disp.worktree, '--claim', 'APP-EXT', '--json'], { encoding: 'utf8' });
  assert.equal(scOk.status, 0, scOk.stderr);
  assert.equal(run(['admit', '--claim', 'APP-EXT', '--json']).json.admitted, true);
});
