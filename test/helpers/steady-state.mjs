import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../../src/store.mjs';
import { compileContextPack } from '../../src/pack.mjs';
import { evictSetupCache, publishSetupEntry } from '../../src/probe.mjs';
import { scratch, sql, count, bytes, events, eventsOf, gunzipEvents, consecutive } from './store-fixture.mjs';

const MiB = 1024 * 1024;

export function checkDispatchBreaker(t, N) {
  const { open, stateDir } = scratch(t);
  let store = open();
  const restartEvery100 = (i) => {
    if (i % 100 !== 99) return;
    store.close();
    store = open(stateDir);
  };
  const slot = { claimId: 'CL-flaky', role: 'builder', strategy: 'direct', maxAttempts: 4 };
  const granted = [];
  let denied = null;
  for (let i = 0; i < N; i++) {
    const res = store.claimDispatchSlot({ ...slot, fingerprint: `fp-${i % 2}` });
    if (res.allowed) granted.push(res);
    else denied = res;
    restartEvery100(i);
  }
  assert.deepEqual(granted, [1, 2, 3, 4].map((attempts) => ({ allowed: true, epoch: 0, attempts })), 'restarting must not replenish the dispatch budget');
  assert.deepEqual(denied, { allowed: false, epoch: 0, attempts: 4, reason: 'epoch-exhausted' });
  // Another strategy for the same claim has its own slot in the same epoch.
  assert.deepEqual(store.claimDispatchSlot({ ...slot, strategy: 'repair', maxAttempts: 1 }), { allowed: true, epoch: 0, attempts: 1 });
  assert.equal(store.claimDispatchSlot({ ...slot, strategy: 'repair', maxAttempts: 1 }).allowed, false);

  // Progress opens a new epoch once per milestone: a base that flips A, B, A, B ... earns two epochs.
  // One dispatch was made in the first before the second began, and four in the second.
  let advanced = 0;
  let allowed = 0;
  for (let i = 0; i < N; i++) {
    if (store.advanceDispatchEpoch({ claimId: 'CL-flaky', milestone: `base:${i % 2 === 0 ? 'A' : 'B'}`, reason: 'rebase' }).advanced) advanced++;
    if (store.claimDispatchSlot(slot).allowed) allowed++;
    restartEvery100(i);
  }
  assert.deepEqual([advanced, allowed], [2, 1 + 4]);
  assert.deepEqual(store.advanceDispatchEpoch({ claimId: 'CL-flaky', milestone: 'base:A' }), { advanced: false, epoch: 2, reason: 'milestone-seen' });

  // The explicit reset (owner retry, recovered adapter, changed requirement) always advances and forgets.
  assert.deepEqual(store.advanceDispatchEpoch({ claimId: 'CL-flaky', milestone: null, reason: 'owner' }), { advanced: true, epoch: 3 });
  assert.deepEqual(store.advanceDispatchEpoch({ claimId: 'CL-flaky', milestone: 'base:A' }), { advanced: true, epoch: 4 });
  assert.deepEqual(store.claimDispatchSlot(slot), { allowed: true, epoch: 4, attempts: 1 });
  assert.deepEqual(eventsOf(store, 'dispatch.epoch_advanced'), [
    { claimId: 'CL-flaky', epoch: 1, milestone: 'base:A', reason: 'rebase' },
    { claimId: 'CL-flaky', epoch: 2, milestone: 'base:B', reason: 'rebase' },
    { claimId: 'CL-flaky', epoch: 3, milestone: null, reason: 'owner' },
    { claimId: 'CL-flaky', epoch: 4, milestone: 'base:A', reason: 'progress' },
  ]);

  // The milestone memory is bounded as well.
  store.tx(() => {
    for (let i = 0; i < 600; i++) store.advanceDispatchEpoch({ claimId: 'CL-wide', milestone: `m-${i}` });
  });
  const [wide] = sql(store, "SELECT epoch, milestones_json FROM dispatch_epochs WHERE claim_id = 'CL-wide' AND role = '*'");
  assert.deepEqual([Number(wide.epoch), JSON.parse(wide.milestones_json).length], [600, 256]);
}

