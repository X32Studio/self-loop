import test from 'node:test';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { firings, undiagnosedAlarms } from '../scripts/lib/diagnosis.mjs';
import { buildAlarmContext, readNormalEntry } from '../scripts/lib/normal-entry-source.mjs';
import { normalOpportunities } from '../scripts/lib/normal-entry.mjs';
import { parseRows } from '../scripts/trajectory.mjs';
import { put, json, jsonl, status, world } from './fixture.mjs';
import { phase } from './loop-world-fixture.mjs';
import { pkg, planText, judgeRow } from './plan-world-fixture.mjs';

const detector = '32c9634ed2457e47e1e12f4a3d4e59a337a3472a', stamp = '2026-11-22T00:00:00Z';
const trajectoryPath = 'metrics/trajectory.jsonl', stallPath = 'metrics/alarms.jsonl', manifestPath = 'evidence/normal-entry/manifest.json';
const alarmKey = 'ci-not-green:v1:1', stallKey = 'stall:v1:2026-11-22T00:00:00Z';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const occurrenceId = (repo, ph, origin, key, pub, lineHash) => 'alarm-' + hash(JSON.stringify([repo, ph, origin, key, pub, lineHash]));
const copy = value => structuredClone(value);
const section = text => text.match(/^Normal opportunities:[^\n]*(?:\n  [^\n]*)*/m)?.[0];
const stallRaw = (extra = {}) => ({ type: 'stall', key: stallKey, time: stamp, phase: 'v1', since: stamp, source: 'fixture', hours: 24, threshold: 12, unsettled: true, by: 'tick', onStall: 'report', action: 'report', ...extra });
const keyPart = (item, idx) => JSON.parse(item.logicalKey)[idx];
const line = extra => judgeRow(1, { time: stamp, ci: 'failure', commit: 'a'.repeat(40), ...extra });
const current = p => p.items.filter(i => i.current);
const alarmItems = p => p.items.filter(i => keyPart(i, 1) === 'alarm');
const versions = p => p.items.map(i => i.version).sort();
const byKind = (p, kind) => current(p).find(i => keyPart(i, 1) === kind);
const byId = (p, version) => p.items.find(i => i.version === version);
const tombstone = (orig, predecessor) => ({ ...copy(orig), operation: 'delete', source: null, predecessor });
const expect = (actual, fields) => { for (const [k, v] of Object.entries(fields)) assert.deepEqual(actual[k], v, k); };
const hasReason = (p, code) => assert.ok(p.items.some(i => i.reason === code) || p.diagnostics.some(d => d.code === code), `${code}: ${JSON.stringify(p)}`);
const state = (p, item = alarmItems(p).at(-1)) => {
  const rows = p.alarmStates.filter(s => s.version === item.version);
  assert.ok(rows.length === 1 && rows[0].evaluatedAtCut === p.currentCut);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['applicability', 'diagnosis', 'evaluatedAtCut', 'identityBasis', 'occurrenceId', 'reason', 'successorOccurrenceId', 'version']);
  return rows[0];
};
const checkState = (p, fields, item) => expect(state(p, item), fields);
const checkUnverified = (p, reason, item, extra = {}) => { checkState(p, { occurrenceId: null, identityBasis: 'unverified', applicability: 'unknown', ...extra }, item); hasReason(p, reason); };
const checkV1Only = (p, expVersions, expItems) => { assert.ok(p.schema === 'normal-entry-projection/v1' && !Object.hasOwn(p, 'alarmStates')); if (expVersions) assert.deepEqual(versions(p), expVersions); if (expItems) assert.deepEqual(p.items, expItems); hasReason(p, 'bad_type'); };
const checkVersionsStatus = (p, exp, statusVal = 'reconciled') => { assert.deepEqual(versions(p), versions(exp)); assert.ok(p.items.every(i => i.status === statusVal)); };

