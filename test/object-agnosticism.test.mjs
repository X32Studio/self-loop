// v6.1.0: Lean 4 lexing, the config-driven object-agnosticism gate (check --strict + entropy gate) and the reviewer checklist.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { FOUR_PILLARS, LEX_KINDS, classifyPath, lexCode, normalizeChallenge } from '../src/schema.mjs';
import { evaluateEntropyGate, scanObjectAgnosticism } from '../src/debt.mjs';
import { compileContextPack } from '../src/pack.mjs';
import { createTempGitRepoFixture } from './helpers/repo-fixture.mjs';

const BIN = path.resolve(import.meta.dirname, '../bin/self-loop');
const POLICY = { forbiddenLiterals: ['alice'], forbiddenKeyPrefixes: ['svc.prefix'], forbiddenRoleEnums: ['ops_bot'] };
const setPolicy = (repoDir, policy) => {
  fs.mkdirSync(path.join(repoDir, '.warp'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.warp', 'config.json'), JSON.stringify(policy === null ? {} : { agnosticPolicy: policy }));
};
const where = (hits) => hits.map((h) => `${h.file}:${h.line}:${h.kind}`).sort();

// Comments never count; identifiers and strings do, case-folded per camel/snake/kebab segment.
const FILES = {
  'src/route.ts': [
    '// alice owns this route (comment, ignored)',
    "export const allow = (user) => user === 'Alice';",
    'export const ALICE_CONNECTOR = 7;',
    'export const malice = 1;',
    "export const role = (r) => r === 'ops_bot_v2';",
  ].join('\n') + '\n',
  'src/keys.rs': [
    '/* alice /* nested alice */ still comment */',
    'pub fn key(id: &str) -> String { format!("svc.prefix.{}", id) }',
    'pub const RAW: &str = r#"Alice"#;',
  ].join('\n') + '\n',
  'Spec/Policy.lean': [
    '/- alice /- nested -/ alice -/',
    '-- alice in a line comment',
    'def opsLabel : String := "ops_bot"',
    "theorem t' : True := trivial",
  ].join('\n') + '\n',
  'config/actors.ts': "export const ACTORS = ['alice'];\n",
  'test/route.test.ts': "const who = 'alice';\n",
};

test('I1: .lean classifies as src; lexer drops -- and nested /- -/ comments, keeps strings, primes and line numbers', () => {
  assert.equal(classifyPath('Spec/Core.lean'), 'src');
  assert.equal(classifyPath('proofs/test/Core.lean'), 'test');
  const { S, W } = LEX_KINDS;
  const src = [
    '/- outer /- inner -/ still outer "not a string" -/',
    '/-- doc comment -/',
    "def foo' (h' : Nat) : String := \"a -- not a comment /- nor this -/\" -- trailing",
    "#eval `Nat.succ 'x'",
    'def multi := "line one',
    'line two"',
    'def after := 1',
  ].join('\n');
  const { toks, kinds, lines } = lexCode(src, '.lean');
  assert.deepEqual(toks.filter((_, i) => kinds[i] === S), ['"a -- not a comment /- nor this -/"', "'x'", '"line one\nline two"']);
  assert.ok(toks.includes("foo'") && toks.includes("h'"), 'primes stay inside Lean identifiers');
  for (const word of ['outer', 'inner', 'doc', 'trailing']) assert.equal(toks.includes(word), false, word);
  assert.equal(toks.includes('`'), false, 'backtick name quotes are not strings');
  assert.equal(lines[toks.indexOf('def')], 3, 'nested block comment advances lines');
  assert.equal(lines[toks.lastIndexOf('after')], 7);
  assert.equal(kinds[toks.indexOf('succ')], W);
  // v6.1.1: an unterminated `/-` fails closed instead of swallowing the rest of the file.
  const open = lexCode('def a := 1\n/- never closed /- inner -/\ndef owner := "alice"\n', '.lean');
  assert.equal(open.lines[open.toks.indexOf('owner')], 3);
  assert.ok(open.toks.includes('"alice"') && open.toks.includes('never'));
});

test('I2: scanObjectAgnosticism is silent without policy and catches disguised names across TS, Rust and Lean', (t) => {
  const { repoDir } = createTempGitRepoFixture(t, FILES);
  const none = scanObjectAgnosticism(repoDir);
  assert.deepEqual([none.state, none.configured, none.exempt, none.hits, none.regressions], ['unconfigured', false, false, [], []]);
  assert.match(none.notice, /populate \.warp\/config\.json agnosticPolicy terms or set "exempt": true/);
  setPolicy(repoDir, null);
  assert.equal(scanObjectAgnosticism(repoDir).state, 'unconfigured', 'config without agnosticPolicy is unconfigured');
  setPolicy(repoDir, { forbiddenLiterals: ['  ', '::'] });
  assert.equal(scanObjectAgnosticism(repoDir).state, 'unconfigured', 'terms without letters or digits are ignored');
  setPolicy(repoDir, { exempt: true });
  const exempt = scanObjectAgnosticism(repoDir);
  assert.deepEqual([exempt.state, exempt.configured, exempt.exempt, exempt.notice, exempt.hits], ['exempt', false, true, null, []]);

  setPolicy(repoDir, POLICY);
  const res = scanObjectAgnosticism(repoDir);
  assert.deepEqual(where(res.hits), [
    'Spec/Policy.lean:3:role-enum', 'src/keys.rs:2:key-prefix', 'src/keys.rs:3:literal',
    'src/route.ts:2:literal', 'src/route.ts:3:literal',
  ], 'comments, `malice`, `ops_bot_v2`, config/ and test/ never hit');
  assert.equal(res.regressions.length, 3, 'without a base every hit is a regression');
  fs.writeFileSync(path.join(repoDir, 'Spec/Unclosed.lean'), 'def ok := 1\n/- unterminated\ndef owner := "alice"\n');
  assert.ok(where(scanObjectAgnosticism(repoDir).hits).includes('Spec/Unclosed.lean:3:literal'), 'a stray /- cannot hide hits');
  fs.rmSync(path.join(repoDir, 'Spec/Unclosed.lean'));

  setPolicy(repoDir, { ...POLICY, allowPaths: ['Spec/**'] });
  const custom = where(scanObjectAgnosticism(repoDir).hits);
  assert.ok(custom.includes('config/actors.ts:1:literal'), 'explicit allowPaths replace the config/seed defaults');
  assert.equal(custom.some((h) => h.startsWith('Spec/')), false);
  assert.equal(custom.some((h) => h.startsWith('test/')), false, 'test files are never scanned');
});

test('I2: check --strict ratchets object-coupling against --base; non-strict only reports', (t) => {
  const { repoDir, baseSha, write } = createTempGitRepoFixture(t, FILES);
  setPolicy(repoDir, POLICY);
  const check = (...args) => {
    const res = spawnSync(BIN, ['check', '--repo', repoDir, '--json', ...args], { encoding: 'utf8' });
    return { code: res.status, out: JSON.parse(res.stdout) };
  };
  const fresh = check('--strict');
  assert.equal(fresh.code, 1);
  assert.deepEqual(fresh.out.findings.filter((f) => f.kind === 'object-coupling').map((f) => f.to).sort(), ['key-prefix:svc.prefix', 'literal:alice', 'role-enum:ops_bot']);

  const adopted = check('--strict', '--base', baseSha);
  assert.equal(adopted.code, 0, JSON.stringify(adopted.out.findings));
  assert.deepEqual([adopted.out.agnostic.hits, adopted.out.agnostic.baseHits, adopted.out.agnostic.regressions], [5, 5, []]);

  write('src/route.ts', FILES['src/route.ts'].replace('// alice owns', '// owns') + "export const backup = 'alice-bot';\n");
  const grown = check('--strict', '--base', baseSha);
  assert.equal(grown.code, 1);
  const [finding] = grown.out.findings;
  assert.deepEqual([grown.out.findings.length, finding.kind, finding.to], [1, 'object-coupling', 'literal:alice']);
  assert.match(finding.fixHint, /grew 3 -> 4 .*src\/route\.ts:6/);
  assert.equal(check('--base', baseSha).code, 0, 'without --strict the scan only reports');
});

test('I2: evaluateEntropyGate blocks only newly introduced object-coupling outside allowPaths', (t) => {
  const { repoDir, baseSha, commit, git, root } = createTempGitRepoFixture(t, FILES);
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(stateDir);
  fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({ agnosticPolicy: POLICY }));
  const gate = (headSha, dir = stateDir) => evaluateEntropyGate(repoDir, { baseSha, headSha, stateDir: dir, claim: { id: 'AG' } });

  const added = commit('hardcode', { 'src/route.ts': FILES['src/route.ts'] + "export const owner = { id: 'ALICE' };\n" });
  const blocked = gate(added);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'object-coupling');
  assert.deepEqual([blocked.violations[0].term, blocked.violations[0].base, blocked.violations[0].head], ['alice', 2, 3]);
  assert.ok(blocked.violations[0].sites.includes('src/route.ts:6'));
  assert.equal(gate(added, root).ok, true, 'no policy, no violation');

  const inConfig = commit('seed', { 'src/route.ts': FILES['src/route.ts'], 'config/more.ts': "export const B = 'alice';\n", 'src/doc.ts': '// alice\nexport const x = 1;\n' });
  assert.equal(gate(inConfig).ok, true, 'config/ and comments stay allowed');

  fs.mkdirSync(path.join(repoDir, 'src/net'));
  git('mv', 'src/keys.rs', 'src/net/keys.rs');
  const moved = commit('move');
  assert.equal(gate(moved).ok, true, 'a rename keeps counts flat');
});

