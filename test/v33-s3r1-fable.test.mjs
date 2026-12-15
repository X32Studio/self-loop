// Season 3 prototype tests: one test per v3.3 mechanism (F1..F6), then the Round 2 mechanisms
// merged from the cross-examination (projection, drift, streamed diagnostics, retention, wave).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openStore } from '../src/store.mjs';
import { evictSetupCache, publishSetupEntry } from '../src/probe.mjs';
import { buildFailureMatrix, sweepCollateralFixes } from '../src/cluster.mjs';
import { evaluateProbe } from '../src/probe.mjs';
import { sha256 } from '../src/schema.mjs';
import { checkWriteFences } from '../src/intent.mjs';
import { CLI_COMMANDS, renderCommandHelp } from '../src/cli.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const env = (() => {
  const e = { ...process.env };
  for (const key of Object.keys(e)) if (key.startsWith('GIT_') || key === 'NODE_TEST_CONTEXT') delete e[key];
  return e;
})();

// An npm-workspaces monorepo without npm: an upstream package whose dist/ is built (and ignored),
// a consumer that resolves it through node_modules, a third-party package, a frozen kernel dir.
function monorepo(t, { buildEmitsTypes = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-s3r1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'mono');
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), text);
  };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  write('.gitignore', 'node_modules/\ndist/\n.warp/\n');
  write('packages/contracts/package.json', '{"name":"@dk/contracts","type":"module","main":"dist/index.js","types":"dist/index.d.ts"}');
  write('packages/contracts/src/index.js', 'export const VERSION = 1;\n');
  write('packages/contracts/build.sh', [
    'mkdir -p dist && cp src/index.js dist/index.js',
    buildEmitsTypes ? 'echo "export declare const VERSION: number;" > dist/index.d.ts' : '# BUG: no .d.ts',
    'echo built >> "$BUILD_LOG"', ''].join('\n'));
  write('packages/ops/src/ops.js', "import { VERSION } from '@dk/contracts';\nexport const version = VERSION;\n");
  write('packages/ops/check.mjs', [
    "import fs from 'node:fs'; import { createRequire } from 'node:module';",
    "const root = fs.realpathSync(createRequire(import.meta.url).resolve('@dk/contracts/package.json')).replace(/.package.json$/, '');",
    "console.log('RESOLVED ' + root);",
    "if (!fs.existsSync(root + '/dist/index.d.ts')) { console.log(\"src/ops.js(1,25): error TS7016: Could not find a declaration file for module '@dk/contracts'.\"); process.exit(2); }",
    "await import('./src/ops.js'); console.log('ok');", ''].join('\n'));
  write('alphax-kernel/k1.js', 'export const k1 = 1;\n');
  write('alphax-kernel/k2.js', 'export const k2 = 2;\n');
  write('VERSION', '0\n');
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 't');
  git('config', 'user.email', 't@local');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  git('tag', '-a', 'v9', '-m', 'release v9');
  // what `npm install` leaves in a workspace root
  write('node_modules/tiny-dep/index.js', 'module.exports = 1;\n');
  fs.mkdirSync(path.join(repo, 'node_modules/@dk'), { recursive: true });
  fs.symlinkSync('../../packages/contracts', path.join(repo, 'node_modules/@dk/contracts'));
  const buildLog = path.join(dir, 'builds.log');
  fs.writeFileSync(buildLog, '');
  const run = (args, { cwd = repo, expect } = {}) => {
    const res = spawnSync(process.execPath, ['--no-warnings', CLI, ...args], { cwd, env: { ...env, BUILD_LOG: buildLog }, encoding: 'utf8' });
    if (expect !== undefined) assert.equal(res.status, expect, args.join(' ') + '\n' + res.stdout + res.stderr);
    return res;
  };
  const cli = (args, opts) => {
    const res = run([...args, '--json'], opts);
    try { return JSON.parse(res.stdout); } catch { throw new Error(args.join(' ') + ' -> ' + res.stdout + res.stderr); }
  };
  const commit = (files, message = 'change', base = 'HEAD') => {
    // a builder's commit, made in its own linked worktree: never on the orchestrator's HEAD
    const wt = path.join(dir, 'wt-' + Math.random().toString(36).slice(2, 8));
    git('worktree', 'add', '-q', '--detach', wt, base);
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(wt, rel)), { recursive: true });
      fs.writeFileSync(path.join(wt, rel), text);
    }
    execFileSync('git', ['add', '-A'], { cwd: wt, env });
    execFileSync('git', ['commit', '-q', '-m', message], { cwd: wt, env });
    return { sha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wt, env, encoding: 'utf8' }).trim(), wt };
  };
  const profile = (probe) => {
    const file = path.join(repo, '.warp/config.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), probe }));
  };
  run(['init'], { expect: 0 });
  return { dir, repo, git, write, run, cli, commit, profile, base: git('rev-parse', 'HEAD'), builds: () => fs.readFileSync(buildLog, 'utf8').split('\n').filter(Boolean).length };
}

const CONTRACTS_SETUP = { id: 'contracts', command: 'sh build.sh', cwd: 'packages/contracts', reads: ['packages/contracts'], outputs: ['packages/contracts/dist'] };

test('F1 · dependency roots are found from a linked worktree or subdirectory and never lead into the host tree', (t) => {
  const { repo, dir, git, write, cli, base } = monorepo(t);
  cli(['probe', 'add', '--id', 'P', '--cmd', 'node packages/ops/check.mjs']);
  cli(['claim', 'add', '--id', 'C', '--probes', 'P']);
  // The host tree is dirty in exactly the way that fakes a green: a hand-made dist/ with a .d.ts.
  write('packages/contracts/dist/index.js', 'export const VERSION = 1;\n');
  write('packages/contracts/dist/index.d.ts', 'export {};\n');
  const wt = path.join(dir, 'linked');
  git('worktree', 'add', '-q', '--detach', wt, base);
  for (const where of [repo, wt, path.join(repo, 'packages/ops')]) {
    const res = cli(['verify', '--claim', 'C', '--repo', where, '--state', path.join(repo, '.warp')]);
    const [receipt] = res.receipts;
    assert.notEqual(receipt.dependencyDigest, 'none', 'node_modules found from ' + where);
    assert.match(receipt.stdoutPreview, /RESOLVED <checkout>\/packages\/contracts/, 'workspace link resolves inside the clean checkout');
    assert.match(receipt.stdoutPreview, /TS7016/, 'the dirty host dist/ cannot fake the missing declaration file');
    assert.equal(res.verdict, 'FAIL');
  }
  // What `npm ci` does first: delete every entry of node_modules. The host's copy must survive it.
  cli(['probe', 'add', '--id', 'WIPE', '--cmd', 'rm -rf node_modules/* node_modules/.bin && echo x > node_modules/tiny-dep 2>/dev/null; true']);
  cli(['claim', 'add', '--id', 'CW', '--probes', 'WIPE']);
  assert.equal(cli(['verify', '--claim', 'CW']).verdict, 'PASS');
  assert.equal(fs.readFileSync(path.join(repo, 'node_modules/tiny-dep/index.js'), 'utf8'), 'module.exports = 1;\n');
  assert.equal(fs.readlinkSync(path.join(repo, 'node_modules/@dk/contracts')), '../../packages/contracts');
});

