import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openStore } from '../src/store.mjs';
import { createWorktreePool, createAgentRunner } from '../src/runners.mjs';
import { runUntilIdle } from '../src/scheduler.mjs';

const trackAReady = fs.existsSync(new URL('../src/train.mjs', import.meta.url));
const trackBReady = fs.existsSync(new URL('../src/probe.mjs', import.meta.url));

function gitInit(dir, files) {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['-c', 'user.name=Bench', '-c', 'user.email=bench@local', 'commit', '-m', 'baseline fb6f230b9'], { cwd: dir });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

test('Full 15-Module Benchmark: Replay v0.9.21 Paseo + I-0006 Anti-Nitpick Arena + VARA-25 Batch (Failure Matrix, OCC, ddmin Combinational Conflict)', { skip: !(trackAReady && trackBReady) }, async () => {
  const graphMod = await import('../src/graph.mjs');
  const clusterMod = await import('../src/cluster.mjs');
  const trainMod = await import('../src/train.mjs');
  const probeMod = await import('../src/probe.mjs');
  const intentMod = await import('../src/intent.mjs');
  const packMod = await import('../src/pack.mjs');
  const strengthMod = await import('../src/strength.mjs');

  const hooks = {
    ...graphMod,
    ...clusterMod,
    ...trainMod,
    ...probeMod,
    ...intentMod,
    ...packMod,
  };

  // =========================================================================
  // PART 1: Owner-Origin Filter & Real Session Corpus (0% False Refusal)
  // =========================================================================
  const corpus = [
    {
      text: 'self-loop call R-0100-reviewer-plan · nonce 5dca6b7bf3801d20\n<paseo-message kind="agent-message" length="1941"/>',
      authentic: false,
    },
    {
      text: 'You are working inside Orca, a multi-agent IDE. You are a dispatched worker.\nYour task ID is: task_46a3244f2d79',
      authentic: false,
    },
    {
      text: '能用规则和代码约束的，要强于用prompt约束的，不是百分百正确的就不要用代码死卡',
      authentic: true,
    },
  ];
  const corpusRes = strengthMod.evaluateSessionCorpus({
    corpus,
    classifier: intentMod.isAuthenticOwnerInput,
  });
  assert.equal(corpusRes.passed, true, 'Real session corpus must have 0 false refusals and 0 false accepts');

  // =========================================================================
  // PART 2: VARA-25 Batch + Anti-Nitpick + Combinational Conflict Benchmark
  // =========================================================================
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-vara25-'));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-vara25-state-'));
  const store = openStore(stateDir);
  const workPool = createWorktreePool(repoDir, path.join(stateDir, 'wt'));

  try {
    const initialFiles = {
      // Already fixed in fb6f230b9 baseline (4 bugs)
      'src/baseline-fixed.mjs': 'export const fixed = (n) => n * 2;\n',
      // 3 shared root-cause modules causing 15 symptom bugs (5 symptoms each)
      'src/preview-retry.mjs': 'export function retryPreview(attempt) { throw new Error("ROOT_CAUSE_PREVIEW_RETRY_503"); }\n',
      'src/plugin-receipt.mjs': 'export function verifyPlugin(tok) { throw new Error("ROOT_CAUSE_PLUGIN_RECEIPT_NULL"); }\n',
      'src/cua-session.mjs': 'export function resumeCua(id) { throw new Error("ROOT_CAUSE_CUA_STALE_LOCK"); }\n',
      // 4 independent single-file modules (OCC 0-retest fast landing)
      'src/indep-1.mjs': 'export const f1 = () => "wrong";\n',
      'src/indep-2.mjs': 'export const f2 = () => "wrong";\n',
      'src/indep-3.mjs': 'export const f3 = () => "wrong";\n',
      'src/indep-4.mjs': 'export const f4 = () => "wrong";\n',
      // 2 file-disjoint modules that share a global wire-format compatibility invariant:
      // Baseline: writer emits 'json', reader accepts ['json', 'msgpack'] -> compatible on baseline!
      'src/cache-writer.mjs': "export const writeFormat = () => ({ format: 'json', compressed: false });\n",
      'src/cache-reader.mjs': "export const acceptedFormats = () => ['json', 'msgpack'];\n",
    };
    gitInit(repoDir, initialFiles);

    // Ingest authentic owner North Star directive
    intentMod.ingestOwnerDirective(store, {
      id: 'D-RIGID-FLEX',
      wordId: 'W-f771d50ed6',
      rawText: '能用规则和代码约束的要强于用prompt约束，非百分百正确的留给模型弹性',
      kind: 'invariant',
      scope: ['*'],
      probeIds: ['P-BASE-1'],
    });
    const northStar = intentMod.renderNorthStar(store.listDecisions({ status: 'live' }));
    assert.match(northStar, /W-f771d50ed6/);

    // Register 25 claims + probes:
    // 1..4: Already green on fb6f230b9 -> must become MOOT with 0 LLM calls
    for (let i = 1; i <= 4; i++) {
      const pid = `P-BASE-${i}`;
      store.putProbe({
        id: pid,
        surface: 'lib',
        reads: ['src/baseline-fixed.mjs'],
        command: `node -e "import('./src/baseline-fixed.mjs').then(m => process.exit(m.fixed(${i}) === ${i * 2} ? 0 : 1))"`,
      });
      store.putClaim({ id: `VARA-${String(i).padStart(2, '0')}`, title: `Pre-merged fix #${i}`, requiredProbeIds: [pid], scope: ['src/baseline-fixed.mjs'], risk: 0.1 });
    }

    // 5..19: 15 symptom tickets across 3 shared root causes (5 tickets per root cause)
    const clusterTargets = [
      { file: 'src/preview-retry.mjs', fn: 'retryPreview', fix: 'export function retryPreview(attempt) { return { ok: true, attempt }; }\n', check: 'm.retryPreview(1).ok === true' },
      { file: 'src/plugin-receipt.mjs', fn: 'verifyPlugin', fix: 'export function verifyPlugin(tok) { return Boolean(tok); }\n', check: "m.verifyPlugin('jwt') === true" },
      { file: 'src/cua-session.mjs', fn: 'resumeCua', fix: 'export function resumeCua(id) { return `active:${id}`; }\n', check: "m.resumeCua('mac') === 'active:mac'" },
    ];
    let bugIdx = 5;
    for (const ct of clusterTargets) {
      for (let s = 1; s <= 5; s++) {
        const pid = `P-CLUST-${bugIdx}`;
        store.putProbe({
          id: pid,
          surface: 'lib',
          reads: [ct.file],
          command: `node -e "import('./${ct.file}').then(m => process.exit(${ct.check} ? 0 : 1))"`,
        });
        store.putClaim({
          id: `VARA-${String(bugIdx).padStart(2, '0')}`,
          title: `Symptom ${s} of ${ct.fn}`,
          requiredProbeIds: [pid],
          scope: [ct.file],
          risk: 0.15,
        });
        bugIdx++;
      }
    }

    // 20..23: 4 independent decoupled bugs (include 1 medium-risk with blind prober + nitpick challenge + holdout probe!)
    for (let k = 1; k <= 4; k++) {
      const idNum = 19 + k;
      const file = `src/indep-${k}.mjs`;
      const pid = `P-IND-${k}`;
      store.putProbe({
        id: pid,
        surface: 'lib',
        reads: [file],
        command: `node -e "import('./${file}').then(m => process.exit(m.f${k}() === 'ok-${k}' ? 0 : 1))"`,
      });
      const probes = [pid];
      if (k === 4) {
        // Add a 30% holdout probe on k=4 to verify holdout exclusion from builder context pack
        store.putProbe({
          id: 'P-IND-4-HOLDOUT',
          surface: 'lib',
          reads: [file],
          holdout: true,
          command: `node -e "import('./${file}').then(m => process.exit(typeof m.f4() === 'string' && m.f4() === 'ok-4' ? 0 : 1))"`,
        });
        probes.push('P-IND-4-HOLDOUT');
      }
      store.putClaim({
        id: `VARA-${idNum}`,
        title: `Independent bug ${k}`,
        requiredProbeIds: probes,
        scope: [file],
        risk: k === 4 ? 0.50 : 0.15,
        riskBreakdown: k === 4 ? { irreversibility: 0.6, probeStrength: 0.3 } : {},
      });
    }

    // 24 & 25: Two FILE-DISJOINT changes that pass individually (writer sets v2, reader expects v1)
    // but BREAK the global integration invariant (writeFormat().version === readVersion()) when combined!
    store.putProbe({
      id: 'P-CACHE-WRITER',
      surface: 'lib',
      reads: ['src/cache-writer.mjs'],
      command: `node -e "import('./src/cache-writer.mjs').then(m => process.exit(m.writeFormat().compressed === true ? 0 : 1))"`,
    });
    store.putProbe({
      id: 'P-CACHE-READER',
      surface: 'lib',
      reads: ['src/cache-reader.mjs'],
      command: `node -e "import('./src/cache-reader.mjs').then(m => process.exit(m.acceptedFormats().length === 1 ? 0 : 1))"`,
    });
    store.putClaim({ id: 'VARA-24', title: 'Upgrade cache writer payload', requiredProbeIds: ['P-CACHE-WRITER'], scope: ['src/cache-writer.mjs'], risk: 0.15, repairBudgetRemaining: 0 });
    store.putClaim({ id: 'VARA-25', title: 'Upgrade cache reader version', requiredProbeIds: ['P-CACHE-READER'], scope: ['src/cache-reader.mjs'], risk: 0.15, repairBudgetRemaining: 0 });

    let holdoutLeakedToBuilder = false;
    const runner = createAgentRunner({
      scriptedBuilder: async ({ claim, wtDir, contextPack }) => {
        if (contextPack.dynamicTask.includes('P-IND-4-HOLDOUT') || contextPack.visibleProbes.some((p) => p.holdout)) {
          holdoutLeakedToBuilder = true;
        }
        const target = claim.scope[0];
        const ct = clusterTargets.find((c) => c.file === target);
        if (ct) {
          fs.writeFileSync(path.join(wtDir, target), ct.fix, 'utf8');
        } else if (target.startsWith('src/indep-')) {
          const k = target.match(/indep-(\d)/)[1];
          fs.writeFileSync(path.join(wtDir, target), `export const f${k} = () => 'ok-${k}';\n`, 'utf8');
        } else if (target === 'src/cache-writer.mjs') {
          // Writer switches to msgpack + compressed=true (compatible with baseline reader ['json','msgpack']!)
          fs.writeFileSync(path.join(wtDir, target), "export const writeFormat = () => ({ format: 'msgpack', compressed: true });\n", 'utf8');
        } else if (target === 'src/cache-reader.mjs') {
          // Reader narrows acceptedFormats to ['json'] only (compatible with baseline writer 'json'!)
          // Together {VARA-24 + VARA-25} conflict: writer emits 'msgpack' while reader only accepts ['json']!
          fs.writeFileSync(path.join(wtDir, target), "export const acceptedFormats = () => ['json'];\n", 'utf8');
        }
        return { vendor: 'google', model: 'gemini-2.5-pro', tokensUsed: 1400, cacheHitTokens: 1050, reads: [target] };
      },
      scriptedProber: async ({ claim }) => {
        // Submit a prose-only nitpick challenge -> MUST be downgraded to NOTE with 0 block!
        return [
          {
            id: `chal-nitpick-${claim.id}`,
            notes: 'Nitpick: I prefer function declaration over arrow function const export!',
          },
        ];
      },
    });

    const startedMs = Date.now();
    const report = await runUntilIdle({
      store,
      repoDir,
      runner,
      workPool,
      hooks,
      config: {
        maxConcurrency: 10,
        // Global Verified-Head invariant: individual claim probes PLUS cross-module cache version parity!
        batchVerifierFn: async (changes, combinedSha) => {
          const checkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-batch-'));
          try {
            execFileSync('sh', ['-c', `git archive ${combinedSha} | tar -x -C "${checkDir}"`], { cwd: repoDir });
            for (const ch of changes) {
              const cl = store.getClaim(ch.claimId);
              const ev = await probeMod.evaluateClaimProbes({ store, repoDir, commitSha: combinedSha, claim: cl, includeHoldout: true });
              if (!ev.passed) return false;
            }
            // Cross-file semantic invariant: if cache-writer and cache-reader are misaligned, global journey fails!
            execFileSync(
              'node',
              ['-e', 'Promise.all([import("./src/cache-writer.mjs"), import("./src/cache-reader.mjs")]).then(([w, r]) => process.exit(r.acceptedFormats().includes(w.writeFormat().format) ? 0 : 1))'],
              { cwd: checkDir, stdio: 'pipe' }
            );
            return true;
          } catch {
            return false;
          } finally {
            fs.rmSync(checkDir, { recursive: true, force: true });
          }
        },
      },
    });
    const wallClockMs = Date.now() - startedMs;
    const snap = report.snapshot;

    assert.equal(holdoutLeakedToBuilder, false, 'Holdout probes must NEVER leak into builder context pack');
    assert.equal(snap.mootCount, 4, '4 pre-merged baseline claims must be MOOT with 0 LLM tokens');
    assert.ok(snap.duplicateWorkSavedCount >= 12, `Expected >= 12 collateral symptom claims auto-saved, got ${snap.duplicateWorkSavedCount}`);
    assert.ok(snap.nitpickNotesIgnored >= 1, 'Prose-only nitpick challenge must be recorded as ignored NOTE');
    assert.equal(snap.verifiedCount, 19, 'All 19 healthy claims (15 clustered + 4 independent) must advance to Verified Head despite A+B conflict!');
    assert.equal(snap.quarantinedCount, 2, 'Combinational A+B conflict {VARA-24, VARA-25} must be surgically isolated by ddmin');
    assert.ok(snap.agentCalls <= 11, `Expected <= 11 total agent calls for 25 tickets (vs ~75+ in v0.9.21), got ${snap.agentCalls}`);
    assert.ok(snap.promptCacheHitRate >= 0.65, `Expected >= 65% prompt cache hit rate, got ${snap.promptCacheHitRate}`);
    console.log(`[VARA-25 Benchmark] Completed 25 tickets in ${wallClockMs}ms | Agent calls: ${snap.agentCalls} | Collateral saved: ${snap.duplicateWorkSavedCount} (~${snap.estimatedTokensSaved} tokens) | Verified: ${snap.verifiedCount} | Quarantined conflict: ${snap.quarantinedCount}`);
  } finally {
    store.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
