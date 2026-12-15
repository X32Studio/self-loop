import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  scanModuleGraph,
  scanCommitGraph,
  checkLayerViolations,
  findStronglyConnectedComponents,
  detectGitRenames,
  diffArchitectureRatchet,
} from '../src/graph.mjs';
import { renderNorthStar } from '../src/intent.mjs';
import { openStore } from '../src/store.mjs';
import { runCli, syncGeneratedDocs } from '../src/cli.mjs';
import { scopeCovers, scopesIntersect } from '../src/schema.mjs';

function makeTempDir(t, prefix = 'v32-track-c-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function gitInit(dir) {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@warp.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Warp Test'], { cwd: dir });
}

function gitCommitAll(dir, msg) {
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', msg], { cwd: dir });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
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
  assert.equal((await captureCli(['admit', '--repo', repo, '--claim', 'C-1-OK', '--base', baseSha, '--commit', shaA, '--solo', '--json'])).code, 0);

  // Admit B (sweeps C-2-COLLAT to PROVEN, but breaks globalOk!)
  execFileSync('git', ['checkout', '-q', '-b', 'fix-b', baseSha], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'b.mjs'), 'export const b = 1;\nexport const globalOk = false;\n');
  const shaB = gitCommitAll(repo, 'fix b breaking global');
  const admB = await captureCli(['admit', '--repo', repo, '--claim', 'C-2-PRIMARY', '--base', baseSha, '--commit', shaB, '--sweep', '--solo', '--json']);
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