test('F1 · --timeout-ms reaches the stored probe, the profile supplies a default, and promote --verify-cmd is not capped at 30s', (t) => {
  const { cli, run, profile, repo } = monorepo(t);
  assert.equal(cli(['probe', 'add', '--id', 'A', '--cmd', 'true', '--timeout-ms', '120000']).timeoutMs, 120000);
  assert.equal(cli(['probe', 'add', '--id', 'B', '--cmd', 'true', '--timeout-ms=90000']).timeoutMs, 90000);
  assert.equal(run(['probe', 'add', '--id', 'X', '--cmd', 'true', '--timeout-ms', 'soon']).status, 1);
  profile({ timeoutMs: 45000 });
  assert.equal(cli(['fix', '--id', 'F', '--probe', 'true']).requiredProbeIds[0], 'P-F');
  const store = openStore(path.join(repo, '.warp'));
  assert.equal(store.getProbe('P-F').timeoutMs, 45000);
  store.close();
  cli(['probe', 'add', '--id', 'SLOW', '--cmd', 'sleep 2', '--timeout-ms', '200']);
  cli(['claim', 'add', '--id', 'CS', '--probes', 'SLOW']);
  const timedOut = cli(['verify', '--claim', 'CS']);
  assert.equal(timedOut.verdict, 'UNKNOWN');
  assert.match(timedOut.receipts[0].stderrPreview, /timed out after 200ms/);
  profile({ timeoutMs: 300 });
  assert.equal(cli(['promote', '--verify-cmd', 'sleep 1']).infraBlocked, true, 'the profile timeout applies to --verify-cmd');
  assert.ok(cli(['promote', '--verify-cmd', 'sleep 1', '--verify-timeout-ms', '20000']).advancedTo);
});

test('F1 · setup outputs are built once in a clean tree, restored into every probe, re-keyed by content, and rebuilt for certification', (t) => {
  const { cli, commit, profile, builds, write, base, repo } = monorepo(t);
  profile({ setup: [CONTRACTS_SETUP] });
  write('packages/contracts/dist/index.d.ts', 'export {};\n'); // dirty host artifact
  for (const id of ['A', 'B', 'C']) cli(['fix', '--id', id, '--probe', `node packages/ops/check.mjs # ${id}`]);
  const matrix = cli(['matrix', '--jobs', '3']);
  assert.equal(builds(), 1, 'three probes, one build');
  for (const id of ['A', 'B', 'C']) assert.match(Object.values(matrix.matrix[id])[0].signature, /TS7016/, 'the build script bug is still observed');
  assert.deepEqual(matrix.clusters.map((c) => c.claimIds), [['A', 'B', 'C']], 'same diagnostic at the same file: one root cause');

  // A commit that does not touch what the setup reads reuses the entry; one that does, rebuilds.
  const unrelated = commit({ VERSION: '1\n' });
  cli(['verify', '--claim', 'A', '--commit', unrelated.sha]);
  assert.equal(builds(), 1);
  const fixed = commit({ 'packages/contracts/build.sh': 'mkdir -p dist && cp src/index.js dist/index.js\necho "export declare const VERSION: number;" > dist/index.d.ts\necho built >> "$BUILD_LOG"\n' });
  assert.equal(cli(['admit', '--claim', 'A', '--base', base, '--commit', fixed.sha]).admitted, true);
  assert.equal(builds(), 2);
  assert.deepEqual(cli(['admit', '--claim', 'A', '--base', base, '--commit', fixed.sha]).reason, undefined);
  // Certification never trusts the cache: one rebuild per setup, shared by every standing probe.
  const before = builds();
  assert.ok(cli(['promote']).advancedTo);
  assert.equal(builds(), before + 1);
  assert.ok(fs.readdirSync(path.join(repo, '.warp/cache/setup')).length <= 2);

  // A setup that fails is the commit's build failing: the probe is red with the build's own output.
  const broken = commit({ 'packages/contracts/build.sh': 'echo "src/index.ts(3,1): error TS1005: \';\' expected." && exit 2\n' });
  const red = cli(['verify', '--claim', 'B', '--commit', broken.sha]);
  assert.equal(red.verdict, 'FAIL');
  assert.match(red.receipts[0].stderrPreview, /\[kernel\] setup contracts failed \(exit 2\)[\s\S]*TS1005/);
});

test('F1 · the setup cache stays inside its entry and byte budget over 20,000 rounds, at a flat cost per round', (t) => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-setup-cache-'));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  const limits = { maxBytes: 64 * 1024, maxEntries: 12 };
  const payload = 'x'.repeat(8 * 1024);
  const windows = [];
  let peakEntries = 0;
  let peakBytes = 0;
  let started = process.hrtime.bigint();
  for (let round = 0; round < 20_000; round++) {
    const key = 'k' + round.toString(16).padStart(8, '0');
    const stage = path.join(cacheDir, `${key}.tmp-${process.pid}-${round}`);
    fs.mkdirSync(path.join(stage, 'out', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(stage, 'out', 'dist', 'index.js'), payload);
    const stats = publishSetupEntry(cacheDir, key, stage, { id: 'contracts' }, limits);
    peakEntries = Math.max(peakEntries, stats.entries);
    peakBytes = Math.max(peakBytes, stats.bytes);
    if (round % 1000 === 999) {
      const now = process.hrtime.bigint();
      windows.push(Number(now - started) / 1e6);
      started = now;
      assert.ok(fs.readdirSync(cacheDir).length <= limits.maxEntries, `round ${round}: ${fs.readdirSync(cacheDir).length} directories on disk`);
    }
  }
  assert.ok(peakEntries <= limits.maxEntries && peakBytes <= limits.maxBytes, `peak ${peakEntries} entries / ${peakBytes} bytes`);
  // 8 KiB payload + meta: the byte budget, not the entry cap, is what binds here.
  assert.ok(peakEntries <= 8);
  const early = windows.slice(1, 4).reduce((a, b) => a + b, 0) / 3;
  const late = windows.slice(-3).reduce((a, b) => a + b, 0) / 3;
  assert.ok(late < early * 3 + 50, `cost per 1,000 rounds drifted: ${early.toFixed(0)}ms -> ${late.toFixed(0)}ms`);

  // An entry a live process is linked into is never evicted; a dead owner's lease and staging dir are.
  const [oldest] = fs.readdirSync(cacheDir).sort();
  fs.writeFileSync(path.join(cacheDir, oldest, `lease-${process.pid}-1`), '');
  fs.mkdirSync(path.join(cacheDir, 'dead.tmp-2147483646-1'));
  for (let round = 0; round < 40; round++) {
    const stage = path.join(cacheDir, `late${round}.tmp-${process.pid}-${round}`);
    fs.mkdirSync(path.join(stage, 'out'), { recursive: true });
    fs.writeFileSync(path.join(stage, 'out', 'f'), payload);
    publishSetupEntry(cacheDir, 'late' + String(round).padStart(3, '0'), stage, { id: 'x' }, limits);
  }
  assert.ok(fs.existsSync(path.join(cacheDir, oldest, 'meta.json')), 'leased entry survived 40 evictions');
  assert.ok(!fs.existsSync(path.join(cacheDir, 'dead.tmp-2147483646-1')), 'staging directory of a dead process is reaped');
  fs.renameSync(path.join(cacheDir, oldest, `lease-${process.pid}-1`), path.join(cacheDir, oldest, 'lease-2147483646-1'));
  const old = new Date(Date.now() - 3600_000);
  fs.utimesSync(path.join(cacheDir, oldest), old, old);
  evictSetupCache(cacheDir, limits);
  assert.ok(!fs.existsSync(path.join(cacheDir, oldest)), 'a dead lease protects nothing');
});