function fixture(t) {
  const base = world(t, { clock: stamp }), loadDir = join(base.dir, 'load');
  const run = (entry, args) => base.run(args, { entry, extraEnv: { SELF_LOOP_LOAD_DIR: loadDir } });
  const commit = (repo, message = 'Fixture publication') => base.commit(repo, message, stamp);
  const p = phase({ ...base, commit, repo: (path, files) => base.repo(path, files, stamp), run }, 'normal', { files: { FIXTURE_ID: base.dir + '\n' } });
  base.register([{ name: 'normal', records: p.records }], []);
  const putAll = files => { for (const [k, v] of Object.entries(files)) put(p.records, k, v); return commit(p.records); };
  const baseline = putAll({
    'records.json': json({ extraKinds: [{ kind: 'Normal-entry inventory', path: 'evidence/normal-entry/', changes: 'editable' }, { kind: 'Plan', path: 'plans/PL-NNNN.md', changes: 'immutable', citedAs: 'PL-NNNN' }] }),
    'decisions/D-0031.md': '# D-0031\n\nstatus: active\nby: owner\n',
    'plans/PL-0001.md': planText('PL-0001', [pkg('independent', { round: 2, authority: 'D-0031' })]),
    'owner/answers.jsonl': jsonl({ batch: 'B-0001', time: stamp, words: '同意甲，暂缓乙', outcome: 'as-recommended' }),
  });
  const identity = `git-root:${base.git(p.records, 'rev-list', '--max-parents=0', 'HEAD')}`;
  let manifest = { schema: 'normal-entry-manifest/v1', repo: identity, baseline, phase: 'v1', inventory: [], dispositions: [] };
  const head = () => base.git(p.records, 'rev-parse', 'HEAD'), putC = (path, body) => putAll({ [path]: body }), rmC = path => { rmSync(join(p.records, path)); return commit(p.records); };
  const pointer = (path, phrase, revision = head(), selector = { type: 'document' }) => {
    const bytes = execFileSync('git', ['-C', p.records, 'show', `${revision}:${path}`], { encoding: null });
    const end = selector.type === 'document' ? bytes.length : (bytes.indexOf(10) < 0 ? bytes.length : bytes.indexOf(10)) - (bytes[bytes.indexOf(10) - 1] === 13 ? 1 : 0);
    const start = bytes.indexOf(Buffer.from(phrase)), clauseRange = [start, start + Buffer.byteLength(phrase)];
    assert.ok(start >= 0, 'fixture phrase exists');
    if (selector.type === 'answer') selector = { ...selector, lineSha256: hash(bytes.subarray(0, end)) };
    return { repo: identity, revision, path, selector, entryRange: [0, end], clauseRange, blobSha256: hash(bytes), clauseSha256: hash(bytes.subarray(...clauseRange)) };
  };
  const row = (clauseId = 'alpha', phrase = '同意甲') => ({ kind: 'answer_clause', entryId: 'answer-one', clauseId, path: 'owner/answers.jsonl', operation: 'upsert', source: pointer('owner/answers.jsonl', phrase, head(), { type: 'answer', batch: 'B-0001', time: stamp, occurrence: 0 }), predecessor: null });
  const publish = (patch = {}) => { Object.assign(manifest, patch); return putC(manifestPath, json(manifest)); };
  const setV2 = (inventory, dispositions) => publish({ schema: 'normal-entry-manifest/v2', inventory, ...(dispositions !== undefined ? { dispositions } : {}) });
  const cli = (entry = 'next') => status(run('self-loop.mjs', [entry, '--config', p.config]), 0);
  const episodes = new Map(), ledger = (rows, path = trajectoryPath) => putC(path, rows.map(r => typeof r === 'string' ? r : JSON.stringify(r)).join('\n') + '\n');
  const context = (revision = head()) => {
    let fs = [], validation = 'valid', undiagnosedKeys = [];
    try { if (base.git(p.records, 'ls-tree', revision, '--', trajectoryPath)) fs = firings(parseRows(base.git(p.records, 'show', `${revision}:${trajectoryPath}`))); } catch { validation = 'unknown'; }
    try { undiagnosedKeys = undiagnosedAlarms(p.records, revision, 'v1').map(a => a.key); } catch { validation = 'unknown'; }
    return buildAlarmContext({ records: p.records, revision, phase: 'v1', detectorRevision: detector, trajectory: { validation, firings: fs, undiagnosedKeys }, stall: { validation: 'valid', currentKey: episodes.has(stallKey) ? stallKey : null } });
  };
  const project = async (ctx = undefined, { rev = head(), due = false } = {}) => {
    const blockers = { open: ['core:open (R-0001)'], shelved: ['core:shelved (R-0001)'] };
    const result = normalOpportunities(await readNormalEntry({ records: p.records, revision: rev, phase: 'v1', alarmContext: ctx === undefined ? context(rev) : ctx, cadence: { due, stateIdentity: hash('cadence') }, blockers }));
    assert.strictEqual(result.blockers, blockers);
    return result;
  };
  const pubProj = (patch = {}, ctx = undefined) => { publish(patch); return project(ctx); };
  const check = async expected => {
    const next = cli(), start = cli('start');
    assert.ok(/Normal opportunities:/.test(next) && section(start) === section(next) && /independent/.test(next));
    const result = await project();
    if (expected) assert.equal(result.state, expected, JSON.stringify(result));
    return result;
  };
  let ev = 0;
  const evidence = () => Object.fromEntries(['rationale', 'ruling', 'consumer'].map((k, n) => { const path = `evidence/normal-entry/public-${k}-${ev += n === 0 ? 1 : 0}.json`; putC(path, json({ passage: `${k} fixture evidence; no semantic admission claim` })); return [k, pointer(path, `${k} fixture evidence`)]; }));
  const disposition = (item, refs, overrides = {}) => ({ id: 'd-' + item.version.slice(0, 12), version: item.version, source: item.source, outcome: 'NO_CHANGE', ...refs, decision: 'withhold', task: null, reason: 'Wait for actual authorized consumer acknowledgment', ...overrides });
  const alarm = (raw, key = alarmKey, publication, origin = 'trajectory', occurrence = 0, revision = head()) => {
    const path = origin === 'trajectory' ? trajectoryPath : stallPath, bytes = Buffer.from(base.git(p.records, 'show', `${revision}:${path}`) + '\n'), rawLine = typeof raw === 'string' ? raw : JSON.stringify(raw);
    let start = -1, from = 0;
    for (let n = 0; n <= occurrence; n++) { start = bytes.indexOf(Buffer.from(rawLine), from); from = start + Buffer.byteLength(rawLine); }
    assert.ok(start >= 0);
    const entryId = occurrenceId(identity, 'v1', origin, key, publication, hash(rawLine));
    episodes.set(key, entryId);
    return { kind: 'alarm', path, entryId, clauseId: 'alarm', operation: 'upsert', predecessor: null, source: { repo: identity, revision, path, selector: { type: 'alarm', origin, key, lineSha256: hash(rawLine), occurrence, detectorRevision: detector }, entryRange: [start, from], clauseRange: [start, from], blobSha256: hash(bytes), clauseSha256: hash(rawLine) } };
  };
  const diagnose = ({ time = stamp, phase: diagPhase = 'v1', bodyOnly = false } = {}) => {
    const record = 'rounds/0002-reviewer-diagnosis.md', prior = base.git(p.records, 'show', 'HEAD:metrics/handoffs.jsonl');
    return putAll({ [record]: `# Diagnosis\n${bodyOnly ? '' : `alarms: ${alarmKey}\n`}## Report (verbatim)\nalarms: ${alarmKey}\n`,
      'metrics/handoffs.jsonl': prior + '\n' + jsonl({ id: 'R-0002-reviewer-diagnosis', round: 2, phase: diagPhase, role: 'reviewer', step: 'reviewer-diagnosis', time, view: head(), attempt: 1, record, files: [record], product: { base: p.initial, commit: p.initial }, agent: { runner: 'claude', model: 'fixture-reviewer' }, audit: { violations: 0 } }) });
  };
  return { ...base, ...p, commit, run, baseline, identity, head, putAll, putC, rmC, pointer, row, publish, setV2, cli, project, pubProj, check, evidence, disposition, ledger, alarm, context, diagnose, get manifest() { return manifest; }, set manifest(v) { manifest = v; } };
}

