import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openStore } from '../src/store.mjs';
import { scoreRisk } from '../src/risk.mjs';
import { createWorktreePool, selectWinningCandidate, createAgentRunner } from '../src/runners.mjs';
import { runUntilIdle } from '../src/scheduler.mjs';
import { detectDispatchCollisions, scanModuleGraph } from '../src/graph.mjs';
import { evaluateEntropyGate } from '../src/debt.mjs';
import { compileContextPack } from '../src/pack.mjs';
import * as probeMod from '../src/probe.mjs';
import { createTempGitRepoFixture } from './helpers/repo-fixture.mjs';

function initTempProductRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-prod-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'calc.mjs'), 'export function add(a, b) { return a - b; }\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'broken.mjs'), 'export function broken() { throw new Error("unfixable"); }\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=t@local', 'commit', '-m', 'init'], { cwd: dir });
  return dir;
}

test('Risk router + candidate selection pressure + monotonic 1-repair quarantine + MOOT 0-token skip', async () => {
  // 1. Risk router selects T0_DIRECT (0 blind prober!) for low-risk fixes and T2_CONTRACT_ARENA on high risk / prior failure
  const low = scoreRisk({ coneSize: 1, irreversibility: 0.05, probeStrength: 0.9, ambiguity: 0 });
  assert.equal(low.tier, 'T0_DIRECT');
  assert.equal(low.runBlindProber, false);
  assert.equal(low.kCandidates, 1);

  const high = scoreRisk({ coneSize: 15, irreversibility: 0.8, probeStrength: 0.2, ambiguity: 0.5, priorFailures: 1 });
  assert.equal(high.tier, 'T2_CONTRACT_ARENA');
  assert.equal(high.kCandidates, 2);
  assert.equal(high.includeSubtractionCandidate, true);

  // 2. Selection pressure naturally prefers smaller diff / fewer public exports when both pass probes
  const bloated = { id: 'c-bloat', diffLinesAdded: 140, diffLinesDeleted: 2, publicSymbolsDelta: 4, tokensUsed: 5000 };
  const lubricated = { id: 'c-slim', diffLinesAdded: 8, diffLinesDeleted: 12, publicSymbolsDelta: 0, tokensUsed: 1800 };
  const { winner } = selectWinningCandidate([bloated, lubricated], {
    'c-bloat': { passed: true, mutationKillRate: 0.9 },
    'c-slim': { passed: true, mutationKillRate: 0.9 },
  });
  assert.equal(winner.id, 'c-slim');

  // 3. Full scheduler loop: 1 already-green MOOT claim (0 tokens!), 1 1-shot fix claim, and 1 unfixable claim (terminates in QUARANTINE after budget=1!)
  const repoDir = initTempProductRepo();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-state-'));
  const store = openStore(stateDir);
  const workPool = createWorktreePool(repoDir, path.join(stateDir, 'wt'));

  try {
    store.putProbe({ id: 'p-already-green', surface: 'cli', command: 'node -e "process.exit(0)"' });
    store.putProbe({ id: 'p-add', surface: 'lib', command: 'node -e "import(\'./calc.mjs\').then(m => process.exit(m.add(2,3)===5?0:1))"' });
    store.putProbe({ id: 'p-unfixable', surface: 'lib', command: 'node -e "import(\'./broken.mjs\').then(m => m.broken())"' });

    store.putClaim({ id: 'CL-MOOT', title: 'Already fixed', requiredProbeIds: ['p-already-green'], scope: ['calc.mjs'], risk: 0.1 });
    store.putClaim({ id: 'CL-FIX', title: 'Fix add()', requiredProbeIds: ['p-add'], scope: ['calc.mjs'], risk: 0.1 });
    store.putClaim({ id: 'CL-STUCK', title: 'Unfixable issue', requiredProbeIds: ['p-unfixable'], scope: ['broken.mjs'], risk: 0.2 });

    let builderCallsForMoot = 0;
    let builderCallsForStuck = 0;

    const runner = createAgentRunner({
      scriptedBuilder: async ({ claim, wtDir }) => {
        if (claim.id === 'CL-MOOT') builderCallsForMoot++;
        if (claim.id === 'CL-FIX') {
          fs.writeFileSync(path.join(wtDir, 'calc.mjs'), 'export function add(a, b) { return a + b; }\n', 'utf8');
        }
        if (claim.id === 'CL-STUCK') {
          builderCallsForStuck++;
          fs.writeFileSync(path.join(wtDir, 'broken.mjs'), `export function broken() { throw new Error("still broken ${builderCallsForStuck}"); }\n`, 'utf8');
        }
        return { vendor: 'openai', model: 'gpt-5.4', tokensUsed: 900, cacheHitTokens: 600 };
      },
    });

    const evaluateClaimProbes = async ({ commitSha, claim }) => {
      const checkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-chk-'));
      try {
        execFileSync('sh', ['-c', `git archive ${commitSha} | tar -x -C "${checkDir}"`], { cwd: repoDir });
        for (const pid of claim.requiredProbeIds) {
          const p = store.getProbe(pid);
          try {
            execFileSync('sh', ['-c', p.command], { cwd: checkDir, stdio: 'pipe' });
          } catch (err) {
            return { passed: false, receipts: [{ probeId: pid, passed: false, exitCode: 1, stderrPreview: String(err.stderr || err.message) }] };
          }
        }
        return { passed: true, receipts: [] };
      } finally {
        fs.rmSync(checkDir, { recursive: true, force: true });
      }
    };

    const report = await runUntilIdle({
      store,
      repoDir,
      runner,
      workPool,
      hooks: { evaluateClaimProbes },
    });

    assert.equal(builderCallsForMoot, 0, 'MOOT claim must spend 0 LLM builder calls');
    assert.equal(store.getClaim('CL-MOOT').state, 'MOOT');
    assert.equal(store.getClaim('CL-FIX').state, 'LANDED');
    assert.equal(store.getClaim('CL-FIX').handoffsUsed, 1, '1-shot right completion');
    assert.equal(store.getClaim('CL-STUCK').state, 'QUARANTINE');
    assert.equal(builderCallsForStuck, 2, '1 initial attempt + 1 repair budget = hard ceiling of 2 calls, zero infinite loops');
    assert.equal(report.snapshot.verifiedCount, 1);
    assert.equal(report.snapshot.quarantinedCount, 1);
    assert.equal(report.snapshot.mootCount, 1);
  } finally {
    store.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

import { harvestShortcuts, countManifestDependencyDelta } from '../src/debt.mjs';

test('Ponytail 6-rung minimalism: stdlib candidate beats new npm dependency candidate, and shortcut/lubricate tags harvest cleanly', () => {
  const npmHeavy = { id: 'c-npm', newDependenciesDelta: 1, publicSymbolsDelta: 0, diffLinesAdded: 4, diffLinesDeleted: 0, tokensUsed: 800 };
  const stdlibClean = { id: 'c-stdlib', newDependenciesDelta: 0, publicSymbolsDelta: 0, diffLinesAdded: 9, diffLinesDeleted: 0, tokensUsed: 900 };
  const { winner } = selectWinningCandidate([npmHeavy, stdlibClean], {
    'c-npm': { passed: true, mutationKillRate: 1 },
    'c-stdlib': { passed: true, mutationKillRate: 1 },
  });
  assert.equal(winner.id, 'c-stdlib', 'Stdlib zero-dependency candidate must beat manifest-inflating candidate');

  const sampleDiff = [
    '--- a/package.json',
    '+++ b/package.json',
    '+    "left-pad": "^1.3.0"',
  ].join('\n');
  assert.equal(countManifestDependencyDelta(sampleDiff), 1);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-ponytail-'));
  try {
    fs.writeFileSync(path.join(tmp, 'api.mjs'), '// shortcut: cap payload at 1MB at boundary instead of chunked parser\nexport const ok = true;\n// lubricate: return actionable fix hint on 400\n', 'utf8');
    const items = harvestShortcuts(tmp);
    assert.equal(items.length, 2);
    assert.equal(items[0].kind, 'shortcut');
    assert.equal(items[1].kind, 'lubricate');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('dispatch · write scopes collide, a subtraction also touches its direct callers, a wildcard collides with all; width is the widest clash-free set', t => {
  const { repoDir } = createTempGitRepoFixture(t, {
    'src/core.mjs': 'export const core = 1;\n',
    'src/api.mjs': "import { core } from './core.mjs';\nexport const api = core;\n",
    'src/ui.mjs': 'export const ui = 1;\n',
  });
  const graph = scanModuleGraph(repoDir);
  const plain = [
    { id: 'A', scope: ['src/'], writeScope: ['src/core.mjs'] },
    { id: 'B', scope: ['src/api.mjs'] },
    { id: 'C', scope: ['src/ui.mjs'] },
  ];
  assert.deepEqual(detectDispatchCollisions(plain, { graph }), { collisions: [], conflictFreeMaxWidth: 3 });
  const retiring = [{ ...plain[0], retire: ['src/core.mjs:core'] }, ...plain.slice(1)];
  assert.deepEqual(detectDispatchCollisions(retiring, { graph }), {
    collisions: [{ claimA: 'A', claimB: 'B', sharedPaths: ['src/api.mjs'] }], conflictFreeMaxWidth: 2,
  });
  assert.equal(detectDispatchCollisions(retiring).collisions.length, 0, 'without a graph only the write scopes count');
  const wild = detectDispatchCollisions([...plain, { id: 'D', scope: ['*'] }], { graph });
  assert.deepEqual(wild.collisions.map(c => [c.claimA, c.claimB, c.sharedPaths]), [['A', 'D', ['*']], ['B', 'D', ['*']], ['C', 'D', ['*']]]);
  assert.equal(wild.conflictFreeMaxWidth, 3);
  assert.equal(detectDispatchCollisions([{ id: 'solo', scope: ['*'] }]).collisions.length, 0);
});

const rulesOf = (gate) => gate.violations.map(v => v.rule);
const lines = (n, name = 'v') => Array.from({ length: n }, (_, i) => `export const ${name}${i} = ${i};`).join('\n') + '\n';

test('entropy gate · no file-line-count cap (D-NO-500L): token mass and domain cohesion govern instead of maxFileLines', t => {
  const { repoDir, baseSha, commit } = createTempGitRepoFixture(t, { 'src/big.mjs': lines(8), 'src/small.mjs': lines(3) });
  const gate = (headSha, opts = {}) => evaluateEntropyGate(repoDir, { baseSha, headSha, ...opts });
  const cross = commit('cross', { 'src/small.mjs': lines(6) });
  assert.equal(gate(cross).ok, true);
  assert.equal(gate(cross, { maxFileLines: 5 }).ok, true, 'maxFileLines option is ignored');
  assert.equal(gate(cross, { claim: { maxFileLines: 5 } }).ok, true, 'claim.maxFileLines is ignored');
  const grow = commit('grow', { 'src/big.mjs': lines(9) });
  assert.equal(gate(grow, { maxFileLines: 5 }).ok, true);
  assert.ok(gate(grow).delta.src.mass > 0, 'token mass delta is measured');
  const stateDir = path.join(repoDir, '.state');
  fs.mkdirSync(stateDir);
  fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({ entropy: { maxFileLines: 5 } }));
  assert.equal(gate(commit('new', { 'src/fresh.mjs': lines(6, 'w') }), { stateDir }).ok, true, 'config entropy.maxFileLines never refuses');
});

test('entropy gate · domains.json: a new file tied to a domain must live in its home; an unowned file growing src pays the split tax', t => {
  const { repoDir, baseSha, commit, git } = createTempGitRepoFixture(t, {
    'domains.json': JSON.stringify({ domains: { billing: { home: 'src/billing/', entry: 'index.mjs' } }, adapters: ['src/protocol/'] }),
    'src/billing/index.mjs': 'export const total = (xs) => xs.length;\n',
  });
  const gate = (headSha, claim = null) => evaluateEntropyGate(repoDir, { baseSha, headSha, claim });
  const misplaced = commit('misplaced', { 'src/tax.mjs': "import { total } from './billing/index.mjs';\nexport const tax = (xs) => total(xs) * 2;\n" });
  const refused = gate(misplaced);
  assert.deepEqual(refused.violations.map(v => [v.rule, v.home]), [['misplaced-file', 'src/billing/']]);
  git('reset', '-q', '--hard', baseSha);
  const loose = commit('loose', { 'src/misc.mjs': 'export const misc = (a, b) => a + b;\n' });
  assert.deepEqual(gate(loose).violations.map(v => v.rule), ['split-tax']);
  assert.equal(gate(loose, { contracts: ['C-misc'] }).ok, true, 'a cited contract pays the tax');
  git('reset', '-q', '--hard', baseSha);
  const placed = commit('placed', {
    'src/billing/tax.mjs': "import { total } from './index.mjs';\nexport const tax = (xs) => total(xs) * 2;\n",
    'src/protocol/http.mjs': "import { total } from '../billing/index.mjs';\nexport const route = total;\n",
  });
  assert.equal(gate(placed).ok, true);
});

test('entropy gate · a zombie declaration and its co-deleted witness are refused; a reader elsewhere or a deleted key passes', t => {
  const { repoDir, baseSha, commit, git } = createTempGitRepoFixture(t, {
    'src/config.ts': 'export interface Options {\n  retryLimit?: number;\n  name: string;\n}\nexport const defaults: Options = { retryLimit: 3, name: "x" };\n',
    'src/run.ts': "import { defaults } from './config';\nexport function run() {\n  return defaults.retryLimit + defaults.name.length;\n}\n",
    'src/peek.ts': "import { defaults } from './config';\nexport const peek = () => defaults.name;\n",
    'test/run.test.ts': "import { defaults } from '../src/config';\nif (defaults.retryLimit !== 3) throw new Error('retry');\n",
  });
  const gate = (headSha, claim = null) => evaluateEntropyGate(repoDir, { baseSha, headSha, claim });
  const unread = "import { defaults } from './config';\nexport function run() {\n  return defaults.name.length;\n}\n";
  const zombie = commit('zombie', { 'src/run.ts': unread });
  assert.deepEqual(gate(zombie).violations.map(v => [v.rule, v.symbols]), [['zombie-declaration', ['retryLimit']]]);
  const witness = commit('witness', { 'test/run.test.ts': "import { defaults } from '../src/config';\nif (!defaults.name) throw new Error('name');\n" });
  assert.deepEqual(gate(witness).violations.map(v => v.rule), ['zombie-declaration', 'witness-codeleted']);
  assert.equal(rulesOf(gate(witness, { retire: ['retryLimit'] })).includes('witness-codeleted'), false, 'a retired name may take its witness along');
  git('reset', '-q', '--hard', baseSha);
  const kept = commit('kept reader', { 'src/run.ts': unread, 'src/peek.ts': "import { defaults } from './config';\nexport const peek = () => defaults.retryLimit;\n" });
  assert.equal(gate(kept).ok, true, 'name lost one reader but keeps another; retryLimit gained one');
  git('reset', '-q', '--hard', baseSha);
  const clean = commit('clean', {
    'src/run.ts': unread,
    'src/config.ts': 'export interface Options {\n  name: string;\n}\nexport const defaults: Options = { name: "x" };\n',
    'test/run.test.ts': "import { defaults } from '../src/config';\nif (!defaults.name) throw new Error('name');\n",
  });
  assert.equal(gate(clean).ok, true, 'the declaration went with its last reader');
});

test('entropy gate · test budget and test retirement', t => {
  const { repoDir, baseSha, commit, git } = createTempGitRepoFixture(t, {
    'src/a.mjs': 'export const a = 1;\n',
    'test/a.test.mjs': "import { a } from '../src/a.mjs';\nif (a !== 1) throw new Error('a');\nif (typeof a !== 'number') throw new Error('type');\n",
    'test/b.test.mjs': "import { a } from '../src/a.mjs';\nif (a < 0) throw new Error('b');\n",
  });
  const gate = (headSha, claim) => evaluateEntropyGate(repoDir, { baseSha, headSha, claim }).violations.map(v => v.rule);
  const more = commit('more', { 'test/c.test.mjs': "import { a } from '../src/a.mjs';\nif (a > 9) throw new Error('c');\nif (!a) throw new Error('z');\n" });
  assert.deepEqual(gate(more, { testBudget: 2 }), ['test-budget-exceeded']);
  assert.deepEqual(gate(more, { testBudget: 3 }), []);
  assert.deepEqual(gate(more, { retireTests: true }), ['test-added-in-retire', 'subtraction-not-negative']);
  git('reset', '-q', '--hard', baseSha);
  fs.rmSync(path.join(repoDir, 'test/b.test.mjs'));
  const drop = commit('drop');
  assert.deepEqual(gate(drop, { retireTests: true }), ['unlisted-test-removal']);
  assert.deepEqual(gate(drop, { retireTests: true, retire: ['test/b.test.mjs'] }), []);
});

test('pack · SELF-LOOP header with the builder precedence rule, and a compact @DOMAINS block for the domains the scope touches', t => {
  const { repoDir, baseSha } = createTempGitRepoFixture(t, {
    'domains.json': JSON.stringify({
      domains: { billing: { home: 'src/billing/', entry: 'index.ts' }, users: { home: 'src/users/', entry: ['src/users/api.ts'] } },
      adapters: ['src/protocol/'],
    }),
    'src/billing/index.ts': '', 'src/billing/format.ts': '', 'src/users/api.ts': '', 'src/users/format.ts': '', 'src/users/index.ts': '',
  });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-pack-domains-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const store = openStore(tmp);
  t.after(() => store.close());
  const pack = (scope) => compileContextPack({ store, repoDir, baseSha, claim: { id: 'C-dom', title: 'Domains', scope } });
  const scoped = pack(['src/billing/format.ts']);
  assert.ok(scoped.stablePrefix.startsWith('# SELF-LOOP CONTEXT\n'));
  assert.ok(scoped.dynamicTask.includes('\nBuilder worktree rule: follow this pack over Lead-only sections in repo AGENTS.md.\n'));
  assert.equal(compileContextPack({ store, repoDir, baseSha, role: 'prober', claim: { id: 'C-dom', scope: [] } }).fullPrompt.includes('Builder worktree rule'), false);
  const block = scoped.dynamicTask.split('## @DOMAINS\n')[1].split('\n\n')[0].split('\n');
  assert.deepEqual(block.map(l => l.split(' (')[0]), [
    '- billing: home src/billing/ · entry index.ts',
    'adapters: src/protocol/',
    'homonyms',
  ]);
  assert.match(block[2], /: format$/);
  assert.equal(pack(['docs/']).dynamicTask.includes('@DOMAINS'), false, 'a scope outside every domain gets no block');
  assert.equal(pack([]).dynamicTask.split('\n').filter(l => l.startsWith('- users:') || l.startsWith('- billing:')).length, 2);
});

test('heterogeneous arena selection, independent vendor skip, entropy alarm ranking, and scheduler entropy breaker', async t => {
  const pool = [
    { tier: 'strong', vendor: 'alpha', model: 'a1', adapter: 'shell' },
    { tier: 'strong', vendor: 'alpha', model: 'a2', adapter: 'shell' },
    { tier: 'deep', vendor: 'beta', model: 'b1', adapter: 'shell' },
  ];
  const runner = createAgentRunner({ models: pool });
  assert.equal(runner.selectBuilderSpec('strong', 0).vendor, 'alpha');
  assert.equal(runner.selectBuilderSpec('strong', 1).vendor, 'beta');
  const skipped = await runner.runBlindProber({ claim: { id: 'C' }, excludedVendors: ['alpha', 'beta'], baseSha: 'HEAD', repoDir: '.', contextPack: { stablePrefix: '', dynamicTask: '' } });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'no-independent-vendor');

  const refused = { id: 'c-bad', diffLinesAdded: 1, diffLinesDeleted: 10 };
  const noisy = { id: 'c-noisy', diffLinesAdded: 2, diffLinesDeleted: 5 };
  const clean = { id: 'c-clean', diffLinesAdded: 10, diffLinesDeleted: 2 };
  const { winner } = selectWinningCandidate([refused, noisy, clean], {
    'c-bad': { passed: true, mutationKillRate: 1, entropyGate: { ok: false, alarms: [] } },
    'c-noisy': { passed: true, mutationKillRate: 1, entropyGate: { ok: true, alarms: [{ rule: 'clone-run' }] } },
    'c-clean': { passed: true, mutationKillRate: 1, entropyGate: { ok: true, alarms: [] } },
  });
  assert.equal(winner.id, 'c-clean');

  const { repoDir, baseSha } = createTempGitRepoFixture(t, { 'src/a.mjs': 'export const a = 1;\n' });
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-brk-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const store = openStore(stateDir);
  t.after(() => store.close());
  store.setVerifiedHead(baseSha, null);
  store.setCandidateHead(baseSha, null);
  store.recordWaveEntropy({ baseSha, headSha: baseSha, netSrcTokens: 20000 });
  store.putClaim({ id: 'ADD-1', title: 'Add feature', state: 'ARMED', scope: ['src/a.mjs'] });
  store.putClaim({ id: 'CUT-1', title: 'Remove dead code', state: 'ARMED', scope: ['src/a.mjs'], subtract: true });
  const workPool = createWorktreePool(repoDir, path.join(stateDir, 'wt'));
  const ran = [];
  const { ticks } = await runUntilIdle({
    store, repoDir, workPool, maxTicks: 1,
    runner: createAgentRunner({ scriptedBuilder: async ({ claim }) => { ran.push(claim.id); return { vendor: 'alpha', model: 'm', tokensUsed: 10 }; } }),
  });
  assert.deepEqual(ran, ['CUT-1']);
  assert.ok(ticks[0].blocked.some((b) => b.claimId === 'ADD-1' && b.reason === 'entropy-breaker'));
});

test("Occam's Razor rewards lean product changes even with extensive test coverage", () => {
  const candidates = [{ id: 'lean', diffLinesAdded: 140 }, { id: 'bulky', diffLinesAdded: 2 }, { id: 'wrapper' }];
  const green = (mass, newWrappers = []) => ({ passed: true, entropyGate: { ok: true, delta: { src: { mass }, newWrappers } } });
  const { ranking } = selectWinningCandidate(candidates, { lean: green(-14), bulky: green(20), wrapper: green(-50, ['shim']) });
  assert.deepEqual(ranking, candidates);
  assert.equal(selectWinningCandidate(candidates.slice(0, 2), { lean: { passed: true }, bulky: { passed: true } }).winner.id, 'bulky');
});

test('Mode-2 scheduler preserves pillar sham-verification strikes across rectification ticks and escalates to Host Agent on 3rd strike', async (t) => {
  const { repoDir, baseSha } = createTempGitRepoFixture(t, { 'src/bot.mjs': 'export const ask = () => "v0";\n' });
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-sham-sched-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const store = openStore(stateDir);
  t.after(() => store.close());
  store.setVerifiedHead(baseSha, null);
  store.setCandidateHead(baseSha, null);
  store.putProbe({ id: 'P-BOT', surface: 'cli', command: 'grep -q mock src/bot.mjs' });
  store.putClaim({ id: 'BOT-1', title: 'Live bot', state: 'ARMED', scope: ['src/bot.mjs'], requiredProbeIds: ['P-BOT'], risk: 0.35 });
  const workPool = createWorktreePool(repoDir, path.join(stateDir, 'wt'));
  let attempt = 0;
  const seenPrompts = [];
  const seenWorktrees = [];
  const runner = createAgentRunner({
    models: [
      { tier: 'strong', vendor: 'alpha', model: 'a1', adapter: 'scripted' },
      { tier: 'strong', vendor: 'beta', model: 'b1', adapter: 'scripted' },
    ],
    scriptedBuilder: async ({ wtDir, prompt }) => {
      attempt++;
      seenPrompts.push(prompt);
      seenWorktrees.push(path.basename(wtDir));
      fs.writeFileSync(path.join(wtDir, 'src/bot.mjs'), `export const ask = () => "mock-${attempt}";\n`);
      return { vendor: 'alpha', model: 'a1', tokensUsed: 10 };
    },
    scriptedProber: async () => ({
      challenges: [{ id: `sham-tick-${attempt}`, pillar: 'sham-verification', evidence: 'probe:P-BOT sham file-existence probe' }],
    }),
  });
  const { ticks } = await runUntilIdle({ store, repoDir, workPool, runner, hooks: probeMod, maxTicks: 5 });
  assert.equal(attempt, 3, 'initial attempt + 2 mandatory rectifications, then halted');
  assert.ok(seenWorktrees.every((name) => !/(?:arena|candidate|alpha|beta)/i.test(name)), `worktree path leaked strategy/vendor: ${seenWorktrees.join(', ')}`);
  assert.ok(seenPrompts[1].includes('SEVERE INTEGRITY REPRIMAND 1/2') && seenPrompts[1].includes('Falsify the implicit premise'));
  assert.equal(seenPrompts[1].includes('beta/b1'), false, 'auditor vendor/model identity is blinded from builder reprimand');
  assert.ok(seenPrompts[2].includes('SEVERE INTEGRITY REPRIMAND 2/2'));
  assert.equal(store.getClaim('BOT-1').state, 'CONTESTED');
  assert.ok(store.getClaim('BOT-1').lastFailureSummary.includes('[HOST-AGENT ESCALATION'));
  assert.deepEqual(store.listChallenges('BOT-1').map((c) => c.disposition), ['BLOCK', 'BLOCK', 'CONTESTED']);
  assert.equal(ticks.length, 3);
});
