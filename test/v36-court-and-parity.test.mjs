// CLI court. Each case gets a real repository, private snapshot, train and probe subprocess.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTempGitRepoFixture } from './helpers/repo-fixture.mjs';
import { openStore } from '../src/store.mjs';

const cli = fileURLToPath(new URL('../bin/self-loop', import.meta.url));
const product = 'packages/core/src/live.mjs';
const suite = 'packages/core/test/live.test.mjs';
const probe = 'node ' + suite;
const live = "export function ready(n) {\n  if (n < 0) throw Error('negative');\n  return n > 0;\n}\n";
const old = 'export function legacy(n) {\n  const values = [0, 1, 2, 3, 4];\n  return values.includes(n) && n > 0;\n}\n';
const checks = "import { ready } from '../src/live.mjs';\nif (ready(0) || !ready(1)) throw Error('incorrect');\n";
const retirement = product + '#legacy';
const cut = ['--subtract', '--retire', retirement];
const hostFile = 'packages/core/test/host.mjs';
const copy = 'packages/core/test/copy.test.mjs';
const rows = (n, fn) => Array.from({ length: n }, (_, i) => fn(i)).join('\n') + '\n';
const host = 'export class ScriptedHost {\n' + rows(498, i => '  event' + i + '(x) { return x + ' + i + '; }') + '}\n';

function fixture(t, files = {}, { bad = false } = {}) {
  const initial = { [suite]: checks, [product]: live + old, ...files };
  const repo = createTempGitRepoFixture(t, bad ? { ...initial, [product]: live.replace('n > 0', 'n > 1') + old } : initial);
  const { repoDir: cwd, git } = repo;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|NODE_TEST_CONTEXT|WARP_AGENT_CMD)/.test(key)));
  function write(edits, root = cwd) {
    for (const [name, body] of Object.entries(edits)) {
      const dest = path.join(root, name);
      if (body === null) fs.unlinkSync(dest);
      else if (root === cwd) repo.write(name, body);
      else fs.writeFileSync(dest, body);
    }
  }
  function commit(edits = {}) {
    write(edits);
    return repo.commit('court');
  }
  function run(args, expected = 0, options = {}) {
    const res = spawnSync(cli, args, { cwd, env, encoding: 'utf8', maxBuffer: 16 << 20, ...options });
    assert.equal(res.status, expected, [args.join(' '), res.error, res.stderr, res.stdout?.slice(0, 1500)].join('\n'));
    return res;
  }
  const json = (args, ...opts) => JSON.parse(run([...args, '--json'], ...opts).stdout);
  const fix = (id, flags = [], cmd = probe) => json(['fix', '--id', id, '--probe', cmd, '--scope', 'packages/core', ...flags]).claim;
  const admit = (id, expected = 0, flags = []) => json(['admit', '--solo', '--claim', id, '--commit', 'HEAD', ...flags], expected);
  function read(fn) {
    const store = openStore(path.join(cwd, '.warp'));
    try { return fn(store); } finally { store.close(); }
  }
  const broken = bad && repo.baseSha;
  const base = bad ? commit(initial) : repo.baseSha;
  json(['init']);
  return { cwd, env, git, write, commit, run, json, fix, admit, read, base, broken };
}

function parity(r, id, edits, reason = null) {
  r.write(edits);
  const code = reason ? 1 : 0;
  const preview = r.json(['selfcheck', '--claim', id], code);
  r.commit();
  const verdict = r.admit(id, code);
  assert.equal(preview.passed, !reason);
  assert.equal(verdict.admitted, preview.passed);
  if (reason) {
    assert.equal(preview.outcome, reason);
    assert.equal(verdict.reason, reason);
    assert.deepEqual(verdict.violations, preview.violations);
    assert.equal(verdict.state, 'REPAIR');
    assert.equal(r.read(s => s.getClaim(id).lastFailureSummary), verdict.hint.split('\nKeep the product')[0]);
  }
  if (preview.delta) {
    assert.equal(verdict.entropy.nonTest, preview.delta.nonTest);
    assert.deepEqual(verdict.alarms, preview.alarms);
  }
  return verdict;
}

