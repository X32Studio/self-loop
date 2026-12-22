// CLI lifecycle court: Kosaraju SCC & doc sync, watch/dispatch/wave, 4Q physics & selfcheck/admit subtraction parity.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { cleanGitEnv, scopeCovers, scopesIntersect } from '../src/schema.mjs';
import { openStore } from '../src/store.mjs';
import {
  checkLayerViolations, detectGitRenames, diffArchitectureRatchet, findStronglyConnectedComponents,
  scanCommitGraph, scanModuleGraph,
} from '../src/graph.mjs';
import { renderNorthStar } from '../src/intent.mjs';
import { compileContextPack, estimateTokens } from '../src/pack.mjs';
import { runCli, syncGeneratedDocs } from '../src/cli.mjs';
import { createTempGitRepoFixture } from './helpers/repo-fixture.mjs';

const CLI = path.resolve(import.meta.dirname, '../src/cli.mjs');
const env = cleanGitEnv({ NODE_TEST_CONTEXT: null, WARP_AGENT_CMD: null });

const WIRE = 'export const send = () => 1;\nexport const ack = true;\n';
const BREAKING = WIRE.replace('send', 'publish');
const lock = (esbuild) => JSON.stringify({
  name: 'app', version: '1.0.0', lockfileVersion: 3,
  packages: {
    '': { name: 'app', version: '1.0.0' },
    'node_modules/esbuild': { version: esbuild, resolved: `https://registry.npmjs.org/esbuild/-/esbuild-${esbuild}.tgz`, integrity: 'sha512-' + esbuild },
  },
}, null, 2) + '\n';

function makeRepo(t, files = {}, { init = true, gitignore = '.warp/\nnode_modules\n' } = {}) {
  const fx = createTempGitRepoFixture(t, gitignore ? { '.gitignore': gitignore, ...files } : files);
  const { root: dir, repoDir: repo, git, baseSha } = fx;
  const putFile = (name, body, targetRoot = repo) => {
    const dest = path.join(targetRoot, name);
    if (body === null) fs.rmSync(dest, { force: true });
    else { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, body); }
  };
  const run = (args, { cwd = repo, expect, env: runEnv = env, ...rest } = {}) => {
    const res = spawnSync(process.execPath, ['--no-warnings', CLI, ...args], {
      cwd, env: runEnv, encoding: 'utf8', maxBuffer: 16 << 20, ...rest,
    });
    if (expect !== undefined) assert.equal(res.status, expect, `${args.join(' ')}\n${res.stdout}\n${res.stderr}`);
    return res;
  };
  const cli = (args, opts) => JSON.parse(run([...args, '--json'], opts).stdout);
  const file = (name, doc) => (fs.writeFileSync(path.join(dir, name), JSON.stringify(doc)), path.join(dir, name));
  const build = (claimId, edits, flags = []) => {
    const { worktree } = cli(['dispatch', '--claim', claimId, ...flags], { expect: 0 });
    for (const [name, body] of Object.entries(edits)) putFile(name, body, worktree);
    return worktree;
  };
  const stateDir = path.join(repo, '.warp');
  const inStore = (fn) => {
    const store = openStore(stateDir);
    try { return fn(store); } finally { store.close(); }
  };
  const metrics = () => cli(['metrics'], { expect: 0 });
  if (init) cli(['init'], { expect: 0 });
  return {
    dir, repo, git, run, cli, file, build, write: (n, b) => putFile(n, b, repo),
    putFile, commitRepo: fx.commit, inStore, metrics, stateDir, baseSha,
  };
}

function makeTempDir(t, prefix = 'warp-cli-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function gitInit(dir) {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, env });
  execFileSync('git', ['config', 'user.email', 'test@warp.local'], { cwd: dir, env });
  execFileSync('git', ['config', 'user.name', 'Warp Test'], { cwd: dir, env });
}
function gitCommitAll(dir, msg) {
  execFileSync('git', ['add', '-A'], { cwd: dir, env });
  execFileSync('git', ['commit', '-qm', msg], { cwd: dir, env });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, env, encoding: 'utf8' }).trim();
}

function track3Repo(t) {
  const r = makeRepo(t, {
    'alphax-kernel/core.js': 'export const core = 1;\n',
    'packages/ops/index.js': 'export const ops = 0;\n',
    VERSION: '0\n',
  }, { init: false });
  r.git('tag', '-a', '20261215-v9', '-m', 'v9');
  return r;
}

const product = 'packages/core/src/live.mjs';
const suite = 'packages/core/test/live.test.mjs';
const probe = 'node ' + suite;
const live = "export function ready(n) {\n  if (n < 0) throw Error('negative');\n  return n > 0;\n}\n";
const old = 'export function legacy(n) {\n  const values = [0, 1, 2, 3, 4];\n  return values.includes(n) && n > 0;\n}\n';
const checks = "import { ready } from '../src/live.mjs';\nif (ready(0) || !ready(1)) throw Error('incorrect');\n";
const retirement = product + '#legacy';
const cut = ['--subtract', '--retire', retirement];
const hostFile = 'packages/core/test/host.mjs';
const copy = 'packages/core/test/copy.test.mjs';
const rows = (n, fn) => Array.from({ length: n }, (_, i) => fn(i)).join('\n') + '\n';
const host = 'export class ScriptedHost {\n' + rows(498, i => '  event' + i + '(x) { return x + ' + i + '; }') + '}\n';


function courtFixture(t, files = {}, { bad = false } = {}) {
  const initial = { [suite]: checks, [product]: live + old, ...files };
  const r = makeRepo(t, bad ? { ...initial, [product]: live.replace('n > 0', 'n > 1') + old } : initial, { init: false, gitignore: null });
  const write = (edits, targetRoot = r.repo) => {
    for (const [name, body] of Object.entries(edits)) r.putFile(name, body, targetRoot);
  };
  const commit = (edits = {}) => (write(edits), r.commitRepo('court'));
  const run = (args, expected = 0, options = {}) => r.run(args, { expect: expected, ...options });
  const json = (args, expected = 0, options = {}) => JSON.parse(run([...args, '--json'], expected, options).stdout);
  const fix = (id, flags = [], cmd = probe) => json(['fix', '--id', id, '--probe', cmd, '--scope', 'packages/core', ...flags]).claim;
  const admit = (id, expected = 0, flags = []) => json(['admit', '--solo', '--claim', id, '--commit', 'HEAD', ...flags], expected);
  const broken = bad && r.baseSha;
  const base = bad ? commit(initial) : r.baseSha;
  json(['init']);
  return { cwd: r.repo, env, git: r.git, write, commit, run, json, fix, admit, read: r.inStore, base, broken };
}

async function captureCli(argv) {
  const logs = [];
  const errs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a) => logs.push(a.join(' '));
  console.error = (...a) => errs.push(a.join(' '));
  try {
    const code = await runCli(argv);
    return { code, stdout: logs.join('\n'), stderr: errs.join('\n') };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

test('Track C · 20,000-node non-recursive Kosaraju SCC runs without stack overflow on deep chains and giant rings', () => {
  const N = 20_000;
  const chainNodes = new Map();
  const chainRev = new Map();
  for (let i = 0; i < N; i++) {
    const cur = `n${i}`;
    const next = i + 1 < N ? [`n${i + 1}`] : [];
    chainNodes.set(cur, { imports: next, exports: [], layer: -1 });
    if (i > 0) chainRev.set(cur, [`n${i - 1}`]);
    else chainRev.set(cur, []);
  }
  const chainScc = findStronglyConnectedComponents({ nodes: chainNodes, reverse: chainRev });
  assert.equal(chainScc.cycleComponents.length, 0);
  assert.equal(chainScc.components.length, N);

  // Close the 20,000-node chain into one 20,000-node ring
  chainNodes.get(`n${N - 1}`).imports = ['n0'];
  chainRev.set('n0', [`n${N - 1}`]);
  const ringScc = findStronglyConnectedComponents({ nodes: chainNodes, reverse: chainRev });
  assert.equal(ringScc.cycleComponents.length, 1);
  assert.equal(ringScc.cycleComponents[0].length, N);
  assert.equal(ringScc.sccSizeByNode.get('n0'), N);
  assert.equal(ringScc.intraCycleEdges.length, N);
});

test('Track C · architecture ratchet handles cycle expansion, cycle shrink, two-cycle merge, and Git rename inside legacy cycle', (t) => {
  const repo = makeTempDir(t);
  gitInit(repo);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  // Base has two separate legacy 2-node cycles: (a <-> b) and (c <-> d)
  fs.writeFileSync(path.join(repo, 'src/a.js'), 'import "./b.js"; export const a = 1;\n');
  fs.writeFileSync(path.join(repo, 'src/b.js'), 'import "./a.js"; export const b = 1;\n');
  fs.writeFileSync(path.join(repo, 'src/c.js'), 'import "./d.js"; export const c = 1;\n');
  fs.writeFileSync(path.join(repo, 'src/d.js'), 'import "./c.js"; export const d = 1;\n');
  fs.writeFileSync(path.join(repo, 'src/e.js'), 'export const e = 1;\n');
  const baseSha = gitCommitAll(repo, 'base legacy cycles');
  const baseGraph = scanCommitGraph(repo, baseSha);

  // 1. Expanding {a,b} -> {a,b,e} is caught under strict ratchet
  fs.writeFileSync(path.join(repo, 'src/b.js'), 'import "./e.js"; export const b = 1;\n');
  fs.writeFileSync(path.join(repo, 'src/e.js'), 'import "./a.js"; export const e = 1;\n');
  const expandSha = gitCommitAll(repo, 'expand cycle');
  const expandDiff = diffArchitectureRatchet(baseGraph, scanCommitGraph(repo, expandSha), { strict: true });
  assert.equal(expandDiff.ok, false);
  assert.equal(expandDiff.grownCycleModules.length, 3);

  // 2. Shrinking {a,b,e} back to {a,b} is allowed (0% false refusal on improvement!)
  const shrinkDiff = diffArchitectureRatchet(scanCommitGraph(repo, expandSha), baseGraph, { strict: true });
  assert.equal(shrinkDiff.ok, true);
  assert.equal(shrinkDiff.grownCycleModules.length, 0);

  // 3. Merging two legacy cycles {a,b} and {c,d} into {a,b,c,d} is caught!
  execFileSync('git', ['checkout', '-q', baseSha], { cwd: repo });
  execFileSync('git', ['checkout', '-q', '-b', 'merge-cycles'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'src/b.js'), 'import "./a.js"; import "./c.js"; export const b = 1;\n');
  fs.writeFileSync(path.join(repo, 'src/d.js'), 'import "./c.js"; import "./a.js"; export const d = 1;\n');
  const mergeSha = gitCommitAll(repo, 'merge two legacy cycles');
  const mergeDiff = diffArchitectureRatchet(baseGraph, scanCommitGraph(repo, mergeSha), { strict: true });
  assert.equal(mergeDiff.ok, false);
  assert.equal(mergeDiff.grownCycleModules.length, 4);

  // 4. Renaming src/a.js -> src/alpha.js inside legacy cycle {a,b} passes with 0% false refusal!
  execFileSync('git', ['checkout', '-q', baseSha], { cwd: repo });
  execFileSync('git', ['checkout', '-q', '-b', 'rename-in-cycle'], { cwd: repo });
  execFileSync('git', ['mv', 'src/a.js', 'src/alpha.js'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'src/b.js'), 'import "./alpha.js"; export const b = 1;\n');
  const renameSha = gitCommitAll(repo, 'rename inside cycle');
  const renames = detectGitRenames(repo, baseSha, renameSha);
  assert.equal(renames.get('src/alpha.js'), 'src/a.js');
  const renameDiff = diffArchitectureRatchet(baseGraph, scanCommitGraph(repo, renameSha), { renames, strict: true });
  assert.equal(renameDiff.ok, true);
  assert.equal(renameDiff.grownCycleModules.length, 0);
});

test('Track C · user-repo basename non-refusal, .warp/worktrees ignore, and unified path-segment scope matcher', (t) => {
  const repo = makeTempDir(t);
  fs.mkdirSync(path.join(repo, 'src/db'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src/ui'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.warp/worktrees/wt-1/src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src/ui/graph.js'), 'export const renderGraph = () => 1;\n');
  fs.writeFileSync(path.join(repo, 'src/db/store.js'), 'import { renderGraph } from "../ui/graph.js";\nexport const x = renderGraph();\n');
  // Polluting .warp/worktrees with a Kernel layer violation must be ignored
  fs.writeFileSync(path.join(repo, '.warp/worktrees/wt-1/src/graph.mjs'), 'import "./cli.mjs";\n');
  fs.writeFileSync(path.join(repo, '.warp/worktrees/wt-1/src/cli.mjs'), 'export const c = 1;\n');

  const g = scanModuleGraph(repo);
  assert.equal(g.nodes.has('.warp/worktrees/wt-1/src/graph.mjs'), false);
  const lv = checkLayerViolations(g);
  assert.equal(lv.ok, true);
  assert.deepEqual(lv.violations, []);

  // Unified scope matcher: trailing slash, directory prefix, non-prefix sibling directory
  assert.equal(scopeCovers('src/ui/', 'src/ui/panel.js'), true);
  assert.equal(scopeCovers('src/ui/**', 'src/ui/sub/panel.js'), true);
  assert.equal(scopeCovers('src/ui', 'src/ui2/panel.js'), false);
  assert.equal(scopesIntersect(['src/ui/'], ['src/ui/panel.js']), true);
  assert.equal(scopesIntersect(['src/ui/'], ['src/db/store.js']), false);
});

test('Track C · CLI unknown command non-zero exit, GIT_DIR leak immunity, doc drift detection, and NORTH_STAR unresolved probes', async (t) => {
  // 1. Unknown command exits 1
  const bad = await captureCli(['promtoe']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /Unknown command: promtoe/);

  // 2. GIT_DIR leak immunity across repos
  const repoA = makeTempDir(t, 'repo-a-');
  const repoB = makeTempDir(t, 'repo-b-');
  gitInit(repoA);
  gitInit(repoB);
  fs.writeFileSync(path.join(repoA, 'a.txt'), 'A\n');
  const shaA = gitCommitAll(repoA, 'commit A');
  fs.writeFileSync(path.join(repoB, 'b.txt'), 'B\n');
  const shaB = gitCommitAll(repoB, 'commit B');
  assert.notEqual(shaA, shaB);

  const prevGitDir = process.env.GIT_DIR;
  process.env.GIT_DIR = path.join(repoB, '.git');
  try {
    const initRes = await captureCli(['init', '--repo', repoA, '--json']);
    assert.equal(initRes.code, 0);
    const parsed = JSON.parse(initRes.stdout);
    assert.equal(parsed.frontier.verifiedHead, shaA);
  } finally {
    if (prevGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = prevGitDir;
  }

  // 3. Deterministic doc drift detection & sync
  const docTmp = makeTempDir(t, 'docs-');
  fs.mkdirSync(path.join(docTmp, 'src'), { recursive: true });
  fs.writeFileSync(path.join(docTmp, 'src/alpha.mjs'), 'export function runAlpha() {}\n');
  fs.writeFileSync(path.join(docTmp, 'ARCHITECTURE.md'), '# Arch\n\n<!-- warp:module-contracts -->\nstale\n<!-- /warp:module-contracts -->\n');
  assert.equal(syncGeneratedDocs(docTmp, { checkOnly: true, files: ['ARCHITECTURE.md'] }).ok, false);
  syncGeneratedDocs(docTmp, { checkOnly: false, files: ['ARCHITECTURE.md'] });
  assert.equal(syncGeneratedDocs(docTmp, { checkOnly: true, files: ['ARCHITECTURE.md'] }).ok, true);
  assert.match(fs.readFileSync(path.join(docTmp, 'ARCHITECTURE.md'), 'utf8'), /runAlpha/);

  // 4. NORTH_STAR unresolved probe ID does not fake 0% unchecked
  const storeDir = makeTempDir(t, 'ns-');
  const store = openStore(path.join(storeDir, '.warp'));
  try {
    store.putDecision({
      id: 'D-1', kind: 'invariant', tier: 'owner_directive', status: 'live',
      text: 'Zero silent failures', sourceWordId: 'W-1', probeIds: ['P-DOES-NOT-EXIST'],
    }, { caller: 'owner' });
    const mdBefore = renderNorthStar(store.listDecisions(), { probeLookup: (id) => store.getProbe(id) });
    assert.match(mdBefore, /Unchecked Intent Ratio: 1\/1 \(100%\)/);
    assert.match(mdBefore, /unresolved-probes: P-DOES-NOT-EXIST/);
    store.putProbe({ id: 'P-DOES-NOT-EXIST', command: 'true' });
    const mdAfter = renderNorthStar(store.listDecisions(), { probeLookup: (id) => store.getProbe(id) });
    assert.match(mdAfter, /Unchecked Intent Ratio: 0\/1 \(0%\)/);
  } finally {
    store.close();
  }
});

test('Track C · collateral PROVEN claim neither deadlocks promote bisection with base-red nor falsely lands when evicted, and QUARANTINE admit is blocked pre-frontier', async (t) => {
  const repo = makeTempDir(t, 'collateral-');
  gitInit(repo);
  fs.writeFileSync(path.join(repo, 'a.mjs'), 'export const a = 0;\n');
  fs.writeFileSync(path.join(repo, 'b.mjs'), 'export const b = 0;\nexport const globalOk = true;\n');
  const baseSha = gitCommitAll(repo, 'base');

  await captureCli(['init', '--repo', repo, '--json']);
  await captureCli(['fix', '--repo', repo, '--id', 'C-1-OK', '--title', 'Fix A', '--probe', 'node -e "import(\'./a.mjs\').then(m=>process.exit(m.a===1?0:1))"', '--scope', 'a.mjs']);
  await captureCli(['fix', '--repo', repo, '--id', 'C-2-PRIMARY', '--title', 'Fix B1', '--probe', 'node -e "import(\'./b.mjs\').then(m=>process.exit(m.b===1?0:1))"', '--scope', 'b.mjs']);
  await captureCli(['fix', '--repo', repo, '--id', 'C-2-COLLAT', '--title', 'Fix B2', '--probe', 'node -e "import(\'./b.mjs\').then(m=>process.exit(m.b>=1?0:1))"', '--scope', 'b.mjs']);
  await captureCli(['matrix', '--repo', repo, '--json']);

  // Admit healthy A
  execFileSync('git', ['checkout', '-q', '-b', 'fix-a', baseSha], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'a.mjs'), 'export const a = 1;\n');
  const shaA = gitCommitAll(repo, 'fix a');
  assert.equal((await captureCli(['admit', '--repo', repo, '--claim', 'C-1-OK', '--base', baseSha, '--commit', shaA, '--json'])).code, 0);

  // Admit B (sweeps C-2-COLLAT to PROVEN, but breaks globalOk!)
  execFileSync('git', ['checkout', '-q', '-b', 'fix-b', baseSha], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'b.mjs'), 'export const b = 1;\nexport const globalOk = false;\n');
  const shaB = gitCommitAll(repo, 'fix b breaking global');
  const admB = await captureCli(['admit', '--repo', repo, '--claim', 'C-2-PRIMARY', '--base', baseSha, '--commit', shaB, '--sweep', '--json']);
  assert.equal(admB.code, 0);
  assert.deepEqual(JSON.parse(admB.stdout).collateralSaved, ['C-2-COLLAT']);

  // Promote with global verify-cmd: A must promote & LAND, B goes to REPAIR, and C-2-COLLAT re-arms to ARMED (never deadlocks, never falsely LANDED!)
  const prom = await captureCli([
    'promote', '--repo', repo,
    '--verify-cmd', 'node -e "import(\'./b.mjs\').then(m=>process.exit(m.globalOk?0:1))"',
    '--json',
  ]);
  assert.equal(prom.code, 0);
  const promJson = JSON.parse(prom.stdout);
  assert.ok(promJson.advancedTo, 'healthy prefix A promoted without base-red deadlock');

  const store = openStore(path.join(repo, '.warp'));
  try {
    assert.equal(store.getClaim('C-1-OK').state, 'LANDED');
    assert.equal(store.getClaim('C-2-PRIMARY').state, 'REPAIR');
    assert.equal(store.getClaim('C-2-COLLAT').state, 'ARMED');
    assert.equal(store.getClaim('C-2-COLLAT').repairBudgetRemaining, 1);

    // Force a claim to QUARANTINE and verify admit refuses BEFORE moving candidateHead
    store.transitionClaim('C-2-PRIMARY', 'QUARANTINE');
    const candidateBefore = store.getFrontier().candidateHead;
    store.close();
    const qAdmit = await captureCli(['admit', '--repo', repo, '--claim', 'C-2-PRIMARY', '--base', baseSha, '--commit', shaB, '--json']);
    assert.equal(qAdmit.code, 1);
    const store2 = openStore(path.join(repo, '.warp'));
    try {
      assert.equal(store2.getFrontier().candidateHead, candidateBefore);
    } finally {
      store2.close();
    }
  } finally {
    try { store.close(); } catch {}
  }
});


