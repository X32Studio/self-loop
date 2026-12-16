// Self-Loop v3.4 · Q4: the three first-principles quantities, driven end to end through the CLI.
//   1. Verification throughput   `metrics` counts what the oracle did; `promote` shares one session
//   2. Intent channel bitrate    `intent reconcile` asks one A/B question, `intent resolve` takes one bit
//   3. Contract graph width      `contract freeze` lets slices build side by side and `admit` holds the surface
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openStore } from '../src/store.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const env = (() => {
  const e = { ...process.env };
  for (const k of Object.keys(e)) if (k.startsWith('GIT_') || k === 'NODE_TEST_CONTEXT') delete e[k];
  return e;
})();

const WIRE = 'export const send = () => 1;\nexport const ack = true;\n';
const BREAKING = WIRE.replace('send', 'publish');

function makeRepo(t, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-v34-q4-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  for (const [name, body] of Object.entries({ '.gitignore': '.warp/\n', ...files })) fs.writeFileSync(path.join(repo, name), body);
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 't');
  git('config', 'user.email', 't@local');
  git('config', 'commit.gpgsign', 'false');
  git('add', '-A');
  git('commit', '-qm', 'init');
  const run = (args, { expect } = {}) => {
    const res = spawnSync(process.execPath, ['--no-warnings', CLI, ...args], { cwd: repo, env, encoding: 'utf8' });
    if (expect !== undefined) assert.equal(res.status, expect, `${args.join(' ')}\n${res.stdout}\n${res.stderr}`);
    return res;
  };
  const cli = (args, opts) => JSON.parse(run([...args, '--json'], opts).stdout);
  const file = (name, doc) => {
    fs.writeFileSync(path.join(dir, name), JSON.stringify(doc));
    return path.join(dir, name);
  };
  /** A builder: the worktree `dispatch` hands out, with `edits` left uncommitted in it. */
  const build = (claimId, edits) => {
    const { worktree } = cli(['dispatch', '--claim', claimId], { expect: 0 });
    for (const [name, body] of Object.entries(edits)) {
      if (body === null) fs.rmSync(path.join(worktree, name));
      else fs.writeFileSync(path.join(worktree, name), body);
    }
    return worktree;
  };
  const metrics = () => cli(['metrics'], { expect: 0 });
  cli(['init'], { expect: 0 });
  return { dir, repo, git, run, cli, file, build, metrics, stateDir: path.join(repo, '.warp'), baseSha: git('rev-parse', 'HEAD') };
}