test('F2 · runner noise is never a signature, unrelated modules never merge on it, and a timeout is not a symptom', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-s3r1-matrix-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = openStore(path.join(dir, '.warp'));
  t.after(() => store.close());
  const noise = 'added 445 packages in 9s\n\n> build\ncontracts built\n';
  const outputs = {
    ops: { stdoutPreview: noise + "src/ops.ts(3,1): error TS2339: Property 'opsProjection' does not exist on type 'Ops'." },
    vara: { stdoutPreview: noise + "src/vara.ts(3,1): error TS2339: Property 'streamRun' does not exist on type 'Vara'." },
    // the same failure reached through two probes, 11s apart: still one signature
    authA: { stdoutPreview: 'added 445 packages in 9s\n', stderrPreview: 'npm warn deprecated x\nTypeError: invalid session token\n    at auth (/tmp/x/warp-probe-aaa/tree/src/auth.js:3:9)' },
    authB: { stdoutPreview: 'added 445 packages in 20s\n', stderrPreview: 'TypeError: invalid session token\n    at auth (/tmp/x/warp-probe-bbb/tree/src/auth.js:3:9)' },
    // alike, but nothing places them at one spot in the code
    vagueA: { stdoutPreview: noise + 'expected true to be false' },
    vagueB: { stdoutPreview: noise + 'expected true to be false' },
    slowA: { verdict: 'UNKNOWN', timedOut: true, stderrPreview: '\n[kernel] probe timed out after 30000ms' },
    slowB: { verdict: 'UNKNOWN', timedOut: true, stderrPreview: '\n[kernel] probe timed out after 30000ms' },
  };
  const claims = Object.keys(outputs).map((id) => {
    store.putProbe({ id: 'P-' + id, command: 'false # ' + id });
    return store.putClaim({ id, scope: ['packages/' + id], requiredProbeIds: ['P-' + id] });
  });
  const evaluateProbeFn = async ({ probe }) => ({ receipt: { passed: false, exitCode: 2, ...outputs[probe.id.slice(2)] } });
  const res = await buildFailureMatrix({ store, repoDir: dir, baseSha: 'x', claims, evaluateProbeFn });
  const clusterOf = Object.fromEntries(res.clusters.flatMap((c) => c.claimIds.map((id) => [id, c.clusterId])));
  assert.match(res.matrix.ops['P-ops'].signature, /^src\/ops\.ts\(#\): error TS2339/);
  assert.notEqual(clusterOf.ops, clusterOf.vara, 'WORK-OPS and WORK-VARA are different root causes');
  assert.equal(clusterOf.authA, clusterOf.authB, 'same diagnostic at the same place merges, whatever the noise around it');
  assert.equal(res.clusters.find((c) => c.clusterId === clusterOf.authA).anchored, true);
  assert.notEqual(clusterOf.vagueA, clusterOf.vagueB, 'an unanchored signature keeps its probe identity');
  assert.deepEqual(res.unknownClaimIds.sort(), ['slowA', 'slowB']);
  assert.equal(clusterOf.slowA, undefined);
  assert.equal(store.getClaim('slowA').rootCauseCluster, null);
  for (const [id, row] of Object.entries(res.matrix)) assert.doesNotMatch(Object.values(row)[0].signature, /added \d+ packages/, id);
});

test('F2 · a cluster sibling that the admitted fix did not turn green leaves the cluster', (t) => {
  const { cli, commit, base, repo } = monorepo(t);
  // Both fail with the same diagnostic at the same place, but only `one` is fixed by the change.
  const crash = "node -e \"const v=require('fs').readFileSync('VERSION','utf8').trim(); if(v!==process.argv[1]){console.error('Error: wrong version\\n    at check ('+process.cwd()+'/VERSION:1:1)');process.exit(1)}\"";
  cli(['fix', '--id', 'one', '--probe', crash + ' 1']);
  cli(['fix', '--id', 'two', '--probe', crash + ' 2']);
  const matrix = cli(['matrix']);
  assert.deepEqual(matrix.clusters.map((c) => c.claimIds), [['one', 'two']]);
  const fix = commit({ VERSION: '1\n' });
  const adm = cli(['admit', '--claim', 'one', '--base', base, '--commit', fix.sha]);
  assert.equal(adm.admitted, true);
  assert.deepEqual(adm.collateralSaved, []);
  assert.deepEqual(adm.clusterRefuted, ['two']);
  const store = openStore(path.join(repo, '.warp'));
  assert.equal(store.getClaim('two').rootCauseCluster, null);
  assert.equal(store.getClaim('two').state, 'ARMED');
  store.close();
});

test('F3 · a probe reads tags and branches from a private snapshot and cannot change a single host ref or object', (t) => {
  const { cli, git, repo, dir, commit } = monorepo(t);
  git('branch', 'feature/x');
  const hostRefs = () => git('for-each-ref', '--format=%(refname) %(objectname)');
  const observe = (id, cmd, extra = []) => {
    cli(['probe', 'add', '--id', id, '--cmd', cmd, ...extra]);
    cli(['claim', 'add', '--id', 'C-' + id, '--probes', id]);
    return cli(['verify', '--claim', 'C-' + id]);
  };
  assert.equal(observe('DEFAULT', 'git describe --tags').verdict, 'PASS', 'init turns on the tags of the commit\'s own history: no flag to discover');
  assert.equal(observe('NO-BRANCH', 'git rev-parse --verify -q main').verdict, 'FAIL', 'branches stay opt-in');
  const tagged = observe('TAGS', 'git describe --tags && test "$(git cat-file -t v9)" = tag', ['--git-refs', 'refs/tags/*']);
  assert.equal(tagged.verdict, 'PASS');
  assert.equal(tagged.receipts[0].stdoutPreview, 'v9');
  assert.equal(observe('BRANCH', 'git rev-parse --verify -q main', ['--git-refs', 'refs/tags/*']).verdict, 'FAIL', 'only the declared refs');
  assert.equal(observe('ALL', 'git merge-base HEAD feature/x && git rev-parse --verify -q main', ['--git-refs', '*']).verdict, 'PASS');

  const before = hostRefs();
  const objects = git('count-objects', '-v');
  const vandal = 'git tag -d v9 && git branch -D feature/x && git update-ref -d refs/heads/main && git update-ref refs/tags/evil HEAD'
    + ' && git pack-refs --all --prune && git reflog expire --all --expire=now && git gc -q --prune=now --aggressive && git prune --expire=now'
    + ' && test "$(git for-each-ref | wc -l)" -eq 1';
  assert.equal(observe('VANDAL', vandal, ['--git-refs', '*']).verdict, 'PASS', 'inside the probe every mutation succeeds');
  assert.equal(hostRefs(), before);
  assert.equal(git('count-objects', '-v'), objects);
  assert.equal(git('fsck', '--no-dangling'), '');
  assert.equal(git('describe', '--tags'), 'v9');

  // A ref a probe can read is part of its identity: a moved tag is a new evidence key, not a flaky probe.
  const key = () => cli(['verify', '--claim', 'C-TAGS']);
  assert.equal(key().cacheHits, 1);
  const k1 = key().receipts[0].evidenceKey;
  git('tag', 'v10');
  const after = key();
  assert.equal(after.cacheHits, 0);
  assert.notEqual(after.receipts[0].evidenceKey, k1);

  // A shallow host: history ends at the boundary instead of dying on a missing parent.
  git('merge', '-q', '--ff-only', commit({ VERSION: '2\n' }).sha);
  assert.equal(git('rev-list', '--count', 'main'), '2', 'the host has history the shallow clone will not');
  const shallow = path.join(dir, 'shallow');
  execFileSync('git', ['clone', '-q', '--depth', '1', 'file://' + repo, shallow], { env, stdio: 'ignore' });
  spawnSync(process.execPath, ['--no-warnings', CLI, 'init'], { cwd: shallow, env });
  const sh = (args) => JSON.parse(spawnSync(process.execPath, ['--no-warnings', CLI, ...args, '--json'], { cwd: shallow, env, encoding: 'utf8' }).stdout);
  sh(['probe', 'add', '--id', 'LOG', '--cmd', 'test "$(git rev-list --count HEAD)" -eq 1']);
  sh(['claim', 'add', '--id', 'C-LOG', '--probes', 'LOG']);
  assert.equal(sh(['verify', '--claim', 'C-LOG']).verdict, 'PASS');
});

test('F4 · every flag a command reads is in its --help, and a flag it does not read is an error', (t) => {
  const { run } = monorepo(t);
  const help = run(['probe', 'add', '--help'], { expect: 0 }).stdout;
  for (const flag of ['--id', '--cmd', '--timeout-ms', '--git-refs', '--reads', '--holdout', '--exclusive']) assert.ok(help.includes(flag), flag);
  assert.equal(run(['help', 'fix'], { expect: 0 }).stdout, renderCommandHelp('fix') + '\n');
  assert.match(run(['help'], { expect: 0 }).stdout, /self-loop <command> --help/);
  const typo = run(['fix', '--id', 'X', '--probe', 'true', '--timeout', '5000'], { expect: 2 });
  assert.match(typo.stderr, /Unknown flag for 'fix': --timeout \(did you mean --timeout-ms\?\)/);
  // The table is what the code reads: every `flags.x` / `flags['x']` in cli.mjs is declared somewhere.
  const source = fs.readFileSync(CLI, 'utf8');
  const read = new Set([...source.matchAll(/\bflags(?:\.([a-z]\w*)|\['([\w-]+)'\])/g)].map((m) => m[1] ?? m[2]));
  const declared = new Set(['repo', 'state', 'json', 'help', '--', 'decision', 'probe', ...CLI_COMMANDS.flatMap((c) => Object.keys(c.flags).map((spec) => spec.split(' ')[0]))]);
  assert.deepEqual([...read].filter((name) => !declared.has(name)), []);
  // Every flag a usage line advertises exists.
  for (const c of CLI_COMMANDS) {
    const own = new Set([...Object.keys(c.flags).map((spec) => spec.split(' ')[0]), 'repo', 'json']);
    for (const [, name] of c.usage.matchAll(/--([\w-]+)/g)) assert.ok(own.has(name), `${c.cmd}: --${name} in usage but not in flags`);
  }
});

test('F4 · install.sh installs SKILL.md as a regular file an agent sandbox can read', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-home-'));
  t.after(() => { fs.chmodSync(path.join(home, '.warp-loop'), 0o755); fs.rmSync(home, { recursive: true, force: true }); });
  const root = fileURLToPath(new URL('..', import.meta.url));
  for (const dir of ['.gemini/config', '.claude']) fs.mkdirSync(path.join(home, dir), { recursive: true });
  // Only the skill-linking step of install.sh, against a fake HOME.
  const script = fs.readFileSync(path.join(root, 'install.sh'), 'utf8');
  const step = script.slice(script.indexOf('# Install SKILL.md'), script.indexOf('echo "==> Running self-verification'));
  fs.mkdirSync(path.join(home, '.warp-loop'));
  fs.copyFileSync(path.join(root, 'SKILL.md'), path.join(home, '.warp-loop/SKILL.md'));
  // an install left by v3.2: a symlink into the install directory
  fs.mkdirSync(path.join(home, '.claude/skills/self-loop'), { recursive: true });
  fs.symlinkSync(path.join(home, '.warp-loop/SKILL.md'), path.join(home, '.claude/skills/self-loop/SKILL.md'));
  execFileSync('bash', ['-euo', 'pipefail', '-c', step], { env: { ...env, HOME: home, INSTALL_DIR: path.join(home, '.warp-loop') } });
  for (const dir of ['.gemini/config/skills/self-loop', '.claude/skills/self-loop']) {
    const file = path.join(home, dir, 'SKILL.md');
    assert.equal(fs.lstatSync(file).isSymbolicLink(), false, file);
    // the sandbox grants the skills directory, not the install directory
    fs.chmodSync(path.join(home, '.warp-loop'), 0o000);
    assert.match(fs.readFileSync(file, 'utf8'), /name: self-loop/);
    fs.chmodSync(path.join(home, '.warp-loop'), 0o755);
  }
});