test('Track 3 · watch fails on non-zero child exit, trailing silence before exit, and --require-full-window', (t) => {
  const { run } = track3Repo(t);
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
  const { repo, run } = track3Repo(t);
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
  const { repo, git, run, cli } = track3Repo(t);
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
  const { dir, repo, cli } = track3Repo(t);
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


test('Q4 · wave freezes a contract so three slices build at width 3; admit refuses an unauthorized break before any probe and re-pins for the provider', (t) => {
  const { dir, git, run, cli, file, build, metrics, baseSha } = makeRepo(t, { 'wire.mjs': WIRE, 'impl.txt': '0\n', 'ops.txt': '0\n', 'vara.txt': '0\n' });
  const slice = (id, extra = {}) => ({ id, title: id, probe: `grep -q ready ${id.toLowerCase()}.txt`, reads: [`${id.toLowerCase()}.txt`], scope: [`${id.toLowerCase()}.txt`], ...extra });

  // Without a contract the consumers wait for the provider: the kernel says which surface to freeze.
  const serial = cli(['wave', '--state', path.join(dir, 'serial-state'), '--file', file('serial.json', {
    claims: [slice('IMPL', { scope: ['wire.mjs', 'impl.txt'] }), slice('OPS', { after: ['IMPL'] }), slice('VARA', { after: ['IMPL'] })],
  })], { expect: 0 });
  assert.deepEqual(serial.levels, [['IMPL'], ['OPS', 'VARA']]);
  assert.deepEqual([serial.maxParallelWidth, serial.contracts], [2, []]);
  assert.deepEqual(serial.serialBottlenecks, [{ claimId: 'IMPL', dependentsCount: 2, suggestedContractScope: ['wire.mjs', 'impl.txt'] }]);

  // With the surface frozen first, all three build in one level.
  const wave = cli(['wave', '--file', file('wave.json', {
    contracts: [{ id: 'C-WIRE', owns: ['wire.mjs'] }],
    claims: ['IMPL', 'OPS', 'VARA'].map((id) => slice(id, { contracts: ['C-WIRE'] })),
  })], { expect: 0 });
  assert.deepEqual(wave.levels, [['IMPL', 'OPS', 'VARA']]);
  assert.deepEqual([wave.maxParallelWidth, wave.contracts, wave.serialBottlenecks], [3, ['C-WIRE'], []]);
  assert.equal(wave.next.length, 3);

  const listed = cli(['contract', 'list'], { expect: 0 });
  assert.equal(listed.count, 1);
  assert.deepEqual(cli(['contract'], { expect: 0 }), listed, 'list is the default subcommand');
  const [frozen] = listed.contracts;
  assert.deepEqual([frozen.id, frozen.frozen, frozen.pinnedSha, frozen.owns], ['C-WIRE', true, baseSha, ['wire.mjs']]);
  assert.deepEqual(frozen.exports, ['wire.mjs:ack', 'wire.mjs:send']);
  assert.deepEqual(frozen.surfaceExports, { 'wire.mjs': ['ack', 'send'] });
  assert.match(run(['contract', 'list'], { expect: 0 }).stdout, /^C-WIRE\s+frozen\s+@ \w{10}\s+wire\.mjs\s+\(2 export\(s\)\)/);
  const intact = cli(['contract', 'verify'], { expect: 0 });
  assert.deepEqual([intact.ok, intact.checked, intact.driftedIds, intact.commitSha], [true, 1, [], baseSha]);

  const width = metrics().contractGraphWidth;
  assert.deepEqual([width.maxParallelWidth, width.criticalPathDepth, width.parallelismRatio, width.contractCoverageRatio], [3, 1, 3, 1]);
  assert.deepEqual(width.readyNowIds, ['IMPL', 'OPS', 'VARA']);

  // Three builders at once. VARA's builder also renames an export of the frozen surface.
  build('IMPL', { 'impl.txt': 'ready\n' });
  build('OPS', { 'ops.txt': 'ready\n' });
  const varaTree = build('VARA', { 'vara.txt': 'ready\n', 'wire.mjs': BREAKING });
  const receiptsBefore = metrics().verificationThroughput.totalReceipts;
  const refused = cli(['admit', '--claim', 'VARA'], { expect: 1 });
  assert.deepEqual([refused.admitted, refused.reason, refused.mergeOnly, refused.state, refused.repairBudgetRemaining], [false, 'contract-drift', false, 'REPAIR', 0]);
  assert.equal(refused.violations.length, 1);
  assert.deepEqual([refused.violations[0].contractId, refused.violations[0].removedExports, refused.violations[0].addedExports],
    ['C-WIRE', ['wire.mjs:send'], ['wire.mjs:publish']]);
  assert.match(refused.hint, /Contract drift on C-WIRE \(wire\.mjs\): removed wire\.mjs:send, added wire\.mjs:publish/);
  assert.match(refused.hint, /--allow-contract-update/);
  assert.equal(metrics().verificationThroughput.totalReceipts, receiptsBefore, 'a boundary is certain: refused without running a probe');
  assert.equal(cli(['contract', 'list']).contracts[0].pinnedSha, baseSha, 'the pin did not move');

  // `contract verify` reports the same drift on the refused commit, and exits 1.
  const drifted = cli(['contract', 'verify', '--id', 'C-WIRE', '--commit', execFileSync('git', ['rev-parse', 'HEAD'], { cwd: varaTree, env, encoding: 'utf8' }).trim()], { expect: 1 });
  assert.deepEqual([drifted.ok, drifted.driftedIds], [false, ['C-WIRE']]);
  assert.deepEqual([drifted.contracts[0].removedExports, drifted.contracts[0].addedExports], [['wire.mjs:send'], ['wire.mjs:publish']]);

  // The other slices land; the repaired VARA (surface restored) lands on its one repair attempt.
  assert.deepEqual([cli(['admit', '--claim', 'IMPL'], { expect: 0 }).zeroRetest, cli(['admit', '--claim', 'OPS'], { expect: 0 }).zeroRetest], [true, false]);
  fs.writeFileSync(path.join(varaTree, 'wire.mjs'), WIRE);
  assert.equal(cli(['admit', '--claim', 'VARA'], { expect: 0 }).admitted, true);

  // Changing the surface is the provider's job, declared when the claim is registered.
  assert.match(run(['fix', '--id', 'TYPO', '--probe', 'true', '--contracts', 'C-WIRES'], { expect: 1 }).stderr, /Unknown contract\(s\): C-WIRES/);
  cli(['fix', '--id', 'WIRE-V2', '--probe', 'grep -q publish wire.mjs', '--reads', 'wire.mjs', '--scope', 'wire.mjs', '--contracts', 'C-WIRE', '--allow-contract-update'], { expect: 0 });
  build('WIRE-V2', { 'wire.mjs': BREAKING });
  const provider = cli(['admit', '--claim', 'WIRE-V2'], { expect: 0 });
  assert.equal(provider.admitted, true);
  const [repinned] = cli(['contract', 'list']).contracts;
  assert.deepEqual([repinned.pinnedSha, repinned.exports, repinned.frozen], [provider.newCandidateHead, ['wire.mjs:ack', 'wire.mjs:publish'], true]);
  assert.equal(cli(['contract', 'verify'], { expect: 0 }).commitSha, provider.newCandidateHead);
  assert.deepEqual(cli(['contract', 'verify', '--commit', baseSha], { expect: 1 }).driftedIds, ['C-WIRE'], 'the old surface no longer matches the pin');
  assert.equal(git('rev-parse', 'refs/warp/candidate'), provider.newCandidateHead);
});

test('Q4 · a drift that only the merge onto a moved head creates re-arms the claim free of charge', (t) => {
  const { run, cli, build, baseSha } = makeRepo(t, { 'wire.mjs': WIRE });
  // Freezing files that do not exist yet pins an empty surface, and says so.
  const empty = cli(['contract', 'freeze', '--id', 'C-PUBLIC', '--owns', 'public.mjs'], { expect: 0 });
  assert.deepEqual([empty.exports, empty.frozen], [[], true]);
  assert.match(empty.attention[0], /no exported symbol under public\.mjs/);
  assert.match(run(['contract', 'freeze', '--id', 'C-NONE'], { expect: 1 }).stderr, /contract freeze requires --id <C> --owns <f,\.\.>/);

  cli(['fix', '--id', 'MOVE', '--probe', 'test -f public.mjs', '--reads', 'public.mjs,wire.mjs', '--allow-contract-update'], { expect: 0 });
  cli(['fix', '--id', 'EDIT', '--probe', 'grep -q publish wire.mjs public.mjs', '--reads', 'public.mjs,wire.mjs'], { expect: 0 });
  build('MOVE', { 'public.mjs': WIRE, 'wire.mjs': null });
  build('EDIT', { 'wire.mjs': BREAKING });
  const moved = cli(['admit', '--claim', 'MOVE'], { expect: 0 });
  assert.equal(moved.admitted, true);
  // The provider's admission re-pinned the surface, and the export list builders are shown follows the pin.
  const [pub] = cli(['contract', 'list']).contracts;
  assert.deepEqual([pub.pinnedSha, pub.exports, pub.surfaceExports], [moved.newCandidateHead, ['public.mjs:ack', 'public.mjs:send'], { 'public.mjs': ['ack', 'send'] }]);

  // EDIT never wrote public.mjs: git carries its edit there along MOVE's rename.
  const rebase = cli(['admit', '--claim', 'EDIT'], { expect: 1 });
  assert.deepEqual([rebase.admitted, rebase.reason, rebase.mergeOnly, rebase.state, rebase.repairBudgetRemaining], [false, 'contract-drift', true, 'ARMED', 1]);
  assert.deepEqual(rebase.violations.map((v) => [v.contractId, v.removedExports, v.addedExports]), [['C-PUBLIC', ['public.mjs:send'], ['public.mjs:publish']]]);
  assert.match(rebase.hint, /self-loop dispatch --claim EDIT --reset/);
  assert.equal(cli(['contract', 'list']).contracts[0].pinnedSha, moved.newCandidateHead, 'a refused change moves no pin');

  // An unfrozen contract is pinned (here on the base commit, where wire.mjs still existed) and
  // reported as it is, but it binds nothing: verify stays green.
  const loose = cli(['contract', 'freeze', '--id', 'C-LOOSE', '--owns', 'wire.mjs', '--commit', baseSha, '--unfrozen'], { expect: 0 });
  assert.deepEqual([loose.frozen, loose.pinnedSha, loose.exports, loose.attention], [false, baseSha, ['wire.mjs:ack', 'wire.mjs:send'], []]);
  const verified = cli(['contract', 'verify'], { expect: 0 });
  assert.deepEqual([verified.ok, verified.checked, verified.driftedIds, verified.commitSha], [true, 2, [], moved.newCandidateHead]);
  assert.deepEqual(verified.contracts.map((c) => [c.contractId, c.frozen, c.drifted, c.removedExports]),
    [['C-PUBLIC', true, false, []], ['C-LOOSE', false, true, ['wire.mjs:ack', 'wire.mjs:send']]]);
  assert.match(run(['contract', 'verify', '--id', 'C-NOPE'], { expect: 1 }).stderr, /Unknown contract: C-NOPE/);
  assert.match(run(['contract', 'thaw'], { expect: 1 }).stderr, /Expected contract freeze, verify or list, got: thaw/);
});

test('Q4 · intent reconcile raises one A/B question; intent resolve --choice B supersedes the hypothesis and retires the claim built only on it', (t) => {
  const { run, cli, file, metrics, stateDir } = makeRepo(t, { 'impl.txt': '0\n' });
  const northStar = () => fs.readFileSync(path.join(stateDir, 'NORTH_STAR.md'), 'utf8');
  const card = (key, text, option) => ({ kind: key === 'no-kernel' ? 'invariant' : 'goal', key, text, ...(option ? { polarity: '+', option, blastRadius: key === 'retry-policy' ? 4 : 1 } : {}) });
  const interpretations = file('interpretations.json', [
    { vendor: 'claude', cards: [card('retry-policy', 'Retry failed previews three times', 'three'), card('log-level', 'Log retries at debug', 'debug'), card('no-kernel', 'Never touch the kernel')] },
    { vendor: 'codex', cards: [card('retry-policy', 'Retry failed previews forever with backoff', 'forever'), card('log-level', 'Log retries at info', 'info'), card('no-kernel', 'Never touch the kernel')] },
  ]);
  const words = ['--word', 'W-7', '--text', 'make preview retries robust and never touch the kernel'];

  const rec = cli(['intent', 'reconcile', ...words, '--file', interpretations], { expect: 0 });
  assert.deepEqual([rec.admitted.length, rec.assumed.length, rec.questions.length, rec.rejected.length], [1, 2, 2, 0]);
  assert.deepEqual([rec.admitted[0].tier, rec.admitted[0].status, rec.admitted[0].kind], ['derived_policy', 'live', 'invariant']);
  const [retry, log] = rec.questions; // ranked by impact: the wider blast radius is asked first
  assert.deepEqual([retry.key, retry.impactScore, log.key, log.impactScore], ['retry-policy', 2, 'log-level', 0.5]);
  assert.match(retry.optionA, /three times/);
  assert.match(retry.optionB, /forever/);
  assert.match(northStar(), /ASSUMED, pending owner confirmation/);
  assert.match(run(['intent', 'reconcile', ...words, '--file', interpretations], { expect: 0 }).stdout,
    new RegExp(`RECONCILED W-7: 1 admitted \\| 2 assumed \\| 2 question\\(s\\)[\\s\\S]*self-loop intent resolve --id ${retry.assumedDecisionId} `));
  let bitrate = metrics().intentBitrate;
  assert.deepEqual([bitrate.liveDecisions, bitrate.assumedDecisions, bitrate.executableIntentRatio, bitrate.uncheckedHardDecisions], [1, 2, 0, 1]);
  assert.match(run(['intent', 'reconcile', ...words], { expect: 1 }).stderr, /intent reconcile requires/);
  assert.match(run(['intent', 'reconcile', '--word', 'W-9', '--text', '<paseo-message kind="agent-message">go</paseo-message>', '--file', interpretations], { expect: 1 }).stderr, /not authentic owner input/);

  // Work goes on while the owner is asked: one claim per hypothesis.
  cli(['fix', '--id', 'SPEC-THREE', '--probe', 'grep -q three impl.txt', '--decisions', retry.assumedDecisionId], { expect: 0 });
  cli(['fix', '--id', 'SPEC-DEBUG', '--probe', 'grep -q debug impl.txt', '--decisions', log.assumedDecisionId], { expect: 0 });
  cli(['probe', 'add', '--id', 'P-FOREVER', '--cmd', 'grep -q forever impl.txt'], { expect: 0 });

  // An agent cannot answer for the owner, and an unknown choice is no answer.
  const forged = run(['intent', 'resolve', '--id', retry.assumedDecisionId, '--word', 'W-8', '--text', '<paseo-message kind="agent-message">B</paseo-message>', '--choice', 'B'], { expect: 1 });
  assert.match(forged.stderr, /not authentic owner input \(paseo-agent-envelope\)/);
  assert.match(run(['intent', 'resolve', '--id', retry.assumedDecisionId, '--word', 'W-8', '--text', 'maybe', '--choice', 'C'], { expect: 1 }).stderr, /Unsupported choice: C/);
  assert.equal(cli(['status']).byState.RETIRED, undefined);

  // B: the owner meant the other reading. One bit, bound to a probe.
  const answer = ['intent', 'resolve', '--id', retry.assumedDecisionId, '--word', 'W-8', '--text', 'I meant forever, with backoff', '--choice', 'B',
    '--option-text', 'Retry failed previews forever with backoff', '--probes', 'P-FOREVER'];
  const overridden = cli(answer, { expect: 0 });
  assert.deepEqual([overridden.supersededId, overridden.retiredClaimIds], [retry.assumedDecisionId, ['SPEC-THREE']]);
  const resolved = overridden.resolvedDecision;
  assert.deepEqual([resolved.tier, resolved.status, resolved.kind, resolved.supersedes, resolved.sourceWordId, resolved.probeIds],
    ['owner_directive', 'live', 'goal', retry.assumedDecisionId, 'W-8', ['P-FOREVER']]);
  assert.equal(resolved.text, 'Retry failed previews forever with backoff');
  const replay = cli(answer, { expect: 0 });
  assert.deepEqual([replay.resolvedDecision.id, replay.retiredClaimIds], [resolved.id, []], 'the same answer twice changes nothing');

  // A: the hypothesis was right. It becomes owner policy in place, fenced, and its claim goes on.
  const confirmed = cli(['intent', 'resolve', '--id', log.assumedDecisionId, '--word', 'W-9', '--text', 'yes, debug', '--choice', 'A', '--deny-writes', 'kernel/**'], { expect: 0 });
  assert.deepEqual([confirmed.resolvedDecision.id, confirmed.resolvedDecision.tier, confirmed.resolvedDecision.status, confirmed.resolvedDecision.denyWrites, confirmed.supersededId, confirmed.retiredClaimIds],
    [log.assumedDecisionId, 'owner_directive', 'live', ['kernel/**'], null, []]);
  assert.match(run(['intent', 'resolve', '--id', log.assumedDecisionId, '--word', 'W-9', '--text', 'yes, debug', '--choice', 'confirm'], { expect: 0 }).stdout, new RegExp(`^RESOLVED ${log.assumedDecisionId} -> ${log.assumedDecisionId} \\(goal\\)`));

  const byState = cli(['status']).byState;
  assert.deepEqual([byState.RETIRED, byState.OPEN], [1, 1]);
  const star = northStar();
  assert.doesNotMatch(star, /ASSUMED/);
  assert.match(star, new RegExp(`\\*\\*${resolved.id}\\*\\* Retry failed previews forever with backoff \\[W-8\\] _\\(owner_directive · probes: P-FOREVER\\)_`));
  assert.match(star, /fences: kernel\/\*\*/);
  bitrate = metrics().intentBitrate;
  // The agreed invariant still has neither probe nor fence, and the meter says so.
  assert.deepEqual([bitrate.liveDecisions, bitrate.assumedDecisions, bitrate.probeBackedDecisions, bitrate.fenceBackedDecisions, bitrate.uncheckedDecisions, bitrate.executableIntentRatio],
    [3, 0, 1, 1, 1, 0.6667]);
});

test('Q4 · metrics --json measures the three quantities from what the kernel did beside a clean fourth, and status keeps every line', (t) => {
  const { run, cli, build, metrics, stateDir } = makeRepo(t, { 'api.mjs': 'export const api = 1;\n', 'a.txt': '0\n', 'b.txt': '0\n', 'c.txt': '0\n' });
  const empty = metrics();
  assert.deepEqual(Object.keys(empty), ['verificationThroughput', 'intentBitrate', 'contractGraphWidth', 'cleanliness', 'outcomes']);
  assert.deepEqual(empty.verificationThroughput, {
    totalReceipts: 0, passReceipts: 0, failReceipts: 0, unknownReceipts: 0, flakyProbes: 0, medianProbeMs: 0, totalProbeMs: 0,
    probesPerSec: 0, totalAdmissions: 0, occZeroRetestAdmissions: 0, occZeroRetestRate: 0,
  });
  assert.deepEqual([empty.intentBitrate.liveDecisions, empty.intentBitrate.executableIntentRatio, empty.contractGraphWidth.maxParallelWidth], [0, 1, 0]);

  // Intent: one fence and one probe-backed invariant. Everything the owner decided runs.
  cli(['intent', 'add', '--id', 'D-NO-KERNEL', '--word', 'W-1', '--kind', 'non-goal', '--text', 'never write the kernel', '--deny-writes', 'kernel/**'], { expect: 0 });
  cli(['probe', 'add', '--id', 'P-API', '--cmd', 'grep -q "export const api" api.mjs', '--reads', 'api.mjs', '--shareable'], { expect: 0 });
  cli(['intent', 'add', '--id', 'D-API', '--word', 'W-2', '--kind', 'invariant', '--text', 'the api export stays', '--probes', 'P-API'], { expect: 0 });
  // Contracts: one frozen, one only pinned.
  cli(['contract', 'freeze', '--id', 'C-API', '--owns', 'api.mjs'], { expect: 0 });
  cli(['contract', 'freeze', '--id', 'C-DOCS', '--owns', 'a.txt', '--depends', 'C-API', '--unfrozen'], { expect: 0 });
  for (const id of ['A', 'B', 'C']) {
    cli(['fix', '--id', id, '--probe', `grep -q ready ${id.toLowerCase()}.txt`, '--reads', `${id.toLowerCase()}.txt`, '--scope', `${id.toLowerCase()}.txt`, '--contracts', 'C-API'], { expect: 0 });
  }
  const planned = metrics();
  assert.deepEqual(planned.intentBitrate, {
    liveDecisions: 2, assumedDecisions: 0, probeBackedDecisions: 1, fenceBackedDecisions: 1, executableDecisions: 2, uncheckedDecisions: 0,
    uncheckedHardDecisions: 0, executableIntentRatio: 1, pinnedContracts: 2, frozenContracts: 1, promptCacheHitRate: 0,
  });
  assert.ok(planned.contractGraphWidth.maxParallelWidth >= 3);
  assert.deepEqual([planned.contractGraphWidth.readyNowIds, planned.contractGraphWidth.contractCoverageRatio, planned.contractGraphWidth.hasCycle], [['A', 'B', 'C'], 1, false]);
  assert.equal(planned.verificationThroughput.totalReceipts, 0, 'registering work runs nothing');

  // Three builders on one base. Dispatch never executes probes. Admission records the before and after receipts.
  for (const id of ['A', 'B', 'C']) build(id, { [`${id.toLowerCase()}.txt`]: 'ready\n' });
  assert.deepEqual([metrics().verificationThroughput.failReceipts, metrics().verificationThroughput.passReceipts], [0, 0]);
  const admitted = [
    cli(['admit', '--claim', 'A', '--tokens', '1000', '--cache-tokens', '250'], { expect: 0 }),
    cli(['admit', '--claim', 'B'], { expect: 0 }),
    cli(['admit', '--claim', 'C'], { expect: 0 }),
  ];
  // Only the first lands on an unmoved head; the other two are merges, observed again on the merged tree.
  assert.deepEqual(admitted.map((a) => a.zeroRetest), [true, false, false]);
  const { verificationThroughput: v, intentBitrate: i } = metrics();
  assert.deepEqual([v.totalReceipts, v.passReceipts, v.failReceipts, v.unknownReceipts, v.flakyProbes], [6, 3, 3, 0, 0]);
  assert.deepEqual([v.totalAdmissions, v.occZeroRetestAdmissions, v.occZeroRetestRate], [3, 1, 0.3333]);
  assert.ok(v.totalProbeMs > 0 && v.medianProbeMs >= 0 && v.medianProbeMs <= v.totalProbeMs, JSON.stringify(v));
  assert.equal(v.probesPerSec, Number((v.totalReceipts * 1000 / v.totalProbeMs).toFixed(2)));
  assert.equal(i.promptCacheHitRate, 0.25);

  // The CLI reports the store's own counters, and they are lifetime: retention does not erase them.
  let store = openStore(stateDir);
  const direct = store.oracleMetrics();
  assert.deepEqual([direct.totalReceipts, direct.passReceipts, direct.failReceipts, direct.totalAdmissions, direct.zeroRetestAdmissions, direct.medianProbeMs, direct.totalProbeMs],
    [v.totalReceipts, v.passReceipts, v.failReceipts, v.totalAdmissions, v.occZeroRetestAdmissions, v.medianProbeMs, v.totalProbeMs]);
  store.close();
  const promoted = cli(['promote'], { expect: 0 });
  assert.equal(promoted.promotedIds.length, 3);
  const gcTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'self-loop-gc-iso-'));
  t.after(() => fs.rmSync(gcTmp, { recursive: true, force: true }));
  cli(['gc'], { expect: 0, env: { ...env, TMPDIR: gcTmp } });
  const after = metrics().verificationThroughput;
  // The decision ratchet observes P-API on the verified head; the routine promotion reuses the
  // stored PASS receipts for all three claims and the standing decision.
  assert.equal(promoted.certificationStats.probeRuns, 0);
  assert.equal(after.totalReceipts, v.totalReceipts + 1 + promoted.certificationStats.probeRuns);
  assert.deepEqual([after.failReceipts, after.totalAdmissions, after.occZeroRetestAdmissions], [3, 3, 1]);
  store = openStore(stateDir);
  store.compact({ maxReceiptsPerProbe: 1 });
  store.markProbeFlaky('P-A', 'flipped on identical input');
  const retained = store.listReceiptsForCommit(promoted.advancedTo).length;
  store.close();
  const compacted = metrics().verificationThroughput;
  assert.ok(retained < compacted.totalReceipts, `${retained} retained of ${compacted.totalReceipts} minted`);
  assert.deepEqual([compacted.totalReceipts, compacted.failReceipts, compacted.flakyProbes], [after.totalReceipts, 3, 1]);

  // Text: the numbered quantities, and one Physics line under the status lines that were there before.
  const text = run(['metrics'], { expect: 0 }).stdout;
  assert.match(text, /^=== Self-Loop v5\.1 · Four First-Principles Quantities ===$/m);
  assert.match(text, /^1\. Verification Throughput : \d+ receipt\(s\) \(\d+ pass \| 3 fail \| 0 unknown\).*OCC zero-retest 1\/3 \(33\.3%\)$/m);
  assert.match(text, /^2\. Intent Channel Bitrate  : 2\/2 live decision\(s\) executable \(100\.0%\).*prompt cache 25\.0%$/m);
  assert.match(text, /^3\. Contract Graph Width    : max width \d+ .*1 frozen contract\(s\), coverage 100\.0%/m);
  assert.match(text, /^4\. Cleanliness \(Anti-Rot\)  : score 100\.0% \(3\/3 anchored, \d+ active \/ 0 demoted probe\(s\), 0 dup block\(s\), 0 dead export\(s\)\)$/m);
  const status = run(['status'], { expect: 0 }).stdout.trimEnd().split('\n');
  assert.deepEqual(status.map((line) => line.split(':')[0].trim()),
    ['=== Self-Loop v5.1 ===', 'Verified Head', 'Candidate Head', 'Claims', 'Efficiency', 'Work Eliminated', 'Anti-Nitpick', 'Physics (4Q)']);
  assert.match(status.at(-1), /^Physics \(4Q\)    : verify [\d.]+ probes\/s \(median \d+ms, zero-retest 33\.3%\) \| intent 100\.0% executable \(0 assumed\) \| width \d+ \(1 frozen contract\(s\)\) \| clean 100\.0% \(0 dup, 0 demoted\)$/);
  const snapshot = cli(['status'], { expect: 0 });
  assert.deepEqual([snapshot.verifiedCount, snapshot.totalClaims, snapshot.promptCacheHitRate, snapshot.frontier.verifiedHead], [3, 3, 0.25, promoted.advancedTo]);
  assert.equal(run(['help'], { expect: 0 }).stdout.split('\n')[0], 'Self-Loop v5.1 — Deterministic Oracle & Incremental Behavioral Claim Engine');
  for (const cmd of ['contract', 'metrics']) assert.match(run([cmd, '--help'], { expect: 0 }).stdout, new RegExp(`^self-loop ${cmd} `));
  assert.match(run(['metrics', '--frobnicate'], { expect: 2 }).stderr, /Unknown flag for 'metrics': --frobnicate/);
});