test('I3: reviewer pack carries the object-agnosticism checklist while FOUR_PILLARS stays at five', (t) => {
  assert.deepEqual([...FOUR_PILLARS], ['case-overfit', 'boundary-coupling', 'dual-truth', 'dual-control-plane', 'sham-verification']);
  assert.equal(normalizeChallenge({ id: 'C', claimId: 'X', commitSha: 'a'.repeat(40), pillar: 'object-agnosticism' }).pillar, undefined);
  const { repoDir, baseSha, commit } = createTempGitRepoFixture(t, { 'src/index.mjs': 'export const value = 1;\n' });
  const cli = (...args) => {
    const res = spawnSync(BIN, [...args, '--repo', repoDir, '--json'], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  cli('init');
  cli('fix', '--id', 'AG-1', '--title', 'value', '--scope', 'src/index.mjs', '--probe', 'node -e "process.exit(0)"');
  const head = commit('rev', { 'src/index.mjs': "export const value = 2;\nexport const owner = 'connector_a';\n" });
  const { dynamicTask } = cli('pack', '--claim', 'AG-1', '--role', 'reviewer', '--commit', head, '--base', baseSha);
  for (const item of ['Object-agnosticism checklist', 'Object-agnosticism: generic runtime code and formal specs', 'Config-bound capability predicates', 'Opaque UUID identifiers', 'agnosticPolicy']) {
    assert.ok(dynamicTask.includes(item), item);
  }
  assert.match(dynamicTask, /--pillar <sham-verification\|case-overfit\|boundary-coupling\|dual-truth\|dual-control-plane>/);
});

test('v6.1.2: never silent while unconfigured — init scaffolds the slot; status, check and the reviewer pack say so until terms or exempt', (t) => {
  const { repoDir, baseSha, commit } = createTempGitRepoFixture(t, { 'src/index.mjs': 'export const value = 1;\n' });
  const run = (...args) => {
    const res = spawnSync(BIN, [...args, '--repo', repoDir], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    return res.stdout;
  };
  const json = (...args) => JSON.parse(run(...args, '--json'));
  json('init');
  const cfgFile = path.join(repoDir, '.warp', 'config.json'), cfg = () => JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  assert.deepEqual(cfg().agnosticPolicy, { forbiddenLiterals: [], forbiddenKeyPrefixes: [], forbiddenRoleEnums: [], allowPaths: ['**/config/**', '**/configs/**', '**/seed/**', '**/seeds/**', '**/fixtures/**'] });
  json('init');
  assert.equal(cfg().agnosticPolicy.forbiddenLiterals.length, 0, 're-init keeps the existing slot');

  json('fix', '--id', 'AG-2', '--title', 'value', '--scope', 'src/index.mjs', '--probe', 'node -e "process.exit(0)"');
  const head = commit('rev', { 'src/index.mjs': 'export const value = 2;\n' });
  const surfaces = () => ({
    status: json('status').agnosticPolicy, statusText: run('status').includes('AGNOSTIC POLICY : unconfigured'),
    check: json('check'), checkText: run('check').includes('AGNOSTIC POLICY: unconfigured'),
    review: json('pack', '--claim', 'AG-2', '--role', 'reviewer', '--commit', head, '--base', baseSha).dynamicTask.includes('AGNOSTIC POLICY: unconfigured'),
    dispatch: json('dispatch', '--claim', 'AG-2', '--reset').attention.some((a) => a.includes('agnostic policy unconfigured')),
  });
  const loud = surfaces();
  assert.deepEqual([loud.status, loud.statusText, loud.check.ok, loud.check.agnosticPolicy, loud.checkText, loud.review, loud.dispatch], ['unconfigured', true, true, 'unconfigured', true, true, true]);
  assert.equal(loud.check.advisories.length, 1, 'advisory only: exit stays 0');

  for (const [policy, state] of [[{ exempt: true }, 'exempt'], [{ ...cfg().agnosticPolicy, forbiddenLiterals: ['connector_a'] }, 'configured']]) {
    fs.writeFileSync(cfgFile, JSON.stringify({ ...cfg(), agnosticPolicy: policy }));
    const quiet = surfaces();
    assert.deepEqual([quiet.status, quiet.statusText, quiet.check.agnosticPolicy, quiet.check.advisories, quiet.checkText, quiet.review, quiet.dispatch], [state, false, state, [], false, false, false], state);
  }
});

test('v6.1.2: builders learn object agnosticism; SKILL.md stays lean and teaches it; no feedback hashes are tracked', () => {
  const ROOT = path.resolve(import.meta.dirname, '..');
  const store = { listDecisions: () => [], listContracts: () => [], getProbe: () => null };
  const pack = compileContextPack({ store, repoDir: ROOT, claim: { id: 'X', scope: ['src/schema.mjs'] }, role: 'builder', options: { preferWorktree: true } });
  assert.match(pack.stablePrefix, /Object-agnostic: .*come from config, never src\/\.lean literals; IDs stay opaque/);
  const skill = fs.readFileSync(path.join(ROOT, 'SKILL.md'), 'utf8');
  assert.ok(Buffer.byteLength(skill) <= 4500, `SKILL.md is ${Buffer.byteLength(skill)} bytes`);
  for (const k of ['agnosticPolicy', 'object-coupling', '.lean', '"exempt": true', 'unconfigured']) assert.ok(skill.includes(k), k);
  assert.equal(skill.includes('gate is silent'), false);
  const tracked = spawnSync('git', ['grep', '-n', '-E', 'FB-[0-9a-f]{6,}'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(tracked.stdout, '', 'tracked tree carries feedback hashes');
});
