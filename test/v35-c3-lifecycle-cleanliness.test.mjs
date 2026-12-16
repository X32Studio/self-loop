import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { cleanGitEnv } from '../src/schema.mjs';
import { openStore } from '../src/store.mjs';
import { verifyConsolidationDominance } from '../src/strength.mjs';
import { scanStructuralCleanliness, measureCleanliness, planConsolidation } from '../src/debt.mjs';
import { createAgentRunner, createWorktreePool } from '../src/runners.mjs';
import { evaluateClaimProbes } from '../src/probe.mjs';
import { runKernelTick } from '../src/scheduler.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-lifecycle-'));
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(repoDir);
  const store = openStore(path.join(root, 'state'));
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync('git', args, {
    cwd: repoDir, env: cleanGitEnv(), encoding: 'utf8', stdio: 'pipe',
  }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Lifecycle');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  function write(files) {
    for (const [file, body] of Object.entries(files)) {
      const target = path.join(repoDir, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (body === null) fs.unlinkSync(target);
      else fs.writeFileSync(target, body);
    }
  }
  function commit(files) {
    write(files);
    git('add', '--', ...Object.keys(files));
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  }
  return { root, repoDir, store, git, write, commit };
}

test('rent streaks spare live obligations, unique kills, catches and soak probes, then a late red reactivates atomically', t => {
  const { store } = fixture(t);
  assert.equal(store.getProbeRent('idle'), null);
  for (const id of ['idle', 'bound', 'unique', 'catch', 'soak', 'young']) {
    store.putProbe({ id, command: 'true', tier: id === 'soak' ? 'soak' : undefined });
    store.recordProbeRent({ probeId: id, durationMs: 3.6, caught: id === 'catch', uniqueKills: id === 'unique' ? 1 : 0 });
    for (let i = 0; i < (id === 'young' ? 4 : 5); i++) {
      store.recordProbeRent({ probeId: id, promotedGreen: true });
    }
  }
  store.putDecision({ id: 'keep', text: 'Preserve bound', probeIds: ['bound'] });
  store.putDecision({ id: 'old', text: 'Old obligation', status: 'superseded', probeIds: ['idle'] });
  assert.equal(store.listProbeRents().length, 6);
  assert.equal(store.getProbeRent('unique').unique_kills, 1);
  assert.equal(store.getProbeRent('idle').consecutive_green_promotes, 5);
  assert.deepEqual(store.demoteZeroRentProbes({ dryRun: true }), { candidates: ['idle'], demotedProbeIds: [] });
  assert.equal(store.getProbe('idle').tier, 'active');
  assert.equal(store.putProbe({ id: 'soak', command: 'true', tier: null }).tier, 'soak');
  assert.deepEqual(store.demoteZeroRentProbes(), { candidates: ['idle'], demotedProbeIds: ['idle'] });
  assert.equal(store.getProbe('idle').tier, 'demoted');
  assert.equal(store.putProbe({ id: 'idle', command: 'true' }).tier, 'demoted');
  assert.deepEqual(store.demoteZeroRentProbes().demotedProbeIds, []);
  assert.equal(fs.readFileSync(store.eventsPath, 'utf8').match(/probe\.demoted/g).length, 1);
  const lateRed = () => store.recordProbeRent({ probeId: 'idle', durationMs: 5.2, caught: true });
  assert.throws(() => store.tx(() => { lateRed(); throw new Error('rollback'); }), /rollback/);
  assert.equal(store.getProbe('idle').tier, 'demoted');
  assert.equal(store.getProbeRent('idle').catches, 0);
  lateRed();
  const rent = store.getProbeRent('idle');
  assert.equal(store.getProbe('idle').tier, 'active');
  assert.deepEqual([rent.runs, rent.total_ms, rent.catches, rent.consecutive_green_promotes], [2, 9, 1, 0]);
  assert.ok(rent.last_red_at && rent.updated_at);
});

const good = 'export const left = true;\nexport const right = false;\n';
const mergedTest = "import { left, right } from '../src/flags.mjs';\nif (!left || right) process.exit(1);\n";
const mergedProbe = { id: 'merged', command: 'node test/merged.mjs' };

test('consolidation compares the same mutant IDs even after deleting both original scripts', async t => {
  const { repoDir, commit, write } = fixture(t);
  const baseSha = commit({ 'src/flags.mjs': good, 'test/a.mjs': mergedTest, 'test/b.mjs': mergedTest });
  const commitSha = commit({ 'test/a.mjs': null, 'test/b.mjs': null, 'test/merged.mjs': mergedTest });
  write({ 'src/flags.mjs': 'dirty checkout' });
  const opts = { repoDir, baseSha, commitSha, beforeProbes: ['a', 'b'].map(id => ({ id, command: 'node test/' + id + '.mjs' })) };
  const result = await verifyConsolidationDominance({ ...opts, afterProbes: [mergedProbe] });
  assert.ok(result.ok && result.dominated);
  assert.equal(result.totalMutants, 2);
  assert.equal(result.beforeKills.length, 2);
  assert.deepEqual(result.beforeKills, result.afterKills);
  assert.deepEqual(result.zeroRentProbeIds, []);
  const weak = await verifyConsolidationDominance({
    ...opts, afterProbes: [{ id: 'left', command: 'grep -q "left = true" src/flags.mjs' }],
  });
  assert.ok(!weak.ok && !weak.dominated);
  assert.equal(weak.lostKills.length, 1);
  assert.ok(!weak.afterKills.includes(weak.lostKills[0]));
  assert.deepEqual(weak.gainedKills, []);
});