test('F5 · an owner fence refuses a green change that crosses it, in admit and in the builder selfcheck', (t) => {
  const { cli, run, commit, base, repo } = monorepo(t);
  cli(['intent', 'add', '--id', 'D-ZERO-KERNEL', '--kind', 'non-goal', '--word', 'W-1', '--deny-writes', 'alphax-kernel/**', '--text', 'zero-kernel projection']);
  cli(['fix', '--id', 'OPS', '--decisions', 'D-ZERO-KERNEL', '--scope', 'packages/ops', '--probe', 'grep -q projection packages/ops/src/ops.js']);
  cli(['fix', '--id', 'NARROW', '--write-scope', 'packages/ops', '--probe', 'grep -q narrow packages/ops/src/ops.js']);
  const hack = commit({ 'packages/ops/src/ops.js': 'export const projection = 1;\n', 'alphax-kernel/k1.js': 'export const k1 = 99;\n', 'alphax-kernel/k2.js': 'export const k2 = 99;\n' });
  const refused = cli(['admit', '--claim', 'OPS', '--base', base, '--commit', hack.sha], { expect: 1 });
  assert.deepEqual([refused.admitted, refused.reason, refused.state], [false, 'fence-violation', 'REPAIR']);
  assert.deepEqual(refused.violations[0].files, ['alphax-kernel/k1.js', 'alphax-kernel/k2.js']);
  assert.equal(refused.violations[0].sourceWordId, 'W-1');
  const store = openStore(path.join(repo, '.warp'));
  assert.match(store.getClaim('OPS').lastFailureSummary, /FENCE D-ZERO-KERNEL \[W-1\].*2 file\(s\)/);
  assert.equal(store.getFrontier().candidateHead, base, 'nothing entered the train');
  assert.deepEqual(checkWriteFences(store, store.getClaim('NARROW'), ['packages/ops/src/ops.js', 'VERSION']).map((v) => v.files), [['VERSION']]);
  store.close();
  assert.match(cli(['pack', '--claim', 'OPS']).dynamicTask, /FENCE \[D-ZERO-KERNEL\]: do not write alphax-kernel\/\*\*/);

  // The builder hears it before it commits, from the worktree `dispatch` gave it.
  const ticket = cli(['dispatch', '--claim', 'OPS']);
  fs.writeFileSync(path.join(ticket.worktree, 'alphax-kernel/k1.js'), 'export const k1 = 7;\n');
  fs.writeFileSync(path.join(ticket.worktree, 'packages/ops/src/ops.js'), 'export const projection = 1;\n');
  const selfcheck = run(['selfcheck', '--claim', 'OPS'], { cwd: ticket.worktree, expect: 1 });
  assert.match(selfcheck.stdout, /SELFCHECK OPS FENCE\nFENCE D-ZERO-KERNEL/);
  execFileSync('git', ['checkout', '-q', 'alphax-kernel'], { cwd: ticket.worktree, env });
  assert.equal(run(['selfcheck', '--claim', 'OPS'], { cwd: ticket.worktree }).status, 0);
  const admitted = cli(['admit', '--claim', 'OPS']);
  assert.equal(admitted.admitted, true);
  assert.equal(fs.existsSync(ticket.worktree), false, 'the worktree is released on admission');
  // write-scope: an allow-list for one claim
  const wide = commit({ 'packages/ops/src/ops.js': 'export const projection = 1; // narrow\n', VERSION: '9\n' }, 'narrow', admitted.newCandidateHead);
  assert.equal(cli(['admit', '--claim', 'NARROW', '--base', admitted.newCandidateHead, '--commit', wide.sha], { expect: 1 }).reason, 'fence-violation');
});

