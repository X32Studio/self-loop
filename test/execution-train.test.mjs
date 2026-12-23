import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openStore } from '../src/store.mjs';
import {
  scanModuleGraph, dependencyCone, extractContractSurface, computeInputClosureHash, checkLayerViolations,
} from '../src/graph.mjs';
import { buildFailureMatrix, sweepCollateralFixes } from '../src/cluster.mjs';
import { checkOccCompatibility, admitToCandidateTrain, advanceVerifiedTrain, ddminFaults, partitionContestedChanges } from '../src/train.mjs';
import { normalizeProbe, computeEvidenceKey } from '../src/schema.mjs';
import { evaluateProbe, adjudicateChallenge } from '../src/probe.mjs';
import { createWorktreePool, formatClaimCommitMessage, validateCommitShape } from '../src/runners.mjs';

function fixture(t, files = { shared: 'base' }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-train-'));
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(repoDir);
  const store = openStore(path.join(root, 'store'));
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: 'pipe' }).trim();
  function write(name, contents) {
    const file = path.join(repoDir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
  function commit(id, updates) {
    for (const [file, contents] of Object.entries(updates)) write(file, contents);
    git('add', '.');
    git('commit', '-qm', id);
    return git('rev-parse', 'HEAD');
  }
  git('init', '-q');
  git('config', 'user.name', 'Train Test');
  git('config', 'user.email', 'train@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  const baseSha = commit('base', files);
  function change(id, updates = { [id]: id }, budget = 1) {
    git('checkout', '-q', '--detach', baseSha);
    const headCommit = commit(id, updates);
    git('checkout', '-q', '--detach', baseSha);
    const claim = store.putClaim({ id: 'claim-' + id, state: 'PROVEN', repairBudgetRemaining: budget });
    return store.putChange({ id, claimId: claim.id, baseCommit: baseSha, headCommit, writes: Object.keys(updates) });
  }
  return { repoDir, store, git, write, baseSha, change };
}

test('lexical edges, contract names, transitive cones and content-based evidence', t => {
  const { repoDir, write } = fixture(t, {
    'src/entry.ts': [
      "// import './ghost'",
      "/* require('./ghost') */",
      "const a = \"export {bad} from './ghost'\";",
      "const b = `import('./ghost') ${`require('./ghost')`}`;",
      "const c = /require('./ghost')/;".replace('./', '.\\/'),
      "import type { Node } /* comment */ from './model.js';",
      "export { run as start } from\n'./worker';",
      "export * as api from './api';",
      "import './boot';",
      "export async function load() { return import('./async.mjs') }",
      "export const value = require('../lib.cjs');",
      'export class Demo {}',
      'export let count = fn(1, 2), extra = 3;',
      'export default Demo;',
    ].join('\n'),
    'src/worker.ts': "export { run } from '../core/run';",
    'src/model.ts': 'export type Node = number;',
    'src/api/index.js': '', 'src/ghost.ts': '', 'src/boot.js': '', 'src/async.mjs': '',
    'lib.cjs': 'module.exports.fn = () => 0',
    'core/run.js': "import './dep'; export function run() {}",
    'core/dep.js': "import './run';",
  });
  const graph = scanModuleGraph(repoDir);
  const file = 'src/entry.ts';
  const direct = ['lib.cjs', 'src/api/index.js', 'src/async.mjs', 'src/boot.js', 'src/model.ts', 'src/worker.ts'];
  assert.deepEqual(graph.nodes.get(file).imports, direct);
  assert.deepEqual(graph.nodes.get('lib.cjs').exports, ['fn']);
  const surface = extractContractSurface(repoDir, [file]);
  assert.deepEqual(surface.exports[file], ['Demo', 'api', 'count', 'default', 'extra', 'load', 'start', 'value']);
  assert.deepEqual(dependencyCone(graph, [file]).forward, ['core/dep.js', 'core/run.js', ...direct]);
  assert.deepEqual(dependencyCone(graph, ['core/dep.js']).reverse, ['core/run.js', file, 'src/worker.ts']);
  assert.deepEqual(dependencyCone(graph, ['src/worker.ts']).all, ['core/dep.js', 'core/run.js', file, 'src/worker.ts']);
  const hash = reads => computeInputClosureHash(repoDir, reads, graph);
  const initial = hash([file, 'missing']);
  const directory = hash(['src']);
  write('src/ghost.ts', 'export const unrelated = 1;');
  assert.equal(hash(['missing', './' + file, file]), initial);
  assert.notEqual(hash(['src']), directory);
  const updatedDirectory = hash(['src']);
  write('core/dep.js', 'export const changed = true;');
  assert.notEqual(hash([file, 'missing']), initial);
  assert.notEqual(hash(['src']), updatedDirectory);
  const missing = hash(['missing']);
  write('missing', '');
  assert.notEqual(hash(['missing']), missing);
  assert.equal(extractContractSurface(repoDir, [file]).hash, surface.hash);
  write(file, 'export const renamed = 1;');
  assert.notEqual(extractContractSurface(repoDir, [file]).hash, surface.hash);
});

test('basic Python, Go and Rust resolution ignores commented and quoted imports', t => {
  const { repoDir } = fixture(t, {
    'pkg/main.py': '# import ghost\n"""import ghost"""\nfrom . import util\nimport pkg.types',
    'pkg/util.py': '', 'pkg/types.py': '', 'ghost.py': '',
    'go.mod': 'module example.org/demo',
    'main.go': 'package main\nimport (\n "fmt"\n x "example.org/demo/sub"\n)\n// import "ghost"',
    'sub/x.go': '', 'sub/x_test.go': '', 'ghost/ghost.go': '',
    'src/lib.rs': '/* /* nested */ use crate::ghost; */ mod data; use crate::util::run;',
    'src/data.rs': '', 'src/util/mod.rs': '', 'src/ghost.rs': '',
  });
  const { nodes } = scanModuleGraph(repoDir);
  assert.deepEqual(nodes.get('pkg/main.py').imports, ['pkg/types.py', 'pkg/util.py']);
  assert.deepEqual(nodes.get('main.go').imports, ['sub/x.go']);
  assert.deepEqual(nodes.get('src/lib.rs').imports, ['src/data.rs', 'src/util/mod.rs']);
});

test('layer violations identify the edge, both levels and an actionable one-line fix', t => {
  const { repoDir } = fixture(t, {
    'src/graph.mjs': "import './train.mjs'; import './schema.mjs';",
    'src/train.mjs': '', 'src/schema.mjs': '',
  });
  const graph = scanModuleGraph(repoDir);
  const { ok, violations } = checkLayerViolations(graph);
  assert.equal(ok, false);
  assert.equal(violations.length, 1);
  const [{ fixHint, ...edge }] = violations;
  assert.deepEqual(edge, { from: 'src/graph.mjs', to: 'src/train.mjs', fromLayer: 1, toLayer: 3 });
  assert.match(fixHint, /^Remove .*train\.mjs.*graph\.mjs.*inject.*$/);
  assert.equal(checkLayerViolations(graph, { 'src/train.mjs': 0 }).ok, true);
});

test('failure matrix clusters six symptoms, moots a green claim and cancels three siblings once', async t => {
  const { store, repoDir, baseSha, change } = fixture(t);
  const candidateSha = change('primary').headCommit;
  for (const id of ['a', 'b', 'green']) store.putProbe({ id, command: 'test ' + id, pure: id !== 'a' });
  const claims = ['a', 'a', 'a', 'b', 'b', 'b', 'green'].map((probe, index) =>
    store.putClaim({ id: 'c' + index, state: index === 1 ? 'ARMED' : 'OPEN', scope: ['shared'],
      requiredProbeIds: [probe, 'green'] }));
  store.putClaim({ id: 'empty' });
  store.putClaim({ id: 'busy', state: 'RACING', requiredProbeIds: ['green'] });
  const calls = [];
  async function evaluateProbeFn({ commitSha, probe }) {
    calls.push([commitSha, probe.id]);
    const passed = probe.id === 'green' || (commitSha === candidateSha && probe.id === 'a');
    const receipt = store.mintAndStoreReceipt({ probeId: probe.id, commitSha, evidenceKey: probe.id + calls.length,
      exitCode: passed ? 0 : 1, stderrPreview: 'Error: broken\n at fn (/tmp/run-' + calls.length + '/shared:7:' + calls.length + ')' });
    return { receipt, cacheHit: false };
  }
  const result = await buildFailureMatrix({ store, repoDir, baseSha, claims: claims.reverse(), evaluateProbeFn });
  assert.deepEqual(result.alreadySatisfiedClaimIds, ['c6']);
  assert.equal(store.getClaim('c6').state, 'MOOT');
  assert.equal(result.matrix.c1.a.passed, false);
  assert.equal(result.matrix.c1.green.passed, true);
  assert.equal(result.matrix.c1.a.signature, result.matrix.c2.a.signature);
  assert.equal(result.clusters.length, 2);
  for (const cluster of result.clusters) {
    assert.equal(cluster.claimIds.length, 3);
    assert.equal(cluster.representativeClaimId, cluster.claimIds[0]);
    for (const id of cluster.claimIds) assert.equal(store.getClaim(id).rootCauseCluster, cluster.clusterId);
  }
  assert.equal(calls.filter(([, id]) => id === 'green').length, 1);
  const sweep = () => sweepCollateralFixes({ store, repoDir, candidateSha, primaryClaimId: 'claim-primary',
    changeId: 'primary', evaluateProbeFn });
  assert.deepEqual(await sweep(), { satisfiedClaimIds: ['c0', 'c1', 'c2'], canceledCount: 3, estimatedTokensSaved: 45000 });
  assert.equal((await sweep()).canceledCount, 0);
  assert.equal(store.statusSnapshot().duplicateWorkSavedCount, 3);
  assert.equal(store.statusSnapshot().estimatedTokensSaved, 45000);
  assert.equal(store.getClaim('c1').state, 'PROVEN');
  assert.equal(store.getClaim('c3').state, 'OPEN');
  assert.equal(store.getClaim('empty').state, 'OPEN');
  assert.equal(store.getClaim('busy').state, 'RACING');
});

test('OCC checks only the latest contract value and deduplicates logical keys', () => {
  const trunkChanges = [
    { writes: ['x', 'y'], contractHashes: { api: 'old', db: 'v2' } },
    { writes: ['x'], contractHashes: { api: 'new' } },
  ];
  const candidateChange = { reads: ['x', 'x'], writes: ['y'], contractHashes: { api: 'new', db: 'v1', other: 'ok' } };
  assert.deepEqual(checkOccCompatibility({ trunkChanges, candidateChange }), {
    fastPath: false, readConflicts: ['x'], writeConflicts: ['y'], contractConflicts: ['db'],
  });
});

test('candidate CAS uses a clean pick, targeted verification, and refuses logical and Git conflicts', async t => {
  const { store, repoDir, git, write, baseSha, change } = fixture(t);
  const first = change('first', { shared: 'first' });
  const second = change('second');
  const reader = { ...change('reader'), reads: ['shared'] };
  const incompatible = { ...change('incompatible'), contractHashes: { api: 'old' } };
  const writer = change('writer', { shared: 'collision' });
  write('shared', 'dirty checkout');
  git('add', 'shared');
  write('local', 'untracked');
  const status = git('status', '--porcelain');
  const admit = (change, trunkChanges = [], verifyRebasedFn = assert.fail) =>
    admitToCandidateTrain({ store, repoDir, change, trunkChanges, verifyRebasedFn });
  const initial = await admit(first);
  assert.equal(initial.admitted, true);
  assert.equal(initial.zeroRetest, true);
  const fast = await admit(second, [first]);
  assert.equal(fast.zeroRetest, true);
  assert.equal(git('show', fast.newCandidateHead + ':shared'), 'first');
  assert.equal(git('show', fast.newCandidateHead + ':second'), 'second');
  let verified;
  const slow = await admit(reader, [first, second], async ({ commitSha, change, conflicts }) => {
    assert.equal(change, reader);
    assert.deepEqual(conflicts, ['shared']);
    assert.equal(git('show', commitSha + ':reader'), 'reader');
    verified = commitSha;
    return true;
  });
  assert.deepEqual(slow, { admitted: true, newCandidateHead: verified, zeroRetest: false });
  const refused = await admit(incompatible, [{ contractHashes: { api: 'new' } }], async ({ conflicts }) => {
    assert.deepEqual(conflicts, ['api']);
    return false;
  });
  assert.equal(refused.admitted, false);
  const blocked = { admitted: false, newCandidateHead: null, zeroRetest: false, reason: 'write-conflict' };
  assert.deepEqual(await admit(writer, [first]), blocked);
  assert.deepEqual(await admit(writer), blocked);
  assert.deepEqual(store.getFrontier(), { candidateHead: verified, verifiedHead: null });
  assert.equal(git('rev-parse', 'HEAD'), baseSha);
  assert.equal(git('status', '--porcelain'), status);
  assert.equal(git('show', ':shared'), 'dirty checkout');
});

test('concurrent admission cannot overwrite a newer candidate frontier', async t => {
  const { store, repoDir, change, baseSha } = fixture(t);
  const next = { ...change('next'), reads: ['x'] };
  await assert.rejects(admitToCandidateTrain({ store, repoDir, change: next, trunkChanges: [{ writes: ['x'] }],
    verifyRebasedFn: async () => {
      store.setCandidateHead(baseSha, null);
      return true;
    },
  }), /CAS mismatch/);
  assert.equal(store.getFrontier().candidateHead, baseSha);
});

test('ddmin isolates a culprit, an interaction, and a transitive prerequisite chain', async () => {
  const items = ['A', 'B', 'C', 'D', 'E'];
  assert.deepEqual(await ddminFaults(items, async s => !s.includes('C')), ['C']);
  assert.deepEqual(await ddminFaults(items, async s => !(s.includes('A') && s.includes('E'))), ['A', 'E']);
  assert.deepEqual(await ddminFaults(items, async () => true), []);
  const result = await ddminFaults(items, async s => {
    if (s.includes('D')) assert.ok(s.includes('B'));
    if (s.includes('B')) assert.ok(s.includes('A'));
    return !s.includes('D');
  }, new Map([['D', ['B']], ['B', ['A']]]));
  assert.deepEqual(result, ['A', 'B', 'D']);
});

test('verified train isolates an A+B semantic interaction and promotes the exact green C+D tree', async t => {
  const { store, repoDir, change, git, baseSha } = fixture(t);
  const pendingChanges = [
    change('A', { min: '7' }), change('C'), change('B', { max: '4' }, 0), change('D'),
  ];
  store.setVerifiedHead(baseSha, null);
  const green = new Map();
  const batchVerifierFn = async (batch, sha) => {
    const names = git('ls-tree', '--name-only', sha).split('\n');
    const min = names.includes('min') ? Number(git('show', sha + ':min')) : 0;
    const max = names.includes('max') ? Number(git('show', sha + ':max')) : 10;
    if (min > max) return false;
    green.set(batch.map(c => c.id).join(''), sha);
    return true;
  };
  const result = await advanceVerifiedTrain({ store, repoDir, pendingChanges, batchVerifierFn });
  assert.deepEqual(result.conflicts, [{ changeIds: ['A', 'B'], reason: 'verification-failed' }]);
  assert.deepEqual(result.promotedIds, ['C', 'D']);
  assert.deepEqual(result.quarantinedIds, ['B']);
  assert.ok(green.has('A') && green.has('B') && green.has('CD'));
  assert.equal(result.advancedTo, green.get('CD'));
  assert.equal(store.getFrontier().verifiedHead, result.advancedTo);
  assert.equal(git('ls-tree', '--name-only', result.advancedTo), 'C\nD\nshared');
  assert.equal(store.getClaim('claim-A').state, 'REPAIR');
  assert.equal(store.getClaim('claim-A').repairBudgetRemaining, 0);
  assert.equal(store.getClaim('claim-B').state, 'QUARANTINE');
  for (const id of ['C', 'D']) assert.equal(store.getClaim('claim-' + id).state, 'LANDED');
  assert.equal(git('rev-parse', 'HEAD'), baseSha);
  assert.equal(git('status', '--porcelain'), '');
});

test('verified train handles multiple failures, empty survivors and a later green batch', async t => {
  const { store, repoDir, change, baseSha } = fixture(t);
  const pendingChanges = [change('x'), change('y')];
  store.setVerifiedHead(baseSha, null);
  const result = await advanceVerifiedTrain({ store, repoDir, pendingChanges, batchVerifierFn: async () => false });
  assert.equal(result.advancedTo, null);
  assert.equal(result.conflicts.length, 2);
  assert.equal(store.getFrontier().verifiedHead, baseSha);
  const healthy = change('healthy');
  const green = await advanceVerifiedTrain({ store, repoDir, pendingChanges: [healthy], batchVerifierFn: async () => true });
  assert.equal(green.advancedTo, healthy.headCommit);
  assert.equal(store.getFrontier().verifiedHead, green.advancedTo);
});

test('a probe added during evaluation prevents stale MOOT and PROVEN transitions', async t => {
  const { store, repoDir, baseSha } = fixture(t);
  for (const id of ['one', 'two']) store.putProbe({ id, command: id });
  const claim = store.putClaim({ id: 'changing', requiredProbeIds: ['one'] });
  const evaluateProbeFn = async () => {
    store.putClaim({ ...claim, requiredProbeIds: ['one', 'two'] });
    return { receipt: { passed: true }, cacheHit: false };
  };
  await assert.rejects(buildFailureMatrix({ store, repoDir, baseSha, claims: [claim], evaluateProbeFn }),
    /Claim changed/);
  assert.equal(store.getClaim(claim.id).state, 'OPEN');
  store.putClaim(claim);
  const result = await sweepCollateralFixes({
    store, repoDir, candidateSha: baseSha, primaryClaimId: 'primary', changeId: 'change', evaluateProbeFn,
  });
  assert.equal(result.canceledCount, 0);
  assert.equal(store.statusSnapshot().duplicateWorkSavedCount, 0);
  assert.equal(store.getClaim(claim.id).state, 'OPEN');
});

test('a ratchet probe is held to its bound by the number its last stdout line prints', async t => {
  const { store, repoDir, git } = fixture(t, { 'count.txt': 'lines\n5\n\n', 'word.txt': 'many\n' });
  const head = git('rev-parse', 'HEAD');
  assert.deepEqual(normalizeProbe({ id: 'P', command: 'x', ratchet: true }).ratchet, { direction: 'down', target: null });
  assert.equal(normalizeProbe({ id: 'P', command: 'x' }).ratchet, null);
  const keyOf = ratchet => computeEvidenceKey({ probeId: 'P', command: 'x', inputClosureHash: 'h', ratchet });
  assert.notEqual(keyOf({ direction: 'down', target: null }), keyOf(null));
  const run = (probe, extra = {}) => evaluateProbe({ store, repoDir, commitSha: head, probe: { id: 'P-COUNT', command: 'cat count.txt', ...probe }, ...extra })
    .then(r => r.receipt);
  const within = await run({ ratchet: true }, { ratchetBound: 7 });
  assert.deepEqual([within.verdict, within.passed, within.ratchetValue], ['PASS', true, 5]);
  const above = await run({ ratchet: true }, { ratchetBound: 4 });
  assert.deepEqual([above.verdict, above.passed, above.ratchetValue], ['FAIL', false, 5]);
  const up = await run({ ratchet: { direction: 'up' } }, { ratchetBound: 6 });
  assert.deepEqual([up.verdict, up.ratchetValue], ['FAIL', 5]);
  const unbounded = await run({ ratchet: true }, { ratchetBound: null });
  assert.deepEqual([unbounded.verdict, unbounded.ratchetValue], ['PASS', 5]);
  const words = await run({ id: 'P-WORD', command: 'cat word.txt', ratchet: true });
  assert.deepEqual([words.verdict, words.passed, words.ratchetValue], ['FAIL', false, null]);
  // Without an explicit bound the store's watermark holds the probe.
  const watermarked = { ...store, getProbeWatermark: id => (id === 'P-COUNT' ? 3 : null) };
  const held = await evaluateProbe({ store: watermarked, repoDir, commitSha: head, probe: { id: 'P-COUNT', command: 'cat count.txt', ratchet: true } });
  assert.deepEqual([held.receipt.verdict, held.receipt.ratchetValue], ['FAIL', 5]);
  const plain = await run({ id: 'P-PLAIN', command: 'cat word.txt' });
  assert.deepEqual([plain.verdict, plain.ratchetValue], ['PASS', null]);
});

test('a challenge that BLOCKs binds its probe to the claim it blocked', async t => {
  const { store, repoDir, baseSha } = fixture(t);
  store.putClaim({ id: 'C-BIND', requiredProbeIds: [] });
  const verdict = await adjudicateChallenge({
    store, repoDir, candidateSha: baseSha,
    challenge: { id: 'ch-1', claimId: 'C-BIND', probe: { id: 'P-RED', command: 'test -f missing.txt' } },
  });
  assert.equal(verdict.disposition, 'BLOCK');
  assert.deepEqual(store.getClaim('C-BIND').requiredProbeIds, [verdict.probeId]);
  const note = await adjudicateChallenge({
    store, repoDir, candidateSha: baseSha,
    challenge: { id: 'ch-2', claimId: 'C-BIND', probe: { id: 'P-GREEN', command: 'test -f shared' } },
  });
  assert.equal(note.disposition, 'NOTE');
  assert.deepEqual(store.getClaim('C-BIND').requiredProbeIds, ['P-RED']);
});

test('a structured commit message names the claim and what it changed, deleted and retired', t => {
  const { repoDir, git, baseSha } = fixture(t);
  const claim = { id: 'C-1', title: '  Drop the\nlegacy  path ', retire: ['old.mjs'] };
  const message = formatClaimCommitMessage({ claim, writes: ['a', 'b'], deleted: ['old.mjs'], testAdded: 3, srcAdded: 1, srcDeleted: 9 });
  assert.equal(message, 'Drop the legacy path [C-1]\n\nChanged: 2 file(s) (a, b)\nDeleted: old.mjs\nRetired: old.mjs\n'
    + 'Tests: +3/-0 lines | Src: +1/-9 lines');
  assert.equal(formatClaimCommitMessage({ claim: { id: 'X' }, writes: ['1', '2', '3', '4', '5', '6', '7'] }).split('\n')[2],
    'Changed: 7 file(s) (1, 2, 3, 4, 5, 6)');
  assert.match(formatClaimCommitMessage({ claim: null }), /^claim change \[change\]\n\nChanged: 0 file\(s\) \(\)\nDeleted: none\nRetired: none/);
  fs.writeFileSync(path.join(repoDir, 'f'), '1');
  git('add', '.');
  git('commit', '-qm', 'wip: halfway');
  const wip = validateCommitShape(repoDir, baseSha, 'HEAD');
  assert.deepEqual([wip.ok, wip.commitCount], [false, 1]);
  assert.match(wip.reason, /procedural/);
  fs.writeFileSync(path.join(repoDir, 'f'), '2');
  git('add', '.');
  git('commit', '-qm', message);
  assert.deepEqual([validateCommitShape(repoDir, baseSha, 'HEAD').ok, validateCommitShape(repoDir, baseSha, 'HEAD').commitCount], [false, 2]);
  assert.equal(validateCommitShape(repoDir, 'HEAD~1', 'HEAD').ok, true);
  git('commit', '-q', '--allow-empty', '-m', 'Tidy up [C-2]\n\nno details');
  assert.match(validateCommitShape(repoDir, 'HEAD~1', 'HEAD').reason, /Changed:\/Deleted:/);
});

test('extractDiff squashes a builder wip commit and dirty edits into one kernel commit', t => {
  const { repoDir, git } = fixture(t, { 'src/keep.mjs': 'a\n', 'src/old.mjs': 'x\ny\n', 'test/t.test.mjs': 'one\n' });
  const base = git('rev-parse', 'HEAD');
  const pool = createWorktreePool(repoDir, path.join(repoDir, '..', 'wt'));
  const wt = pool.acquire('slot', base);
  t.after(() => pool.release(wt));
  const wtGit = (...args) => execFileSync('git', args, { cwd: wt.wtDir, encoding: 'utf8', stdio: 'pipe' }).trim();
  fs.writeFileSync(path.join(wt.wtDir, 'src/keep.mjs'), 'a\nb\n');
  fs.rmSync(path.join(wt.wtDir, 'src/old.mjs'));
  wtGit('add', '-A');
  wtGit('-c', 'user.name=Builder', '-c', 'user.email=b@x', 'commit', '-qm', 'wip');
  fs.writeFileSync(path.join(wt.wtDir, 'test/t.test.mjs'), 'two\nthree\n');
  const diff = pool.extractDiff(wt, { claim: { id: 'C-SQ', title: 'Squash builder commits', retire: ['src/old.mjs'] } });
  assert.equal(diff.changed, true);
  assert.deepEqual(diff.writes, ['src/keep.mjs', 'src/old.mjs', 'test/t.test.mjs']);
  assert.equal(wtGit('rev-list', '--count', `${base}..${diff.headCommit}`), '1');
  assert.equal(wtGit('log', '-1', '--format=%an <%ae>', diff.headCommit), 'Self-Loop Kernel <self-loop@local>');
  assert.equal(wtGit('log', '-1', '--format=%B', diff.headCommit), 'Squash builder commits [C-SQ]\n\n'
    + 'Changed: 3 file(s) (src/keep.mjs, src/old.mjs, test/t.test.mjs)\nDeleted: src/old.mjs\nRetired: src/old.mjs\n'
    + 'Tests: +2/-1 lines | Src: +1/-2 lines');
  assert.equal(validateCommitShape(wt.wtDir, base, diff.headCommit).ok, true);
  // A procedural label still yields a structured commit; a reverted builder commit is no change at all.
  const again = pool.acquire('slot2', base);
  t.after(() => pool.release(again));
  fs.writeFileSync(path.join(again.wtDir, 'src/keep.mjs'), 'z\n');
  const labelled = pool.extractDiff(again, 'warp(C-LBL): direct');
  assert.equal(validateCommitShape(again.wtDir, base, labelled.headCommit).ok, true);
  assert.match(execFileSync('git', ['log', '-1', '--format=%s', labelled.headCommit], { cwd: again.wtDir, encoding: 'utf8' }), /\[C-LBL\]/);
  const reverted = pool.acquire('slot3', base);
  t.after(() => pool.release(reverted));
  const revGit = (...args) => execFileSync('git', ['-c', 'user.name=B', '-c', 'user.email=b@x', ...args], { cwd: reverted.wtDir, stdio: 'pipe' });
  fs.writeFileSync(path.join(reverted.wtDir, 'src/keep.mjs'), 'q\n');
  revGit('commit', '-qam', 'wip');
  revGit('revert', '--no-edit', 'HEAD');
  assert.deepEqual([pool.extractDiff(reverted).changed, pool.extractDiff(reverted).headCommit], [false, base]);
});

test('BFS model check · exhaustive direct-code state exploration proves sham 2-strike safety, post-sham re-audit probation, and retire deadlock freedom', async t => {
  const { repoDir, git, baseSha: S0 } = fixture(t, { 'a.js': 'export const a = 0;\n', 'b.js': 'export const b = 0;\n' });
  const commit = (file, body, parent = S0) => {
    git('checkout', '-q', '--detach', parent);
    fs.writeFileSync(path.join(repoDir, file), body);
    git('add', file);
    git('commit', '-qm', file);
    return { sha: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}') };
  };
  const SA1 = commit('a.js', 'export const a = 1;\n', S0);
  const SA2 = commit('a.js', 'export const a = 2;\n', SA1.sha);
  const SA = [SA1, SA2, commit('a.js', 'export const a = 3;\n', SA2.sha)];
  const SB = commit('b.js', 'export const b = 1;\n', S0);
  git('checkout', '-q', '--detach', S0);

  const memStore = (snap = null) => {
    const d = snap ? structuredClone(snap) : {
      frontier: { verifiedHead: S0, candidateHead: S0 },
      probes: { 'P-A': { id: 'P-A', surface: 'cli', command: 'true', holdout: false }, 'P-B': { id: 'P-B', surface: 'cli', command: 'true', holdout: false } },
      claims: { A: { id: 'A', state: 'ARMED', repairBudgetRemaining: 1, requiredProbeIds: ['P-A'], goalDecisionIds: [] }, B: { id: 'B', state: 'ARMED', repairBudgetRemaining: 1, requiredProbeIds: ['P-B'], goalDecisionIds: [] } },
      changes: [], admissions: [], challenges: [],
    };
    return {
      data: d, getFrontier: () => ({ ...d.frontier }), setCandidateHead: (sha) => (d.frontier.candidateHead = sha),
      getProbe: (id) => d.probes[id] ?? null, getDecision: () => null, getClaim: (id) => (d.claims[id] ? { ...d.claims[id] } : null),
      transitionClaim: (id, state, patch = {}) => Object.assign(d.claims[id], patch, { state }),
      retireClaimsAndProbes: ({ claimIds = [] }) => claimIds.forEach((id) => { if (d.claims[id]) d.claims[id].state = 'RETIRED'; }),
      putChange: (ch) => (d.changes.push(ch), ch), getChange: (id) => d.changes.find((c) => c.id === id) ?? null,
      listChangesForClaim: (id) => d.changes.filter((c) => c.claimId === id),
      recordAdmission: (row) => d.admissions.push(row), listAdmissions: () => [...d.admissions],
      listChallenges: (id) => d.challenges.filter((c) => c.claimId === id), appendEvent: () => {},
      putChallenge: (ch, disposition) => {
        const rec = { ...ch, disposition }, i = d.challenges.findIndex((x) => x.id === ch.id);
        if (i >= 0) d.challenges[i] = rec; else d.challenges.push(rec);
        return rec;
      },
    };
  };
  const admit = (s, id, c, file, idx) => {
    const ch = s.putChange({ id: `ch-${id}-${idx}`, claimId: id, baseCommit: S0, headCommit: c.sha, writes: [file], vendor: 'alpha' });
    s.recordAdmission({ changeId: ch.id, claimId: id, baseSha: S0, parentSha: s.getFrontier().candidateHead, integratedSha: c.sha, treeSha: c.tree });
    s.setCandidateHead(c.sha);
    s.transitionClaim(id, 'PROVEN');
    return true;
  };
  async function step(s, act) {
    const a = s.getClaim('A'), aCh = s.listChangesForClaim('A'), n = aCh.length, curA = aCh.at(-1)?.headCommit ?? null;
    const curChals = s.listChallenges('A').filter((c) => c.candidateSha === curA);
    if (act === 'admit_A') return n < 3 && ['ARMED', 'REPAIR'].includes(a.state) && admit(s, 'A', SA[n], 'a.js', n + 1);
    if (act === 'admit_B') return !s.listChangesForClaim('B').length && s.getClaim('B').state === 'ARMED' && admit(s, 'B', SB, 'b.js', 1);
    if (act.startsWith('sham_')) {
      const v = act.split('_')[1];
      if (!curA || curChals.some((c) => c.proberVendor === v) || ['LANDED', 'RETIRED', ...(v === 'alpha' ? [] : ['CONTESTED'])].includes(a.state)) return false;
      if ((v === 'alpha' && n !== 1) || (v === 'gamma' && (n !== 1 || !curChals.some((c) => c.proberVendor === 'beta' && c.pillar)))) return false;
      const res = await adjudicateChallenge({ store: s, repoDir, candidateSha: curA, baseSha: S0,
        challenge: { id: `${v}-${n}`, claimId: 'A', proberVendor: v, pillar: 'sham-verification', evidence: 'probe:P-A sham' } });
      if (v === 'alpha') { assert.equal(res.disposition, 'NOTE'); return true; }
      const hits = new Set(s.listChallenges('A').filter((c) => c.pillar === 'sham-verification' && c.disposition !== 'NOTE').map((c) => c.candidateSha)).size;
      assert.equal(res.disposition, hits < 3 ? 'BLOCK' : 'CONTESTED');
      assert.equal(hits < 3 ? res.strike : res.escalatedToHost, hits < 3 ? hits : true);
      return true;
    }
    if (act === 'clean_beta') {
      if (!curA || a.state !== 'PROVEN' || curChals.some((c) => c.proberVendor === 'beta')) return false;
      const res = await adjudicateChallenge({ store: s, repoDir, candidateSha: curA, baseSha: S0,
        challenge: { id: `ok-${n}`, claimId: 'A', proberVendor: 'beta', notes: 'FOUR-PILLARS-CLEAN' } });
      return res.disposition === 'NOTE';
    }
    if (act === 'contest_A' && !['LANDED', 'RETIRED', 'CONTESTED'].includes(a.state)) return (s.transitionClaim('A', 'CONTESTED'), true);
    if (act === 'retire_A' && a.state !== 'RETIRED') return (s.retireClaimsAndProbes({ claimIds: ['A'] }), true);
    return false;
  }
  const keyOf = (s) => [s.getClaim('A').state, s.getClaim('B').state, s.listAdmissions().map((r) => r.changeId).join(','),
    s.listChallenges('A').map((c) => `${c.candidateSha.slice(0, 6)}:${c.pillar ?? '-'}:${c.disposition}:${c.proberVendor}`).sort().join('|')].join(';');
  function checkInv(s, trace, partFn = partitionContestedChanges) {
    const part = partFn(s, s.listAdmissions().map((r) => s.getChange(r.changeId)), { requireReview: false });
    const blocked = part.contestedChanges.length > 0 || part.unresolvedChallenges.length > 0 || part.unreviewedChanges.length > 0;
    const a = s.getClaim('A'), chals = s.listChallenges('A'), latestA = part.eligibleChanges.findLast((c) => c.claimId === 'A');
    if (!blocked && latestA) {
      if (['RETIRED', 'QUARANTINE', 'CONTESTED', 'REPAIR'].includes(a.state)) throw new Error(`INV-NO-TAINTED-PROMOTE: ${trace}`);
      if (chals.some((c) => c.candidateSha === latestA.headCommit && c.disposition !== 'NOTE')) throw new Error(`INV-UNRESOLVED: ${trace}`);
      if (chals.some((c) => c.pillar === 'sham-verification' && c.disposition !== 'NOTE')
          && !chals.some((c) => c.candidateSha === latestA.headCommit && c.disposition === 'NOTE' && !c.pillar && !c.evidence && c.proberVendor !== 'alpha')) {
        throw new Error(`INV-NO-SHAM-BYPASS: ${trace}`);
      }
    }
    if (a.state === 'RETIRED' && blocked) throw new Error(`INV-RETIRE-DEADLOCK-FREE: ${trace}`);
  }

  const ACTIONS = ['admit_A', 'admit_B', 'sham_alpha', 'sham_beta', 'sham_gamma', 'clean_beta', 'contest_A', 'retire_A'];
  const root = memStore(), visited = new Map([[keyOf(root), { snap: root.data, trace: [] }]]), queue = [keyOf(root)];
  while (queue.length) {
    assert.ok(visited.size <= 1500);
    const cur = visited.get(queue.shift());
    checkInv(memStore(cur.snap), cur.trace);
    for (const act of ACTIONS) {
      const next = memStore(cur.snap);
      if (!(await step(next, act))) continue;
      const k = keyOf(next);
      if (!visited.has(k)) { visited.set(k, { snap: next.data, trace: [...cur.trace, act] }); queue.push(k); }
    }
  }
  assert.ok(visited.size >= 100);
  const catches = (tag, fn) => [...visited.values()].find(({ snap, trace }) => {
    try { checkInv(memStore(snap), trace, fn); return false; } catch (e) { return e.message.includes(tag); }
  })?.trace;
  assert.ok((catches('INV-NO-SHAM-BYPASS', (s, p) => ({ ...partitionContestedChanges(s, p), unreviewedChanges: [] }))?.length ?? 99) <= 4);
  assert.ok((catches('INV-RETIRE-DEADLOCK-FREE', (s, p) => { const r = partitionContestedChanges(s, p); return { ...r, contestedChanges: r.isolatedChanges }; })?.length ?? 99) <= 3);

  const rs = openStore(path.join(repoDir, '.warp-mc'));
  t.after(() => rs.close());
  rs.setVerifiedHead(S0, null); rs.setCandidateHead(S0, null);
  rs.putProbe({ id: 'P-A', surface: 'cli', command: 'true' });
  rs.putClaim({ id: 'A', title: 'Claim A', state: 'PROVEN', scope: ['a.js'], requiredProbeIds: ['P-A'] });
  const c1 = rs.putChange({ id: 'ch-1', claimId: 'A', baseCommit: S0, headCommit: SA[0].sha, writes: ['a.js'], vendor: 'alpha' });
  const c2 = rs.putChange({ id: 'ch-2', claimId: 'A', baseCommit: SA[0].sha, headCommit: SA[1].sha, writes: ['a.js'], vendor: 'alpha' });
  rs.recordAdmission({ changeId: c1.id, claimId: 'A', baseSha: S0, parentSha: S0, integratedSha: SA[0].sha, treeSha: SA[0].tree });
  rs.recordAdmission({ changeId: c2.id, claimId: 'A', baseSha: SA[0].sha, parentSha: SA[0].sha, integratedSha: SA[1].sha, treeSha: SA[1].tree });
  rs.setCandidateHead(SA[1].sha, S0);
  await adjudicateChallenge({ store: rs, repoDir, candidateSha: SA[0].sha, baseSha: S0, challenge: { id: 's1', claimId: 'A', proberVendor: 'beta', pillar: 'sham-verification', evidence: 'probe:P-A sham' } });
  rs.transitionClaim('A', 'PROVEN');
  const blocked = await advanceVerifiedTrain({ store: rs, repoDir, pendingChanges: [c1, c2], syncCandidate: true, batchVerifierFn: async () => true });
  assert.deepEqual([blocked.advancedTo, blocked.conflicts[0].reason], [null, 'missing-independent-review']);
  await adjudicateChallenge({ store: rs, repoDir, candidateSha: SA[1].sha, baseSha: S0, challenge: { id: 'ok2', claimId: 'A', proberVendor: 'beta', notes: 'FOUR-PILLARS-CLEAN' } });
  assert.equal((await advanceVerifiedTrain({ store: rs, repoDir, pendingChanges: [c1, c2], syncCandidate: true, batchVerifierFn: async () => true })).advancedTo, SA[1].sha);
});