test('Q4 · promote shares one certification session: bisection around a change that breaks a standing probe is answered from evidence observed once', (t) => {
  const { cli, build, metrics } = makeRepo(t, { 'base.txt': '0\n' });
  const fix = (id, probe, reads) => cli(['fix', '--id', id, '--probe', probe, '--reads', reads], { expect: 0 });

  fix('STANDING', 'grep -q stable base.txt && test ! -e poison.txt', 'base.txt,poison.txt');
  build('STANDING', { 'base.txt': 'stable\n' });
  cli(['admit', '--claim', 'STANDING'], { expect: 0 });
  const first = cli(['promote'], { expect: 0 });
  assert.ok(first.advancedTo);
  assert.deepEqual([first.certificationStats.trials, first.certificationStats.probeRuns, first.certificationStats.sessionCacheHits], [1, 0, 1]);
  assert.ok(first.certificationStats.totalDurationMs > 0);

  // Three changes, each green on its own probe. The second one also breaks the standing claim.
  for (const id of ['ONE', 'TWO', 'THREE']) fix(id, `test -f ${id.toLowerCase()}.txt`, `${id.toLowerCase()}.txt`);
  build('ONE', { 'one.txt': '1\n' });
  build('TWO', { 'two.txt': '2\n', 'poison.txt': 'x\n' });
  build('THREE', { 'three.txt': '3\n' });
  const changes = ['ONE', 'TWO', 'THREE'].map((id) => cli(['admit', '--claim', id], { expect: 0 }).changeId);

  const minted = metrics().verificationThroughput.totalReceipts;
  const promoted = cli(['promote'], { expect: 0 });
  // TWO is evicted with its one repair attempt left (REPAIR, not yet QUARANTINE); its neighbours land.
  assert.deepEqual([promoted.promotedIds, promoted.quarantinedIds, promoted.deferredRebaseIds], [[changes[0], changes[2]], [], []]);
  const stats = promoted.certificationStats;
  assert.ok(stats.trials > 1, `bisection ran ${stats.trials} trial(s)`);
  assert.ok(stats.sessionCacheHits > 0, JSON.stringify(stats));
  assert.deepEqual(Object.keys(stats), ['trials', 'probeRuns', 'sessionCacheHits', 'setupsBuilt', 'totalDurationMs']);
  // STANDING runs cold on the red tip; unchanged admitted PASS receipts are reused from the store
  // and session cache hits answer subsequent trials.
  assert.ok(stats.probeRuns >= 1 && stats.totalDurationMs > 0, JSON.stringify(stats));

  const status = cli(['status'], { expect: 0 });
  assert.deepEqual(status.byState, { LANDED: 3, REPAIR: 1 });
  assert.deepEqual([status.verifiedCount, status.frontier.verifiedHead, status.frontier.candidateHead], [3, promoted.advancedTo, promoted.advancedTo]);
  const v = metrics().verificationThroughput;
  assert.equal(v.totalReceipts - minted, stats.probeRuns);
  assert.deepEqual([v.totalAdmissions, v.occZeroRetestAdmissions], [4, 2], 'STANDING and ONE landed on an unmoved head; a survivor the train re-journals is not a new admission');
});