export function checkPromotions(t, N) {
  const { open, stateDir } = scratch(t);
  let store = open();
  for (let p = 0; p < 4; p++) store.putProbe({ id: `p-${p}`, surface: 'cli', command: 'true' });
  store.tx(() => {
    for (let c = 0; c < 50; c++) store.putClaim({ id: `CL-${c}`, state: 'LANDED' });
  });
  const wal = `${store.dbPath}-wal`;
  let maxWal = 0;
  let emptyWalSeen = 0;
  for (let i = 0; i < N; i++) {
    const sha = `sha-${i}`;
    const prev = i === 0 ? null : `sha-${i - 1}`;
    // One round: a change is observed, admitted and promoted.
    store.tx(() => {
      store.putChange({ id: `chg-${i}`, claimId: `CL-${i % 50}`, baseCommit: prev ?? 'root', headCommit: `head-${i}` });
      store.mintAndStoreReceipt({ evidenceKey: `ek-${i}`, commitSha: sha, probeId: `p-${i % 4}`, exitCode: 0 });
      store.setCandidateHead(sha, prev);
      store.recordAdmission({ changeId: `chg-${i}`, claimId: `CL-${i % 50}`, baseSha: prev ?? 'root', parentSha: prev ?? 'root', integratedSha: sha, treeSha: `tree-${i}` });
      store.setVerifiedHead(sha, prev);
    });
    const walBytes = bytes(wal);
    maxWal = Math.max(maxWal, walBytes);
    if (walBytes === 0) emptyWalSeen++;
  }

  // Rows: a 128-wide history window and the few rounds since the last pass, whatever the number of rounds.
  const rows = ['admissions', 'changes', 'receipts'].map((table) => count(store, table));
  assert.ok(rows[0] <= 128 + 32 && rows[1] <= 128 + 32 && rows[2] <= 9 + 32, `admissions, changes, receipts: ${rows}`);
  assert.deepEqual(store.listAdmissions({ unpromotedOnly: true }), [], 'nothing behind the watermark is pending');
  assert.equal(count(store, 'claims'), 50, 'obligations are not history: no claim is dropped');
  assert.ok(bytes(store.dbPath) < 2 * MiB, `database is ${bytes(store.dbPath)} bytes`);

  // Log: the live file and at most two compressed segments, gapless from the oldest one kept.
  const logs = fs.readdirSync(stateDir).filter((name) => name.startsWith('events')).sort();
  assert.ok(bytes(store.eventsPath) < 2 * MiB + 64 * 1024, `events.jsonl is ${bytes(store.eventsPath)} bytes`);
  assert.ok(logs.length <= 3);
  const archived = logs.filter(name => name.endsWith('.gz')).reverse().flatMap(name => gunzipEvents(path.join(stateDir, name)));
  const kept = [...archived, ...events(store)];
  assert.ok(consecutive(kept), 'rotation neither drops nor reorders a line');

  // WAL: truncated by the periodic pass all along, and by an explicit compact() at once.
  assert.ok(maxWal < 9 * MiB, `the WAL peaked at ${maxWal} bytes`);
  assert.ok(emptyWalSeen >= N / 200, `the WAL was seen truncated ${emptyWalSeen} times`);
  if (bytes(wal) === 0) store.appendEvent('wal.not.empty', {});
  assert.equal(store.compact().walTruncated, true);
  assert.equal(bytes(wal), 0);
  assert.deepEqual([count(store, 'admissions'), count(store, 'changes'), store.listAdmissions()[0].changeId], [128, 128, `chg-${N - 128}`]);
  assert.ok(count(store, 'receipts') <= 9, 'the head, and the two newest receipts of each of the four probes');

  // A restart sees the same frontier, and the next admission is the only pending one.
  store.close();
  store = open(stateDir);
  assert.deepEqual(store.getFrontier(), { candidateHead: `sha-${N - 1}`, verifiedHead: `sha-${N - 1}` });
  assert.deepEqual(store.listAdmissions({ unpromotedOnly: true }), []);
  store.recordAdmission({ changeId: 'chg-next', claimId: 'CL-0', baseSha: `sha-${N - 1}`, parentSha: `sha-${N - 1}`, integratedSha: 'sha-next', treeSha: 'tree-next' });
  assert.deepEqual(store.listAdmissions({ unpromotedOnly: true }).map((r) => r.changeId), ['chg-next']);
  return { logs, firstSeq: kept[0].seq };
}