test('Q4 · wave freezes a contract so three slices build at width 3; admit refuses an unauthorized break before any probe and re-pins for the provider', (t) => {
  const { dir, git, run, cli, file, build, metrics, baseSha } = makeRepo(t, { 'wire.mjs': WIRE, 'impl.txt': '0\n', 'ops.txt': '0\n', 'vara.txt': '0\n' });
  const slice = (id, extra = {}) => ({ id, title: id, probe: `grep -q ready ${id.toLowerCase()}.txt`, reads: [`${id.toLowerCase()}.txt`], scope: [`${id.toLowerCase()}.txt`], ...extra });

  // Without a contract the consumers wait for the provider: the kernel says which surface to freeze.
  const serial = cli(['wave', '--state', path.join(dir, 'serial-state'), '--file', file('serial.json', {
    claims: [slice('IMPL', { scope: ['wire.mjs', 'impl.txt'] }), slice('OPS', { after: ['IMPL'] }), slice('VARA', { after: ['IMPL'] })],
  })], { expect: 0 });
  assert.deepEqual(serial.levels, [['IMPL'], ['OPS', 'VARA']]);
  assert.deepEqual([serial.maxParallelWidth, serial.contracts], [2, []]);
  assert.deepEqual(serial.serialBottlenecks, [{ claimId: 'IMPL', dependentsCount: 2, suggestedContractScope: ['wire.mjs', 'impl.txt'] }]);

  // With the surface frozen first, all three build in one level.
  const wave = cli(['wave', '--file', file('wave.json', {
    contracts: [{ id: 'C-WIRE', owns: ['wire.mjs'] }],
    claims: ['IMPL', 'OPS', 'VARA'].map((id) => slice(id, { contracts: ['C-WIRE'] })),
  })], { expect: 0 });
  assert.deepEqual(wave.levels, [['IMPL', 'OPS', 'VARA']]);
  assert.deepEqual([wave.maxParallelWidth, wave.contracts, wave.serialBottlenecks], [3, ['C-WIRE'], []]);
  assert.equal(wave.next.length, 3);

  const listed = cli(['contract', 'list'], { expect: 0 });
  assert.equal(listed.count, 1);
  assert.deepEqual(cli(['contract'], { expect: 0 }), listed, 'list is the default subcommand');
  const [frozen] = listed.contracts;
  assert.deepEqual([frozen.id, frozen.frozen, frozen.pinnedSha, frozen.owns], ['C-WIRE', true, baseSha, ['wire.mjs']]);
  assert.deepEqual(frozen.exports, ['wire.mjs:ack', 'wire.mjs:send']);
  assert.deepEqual(frozen.surfaceExports, { 'wire.mjs': ['ack', 'send'] });
  assert.match(run(['contract', 'list'], { expect: 0 }).stdout, /^C-WIRE\s+frozen\s+@ \w{10}\s+wire\.mjs\s+\(2 export\(s\)\)/);
  const intact = cli(['contract', 'verify'], { expect: 0 });
  assert.deepEqual([intact.ok, intact.checked, intact.driftedIds, intact.commitSha], [true, 1, [], baseSha]);

  const width = metrics().contractGraphWidth;
  assert.deepEqual([width.maxParallelWidth, width.criticalPathDepth, width.parallelismRatio, width.contractCoverageRatio], [3, 1, 3, 1]);
  assert.deepEqual(width.readyNowIds, ['IMPL', 'OPS', 'VARA']);

  // Three builders at once. VARA's builder also renames an export of the frozen surface.
  build('IMPL', { 'impl.txt': 'ready\n' });
  build('OPS', { 'ops.txt': 'ready\n' });
  const varaTree = build('VARA', { 'vara.txt': 'ready\n', 'wire.mjs': BREAKING });
  const receiptsBefore = metrics().verificationThroughput.totalReceipts;
  const refused = cli(['admit', '--claim', 'VARA'], { expect: 1 });
  assert.deepEqual([refused.admitted, refused.reason, refused.mergeOnly, refused.state, refused.repairBudgetRemaining], [false, 'contract-drift', false, 'REPAIR', 0]);
  assert.equal(refused.violations.length, 1);
  assert.deepEqual([refused.violations[0].contractId, refused.violations[0].removedExports, refused.violations[0].addedExports],
    ['C-WIRE', ['wire.mjs:send'], ['wire.mjs:publish']]);
  assert.match(refused.hint, /Contract drift on C-WIRE \(wire\.mjs\): removed wire\.mjs:send, added wire\.mjs:publish/);
  assert.match(refused.hint, /--allow-contract-update/);
  assert.equal(metrics().verificationThroughput.totalReceipts, receiptsBefore, 'a boundary is certain: refused without running a probe');
  assert.equal(cli(['contract', 'list']).contracts[0].pinnedSha, baseSha, 'the pin did not move');

  // `contract verify` reports the same drift on the refused commit, and exits 1.
  const drifted = cli(['contract', 'verify', '--id', 'C-WIRE', '--commit', execFileSync('git', ['rev-parse', 'HEAD'], { cwd: varaTree, env, encoding: 'utf8' }).trim()], { expect: 1 });
  assert.deepEqual([drifted.ok, drifted.driftedIds], [false, ['C-WIRE']]);
  assert.deepEqual([drifted.contracts[0].removedExports, drifted.contracts[0].addedExports], [['wire.mjs:send'], ['wire.mjs:publish']]);

  // The other slices land; the repaired VARA (surface restored) lands on its one repair attempt.
  assert.deepEqual([cli(['admit', '--claim', 'IMPL'], { expect: 0 }).zeroRetest, cli(['admit', '--claim', 'OPS'], { expect: 0 }).zeroRetest], [true, false]);
  fs.writeFileSync(path.join(varaTree, 'wire.mjs'), WIRE);
  assert.equal(cli(['admit', '--claim', 'VARA'], { expect: 0 }).admitted, true);

  // Changing the surface is the provider's job, declared when the claim is registered.
  assert.match(run(['fix', '--id', 'TYPO', '--probe', 'true', '--contracts', 'C-WIRES'], { expect: 1 }).stderr, /Unknown contract\(s\): C-WIRES/);
  cli(['fix', '--id', 'WIRE-V2', '--probe', 'grep -q publish wire.mjs', '--reads', 'wire.mjs', '--scope', 'wire.mjs', '--contracts', 'C-WIRE', '--allow-contract-update'], { expect: 0 });
  build('WIRE-V2', { 'wire.mjs': BREAKING });
  const provider = cli(['admit', '--claim', 'WIRE-V2'], { expect: 0 });
  assert.equal(provider.admitted, true);
  const [repinned] = cli(['contract', 'list']).contracts;
  assert.deepEqual([repinned.pinnedSha, repinned.exports, repinned.frozen], [provider.newCandidateHead, ['wire.mjs:ack', 'wire.mjs:publish'], true]);
  assert.equal(cli(['contract', 'verify'], { expect: 0 }).commitSha, provider.newCandidateHead);
  assert.deepEqual(cli(['contract', 'verify', '--commit', baseSha], { expect: 1 }).driftedIds, ['C-WIRE'], 'the old surface no longer matches the pin');
  assert.equal(git('rev-parse', 'refs/warp/candidate'), provider.newCandidateHead);
});