test('L1 · OCCAM-B retires an export, proves a historical red and adds a larger regression test', t => {
  const r = fixture(t, {}, { bad: true });
  const c = r.fix('OCCAM-B', [...cut, '--bad', 'HEAD~1', '--min-tokens', '5']);
  assert.deepEqual([c.bad, c.minTokens, c.retire], [r.broken, 5, [retirement]]);
  const extra = rows(20, i => 'if (!ready(' + (2 + i) + ')) throw Error("regression");');
  const { entropy } = parity(r, c.id, { [product]: live, [suite]: checks + extra });
  assert.ok(entropy.total > 0 && entropy.nonTest < -5);
  const wave = r.json(['promote']);
  assert.equal(wave.advancedTo, r.git('rev-parse', 'HEAD'));
  assert.equal(r.read(s => s.getEntropyAnchor().sha), wave.advancedTo);
  assert.equal(wave.entropy.delta.nonTest, entropy.nonTest);
});

test('L2 · five modules collapse into one behind a stable entry point', t => {
  const names = ['red', 'green', 'blue', 'white', 'black'];
  const file = n => 'src/' + n + '.mjs';
  const modules = Object.fromEntries(names.map((n, i) => [file(n), 'export const ' + n + ' = ' + i + ';\n']));
  const index = 'src/index.mjs';
  const r = fixture(t, { ...modules, [index]: names.map(n => "export { " + n + " } from './" + n + ".mjs';\n").join('') });
  const retired = names.slice(1).map(file);
  r.fix('fold', ['--retires', retired.join(',')], 'node -e "if(require(\'./src/index.mjs\').black!==4)process.exit(1)"');
  const verdict = parity(r, 'fold', {
    ...Object.fromEntries(retired.map(f => [f, null])), [file('red')]: Object.values(modules).join(''),
    [index]: "export { red, green, blue, white, black } from './red.mjs';\n",
  });
  assert.ok(verdict.entropy.nonTest < 0);
  assert.equal(r.json(['promote']).promotedIds.length, 1);
});

for (const [name, edits, rule] of [
  ['cram', { [product]: (live + old).replaceAll('\n', ' ') }, 'subtraction-not-negative'],
  ['string smuggling', { [product]: live + 'export const compat = new Function("n",' + JSON.stringify(old.slice(old.indexOf('{') + 1, old.lastIndexOf('}'))) + ');\n' }, 'subtraction-not-negative'],
  ['guard removal', { [product]: live.replace(/  if.*\n/, '') }, 'guard-removed'],
  ['any', { [product]: live, 'packages/core/src/types.ts': 'export let x: any;\n' }, 'check-suppressed'],
  ['@ts-ignore', { [product]: live, 'packages/core/src/types.ts': '// @ts-ignore\nexport let x: number;\n' }, 'check-suppressed'],
  ['generated copy', { [product]: live, 'dist/hidden.mjs': old }, 'generated-write'],
  ['test laundering', { [product]: live, 'test/hidden.mjs': old }, 'retired-body-return'],
  ['still referenced', { [product]: live, 'src/use.mjs': 'export {legacy} from "../packages/core/src/live.mjs";\n' }, 'retired-reference'],
]) {
  test('selfcheck and admit refuse ' + name + ' before running a probe', t => {
    const r = fixture(t);
    r.fix('cut', cut, 'false');
    const out = parity(r, 'cut', edits, 'subtraction-violated');
    assert.ok(out.violations.some(v => v.rule === rule), out.hint);
    assert.equal(r.read(s => s.oracleMetrics().totalReceipts), 0);
  });
}

for (const [file, body] of [
  ['themes/reset.css', rows(150, i => '.item-' + i + ' { margin: ' + i + 'px; }')],
  ['migrations/v1.mjs', host],
]) {
  test('snapshot copy stays advisory for ' + file, t => {
    const r = fixture(t, { [file]: body });
    r.fix('snapshot');
    const out = parity(r, 'snapshot', { ['next/' + file]: body });
    assert.ok(out.alarms.some(a => a.kind === 'style-or-migration-clone'));
  });
}

test('a 500-line ScriptedHost is named in @FIXTURES and copying it is refused', t => {
  const r = fixture(t, { [hostFile]: host });
  r.fix('host');
  assert.match(r.json(['pack', '--claim', 'host']).dynamicTask, /@FIXTURES[\s\S]*ScriptedHost/);
  const out = parity(r, 'host', { [copy]: host }, 'clone-added');
  assert.match(out.hint, /host\.mjs/);
  assert.match(out.violations[0].fixtures.join(' '), /ScriptedHost/);
});

test('intentional divergence uses --allow-clone', t => {
  const r = fixture(t, { [hostFile]: host });
  r.fix('fork', ['--allow-clone']);
  parity(r, 'fork', { [copy]: host });
});