export function checkFailedAttempts(t, N) {
  const { open, stateDir } = scratch(t);
  const store = open();
  const witnessDir = path.join(stateDir, 'witness');
  fs.mkdirSync(witnessDir);
  const witnessOf = (i) => path.join(witnessDir, `rcpt-try-${i}.log`);
  const tenMinutesAgo = new Date(Date.now() - 600_000);
  store.setVerifiedHead('sha-v', null);
  store.setCandidateHead('sha-v', null);
  store.putClaim({ id: 'CL-red', state: 'REPAIR', repairBudgetRemaining: 0, lastWitnessPath: witnessOf(0) });
  for (let i = 0; i < N; i++) {
    const logged = i % 20 === 0;
    if (logged) {
      fs.writeFileSync(witnessOf(i), `attempt ${i} is red\n`);
      fs.utimesSync(witnessOf(i), tenMinutesAgo, tenMinutesAgo);
    }
    store.putChange({ id: `chg-${i}`, claimId: 'CL-red', strategy: 'repair', baseCommit: 'sha-v', headCommit: `try-${i}` });
    store.mintAndStoreReceipt({ id: `rcpt-try-${i}`, evidenceKey: `ek-${i}`, commitSha: `try-${i}`, probeId: `p-${i % 3}`, exitCode: 1, witnessPath: logged ? witnessOf(i) : null });
  }
  // 128 kept, plus what was written since the last automatic pass (one every 256 writes).
  assert.ok(count(store, 'changes') <= 128 + 128, `${count(store, 'changes')} changes`);
  assert.ok(count(store, 'receipts') <= 128 + 128 + 6, `${count(store, 'receipts')} receipts`);
  const logs = fs.readdirSync(witnessDir);
  assert.ok(logs.length <= 16, `${logs.length} witness logs`);
  assert.ok(logs.includes('rcpt-try-0.log'), 'the log the open claim points at is pinned');
  assert.ok(store.getChange(`chg-${N - 1}`), 'the newest candidate of the open claim is kept');
  assert.equal(store.getChange('chg-0'), null);
  assert.ok(eventsOf(store, 'store.compacted').length >= N / 200, 'retention ran by itself, and said so');
  assert.ok(bytes(store.dbPath) < 2 * MiB);
  assert.deepEqual(store.getFrontier(), { candidateHead: 'sha-v', verifiedHead: 'sha-v' });
}