test('Q4 · a drift that only the merge onto a moved head creates re-arms the claim free of charge', (t) => {
  const { run, cli, build, baseSha } = makeRepo(t, { 'wire.mjs': WIRE });
  // Freezing files that do not exist yet pins an empty surface, and says so.
  const empty = cli(['contract', 'freeze', '--id', 'C-PUBLIC', '--owns', 'public.mjs'], { expect: 0 });
  assert.deepEqual([empty.exports, empty.frozen], [[], true]);
  assert.match(empty.attention[0], /no exported symbol under public\.mjs/);
  assert.match(run(['contract', 'freeze', '--id', 'C-NONE'], { expect: 1 }).stderr, /contract freeze requires --id <C> --owns <f,\.\.>/);

  cli(['fix', '--id', 'MOVE', '--probe', 'test -f public.mjs', '--reads', 'public.mjs,wire.mjs', '--allow-contract-update'], { expect: 0 });
  cli(['fix', '--id', 'EDIT', '--probe', 'grep -q publish wire.mjs public.mjs', '--reads', 'public.mjs,wire.mjs'], { expect: 0 });
  build('MOVE', { 'public.mjs': WIRE, 'wire.mjs': null });
  build('EDIT', { 'wire.mjs': BREAKING });
  const moved = cli(['admit', '--claim', 'MOVE'], { expect: 0 });
  assert.equal(moved.admitted, true);
  // The provider's admission re-pinned the surface, and the export list builders are shown follows the pin.
  const [pub] = cli(['contract', 'list']).contracts;
  assert.deepEqual([pub.pinnedSha, pub.exports, pub.surfaceExports], [moved.newCandidateHead, ['public.mjs:ack', 'public.mjs:send'], { 'public.mjs': ['ack', 'send'] }]);

  // EDIT never wrote public.mjs: git carries its edit there along MOVE's rename.
  const rebase = cli(['admit', '--claim', 'EDIT'], { expect: 1 });
  assert.deepEqual([rebase.admitted, rebase.reason, rebase.mergeOnly, rebase.state, rebase.repairBudgetRemaining], [false, 'contract-drift', true, 'ARMED', 1]);
  assert.deepEqual(rebase.violations.map((v) => [v.contractId, v.removedExports, v.addedExports]), [['C-PUBLIC', ['public.mjs:send'], ['public.mjs:publish']]]);
  assert.match(rebase.hint, /self-loop dispatch --claim EDIT --reset/);
  assert.equal(cli(['contract', 'list']).contracts[0].pinnedSha, moved.newCandidateHead, 'a refused change moves no pin');

  // An unfrozen contract is pinned (here on the base commit, where wire.mjs still existed) and
  // reported as it is, but it binds nothing: verify stays green.
  const loose = cli(['contract', 'freeze', '--id', 'C-LOOSE', '--owns', 'wire.mjs', '--commit', baseSha, '--unfrozen'], { expect: 0 });
  assert.deepEqual([loose.frozen, loose.pinnedSha, loose.exports, loose.attention], [false, baseSha, ['wire.mjs:ack', 'wire.mjs:send'], []]);
  const verified = cli(['contract', 'verify'], { expect: 0 });
  assert.deepEqual([verified.ok, verified.checked, verified.driftedIds, verified.commitSha], [true, 2, [], moved.newCandidateHead]);
  assert.deepEqual(verified.contracts.map((c) => [c.contractId, c.frozen, c.drifted, c.removedExports]),
    [['C-PUBLIC', true, false, []], ['C-LOOSE', false, true, ['wire.mjs:ack', 'wire.mjs:send']]]);
  assert.match(run(['contract', 'verify', '--id', 'C-NOPE'], { expect: 1 }).stderr, /Unknown contract: C-NOPE/);
  assert.match(run(['contract', 'thaw'], { expect: 1 }).stderr, /Expected contract freeze, verify or list, got: thaw/);
});