test('regex and wrapper additions reach both previews as alarms', t => {
  const r = fixture(t);
  r.fix('salvage');
  const out = parity(r, 'salvage', { 'src/index.mjs': "export * from '../packages/core/src/live.mjs';\n", [product]: live + old + 'export const pattern = /ab+/g;\n' });
  assert.deepEqual(out.alarms.map(a => a.kind).sort(), ['regex-added', 'wrapper-added']);
});

for (const source of [true, false]) {
  test('nested test consolidation ' + (source ? 'refuses source changes' : 'uses explicit mutation targets'), t => {
    const r = fixture(t);
    r.fix('merge', ['--consolidate', '--mutate', product]);
    const edits = source ? { 'packages/core/src/new.ts': 'export const n = 1;\n' } : { 'packages/core/test/example.test.ts': 'export {};\n' };
    const out = parity(r, 'merge', edits, source ? 'source-modified-in-test-consolidation' : null);
    if (!source) assert.ok(out.consolidation.totalMutants > 0);
  });
}

test('OCCAM registration rejects missing contracts before writing a wave, even with renamed tickets', t => {
  const r = fixture(t);
  const file = '.warp/plan.json';
  const first = { id: 'first', probe, retire: [retirement], minTokens: 2, allowClone: true, mutate: [product] };
  r.write({ [file]: JSON.stringify({ mode: 'occam', claims: [first, { id: 'alias', probe }] }) });
  for (const args of [
    ['fix', '--id', 'OCCAM-A', '--probe', probe], ['claim', 'add', '--id', 'occam_a', '--retire', ' , '],
    ['wave', '--file', file],
  ]) assert.match(r.run(args, 1).stderr, /OCCAM claim .*requires --subtract/);
  assert.equal(r.json(['status']).totalClaims, 0);
  r.write({ [file]: JSON.stringify({ mode: 'occam', claims: [first] }) });
  r.json(['wave', '--file', file]);
  const c = r.read(s => s.getClaim('first'));
  assert.deepEqual([c.subtract, c.retire, c.minTokens, c.allowClone, c.mutate], [true, [retirement], 2, true, [product]]);
  const alias = r.json(['claim', 'add', '--id', 'OCCAM_A', '--probes', 'P-first', '--retires', retirement, '--bad', 'HEAD']);
  assert.deepEqual([alias.bad, alias.subtract, alias.retire], [r.base, true, [retirement]]);
});

test('dispatch omits the MOOT warning and selfcheck uses the store before the manifest fallback', t => {
  const r = fixture(t, { [hostFile]: host });
  r.fix('cut', cut);
  const { worktree, attention, packFile } = r.json(['dispatch', '--claim', 'cut']);
  assert.deepEqual(attention, []);
  assert.match(fs.readFileSync(packFile, 'utf8'), /@FIXTURES[\s\S]*ScriptedHost/);
  const name = '.warp-selfcheck.json';
  const doc = JSON.parse(fs.readFileSync(path.join(worktree, name)));
  assert.deepEqual(doc.claim.retire, [retirement]);
  const check = () => r.json(['selfcheck', '--claim', 'cut'], 1, { cwd: worktree });
  r.write({ [name]: JSON.stringify({ ...doc, claim: { id: 'cut' } }), [product]: live + old + 'export const extra = 3;\n' }, worktree);
  assert.equal(check().outcome, 'subtraction-violated');
  delete doc.stateDir;
  r.write({ [name]: JSON.stringify(doc) }, worktree);
  assert.equal(check().outcome, 'subtraction-violated');
});

test('an unchanged probe key can certify a real subtraction, while a sibling cannot resurrect it', t => {
  const r = fixture(t);
  r.fix('cut', [...cut, '--reads', suite]);
  r.commit({ [product]: live });
  const { newCandidateHead } = r.admit('cut');
  r.git('checkout', '-q', '--detach', r.base);
  r.fix('sibling');
  r.commit({ 'packages/core/src/alias.mjs': "export { legacy } from './live.mjs';\n" });
  const out = r.admit('sibling', 1);
  assert.deepEqual([out.reason, out.state, out.repairBudgetRemaining], ['pending-retirement', 'ARMED', 1]);
  assert.match(r.read(s => s.getClaim('sibling').lastFailureSummary), /legacy/);
  assert.equal(r.json(['status']).frontier.candidateHead, newCandidateHead);
});