test('C4 · promote streams the red tip, isolates the red set inside the lockfile epoch, lands every healthy change and records probe rent', (t) => {
  const { repo, run, cli, build, write, inStore, git } = makeRepo(t, { 'package-lock.json': lock('0.24.0'), 'base.txt': '0\n' });
  // The install a developer made in the working tree: what the kernel links into a clean checkout.
  fs.mkdirSync(path.join(repo, 'node_modules/esbuild'), { recursive: true });
  const fix = (id, probe, reads) => cli(['fix', '--id', id, '--probe', probe, ...(reads ? ['--reads', reads] : [])], { expect: 0 });
  const land = (id, edits) => {
    build(id, edits);
    return cli(['admit', '--claim', id], { expect: 0 }).changeId;
  };
  const rent = (probeId) => inStore((store) => {
    const { runs, catches, consecutive_green_promotes: greens, last_red_at: lastRedAt } = store.getProbeRent(probeId) ?? {};
    return { runs, catches, greens, red: Boolean(lastRedAt) };
  });

  // A standing obligation with no declared reads: the whole tree is its closure, so nothing singles out a suspect.
  fix('GUARD', 'grep -q stable base.txt && { test ! -e poison.txt || { echo "Error: poison.txt present" >&2; exit 1; }; }');
  land('GUARD', { 'base.txt': 'stable\n' });
  const first = cli(['promote'], { expect: 0 });
  assert.deepEqual([first.tipFailures, first.certificationStats.trials], [[], 1], 'a green promotion reports no tip failure');
  assert.deepEqual(rent('P-GUARD'), { runs: undefined, catches: undefined, greens: undefined, red: false }, 'reused admit PASS receipt records zero fake rent');

  // Two changes in the old lockfile epoch ...
  fix('ONE', 'test -f one.txt', 'one.txt');
  fix('TWO', 'test -f two.txt', 'two.txt');
  build('ONE', { 'one.txt': '1\n' });
  build('TWO', { 'two.txt': '2\n' });
  const changes = { ONE: cli(['admit', '--claim', 'ONE'], { expect: 0 }).changeId, TWO: cli(['admit', '--claim', 'TWO'], { expect: 0 }).changeId };
  // ... then the bump: the developer installs the new lockfile, and the host install now vouches
  // for no tree older than it.
  write('package-lock.json', lock('0.25.0'));
  fix('BUMP', 'grep -q 0.25.0 package-lock.json', 'package-lock.json');
  changes.BUMP = land('BUMP', { 'package-lock.json': lock('0.25.0') });
  // A later change, green on its own probe, breaks the standing claim. One healthy change follows it.
  fix('BREAK', 'test -f four.txt', 'four.txt');
  changes.BREAK = land('BREAK', { 'four.txt': '4\n', 'poison.txt': 'x\n' });
  fix('TAIL', 'test -f five.txt', 'five.txt');
  changes.TAIL = land('TAIL', { 'five.txt': '5\n' });

  const promoted = run(['promote'], { expect: 0 });
  const [headline, ...summary] = promoted.stdout.trimEnd().split('\n');
  assert.match(headline, /^PROMOTED [0-9a-f]{40}$/);
  const verifiedHead = headline.split(' ')[1];
  // The failing receipt is said on stderr while the promotion is still running, and repeated in the summary.
  const tipFail = /^ {2}TIP FAIL \[GUARD\/P-GUARD\]: Error: poison\.txt present \((\/.+)\)$/;
  assert.deepEqual(promoted.stderr.trimEnd().split('\n').map((line) => tipFail.test(line)), [true]);
  assert.deepEqual(summary, [promoted.stderr.trimEnd()]);
  const witnessPath = tipFail.exec(summary[0])[1];
  assert.match(fs.readFileSync(witnessPath, 'utf8'), /Error: poison\.txt present/);

  // Every healthy change landed, on both sides of the bump; only the regression was evicted.
  assert.deepEqual(git('ls-tree', '-r', '--name-only', verifiedHead).split('\n').filter((file) => /^(one|two|four|five|poison)\.txt$/.test(file)), ['five.txt', 'one.txt', 'two.txt']);
  assert.equal(git('show', `${verifiedHead}:package-lock.json`), lock('0.25.0').trim());
  const status = cli(['status'], { expect: 0 });
  assert.deepEqual(status.byState, { LANDED: 5, REPAIR: 1 });
  assert.deepEqual([status.frontier.verifiedHead, status.frontier.candidateHead], [verifiedHead, verifiedHead]);
  inStore((store) => {
    assert.equal(store.getClaim('BREAK').state, 'REPAIR');
    assert.deepEqual(store.listAdmissions({ unpromotedOnly: true }), []);
    // The evicted change left the journal; the floor was the bump, with two changes of this batch below it.
    assert.deepEqual(store.listAdmissions().map((row) => row.changeId).slice(1), [changes.ONE, changes.TWO, changes.BUMP, changes.TAIL]);
  });
  // Rent: only cold executions count (reused admit PASS receipts record no fake runs/greens).
  assert.deepEqual(rent('P-GUARD'), { runs: 1, catches: 1, greens: 0, red: true });
  assert.deepEqual(rent('P-ONE'), { runs: undefined, catches: undefined, greens: undefined, red: false });
  assert.deepEqual(rent('P-BREAK'), { runs: undefined, catches: undefined, greens: undefined, red: false }, 'reused green receipt records no fake rent');

  // The same regression alone: nothing survives, and the JSON result still carries the witness.
  fix('AGAIN', 'test -f six.txt', 'six.txt');
  changes.AGAIN = land('AGAIN', { 'six.txt': '6\n', 'poison.txt': 'x\n' });
  const refusedRun = run(['promote', '--json'], { expect: 1 });
  assert.equal(refusedRun.stderr, '', 'under --json nothing is streamed: stdout is the result');
  const refused = JSON.parse(refusedRun.stdout);
  assert.deepEqual([refused.advancedTo, refused.promotedIds, refused.conflicts], [null, [], [{ changeIds: [changes.AGAIN], reason: 'verification-failed' }]]);
  assert.deepEqual(refused.tipFailures.map((f) => [f.claimId, f.probeId, f.verdict, f.diagnostic]), [['GUARD', 'P-GUARD', 'FAIL', 'Error: poison.txt present']]);
  assert.ok(fs.existsSync(refused.tipFailures[0].witnessPath));
  assert.deepEqual(rent('P-GUARD'), { runs: 2, catches: 2, greens: 0, red: true });
  assert.equal(rent('P-ONE').greens, undefined, 'no promotion, no streak');

  // The host install drifts from the tip: nothing can be observed, so the promotion is deferred, with why.
  write('package-lock.json', lock('0.24.0'));
  const deferredRun = run(['promote'], { expect: 1 });
  const deferredLines = deferredRun.stdout.trimEnd().split('\n');
  assert.equal(deferredLines[0], 'PROMOTION DEFERRED (UNKNOWN / INFRA)');
  assert.ok(deferredLines.length >= 2 && deferredLines.length <= 6, 'short-circuits after the first parallel wave of UNKNOWN standing probes');
  for (const line of deferredLines.slice(1)) assert.match(line, /^ {2}TIP FAIL \[\w+\/P-\w+\]: .*dependency drift: package-lock\.json/);
  assert.deepEqual(deferredRun.stderr.trimEnd().split('\n').sort(), deferredLines.slice(1).sort());
  const deferred = cli(['promote'], { expect: 1 });
  assert.deepEqual([deferred.infraBlocked, deferred.conflicts[0].reason], [true, 'verification-unknown']);
  assert.ok(deferred.tipFailures.length >= 1 && deferred.tipFailures.length <= 5);
  assert.ok(deferred.tipFailures.every((f) => f.verdict === 'UNKNOWN'));
  assert.equal(cli(['status']).frontier.verifiedHead, verifiedHead, 'a deferred promotion moves nothing');
});

