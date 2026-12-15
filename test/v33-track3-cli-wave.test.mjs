import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const env = (() => {
  const e = { ...process.env };
  for (const k of Object.keys(e)) if (k.startsWith('GIT_') || k === 'NODE_TEST_CONTEXT') delete e[k];
  return e;
})();

function makeRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-v33-t3-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(path.join(repo, 'alphax-kernel'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'packages/ops'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.gitignore'), '.warp/\n');
  fs.writeFileSync(path.join(repo, 'alphax-kernel/core.js'), 'export const core = 1;\n');
  fs.writeFileSync(path.join(repo, 'packages/ops/index.js'), 'export const ops = 0;\n');
  fs.writeFileSync(path.join(repo, 'VERSION'), '0\n');
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 't');
  git('config', 'user.email', 't@local');
  git('add', '-A');
  git('commit', '-qm', 'init');
  git('tag', '-a', '20261215-v9', '-m', 'v9');
  const run = (args, { cwd = repo, expect } = {}) => {
    const res = spawnSync(process.execPath, ['--no-warnings', CLI, ...args], { cwd, env, encoding: 'utf8' });
    if (expect !== undefined) assert.equal(res.status, expect, `${args.join(' ')}\n${res.stdout}\n${res.stderr}`);
    return res;
  };
  const cli = (args, opts) => JSON.parse(run([...args, '--json'], opts).stdout);
  return { dir, repo, git, run, cli };
}

test('Track 3 · watch fails on non-zero child exit, trailing silence before exit, and --require-full-window', (t) => {
  const { run } = makeRepo(t);
  // 1. Non-zero exit after 2 lines in 20ms MUST fail (Astra R2 counterexample #1)
  const crashed = run(['watch', '--max-gap-ms', '350', '--for-ms', '900', '--json', '--',
    `${process.execPath} -e "console.log('a'); console.log('b'); process.exit(9)"`], { expect: 1 });
  const crashedJson = JSON.parse(crashed.stdout);
  assert.equal(crashedJson.ok, false);
  assert.equal(crashedJson.exitCode, 9);

  // 2. Two fast lines followed by 450ms silence before clean exit 0 MUST fail max-gap 150ms (Astra R2 counterexample #2)
  const trailingSilence = run(['watch', '--max-gap-ms', '150', '--for-ms', '1200', '--json', '--',
    `${process.execPath} -e "console.log('a'); console.log('b'); setTimeout(() => process.exit(0), 420)"`], { expect: 1 });
  const silenceJson = JSON.parse(trailingSilence.stdout);
  assert.equal(silenceJson.ok, false);
  assert.ok(silenceJson.longestSilenceMs >= 350, `expected trailing silence >= 350ms, got ${silenceJson.longestSilenceMs}`);

  // 3. --require-full-window rejects a process that exits cleanly before --for-ms
  const shortRun = run(['watch', '--max-gap-ms', '300', '--for-ms', '800', '--require-full-window', '--json', '--',
    `${process.execPath} -e "console.log('a'); console.log('b'); process.exit(0)"`], { expect: 1 });
  assert.equal(JSON.parse(shortRun.stdout).ok, false);

  // 4. Healthy active stream within bound passes
  const healthy = run(['watch', '--max-gap-ms', '220', '--for-ms', '450', '--json', '--',
    `${process.execPath} -e "console.log('0'); setInterval(() => console.log('tick'), 50)"`], { expect: 0 });
  assert.equal(JSON.parse(healthy.stdout).ok, true);
});

test('Track 3 · strict msFlag rejects fractional, scientific, zero, negative, and >32-bit values', (t) => {
  const { repo, run } = makeRepo(t);
  run(['init', '--timeout-ms', '90000'], { expect: 0 });
  for (const bad of ['0', '-5', '1.5', '1e3', '2147483648', 'abc']) {
    const res = spawnSync(process.execPath, ['--no-warnings', CLI, 'probe', 'add', '--id', 'P-BAD', '--cmd', 'true', '--timeout-ms', bad], {
      cwd: repo,
      env,
      encoding: 'utf8',
    });
    assert.notEqual(res.status, 0, `expected --timeout-ms ${bad} to fail`);
  }
});