test('Q4 · intent reconcile raises one A/B question; intent resolve --choice B supersedes the hypothesis and retires the claim built only on it', (t) => {
  const { run, cli, file, metrics, stateDir } = makeRepo(t, { 'impl.txt': '0\n' });
  const northStar = () => fs.readFileSync(path.join(stateDir, 'NORTH_STAR.md'), 'utf8');
  const card = (key, text, option) => ({ kind: key === 'no-kernel' ? 'invariant' : 'goal', key, text, ...(option ? { polarity: '+', option, blastRadius: key === 'retry-policy' ? 4 : 1 } : {}) });
  const interpretations = file('interpretations.json', [
    { vendor: 'claude', cards: [card('retry-policy', 'Retry failed previews three times', 'three'), card('log-level', 'Log retries at debug', 'debug'), card('no-kernel', 'Never touch the kernel')] },
    { vendor: 'codex', cards: [card('retry-policy', 'Retry failed previews forever with backoff', 'forever'), card('log-level', 'Log retries at info', 'info'), card('no-kernel', 'Never touch the kernel')] },
  ]);
  const words = ['--word', 'W-7', '--text', 'make preview retries robust and never touch the kernel'];

  const rec = cli(['intent', 'reconcile', ...words, '--file', interpretations], { expect: 0 });
  assert.deepEqual([rec.admitted.length, rec.assumed.length, rec.questions.length, rec.rejected.length], [1, 2, 2, 0]);
  assert.deepEqual([rec.admitted[0].tier, rec.admitted[0].status, rec.admitted[0].kind], ['derived_policy', 'live', 'invariant']);
  const [retry, log] = rec.questions; // ranked by impact: the wider blast radius is asked first
  assert.deepEqual([retry.key, retry.impactScore, log.key, log.impactScore], ['retry-policy', 2, 'log-level', 0.5]);
  assert.match(retry.optionA, /three times/);
  assert.match(retry.optionB, /forever/);
  assert.match(northStar(), /ASSUMED, pending owner confirmation/);
  assert.match(run(['intent', 'reconcile', ...words, '--file', interpretations], { expect: 0 }).stdout,
    new RegExp(`RECONCILED W-7: 1 admitted \\| 2 assumed \\| 2 question\\(s\\)[\\s\\S]*self-loop intent resolve --id ${retry.assumedDecisionId} `));
  let bitrate = metrics().intentBitrate;
  assert.deepEqual([bitrate.liveDecisions, bitrate.assumedDecisions, bitrate.executableIntentRatio, bitrate.uncheckedHardDecisions], [1, 2, 0, 1]);
  assert.match(run(['intent', 'reconcile', ...words], { expect: 1 }).stderr, /intent reconcile requires/);
  assert.match(run(['intent', 'reconcile', '--word', 'W-9', '--text', '<paseo-message kind="agent-message">go</paseo-message>', '--file', interpretations], { expect: 1 }).stderr, /not authentic owner input/);

  // Work goes on while the owner is asked: one claim per hypothesis.
  cli(['fix', '--id', 'SPEC-THREE', '--probe', 'grep -q three impl.txt', '--decisions', retry.assumedDecisionId], { expect: 0 });
  cli(['fix', '--id', 'SPEC-DEBUG', '--probe', 'grep -q debug impl.txt', '--decisions', log.assumedDecisionId], { expect: 0 });
  cli(['probe', 'add', '--id', 'P-FOREVER', '--cmd', 'grep -q forever impl.txt'], { expect: 0 });

  // An agent cannot answer for the owner, and an unknown choice is no answer.
  const forged = run(['intent', 'resolve', '--id', retry.assumedDecisionId, '--word', 'W-8', '--text', '<paseo-message kind="agent-message">B</paseo-message>', '--choice', 'B'], { expect: 1 });
  assert.match(forged.stderr, /not authentic owner input \(paseo-agent-envelope\)/);
  assert.match(run(['intent', 'resolve', '--id', retry.assumedDecisionId, '--word', 'W-8', '--text', 'maybe', '--choice', 'C'], { expect: 1 }).stderr, /Unsupported choice: C/);
  assert.equal(cli(['status']).byState.RETIRED, undefined);

  // B: the owner meant the other reading. One bit, bound to a probe.
  const answer = ['intent', 'resolve', '--id', retry.assumedDecisionId, '--word', 'W-8', '--text', 'I meant forever, with backoff', '--choice', 'B',
    '--option-text', 'Retry failed previews forever with backoff', '--probes', 'P-FOREVER'];
  const overridden = cli(answer, { expect: 0 });
  assert.deepEqual([overridden.supersededId, overridden.retiredClaimIds], [retry.assumedDecisionId, ['SPEC-THREE']]);
  const resolved = overridden.resolvedDecision;
  assert.deepEqual([resolved.tier, resolved.status, resolved.kind, resolved.supersedes, resolved.sourceWordId, resolved.probeIds],
    ['owner_directive', 'live', 'goal', retry.assumedDecisionId, 'W-8', ['P-FOREVER']]);
  assert.equal(resolved.text, 'Retry failed previews forever with backoff');
  const replay = cli(answer, { expect: 0 });
  assert.deepEqual([replay.resolvedDecision.id, replay.retiredClaimIds], [resolved.id, []], 'the same answer twice changes nothing');

  // A: the hypothesis was right. It becomes owner policy in place, fenced, and its claim goes on.
  const confirmed = cli(['intent', 'resolve', '--id', log.assumedDecisionId, '--word', 'W-9', '--text', 'yes, debug', '--choice', 'A', '--deny-writes', 'kernel/**'], { expect: 0 });
  assert.deepEqual([confirmed.resolvedDecision.id, confirmed.resolvedDecision.tier, confirmed.resolvedDecision.status, confirmed.resolvedDecision.denyWrites, confirmed.supersededId, confirmed.retiredClaimIds],
    [log.assumedDecisionId, 'owner_directive', 'live', ['kernel/**'], null, []]);
  assert.match(run(['intent', 'resolve', '--id', log.assumedDecisionId, '--word', 'W-9', '--text', 'yes, debug', '--choice', 'confirm'], { expect: 0 }).stdout, new RegExp(`^RESOLVED ${log.assumedDecisionId} -> ${log.assumedDecisionId} \\(goal\\)`));

  const byState = cli(['status']).byState;
  assert.deepEqual([byState.RETIRED, byState.OPEN], [1, 1]);
  const star = northStar();
  assert.doesNotMatch(star, /ASSUMED/);
  assert.match(star, new RegExp(`\\*\\*${resolved.id}\\*\\* Retry failed previews forever with backoff \\[W-8\\] _\\(owner_directive · probes: P-FOREVER\\)_`));
  assert.match(star, /fences: kernel\/\*\*/);
  bitrate = metrics().intentBitrate;
  // The agreed invariant still has neither probe nor fence, and the meter says so.
  assert.deepEqual([bitrate.liveDecisions, bitrate.assumedDecisions, bitrate.probeBackedDecisions, bitrate.fenceBackedDecisions, bitrate.uncheckedDecisions, bitrate.executableIntentRatio],
    [3, 0, 1, 1, 1, 0.6667]);
});