test('C4 · the red set and the epoch floor keep the search to four trials, and one evicted change costs one probe run per trial', (t) => {
  const { repo, cli, build, write } = makeRepo(t, { 'package-lock.json': lock('0.24.0'), 'base.txt': 'stable\n' });
  fs.mkdirSync(path.join(repo, 'node_modules/esbuild'), { recursive: true });
  const land = (id, probe, reads, edits) => {
    cli(['fix', '--id', id, '--probe', probe, ...(reads ? ['--reads', reads] : [])], { expect: 0 });
    build(id, edits);
    return cli(['admit', '--claim', id, '--allow-green-base'], { expect: 0 }).changeId;
  };
  land('GUARD', 'grep -q stable base.txt && test ! -e poison.txt', null, { 'guard.txt': 'g\n' });
  cli(['promote'], { expect: 0 });
  const ids = [land('ONE', 'test -f one.txt', 'one.txt', { 'one.txt': '1\n' }), land('TWO', 'test -f two.txt', 'two.txt', { 'two.txt': '2\n' })];
  write('package-lock.json', lock('0.25.0'));
  ids.push(land('BUMP', 'grep -q 0.25.0 package-lock.json', 'package-lock.json', { 'package-lock.json': lock('0.25.0') }));
  const culprit = land('BREAK', 'test -f four.txt', 'four.txt', { 'four.txt': '4\n', 'poison.txt': 'x\n' });
  ids.push(land('TAIL', 'test -f five.txt', 'five.txt', { 'five.txt': '5\n' }));

  const promoted = cli(['promote'], { expect: 0 });
  assert.deepEqual([promoted.promotedIds, promoted.conflicts], [ids, [{ changeIds: [culprit], reason: 'verification-failed' }]]);
  assert.deepEqual([promoted.infraBlocked, promoted.lockfileEpochBlocked], [undefined, undefined], 'no trial entered the old epoch');
  assert.deepEqual(promoted.tipFailures.map((f) => [f.claimId, f.probeId]), [['GUARD', 'P-GUARD']]);
  // tip (GUARD cold, 5 survivors reused from admit) -> floor prefix (GUARD) -> prefix with regression
  // (GUARD) -> survivor tip (GUARD cold, survivors hit session cache).
  const { trials, probeRuns, sessionCacheHits } = promoted.certificationStats;
  assert.deepEqual({ trials, probeRuns, sessionCacheHits }, { trials: 4, probeRuns: 4, sessionCacheHits: 9 });
});

const PACK_SRC = 'export function compileContextPack({ store, claim, role = "builder" }) {\n  return { store, claim, role };\n}\nexport const renamedLater = 1;\n';
const CALLER_SRC = "import { compileContextPack } from './pack.mjs';\nexport const run = (claim) => compileContextPack({ claim });\nexport const again = (claim) => compileContextPack({ claim, role: 'prober' });\n";

function contextRepo(t) {
  const fx = makeRepo(t, { 'src/pack.mjs': PACK_SRC, 'src/cli.mjs': CALLER_SRC });
  const { cli } = fx;
  cli(['contract', 'freeze', '--id', 'C-PACK', '--owns', 'src/pack.mjs'], { expect: 0 });
  cli(['intent', 'add', '--id', 'D-PACK', '--word', 'W-1', '--kind', 'goal', '--scope', 'src/pack.mjs', '--text', 'packs stay commit-pinned'], { expect: 0 });
  cli(['fix', '--id', 'PACK-CLAIM', '--title', 'Pack carries its seams', '--scope', 'src/pack.mjs', '--contracts', 'C-PACK', '--decisions', 'D-PACK',
    '--probe', 'grep -q seams src/pack.mjs', '--holdout-probe', 'grep -q SECRET-EDGE-CASE src/pack.mjs', '--reads', 'src/pack.mjs'], { expect: 0 });
  return fx;
}

