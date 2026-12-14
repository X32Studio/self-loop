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
