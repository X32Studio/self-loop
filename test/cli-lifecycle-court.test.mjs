// CLI lifecycle court: Kosaraju SCC & doc sync, dispatch/wave, status facts & selfcheck/admit subtraction parity.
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
  const inStore = (fn) => { const store = openStore(stateDir); try { return fn(store); } finally { store.close(); } };
  if (init) cli(['init'], { expect: 0 });
  return { dir, repo, git, run, cli, file, build, write: (n, b) => putFile(n, b, repo), putFile, commitRepo: fx.commit, inStore, stateDir, baseSha };
}

function makeTempDir(t, prefix = 'warp-cli-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const product = 'packages/core/src/live.mjs';
const suite = 'packages/core/test/live.test.mjs';
const probe = 'node ' + suite;
const live = "export function ready(n) {\n  if (n < 0) throw Error('negative');\n  return n > 0;\n}\n";
const old = 'export function legacy(n) {\n  const values = [0, 1, 2, 3, 4];\n  return values.includes(n) && n > 0;\n}\n';
const checks = "import { ready } from '../src/live.mjs';\nif (ready(0) || !ready(1)) throw Error('incorrect');\n";
const retirement = product + '#legacy';
const cut = ['--subtract', '--retire', retirement];
const rows = (n, fn) => Array.from({ length: n }, (_, i) => fn(i)).join('\n') + '\n';

function courtFixture(t, files = {}, { bad = false } = {}) {
  const initial = { [suite]: checks, [product]: live + old, ...files };
  const r = makeRepo(t, bad ? { ...initial, [product]: live.replace('n > 0', 'n > 1') + old } : initial, { init: false, gitignore: null });
  const write = (edits, targetRoot = r.repo) => { for (const [name, body] of Object.entries(edits)) r.putFile(name, body, targetRoot); };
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
  const logs = [], errs = [];
  const origLog = console.log, origErr = console.error;
  console.log = (...a) => logs.push(a.join(' '));
  console.error = (...a) => errs.push(a.join(' '));
  try { return { code: await runCli(argv), stdout: logs.join('\n'), stderr: errs.join('\n') }; }
  finally { console.log = origLog; console.error = origErr; }
}

test('Track C · 20,000-node non-recursive Kosaraju SCC runs without stack overflow on deep chains and giant rings', () => {
  const N = 20_000, chainNodes = new Map(), chainRev = new Map();
  for (let i = 0; i < N; i++) {
    chainNodes.set(`n${i}`, { imports: i + 1 < N ? [`n${i + 1}`] : [], exports: [], layer: -1 });
    chainRev.set(`n${i}`, i > 0 ? [`n${i - 1}`] : []);
  }
  const chainScc = findStronglyConnectedComponents({ nodes: chainNodes, reverse: chainRev });
  assert.deepEqual([chainScc.cycleComponents.length, chainScc.components.length], [0, N]);
  chainNodes.get(`n${N - 1}`).imports = ['n0'];
  chainRev.set('n0', [`n${N - 1}`]);
  const ringScc = findStronglyConnectedComponents({ nodes: chainNodes, reverse: chainRev });
  assert.deepEqual([ringScc.cycleComponents.length, ringScc.cycleComponents[0].length, ringScc.sccSizeByNode.get('n0'), ringScc.intraCycleEdges.length], [1, N, N, N]);
});

test('Track C · architecture ratchet handles cycle expansion, cycle shrink, two-cycle merge, and Git rename inside legacy cycle', (t) => {
  const fx = createTempGitRepoFixture(t, {
    'src/a.js': 'import "./b.js"; export const a = 1;\n', 'src/b.js': 'import "./a.js"; export const b = 1;\n',
    'src/c.js': 'import "./d.js"; export const c = 1;\n', 'src/d.js': 'import "./c.js"; export const d = 1;\n',
    'src/e.js': 'export const e = 1;\n',
  });
  const baseGraph = scanCommitGraph(fx.repoDir, fx.baseSha);
  const expandSha = fx.commit('expand cycle', { 'src/b.js': 'import "./e.js"; export const b = 1;\n', 'src/e.js': 'import "./a.js"; export const e = 1;\n' });
  const expandDiff = diffArchitectureRatchet(baseGraph, scanCommitGraph(fx.repoDir, expandSha), { strict: true });
  assert.deepEqual([expandDiff.ok, expandDiff.grownCycleModules.length], [false, 3]);
  const shrinkDiff = diffArchitectureRatchet(scanCommitGraph(fx.repoDir, expandSha), baseGraph, { strict: true });
  assert.deepEqual([shrinkDiff.ok, shrinkDiff.grownCycleModules.length], [true, 0]);

  fx.git('checkout', '-q', '-b', 'merge-cycles', fx.baseSha);
  const mergeSha = fx.commit('merge', { 'src/b.js': 'import "./a.js"; import "./c.js"; export const b = 1;\n', 'src/d.js': 'import "./c.js"; import "./a.js"; export const d = 1;\n' });
  assert.deepEqual([diffArchitectureRatchet(baseGraph, scanCommitGraph(fx.repoDir, mergeSha), { strict: true }).ok,
    diffArchitectureRatchet(baseGraph, scanCommitGraph(fx.repoDir, mergeSha), { strict: true }).grownCycleModules.length], [false, 4]);

  fx.git('checkout', '-q', '-b', 'rename-in-cycle', fx.baseSha);
  fx.git('mv', 'src/a.js', 'src/alpha.js');
  const renameSha = fx.commit('rename', { 'src/b.js': 'import "./alpha.js"; export const b = 1;\n' });
  const renames = detectGitRenames(fx.repoDir, fx.baseSha, renameSha);
  assert.equal(renames.get('src/alpha.js'), 'src/a.js');
  assert.equal(diffArchitectureRatchet(baseGraph, scanCommitGraph(fx.repoDir, renameSha), { renames, strict: true }).ok, true);
});

test('Track C · user-repo basename non-refusal, .warp/worktrees ignore, and unified path-segment scope matcher', (t) => {
  const repo = makeTempDir(t);
  for (const [f, body] of [
    ['src/ui/graph.js', 'export const renderGraph = () => 1;\n'],
    ['src/db/store.js', 'import { renderGraph } from "../ui/graph.js";\nexport const x = renderGraph();\n'],
    ['.warp/worktrees/wt-1/src/graph.mjs', 'import "./cli.mjs";\n'],
    ['.warp/worktrees/wt-1/src/cli.mjs', 'export const c = 1;\n'],
  ]) { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), body); }
  const g = scanModuleGraph(repo);
  assert.equal(g.nodes.has('.warp/worktrees/wt-1/src/graph.mjs'), false);
  assert.deepEqual([checkLayerViolations(g).ok, checkLayerViolations(g).violations], [true, []]);
  assert.deepEqual([scopeCovers('src/ui/', 'src/ui/panel.js'), scopeCovers('src/ui/**', 'src/ui/sub/panel.js'), scopeCovers('src/ui', 'src/ui2/panel.js'),
    scopesIntersect(['src/ui/'], ['src/ui/panel.js']), scopesIntersect(['src/ui/'], ['src/db/store.js'])], [true, true, false, true, false]);
});