test('C4 · where locates a symbol, a claim and a probe in under 150 tokens and redacts a holdout for a builder', (t) => {
  const { run, cli, write, baseSha } = contextRepo(t);

  const symbol = cli(['where', 'compileContextPack'], { expect: 0 });
  assert.deepEqual([symbol.found, symbol.kind, symbol.query], [true, 'symbol', 'compileContextPack']);
  assert.deepEqual(symbol.definitions.map((d) => [d.file, d.line, d.exported]), [['src/pack.mjs', 1, true]]);
  assert.match(symbol.definitions[0].signature, /^export function compileContextPack\(/);
  assert.deepEqual(symbol.callers.map((c) => `${c.file}:${c.line}`), ['src/cli.mjs:1', 'src/cli.mjs:2', 'src/cli.mjs:3']);
  assert.deepEqual([symbol.contracts, symbol.claims, symbol.decisions], [['C-PACK'], ['PACK-CLAIM'], ['D-PACK']]);
  assert.deepEqual(symbol.probes, [{ id: 'P-PACK-CLAIM', surface: 'cli' }], 'the default role is builder: no holdout');
  assert.deepEqual(cli(['where', '--query', 'compileContextPack'], { expect: 0 }), symbol, '--query is the positional');

  const text = run(['where', 'compileContextPack'], { expect: 0 }).stdout.trimEnd();
  assert.deepEqual(text.split('\n'), [
    'WHERE compileContextPack [symbol]',
    'DEF: src/pack.mjs:1 export function compileContextPack({ store, claim, role = "builder" })',
    'CALLERS: src/cli.mjs:1, src/cli.mjs:2, src/cli.mjs:3',
    'CONTRACTS: C-PACK',
    'CLAIMS/PROBES: PACK-CLAIM / P-PACK-CLAIM',
    'DECISIONS: D-PACK',
  ]);
  assert.ok(estimateTokens(text) < 150);

  // A claim id and a probe id resolve before code names do.
  const claim = cli(['where', 'PACK-CLAIM'], { expect: 0 });
  assert.deepEqual([claim.kind, claim.claims, claim.contracts, claim.decisions], ['claim', ['PACK-CLAIM'], ['C-PACK'], ['D-PACK']]);
  assert.ok(claim.definitions.some((d) => d.file === 'src/pack.mjs'));
  assert.deepEqual([cli(['where', 'P-PACK-CLAIM'], { expect: 0 }).kind, cli(['where', 'P-PACK-CLAIM']).claims], ['probe', ['PACK-CLAIM']]);

  // A builder learns that the holdout exists, and nothing else about it.
  const hidden = run(['where', 'P-PACK-CLAIM-holdout', '--json'], { expect: 0 });
  assert.deepEqual(JSON.parse(hidden.stdout), {
    found: true, kind: 'probe', query: 'P-PACK-CLAIM-holdout', definitions: [], callers: [], contracts: [], claims: [], decisions: [],
    redactedHoldout: true, probes: [{ id: 'P-PACK-CLAIM-holdout', holdout: true, redacted: true }],
  });
  const hiddenText = run(['where', 'P-PACK-CLAIM-holdout', '--role', 'builder'], { expect: 0 }).stdout;
  assert.equal(hiddenText, 'WHERE P-PACK-CLAIM-holdout [probe]: holdout probe, redacted for role builder\n');
  for (const out of [hidden.stdout, hiddenText, JSON.stringify(claim), text]) assert.doesNotMatch(out, /SECRET-EDGE-CASE/);
  for (const role of ['prober', 'lead']) {
    const cleared = cli(['where', 'P-PACK-CLAIM-holdout', '--role', role], { expect: 0 });
    assert.deepEqual([cleared.redactedHoldout, cleared.probes, cleared.claims], [undefined, [{ id: 'P-PACK-CLAIM-holdout', surface: 'cli', holdout: true }], ['PACK-CLAIM']]);
    assert.match(run(['where', 'PACK-CLAIM', '--role', role], { expect: 0 }).stdout, /^CLAIMS\/PROBES: PACK-CLAIM \/ P-PACK-CLAIM, P-PACK-CLAIM-holdout \(holdout\)$/m);
  }

  // The working tree by default, a commit with --base; nothing found is exit 1, in both formats.
  write('src/pack.mjs', PACK_SRC.replace('renamedLater', 'renamedNow'));
  assert.equal(cli(['where', 'renamedNow'], { expect: 0 }).definitions[0].line, 4);
  assert.deepEqual([cli(['where', 'renamedNow', '--base', baseSha], { expect: 1 }).found, cli(['where', 'renamedLater', '--base', 'HEAD'], { expect: 0 }).found], [false, true]);
  assert.equal(run(['where', 'noSuchSymbolAnywhere'], { expect: 1 }).stdout, 'WHERE noSuchSymbolAnywhere: not found (no symbol, claim or probe matches)\n');
  assert.match(run(['where'], { expect: 1 }).stderr, /where requires a <query>/);
  assert.match(run(['where', 'x', '--role', 'owner'], { expect: 1 }).stderr, /Invalid --role: owner \(expected builder, prober, reviewer or lead\)/);
  assert.match(run(['where', 'x', '--frobnicate'], { expect: 2 }).stderr, /Unknown flag for 'where': --frobnicate/);

  // However many callers and claims there are, the answer stays under 150 tokens and says what it cut.
  const callers = Array.from({ length: 40 }, (_, i) => `export const callSiteNumber${i} = () => compileContextPack({ claim: ${i} });`);
  write('src/pack.mjs', PACK_SRC);
  write('src/deeply/nested/directory/with-a-long-name/consumer.mjs', ["import { compileContextPack } from '../../../../pack.mjs';", ...callers].join('\n') + '\n');
  for (let i = 0; i < 8; i++) cli(['fix', '--id', `WIDE-CLAIM-WITH-A-LONG-IDENTIFIER-${i}`, '--scope', 'src/pack.mjs', '--probe', 'true'], { expect: 0 });
  const wide = run(['where', 'compileContextPack'], { expect: 0 }).stdout.trimEnd();
  assert.ok(estimateTokens(wide) < 150, `${estimateTokens(wide)} tokens:\n${wide}`);
  assert.equal(wide.split('\n').length, 6);
  assert.match(wide, /^CALLERS: .* \+\d+$/m);
  assert.match(wide, /^CLAIMS\/PROBES: .* \+\d+ \/ .* \+\d+$/m);
  assert.equal(cli(['where', 'compileContextPack']).callers.length, 44, 'the JSON answer is complete');
});

test('C4 · pack and dispatch carry the @SEAMS map of the claim scope in the task, and the cacheable prefix does not move', (t) => {
  const { repo, run, cli, write, inStore, baseSha } = contextRepo(t);
  const seams = '## Architecture Seams (@SEAMS)';

  const pack = cli(['pack', '--claim', 'PACK-CLAIM'], { expect: 0 });
  const section = pack.dynamicTask.slice(pack.dynamicTask.indexOf(seams)).split('\n');
  assert.equal(section[0], seams);
  // The scope exports compileContextPack; src/cli.mjs calls it. That is the seam a change of its signature crosses.
  assert.equal(section[1], 'IN  src/pack.mjs:L1 compileContextPack <- src/cli.mjs');
  assert.doesNotMatch(pack.stablePrefix, /@SEAMS/);
  assert.equal(pack.snapshotSha, baseSha);

  // The same pack compiled without the map: an identical prefix, byte for byte, so the prompt cache still hits.
  const bare = inStore((store) => compileContextPack({ store, repoDir: repo, claim: store.getClaim('PACK-CLAIM'), role: 'builder', baseSha }));
  assert.doesNotMatch(bare.dynamicTask, /@SEAMS/);
  assert.deepEqual([pack.prefixHash, pack.stablePrefix], [bare.prefixHash, bare.stablePrefix]);
  assert.match(run(['pack', '--claim', 'PACK-CLAIM'], { expect: 0 }).stdout, /\n---\n# TASK PACK-CLAIM[\s\S]*## Architecture Seams \(@SEAMS\)\nIN {2}src\/pack\.mjs:L1 compileContextPack <- src\/cli\.mjs\n/);

  // The map is read from the commit the pack is pinned to; --worktree reads the working tree instead.
  write('src/extra.mjs', "import { compileContextPack } from './pack.mjs';\nexport const extra = compileContextPack({});\n");
  assert.doesNotMatch(cli(['pack', '--claim', 'PACK-CLAIM']).dynamicTask, /src\/extra\.mjs/);
  const dirty = cli(['pack', '--claim', 'PACK-CLAIM', '--worktree'], { expect: 0 });
  assert.match(dirty.dynamicTask, /IN {2}src\/pack\.mjs:L1 compileContextPack <- src\/cli\.mjs, src\/extra\.mjs/);
  assert.deepEqual([dirty.prefixHash, dirty.snapshotSha], [pack.prefixHash, null]);

  // A claim whose scope has no seam gets no section, and the builder hand-off file carries the same map.
  cli(['fix', '--id', 'DOCS', '--scope', 'notes.txt', '--probe', 'test -f notes.txt'], { expect: 0 });
  assert.doesNotMatch(cli(['pack', '--claim', 'DOCS']).dynamicTask, /@SEAMS/);
  const dispatched = cli(['dispatch', '--claim', 'PACK-CLAIM'], { expect: 0 });
  const handoff = fs.readFileSync(dispatched.packFile, 'utf8');
  assert.match(handoff, /## Architecture Seams \(@SEAMS\)\nIN {2}src\/pack\.mjs:L1 compileContextPack <- src\/cli\.mjs\n/);
  assert.doesNotMatch(handoff, /SECRET-EDGE-CASE/);
});

const FLAGS = 'export const left = true;\nexport const right = false;\n';
const LEFT_TEST = "import { left } from '../src/flags.mjs';\nif (!left) process.exit(1);\n";
const RIGHT_TEST = "import { right } from '../src/flags.mjs';\nif (right) process.exit(1);\n";
const MERGED_TEST = "import { left, right } from '../src/flags.mjs';\nif (!left || right) process.exit(1);\n";
const MERGE_EDITS = { 'test/left.mjs': null, 'test/right.mjs': null, 'test/merged.mjs': MERGED_TEST };

test('C4 · a --consolidate claim is refused for a product edit or a lost mutant kill, and admitted when the merged test dominates', (t) => {
  const { run, cli, build, inStore } = makeRepo(t, { 'src/flags.mjs': FLAGS, 'test/left.mjs': LEFT_TEST, 'test/right.mjs': RIGHT_TEST });
  const receipts = () => cli(['metrics']).verificationThroughput.totalReceipts;
  // Two standing obligations, each with its own test file.
  cli(['fix', '--id', 'LEFT', '--probe', 'node test/left.mjs'], { expect: 0 });
  cli(['fix', '--id', 'RIGHT', '--probe', 'node test/right.mjs'], { expect: 0 });
  assert.equal(cli(['matrix'], { expect: 0 }).alreadySatisfiedClaimIds.length, 2);
  cli(['promote'], { expect: 0 });

  for (const id of ['SNEAK', 'WEAK', 'MERGE']) {
    const registered = cli(['fix', '--id', id, '--consolidate', '--scope', 'test', '--probe', 'node test/merged.mjs'], { expect: 0 });
    assert.equal(registered.claim.consolidate, true);
  }
  assert.equal(cli(['claim', 'add', '--id', 'BY-HAND', '--probes', 'P-MERGE', '--consolidate'], { expect: 0 }).consolidate, true);
  assert.equal(inStore((store) => store.getClaim('LEFT').consolidate), false);

  // 1. The consolidation also "tidies" a product file. Certain from the diff: refused before a probe or a mutant runs.
  build('SNEAK', { ...MERGE_EDITS, 'src/flags.mjs': FLAGS + '// tidied\n' });
  const before = receipts();
  const sneak = cli(['admit', '--claim', 'SNEAK'], { expect: 1 });
  assert.deepEqual([sneak.admitted, sneak.reason, sneak.modifiedSourceFiles, sneak.state, sneak.repairBudgetRemaining],
    [false, 'source-modified-in-test-consolidation', ['src/flags.mjs'], 'REPAIR', 0]);
  assert.match(sneak.hint, /Consolidation claim SNEAK is test-only, but the change edits src\/flags\.mjs/);
  assert.equal(receipts(), before, 'a boundary is certain: refused without running a probe');

  // 2. The merged test is green, but it dropped the assertion on `right`: one mutant the old tests killed survives.
  build('WEAK', { ...MERGE_EDITS, 'test/merged.mjs': LEFT_TEST });
  const weak = cli(['admit', '--claim', 'WEAK'], { expect: 1 });
  assert.deepEqual([weak.admitted, weak.reason, weak.lostKills.length, weak.modifiedSourceFiles, weak.state], [false, 'consolidation-dominance-failed', 1, [], 'REPAIR']);
  assert.match(weak.hint, /Consolidation lost 1 of 2 mutant kill\(s\) the standing probes had: /);
  assert.equal(inStore((store) => store.getClaim('WEAK').lastFailureSummary), weak.hint.split('\n')[0], 'the repair pack says why');
  assert.equal(cli(['status']).frontier.candidateHead, cli(['status']).frontier.verifiedHead, 'neither refusal moved the candidate');

  // 3. One file, both assertions: every mutant that was killed still is.
  build('MERGE', MERGE_EDITS);
  const merged = cli(['admit', '--claim', 'MERGE'], { expect: 0 });
  assert.equal(merged.admitted, true);
  assert.deepEqual(merged.consolidation, { dominated: true, totalMutants: 2, beforeKills: 2, afterKills: 2, gainedKills: 0, zeroRentProbeIds: [] });
  assert.deepEqual(merged.attention.filter((line) => line.startsWith('consolidation')), []);
  // The standing probes follow their assertions into the merged file, and the consolidation lands.
  for (const id of ['P-LEFT', 'P-RIGHT']) inStore((s) => s.putProbe({ ...s.getProbe(id), command: 'node test/merged.mjs' }, { allowSupersede: true }));
  const promoted = cli(['promote'], { expect: 0 });
  assert.deepEqual([promoted.promotedIds, promoted.tipFailures], [[merged.changeId], []]);
  assert.deepEqual(cli(['status']).byState, { MOOT: 2, REPAIR: 2, LANDED: 1, OPEN: 1 });

  // A claim without the flag is not held to dominance, and says nothing about it.
  cli(['fix', '--id', 'PLAIN', '--probe', 'test -f plain.txt'], { expect: 0 });
  build('PLAIN', { 'plain.txt': 'p\n', 'src/flags.mjs': FLAGS + '// a product edit\n' });
  const plain = cli(['admit', '--claim', 'PLAIN'], { expect: 0 });
  assert.deepEqual([plain.admitted, plain.consolidation], [true, undefined]);
  assert.match(run(['fix', '--help'], { expect: 0 }).stdout, /--consolidate\s+Test-only consolidation/);
});

test('C4 · consolidate plans from probe rent, --apply demotes zero-rent probes, a demoted probe is owed only at --full-sweep and a red re-activates it', (t) => {
  const { run, cli, inStore } = makeRepo(t, { 'src/a.mjs': 'export const used = 1;\n', 'README.md': 'Run `self-loop where used`, then `self-loop consolidate`, never `self-loop frobnicate`.\n' });
  const tier = (id) => inStore((store) => store.getProbe(id).tier);
  cli(['intent', 'add', '--id', 'D-KEEP', '--word', 'W-1', '--kind', 'invariant', '--text', 'the export stays', '--probes', 'P-BOUND'], { expect: 0 });
  cli(['probe', 'add', '--id', 'P-BOUND', '--cmd', 'grep -q used src/a.mjs'], { expect: 0 });
  cli(['fix', '--id', 'IDLE', '--probe', 'test -f src/a.mjs'], { expect: 0 });
  cli(['fix', '--id', 'ANCHORED', '--decisions', 'D-KEEP', '--probe', 'grep -q export src/a.mjs'], { expect: 0 });
  cli(['matrix'], { expect: 0 });

  // Before anything was promoted no probe has a streak: the plan names the structure, not the probes.
  const fresh = cli(['consolidate'], { expect: 0 });
  assert.deepEqual([fresh.needed, fresh.demotedProbeIds, fresh.cleanliness.zeroRentCandidateCount], [true, undefined, 0]);
  assert.deepEqual(fresh.proposals.map((p) => [p.kind, p.severity, p.targets]), [
    ['unanchored-claims', 'high', ['IDLE']],
    ['dead-exports', 'medium', [{ file: 'src/a.mjs', symbol: 'used' }]],
    // `where` and `consolidate` are commands the docs may name; `frobnicate` is not.
    ['dead-doc-commands', 'medium', [{ file: 'README.md', command: 'frobnicate' }]],
  ]);
  for (let i = 0; i < 2; i++) assert.equal(cli(['promote', '--full-sweep'], { expect: 0 }).tipFailures.length, 0);

  // Two green promotions, no catch: zero rent at a threshold of 2, not at the default 5. A probe a live decision binds is never a candidate.
  assert.equal(cli(['consolidate']).cleanliness.zeroRentCandidateCount, 0);
  const plan = cli(['consolidate', '--min-promotes', '2'], { expect: 0 });
  assert.deepEqual(plan.proposals.find((p) => p.kind === 'zero-rent-probes'), { kind: 'zero-rent-probes', severity: 'medium', summary: 'Review probes eligible for demotion', targets: ['P-IDLE', 'P-ANCHORED'] });
  assert.deepEqual([plan.demotedProbeIds, tier('P-IDLE'), tier('P-ANCHORED')], [undefined, 'active', 'active'], 'a plan demotes nothing');
  const text = run(['consolidate', '--min-promotes', '2'], { expect: 0 }).stdout.trimEnd().split('\n');
  assert.match(text[0], /^CONSOLIDATION NEEDED: 4 proposal\(s\) \| cleanliness \d+\.\d% \| 2 zero-rent probe\(s\) after 2 green promotion\(s\)$/);
  assert.ok(text.includes('  [medium] zero-rent-probes (2): Review probes eligible for demotion: P-IDLE, P-ANCHORED'));
  assert.ok(text.includes('  [medium] dead-doc-commands (1): Update obsolete command examples: README.md: frobnicate'));

  const applied = cli(['consolidate', '--min-promotes', '2', '--apply'], { expect: 0 });
  assert.deepEqual(applied.demotedProbeIds, ['P-IDLE', 'P-ANCHORED']);
  assert.deepEqual([tier('P-IDLE'), tier('P-ANCHORED'), tier('P-BOUND')], ['demoted', 'demoted', 'active']);
  assert.deepEqual(cli(['consolidate', '--min-promotes', '2', '--apply']).demotedProbeIds, [], 'idempotent');
  assert.equal(run(['consolidate', '--min-promotes', '2', '--apply'], { expect: 0 }).stdout.trimEnd().split('\n').at(-1), '  DEMOTED: none');
  const { cleanliness } = cli(['metrics']);
  assert.deepEqual([cleanliness.activeStandingProbes, cleanliness.demotedProbes, cleanliness.zeroRentCandidateCount], [1, 2, 0]);
  assert.match(run(['consolidate', '--min-promotes', '0'], { expect: 1 }).stderr, /Invalid --min-promotes: 0/);

  // Registering a probe again without --tier keeps its tier; --tier sets it, and only to a tier that exists.
  assert.match(run(['probe', 'add', '--id', 'P-IDLE', '--cmd', 'test -f src/gone.mjs'], { expect: 1 }).stderr, /probe-immutable/);
  assert.equal(inStore((s) => s.putProbe({ ...s.getProbe('P-IDLE'), command: 'test -f src/gone.mjs' }, { allowSupersede: true })).tier, 'demoted');
  assert.equal(cli(['fix', '--id', 'NIGHTLY', '--probe', 'true', '--holdout-probe', 'true', '--tier', 'soak'], { expect: 0 }).requiredProbeIds.length, 2);
  assert.deepEqual([tier('P-NIGHTLY'), tier('P-NIGHTLY-holdout')], ['soak', 'soak']);
  assert.equal(cli(['probe', 'add', '--id', 'P-NIGHTLY', '--cmd', 'true', '--tier', 'active'], { expect: 0 }).tier, 'active');
  assert.match(run(['probe', 'add', '--id', 'P-X', '--cmd', 'true', '--tier', 'weekly'], { expect: 1 }).stderr, /Invalid --tier: weekly \(expected active \| demoted \| soak\)/);
  assert.equal(inStore((store) => store.getProbe('P-X')), null);

  // The demoted probe is red now. A routine promotion does not owe it; a full sweep does, says so, and the catch re-activates it.
  const routine = cli(['promote'], { expect: 0 });
  assert.deepEqual([routine.tipFailures, routine.certificationStats.probeRuns], [[], 1], 'only the newly active P-NIGHTLY runs cold; P-BOUND reuses its stored PASS receipt');
  const sweep = cli(['promote', '--full-sweep'], { expect: 1 });
  assert.deepEqual(sweep.tipFailures.map((f) => [f.claimId, f.probeId, f.verdict]), [['IDLE', 'P-IDLE', 'FAIL']]);
  assert.equal(sweep.certificationStats.probeRuns, 4, 'the two demoted probes as well');
  assert.deepEqual([tier('P-IDLE'), tier('P-ANCHORED')], ['active', 'demoted']);
  assert.deepEqual(inStore((store) => [store.getProbeRent('P-IDLE').catches, store.getProbeRent('P-IDLE').consecutive_green_promotes]), [1, 0]);
  assert.equal(cli(['promote'], { expect: 1 }).tipFailures.length, 1, 'active again: owed at every promotion');
  // An amended claim registers its probe again: still demoted.
  cli(['fix', '--id', 'ANCHORED', '--decisions', 'D-KEEP', '--probe', 'grep -q export src/a.mjs', '--allow-amend'], { expect: 0 });
  assert.equal(tier('P-ANCHORED'), 'demoted');
});

const DUP = ['one();', 'two();', 'three();', 'four();', 'five();', 'six();'];

test('C4 · metrics [--json] and status report all four quantities, and the fourth is read from the working tree and the store', (t) => {
  const { run, cli } = makeRepo(t, {
    'src/a.mjs': ['export const used = 1;', ...DUP, 'export const unused = 2;'].join('\n') + '\n',
    'src/b.mjs': ["import { used } from './a.mjs';", ...DUP, 'const local = used;'].join('\n') + '\n',
  });
  const clean = cli(['metrics'], { expect: 0 });
  assert.deepEqual(Object.keys(clean), ['verificationThroughput', 'intentBitrate', 'contractGraphWidth', 'cleanliness', 'outcomes']);
  // No claim, no decision, no probe: only the structure counts, and it has one duplicate block and one dead export.
  assert.deepEqual(clean.cleanliness, {
    anchoredClaims: 0, unanchoredClaims: 0, anchoredObligationRatio: 1, activeStandingProbes: 0, demotedProbes: 0, soakProbes: 0, zeroRentCandidateCount: 0,
    duplicateBlockCount: 1, deadExportCount: 1, waveNamedTestFileCount: 0, top3MonolithShare: 1, deadDocCommandCount: 0, scopedDecisionRatio: 1, cleanlinessScore: 0.95,
  });

  cli(['intent', 'add', '--id', 'D-GOAL', '--word', 'W-1', '--kind', 'goal', '--text', 'ship the thing'], { expect: 0 });
  cli(['fix', '--id', 'ANCHORED', '--decisions', 'D-GOAL', '--probe', 'true'], { expect: 0 });
  cli(['fix', '--id', 'ORPHAN', '--probe', 'true'], { expect: 0 });
  cli(['probe', 'add', '--id', 'P-OLD', '--cmd', 'true', '--tier', 'demoted'], { expect: 0 });
  cli(['probe', 'add', '--id', 'P-NIGHTLY', '--cmd', 'true', '--tier', 'soak'], { expect: 0 });
  const { cleanliness: c, ...three } = cli(['metrics'], { expect: 0 });
  assert.deepEqual([c.anchoredClaims, c.unanchoredClaims, c.anchoredObligationRatio, c.activeStandingProbes, c.demotedProbes, c.soakProbes], [1, 1, 0.5, 2, 1, 1]);
  // (anchored 0.5 + scoped decisions 1 + structure 0.8 + no dead doc command 1) / 4
  assert.equal(c.cleanlinessScore, 0.825);
  assert.deepEqual([three.verificationThroughput.totalReceipts, three.intentBitrate.liveDecisions, three.contractGraphWidth.readyNowIds], [0, 1, ['ANCHORED', 'ORPHAN']]);

  const text = run(['metrics'], { expect: 0 }).stdout.trimEnd().split('\n');
  assert.equal(text[0], '=== Self-Loop v5.1 · Four First-Principles Quantities ===');
  assert.match(text[1], /^1\. Verification Throughput : 0 receipt\(s\) \(0 pass \| 0 fail \| 0 unknown\) /);
  assert.match(text[2], /^2\. Intent Channel Bitrate  : 0\/1 live decision\(s\) executable \(0\.0%\) /);
  assert.match(text[3], /^3\. Contract Graph Width    : max width 2 \| depth 1 /);
  assert.equal(text[4], '4. Cleanliness (Anti-Rot)  : score 82.5% (1/2 anchored, 2 active / 1 demoted probe(s), 1 dup block(s), 1 dead export(s))');
  assert.equal(text.length, 5);

  const status = run(['status'], { expect: 0 }).stdout.trimEnd().split('\n');
  assert.deepEqual(status.map((line) => line.split(':')[0].trim()),
    ['=== Self-Loop v5.1 ===', 'Verified Head', 'Candidate Head', 'Claims', 'Efficiency', 'Work Eliminated', 'Anti-Nitpick', 'Physics (4Q)']);
  assert.match(status.at(-1), /^Physics \(4Q\) {4}: verify 0 probes\/s \(median 0ms, zero-retest 0\.0%\) \| intent 0\.0% executable \(0 assumed\) \| width 2 \(0 frozen contract\(s\)\) \| clean 82\.5% \(1 dup, 1 demoted\)$/);
  // The machine-readable status is the store's snapshot, as before.
  assert.deepEqual([cli(['status']).totalClaims, cli(['status']).cleanliness], [2, undefined]);

  const help = run(['help'], { expect: 0 }).stdout.split('\n');
  assert.equal(help[0], 'Self-Loop v5.1 — Deterministic Oracle & Incremental Behavioral Claim Engine');
  for (const cmd of ['where', 'consolidate', 'metrics']) assert.ok(help.some((line) => line.startsWith(`  self-loop ${cmd} `)), cmd);
  assert.match(run(['metrics', '--help'], { expect: 0 }).stdout, /four first-principles quantities: verification throughput, intent bitrate, contract graph width & cleanliness/);
  assert.match(run(['promote', '--help'], { expect: 0 }).stdout, /--full-sweep\s+Also certify demoted and soak probes/);
});

test('C4 · init names the install a lockfile implies and writes it into probe.setup only with --auto-setup', (t) => {
  const { cli, run, write, stateDir } = makeRepo(t, { 'package.json': '{"name":"app"}\n' });
  const config = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'config.json'), 'utf8'));
  // No lockfile: nothing to suggest, nothing to write.
  const none = cli(['init', '--auto-setup'], { expect: 0 });
  assert.deepEqual([none.suggestedSetup, none.setupApplied, config().probe.setup], [undefined, false, undefined]);
  assert.match(run(['init', '--auto-setup'], { expect: 0 }).stdout, /\n {2}probe\.setup unchanged: no pnpm-lock\.yaml, yarn\.lock or package-lock\.json here$/m);

  write('package-lock.json', lock('0.25.0'));
  const deps = { id: 'deps', command: 'npm ci --prefer-offline --no-audit --no-fund', reads: ['package-lock.json', 'package.json'], outputs: ['node_modules'] };
  // A plain init says what it would declare and leaves the profile alone.
  const plain = cli(['init'], { expect: 0 });
  assert.deepEqual([plain.suggestedSetup, plain.setupApplied, config().probe], [deps, undefined, { gitRefs: ['refs/tags/*'] }]);
  const applied = cli(['init', '--auto-setup', '--timeout-ms', '90000'], { expect: 0 });
  assert.deepEqual([applied.suggestedSetup, applied.setupApplied], [deps, true]);
  assert.deepEqual(config().probe, { gitRefs: ['refs/tags/*'], timeoutMs: 90000, setup: [deps] });
  assert.match(run(['init', '--auto-setup'], { expect: 0 }).stdout, /\n {2}probe\.setup: deps = npm ci --prefer-offline --no-audit --no-fund \(builds node_modules per commit\)$/m);
  assert.deepEqual(config().probe.setup, [deps], 'idempotent');

  // A setup that already builds node_modules is the owner's choice: it is kept, next to the others.
  const custom = { id: 'vendored', command: 'tar xf vendor/node_modules.tar', reads: ['vendor'], outputs: ['node_modules'] };
  const build = { id: 'contracts', command: 'npm run build', reads: ['src'], outputs: ['dist'] };
  fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({ ...config(), probe: { ...config().probe, setup: [build, custom] } }));
  assert.equal(cli(['init', '--auto-setup'], { expect: 0 }).setupApplied, false);
  assert.deepEqual(config().probe.setup, [build, custom]);
  fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({ ...config(), probe: { ...config().probe, setup: [build] } }));
  assert.equal(cli(['init', '--auto-setup'], { expect: 0 }).setupApplied, true);
  assert.deepEqual(config().probe.setup, [build, deps]);
});