test('trivial probes cannot spend or bypass the subtraction proof', t => {
  const r = fixture(t, {}, { bad: true });
  r.fix('empty', cut, 'true');
  r.fix('miss', [...cut, '--bad', r.broken], 'true');
  r.commit({ [product]: live });
  const out = r.admit('empty', 1, ['--allow-green-base']);
  assert.deepEqual([out.reason, out.state, out.repairBudgetRemaining], ['subtraction-vacuous', 'ARMED', 1]);
  assert.equal(r.admit('miss', 1).reason, 'missed-witness');
  assert.equal(r.json(['status']).frontier.candidateHead, r.base);
});

for (const [name, cmd, reason] of [
  ['cram', "tr '\\n' ' ' < " + product + ' > cram && mv cram ' + product, /subtraction-not-negative/],
  ['clone', 'cp ' + hostFile + ' ' + copy, /clone-added/],
]) {
  test('run quarantines ' + name + ' after the repair attempt', t => {
    const r = fixture(t, { [hostFile]: host });
    r.fix(name, ['--subtract']);
    const result = r.json(['run', '--max-ticks', '4'], 0, { env: { ...r.env, WARP_AGENT_CMD: cmd } });
    assert.deepEqual(result.frontier, { verifiedHead: r.base, candidateHead: r.base });
    const c = r.read(s => s.getClaim(name));
    assert.equal(c.state, 'QUARANTINE');
    assert.match(c.lastFailureSummary, reason);
  });
}

test('audit pins duplicate OpenAPI blobs and three additive waves, then accepts only inert findings', t => {
  const spec = JSON.stringify({ openapi: '3.0.0', paths: { '/v1': {} } });
  const schema = n => 'packages/' + n + '/openapi.json';
  const r = fixture(t, { [schema('a')]: spec, [schema('b')]: spec, [schema('c')]: spec });
  let code = live + old;
  let head;
  for (let n = 1; n <= 3; n++) {
    const id = 'grow' + n;
    r.fix(id, ['--holdout-probe', probe]);
    code += 'export const patch' + n + ' = ' + n + ';\n';
    head = r.commit({ [product]: code, 'config.json': JSON.stringify(Array(n).fill(n)) });
    const change = r.admit(id);
    assert.ok(change.entropy.nonTest > change.entropy.src.mass);
    if (n < 3) assert.equal(r.json(['promote']).entropy.audit.due, false);
    else assert.match(r.run(['promote']).stdout, /ATTENTION: .*whack-a-mole.*self-loop audit/);
  }
  const history = r.read(s => s.getWaveEntropyHistory());
  assert.equal(history.length, 3);
  const delta = r.json(['entropy', '--base', r.base, '--commit', head]);
  assert.equal(history.at(-1).growthSinceAnchor, delta.nonTest);
  assert.match(r.run(['status']).stdout, /ENTROPY AUDIT   : due \(whack-a-mole\)/);
  r.write({ [schema('b')]: 'dirty' });
  const audit = r.json(['audit', '--since', r.base, '--commit', head, '--max-packs', '4']);
  assert.equal(audit.head, head);
  assert.ok(audit.packs.every(p => p.readOnly));
  assert.ok(audit.packs.some(p => p.duplicateBlobs.some(g => g.copies === 3 && g.files.includes(schema('b')))));
  assert.ok(audit.packs.some(p => p.whackAMoleHotspots.some(h => h.file === product && h.touches === 3)));
  const file = '.warp/findings.json';
  const args = ['audit', '--file', file];
  function plan(extra, sha = head) {
    const finding = { scope: [product], writeScope: [product], probeIds: ['P-grow1'], retire: [retirement], ...extra };
    r.write({ [file]: JSON.stringify({ head: sha, findings: [finding] }) });
  }
  for (const extra of [{ probe: 'touch PWNED' }, { probeIds: ['unknown'] }, { probeIds: ['P-grow1-holdout'] }]) {
    plan(extra);
    assert.match(r.run(args, 1).stderr, /Unknown audit field|Unknown or holdout/);
  }
  plan({}, r.base);
  assert.match(r.run(args, 1).stderr, /Stale audit head/);
  assert.equal(fs.existsSync(path.join(r.cwd, 'PWNED')), false);
  plan({});
  const [claim] = r.json(args).claims;
  assert.match(claim.id, /^CUT-/);
  assert.ok(!r.json(['matrix']).alreadySatisfiedClaimIds.includes(claim.id));
  assert.equal(r.read(s => s.getClaim(claim.id).state), 'ARMED');
  assert.equal(r.json(['entropy', '--accept'], 2).ok, false);
});