test('Track C · CLI unknown command non-zero exit, GIT_DIR leak immunity, doc drift detection, and NORTH_STAR unresolved probes', async (t) => {
  for (const unknown of ['promtoe', 'run', 'twin', 'audit', 'entropy', 'debt', 'docs', 'strength', 'where', 'watch', 'verify', 'consolidate', 'metrics']) {
    const bad = await captureCli([unknown]);
    assert.equal(bad.code, 1, unknown);
    assert.match(bad.stderr, new RegExp(`Unknown command: ${unknown}`));
  }
  const fxA = createTempGitRepoFixture(t, { 'a.txt': 'A\n' });
  const fxB = createTempGitRepoFixture(t, { 'b.txt': 'B\n' });
  assert.notEqual(fxA.baseSha, fxB.baseSha);
  const prevGitDir = process.env.GIT_DIR;
  process.env.GIT_DIR = path.join(fxB.repoDir, '.git');
  try {
    const initRes = await captureCli(['init', '--repo', fxA.repoDir, '--json']);
    assert.equal(initRes.code, 0);
    assert.equal(JSON.parse(initRes.stdout).frontier.verifiedHead, fxA.baseSha);
  } finally {
    if (prevGitDir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = prevGitDir;
  }

  const docTmp = makeTempDir(t, 'docs-');
  fs.mkdirSync(path.join(docTmp, 'src'), { recursive: true });
  fs.writeFileSync(path.join(docTmp, 'src/alpha.mjs'), 'export function runAlpha() {}\n');
  fs.writeFileSync(path.join(docTmp, 'ARCHITECTURE.md'), '# Arch\n\n<!-- warp:module-contracts -->\nstale\n<!-- /warp:module-contracts -->\n');
  assert.equal(syncGeneratedDocs(docTmp, { checkOnly: true, files: ['ARCHITECTURE.md'] }).ok, false);
  const synced = await captureCli(['check', '--repo', docTmp, '--sync-docs']);
  assert.equal(synced.code, 0);
  assert.match(synced.stdout, /WARP DOCS SYNCED: ARCHITECTURE\.md/);
  assert.equal(syncGeneratedDocs(docTmp, { checkOnly: true, files: ['ARCHITECTURE.md'] }).ok, true);
  assert.match(fs.readFileSync(path.join(docTmp, 'ARCHITECTURE.md'), 'utf8'), /runAlpha/);

  const store = openStore(path.join(makeTempDir(t, 'ns-'), '.warp'));
  try {
    store.putDecision({ id: 'D-1', kind: 'invariant', tier: 'owner_directive', status: 'live', text: 'Zero silent failures', sourceWordId: 'W-1', probeIds: ['P-DOES-NOT-EXIST'] }, { caller: 'owner' });
    assert.match(renderNorthStar(store.listDecisions(), { probeLookup: (id) => store.getProbe(id) }), /Unchecked Intent Ratio: 1\/1 \(100%\)/);
    store.putProbe({ id: 'P-DOES-NOT-EXIST', command: 'true' });
    assert.match(renderNorthStar(store.listDecisions(), { probeLookup: (id) => store.getProbe(id) }), /Unchecked Intent Ratio: 0\/1 \(0%\)/);
  } finally { store.close(); }
});

test('Track C · collateral PROVEN claim neither deadlocks promote bisection with base-red nor falsely lands when evicted, and QUARANTINE admit is blocked pre-frontier', async (t) => {
  const fx = createTempGitRepoFixture(t, { 'a.mjs': 'export const a = 0;\n', 'b.mjs': 'export const b = 0;\nexport const globalOk = true;\n' });
  const repo = fx.repoDir, baseSha = fx.baseSha;
  await captureCli(['init', '--repo', repo, '--json']);
  await captureCli(['fix', '--repo', repo, '--id', 'C-1-OK', '--title', 'Fix A', '--probe', 'node -e "import(\'./a.mjs\').then(m=>process.exit(m.a===1?0:1))"', '--scope', 'a.mjs']);
  await captureCli(['fix', '--repo', repo, '--id', 'C-2-PRIMARY', '--title', 'Fix B1', '--probe', 'node -e "import(\'./b.mjs\').then(m=>process.exit(m.b===1?0:1))"', '--scope', 'b.mjs']);
  await captureCli(['fix', '--repo', repo, '--id', 'C-2-COLLAT', '--title', 'Fix B2', '--probe', 'node -e "import(\'./b.mjs\').then(m=>process.exit(m.b>=1?0:1))"', '--scope', 'b.mjs']);
  await captureCli(['matrix', '--repo', repo, '--json']);
  fx.git('checkout', '-q', '-b', 'fix-a', baseSha);
  const shaA = fx.commit('fix a', { 'a.mjs': 'export const a = 1;\n' });
  assert.equal((await captureCli(['admit', '--repo', repo, '--claim', 'C-1-OK', '--base', baseSha, '--commit', shaA, '--json'])).code, 0);
  fx.git('checkout', '-q', '-b', 'fix-b', baseSha);
  const shaB = fx.commit('fix b', { 'b.mjs': 'export const b = 1;\nexport const globalOk = false;\n' });
  assert.deepEqual(JSON.parse((await captureCli(['admit', '--repo', repo, '--claim', 'C-2-PRIMARY', '--base', baseSha, '--commit', shaB, '--sweep', '--json'])).stdout).collateralSaved, ['C-2-COLLAT']);
  const prom = await captureCli(['promote', '--repo', repo, '--verify-cmd', 'node -e "import(\'./b.mjs\').then(m=>process.exit(m.globalOk?0:1))"', '--json']);
  assert.equal(prom.code, 0);
  assert.ok(JSON.parse(prom.stdout).advancedTo);
  const store = openStore(path.join(repo, '.warp'));
  let candidateBefore;
  try {
    assert.deepEqual([store.getClaim('C-1-OK').state, store.getClaim('C-2-PRIMARY').state, store.getClaim('C-2-COLLAT').state, store.getClaim('C-2-COLLAT').repairBudgetRemaining], ['LANDED', 'REPAIR', 'ARMED', 1]);
    store.transitionClaim('C-2-PRIMARY', 'QUARANTINE');
    candidateBefore = store.getFrontier().candidateHead;
  } finally { store.close(); }
  assert.equal((await captureCli(['admit', '--repo', repo, '--claim', 'C-2-PRIMARY', '--base', baseSha, '--commit', shaB, '--json'])).code, 1);
  const store2 = openStore(path.join(repo, '.warp'));
  try { assert.equal(store2.getFrontier().candidateHead, candidateBefore); } finally { store2.close(); }
});

test('Track 3 · strict msFlag, dispatch ticket protection, and wave denyWrites/dependsOn', (t) => {
  const { dir, git, run, cli } = makeRepo(t, { 'alphax-kernel/core.js': 'export const core = 1;\n', 'packages/ops/index.js': 'export const ops = 0;\n', VERSION: '0\n' }, { init: false });
  git('tag', '-a', '20261215-v9', '-m', 'v9');
  run(['init', '--timeout-ms', '75000', '--git-refs', 'refs/tags/*'], { expect: 0 });
  for (const bad of ['0', '-5', '1.5', '1e3', '2147483648', 'abc']) assert.notEqual(run(['probe', 'add', '--id', 'P-BAD', '--cmd', 'true', '--timeout-ms', bad]).status, 0, bad);

  cli(['fix', '--id', 'o:p', '--probe', 'grep -q colon VERSION']);
  cli(['fix', '--id', 'o_p', '--probe', 'grep -q under packages/ops/index.js']);
  const tColon = cli(['dispatch', '--claim', 'o:p'], { expect: 0 }), tUnder = cli(['dispatch', '--claim', 'o_p'], { expect: 0 });
  assert.notEqual(tColon.packFile, tUnder.packFile);
  fs.writeFileSync(path.join(tColon.worktree, 'VERSION'), 'colon\n');
  assert.equal(cli(['dispatch', '--claim', 'o:p'], { expect: 1 }).reason, 'already-dispatched');
  assert.equal(cli(['admit', '--claim', 'o:p', '--commit', git('rev-parse', 'HEAD')], { expect: 1 }).reason, 'active-dispatch-ticket');
  assert.equal(cli(['admit', '--claim', 'o_p'], { expect: 1 }).reason, 'empty-dispatch-diff');
  const proberDispatch = cli(['dispatch', '--claim', 'o_p', '--role', 'prober', '--reset'], { expect: 0 });
  assert.equal(fs.existsSync(tUnder.packFile), false);
  assert.equal(cli(['admit', '--claim', 'o_p'], { expect: 1 }).reason, 'non-builder-ticket');
  assert.equal(proberDispatch.role, 'prober');
  assert.equal(cli(['admit', '--claim', 'o:p'], { expect: 0 }).admitted, true);

  const planFile = path.join(dir, 'wave.json');
  fs.writeFileSync(planFile, JSON.stringify({ denyWrites: ['alphax-kernel/**'], steps: [
    { id: 'S-WIRE', title: 'wire', probe: 'git describe --tags | grep -q 20261215-v9 && grep -q wire VERSION' },
    { id: 'S-OPS', title: 'ops', dependsOn: ['S-WIRE'], probe: 'grep -q ops packages/ops/index.js' },
  ] }));
  assert.deepEqual(cli(['wave', '--file', planFile], { expect: 0 }).levels, [['S-WIRE'], ['S-OPS']]);
  assert.equal(cli(['dispatch', '--claim', 'S-OPS'], { expect: 1 }).reason, 'prerequisite-pending');
  const dWire = cli(['dispatch', '--claim', 'S-WIRE'], { expect: 0 });
  fs.writeFileSync(path.join(dWire.worktree, 'VERSION'), 'wire\n');
  fs.writeFileSync(path.join(dWire.worktree, 'alphax-kernel/core.js'), 'export const core = 999;\n');
  assert.equal(cli(['admit', '--claim', 'S-WIRE'], { expect: 1 }).reason, 'fence-violation');
  execFileSync('git', ['checkout', '-q', 'HEAD~1', '--', 'alphax-kernel/core.js'], { cwd: dWire.worktree, env });
  fs.writeFileSync(path.join(dWire.worktree, 'VERSION'), 'wire\n');
  assert.equal(cli(['admit', '--claim', 'S-WIRE'], { expect: 0 }).admitted, true);
});

test('Q4 · wave freezes a contract so three slices build at width 3; admit refuses an unauthorized break and re-pins for the provider', (t) => {
  const { dir, git, run, cli, file, build, baseSha } = makeRepo(t, { 'wire.mjs': WIRE, 'impl.txt': '0\n', 'ops.txt': '0\n', 'vara.txt': '0\n' });
  const slice = (id, extra = {}) => ({ id, title: id, probe: `grep -q ready ${id.toLowerCase()}.txt`, reads: [`${id.toLowerCase()}.txt`], scope: [`${id.toLowerCase()}.txt`], ...extra });
  const serial = cli(['wave', '--state', path.join(dir, 'serial-state'), '--file', file('serial.json', {
    claims: [slice('IMPL', { scope: ['wire.mjs', 'impl.txt'] }), slice('OPS', { after: ['IMPL'] }), slice('VARA', { after: ['IMPL'] })],
  })], { expect: 0 });
  assert.deepEqual([serial.levels, serial.maxParallelWidth, serial.serialBottlenecks[0].claimId], [[['IMPL'], ['OPS', 'VARA']], 2, 'IMPL']);

  const wave = cli(['wave', '--file', file('wave.json', { contracts: [{ id: 'C-WIRE', owns: ['wire.mjs'] }], claims: ['IMPL', 'OPS', 'VARA'].map((id) => slice(id, { contracts: ['C-WIRE'] })) })], { expect: 0 });
  assert.deepEqual([wave.levels, wave.maxParallelWidth, wave.contracts, wave.serialBottlenecks], [[['IMPL', 'OPS', 'VARA']], 3, ['C-WIRE'], []]);
  assert.deepEqual(cli(['contract', 'list'], { expect: 0 }), cli(['contract'], { expect: 0 }));
  assert.equal(cli(['contract', 'verify'], { expect: 0 }).ok, true);

  build('IMPL', { 'impl.txt': 'ready\n' });
  build('OPS', { 'ops.txt': 'ready\n' });
  const varaTree = build('VARA', { 'vara.txt': 'ready\n', 'wire.mjs': BREAKING });
  const receiptsBefore = cli(['status'], { expect: 0 }).summary.receipts.total;
  const refused = cli(['admit', '--claim', 'VARA'], { expect: 1 });
  assert.deepEqual([refused.admitted, refused.reason, refused.mergeOnly, refused.state], [false, 'contract-drift', false, 'REPAIR']);
  assert.equal(cli(['status'], { expect: 0 }).summary.receipts.total, receiptsBefore);
  assert.equal(cli(['contract', 'verify', '--id', 'C-WIRE', '--commit', execFileSync('git', ['rev-parse', 'HEAD'], { cwd: varaTree, env, encoding: 'utf8' }).trim()], { expect: 1 }).ok, false);
  assert.deepEqual([cli(['admit', '--claim', 'IMPL'], { expect: 0 }).zeroRetest, cli(['admit', '--claim', 'OPS'], { expect: 0 }).zeroRetest], [true, false]);
  fs.writeFileSync(path.join(varaTree, 'wire.mjs'), WIRE);
  assert.equal(cli(['admit', '--claim', 'VARA'], { expect: 0 }).admitted, true);

  assert.match(run(['fix', '--id', 'TYPO', '--probe', 'true', '--contracts', 'C-WIRES'], { expect: 1 }).stderr, /Unknown contract\(s\): C-WIRES/);
  cli(['fix', '--id', 'WIRE-V2', '--probe', 'grep -q publish wire.mjs', '--reads', 'wire.mjs', '--scope', 'wire.mjs', '--contracts', 'C-WIRE', '--allow-contract-update'], { expect: 0 });
  build('WIRE-V2', { 'wire.mjs': BREAKING });
  const provider = cli(['admit', '--claim', 'WIRE-V2'], { expect: 0 });
  assert.equal(provider.admitted, true);
  assert.deepEqual([cli(['contract', 'list']).contracts[0].pinnedSha, cli(['contract', 'verify', '--commit', baseSha], { expect: 1 }).driftedIds], [provider.newCandidateHead, ['C-WIRE']]);
  assert.equal(git('rev-parse', 'refs/warp/candidate'), provider.newCandidateHead);
});

test('Q4 · a drift that only the merge onto a moved head creates re-arms the claim free of charge', (t) => {
  const { run, cli, build, baseSha } = makeRepo(t, { 'wire.mjs': WIRE });
  assert.deepEqual(cli(['contract', 'freeze', '--id', 'C-PUBLIC', '--owns', 'public.mjs'], { expect: 0 }).exports, []);
  cli(['fix', '--id', 'MOVE', '--probe', 'test -f public.mjs', '--reads', 'public.mjs,wire.mjs', '--allow-contract-update'], { expect: 0 });
  cli(['fix', '--id', 'EDIT', '--probe', 'grep -q publish wire.mjs public.mjs', '--reads', 'public.mjs,wire.mjs'], { expect: 0 });
  build('MOVE', { 'public.mjs': WIRE, 'wire.mjs': null });
  build('EDIT', { 'wire.mjs': BREAKING });
  assert.equal(cli(['admit', '--claim', 'MOVE'], { expect: 0 }).admitted, true);
  const rebase = cli(['admit', '--claim', 'EDIT'], { expect: 1 });
  assert.deepEqual([rebase.admitted, rebase.reason, rebase.mergeOnly, rebase.state, rebase.repairBudgetRemaining], [false, 'contract-drift', true, 'ARMED', 1]);
  assert.equal(cli(['contract', 'freeze', '--id', 'C-LOOSE', '--owns', 'wire.mjs', '--commit', baseSha, '--unfrozen'], { expect: 0 }).frozen, false);
  assert.equal(cli(['contract', 'verify'], { expect: 0 }).ok, true);
  assert.match(run(['contract', 'thaw'], { expect: 1 }).stderr, /Expected contract freeze, verify or list/);
});

test('C4 · promote streams the red tip, isolates the red set inside the lockfile epoch and lands every healthy change', (t) => {
  const { repo, run, cli, build, write, git } = makeRepo(t, { 'package-lock.json': lock('0.24.0'), 'base.txt': '0\n' });
  fs.mkdirSync(path.join(repo, 'node_modules/esbuild'), { recursive: true });
  const fix = (id, p, reads) => cli(['fix', '--id', id, '--probe', p, ...(reads ? ['--reads', reads] : [])], { expect: 0 });
  const land = (id, edits) => (build(id, edits), cli(['admit', '--claim', id], { expect: 0 }).changeId);
  fix('GUARD', 'grep -q stable base.txt && { test ! -e poison.txt || { echo "Error: poison.txt present" >&2; exit 1; }; }');
  land('GUARD', { 'base.txt': 'stable\n' });
  assert.deepEqual(cli(['promote'], { expect: 0 }).tipFailures, []);

  fix('ONE', 'test -f one.txt', 'one.txt');
  fix('TWO', 'test -f two.txt', 'two.txt');
  build('ONE', { 'one.txt': '1\n' });
  build('TWO', { 'two.txt': '2\n' });
  const changes = { ONE: cli(['admit', '--claim', 'ONE'], { expect: 0 }).changeId, TWO: cli(['admit', '--claim', 'TWO'], { expect: 0 }).changeId };
  write('package-lock.json', lock('0.25.0'));
  fix('BUMP', 'grep -q 0.25.0 package-lock.json', 'package-lock.json');
  changes.BUMP = land('BUMP', { 'package-lock.json': lock('0.25.0') });
  fix('BREAK', 'test -f four.txt', 'four.txt');
  changes.BREAK = land('BREAK', { 'four.txt': '4\n', 'poison.txt': 'x\n' });
  fix('TAIL', 'test -f five.txt', 'five.txt');
  changes.TAIL = land('TAIL', { 'five.txt': '5\n' });

  const promoted = run(['promote'], { expect: 0 });
  const [headline, ...summary] = promoted.stdout.trimEnd().split('\n');
  assert.match(headline, /^PROMOTED [0-9a-f]{40}$/);
  const verifiedHead = headline.split(' ')[1];
  const tipFail = /^ {2}TIP FAIL \[GUARD\/P-GUARD\]: Error: poison\.txt present \((\/.+)\)$/;
  assert.ok(tipFail.test(promoted.stderr.trimEnd()));
  assert.deepEqual(summary, [promoted.stderr.trimEnd()]);
  assert.match(fs.readFileSync(tipFail.exec(summary[0])[1], 'utf8'), /Error: poison\.txt present/);
  assert.deepEqual(git('ls-tree', '-r', '--name-only', verifiedHead).split('\n').filter((f) => /^(one|two|four|five|poison)\.txt$/.test(f)), ['five.txt', 'one.txt', 'two.txt']);

  fix('AGAIN', 'test -f six.txt', 'six.txt');
  changes.AGAIN = land('AGAIN', { 'six.txt': '6\n', 'poison.txt': 'x\n' });
  const refusedRun = run(['promote', '--json'], { expect: 1 });
  assert.equal(refusedRun.stderr, '');
  assert.deepEqual(JSON.parse(refusedRun.stdout).tipFailures.map((f) => [f.claimId, f.probeId, f.verdict]), [['GUARD', 'P-GUARD', 'FAIL']]);
});

const PACK_SRC = 'export function compileContextPack({ store, claim, role = "builder" }) {\n  return { store, claim, role };\n}\nexport const renamedLater = 1;\n';
const CALLER_SRC = "import { compileContextPack } from './pack.mjs';\nexport const run = (claim) => compileContextPack({ claim });\nexport const again = (claim) => compileContextPack({ claim, role: 'prober' });\n";

function contextRepo(t) {
  const fx = makeRepo(t, { 'src/pack.mjs': PACK_SRC, 'src/cli.mjs': CALLER_SRC });
  fx.cli(['contract', 'freeze', '--id', 'C-PACK', '--owns', 'src/pack.mjs'], { expect: 0 });
  fx.cli(['intent', 'add', '--id', 'D-PACK', '--word', 'W-1', '--kind', 'goal', '--scope', 'src/pack.mjs', '--text', 'packs stay commit-pinned'], { expect: 0 });
  fx.cli(['fix', '--id', 'PACK-CLAIM', '--title', 'Pack carries its seams', '--scope', 'src/pack.mjs', '--contracts', 'C-PACK', '--decisions', 'D-PACK',
    '--probe', 'grep -q seams src/pack.mjs', '--holdout-probe', 'grep -q SECRET-EDGE-CASE src/pack.mjs', '--reads', 'src/pack.mjs'], { expect: 0 });
  return fx;
}

test('C4 · pack and dispatch carry @SEAMS with stable prefix and redact holdouts', (t) => {
  const { repo, cli, inStore, baseSha } = contextRepo(t);
  const pack = cli(['pack', '--claim', 'PACK-CLAIM'], { expect: 0 });
  assert.match(pack.dynamicTask, /## Architecture Seams \(@SEAMS\)\nIN {2}src\/pack\.mjs:L1 compileContextPack <- src\/cli\.mjs\n/);
  const bare = inStore((store) => compileContextPack({ store, repoDir: repo, claim: store.getClaim('PACK-CLAIM'), role: 'builder', baseSha }));
  assert.deepEqual([pack.prefixHash, pack.stablePrefix], [bare.prefixHash, bare.stablePrefix]);
  const dispatched = cli(['dispatch', '--claim', 'PACK-CLAIM'], { expect: 0 });
  assert.match(fs.readFileSync(dispatched.packFile, 'utf8'), /@SEAMS/);
  assert.doesNotMatch(fs.readFileSync(dispatched.packFile, 'utf8'), /SECRET-EDGE-CASE/);
});

test('C4 · status reports physical facts without magic scores, intent audit flags gaps, and help omits all 12 retired commands', (t) => {
  const { run, cli } = makeRepo(t, { 'src/a.mjs': 'export const used = 1;\n' });
  cli(['intent', 'add', '--id', 'D-GOAL', '--word', 'W-1', '--kind', 'goal', '--text', 'ship the thing'], { expect: 0 });
  cli(['fix', '--id', 'ANCHORED', '--decisions', 'D-GOAL', '--probe', 'true'], { expect: 0 });
  cli(['fix', '--id', 'ORPHAN', '--probe', 'true'], { expect: 0 });
  const audit = cli(['intent', 'audit'], { expect: 0 });
  assert.equal(audit.ok, true);
  assert.deepEqual(audit.gaps, ['D-GOAL']);
  const st = cli(['status'], { expect: 0 });
  assert.deepEqual([st.totalClaims, st.summary.openCount, st.summary.contestedCount, st.summary.receipts.total], [2, 2, 0, 0]);
  assert.equal(st.cleanliness, undefined);
  assert.ok(st.outcomes);
  const status = run(['status'], { expect: 0 }).stdout.trimEnd().split('\n');
  assert.deepEqual(status.map((l) => l.split(':')[0].trim()),
    ['=== Self-Loop v6.3 ===', 'Verified Head', 'Candidate Head', 'Claims', 'Receipts', 'Efficiency', 'Work Eliminated', 'Anti-Nitpick', 'AGNOSTIC POLICY']);
  assert.match(status[4], /^Receipts {8}: 0 \(0 pass \| 0 fail \| 0 unknown \| median 0ms\) \| OCC zero-retest 0\/0 \(0\.0%\)$/);
  const help = run(['help'], { expect: 0 }).stdout.split('\n');
  assert.equal(help[0], 'Self-Loop v6.3 — Deterministic Oracle & Incremental Behavioral Claim Engine');
  for (const dead of ['run', 'twin', 'audit', 'entropy', 'debt', 'strength', 'docs', 'where', 'watch', 'verify', 'consolidate', 'metrics']) {
    assert.ok(!help.some((l) => l.startsWith(`  self-loop ${dead} `)), dead);
  }
  assert.match(run(['intent', 'sense', '--text', 'hi'], { expect: 1 }).stderr, /Unknown intent subcommand: sense/);
  assert.match(run(['hook', 'user-prompt'], { expect: 2 }).stderr, /self-loop hook pre-tool/);
});

test('C4 · admit seam-regression check across changed export seam', (t) => {
  const { cli, build, inStore } = makeRepo(t, { 'provider.mjs': 'export function render(title) { return title; }\n', 'notes.txt': '0\n' });

  cli(['fix', '--id', 'CONSUMER', '--scope', 'consumer.mjs', '--reads', 'consumer.mjs,provider.mjs', '--probe', 'node consumer.mjs'], { expect: 0 });
  cli(['fix', '--id', 'PROVIDER', '--scope', 'provider.mjs', '--reads', 'provider.mjs', '--probe', 'grep -q "{ title }" provider.mjs'], { expect: 0 });
  cli(['fix', '--id', 'NOTES', '--scope', 'notes.txt', '--reads', 'notes.txt', '--probe', 'grep -q ready notes.txt'], { expect: 0 });
  build('CONSUMER', { 'consumer.mjs': "import { render } from './provider.mjs';\nif (render('x') !== 'x') process.exit(1);\n" });
  const providerTree = build('PROVIDER', { 'provider.mjs': 'export function render({ title }) { return title; }\n' });
  build('NOTES', { 'notes.txt': 'ready\n' });
  const consumer = cli(['admit', '--claim', 'CONSUMER'], { expect: 0 });
  assert.equal(cli(['admit', '--claim', 'NOTES'], { expect: 0 }).seamChecked, undefined);
  const refused = cli(['admit', '--claim', 'PROVIDER'], { expect: 1 });
  assert.deepEqual([refused.reason, refused.brokenSibling, refused.state, refused.repairBudgetRemaining], ['seam-regression', 'CONSUMER', 'ARMED', 1]);
  assert.equal(inStore((s) => s.getClaim('CONSUMER').state), 'PROVEN');
  fs.rmSync(providerTree, { recursive: true, force: true });
  cli(['fix', '--id', 'PROVIDER', '--scope', 'provider.mjs', '--reads', 'provider.mjs', '--probe', 'grep -q "options = {}" provider.mjs', '--allow-amend'], { expect: 0 });
  build('PROVIDER', { 'provider.mjs': 'export function render(title, options = {}) { return options.upper ? title.toUpperCase() : title; }\n' }, ['--reset']);
  const admitted = cli(['admit', '--claim', 'PROVIDER'], { expect: 0 });
  assert.deepEqual([admitted.admitted, admitted.seamChecked], [true, ['CONSUMER']]);
  assert.deepEqual(cli(['promote'], { expect: 0 }).tipFailures, []);
  assert.ok(consumer.changeId);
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
    assert.deepEqual([preview.outcome, verdict.reason, verdict.state], [reason, reason, 'REPAIR']);
    assert.deepEqual(verdict.violations, preview.violations);
  }
  return verdict;
}

test('L1 · OCCAM-B retires an export, proves a historical red and adds a larger regression test', (t) => {
  const r = courtFixture(t, {}, { bad: true });
  const c = r.fix('OCCAM-B', [...cut, '--bad', 'HEAD~1', '--min-tokens', '5']);
  assert.deepEqual([c.bad, c.minTokens, c.retire], [r.broken, 5, [retirement]]);
  const { entropy } = parity(r, c.id, { [product]: live, [suite]: checks + rows(20, (i) => `if (!ready(${2 + i})) throw Error("regression");`) });
  assert.ok(entropy.total > 0 && entropy.nonTest < -5);
  const wave = r.json(['promote']);
  assert.equal(wave.advancedTo, r.git('rev-parse', 'HEAD'));
  assert.equal(r.read((s) => s.getEntropyAnchor().sha), wave.advancedTo);
});

test('L2 · five modules collapse into one behind a stable entry point', (t) => {
  const names = ['red', 'green', 'blue', 'white', 'black'], file = (n) => `src/${n}.mjs`;
  const modules = Object.fromEntries(names.map((n, i) => [file(n), `export const ${n} = ${i};\n`]));
  const r = courtFixture(t, { ...modules, 'src/index.mjs': names.map((n) => `export { ${n} } from './${n}.mjs';\n`).join('') });
  const retired = names.slice(1).map(file);
  r.fix('fold', ['--retires', retired.join(',')], 'node -e "if(require(\'./src/index.mjs\').black!==4)process.exit(1)"');
  const verdict = parity(r, 'fold', { ...Object.fromEntries(retired.map((f) => [f, null])), [file('red')]: Object.values(modules).join(''),
    'src/index.mjs': "export { red, green, blue, white, black } from './red.mjs';\n" });
  assert.ok(verdict.entropy.nonTest < 0);
  assert.equal(r.json(['promote']).promotedIds.length, 1);
});

for (const [name, edits, rule] of [
  ['cram', { [product]: (live + old).replaceAll('\n', ' ') }, 'subtraction-not-negative'],
  ['string smuggling', { [product]: live + 'export const compat = new Function("n",' + JSON.stringify(old.slice(old.indexOf('{') + 1, old.lastIndexOf('}'))) + ');\n' }, 'subtraction-not-negative'],
  ['any', { [product]: live, 'packages/core/src/types.ts': 'export let x: any;\n' }, 'check-suppressed'],
  ['@ts-ignore', { [product]: live, 'packages/core/src/types.ts': '// @ts-ignore\nexport let x: number;\n' }, 'check-suppressed'],
  ['generated copy', { [product]: live, 'dist/hidden.mjs': old }, 'generated-write'],
  ['still referenced', { [product]: live, 'src/use.mjs': 'export {legacy} from "../packages/core/src/live.mjs";\n' }, 'retired-reference'],
]) {
  test(`selfcheck and admit refuse ${name} before running a probe`, (t) => {
    const r = courtFixture(t);
    r.fix('cut', cut, 'false');
    const out = parity(r, 'cut', edits, 'subtraction-violated');
    assert.ok(out.violations.some((v) => v.rule === rule), out.hint);
    assert.equal(r.read((s) => s.oracleMetrics().totalReceipts), 0);
  });
}

test('regex and wrapper additions reach both previews as alarms', (t) => {
  const r = courtFixture(t);
  r.fix('salvage');
  const out = parity(r, 'salvage', { 'src/index.mjs': "export * from '../packages/core/src/live.mjs';\n", [product]: live + old + 'export const pattern = /ab+/g;\n' });
  assert.deepEqual(out.alarms.map((a) => a.kind).sort(), ['regex-added', 'wrapper-added']);
});

test('OCCAM registration rejects missing contracts before writing a wave', (t) => {
  const r = courtFixture(t), file = '.warp/plan.json';
  const first = { id: 'first', probe, retire: [retirement], minTokens: 2 };
  r.write({ [file]: JSON.stringify({ mode: 'occam', claims: [first, { id: 'alias', probe }] }) });
  for (const args of [['fix', '--id', 'OCCAM-A', '--probe', probe], ['claim', 'add', '--id', 'occam_a', '--retire', ' , '], ['wave', '--file', file]]) {
    assert.match(r.run(args, 1).stderr, /OCCAM claim .*requires --subtract/);
  }
  assert.equal(r.json(['status']).totalClaims, 0);
  r.write({ [file]: JSON.stringify({ mode: 'occam', claims: [first] }) });
  r.json(['wave', '--file', file]);
  const c = r.read((s) => s.getClaim('first'));
  assert.deepEqual([c.subtract, c.retire, c.minTokens], [true, [retirement], 2]);
});

test('trivial probes cannot spend or bypass the subtraction proof', (t) => {
  const r = courtFixture(t, {}, { bad: true });
  r.fix('empty', cut, 'true');
  r.fix('miss', [...cut, '--bad', r.broken], 'true');
  r.commit({ [product]: live });
  assert.deepEqual([r.admit('empty', 1, ['--allow-green-base']).reason, r.admit('miss', 1).reason, r.json(['status']).frontier.candidateHead], ['subtraction-vacuous', 'missed-witness', r.base]);
});

test('only a live owner directive permits growth to advance the anchor', (t) => {
  const r = courtFixture(t);
  r.fix('add');
  const head = r.commit({ 'generated/data.json': JSON.stringify(Array(5000).fill('new')) });
  r.admit('add');
  assert.match(r.run(['promote', '--budget-decision', 'fake'], 1).stderr, /live owner_directive/);
  assert.equal(r.json(['status']).frontier.verifiedHead, r.base);
  r.json(['intent', 'add', '--word', 'W-OK', '--id', 'D-OK', '--text', 'Authorize the growth budget for this generated file']);
  const wave = r.json(['promote', '--budget-decision', 'D-OK']);
  assert.ok(wave.entropy.delta.nonTest > wave.entropy.audit.budgetTokens);
  assert.equal(wave.entropy.audit.growthSinceAnchor, 0);
  assert.deepEqual(r.read((s) => [s.getEntropyAnchor().sha, s.getEntropyAnchor().decisionId]), [head, 'D-OK']);
});

test('promote reuses the admit PASS receipt across multiple decisions & --subtract cuts, skips soak/demoted probes unless --full-sweep, and physically deletes retired probes', (t) => {
  const { repoDir, root } = createTempGitRepoFixture(t, { 'src/a.mjs': 'export const keep = 1;\nexport const dead = 9;\n' });
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, ['--no-warnings', CLI, ...args, '--repo', repoDir, '--json'], { encoding: 'utf8', env }));
  const countLines = (f) => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).length : 0;
  const counter = path.join(root, 'runs'), soakCounter = path.join(root, 'soak-runs'), demCounter = path.join(root, 'dem-runs');
  const runs = () => countLines(counter);
  cli('init');
  cli('probe', 'add', '--id', 'P-SHARED', '--cmd', `echo run >> "${counter}" && grep -q "keep = 2" src/a.mjs`, '--reads', 'src/a.mjs');
  cli('probe', 'add', '--id', 'P-SOAK-1', '--tier', 'soak', '--cmd', `echo soak >> "${soakCounter}" && grep -q "keep" src/a.mjs`);
  cli('probe', 'add', '--id', 'P-DEM-1', '--tier', 'demoted', '--cmd', `echo dem >> "${demCounter}" && grep -q "keep" src/a.mjs`);
  cli('intent', 'add', '--id', 'D-ONE', '--word', 'W-1', '--kind', 'invariant', '--probes', 'P-SHARED,P-SOAK-1,P-DEM-1', '--text', 'keep stays exported in src/a.mjs');
  cli('intent', 'add', '--id', 'D-TWO', '--word', 'W-2', '--kind', 'invariant', '--probes', 'P-SHARED,P-SOAK-1', '--text', 'src/a.mjs keep export holds');
  cli('claim', 'add', '--id', 'C1', '--title', 'Retire dead export and set keep = 2', '--probes', 'P-SHARED', '--scope', 'src/a.mjs', '--subtract', '--retire', 'src/a.mjs#dead');
  fs.writeFileSync(path.join(cli('dispatch', '--claim', 'C1').worktree, 'src/a.mjs'), 'export const keep = 2;\n');
  cli('admit', '--claim', 'C1');
  const afterAdmit = runs();
  assert.equal(afterAdmit, 1, '--subtract admit runs P-SHARED once on candidate');
  const routine = cli('promote', '--target', 'main');
  assert.ok(routine.advancedTo);
  assert.deepEqual([routine.certificationStats.probeRuns, runs(), countLines(soakCounter), countLines(demCounter)], [0, afterAdmit, 0, 0],
    'routine promote must reuse admit PASS receipt across C1 + D-ONE + D-TWO + verifyCuts and skip soak/demoted probes');
  const sweep = cli('promote', '--full-sweep');
  assert.deepEqual([sweep.certificationStats.probeRuns, runs(), countLines(soakCounter), countLines(demCounter)], [3, afterAdmit + 1, 1, 1],
    '--full-sweep cold-runs P-SHARED once (shared across C1 + D-ONE + D-TWO) plus soak and demoted once each');
  const retired = cli('retire', '--id', 'R-CLEAN', '--probes', 'P-DEM*');
  assert.deepEqual(retired.probeIds, ['P-DEM-1']);
  const sweep2 = cli('promote', '--full-sweep');
  assert.deepEqual([sweep2.certificationStats.probeRuns, countLines(demCounter)], [2, 1], 'physically deleted retired probe never runs again even under --full-sweep');
});