test('test-only consolidation refuses hidden product and configuration edits', async t => {
  const { repoDir, commit } = fixture(t);
  const baseSha = commit({ 'src/flags.mjs': good });
  commit({ 'src/flags.mjs': good + '// edit', 'package.json': '{}', 'test/merged.mjs': mergedTest });
  const result = await verifyConsolidationDominance({ repoDir, baseSha });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'source-modified-in-test-consolidation');
  assert.deepEqual(result.modifiedSourceFiles, ['package.json', 'src/flags.mjs']);
  assert.deepEqual(result.beforeKills, []);
  assert.equal((await verifyConsolidationDominance({ repoDir, baseSha, allowSourceEdits: true, maxMutants: 0 })).ok, true);
});

test('replay distinguishes caught, missed and expired witnesses with the consolidated test on old trees', async t => {
  const { repoDir, commit } = fixture(t);
  const badSha = commit({ 'src/flags.mjs': good.replace('true', 'false') });
  const fixedParentSha = commit({ 'src/flags.mjs': good });
  commit({ 'test/merged.mjs': mergedTest });
  const result = await verifyConsolidationDominance({
    repoDir, maxMutants: 0, afterProbes: [mergedProbe],
    historicalWitnesses: [
      { id: 'regression', fixedParentSha, badSha },
      { id: 'no-coverage', badSha: fixedParentSha },
      { id: 'obsolete', fixedParentSha: badSha, badSha: fixedParentSha },
    ],
  });
  assert.equal(result.dominated, true);
  assert.equal(result.ok, false);
  assert.deepEqual(result.witnessResults.map(w => w.status), ['caught', 'missed', 'expired']);
});

test('structural scan, 4Q score and proposals are deterministic and never demote on read', t => {
  const { store, repoDir, write } = fixture(t);
  assert.equal(measureCleanliness({ repoDir }).cleanlinessScore, 1);
  assert.equal(planConsolidation({ repoDir }).needed, false);
  const block = ['one();', 'two();', 'three();', 'four();', 'five();', 'six();'];
  write({
    'src/a.mjs': ['// shortcut: revisit this', 'export const used = 1;', ...block, 'export const unused = 2;'].join('\n'),
    'src/b.mjs': ['import x from "./a.mjs";', '  one();', '// ignored', '', ...block.slice(1), 'export const kept = 1;'].join('\n'),
    'src/cli.mjs': 'export const cli = 1;\n',
    'src/index.mjs': 'export const index = 1;\n',
    'bin/tool': 'console.log(kept);',
    'test/nested/v35-example.mjs': 'console.log(used); // unused',
    'test/track_foo.mjs': '', 'test/r2-old.js': '', 'test/regular.mjs': '',
    'README.md': '`self-loop gone --flag` and `warp alive`',
    'SKILL.md': '`warp stale`',
  });
  const opts = { store, repoDir, knownCommands: new Set(['alive']) };
  const scan = scanStructuralCleanliness(repoDir, opts);
  assert.deepEqual(scanStructuralCleanliness(repoDir, opts), scan);
  assert.equal(scan.duplicateBlocks.length, 1);
  assert.deepEqual(scan.duplicateBlocks[0].locations, [{ file: 'src/a.mjs', startLine: 3 }, { file: 'src/b.mjs', startLine: 2 }]);
  assert.deepEqual(scan.deadExports, [{ file: 'src/a.mjs', symbol: 'unused' }]);
  assert.equal(scan.waveNamedTestFiles.length, 3);
  assert.deepEqual(scan.monoliths[0], { file: 'src/b.mjs', lines: 10 });
  assert.equal(scan.totalSrcLines, 21);
  assert.equal(scan.top3MonolithShare, 0.9524);
  assert.deepEqual(scan.deadDocCommands, [{ file: 'README.md', command: 'gone' }, { file: 'SKILL.md', command: 'stale' }]);
  store.putDecision({ id: 'goal', text: 'goal', denyWrites: ['src/b.mjs'] });
  store.putDecision({ id: 'unscoped', text: 'unscoped' });
  store.putClaim({ id: 'anchored', goalDecisionIds: ['goal'] });
  store.putClaim({ id: 'contract', contracts: ['surface'] });
  store.putClaim({ id: 'orphan' });
  store.putClaim({ id: 'old', state: 'RETIRED' });
  for (const tier of ['active', 'demoted', 'soak']) store.putProbe({ id: tier, tier, command: 'true' });
  store.recordProbeRent({ probeId: 'active', promotedGreen: true });
  const metrics = measureCleanliness(opts);
  assert.deepEqual(metrics, {
    anchoredClaims: 2, unanchoredClaims: 1, anchoredObligationRatio: 2 / 3, scopedDecisionRatio: 0.5,
    activeStandingProbes: 1, demotedProbes: 1, soakProbes: 1, zeroRentCandidateCount: 0,
    duplicateBlockCount: 1, deadExportCount: 1, waveNamedTestFileCount: 3, top3MonolithShare: 0.9524,
    deadDocCommandCount: 2, cleanlinessScore: 0.4917,
  });
  const plan = planConsolidation({ ...opts, minGreenPromotes: 1 });
  assert.ok(plan.needed);
  assert.equal(plan.cleanliness.zeroRentCandidateCount, 1);
  assert.ok(plan.proposals.some(p => p.kind === 'shortcuts'));
  assert.deepEqual(plan.proposals.find(p => p.kind === 'zero-rent-probes').targets, ['active']);
  assert.equal(store.getProbe('active').tier, 'active');
});

