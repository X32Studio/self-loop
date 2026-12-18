import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { createNegotiator, draftStoreCharter, gatePathY, ownerFrame, sealStoreCharter } from '../../src/intent.mjs';
import { scratch } from '../helpers/store-fixture.mjs';

test('20,000 owner replies keep SQLite and in-memory charters bounded after landing', t => {
  const { open, root } = scratch(t);
  const store = open();
  const session = createNegotiator();
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const trust = { enforced: true, tier: 'host-signed', publicKeyPath: path.join(root, 'warp-owner.pub') };
  writeFileSync(trust.publicKeyPath, publicKey.export({ type: 'spki', format: 'pem' }));
  function answer({ charterId, digest, presentedSeq }, seq) {
    const word = { seq, wordId: 'answer-' + seq, text: 'yes', role: 'owner' };
    const frame = ownerFrame({ charterId, digest, presentedSeq }, word);
    return { ...word, signature: sign(null, Buffer.from(frame), privateKey).toString('base64') };
  }
  const spec = i => ({
    id: 'C-' + i, claims: ['job-' + i],
    scene: 'When src/queue.mjs loses its connection, retry delivery after ' + i + ' ms',
    fence: 'Never overwrite data/pending.csv',
    verify: 'Run node --test test/redelivery.test.mjs and observe a single receipt',
  });
  const elapsed = [];
  let first;
  for (let offset = 0; offset < 20_000; offset += 1000) {
    const start = performance.now();
    store.tx(() => {
      for (let seq = offset + 1; seq <= offset + 1000; seq++) {
        const charter = spec(seq);
        const plan = { claims: charter.claims, risk: 0.8 };
        session.hear({ text: 'Retry delivery in src/queue.mjs', planned: plan });
        const draft = session.draft(charter);
        assert.ok(draft.ok, draft.reason);
        assert.equal(session.present(charter.id).status, 'presented');
        const reply = session.hear({ text: 'yes' });
        assert.equal(reply.kind, 'sealed');
        assert.equal(session.gate(plan).ok, true);

        const claim = store.putClaim({ id: charter.claims[0], risk: plan.risk });
        const proposal = draftStoreCharter(store, charter);
        assert.ok(proposal.ok, proposal.reason);
        const word = answer(proposal, seq);
        const seal = sealStoreCharter(store, { charterId: charter.id, trust, word });
        assert.equal(seal.status, 'sealed', seal.reason);
        assert.equal(gatePathY(store, plan, { trust }).charterId, charter.id);
        store.transitionClaim(claim.id, 'LANDED');
        first ??= { word, turn: reply.seq };
      }
    });
    store.retireSettledCharters();
    elapsed.push(performance.now() - start);
    const state = session.snapshot();
    assert.ok(state.turns.length <= 32 && state.sealed.length <= 8 && !state.pending);
    const retained = store.listIntentCharters();
    assert.ok(retained.length <= 41);
    assert.equal(retained.at(-1).status, 'settled');
    assert.ok(retained.every(c => c.status === 'settled'));
  }
  assert.equal(store.getIntentWatermark(), 20_000);
  assert.match(session.seal(spec(1).id, first.turn).reason, /replay/);
  const fresh = draftStoreCharter(store, spec(20_001));
  const replay = word => sealStoreCharter(store, { charterId: fresh.charterId, trust, word });
  assert.equal(replay(first.word).reason, 'host-signature-refused');
  assert.match(replay(answer(fresh, 1)).reason, /replay/);
  const median = xs => xs.sort((a, b) => a - b)[2];
  const early = median(elapsed.slice(1, 6)), late = median(elapsed.slice(-5));
  assert.ok(late < early * 3 + 50, 'ms per 1,000 rounds: ' + elapsed.map(Math.round).join(', '));
});