async function pending(t) { const f = fixture(t), raw = line(), publication = f.ledger([raw]); f.setV2([f.alarm(raw, alarmKey, publication)]); return { f, raw, publication }; }
async function account(f) { const p = await f.project(), refs = f.evidence(); return f.pubProj({ dispositions: p.items.map(i => f.disposition(i, refs)) }); }
const rebind = (f, raw, key, pub, pred, origin = 'trajectory', occ = 0) => f.pubProj({ inventory: [{ ...f.alarm(raw, key, pub, origin, occ), predecessor: pred }] });
function assertActorBlocked(f, taskName) {
  const blocked = f.run('call.mjs', [f.config, 'actor', '--round', '2', '--task', put(f.dir, taskName, 'features: F-0003\nRun the admitted bounded package.\n'), '--dry-run']);
  assert.ok(blocked.status === 7 && /diagnos|alarm/i.test(blocked.stdout + blocked.stderr));
}
async function assertLineShiftAmbiguous(f, key, pub, selected, mutations, initialVersion) {
  for (const rows of mutations) {
    const prev = current(await f.project())[0];
    f.ledger(rows);
    const p = await rebind(f, selected, key, pub, prev.version), cur = current(p)[0];
    assert.equal(cur.status, 'unknown');
    checkState(p, { occurrenceId: null, reason: 'alarm_identity_ambiguous' }, cur);
  }
  assert.ok(byId(await f.project(), initialVersion));
}

test('AE01 AE12 AE14: normal next/start retain diagnosis, ready work and one event/cadence packet', async t => {
  const { f } = await pending(t), p = await f.check('pending'), before = f.git(f.records, 'status', '--porcelain');
  checkState(p, { occurrenceId: f.manifest.inventory[0].entryId, identityBasis: 'source', applicability: 'active', diagnosis: 'required', successorOccurrenceId: null, reason: 'alarm_active' });
  expect(p.items[0], { status: 'pending', reason: 'absent' });
  assert.ok(p.schema === 'normal-entry-projection/v2' && /alarms need diagnosis:.*ci-not-green:v1:1/.test(f.cli()) && ['admitted', 'launchAuthority', 'launchAck', 'clean'].every(k => !Object.hasOwn(p, k)));
  assert.deepEqual((await f.project(undefined, { due: true })).packet.tags, ['event', 'cadence']);
  f.cli('start');
  assert.equal(f.git(f.records, 'status', '--porcelain'), before);
});

test('E01 AE02 AE06 AE16 SOL-001: same-second duplicate changes canonical coverage; later diagnosis does not cure ambiguity', async t => {
  for (const later of [false, true]) await t.test(String(later), async () => {
    const { f, raw, publication } = await pending(t);
    f.diagnose({ time: later ? '2026-11-22T00:00:01Z' : stamp });
    assert.deepEqual(undiagnosedAlarms(f.records, f.head(), 'v1'), []);
    const a = await f.check();
    checkState(a, { diagnosis: 'covered', applicability: 'active' });
    assert.equal(a.items[0].status, 'pending');
    f.ledger([raw, raw]);
    assert.deepEqual([firings(parseRows(f.git(f.records, 'show', `HEAD:${trajectoryPath}`))).filter(x => x.key === alarmKey).map(x => x.row), undiagnosedAlarms(f.records, f.head(), 'v1').length], [[1, 1], later ? 0 : 2]);
    const stale = await f.project();
    expect(stale.items[0], { status: 'unknown', reason: 'stale_inventory' });
    assert.equal(state(stale).occurrenceId, state(a).occurrenceId);
    const b = await rebind(f, raw, alarmKey, publication, a.items[0].version, 'trajectory', 1), item = current(b)[0];
    checkUnverified(b, 'alarm_identity_ambiguous', item, { diagnosis: 'unknown', successorOccurrenceId: null, reason: 'alarm_identity_ambiguous' });
    assert.ok(item.status === 'unknown' && current(await f.pubProj({ dispositions: [f.disposition(item, f.evidence())] }))[0].status === 'unknown');
  });
});

test('E02 AE06 AE07: duplicate inventory deduplicates, exact accounting and pinned reads remain stable', async t => {
  const f = fixture(t), raw = line(), pub = f.ledger([raw]), row = (f.diagnose(), f.alarm(raw, alarmKey, pub));
  f.setV2([row, copy(row)]);
  expect((await f.project()).accounting, { uniqueVersions: 1, duplicateOccurrences: 1, inputOccurrences: 2 });
  const p = await account(f), cut = f.head();
  expect(p.accounting, { uniqueVersions: 1, duplicateOccurrences: 3, inputOccurrences: 4 });
  assert.deepEqual([p.items[0].status, state(p).diagnosis], ['reconciled', 'covered']);
  for (const act of [() => {}, () => f.putC('design/unrelated.md', '# Other work\n'), () => { put(f.records, manifestPath, '{broken'); f.git(f.records, 'add', manifestPath); put(f.records, trajectoryPath, 'working-only'); }]) {
    act();
    assert.deepEqual(await f.project(undefined, { rev: cut }), p);
  }
});