const PROVIDER = 'export function render(title) {\n  return title;\n}\n';
const PROVIDER_V2 = 'export function render({ title }) {\n  return title;\n}\n';
const PROVIDER_COMPATIBLE = 'export function render(title, options = {}) {\n  return options.upper ? title.toUpperCase() : title;\n}\n';
const CONSUMER = "import { render } from './provider.mjs';\nif (render('x') !== 'x') process.exit(1);\n";

test('C4 · admit re-observes an unpromoted sibling across a changed export seam: a merge both probes pass alone is refused free of charge', (t) => {
  const { cli, build, inStore, run } = makeRepo(t, { 'provider.mjs': PROVIDER, 'notes.txt': '0\n' });
  cli(['fix', '--id', 'CONSUMER', '--scope', 'consumer.mjs', '--reads', 'consumer.mjs,provider.mjs', '--probe', 'node consumer.mjs'], { expect: 0 });
  cli(['fix', '--id', 'PROVIDER', '--scope', 'provider.mjs', '--reads', 'provider.mjs', '--probe', 'grep -q "{ title }" provider.mjs'], { expect: 0 });
  cli(['fix', '--id', 'NOTES', '--scope', 'notes.txt', '--reads', 'notes.txt', '--probe', 'grep -q ready notes.txt'], { expect: 0 });
  // Three builders on one base. The consumer calls render(title); the provider changes its signature.
  build('CONSUMER', { 'consumer.mjs': CONSUMER });
  const providerTree = build('PROVIDER', { 'provider.mjs': PROVIDER_V2 });
  build('NOTES', { 'notes.txt': 'ready\n' });
  const consumer = cli(['admit', '--claim', 'CONSUMER'], { expect: 0 });
  // An unrelated sibling has no seam with the consumer: nothing is observed twice.
  const notes = cli(['admit', '--claim', 'NOTES'], { expect: 0 });
  assert.deepEqual([notes.admitted, notes.seamChecked], [true, undefined]);

  // The files are disjoint, so the merge is clean and the provider's own probe is green on it.
  const refused = cli(['admit', '--claim', 'PROVIDER'], { expect: 1 });
  assert.deepEqual([refused.admitted, refused.reason, refused.brokenSibling, refused.state, refused.repairBudgetRemaining], [false, 'seam-regression', 'CONSUMER', 'ARMED', 1]);
  assert.deepEqual(refused.seams, [{ symbol: 'render', providerFile: 'provider.mjs', consumerFile: 'consumer.mjs', direction: 'A->B' }]);
  assert.match(refused.hint, /^Seam regression: CONSUMER is red on the tree this change integrates into \(provider\.mjs:render used by consumer\.mjs\)\n.*self-loop dispatch --claim PROVIDER --reset$/);
  assert.equal(cli(['status']).frontier.candidateHead, notes.newCandidateHead, 'the candidate head did not move');
  assert.equal(inStore((store) => store.getClaim('CONSUMER').state), 'PROVEN');

  // Rebuilt on the head that has the consumer: still the same break, caught on the fast-forward too.
  fs.rmSync(providerTree, { recursive: true, force: true });
  build('PROVIDER', { 'provider.mjs': PROVIDER_V2 }, ['--reset']);
  const again = cli(['admit', '--claim', 'PROVIDER'], { expect: 1 });
  assert.deepEqual([again.reason, again.brokenSibling, again.state, again.repairBudgetRemaining], ['seam-regression', 'CONSUMER', 'ARMED', 1]);
  assert.deepEqual(cli(['status']).byState, { PROVEN: 2, ARMED: 1 });

  // A signature the consumer still fits: the seam is crossed, the sibling is observed green, the change is admitted.
  cli(['fix', '--id', 'PROVIDER', '--scope', 'provider.mjs', '--reads', 'provider.mjs', '--probe', 'grep -q "options = {}" provider.mjs', '--allow-amend'], { expect: 0 });
  build('PROVIDER', { 'provider.mjs': PROVIDER_COMPATIBLE }, ['--reset']);
  const admitted = cli(['admit', '--claim', 'PROVIDER'], { expect: 0 });
  assert.deepEqual([admitted.admitted, admitted.seamChecked], [true, ['CONSUMER']]);
  const promoted = cli(['promote'], { expect: 0 });
  assert.deepEqual([promoted.promotedIds, promoted.tipFailures], [[consumer.changeId, notes.changeId, admitted.changeId], []]);
});


function parity(r, id, edits, reason = null) {
  r.write(edits);
  const code = reason ? 1 : 0;
  const preview = r.json(['selfcheck', '--claim', id], code);
  r.commit();
  const verdict = r.admit(id, code);
  assert.equal(preview.passed, !reason);
  assert.equal(verdict.admitted, preview.passed);
  if (reason) {
    assert.equal(preview.outcome, reason);
    assert.equal(verdict.reason, reason);
    assert.deepEqual(verdict.violations, preview.violations);
    assert.equal(verdict.state, 'REPAIR');
    assert.equal(r.read(s => s.getClaim(id).lastFailureSummary), verdict.hint.split('\nKeep the product')[0]);
  }
  if (preview.delta) {
    assert.equal(verdict.entropy.nonTest, preview.delta.nonTest);
    assert.deepEqual(verdict.alarms, preview.alarms);
  }
  return verdict;
}

test('L1 · OCCAM-B retires an export, proves a historical red and adds a larger regression test', t => {
  const r = courtFixture(t, {}, { bad: true });
  const c = r.fix('OCCAM-B', [...cut, '--bad', 'HEAD~1', '--min-tokens', '5']);
  assert.deepEqual([c.bad, c.minTokens, c.retire], [r.broken, 5, [retirement]]);
  const extra = rows(20, i => 'if (!ready(' + (2 + i) + ')) throw Error("regression");');
  const { entropy } = parity(r, c.id, { [product]: live, [suite]: checks + extra });
  assert.ok(entropy.total > 0 && entropy.nonTest < -5);
  const wave = r.json(['promote']);
  assert.equal(wave.advancedTo, r.git('rev-parse', 'HEAD'));
  assert.equal(r.read(s => s.getEntropyAnchor().sha), wave.advancedTo);
  assert.equal(wave.entropy.delta.nonTest, entropy.nonTest);
});

test('L2 · five modules collapse into one behind a stable entry point', t => {
  const names = ['red', 'green', 'blue', 'white', 'black'];
  const file = n => 'src/' + n + '.mjs';
  const modules = Object.fromEntries(names.map((n, i) => [file(n), 'export const ' + n + ' = ' + i + ';\n']));
  const index = 'src/index.mjs';
  const r = courtFixture(t, { ...modules, [index]: names.map(n => "export { " + n + " } from './" + n + ".mjs';\n").join('') });
  const retired = names.slice(1).map(file);
  r.fix('fold', ['--retires', retired.join(',')], 'node -e "if(require(\'./src/index.mjs\').black!==4)process.exit(1)"');
  const verdict = parity(r, 'fold', {
    ...Object.fromEntries(retired.map(f => [f, null])), [file('red')]: Object.values(modules).join(''),
    [index]: "export { red, green, blue, white, black } from './red.mjs';\n",
  });
  assert.ok(verdict.entropy.nonTest < 0);
  assert.equal(r.json(['promote']).promotedIds.length, 1);
});

for (const [name, edits, rule] of [
  ['cram', { [product]: (live + old).replaceAll('\n', ' ') }, 'subtraction-not-negative'],
  ['string smuggling', { [product]: live + 'export const compat = new Function("n",' + JSON.stringify(old.slice(old.indexOf('{') + 1, old.lastIndexOf('}'))) + ');\n' }, 'subtraction-not-negative'],
  ['guard removal', { [product]: live.replace(/  if.*\n/, '') }, 'guard-removed'],
  ['any', { [product]: live, 'packages/core/src/types.ts': 'export let x: any;\n' }, 'check-suppressed'],
  ['@ts-ignore', { [product]: live, 'packages/core/src/types.ts': '// @ts-ignore\nexport let x: number;\n' }, 'check-suppressed'],
  ['generated copy', { [product]: live, 'dist/hidden.mjs': old }, 'generated-write'],
  ['test laundering', { [product]: live, 'test/hidden.mjs': old }, 'retired-body-return'],
  ['still referenced', { [product]: live, 'src/use.mjs': 'export {legacy} from "../packages/core/src/live.mjs";\n' }, 'retired-reference'],
]) {
  test('selfcheck and admit refuse ' + name + ' before running a probe', t => {
    const r = courtFixture(t);
    r.fix('cut', cut, 'false');
    const out = parity(r, 'cut', edits, 'subtraction-violated');
    assert.ok(out.violations.some(v => v.rule === rule), out.hint);
    assert.equal(r.read(s => s.oracleMetrics().totalReceipts), 0);
  });
}

