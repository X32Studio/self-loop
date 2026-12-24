import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '../src/store.mjs';
import { detectDispatchCollisions, scanModuleGraph } from '../src/graph.mjs';
import { evaluateEntropyGate } from '../src/debt.mjs';
import { compileContextPack } from '../src/pack.mjs';
import { createTempGitRepoFixture } from './helpers/repo-fixture.mjs';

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