test('E03 AE03 AE17: deletion/readdition starts new episode and merge defines P without side-branch substitution', async t => {
  await t.test('deletion-readdition', async () => {
    const { f, raw } = await pending(t), a = await account(f), original = copy(f.manifest.inventory[0]);
    f.publish({ inventory: [tombstone(original, a.items[0].version)] });
    f.rmC(trajectoryPath);
    const added = f.alarm(raw, alarmKey, f.ledger([raw])), p = await f.pubProj({ inventory: [...f.manifest.inventory, added] }), item = current(p).find(i => i.source !== null);
    assert.ok(added.entryId !== original.entryId && byId(p, a.items[0].version) && item.status === 'pending' && state(p, item).occurrenceId === added.entryId);
  });
  await t.test('first-parent-merge-P', async () => {
    const f = fixture(t), raw = line();
    f.git(f.records, 'switch', '-qc', 'source-side');
    const side = f.ledger([raw]);
    f.git(f.records, 'switch', '-q', 'main');
    f.putC('design/main.md', '# Main\n');
    f.git(f.records, 'merge', '--no-ff', '-qm', 'Publish source through merge', 'source-side');
    const pub = f.head();
    f.setV2([f.alarm(raw, alarmKey, pub)]);
    const occ = state(await f.project()).occurrenceId;
    assert.ok(occ === occurrenceId(f.identity, 'v1', 'trajectory', alarmKey, pub, hash(JSON.stringify(raw))) && occ !== occurrenceId(f.identity, 'v1', 'trajectory', alarmKey, side, hash(JSON.stringify(raw))));
  });
});

test('E04 AE03 AE07: line shift and upstream change remain ambiguous after revert within selected-line episode', async t => {
  for (const [label, mk] of [
    ['single-line-shift', async () => { const { f, raw, publication } = await pending(t); return { f, key: alarmKey, pub: publication, selected: raw, muts: [[line({ round: 9, ci: 'success' }), raw], [raw]] }; }],
    ['upstream-evidence-shift', async () => { const f = fixture(t), rows = [1, 2, 3].map(round => line({ round, area: 'core', ci: 'success' })), key = 'area-rounds:v1:core', pub = f.ledger(rows); f.setV2([f.alarm(rows[2], key, pub)]); return { f, key, pub, selected: rows[2], muts: [[line({ round: 9, area: 'core', ci: 'success' }), rows[1], rows[2]], rows] }; }],
  ]) await t.test(label, async () => { const { f, key, pub, selected, muts } = await mk(), a = await f.project(); assert.equal(state(a).applicability, 'active'); await assertLineShiftAmbiguous(f, key, pub, selected, muts, a.items[0].version); });
});

test('E05 AE03 AE08: two keys on one row distinguish supersession; cross-phase collision is ambiguous', async t => {
  await t.test('supersession', async () => {
    const f = fixture(t), rows = [1, 2, 3, 4].map(round => line({ round, area: '中文 area', ci: round === 4 ? 'failure' : 'success' })), key = 'area-rounds:v1:中文 area', pub = f.ledger(rows);
    f.setV2([f.alarm(rows[3], key, pub), f.alarm(rows[3], 'ci-not-green:v1:4', pub)]);
    const a = await f.project();
    assert.ok(a.items.length === 2 && new Set(a.alarmStates.map(s => s.occurrenceId)).size === 2 && a.alarmStates.every(s => s.applicability === 'active'));
    rows.push(line({ round: 5, area: '中文 area', ci: 'success' }));
    const successor = f.alarm(rows[4], key, f.ledger(rows)), old = f.manifest.inventory[0], oldVer = a.items.find(i => keyPart(i, 3) === old.entryId).version, b = await f.pubProj({ inventory: [tombstone(old, oldVer), successor] });
    checkState(b, { applicability: 'superseded', successorOccurrenceId: successor.entryId, diagnosis: 'not_applicable' }, byId(b, oldVer));
    assert.equal(current(b).find(i => i.source !== null && keyPart(i, 3) === successor.entryId).status, 'pending');
  });
  await t.test('cross-phase-collision', async () => {
    const f = fixture(t), rows = [...[1, 2, 3].map(round => line({ round, area: 'other:core', ci: 'success' })), ...[1, 2, 3].map(round => line({ round, phase: 'v1:other', area: 'core', ci: 'success' }))], key = 'area-rounds:v1:other:core';
    assert.equal(firings(parseRows(rows.map(r => JSON.stringify(r)).join('\n'))).filter(a => a.key === key).length, 2);
    f.setV2([f.alarm(rows[2], key, f.ledger(rows))]);
    checkState(await f.project(), { occurrenceId: null, applicability: 'unknown', reason: 'alarm_identity_ambiguous' });
  });
});

test('E06 AE06 AE09 AE17: stall duplicates preserve episode; conflicting bytes and restore require new occurrence', async t => {
  const f = fixture(t), raw = stallRaw(), pub = f.ledger([raw], stallPath);
  f.setV2([f.alarm(raw, stallKey, pub, 'stall')]);
  const original = f.manifest.inventory[0].entryId;
  for (const rows of [[raw, raw], [raw]]) { const prev = current(await f.project())[0].version; f.ledger(rows, stallPath); checkState(await rebind(f, raw, stallKey, pub, prev, 'stall'), { occurrenceId: original, applicability: 'active', diagnosis: 'not_applicable' }); }
  f.ledger([raw, stallRaw({ hours: 25 })], stallPath);
  hasReason(await rebind(f, raw, stallKey, pub, current(await f.project())[0].version, 'stall'), 'alarm_identity_ambiguous');
  const row = f.alarm(raw, stallKey, f.ledger([raw], stallPath), 'stall');
  assert.ok(row.entryId !== original && current(await f.pubProj({ inventory: [...f.manifest.inventory, row] })).find(i => keyPart(i, 3) === row.entryId).status === 'pending');
});