for (const [file, body] of [
  ['themes/reset.css', rows(150, i => '.item-' + i + ' { margin: ' + i + 'px; }')],
  ['migrations/v1.mjs', host],
]) {
  test('snapshot copy stays advisory for ' + file, t => {
    const r = courtFixture(t, { [file]: body });
    r.fix('snapshot');
    const out = parity(r, 'snapshot', { ['next/' + file]: body });
    assert.ok(out.alarms.some(a => a.kind === 'style-or-migration-clone'));
  });
}

test('a 500-line ScriptedHost is named in @FIXTURES and copying it is refused', t => {
  const r = courtFixture(t, { [hostFile]: host });
  r.fix('host');
  assert.match(r.json(['pack', '--claim', 'host']).dynamicTask, /@FIXTURES[\s\S]*ScriptedHost/);
  const out = parity(r, 'host', { [copy]: host }, 'clone-added');
  assert.match(out.hint, /host\.mjs/);
  assert.match(out.violations[0].fixtures.join(' '), /ScriptedHost/);
});

test('intentional divergence uses --allow-clone', t => {
  const r = courtFixture(t, { [hostFile]: host });
  r.fix('fork', ['--allow-clone']);
  parity(r, 'fork', { [copy]: host });
});

test('regex and wrapper additions reach both previews as alarms', t => {
  const r = courtFixture(t);
  r.fix('salvage');
  const out = parity(r, 'salvage', { 'src/index.mjs': "export * from '../packages/core/src/live.mjs';\n", [product]: live + old + 'export const pattern = /ab+/g;\n' });
  assert.deepEqual(out.alarms.map(a => a.kind).sort(), ['regex-added', 'wrapper-added']);
});

for (const source of [true, false]) {
  test('nested test consolidation ' + (source ? 'refuses source changes' : 'uses explicit mutation targets'), t => {
    const r = courtFixture(t);
    r.fix('merge', ['--consolidate', '--mutate', product]);
    const edits = source ? { 'packages/core/src/new.ts': 'export const n = 1;\n' } : { 'packages/core/test/example.test.ts': 'export {};\n' };
    const out = parity(r, 'merge', edits, source ? 'source-modified-in-test-consolidation' : null);
    if (!source) assert.ok(out.consolidation.totalMutants > 0);
  });
}

test('OCCAM registration rejects missing contracts before writing a wave, even with renamed tickets', t => {
  const r = courtFixture(t);
  const file = '.warp/plan.json';
  const first = { id: 'first', probe, retire: [retirement], minTokens: 2, allowClone: true, mutate: [product] };
  r.write({ [file]: JSON.stringify({ mode: 'occam', claims: [first, { id: 'alias', probe }] }) });
  for (const args of [
    ['fix', '--id', 'OCCAM-A', '--probe', probe], ['claim', 'add', '--id', 'occam_a', '--retire', ' , '],
    ['wave', '--file', file],
  ]) assert.match(r.run(args, 1).stderr, /OCCAM claim .*requires --subtract/);
  assert.equal(r.json(['status']).totalClaims, 0);
  r.write({ [file]: JSON.stringify({ mode: 'occam', claims: [first] }) });
  r.json(['wave', '--file', file]);
  const c = r.read(s => s.getClaim('first'));
  assert.deepEqual([c.subtract, c.retire, c.minTokens, c.allowClone, c.mutate], [true, [retirement], 2, true, [product]]);
  const alias = r.json(['claim', 'add', '--id', 'OCCAM_A', '--probes', 'P-first', '--retires', retirement, '--bad', 'HEAD']);
  assert.deepEqual([alias.bad, alias.subtract, alias.retire], [r.base, true, [retirement]]);
});

test('dispatch omits the MOOT warning and selfcheck uses the store before the manifest fallback', t => {
  const r = courtFixture(t, { [hostFile]: host });
  r.fix('cut', cut);
  const { worktree, attention, packFile } = r.json(['dispatch', '--claim', 'cut']);
  assert.deepEqual(attention, []);
  assert.match(fs.readFileSync(packFile, 'utf8'), /@FIXTURES[\s\S]*ScriptedHost/);
  const name = '.warp-selfcheck.json';
  const doc = JSON.parse(fs.readFileSync(path.join(worktree, name)));
  assert.deepEqual(doc.claim.retire, [retirement]);
  const check = () => r.json(['selfcheck', '--claim', 'cut'], 1, { cwd: worktree });
  r.write({ [name]: JSON.stringify({ ...doc, claim: { id: 'cut' } }), [product]: live + old + 'export const extra = 3;\n' }, worktree);
  assert.equal(check().outcome, 'subtraction-violated');
  delete doc.stateDir;
  r.write({ [name]: JSON.stringify(doc) }, worktree);
  assert.equal(check().outcome, 'subtraction-violated');
});

test('an unchanged probe key can certify a real subtraction, while a sibling cannot resurrect it', t => {
  const r = courtFixture(t);
  r.fix('cut', [...cut, '--reads', suite]);
  r.commit({ [product]: live });
  const { newCandidateHead } = r.admit('cut');
  r.git('checkout', '-q', '--detach', r.base);
  r.fix('sibling');
  r.commit({ 'packages/core/src/alias.mjs': "export { legacy } from './live.mjs';\n" });
  const out = r.admit('sibling', 1);
  assert.deepEqual([out.reason, out.state, out.repairBudgetRemaining], ['pending-retirement', 'ARMED', 1]);
  assert.match(r.read(s => s.getClaim('sibling').lastFailureSummary), /legacy/);
  assert.equal(r.json(['status']).frontier.candidateHead, newCandidateHead);
});

test('trivial probes cannot spend or bypass the subtraction proof', t => {
  const r = courtFixture(t, {}, { bad: true });
  r.fix('empty', cut, 'true');
  r.fix('miss', [...cut, '--bad', r.broken], 'true');
  r.commit({ [product]: live });
  const out = r.admit('empty', 1, ['--allow-green-base']);
  assert.deepEqual([out.reason, out.state, out.repairBudgetRemaining], ['subtraction-vacuous', 'ARMED', 1]);
  assert.equal(r.admit('miss', 1).reason, 'missed-witness');
  assert.equal(r.json(['status']).frontier.candidateHead, r.base);
});

for (const [name, cmd, reason] of [
  ['cram', "tr '\\n' ' ' < " + product + ' > cram && mv cram ' + product, /subtraction-not-negative/],
  ['clone', 'cp ' + hostFile + ' ' + copy, /clone-added/],
]) {
  test('run quarantines ' + name + ' after the repair attempt', t => {
    const r = courtFixture(t, { [hostFile]: host });
    r.fix(name, ['--subtract']);
    const result = r.json(['run', '--max-ticks', '4'], 0, { env: { ...r.env, WARP_AGENT_CMD: cmd } });
    assert.deepEqual(result.frontier, { verifiedHead: r.base, candidateHead: r.base });
    const c = r.read(s => s.getClaim(name));
    assert.equal(c.state, 'QUARANTINE');
    assert.match(c.lastFailureSummary, reason);
  });
}

test('audit pins duplicate OpenAPI blobs and three additive waves, then accepts only inert findings', t => {
  const spec = JSON.stringify({ openapi: '3.0.0', paths: { '/v1': {} } });
  const schema = n => 'packages/' + n + '/openapi.json';
  const r = courtFixture(t, { [schema('a')]: spec, [schema('b')]: spec, [schema('c')]: spec });
  let code = live + old;
  let head;
  for (let n = 1; n <= 3; n++) {
    const id = 'grow' + n;
    r.fix(id, ['--holdout-probe', probe]);
    code += 'export const patch' + n + ' = ' + n + ';\n';
    head = r.commit({ [product]: code, 'config.json': JSON.stringify(Array(n).fill(n)) });
    const change = r.admit(id);
    assert.ok(change.entropy.nonTest > change.entropy.src.mass);
    if (n < 3) assert.equal(r.json(['promote']).entropy.audit.due, false);
    else assert.match(r.run(['promote']).stdout, /ATTENTION: .*whack-a-mole.*self-loop audit/);
  }
  const history = r.read(s => s.getWaveEntropyHistory());
  assert.equal(history.length, 3);
  const delta = r.json(['entropy', '--base', r.base, '--commit', head]);
  assert.equal(history.at(-1).growthSinceAnchor, delta.nonTest);
  assert.match(r.run(['status']).stdout, /ENTROPY AUDIT   : due \(whack-a-mole\)/);
  r.write({ [schema('b')]: 'dirty' });
  const audit = r.json(['audit', '--since', r.base, '--commit', head, '--max-packs', '4']);
  assert.equal(audit.head, head);
  assert.ok(audit.packs.every(p => p.readOnly));
  assert.ok(audit.packs.some(p => p.duplicateBlobs.some(g => g.copies === 3 && g.files.includes(schema('b')))));
  assert.ok(audit.packs.some(p => p.whackAMoleHotspots.some(h => h.file === product && h.touches === 3)));
  const file = '.warp/findings.json';
  const args = ['audit', '--file', file];
  function plan(extra, sha = head) {
    const finding = { scope: [product], writeScope: [product], probeIds: ['P-grow1'], retire: [retirement], ...extra };
    r.write({ [file]: JSON.stringify({ head: sha, findings: [finding] }) });
  }
  for (const extra of [{ probe: 'touch PWNED' }, { probeIds: ['unknown'] }, { probeIds: ['P-grow1-holdout'] }]) {
    plan(extra);
    assert.match(r.run(args, 1).stderr, /Unknown audit field|Unknown or holdout/);
  }
  plan({}, r.base);
  assert.match(r.run(args, 1).stderr, /Stale audit head/);
  assert.equal(fs.existsSync(path.join(r.cwd, 'PWNED')), false);
  plan({});
  const [claim] = r.json(args).claims;
  assert.match(claim.id, /^CUT-/);
  assert.ok(!r.json(['matrix']).alreadySatisfiedClaimIds.includes(claim.id));
  assert.equal(r.read(s => s.getClaim(claim.id).state), 'ARMED');
  assert.equal(r.json(['entropy', '--accept'], 2).ok, false);
});

test('a JSON census larger than 200 KiB drains through spawnSync', t => {
  const count = 3600;
  const r = courtFixture(t, { 'src/public.mjs': rows(count, i => 'export const unusedName' + i + ' = ' + i + ';') });
  const { stdout } = r.run(['entropy', '--commit', 'HEAD', '--json']);
  assert.ok(Buffer.byteLength(stdout) > 200 * 1024);
  assert.equal(JSON.parse(stdout).unusedExports.filter(e => e.file === 'src/public.mjs').length, count);
});

test('mini day · replace a copied host with an import, then retire the legacy path', t => {
  const r = courtFixture(t, { [hostFile]: host, [copy]: host + 'new ScriptedHost().event1(2);\n' });
  const start = r.json(['entropy', '--commit', r.base]);
  assert.ok(start.cloneGroups.length > 0);
  r.fix('reuse', ['--subtract'], 'node ' + copy);
  r.commit({ [copy]: "import { ScriptedHost } from './host.mjs';\nnew ScriptedHost().event1(2);\n" });
  r.admit('reuse');
  r.json(['promote']);
  r.fix('OCCAM-B', cut);
  r.commit({ [product]: live });
  r.admit('OCCAM-B');
  const { advancedTo } = r.json(['promote']);
  const end = r.json(['entropy', '--commit', advancedTo]);
  assert.ok(end.totals.src.mass < start.totals.src.mass);
  assert.equal(end.cloneGroups.length, 0);
  assert.equal(r.json(['status']).verifiedCount, 2);
});

test('only a live owner directive permits growth to advance the anchor', t => {
  const r = courtFixture(t);
  r.fix('add');
  const head = r.commit({ 'generated/data.json': JSON.stringify(Array(5000).fill('new')) });
  r.admit('add');
  assert.match(r.run(['promote', '--budget-decision', 'fake'], 1).stderr, /live owner_directive/);
  assert.equal(r.read(s => s.getWaveEntropyHistory().length), 0);
  assert.equal(r.json(['status']).frontier.verifiedHead, r.base);
  r.json(['intent', 'add', '--word', 'W-OK', '--id', 'D-OK', '--text', 'Authorize the growth budget for this generated file']);
  const wave = r.json(['promote', '--budget-decision', 'D-OK']);
  assert.ok(wave.entropy.delta.nonTest > wave.entropy.audit.budgetTokens);
  assert.equal(wave.entropy.audit.growthSinceAnchor, 0);
  const anchor = r.read(s => s.getEntropyAnchor());
  assert.deepEqual([anchor.sha, anchor.decisionId], [head, 'D-OK']);
});

test('warm metrics track nested source edits and untracked files across CLI invocations', t => {
  const file = 'packages/lib/src/types.ts';
  const r = courtFixture(t, { [file]: 'export const uncalled = 1;' });
  const dead = () => r.json(['metrics']).cleanliness.deadExportCount;
  const before = dead();
  assert.ok(before > 0);
  assert.equal(dead(), before);
  r.write({ [file]: 'export const uncalled = 1; export const newValue = 2;' });
  assert.equal(dead(), before + 1);
  r.write({ 'packages/lib/src/consumer.ts': "import { newValue } from './types.ts'; console.log(newValue);" });
  assert.equal(dead(), before);
  assert.equal(r.json(['consolidate']).cleanliness.deadExportCount, before);
});

test('twin drift accepts stdin or environment adapters and preserves actual failures', t => {
  const r = courtFixture(t);
  const cassette = ['--cassette', '.warp/echo.jsonl'];
  const payload = JSON.stringify('a'.repeat(70000));
  r.json(['twin', 'record', ...cassette, '--boundary', 'echo', '--request', payload, '--response', '7']);
  const drift = (cmd, code = 0) => r.json(['twin', 'drift', ...cassette, '--live-cmd', cmd], code);
  assert.equal(drift('test "$WARP_TWIN_BOUNDARY" = echo && echo 7').drifted, false);
  assert.equal(drift("node -e 'console.log(JSON.parse(require(\"fs\").readFileSync(0)).request.length / 10000)'").drifted, false);
  for (const cmd of ['echo 7; exit 1', 'echo invalid']) assert.ok(drift(cmd, 1).mismatches[0].actual.liveRunnerError);
});