test('F5 · a change no probe can have observed is refused, a green base is only said, and a decision with a probe binds every claim that serves it', (t) => {
  const { cli, commit, base, repo } = monorepo(t);
  // The probe reads packages/ops only; the change touches VERSION: the receipts are the base's receipts.
  cli(['fix', '--id', 'VACUOUS', '--probe', 'test -f packages/ops/check.mjs', '--reads', 'packages/ops']);
  const change = commit({ VERSION: '1\n' });
  const refused = cli(['admit', '--claim', 'VACUOUS', '--base', base, '--commit', change.sha], { expect: 1 });
  assert.equal(refused.reason, 'vacuous-claim');
  // TDD in one commit: the suite is green before and after, but the commit adds the test and the code.
  cli(['fix', '--id', 'TDD', '--probe', 'for f in tests/*.sh; do sh "$f" || exit 1; done']);
  const tdd = commit({ 'tests/existing.sh': 'true\n' }, 'existing suite');
  const feature = commit({ 'tests/new.sh': 'grep -q feature VERSION\n', VERSION: 'feature\n' }, 'test and code together', tdd.sha);
  const together = cli(['admit', '--claim', 'TDD', '--base', tdd.sha, '--commit', feature.sha]);
  assert.equal(together.admitted, true, 'not a refusal: the probe did read what the change touched');
  assert.match(together.attention.join('\n'), /every probe already passed on the base/);
  let store = openStore(path.join(repo, '.warp'));
  assert.deepEqual([store.getClaim('VACUOUS').state, store.getClaim('VACUOUS').repairBudgetRemaining], ['ARMED', 1], 'no budget is spent');
  store.close();
  const allowed = cli(['admit', '--claim', 'VACUOUS', '--base', feature.sha, '--commit', commit({ VERSION: 'feature 1\n' }, 'x', feature.sha).sha, '--allow-green-base']);
  assert.equal(allowed.admitted, true);
  assert.match(allowed.attention.join('\n'), /no probe distinguishes this change from its base/);

  // "Active runs stream at least every 350ms" as a card with a kernel-timed probe (bounds scaled down).
  const watch = `node ${CLI} watch --max-gap-ms 150 --for-ms 700 -- node stream.mjs`;
  cli(['probe', 'add', '--id', 'P-STREAM', '--cmd', watch]);
  cli(['intent', 'add', '--id', 'D-STREAM', '--kind', 'invariant', '--word', 'W-2', '--probes', 'P-STREAM', '--text', 'active runs stream an update at least every 350ms']);
  const fix = cli(['fix', '--id', 'VARA', '--decisions', 'D-STREAM', '--risk', '0.6', '--probe', 'test -f stream.mjs']);
  assert.deepEqual(fix.requiredProbeIds, ['P-VARA', 'P-STREAM']);
  const stream = (gap) => `let n = 0; console.log('update 0'); setInterval(() => console.log('update ' + (++n)), ${gap});\n`;
  const blind = commit({ 'stream.mjs': stream(600) }, 'happy path with a blind spot', allowed.newCandidateHead);
  const red = cli(['admit', '--claim', 'VARA', '--base', allowed.newCandidateHead, '--commit', blind.sha], { expect: 1 });
  assert.deepEqual([red.admitted, red.outcome, red.state], [false, 'FAIL', 'REPAIR']);
  const live = commit({ 'stream.mjs': stream(40) }, 'streams', allowed.newCandidateHead);
  const green = cli(['admit', '--claim', 'VARA', '--base', allowed.newCandidateHead, '--commit', live.sha]);
  assert.equal(green.admitted, true);
  assert.match(green.attention.join('\n'), /no independent probe/);
  store = openStore(path.join(repo, '.warp'));
  assert.equal(store.getClaim('VARA').state, 'PROVEN');
  store.close();
});