test('E07 E08 SOL-002 AE05 AE15: invalid keyed states are total; invalid successor never borrows identity', async t => {
  const { f } = await pending(t), a = await account(f), original = copy(f.manifest.inventory[0]), bad = { ...copy(original), predecessor: a.items[0].version };
  bad.source.blobSha256 = '0'.repeat(64);
  const p = await f.pubProj({ inventory: [bad, { kind: 'alarm', entryId: 'bad', clauseId: 'alarm', path: trajectoryPath, operation: 'upsert', source: null, predecessor: null }, null] });
  assert.equal(p.alarmStates.length, alarmItems(p).length);
  for (const item of current(p)) { checkState(p, { occurrenceId: null, identityBasis: 'unverified', applicability: 'unknown', diagnosis: 'unknown', successorOccurrenceId: null }, item); assert.equal(item.status, 'unknown'); }
  for (const code of ['bad_digest', 'bad_pointer']) hasReason(p, code);
  assert.equal(state(p, byId(p, a.items[0].version)).occurrenceId, original.entryId);
});

test('E09 AE04 AE17: explicit source-null tombstone reconciles without current context, unlike invalid chain', async t => {
  for (const remove of [false, true]) await t.test(String(remove), async () => {
    const { f } = await pending(t), a = await f.project(), original = copy(f.manifest.inventory[0]);
    f.publish({ inventory: [tombstone(original, a.items[0].version)] });
    if (remove) f.rmC(trajectoryPath);
    let p = await f.project(null), tomb = current(p)[0];
    expect(tomb, { status: 'pending', reason: 'deletion_review' });
    checkState(p, { occurrenceId: original.entryId, identityBasis: 'predecessor', applicability: 'inactive', diagnosis: 'not_applicable', reason: 'alarm_inactive' }, tomb);
    p = await f.pubProj({ dispositions: [f.disposition(tomb, f.evidence())] }, null);
    assert.deepEqual([current(p)[0].status, byId(p, a.items[0].version).status], ['reconciled', 'pending']);
    if (!remove) assert.equal(undiagnosedAlarms(f.records, f.head(), 'v1').length, 1);
    f.manifest.inventory[0].predecessor = 'f'.repeat(64);
    hasReason(await f.pubProj({}, null), 'broken_chain');
  });
});

test('E10 E11 AE04 AE05 AE12: missing source/context and noncurrent proof preserve identity without deleting current', async t => {
  await t.test('missing-and-injected-context', async () => {
    const { f } = await pending(t), a = await account(f);
    for (const ctx of [null, { ...f.context(), revision: 'f'.repeat(40) }, { ...f.context(), phase: 'other' }, { ...f.context(), detectorRevision: 'f'.repeat(40) }, { ...f.context(), trajectory: { ...f.context().trajectory, validation: 'unknown' } }]) {
      const p = await f.project(ctx);
      expect(p.items[0], { status: 'unknown', reason: 'alarm_context_unknown' });
      assert.equal(state(p).occurrenceId, state(a).occurrenceId);
    }
    f.rmC(trajectoryPath);
    const p = await f.project(null);
    expect(p.items[0], { status: 'unknown', reason: 'source_unavailable' });
    assert.deepEqual([state(p).occurrenceId, p.accounting.tombstones], [state(a).occurrenceId, []]);
  });
  await t.test('noncurrent-exact-accounting', async () => {
    const { f, raw, publication } = await pending(t), a = await account(f);
    f.putC('design/rebind.md', '# Rebind\n');
    const p = await rebind(f, raw, alarmKey, publication, a.items[0].version), nonCur = await f.project(null), historical = byId(nonCur, a.items[0].version);
    assert.deepEqual([p.items.length, historical.status, state(nonCur, historical).reason, current(nonCur)[0].status], [2, 'reconciled', 'alarm_context_unknown', 'unknown']);
  });
});

async function v1Accounted(t) { const f = fixture(t); f.publish({ inventory: [f.row()] }); return { f, a: await account(f) }; }
async function setupMigration(t) {
  const { f, a: m1 } = await v1Accounted(t), raw = line();
  assert.ok(m1.schema === 'normal-entry-projection/v1' && !Object.hasOwn(m1, 'alarmStates'));
  f.setV2([...f.manifest.inventory, f.alarm(raw, alarmKey, f.ledger([raw]))]);
  const m2 = await account(f), saved = copy(f.manifest), m3cut = f.publish({ ...copy(saved), schema: 'normal-entry-manifest/v1', inventory: [f.row('rejected')], dispositions: [] }), m3 = await f.check('unknown');
  assert.ok(m2.items.every(i => i.status === 'reconciled') && current(m3).every(i => i.reason === 'unsupported_downgrade'));
  assert.deepEqual([versions(m3), m3.accounting, m3.schema], [versions(m2), m2.accounting, 'normal-entry-projection/v2']);
  expect(m3.diagnostics.find(d => d.scope === 'manifest' && d.code === 'unsupported_downgrade'), { scope: 'manifest', subject: 'inventory', provenance: [{ revision: m3cut, path: manifestPath, selector: '/schema' }] });
  return { f, saved, m2 };
}

