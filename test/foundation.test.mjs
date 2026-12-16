import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  KERNEL_MINT,
  computeEvidenceKey,
  normalizeReceipt,
  normalizeChallenge,
} from '../src/schema.mjs';
import { openStore } from '../src/store.mjs';
import { createTempGitRepoFixture } from './helpers/repo-fixture.mjs';

test('repository fixture starts clean and keeps the baseline pinned across commits', t => {
  const { git, baseSha, commit } = createTempGitRepoFixture(t);
  assert.equal(git('rev-parse', 'main'), baseSha);
  assert.equal(git('ls-files'), '');
  const tip = commit('add source', { 'src/value': 'one' });
  assert.equal(git('rev-parse', 'HEAD^'), baseSha);
  assert.equal(git('show', tip + ':src/value'), 'one');
  assert.equal(git('status', '--porcelain'), '');
});

test('Layer 0 hard invariants: kernel-only receipt minting, zero-veto schema, monotonic repair budget, owner decision protection, leases & CAS', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-l0-'));
  const store = openStore(tmp);
  try {
    // 1. Agent cannot self-mint a green receipt
    assert.throws(
      () => normalizeReceipt({ evidenceKey: 'k1', commitSha: 'abc', probeId: 'p1', exitCode: 0, inputClosureHash: 'h1' }, 'forged'),
      /only the deterministic Kernel may mint Receipt/
    );

    const evKey = computeEvidenceKey({ probeId: 'p1', command: 'node -e "process.exit(0)"', inputClosureHash: 'closure-1' });
    const rcpt = store.mintAndStoreReceipt({ evidenceKey: evKey, commitSha: 'sha-1', probeId: 'p1', exitCode: 0, inputClosureHash: 'closure-1' });
    assert.equal(rcpt.passed, true);
    assert.equal(store.getCachedReceipt(evKey).id, rcpt.id);

    // 2. Owner directive immutability against agent tampering
    store.putDecision(
      { id: 'D-1', kind: 'invariant', tier: 'owner_directive', text: 'Rigid code for 100% rules, flexible guidance otherwise', sourceWordId: 'W-f771d50ed6', scope: ['*'] },
      { caller: 'owner' }
    );
    assert.throws(
      () => store.putDecision({ id: 'D-1', kind: 'invariant', tier: 'owner_directive', text: 'Tampered', sourceWordId: 'W-f771d50ed6' }, { caller: 'agent' }),
      /Authority violation/
    );

    // 3. Nitpicking unrepresentable: prose blocker fields stripped
    const ch = normalizeChallenge({ id: 'ch-1', claimId: 'C-1', proberVendor: 'openai', proberModel: 'gpt-5.4', blocker: true, verdict: 'REJECT', notes: 'I dislike variable naming' });
    assert.equal('blocker' in ch, false);
    assert.equal('verdict' in ch, false);
    assert.equal(ch.probe, null);
    store.putChallenge(ch, 'NOTE');

    // 4. Monotonic non-replenishable repair budget (starts at 1 -> 0 -> throws if REPAIR tried again -> QUARANTINE)
    store.putClaim({ id: 'C-1', title: 'Fix Paseo identity', requiredProbeIds: ['p1'] });
    store.transitionClaim('C-1', 'ARMED');
    store.transitionClaim('C-1', 'RACING');
    const afterFirstFail = store.transitionClaim('C-1', 'REPAIR');
    assert.equal(afterFirstFail.repairBudgetRemaining, 0);
    assert.throws(() => store.transitionClaim('C-1', 'REPAIR'), /Dispute budget exhausted/);
    store.transitionClaim('C-1', 'QUARANTINE');
    assert.throws(() => store.transitionClaim('C-1', 'RACING'), /quarantined claim C-1 cannot re-enter/);

    // 5. Frontier CAS & crash-safe leases
    store.setCandidateHead('commit-a', null);
    assert.throws(() => store.setCandidateHead('commit-b', 'wrong-expected'), /CAS mismatch/);
    store.setCandidateHead('commit-b', 'commit-a');
    assert.equal(store.getFrontier().candidateHead, 'commit-b');

    const lease1 = store.acquireLease({ resourceId: 'contract:auth', workerId: 'w1', ttlMs: 1000, nowMs: 100 });
    assert.ok(lease1);
    assert.equal(store.acquireLease({ resourceId: 'contract:auth', workerId: 'w2', ttlMs: 1000, nowMs: 500 }), null);
    const lease2 = store.acquireLease({ resourceId: 'contract:auth', workerId: 'w2', ttlMs: 1000, nowMs: 1200 });
    assert.equal(lease2.generation, 2);

    // 6. Token & savings snapshot
    store.putClaim({ id: 'C-2', title: 'Landed fast', state: 'LANDED' });
    store.recordTokenUsage({ claimId: 'C-2', role: 'builder', vendor: 'openai', model: 'gpt-5.4', tokens: 2400, cacheHitTokens: 1800, durationMs: 4200 });
    store.recordDuplicateSaved('C-3', 'chg-2', 18000);
    const snap = store.statusSnapshot();
    assert.equal(snap.verifiedCount, 1);
    assert.equal(snap.tokensPerVerifiedClaim, 2400);
    assert.equal(snap.promptCacheHitRate, 0.75);
    assert.equal(snap.duplicateWorkSavedCount, 1);
    assert.equal(snap.nitpickNotesIgnored, 1);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
