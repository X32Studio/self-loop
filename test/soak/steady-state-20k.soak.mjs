import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkDispatchBreaker, checkPromotions, checkFailedAttempts, checkPrefix, checkSetupCache, checkFixedHead,
} from '../helpers/steady-state.mjs';

const N = 20_000;

test('dispatch breaker holds through 20,000 attempts and 200 restarts per phase', t => checkDispatchBreaker(t, N));

test('20,000 promotions bound history, rotate logs and truncate the WAL automatically', t => {
  const { logs, firstSeq } = checkPromotions(t, N);
  assert.deepEqual(logs, ['events.1.jsonl.gz', 'events.2.jsonl.gz', 'events.jsonl']);
  assert.ok(firstSeq > 1, 'the segments before those two are gone');
});

test('20,000 failed attempts stay bounded without promotion', t => checkFailedAttempts(t, N));

test('20,000 live decisions keep the prefix byte-stable for at least 99.8% of insertions', t => {
  const stability = checkPrefix(t, N);
  assert.ok(stability >= 0.998, (stability * 100).toFixed(2) + '% stable');
});

test('setup cache stays bounded at flat cost over 20,000 rounds', t => {
  const windows = checkSetupCache(t, N);
  const early = windows.slice(1, 4).reduce((a, b) => a + b, 0) / 3;
  const late = windows.slice(-3).reduce((a, b) => a + b, 0) / 3;
  assert.ok(late < early * 3 + 50, `cost per 1,000 rounds drifted: ${early.toFixed(0)}ms -> ${late.toFixed(0)}ms`);
});

test('20,000 evidence keys on a fixed head stay bounded and keep the newest comparator', t => checkFixedHead(t, N));