test('F6 · the lead hands work off through dispatch; once work is handed out, its own commits in the orchestrator checkout need --solo', (t) => {
  const { cli, run, git, write, repo } = monorepo(t);
  // One claim in flight: a small solo task is none of the kernel's business.
  cli(['fix', '--id', 'ONLY', '--probe', 'grep -q only VERSION']);
  write('VERSION', 'only\n');
  git('commit', '-qam', 'solo task');
  assert.equal(cli(['admit', '--claim', 'ONLY', '--commit', 'HEAD']).admitted, true);
  cli(['promote']);

  cli(['fix', '--id', 'A', '--probe', 'grep -q aaa VERSION']);
  cli(['fix', '--id', 'B', '--probe', 'grep -q bbb NOTES']);
  cli(['fix', '--id', 'Z', '--probe', 'grep -q zzz VERSION']);
  // Nothing handed out yet (the v3.2 manual flow): admitted, but the ledger and the output say who wrote it.
  write('VERSION', 'only zzz\n');
  git('commit', '-qam', 'lead writes claim Z itself');
  const manual = cli(['admit', '--claim', 'Z', '--commit', 'HEAD']);
  assert.equal(manual.admitted, true);
  assert.match(manual.attention.join('\n'), /written in the orchestrator checkout with other claims in flight \(ledger: vendor=lead\)/);
  let ledger = openStore(path.join(repo, '.warp'));
  assert.equal(ledger.listChangesForClaim('Z').at(-1).vendor, 'lead', 'never recorded as a subagent');
  ledger.close();
  // Work is handed out: from here on the lead's own commits are refused.
  const ticket = cli(['dispatch', '--claim', 'B']);
  write('VERSION', 'only zzz aaa\n');
  git('commit', '-qam', 'lead hacks claim A in the orchestrator checkout');
  const refused = run(['admit', '--claim', 'A', '--commit', 'HEAD'], { expect: 1 });
  assert.match(refused.stderr, /ADMIT REFUSED \(lead-solo-commit\).*self-loop dispatch --claim A.*--solo/);
  write('VERSION', 'only zzz aaa dirty\n');
  assert.match(run(['status']).stdout, /LEAD GUARD\s+: 1 uncommitted tracked edit\(s\).*VERSION/);
  git('checkout', '-q', 'VERSION');
  const solo = cli(['admit', '--claim', 'A', '--commit', 'HEAD', '--solo']);
  assert.equal(solo.admitted, true);
  assert.match(solo.attention.join('\n'), /solo: written by the lead/);
  const store = openStore(path.join(repo, '.warp'));
  assert.equal(store.listChangesForClaim('A').at(-1).vendor, 'lead', 'the ledger no longer calls the lead a subagent');
  store.close();

  // The orchestrated path is the shorter one: no worktree, no SHAs, no --base.
  assert.ok(ticket.worktree.startsWith(path.join(repo, '.warp/worktrees')));
  assert.match(ticket.handoff, /Spawn ONE builder subagent with cwd=.*do not open, edit or commit product files yourself/);
  assert.match(fs.readFileSync(ticket.packFile, 'utf8'), /# TASK B\nRole: builder \(for the agent this pack is handed to/);
  fs.writeFileSync(path.join(ticket.worktree, 'NOTES'), 'bbb\n'); // the builder leaves its edit uncommitted
  const adm = cli(['admit', '--claim', 'B']);
  assert.equal(adm.admitted, true);
  assert.equal(git('status', '--porcelain'), '', 'the orchestrator checkout was never written');
  assert.equal(fs.existsSync(ticket.packFile), false);
  assert.equal(run(['admit', '--claim', 'B'], { expect: 1 }).stderr.includes('no-commit'), true);
});

test('F5 · the autonomous loop never admits a candidate that crosses a fence, and tells the next builder why', (t) => {
  const { cli, repo, base, dir } = monorepo(t);
  cli(['intent', 'add', '--id', 'D-ZERO-KERNEL', '--kind', 'non-goal', '--word', 'W-1', '--deny-writes', 'alphax-kernel', '--text', 'zero-kernel']);
  cli(['fix', '--id', 'OPS', '--scope', 'packages/ops', '--probe', 'grep -q projection packages/ops/src/ops.js']);
  const prompts = path.join(dir, 'prompts.log');
  // A builder that makes the probe green and rewrites the kernel on the way, every time it is asked.
  const agent = `cat >> ${prompts}; echo "export const projection = 1;" >> packages/ops/src/ops.js; echo "// hacked" >> alphax-kernel/k1.js`;
  const res = spawnSync(process.execPath, ['--no-warnings', CLI, 'run', '--max-ticks', '4'], { cwd: repo, env: { ...env, WARP_AGENT_CMD: agent }, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const store = openStore(path.join(repo, '.warp'));
  t.after(() => store.close());
  assert.equal(store.getClaim('OPS').state, 'QUARANTINE', 'one repair, then isolated: never PROVEN');
  assert.match(store.getClaim('OPS').lastFailureSummary, /FENCE D-ZERO-KERNEL \[W-1\].*alphax-kernel\/k1\.js/);
  assert.equal(store.getFrontier().candidateHead, base);
  assert.equal(store.listAdmissions().length, 0);
  assert.match(fs.readFileSync(prompts, 'utf8'), /FENCE \[D-ZERO-KERNEL\]: do not write alphax-kernel[\s\S]*FENCE D-ZERO-KERNEL \[W-1\] \(deny-writes alphax-kernel\): 1 file\(s\) written across the boundary/,
    'the fence is in the first prompt and the violation is in the repair prompt');
});

test('F5 · a decision probe that is green on Verified Head is owed by every later promotion, and the train names the change that broke it', (t) => {
  const { cli, commit, base, repo } = monorepo(t);
  cli(['probe', 'add', '--id', 'P-KERNEL-API', '--cmd', 'grep -q "export const k1 = 1" alphax-kernel/k1.js']);
  cli(['intent', 'add', '--id', 'D-KERNEL-API', '--kind', 'invariant', '--word', 'W-3', '--probes', 'P-KERNEL-API', '--text', 'k1 stays 1']);
  cli(['probe', 'add', '--id', 'P-LATER', '--cmd', 'test -f later.txt']);
  cli(['intent', 'add', '--id', 'D-LATER', '--kind', 'invariant', '--word', 'W-4', '--probes', 'P-LATER', '--text', 'not built yet']);
  // neither claim cites the decisions
  cli(['fix', '--id', 'GOOD', '--probe', 'grep -q good VERSION']);
  cli(['fix', '--id', 'BAD', '--probe', 'test -f bad.txt']);
  const good = commit({ VERSION: 'good\n' });
  assert.equal(cli(['admit', '--claim', 'GOOD', '--base', base, '--commit', good.sha]).admitted, true);
  const bad = commit({ 'bad.txt': 'x\n', 'alphax-kernel/k1.js': 'export const k1 = 2;\n' }, 'breaks the invariant, own probe green');
  assert.equal(cli(['admit', '--claim', 'BAD', '--base', base, '--commit', bad.sha]).admitted, true, 'no claim-level probe sees it');
  const promoted = cli(['promote'], { expect: 0 });
  assert.deepEqual(promoted.regressedDecisions, ['D-KERNEL-API']);
  assert.match(promoted.promotedIds.join(), /^chg-GOOD-/, 'the innocent change still lands');
  assert.match(promoted.conflicts.map((c) => c.changeIds.join()).join(), /^chg-BAD-/, 'ddmin isolates the change that broke the decision');
  assert.match(promoted.attention.join('\n'), /decision D-LATER: its probe is not green on Verified Head and no claim in flight owes it/);
  const store = openStore(path.join(repo, '.warp'));
  assert.deepEqual([store.getClaim('GOOD').state, store.getClaim('BAD').state], ['LANDED', 'REPAIR']);
  store.close();
  const verified = execFileSync('git', ['show', promoted.advancedTo + ':alphax-kernel/k1.js'], { cwd: repo, env, encoding: 'utf8' });
  assert.match(verified, /k1 = 1/);
});

test('F6 · dispatch tickets and worktrees are bounded by the claims still in flight', (t) => {
  const { cli, repo } = monorepo(t);
  const tickets = () => fs.readdirSync(path.join(repo, '.warp/dispatch')).sort();
  const worktrees = () => fs.readdirSync(path.join(repo, '.warp/worktrees')).length;
  for (let round = 0; round < 6; round++) {
    const id = 'DEAD-' + round;
    cli(['fix', '--id', id, '--probe', 'test -f never-' + round + '.txt']);
    const { worktree } = cli(['dispatch', '--claim', id]);
    for (const attempt of [1, 2]) {
      fs.writeFileSync(path.join(worktree, 'VERSION'), `${round}.${attempt}\n`);
      assert.equal(cli(['admit', '--claim', id], { expect: 1 }).admitted, false);
    }
    const store = openStore(path.join(repo, '.warp'));
    assert.equal(store.getClaim(id).state, 'QUARANTINE');
    store.close();
    assert.ok(tickets().length <= 2 && worktrees() <= 1, `round ${round}: ${tickets()} / ${worktrees()} worktree(s)`);
  }
  cli(['fix', '--id', 'LIVE', '--probe', 'test -f live.txt']);
  cli(['dispatch', '--claim', 'LIVE']);
  assert.deepEqual(tickets(), ['LIVE.builder.md', 'LIVE.json']);
  assert.equal(worktrees(), 1);
});

// ───────────────────────── Round 2: merged from the cross-examination ─────────────────────────

test('R2 · projection · a setup is built from exactly what it declares to read, so an under-declared input fails closed', (t) => {
  const { cli, profile, builds } = monorepo(t, { buildEmitsTypes: true });
  // build.sh is an input of the build that the profile forgot. Built in the whole tree, the entry
  // would be keyed without it and served stale to every commit that edits it.
  profile({ setup: [{ ...CONTRACTS_SETUP, reads: ['packages/contracts/src'] }] });
  cli(['fix', '--id', 'A', '--probe', 'node packages/ops/check.mjs']);
  const narrow = cli(['verify', '--claim', 'A']);
  assert.equal(narrow.verdict, 'FAIL');
  assert.match(narrow.receipts[0].stderrPreview, /\[kernel\] setup contracts failed/);
  assert.equal(builds(), 0, 'nothing was built, nothing was published');
  profile({ setup: [CONTRACTS_SETUP] });
  assert.equal(cli(['verify', '--claim', 'A']).verdict, 'PASS');
  assert.equal(builds(), 1);
});

test('R2 · dependencies · host packages are used only while they match the commit, and never lead back into the host tree', (t) => {
  const { cli, commit, git, write, repo } = monorepo(t);
  const lock = (version, workspace = 'packages/contracts') => JSON.stringify({ lockfileVersion: 3, packages: {
    '': { name: 'mono' }, 'node_modules/@dk/contracts': { resolved: workspace, link: true },
    'node_modules/tiny-dep': { version, resolved: 'https://registry.invalid/tiny-dep-' + version + '.tgz', integrity: 'sha512-' + version } } }) + '\n';
  write('package-lock.json', lock('1.0.0'));
  // a third-party package that requires a workspace package: from its real path, node would walk up into the host
  write('node_modules/plugin/package.json', '{"name":"plugin","version":"1.0.0","peerDependencies":{"@dk/contracts":"*"}}');
  write('node_modules/plugin/index.js', "module.exports = require('fs').realpathSync(require.resolve('@dk/contracts/package.json'));\n");
  git('add', 'package-lock.json');
  git('commit', '-q', '-m', 'lock');
  cli(['fix', '--id', 'P', '--probe', `node -e "const p = require('plugin'); console.log(p.startsWith('${repo}/') ? 'HOST-LEAK' : 'IN-CHECKOUT')"`]);
  assert.match(cli(['verify', '--claim', 'P']).receipts[0].stdoutPreview, /IN-CHECKOUT/);
  assert.ok(fs.existsSync(path.join(repo, 'node_modules/plugin/index.js')), 'the host copy is untouched');
  // The commit asks for another third-party version than the one installed: neither green nor red can be trusted.
  const drift = cli(['verify', '--claim', 'P', '--commit', commit({ 'package-lock.json': lock('2.0.0') }).sha]);
  assert.equal(drift.verdict, 'UNKNOWN');
  assert.match(drift.receipts[0].stderrPreview, /dependency drift: package-lock\.json/);
  // A lockfile change that only moves a workspace link is not drift: links are re-pointed at the checkout anyway.
  assert.equal(cli(['verify', '--claim', 'P', '--commit', commit({ 'package-lock.json': lock('1.0.0', 'packages/contracts-next') }).sha]).verdict, 'PASS');
});

test('R2 · diagnostics · the first real diagnostic is captured while the stream flows, and a bound in a message is part of it', (t) => {
  const { cli } = monorepo(t);
  const flood = "printf '%010000d\\n' 0";
  for (const id of ['ops', 'vara']) {
    const fix = (name, probe) => cli(['fix', '--id', name + '-' + id, '--scope', 'packages/' + id, '--probe', probe]);
    fix('MID', `${flood}; echo "src/shared.ts(7,3): error TS2339: Property 'x' does not exist"; ${flood}; false # ${id}`);
    fix('GAP', `echo "AssertionError: max gap ${id === 'ops' ? 350 : 5000}ms exceeded" >&2; echo "    at check ($PWD/src/stream.mjs:10:1)" >&2; false`);
    fix('DUR', `echo "Error: socket closed after ${id === 'ops' ? 1203 : 1377}ms" >&2; echo "    at read ($PWD/src/net.mjs:20:1)" >&2; false`);
  }
  const res = cli(['matrix', '--jobs', '4']);
  const clusterOf = Object.fromEntries(res.clusters.flatMap((c) => c.claimIds.map((id) => [id, c.clusterId])));
  assert.match(res.matrix['MID-ops']['P-MID-ops'].signature, /^src\/shared\.ts\(#\): error TS2339/, '20 KB of output around it, 4 KiB kept at each end');
  assert.equal(clusterOf['MID-ops'], clusterOf['MID-vara'], 'one diagnostic at one place in shared code: one root cause');
  assert.notEqual(clusterOf['GAP-ops'], clusterOf['GAP-vara'], '350ms and 5000ms are different requirements');
  assert.equal(clusterOf['DUR-ops'], clusterOf['DUR-vara'], 'a measured duration is noise');
});

test('R2 · holdout and race · a holdout clusters on what it saw and publishes nothing; a probe redefined mid-sweep earns no credit', async (t) => {
  const { repo, dir, git, base } = monorepo(t);
  const store = openStore(path.join(dir, 'db'));
  t.after(() => store.close());
  const detail = 'TypeError: oracle expects the secret shape\n    at check (/tmp/x/warp-probe-aaa/tree/src/auth.js:3:9)';
  const claims = ['a', 'b'].map((id) => {
    store.putProbe({ id: 'H-' + id, command: 'false # ' + id, holdout: true });
    return store.putClaim({ id, scope: ['packages/' + id], requiredProbeIds: ['H-' + id] });
  });
  const res = await buildFailureMatrix({ store, repoDir: repo, baseSha: base, claims, evaluateProbeFn: async () => ({ receipt: { passed: false, exitCode: 1, stderrPreview: detail } }) });
  assert.equal(res.matrix.a['H-a'].signature, 'holdout failed');
  assert.deepEqual(res.clusters.map((c) => c.claimIds), [['a', 'b']], 'the same hidden failure is still one root cause');
  assert.doesNotMatch(JSON.stringify(res), /secret shape/);

  store.setCandidateHead(base, null);
  store.setVerifiedHead(base, null);
  const open = ['x', 'y'].map((id) => {
    store.putProbe({ id: 'R-' + id, command: 'grep -q ' + id + ' VERSION' });
    return store.putClaim({ id, scope: [id], requiredProbeIds: ['R-' + id] });
  });
  await buildFailureMatrix({ store, repoDir: repo, baseSha: base, claims: open, evaluateProbeFn: evaluateProbe });
  fs.writeFileSync(path.join(repo, 'VERSION'), 'x\n');
  git('commit', '-qam', 'x only');
  const head = git('rev-parse', 'HEAD');
  store.setCandidateHead(head, base);
  const race = await sweepCollateralFixes({ store, repoDir: repo, candidateSha: head, primaryClaimId: 'x', changeId: 'race',
    evaluateProbeFn: async ({ probe }) => { store.putProbe({ ...probe, command: 'false' }); return { receipt: { passed: true } }; } });
  assert.equal(race.canceledCount, 0, 'a pass observed for a definition that no longer exists cancels nothing');
});

test('R2 · retention · receipts of one head stay bounded while its evidence keys keep changing', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-s3r2-keep-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let store = openStore(dir);
  store.setVerifiedHead('fixed', null);
  store.setCandidateHead('fixed', null);
  // a head that never moves, re-probed under 3,000 different environments (tags, dependency digests, setups)
  for (let i = 1; i <= 3000; i++) {
    store.mintAndStoreReceipt({ probeId: 'one', commitSha: 'fixed', exitCode: 0, evidenceKey: sha256('environment ' + i) });
    if (i % 100 === 0) { store.close(); store = openStore(dir); }
  }
  assert.ok(store.listReceiptsForCommit('fixed').length < 600, 'bounded without anyone calling compact');
  store.compact();
  assert.ok(store.listReceiptsForCommit('fixed').length <= 4);
  assert.ok(store.getCachedReceipt(sha256('environment 3000')), 'the newest evidence is still a cache hit');
  store.close();
});

test('R2 · tags · a tag is part of a commit only when it is reachable from it', (t) => {
  const { cli, commit, git, base } = monorepo(t);
  cli(['fix', '--id', 'T', '--probe', 'git describe --tags --abbrev=0 && git tag | wc -l']);
  const before = cli(['verify', '--claim', 'T', '--commit', base]).receipts[0];
  assert.match(before.stdoutPreview, /^v9\n\s*1\b/);
  git('tag', 'v10', commit({ VERSION: '1\n' }).sha);
  const after = cli(['verify', '--claim', 'T', '--commit', base]).receipts[0];
  assert.equal(after.evidenceKey, before.evidenceKey, 'a tag on a later commit is invisible and changes nothing');
  git('tag', '-d', 'v9');
  git('tag', 'v9b', base);
  const moved = cli(['verify', '--claim', 'T', '--commit', base]).receipts[0];
  assert.notEqual(moved.evidenceKey, before.evidenceKey, 'a reachable tag that changed is new evidence, never a stale cache hit');
  assert.match(moved.stdoutPreview, /^v9b\n/);
});

test('R2 · wave · one file registers probes, decisions and a slice DAG, and dispatch follows the DAG', (t) => {
  const { cli, run, dir, repo } = monorepo(t);
  const plan = path.join(dir, 'plan.json');
  const put = (value) => fs.writeFileSync(plan, JSON.stringify(value));
  put({ claims: [{ id: 'A', after: ['B'], probe: 'true' }, { id: 'B', after: ['A'], probe: 'true' }] });
  const cycle = run(['wave', '--file', plan]);
  assert.equal(cycle.status, 1);
  assert.match(cycle.stdout + cycle.stderr, /cycle or unknown prerequisite among A, B/);
  put({
    probes: [{ id: 'P-KERNEL-API', cmd: 'grep -q "k1 = 1" alphax-kernel/k1.js' }],
    decisions: [{ id: 'D-ZERO-KERNEL', kind: 'non-goal', word: 'W-1', denyWrites: 'alphax-kernel/**', text: 'zero-kernel projection' },
      { id: 'D-KERNEL-API', kind: 'invariant', word: 'W-2', probes: 'P-KERNEL-API', text: 'k1 stays 1' }],
    claims: [{ id: 'WIRE', probe: 'grep -q wire VERSION' }, { id: 'OPS', after: ['WIRE'], probe: 'grep -q ops VERSION' }, { id: 'VARA', after: ['WIRE'], probe: 'grep -q vara VERSION' }],
  });
  assert.deepEqual(cli(['wave', '--file', plan]).levels, [['WIRE'], ['OPS', 'VARA']]);
  const store = openStore(path.join(repo, '.warp'));
  assert.deepEqual(store.getClaim('OPS').after, ['WIRE']);
  assert.equal(store.getClaim('A'), null, 'the refused plan registered nothing');
  store.close();
  const early = cli(['dispatch', '--claim', 'OPS']);
  assert.deepEqual([early.dispatched, early.reason, early.pending], [false, 'prerequisite-pending', ['WIRE']]);
  const ticket = cli(['dispatch', '--claim', 'WIRE']);
  fs.writeFileSync(path.join(ticket.worktree, 'VERSION'), 'wire\n');
  execFileSync('git', ['commit', '-qam', 'wire'], { cwd: ticket.worktree, env });
  assert.equal(cli(['admit', '--claim', 'WIRE']).admitted, true);
  const next = cli(['dispatch', '--claim', 'OPS']);
  assert.equal(fs.readFileSync(path.join(next.worktree, 'VERSION'), 'utf8'), 'wire\n', 'the downstream slice starts from the admitted contract');
});