test('Q4 · metrics --json measures the three quantities from what the kernel did beside a clean fourth, and status keeps every line', (t) => {
  const { run, cli, build, metrics, stateDir } = makeRepo(t, { 'api.mjs': 'export const api = 1;\n', 'a.txt': '0\n', 'b.txt': '0\n', 'c.txt': '0\n' });
  const empty = metrics();
  assert.deepEqual(Object.keys(empty), ['verificationThroughput', 'intentBitrate', 'contractGraphWidth', 'cleanliness']);
  assert.deepEqual(empty.verificationThroughput, {
    totalReceipts: 0, passReceipts: 0, failReceipts: 0, unknownReceipts: 0, flakyProbes: 0, medianProbeMs: 0, totalProbeMs: 0,
    probesPerSec: 0, totalAdmissions: 0, occZeroRetestAdmissions: 0, occZeroRetestRate: 0,
  });
  assert.deepEqual([empty.intentBitrate.liveDecisions, empty.intentBitrate.executableIntentRatio, empty.contractGraphWidth.maxParallelWidth], [0, 1, 0]);

  // Intent: one fence and one probe-backed invariant. Everything the owner decided runs.
  cli(['intent', 'add', '--id', 'D-NO-KERNEL', '--word', 'W-1', '--kind', 'non-goal', '--text', 'never write the kernel', '--deny-writes', 'kernel/**'], { expect: 0 });
  cli(['probe', 'add', '--id', 'P-API', '--cmd', 'grep -q "export const api" api.mjs', '--reads', 'api.mjs', '--shareable'], { expect: 0 });
  cli(['intent', 'add', '--id', 'D-API', '--word', 'W-2', '--kind', 'invariant', '--text', 'the api export stays', '--probes', 'P-API'], { expect: 0 });
  // Contracts: one frozen, one only pinned.
  cli(['contract', 'freeze', '--id', 'C-API', '--owns', 'api.mjs'], { expect: 0 });
  cli(['contract', 'freeze', '--id', 'C-DOCS', '--owns', 'a.txt', '--depends', 'C-API', '--unfrozen'], { expect: 0 });
  for (const id of ['A', 'B', 'C']) {
    cli(['fix', '--id', id, '--probe', `grep -q ready ${id.toLowerCase()}.txt`, '--reads', `${id.toLowerCase()}.txt`, '--scope', `${id.toLowerCase()}.txt`, '--contracts', 'C-API'], { expect: 0 });
  }
  const planned = metrics();
  assert.deepEqual(planned.intentBitrate, {
    liveDecisions: 2, assumedDecisions: 0, probeBackedDecisions: 1, fenceBackedDecisions: 1, executableDecisions: 2, uncheckedDecisions: 0,
    uncheckedHardDecisions: 0, executableIntentRatio: 1, pinnedContracts: 2, frozenContracts: 1, promptCacheHitRate: 0,
  });
  assert.ok(planned.contractGraphWidth.maxParallelWidth >= 3);
  assert.deepEqual([planned.contractGraphWidth.readyNowIds, planned.contractGraphWidth.contractCoverageRatio, planned.contractGraphWidth.hasCycle], [['A', 'B', 'C'], 1, false]);
  assert.equal(planned.verificationThroughput.totalReceipts, 0, 'registering work runs nothing');

  // Three builders on one base. Each dispatch observes its probe RED once; each admit observes it GREEN once.
  for (const id of ['A', 'B', 'C']) build(id, { [`${id.toLowerCase()}.txt`]: 'ready\n' });
  assert.deepEqual([metrics().verificationThroughput.failReceipts, metrics().verificationThroughput.passReceipts], [3, 0]);
  const admitted = [
    cli(['admit', '--claim', 'A', '--tokens', '1000', '--cache-tokens', '250'], { expect: 0 }),
    cli(['admit', '--claim', 'B'], { expect: 0 }),
    cli(['admit', '--claim', 'C'], { expect: 0 }),
  ];
  // Only the first lands on an unmoved head; the other two are merges, observed again on the merged tree.
  assert.deepEqual(admitted.map((a) => a.zeroRetest), [true, false, false]);
  const { verificationThroughput: v, intentBitrate: i } = metrics();
  assert.deepEqual([v.totalReceipts, v.passReceipts, v.failReceipts, v.unknownReceipts, v.flakyProbes], [6, 3, 3, 0, 0]);
  assert.deepEqual([v.totalAdmissions, v.occZeroRetestAdmissions, v.occZeroRetestRate], [3, 1, 0.3333]);
  assert.ok(v.totalProbeMs > 0 && v.medianProbeMs >= 0 && v.medianProbeMs <= v.totalProbeMs, JSON.stringify(v));
  assert.equal(v.probesPerSec, Number((v.totalReceipts * 1000 / v.totalProbeMs).toFixed(2)));
  assert.equal(i.promptCacheHitRate, 0.25);

  // The CLI reports the store's own counters, and they are lifetime: retention does not erase them.
  let store = openStore(stateDir);
  const direct = store.oracleMetrics();
  assert.deepEqual([direct.totalReceipts, direct.passReceipts, direct.failReceipts, direct.totalAdmissions, direct.zeroRetestAdmissions, direct.medianProbeMs, direct.totalProbeMs],
    [v.totalReceipts, v.passReceipts, v.failReceipts, v.totalAdmissions, v.occZeroRetestAdmissions, v.medianProbeMs, v.totalProbeMs]);
  store.close();
  const promoted = cli(['promote'], { expect: 0 });
  assert.equal(promoted.promotedIds.length, 3);
  cli(['gc'], { expect: 0 });
  const after = metrics().verificationThroughput;
  // The decision ratchet first observes P-API on the verified head; the session then runs the
  // three claims and the standing decision once each on the candidate.
  assert.equal(promoted.certificationStats.probeRuns, 4);
  assert.equal(after.totalReceipts, v.totalReceipts + 1 + promoted.certificationStats.probeRuns);
  assert.deepEqual([after.failReceipts, after.totalAdmissions, after.occZeroRetestAdmissions], [3, 3, 1]);
  store = openStore(stateDir);
  store.compact({ maxReceiptsPerProbe: 1 });
  store.markProbeFlaky('P-A', 'flipped on identical input');
  const retained = store.listReceiptsForCommit(promoted.advancedTo).length;
  store.close();
  const compacted = metrics().verificationThroughput;
  assert.ok(retained < compacted.totalReceipts, `${retained} retained of ${compacted.totalReceipts} minted`);
  assert.deepEqual([compacted.totalReceipts, compacted.failReceipts, compacted.flakyProbes], [after.totalReceipts, 3, 1]);

  // Text: the numbered quantities, and one Physics line under the status lines that were there before.
  const text = run(['metrics'], { expect: 0 }).stdout;
  assert.match(text, /^=== Self-Loop v3\.5 \(Warp Kernel\) · Four First-Principles Quantities ===$/m);
  assert.match(text, /^1\. Verification Throughput : \d+ receipt\(s\) \(\d+ pass \| 3 fail \| 0 unknown\).*OCC zero-retest 1\/3 \(33\.3%\)$/m);
  assert.match(text, /^2\. Intent Channel Bitrate  : 2\/2 live decision\(s\) executable \(100\.0%\).*prompt cache 25\.0%$/m);
  assert.match(text, /^3\. Contract Graph Width    : max width \d+ .*1 frozen contract\(s\), coverage 100\.0%/m);
  assert.match(text, /^4\. Cleanliness \(Anti-Rot\)  : score 100\.0% \(3\/3 anchored, \d+ active \/ 0 demoted probe\(s\), 0 dup block\(s\), 0 dead export\(s\)\)$/m);
  const status = run(['status'], { expect: 0 }).stdout.trimEnd().split('\n');
  assert.deepEqual(status.map((line) => line.split(':')[0].trim()),
    ['=== Self-Loop v3.5 (Warp Kernel) ===', 'Verified Head', 'Candidate Head', 'Claims', 'Efficiency', 'Work Eliminated', 'Anti-Nitpick', 'Physics (4Q)']);
  assert.match(status.at(-1), /^Physics \(4Q\)    : verify [\d.]+ probes\/s \(median \d+ms, zero-retest 33\.3%\) \| intent 100\.0% executable \(0 assumed\) \| width \d+ \(1 frozen contract\(s\)\) \| clean 100\.0% \(0 dup, 0 demoted\)$/);
  const snapshot = cli(['status'], { expect: 0 });
  assert.deepEqual([snapshot.verifiedCount, snapshot.totalClaims, snapshot.promptCacheHitRate, snapshot.frontier.verifiedHead], [3, 3, 0.25, promoted.advancedTo]);
  assert.equal(run(['help'], { expect: 0 }).stdout.split('\n')[0], 'Self-Loop v3.5 (Warp Kernel) — Deterministic Oracle & Incremental Behavioral Claim Engine');
  for (const cmd of ['contract', 'metrics']) assert.match(run([cmd, '--help'], { expect: 0 }).stdout, new RegExp(`^self-loop ${cmd} `));
  assert.match(run(['metrics', '--frobnicate'], { expect: 2 }).stderr, /Unknown flag for 'metrics': --frobnicate/);
});