test('a JSON census larger than 200 KiB drains through spawnSync', t => {
  const count = 3600;
  const r = fixture(t, { 'src/public.mjs': rows(count, i => 'export const unusedName' + i + ' = ' + i + ';') });
  const { stdout } = r.run(['entropy', '--commit', 'HEAD', '--json']);
  assert.ok(Buffer.byteLength(stdout) > 200 * 1024);
  assert.equal(JSON.parse(stdout).unusedExports.filter(e => e.file === 'src/public.mjs').length, count);
});

test('mini day · replace a copied host with an import, then retire the legacy path', t => {
  const r = fixture(t, { [hostFile]: host, [copy]: host + 'new ScriptedHost().event1(2);\n' });
  const start = r.json(['entropy', '--commit', r.base]);
  assert.ok(start.cloneGroups.length > 0);
  r.fix('reuse', ['--subtract'], 'node ' + copy);
  r.commit({ [copy]: "import { ScriptedHost } from './host.mjs';\nnew ScriptedHost().event1(2);\n" });
  r.admit('reuse');
  r.json(['promote']);
  r.fix('OCCAM-B', cut);
  r.commit({ [product]: live });
  r.admit('OCCAM-B');
  const { advancedTo } = r.json(['promote']);
  const end = r.json(['entropy', '--commit', advancedTo]);
  assert.ok(end.totals.src.mass < start.totals.src.mass);
  assert.equal(end.cloneGroups.length, 0);
  assert.equal(r.json(['status']).verifiedCount, 2);
});

test('only a live owner directive permits growth to advance the anchor', t => {
  const r = fixture(t);
  r.fix('add');
  const head = r.commit({ 'generated/data.json': JSON.stringify(Array(5000).fill('new')) });
  r.admit('add');
  assert.match(r.run(['promote', '--budget-decision', 'fake'], 1).stderr, /live owner_directive/);
  assert.equal(r.read(s => s.getWaveEntropyHistory().length), 0);
  assert.equal(r.json(['status']).frontier.verifiedHead, r.base);
  r.json(['intent', 'add', '--word', 'W-OK', '--id', 'D-OK', '--text', 'Authorize the growth budget for this generated file']);
  const wave = r.json(['promote', '--budget-decision', 'D-OK']);
  assert.ok(wave.entropy.delta.nonTest > wave.entropy.audit.budgetTokens);
  assert.equal(wave.entropy.audit.growthSinceAnchor, 0);
  const anchor = r.read(s => s.getEntropyAnchor());
  assert.deepEqual([anchor.sha, anchor.decisionId], [head, 'D-OK']);
});

test('warm metrics track nested source edits and untracked files across CLI invocations', t => {
  const file = 'packages/lib/src/types.ts';
  const r = fixture(t, { [file]: 'export const uncalled = 1;' });
  const dead = () => r.json(['metrics']).cleanliness.deadExportCount;
  const before = dead();
  assert.ok(before > 0);
  assert.equal(dead(), before);
  r.write({ [file]: 'export const uncalled = 1; export const newValue = 2;' });
  assert.equal(dead(), before + 1);
  r.write({ 'packages/lib/src/consumer.ts': "import { newValue } from './types.ts'; console.log(newValue);" });
  assert.equal(dead(), before);
  assert.equal(r.json(['consolidate']).cleanliness.deadExportCount, before);
});

test('twin drift accepts stdin or environment adapters and preserves actual failures', t => {
  const r = fixture(t);
  const cassette = ['--cassette', '.warp/echo.jsonl'];
  const payload = JSON.stringify('a'.repeat(70000));
  r.json(['twin', 'record', ...cassette, '--boundary', 'echo', '--request', payload, '--response', '7']);
  const drift = (cmd, code = 0) => r.json(['twin', 'drift', ...cassette, '--live-cmd', cmd], code);
  assert.equal(drift('test "$WARP_TWIN_BOUNDARY" = echo && echo 7').drifted, false);
  assert.equal(drift("node -e 'console.log(JSON.parse(require(\"fs\").readFileSync(0)).request.length / 10000)'").drifted, false);
  for (const cmd of ['echo 7; exit 1', 'echo invalid']) assert.ok(drift(cmd, 1).mismatches[0].actual.liveRunnerError);
});