export function checkPrefix(t, N) {
  const { root, open } = scratch(t);
  const store = open();
  const repoDir = path.join(root, 'plain');
  const source = `${Array.from({ length: 120 }, (_, i) => `export const rule${i} = (x) => x + ${i};`).join('\n')}\n`;
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src/rules.mjs'), source);
  const claim = store.putClaim({ id: 'CL-rules', title: 'rule7 must add seven', scope: ['src'] });
  const tokenBudget = 3000;
  const cap = tokenBudget * 4 * 0.3;
  const card = (i) => ({
    id: `D-${String(i).padStart(5, '0')}`,
    kind: 'invariant',
    text: `Invariant ${i}: module ${i % 97} keeps its public contract stable across releases.`,
    scope: [[], ['src'], ['docs']][i % 3], // a third of the cards is about another part of the tree
    createdAt: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
  });
  const relevant = (n) => Array.from({ length: n }, (_, i) => i).filter((i) => i % 3 !== 2).map((i) => card(i).id);
  const pack = (extra = {}) => compileContextPack({ store, repoDir, claim, tokenBudget, ...extra });
  const shown = (p) => [...p.stablePrefix.matchAll(/^- \[(D-\d+)\]/gm)].map((m) => m[1]);
  let stored = 0;
  const addUpTo = (n) => store.tx(() => {
    for (; stored < n; stored++) store.putDecision(card(stored));
  });

  // While the first page fills, every card in scope changes the prefix. Count them.
  let prefix = pack().stablePrefix;
  let changed = 0;
  while (stored < 96) {
    addUpTo(stored + 1);
    const next = pack().stablePrefix;
    if (next !== prefix) changed++;
    prefix = next;
  }
  const pageSize = shown(pack()).length;
  assert.equal(changed, pageSize, 'cards are appended in (createdAt, id) order: one change per card on the page, none after');

  // Walk the complete pager once and sample prefix stability up to the final card.
  const walkAt = Math.min(1000, N);
  for (const checkpoint of [97, 1000, 5000, 12_345, N - 1, N]) {
    if (checkpoint > N) continue;
    addUpTo(checkpoint);
    assert.equal(pack().stablePrefix, prefix, `${checkpoint} decisions`);
    if (checkpoint !== walkAt) continue;
    // The pager reaches every card in scope exactly once, each page within the cap.
    const walked = [];
    for (let page = 0; ; page++) {
      const p = pack({ options: { decisionPage: page } });
      walked.push(...shown(p));
      assert.ok(p.stablePrefix.length <= cap);
      if (p.decisionsOmitted === 0) break;
      assert.ok(p.dynamicTask.includes(`use --page ${page + 1}]`));
    }
    assert.deepEqual(walked, relevant(walkAt));
  }
  assert.ok(pageSize > 0 && pageSize <= 40);

  const all = relevant(N);
  const p = pack();
  assert.ok(p.stablePrefix.startsWith('# SELF-LOOP CONTEXT\n'), 'the invariant role rules come first');
  assert.ok(p.stablePrefix.length <= cap, `prefix is ${p.stablePrefix.length} chars, cap ${cap}`);
  assert.ok(p.fullPrompt.length <= tokenBudget * 4);
  assert.equal(p.fullPrompt, p.stablePrefix + p.dynamicTask);
  assert.deepEqual(shown(p), all.slice(0, pageSize));
  assert.equal(p.decisionsOmitted, all.length - pageSize);
  assert.ok(p.dynamicTask.includes(`[+${all.length - pageSize} more decisions; use --page 1]`));
  assert.ok(!p.stablePrefix.includes('more decisions'), 'a count that changes with every card is not in the cached part');
  assert.ok(p.dynamicTask.includes(source.trimEnd()), 'the code still fits whole: at least 70% of the budget is not policy');
  assert.deepEqual(p.filesIncluded, ['src/rules.mjs']);
  assert.equal(pack({ role: 'prober' }).stablePrefix, prefix, 'every role shares the prefix');

  const second = pack({ options: { decisionPage: 1 } });
  assert.ok(shown(second).length > 0 && second.stablePrefix.length <= cap);
  assert.deepEqual(shown(second), all.slice(pageSize, pageSize + shown(second).length));
  assert.ok(second.dynamicTask.includes('use --page 2]'));
  const past = pack({ options: { decisionPage: 100_000 } });
  assert.deepEqual([shown(past), past.decisionsOmitted], [[], 0]);

  // The cards a claim serves reach it whatever page the shared prefix is on.
  const serving = pack({ claim: { ...claim, goalDecisionIds: [all.at(-1)] } });
  assert.equal(serving.stablePrefix, prefix);
  assert.ok(serving.dynamicTask.includes(`## Decisions this claim serves\n- [${all.at(-1)}]`));

  // Only a real policy change moves the prefix: a superseded card leaves it.
  store.putDecision({ id: 'D-replacement', text: 'Replaces the first invariant.', supersedes: all[0], createdAt: card(N).createdAt });
  assert.equal(shown(pack())[0], all[1]);
  return 1 - changed / N;
}