test('E12 E14 SOL-003 AE10 AE14 AE17: M1..M4 downgrade rejection, omission, deletion and cut/baseline recovery', async t => {
  await t.test('E12-withdrawal-and-omission', async () => {
    const { f, saved, m2 } = await setupMigration(t);
    f.publish({ ...saved, dispositions: [] });
    const m4 = await f.check('pending');
    checkVersionsStatus(m4, m2, 'pending');
    assert.ok(m4.items.every(i => i.reason === 'absent') && !m4.diagnostics.some(d => d.code === 'unsupported_downgrade'));
    checkVersionsStatus(await f.pubProj(copy(saved)), m2);
    hasReason(await f.pubProj({ inventory: [saved.inventory[0]] }), 'inventory_omission');
  });
  await t.test('E14-deletion-and-baseline-recovery', async () => {
    const { f, saved, m2 } = await setupMigration(t);
    f.rmC(manifestPath);
    const deleted = await f.check('unknown');
    assert.deepEqual([deleted.schema, versions(deleted)], ['normal-entry-projection/v2', versions(m2)]);
    hasReason(deleted, 'unsupported_downgrade');
    f.publish(copy(saved));
    checkVersionsStatus(await f.check(), m2);
    hasReason(await f.project(undefined, { rev: 'f'.repeat(40) }), 'missing_cut');
    for (const patch of [{ baseline: f.head() }, copy(saved)]) hasReason(await f.pubProj(patch), 'baseline_reset');
  });
});

test('E13 AE05 AE15 AE17: malformed v2 stays v1 while valid empty or invalid-member v2 activates', async t => {
  for (const field of ['inventory', 'dispositions']) await t.test(field, async () => {
    const { f, a } = await v1Accounted(t), saved = copy(f.manifest);
    f.publish({ ...copy(saved), schema: 'normal-entry-manifest/v2', [field]: {} });
    checkV1Only(await f.check('unknown'), versions(a));
    const restored = await f.pubProj(saved);
    assert.deepEqual([restored.items[0].status, restored.schema], ['reconciled', 'normal-entry-projection/v1']);
  });
  await t.test('empty-and-no-prior', async () => {
    const f = fixture(t), g = fixture(t);
    f.setV2([]);
    assert.deepEqual([(await f.project()).schema, (await f.project()).alarmStates], ['normal-entry-projection/v2', []]);
    checkV1Only(await g.pubProj({ schema: 'normal-entry-manifest/v2', dispositions: {} }), undefined, []);
    const active = await g.pubProj({ dispositions: [], inventory: [{ kind: 'alarm', entryId: 'bad', clauseId: 'alarm', path: trajectoryPath, operation: 'upsert', source: null, predecessor: null }] });
    assert.equal(active.schema, 'normal-entry-projection/v2');
    checkUnverified(active, 'bad_pointer');
  });
});

test('AE08 AE16: wrong phase, report-only, pre-publication and external repo cannot cover alarm', async t => {
  for (const variant of ['positive', 'phase', 'body', 'before']) await t.test(variant, async () => {
    const f = fixture(t);
    if (variant === 'before') f.diagnose();
    const raw = line(), pub = f.ledger([raw]);
    if (variant !== 'before') f.diagnose({ phase: variant === 'phase' ? 'other' : 'v1', bodyOnly: variant === 'body' });
    f.setV2([f.alarm(raw, alarmKey, pub)]);
    assert.equal(undiagnosedAlarms(f.records, f.head(), 'v1').length, variant === 'positive' ? 0 : 1);
    const p = await f.check();
    assert.deepEqual([state(p).diagnosis, p.items[0].status], [variant === 'positive' ? 'covered' : 'required', 'pending']);
    if (variant !== 'positive') assertActorBlocked(f, 'blocked-task.md');
  });
  await t.test('external-repo', async () => {
    const { f: p } = await pending(t), { f: q } = await pending(t), a = (p.diagnose(), await account(p));
    const b = await q.pubProj({ dispositions: copy(p.manifest.dispositions), inventory: [...q.manifest.inventory, copy(p.manifest.inventory[0])] });
    assert.ok(b.state === 'unknown' && undiagnosedAlarms(q.records, q.head(), 'v1').length === 1 && (await p.project()).items[0].status === a.items[0].status && [q, p].every(r => /independent/.test(r.cli())));
    hasReason(b, 'external_repo');
  });
});

test('AE05 AE15: absent, empty, unsupported detector and malformed ledger are distinct with valid sibling', async t => {
  const f = fixture(t), raw = line();
  hasReason(await f.project(), 'missing_manifest');
  f.setV2([]);
  assert.equal((await f.project()).items.length, 0);
  const bad = f.alarm(raw, alarmKey, f.ledger([raw]));
  bad.source.selector.detectorRevision = 'f'.repeat(40);
  const unsupported = (f.publish({ inventory: [f.row(), bad] }), await f.check('unknown'));
  hasReason(unsupported, 'unsupported_detector');
  assert.equal(byKind(unsupported, 'answer_clause').status, 'pending');
  const m = fixture(t), sibling = m.row();
  m.setV2([sibling]);
  const siblingVersion = current(await m.project())[0].version, malformedAlarm = m.alarm('{malformed', alarmKey, m.ledger(['{malformed']));
  expect(malformedAlarm.source, { entryRange: [0, Buffer.byteLength('{malformed')], clauseRange: [0, Buffer.byteLength('{malformed')], blobSha256: hash('{malformed\n'), clauseSha256: hash('{malformed') });
  const malformed = await m.pubProj({ inventory: [sibling, malformedAlarm] });
  checkUnverified(malformed, 'alarm_source_invalid');
  expect(byKind(malformed, 'answer_clause'), { version: siblingVersion, status: 'pending', reason: 'absent' });
  assert.ok(malformedAlarm.source.selector.detectorRevision === detector && malformed.state === 'unknown' && !malformed.diagnostics.some(d => ['unsupported_detector', 'broken_chain', 'inventory_omission'].includes(d.code)));
});