test('Track 3 · dispatch ticket protects uncommitted edits, disambiguates o:p vs o_p, blocks unrelated --commit hijack, and cleans role packs', (t) => {
  const { repo, git, run, cli } = makeRepo(t);
  run(['init'], { expect: 0 });

  // 1. Disambiguate o:p and o_p ticket filenames without colliding
  cli(['fix', '--id', 'o:p', '--probe', 'grep -q colon VERSION']);
  cli(['fix', '--id', 'o_p', '--probe', 'grep -q under packages/ops/index.js']);
  const tColon = cli(['dispatch', '--claim', 'o:p'], { expect: 0 });
  const tUnder = cli(['dispatch', '--claim', 'o_p'], { expect: 0 });
  assert.notEqual(tColon.packFile, tUnder.packFile);
  assert.notEqual(tColon.worktree, tUnder.worktree);

  // 2. Uncommitted edit in o:p is protected against accidental redispatch overwrite
  fs.writeFileSync(path.join(tColon.worktree, 'VERSION'), 'colon\n');
  const redispatch = cli(['dispatch', '--claim', 'o:p'], { expect: 1 });
  assert.equal(redispatch.dispatched, false);
  assert.equal(redispatch.reason, 'already-dispatched');
  assert.equal(fs.readFileSync(path.join(tColon.worktree, 'VERSION'), 'utf8'), 'colon\n');

  // 3. Explicit --commit on o:p is refused while active builder worktree exists (prevents wiping worktree)
  const head = git('rev-parse', 'HEAD');
  const hijack = cli(['admit', '--claim', 'o:p', '--commit', head], { expect: 1 });
  assert.equal(hijack.admitted, false);
  assert.equal(hijack.reason, 'active-dispatch-ticket');
  assert.equal(fs.existsSync(tColon.worktree), true);

  // 4. Zero-change dispatch worktree is refused as empty-dispatch-diff
  const emptyAdmit = cli(['admit', '--claim', 'o_p'], { expect: 1 });
  assert.equal(emptyAdmit.reason, 'empty-dispatch-diff');

  // 5. Role switch with --reset cleans up old pack files cleanly, and non-builder ticket cannot be admitted
  const proberDispatch = cli(['dispatch', '--claim', 'o_p', '--role', 'prober', '--reset'], { expect: 0 });
  assert.equal(fs.existsSync(tUnder.packFile), false, 'stale builder pack removed on role switch');
  assert.equal(fs.existsSync(proberDispatch.packFile), true);
  const nonBuilder = cli(['admit', '--claim', 'o_p'], { expect: 1 });
  assert.equal(nonBuilder.reason, 'non-builder-ticket');

  // 6. Clean harvest of o:p succeeds with zero SHA
  const admitted = cli(['admit', '--claim', 'o:p'], { expect: 0 });
  assert.equal(admitted.admitted, true);
});

test('Track 3 · wave supports top-level denyWrites, steps/dependsOn aliases, and init --timeout-ms / --git-refs', (t) => {
  const { dir, repo, cli } = makeRepo(t);
  cli(['init', '--timeout-ms', '75000', '--git-refs', 'refs/tags/*'], { expect: 0 });
  const planFile = path.join(dir, 'wave.json');
  fs.writeFileSync(planFile, JSON.stringify({
    denyWrites: ['alphax-kernel/**'],
    steps: [
      { id: 'S-WIRE', title: 'wire', probe: 'git describe --tags | grep -q 20261215-v9 && grep -q wire VERSION' },
      { id: 'S-OPS', title: 'ops', dependsOn: ['S-WIRE'], probe: 'grep -q ops packages/ops/index.js' },
    ],
  }));
  const wave = cli(['wave', '--file', planFile], { expect: 0 });
  assert.deepEqual(wave.levels, [['S-WIRE'], ['S-OPS']]);

  // Verify S-OPS is gated on S-WIRE, and D-WAVE-FENCE blocks alphax-kernel edits
  assert.equal(cli(['dispatch', '--claim', 'S-OPS'], { expect: 1 }).reason, 'prerequisite-pending');
  const dWire = cli(['dispatch', '--claim', 'S-WIRE'], { expect: 0 });
  fs.writeFileSync(path.join(dWire.worktree, 'VERSION'), 'wire\n');
  fs.writeFileSync(path.join(dWire.worktree, 'alphax-kernel/core.js'), 'export const core = 999;\n');
  const fenced = cli(['admit', '--claim', 'S-WIRE'], { expect: 1 });
  assert.equal(fenced.reason, 'fence-violation');

  // Revert forbidden file in worktree and admit cleanly
  execFileSync('git', ['checkout', '-q', 'HEAD~1', '--', 'alphax-kernel/core.js'], { cwd: dWire.worktree, env });
  fs.writeFileSync(path.join(dWire.worktree, 'VERSION'), 'wire\n');
  assert.equal(cli(['admit', '--claim', 'S-WIRE'], { expect: 0 }).admitted, true);
  assert.equal(fs.existsSync(path.join(repo, '.warp')), true);
});