export function checkSetupCache(t, N) {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-setup-cache-'));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  const limits = { maxBytes: 64 * 1024, maxEntries: 12 };
  const payload = 'x'.repeat(8 * 1024);
  const windows = [];
  let peakEntries = 0;
  let peakBytes = 0;
  let started = process.hrtime.bigint();
  for (let round = 0; round < N; round++) {
    const key = 'k' + round.toString(16).padStart(8, '0');
    const stage = path.join(cacheDir, `${key}.tmp-${process.pid}-${round}`);
    fs.mkdirSync(path.join(stage, 'out', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(stage, 'out', 'dist', 'index.js'), payload);
    const stats = publishSetupEntry(cacheDir, key, stage, { id: 'contracts' }, limits);
    peakEntries = Math.max(peakEntries, stats.entries);
    peakBytes = Math.max(peakBytes, stats.bytes);
    if ((round + 1) % (N / 20) === 0) {
      const now = process.hrtime.bigint();
      windows.push(Number(now - started) / 1e6);
      started = now;
      assert.ok(fs.readdirSync(cacheDir).length <= limits.maxEntries, `round ${round}: ${fs.readdirSync(cacheDir).length} directories on disk`);
    }
  }
  assert.ok(peakEntries <= limits.maxEntries && peakBytes <= limits.maxBytes, `peak ${peakEntries} entries / ${peakBytes} bytes`);
  // 8 KiB payload + meta: the byte budget, not the entry cap, is what binds here.
  assert.ok(peakEntries <= 8);
  assert.equal(windows.length, 20);

  // An entry a live process is linked into is never evicted; a dead owner's lease and staging dir are.
  const [oldest] = fs.readdirSync(cacheDir).sort();
  fs.writeFileSync(path.join(cacheDir, oldest, `lease-${process.pid}-1`), '');
  fs.mkdirSync(path.join(cacheDir, 'dead.tmp-2147483646-1'));
  for (let round = 0; round < 40; round++) {
    const stage = path.join(cacheDir, `late${round}.tmp-${process.pid}-${round}`);
    fs.mkdirSync(path.join(stage, 'out'), { recursive: true });
    fs.writeFileSync(path.join(stage, 'out', 'f'), payload);
    publishSetupEntry(cacheDir, 'late' + String(round).padStart(3, '0'), stage, { id: 'x' }, limits);
  }
  assert.ok(fs.existsSync(path.join(cacheDir, oldest, 'meta.json')), 'leased entry survived 40 evictions');
  assert.ok(!fs.existsSync(path.join(cacheDir, 'dead.tmp-2147483646-1')), 'staging directory of a dead process is reaped');
  fs.renameSync(path.join(cacheDir, oldest, `lease-${process.pid}-1`), path.join(cacheDir, oldest, 'lease-2147483646-1'));
  const old = new Date(Date.now() - 3600_000);
  fs.utimesSync(path.join(cacheDir, oldest), old, old);
  evictSetupCache(cacheDir, limits);
  assert.ok(!fs.existsSync(path.join(cacheDir, oldest)), 'a dead lease protects nothing');
  return windows;
}

export function checkFixedHead(t, N) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-fixed-head-'));
  let store = openStore(dir);
  const reader = new DatabaseSync(store.dbPath, { readOnly: true });
  t.after(() => {
    reader.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const receiptCount = reader.prepare('SELECT COUNT(*) AS n FROM receipts');
  store.setCandidateHead('fixed', null);
  store.setVerifiedHead('fixed', null);
  store.putProbe({ id: 'probe', command: 'true', flaky: true });
  let peak = 0;
  for (let start = 1; start <= N; start += 5) {
    // Include all five uncommitted inserts in the upper bound, even on sweep boundaries.
    peak = Math.max(peak, receiptCount.get().n + 5);
    store.tx(() => {
      for (let i = start; i < start + 5; i++) store.mintAndStoreReceipt({
        id: 'r' + i, commitSha: 'fixed', probeId: 'probe', evidenceKey: 'env' + i,
        exitCode: i === 7 || i === 105 ? 1 : 0, timedOut: i === N - 1,
      });
    });
    if ((start + 4) % 25 === 0) { store.close(); store = openStore(dir); }
  }
  assert.ok(peak <= 64, `peak ${peak}`);
  store.compact();
  assert.ok(receiptCount.get().n <= 8);
  assert.equal(store.getCachedReceipt('env7'), null);
  assert.equal(store.getCachedReceipt('env105').verdict, 'FAIL');
  assert.equal(store.getCachedReceipt('env' + N).verdict, 'PASS');
}