test('AE10 AE11 AE14: security hold and leave/resume preserve blockers and independent ready work', async t => {
  const { f } = await pending(t);
  put(f.records, 'plans/PL-0002.md', planText('PL-0002', [pkg('security-writer', { round: 2, hold: 'security approval', release: 'explicit security authorization' }), pkg('writer-dependent', { round: 2, needs: ['security-writer'] }), pkg('independent', { round: 2 })], { supersedes: 'PL-0001' }));
  f.ledger([line({ opened: 'core:open,core:shelved' }), line({ round: 2, ci: 'success', shelved: 'core:shelved' })]);
  for (const [id, action] of [['0040', 'leave'], ['0041', 'resume']]) {
    f.putC(`decisions/D-${id}.md`, `# ${action}\n\nstatus: active\nby: owner\n\n${action} area core; blocker disposition unchanged.\n`);
    const out = f.cli();
    assert.ok([/core:open/, /core:shelved/, /independent/, /security/].every(p => p.test(out)));
    assert.deepEqual((await f.project()).blockers, { open: ['core:open (R-0001)'], shelved: ['core:shelved (R-0001)'] });
  }
});

test('AE12 AE13: NO_CHANGE needs exact lineage; approval bytes are not semantic SOUND or launch ACK', async t => {
  for (const [mode, reason] of Object.entries({ NO_CHANGE: 'exact_link', UNKNOWN: 'unknown_outcome', missing: 'absent', invalid: 'invalid_disposition', conflicting: 'conflicting_disposition' })) await t.test(mode, async () => {
    const { f } = await pending(t), p = await f.project(), d = f.disposition(p.items[0], f.evidence());
    if (mode === 'UNKNOWN') d.outcome = 'UNKNOWN';
    if (mode === 'invalid') d.consumer.clauseSha256 = '0'.repeat(64);
    const out = mode === 'missing' ? await f.project() : await f.pubProj({ dispositions: mode === 'conflicting' ? [d, { ...copy(d), id: 'conflict', reason: 'Different scoped hold' }] : [d] });
    expect(out.items[0], { status: mode === 'NO_CHANGE' ? 'reconciled' : 'pending', reason });
    assert.deepEqual([state(out).diagnosis, Object.hasOwn(out, 'admitted'), Object.hasOwn(out, 'launchAck')], ['required', false, false]);
    assert.match(f.cli(), /alarms need diagnosis/);
  });
});

test('AE15: private blob spy and 4 legacy families preserve security isolation and v2 versions', async t => {
  await t.test('private-blob-read-spy', async () => {
    const { f } = await pending(t), priv = ['metrics/private.jsonl', 'sealed/judge/secret.md', 'raw/session.json', 'rounds/0099-reviewer-diagnosis.md'], baseItem = f.manifest.inventory[0];
    f.putAll(Object.fromEntries(priv.map((p, n) => [p, `PRIVATE-SENTINEL-${n}\n`])));
    const oids = priv.map((path, n) => { f.manifest.inventory.push({ ...copy(baseItem), entryId: `bad-${n}`, path, source: { ...copy(baseItem.source), path, revision: f.head() } }); return f.git(f.records, 'rev-parse', `HEAD:${path}`); });
    symlinkSync('/nonexistent/private-target', join(f.records, stallPath));
    f.commit(f.records);
    const link = { ...copy(baseItem), entryId: 'symlink', path: stallPath, source: { ...copy(baseItem.source), path: stallPath, revision: f.head(), selector: { ...baseItem.source.selector, origin: 'stall' } } };
    f.publish({ inventory: [...f.manifest.inventory, link] });
    const calls = [], orig = Object.fromEntries(['spawnSync', 'execFileSync'].map(m => [m, childProcess[m]]));
    for (const m of ['spawnSync', 'execFileSync']) childProcess[m] = function (cmd, args, o) { if (cmd === 'git') calls.push({ args: [...args], input: String(o?.input ?? '') }); return orig[m].apply(this, arguments); };
    syncBuiltinESMExports();
    let p;
    try { p = await f.project(null); } finally { Object.assign(childProcess, orig); syncBuiltinESMExports(); }
    const reads = calls.filter(c => c.args.includes('show') || (c.args.includes('cat-file') && !c.args.some(a => a.startsWith('--batch-check')) && !c.args.includes('-e') && !c.args.includes('-t')));
    assert.ok(calls.length && !reads.some(c => [...c.args, c.input].some(a => [...oids, ...priv].some(x => a.includes(x)))) && p.state === 'unknown' && !/PRIVATE-SENTINEL|private-target/.test(JSON.stringify(p)));
    hasReason(p, 'symlink');
  });
  await t.test('four-legacy-families', async () => {
    const f = fixture(t);
    f.putAll({ 'owner/words.jsonl': jsonl({ id: 'W-0000000001', time: stamp, text: 'Fixture intent', source: 'fixture', session: 'fixture', ordinal: 1 }), 'reviews/grok-R0001-gap.md': '# Gap\n\nFixture gap\n', 'decisions/D-0042.md': '# Trial\n\nFixture trial\n' });
    const pairs = [['owner_word', f.pointer('owner/words.jsonl', 'Fixture intent', f.head(), { type: 'word', id: 'W-0000000001' })], ['judge_gap', f.pointer('reviews/grok-R0001-gap.md', 'Fixture gap')], ['trial', f.pointer('decisions/D-0042.md', 'Fixture trial')]];
    f.publish({ inventory: [f.row(), ...pairs.map(([kind, source], n) => ({ kind, entryId: `legacy-${n + 1}`, clauseId: 'clause', path: source.path, operation: 'upsert', source, predecessor: null }))] });
    const before = await account(f), after = (assert.ok(before.items.length === 4 && before.items.every(i => i.status === 'reconciled')), f.publish({ schema: 'normal-entry-manifest/v2' }), await f.check());
    checkVersionsStatus(after, before);
    assert.deepEqual(after.alarmStates, []);
  });
});