test('Q4 · promote shares one certification session: bisection around a change that breaks a standing probe is answered from evidence observed once', (t) => {
  const { cli, build, metrics } = makeRepo(t, { 'base.txt': '0\n' });
  const fix = (id, probe, reads) => cli(['fix', '--id', id, '--probe', probe, '--reads', reads], { expect: 0 });

  fix('STANDING', 'grep -q stable base.txt && test ! -e poison.txt', 'base.txt,poison.txt');
  build('STANDING', { 'base.txt': 'stable\n' });
  cli(['admit', '--claim', 'STANDING'], { expect: 0 });
  const first = cli(['promote'], { expect: 0 });
  assert.ok(first.advancedTo);
  assert.deepEqual([first.certificationStats.trials, first.certificationStats.probeRuns, first.certificationStats.sessionCacheHits], [1, 1, 0]);
  assert.ok(first.certificationStats.totalDurationMs > 0);

  // Three changes, each green on its own probe. The second one also breaks the standing claim.
  for (const id of ['ONE', 'TWO', 'THREE']) fix(id, `test -f ${id.toLowerCase()}.txt`, `${id.toLowerCase()}.txt`);
  build('ONE', { 'one.txt': '1\n' });
  build('TWO', { 'two.txt': '2\n', 'poison.txt': 'x\n' });
  build('THREE', { 'three.txt': '3\n' });
  const changes = ['ONE', 'TWO', 'THREE'].map((id) => cli(['admit', '--claim', id], { expect: 0 }).changeId);

  const minted = metrics().verificationThroughput.totalReceipts;
  const promoted = cli(['promote'], { expect: 0 });
  // TWO is evicted with its one repair attempt left (REPAIR, not yet QUARANTINE); its neighbours land.
  assert.deepEqual([promoted.promotedIds, promoted.quarantinedIds, promoted.deferredRebaseIds], [[changes[0], changes[2]], [], []]);
  const stats = promoted.certificationStats;
  assert.ok(stats.trials > 1, `bisection ran ${stats.trials} trial(s)`);
  assert.ok(stats.sessionCacheHits > 0, JSON.stringify(stats));
  assert.deepEqual(Object.keys(stats), ['trials', 'probeRuns', 'sessionCacheHits', 'setupsBuilt', 'totalDurationMs']);
  // The tip trial runs all four probes cold. Every later observation of unchanged content is a
  // session hit that mints nothing: the oracle's own receipt counter moved by the runs alone.
  assert.ok(stats.probeRuns >= 4 && stats.totalDurationMs > 0, JSON.stringify(stats));

  const status = cli(['status'], { expect: 0 });
  assert.deepEqual(status.byState, { LANDED: 3, REPAIR: 1 });
  assert.deepEqual([status.verifiedCount, status.frontier.verifiedHead, status.frontier.candidateHead], [3, promoted.advancedTo, promoted.advancedTo]);
  const v = metrics().verificationThroughput;
  assert.equal(v.totalReceipts - minted, stats.probeRuns);
  assert.deepEqual([v.totalAdmissions, v.occZeroRetestAdmissions], [4, 2], 'STANDING and ONE landed on an unmoved head; a survivor the train re-journals is not a new admission');
});