for (const carried of [false, true]) {
  test('scheduler checks the sibling seam before ' + (carried ? 'a fast-forward with pending admissions' : 'admitting a real merge'), async t => {
    const { root, repoDir, store, git, commit, write } = fixture(t);
    const base = commit({ 'provider.mjs': 'export const value = 1;\n' });
    write({ 'provider.mjs': 'export const dirty = true;\n' });
    for (const [id, command] of [['consumer', 'node consumer.mjs'], ['provider', 'grep -q "value = 2" provider.mjs']]) {
      const probe = store.putProbe({ id: 'p-' + id, command });
      store.putClaim({ id, scope: [id + '.mjs'], requiredProbeIds: [probe.id], risk: 0.1 });
    }
    const packs = [];
    const pairs = [];
    const observations = [];
    const runner = createAgentRunner({
      scriptedBuilder({ claim, wtDir }) {
        fs.writeFileSync(path.join(wtDir, claim.scope[0]), claim.id === 'consumer'
          ? "import { value } from './provider.mjs';\nif (value !== 1) process.exit(1);\n"
          : 'export const value = 2;\n');
      },
    });
    const workPool = createWorktreePool(repoDir, path.join(root, 'worktrees'));
    const hooks = {
      compileSeamMap(graph, focalFiles) {
        return { seams: [], lines: [focalFiles[0], ...graph.nodes.get('provider.mjs').exports] };
      },
      compileContextPack({ claim, options, baseSha }) {
        packs.push({ id: claim.id, options, baseSha });
        return { text: 'fixture' };
      },
      detectCrossChangeSeams(...args) {
        pairs.push(args);
        return { hasCrossSeam: true, seams: [{ symbol: 'value', direction: 'A->B', providerFile: 'provider.mjs', consumerFile: 'consumer.mjs' }] };
      },
      async evaluateClaimProbes(args) {
        const result = await evaluateClaimProbes(args);
        observations.push({ id: args.claim.id, sha: args.commitSha, passed: result.passed });
        return result;
      },
      // Keep the journal pending across ticks. A promotion cannot mask an unsafe admission.
      advanceVerifiedTrain: async () => ({}),
    };
    const tick = () => runKernelTick({
      repoDir, store, runner, workPool, hooks, config: { maxConcurrency: carried ? 1 : 2, packOptions: { decisionPage: 1 } },
    });
    const first = await tick();
    assert.deepEqual(first.proven, ['consumer']);
    const result = carried ? await tick() : first;
    assert.equal(result.errors, undefined);
    assert.deepEqual(result.rebaseRetried, ['provider']);
    assert.equal(store.getClaim('provider').state, 'ARMED');
    assert.equal(store.getClaim('provider').repairBudgetRemaining, 1);
    const a = store.listChangesForClaim('provider')[0].headCommit;
    const b = store.listChangesForClaim('consumer')[0].headCommit;
    assert.deepEqual(pairs, [[repoDir, base, a, b]]);
    assert.deepEqual(packs.find(p => p.id === 'provider'), {
      id: 'provider', baseSha: carried ? b : base, options: { decisionPage: 1, seamLines: ['provider.mjs', 'value'] },
    });
    const trial = observations.at(-1);
    assert.equal(trial.id, 'consumer');
    assert.equal(trial.passed, false);
    assert.equal(trial.sha === a, carried);
    assert.match(git('show', trial.sha + ':consumer.mjs'), /value !== 1/);
    assert.match(git('show', trial.sha + ':provider.mjs'), /value = 2/);
    assert.equal(store.getFrontier().candidateHead, b);
    assert.deepEqual(store.listAdmissions().map(row => row.claimId), ['consumer']);
  });
}