test('AE09: independently recorded child running, failed and unknown evidence cannot erase elapsed-record stall', async t => {
  const f = fixture(t), raw = stallRaw({ source: 'metrics/trajectory.jsonl' });
  f.setV2([f.alarm(raw, stallKey, f.ledger([raw], stallPath), 'stall')]);
  const a = await f.project();
  for (const childState of ['running-progress', 'terminal-failed', 'unknown']) {
    f.putC('evidence/normal-entry/public-child.json', json({ synthetic: true, state: childState, observedAt: stamp, provenance: 'fixture-only' }));
    const p = await f.project();
    assert.deepEqual([versions(p), p.items[0].status], [versions(a), 'pending']);
    checkState(p, { occurrenceId: state(a).occurrenceId, applicability: 'active', diagnosis: 'not_applicable' });
    assert.match(f.cli(), /independent/);
  }
});

test('AE1-CODE-SOL-001: BOM repair starts new canonical episode and current BOM source is rejected', async t => {
  for (const origin of ['trajectory', 'stall']) await t.test(origin, async () => {
    const f = fixture(t), path = origin === 'trajectory' ? trajectoryPath : stallPath, key = origin === 'trajectory' ? alarmKey : stallKey, text = JSON.stringify(origin === 'trajectory' ? line() : stallRaw());
    const invalidPub = f.ledger(['\uFEFF' + text], path), repairedPub = f.ledger([text], path), valid = f.alarm(text, key, repairedPub, origin);
    const verified = (f.setV2([f.row(), valid]), await f.project());
    checkState(verified, { identityBasis: 'source', occurrenceId: occurrenceId(f.identity, 'v1', origin, key, repairedPub, hash(text)) });
    assert.equal(alarmItems(verified).at(-1).status, 'pending');
    hasReason(await f.pubProj({ inventory: [...f.manifest.inventory, { ...copy(valid), entryId: occurrenceId(f.identity, 'v1', origin, key, invalidPub, hash(text)) }] }), 'bad_pointer');
    const g = fixture(t), badText = '\uFEFF' + text, bad = (g.setV2([g.row(), g.alarm(badText, key, g.ledger([badText], path), origin)]), await g.project());
    checkUnverified(bad, 'alarm_source_invalid');
    assert.equal(byKind(bad, 'answer_clause').status, 'pending');
  });
});

test('AE1-CODE-SOL-002: injected invalid context and committed malformed stall ledger preserve proofs in CLI and gate', async t => {
  await t.test('injected-context', async () => {
    const { f } = await pending(t), before = await f.pubProj({ inventory: [...f.manifest.inventory, f.row()] }), proof = state(before).occurrenceId, ctx = f.context();
    ctx.trajectory.validation = 'unknown';
    const result = await f.project(ctx);
    checkState(result, { identityBasis: 'source', occurrenceId: proof, applicability: 'unknown', diagnosis: 'unknown', reason: 'alarm_context_unknown' });
    assert.deepEqual([state(before).identityBasis, result.state, byKind(result, 'answer_clause').status], ['source', 'unknown', 'pending']);
  });
  await t.test('malformed-stall-ledger', async () => {
    const { f } = await pending(t), raw = stallRaw(), pub = f.ledger([raw], stallPath), original = f.alarm(raw, stallKey, pub, 'stall');
    f.publish({ inventory: [copy(f.manifest.inventory[0]), f.row(), original] });
    const accounted = await account(f), old = current(accounted).find(i => i.source?.path === stallPath), proof = state(accounted, old).occurrenceId;
    expect(old, { status: 'reconciled', reason: 'exact_link' });
    checkState(accounted, { identityBasis: 'source', occurrenceId: original.entryId }, old);
    f.manifest.inventory[2] = { ...f.alarm(raw, stallKey, pub, 'stall'), predecessor: old.version };
    const rebound = current(await f.pubProj()).find(i => i.source?.path === stallPath);
    assert.ok(rebound.version !== old.version && byId(await f.pubProj({ dispositions: [...f.manifest.dispositions, f.disposition(rebound, f.evidence())] }), rebound.version).status === 'reconciled');
    assert.equal(f.git(f.records, 'show', `${f.ledger(['{malformed'], stallPath)}:${stallPath}`), '{malformed');
    const result = await f.check('unknown'), historical = byId(result, old.version), stale = byId(result, rebound.version);
    for (const [item, itemExp, stExp] of [
      [historical, { current: false, status: 'reconciled', reason: 'exact_link' }, { identityBasis: 'source', occurrenceId: proof, applicability: 'unknown', diagnosis: 'unknown', reason: 'alarm_context_unknown' }],
      [stale, { current: true, status: 'unknown', reason: 'stale_inventory' }, { identityBasis: 'source', occurrenceId: proof, applicability: 'unknown', diagnosis: 'unknown', reason: 'stale_inventory' }],
      [byKind(result, 'answer_clause'), { version: byKind(accounted, 'answer_clause').version, status: 'reconciled' }, null], [current(result).find(i => i.source?.path === trajectoryPath), { status: 'reconciled' }, { applicability: 'active', diagnosis: 'required', identityBasis: 'source' }],
    ]) { expect(item, itemExp); if (stExp) checkState(result, stExp, item); }
    for (const entry of ['next', 'start']) {
      const out = f.cli(entry), normal = section(out);
      for (const s of [`${historical.version} reconciled/exact_link`, `alarm ${historical.version}: unknown/unknown (alarm_context_unknown); occurrence ${proof}; identity source`, `${stale.version} unknown/stale_inventory`, `alarm ${stale.version}: unknown/unknown (stale_inventory); occurrence ${proof}; identity source`, `${byKind(result, 'answer_clause').version} reconciled/exact_link`]) assert.ok(normal.includes(s), s);
      assert.ok(/independent/.test(out) && /alarms need diagnosis:.*ci-not-green:v1:1/.test(out));
    }
    assertActorBlocked(f, 'malformed-ledger-task.md');
  });
});
