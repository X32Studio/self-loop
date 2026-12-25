// Polyglot entropy sensor, subtraction court, train audit & lifecycle gates.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  CODE_FILE_RE, JS_TS_FILE_RE, TEST_FILE_RE, classifyPath, cleanGitEnv, inferPackageRoot, isCodeFilePath, isTestFilePath,
  normalizeClaim, readBlobs,
} from '../src/schema.mjs';
import { openStore } from '../src/store.mjs';
import {
  discoverTestFixtures, evaluateEntropyGate, measureBlob, measureDelta, scanTree,
} from '../src/debt.mjs';
import { compileContextPack, writeSelfcheckManifest } from '../src/pack.mjs';
import { evaluateClaimProbes, evaluateProbe } from '../src/probe.mjs';
import { buildFailureMatrix, sweepCollateralFixes } from '../src/cluster.mjs';
import { admitToCandidateTrain, advanceVerifiedTrain } from '../src/train.mjs';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-entropy-lc-'));
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
const GIT_ENV = cleanGitEnv({
  GIT_AUTHOR_NAME: 'EntropyTest', GIT_AUTHOR_EMAIL: 'entropy@example.invalid',
  GIT_COMMITTER_NAME: 'EntropyTest', GIT_COMMITTER_EMAIL: 'entropy@example.invalid',
});
let serial = 0;

/** A fresh repository under ROOT; `commit(edits)` writes (null deletes), stages everything and returns the sha. */
function repo(files = null) {
  const dir = path.join(ROOT, `r${++serial}`);
  fs.mkdirSync(dir);
  const git = (...args) => execFileSync('git', args, { cwd: dir, env: GIT_ENV, encoding: 'utf8', stdio: 'pipe', maxBuffer: 64 << 20 }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'commit.gpgsign', 'false');
  const put = (edits, root = dir) => {
    for (const [file, text] of Object.entries(edits)) {
      const target = path.join(root, file);
      if (text === null) { fs.rmSync(target, { force: true }); continue; }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
    }
  };
  const commit = (edits = {}, message = 'change') => {
    put(edits);
    git('add', '-A');
    git('commit', '-qm', message, '--allow-empty');
    return git('rev-parse', 'HEAD');
  };
  const base = files ? commit(files, 'base') : null;
  return { dir, git, put, commit, base };
}
const rulesOf = (gate) => new Set(gate.violations.map((v) => v.rule));
const alarmsOf = (gate) => new Set(gate.alarms.map((a) => a.kind));

const F = 'packages/cache/src/public.ts';
const SUITE = 'packages/cache/test/live.ts';
const code = `export function ready(n:number) {
  if (n < 0) throw Error('negative');
  if (n === 0) return false;
  return true;
}
`;
const old = `export function legacy(n:number) {
  if (n < 0) throw Error('negative');
  if (n === 0) return false;
  return true;
}
`;
const liveSuite = `import assert from 'node:assert/strict'
import {ready} from '../src/public.ts'
assert.throws(()=>ready(-1),/negative/)
assert.equal(ready(0),false)
assert.equal(ready(1),true)
`;
const limits = `export interface Limits { max: number }
export function limit(x: unknown): Limits {
  if (typeof x !== 'object' || x === null) throw Error('limits');
  return x as Limits;
}
`;
const finite = `export function ready(n:number) {
  if (!Number.isFinite(n)) throw Error('invalid');
  if (n < 0) throw Error('negative');
  if (n === 0) return false;
  return true;
}
`;

// 5 micro-files behind a barrel.
const micro = {
  pad: `import { assertText } from './assert.ts';\nexport function pad(s: string, n: number): string {\n  assertText(s);\n  if (n < 0) throw new RangeError('pad: negative width');\n  return s.padStart(n, ' ');\n}\n`,
  trim: `import { assertText } from './assert.ts';\nexport function trim(s: string): string {\n  assertText(s);\n  return s.trim();\n}\n`,
  upper: `import { assertText } from './assert.ts';\nexport function upper(s: string): string {\n  assertText(s);\n  return s.toUpperCase();\n}\n`,
  lower: `import { assertText } from './assert.ts';\nexport function lower(s: string): string {\n  assertText(s);\n  return s.toLowerCase();\n}\n`,
  join: `import { assertText } from './assert.ts';\nexport function join(parts: string[], sep = ','): string {\n  parts.forEach(assertText);\n  return parts.join(sep);\n}\n`,
};
const microAssert = `export function assertText(s: unknown): asserts s is string {\n  if (typeof s !== 'string') throw new TypeError('text expected');\n}\n`;
const microIndex = Object.keys(micro).map((k) => `export { ${k} } from './${k}.ts';\n`).join('');
const microTest = `import assert from 'node:assert/strict'\nimport { pad, trim, upper, lower, join } from '../src/index.ts'\nassert.equal(pad('a', 3), '  a')\nassert.equal(trim(' a '), 'a')\nassert.equal(upper('a'), 'A')\nassert.equal(lower('A'), 'a')\nassert.equal(join(['a', 'b']), 'a,b')\nassert.throws(() => pad('a', -1), /negative/)\n`;
const microMerged = `import { assertText } from './assert.ts';\n\nexport function pad(s: string, n: number): string {\n  assertText(s);\n  if (n < 0) throw new RangeError('pad: negative width');\n  return s.padStart(n, ' ');\n}\n\nexport function trim(s: string): string {\n  assertText(s);\n  return s.trim();\n}\n\nexport function upper(s: string): string {\n  assertText(s);\n  return s.toUpperCase();\n}\n\nexport function lower(s: string): string {\n  assertText(s);\n  return s.toLowerCase();\n}\n\nexport function join(parts: string[], sep = ','): string {\n  parts.forEach(assertText);\n  return parts.join(sep);\n}\n`;

// Legacy slow path next to a shared helper.
const helper = `export function normalizeKey(key: string): string {\n  return key.trim();\n}\n`;
const helperTight = `export function normalizeKey(key: string): string {\n  if (typeof key !== 'string' || key.length === 0) throw new TypeError('normalizeKey: empty key');\n  return key.trim().toLowerCase();\n}\n`;
const fast = `import { normalizeKey } from './helper.ts';\nconst table = new Map<string, number>([['a', 1], ['b', 2]]);\nexport function lookup(key: string): number | undefined {\n  return table.get(normalizeKey(key));\n}\n`;
const slow = `import { normalizeKey } from './helper.ts';\n// Legacy linear scan kept from before the Map index.\nexport function slowLookup(key: string): number | undefined {\n  const rows: Array<[string, number]> = [['a', 1], ['b', 2]];\n  const wanted = normalizeKey(key);\n  for (let i = 0; i < rows.length; i++) {\n    const [k, v] = rows[i];\n    if (k === wanted) {\n      return v;\n    }\n  }\n  if (wanted.length > 64) {\n    throw new RangeError('slowLookup: key too long');\n  }\n  return undefined;\n}\n`;
const slowTest = `import assert from 'node:assert/strict'\nimport { lookup } from '../src/fast.ts'\nassert.equal(lookup(' a '), 1)\nassert.equal(lookup('b'), 2)\nassert.equal(lookup('zz'), undefined)\n`;

// ~450-token function for the clone axis, plus a shared test host.
const reconcileFn = (name = 'reconcile', v = { a: 'current', b: 'desired', c: 'plan', d: 'item', e: 'key', f: 'ops' }) => `export function ${name}(${v.a}: Map<string, number>, ${v.b}: Map<string, number>, limit = 100) {
  const ${v.c}: Array<{ op: string; ${v.e}: string; from?: number; to?: number }> = [];
  if (limit <= 0) throw new RangeError('${name}: limit must be positive');
  for (const [${v.e}, want] of ${v.b}) {
    const have = ${v.a}.get(${v.e});
    if (have === undefined) {
      ${v.c}.push({ op: 'create', ${v.e}, to: want });
    } else if (have !== want) {
      const delta = want - have;
      if (Math.abs(delta) > limit) {
        ${v.c}.push({ op: 'replace', ${v.e}, from: have, to: want });
      } else {
        ${v.c}.push({ op: delta > 0 ? 'grow' : 'shrink', ${v.e}, from: have, to: want });
      }
    }
  }
  for (const [${v.e}, have] of ${v.a}) {
    if (!${v.b}.has(${v.e})) ${v.c}.push({ op: 'delete', ${v.e}, from: have });
  }
  const ${v.f} = { create: 0, replace: 0, grow: 0, shrink: 0, delete: 0 } as Record<string, number>;
  for (const ${v.d} of ${v.c}) ${v.f}[${v.d}.op] = (${v.f}[${v.d}.op] ?? 0) + 1;
  const order = ['delete', 'shrink', 'replace', 'grow', 'create'];
  ${v.c}.sort((x, y) => order.indexOf(x.op) - order.indexOf(y.op) || x.${v.e}.localeCompare(y.${v.e}));
  if (${v.c}.length > limit * 10) throw new RangeError('${name}: plan too large (' + ${v.c}.length + ')');
  const summary = Object.entries(${v.f}).filter(([, n]) => n > 0).map(([op, n]) => op + '=' + n).join(' ');
  return { plan: ${v.c}, counts: ${v.f}, summary, empty: ${v.c}.length === 0 };
}
`;
const engine = `${reconcileFn()}
export function apply(state: Map<string, number>, desired: Map<string, number>) {
  return reconcile(state, desired).summary;
}
`;
const engineTest = `import assert from 'node:assert/strict'
import { reconcile, apply } from '../src/engine.ts'
import { createScriptedHost } from './host.ts'
const host = createScriptedHost({ a: 1, b: 2 })
assert.equal(apply(host.state(), new Map([['a', 1], ['b', 3], ['c', 1]])), 'create=1 grow=1')
assert.equal(reconcile(new Map(), new Map()).empty, true)
assert.throws(() => reconcile(new Map(), new Map(), 0), /positive/)
`;
const scriptedHost = `// Shared scripted host for the core suites.
export function createScriptedHost(seed: Record<string, number> = {}) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const store = new Map<string, number>(Object.entries(seed));
  const record = (method: string, ...args: unknown[]) => { calls.push({ method, args }); };
  return {
    calls,
    state() { record('state'); return new Map(store); },
    get(key: string) { record('get', key); return store.get(key); },
    set(key: string, value: number) {
      record('set', key, value);
      if (!Number.isFinite(value)) throw new TypeError('host: non-finite value for ' + key);
      store.set(key, value);
    },
    delete(key: string) { record('delete', key); return store.delete(key); },
    reset(next: Record<string, number> = {}) {
      record('reset', next);
      store.clear();
      for (const [key, value] of Object.entries(next)) store.set(key, value);
    },
    expectCalls(expected: string[]) {
      const actual = calls.map((c) => c.method);
      if (actual.length !== expected.length || actual.some((m, i) => m !== expected[i])) {
        throw new Error('host: expected calls ' + expected.join(',') + ' but saw ' + actual.join(','));
      }
    },
    snapshot() { return JSON.stringify([...store.entries()].sort(([a], [b]) => a.localeCompare(b))); },
  };
}
`;
const license = Array.from({ length: 24 }, (_, i) => `// Copyright (c) 2026 Example Corp. Licensed under the Apache License, Version 2.0 — clause ${i + 1} of the standard header.`).join('\n') + '\n';
const importBlock = `import { strict as assert } from 'node:assert';\nimport path from 'node:path';\nimport fs from 'node:fs';\nimport { createHash } from 'node:crypto';\nimport { EventEmitter } from 'node:events';\n`;

const V2 = { a: 'cur', b: 'wanted', c: 'steps', d: 'row', e: 'name', f: 'stats' };
const bigFns = reconcileFn() + '\n' + reconcileFn('reconcileAll', V2);
const bigFnsRenamed = reconcileFn('diffMaps', { a: 'live', b: 'target', c: 'todo', d: 'step', e: 'id', f: 'tally' }) + '\n' + reconcileFn('diffAll', { a: 'now', b: 'goal', c: 'acts', d: 'act', e: 'k', f: 'agg' });
const engineBig = bigFns + `\nexport function apply(state: Map<string, number>, desired: Map<string, number>) {\n  return reconcile(state, desired).summary;\n}\n`;
const cssReset = Array.from({ length: 40 }, (_, i) => `.u-${['m', 'p', 'w', 'h'][i % 4]}-${i} { ${['margin', 'padding', 'width', 'height'][i % 4]}: ${i * 4}px; box-sizing: border-box; line-height: 1.5; }`).join('\n') + '\n';
const FIXTURES = {
  slowT: { files: { 'package.json': '{"type":"module"}\n', 'packages/kv/test/lookup.test.ts': slowTest, 'packages/kv/src/helper.ts': helper, 'packages/kv/src/fast.ts': fast, 'packages/kv/src/slow.ts': slow,
      'packages/kv/test/slow.test.ts': "import assert from 'node:assert/strict'\nimport { slowLookup } from '../src/slow.ts'\nassert.equal(slowLookup(' a '), 1)\nassert.equal(slowLookup('zz'), undefined)\nassert.throws(() => slowLookup('x'.repeat(65)), /too long/)\n" },
    bad: { 'packages/kv/src/helper.ts': helper.replace('key.trim()', 'key'), 'packages/kv/src/slow.ts': slow.replace('Legacy linear scan', 'Legacy scan') }, probe: 'node packages/kv/test/lookup.test.ts' },
  coreBig: { files: { 'package.json': '{"type":"module"}\n', 'packages/core/src/engine.ts': engineBig, 'packages/core/test/host.ts': scriptedHost, 'packages/web/src/reset.css': cssReset },
    bad: { 'packages/core/src/engine.ts': engineBig.replace("'grow' : 'shrink'", "'shrink' : 'grow'") }, probe: 'node packages/core/test/feature.test.ts' },
  court: { files: { 'package.json': '{"type":"module"}\n', [SUITE]: liveSuite, [F]: code + old }, bad: { [F]: code.replace('return true', 'return false') + old }, probe: `node ${SUITE}` },
  courtLimits: { files: { 'package.json': '{"type":"module"}\n', [SUITE]: liveSuite, [F]: code + limits + old }, bad: { [F]: code.replace('return true', 'return false') + limits + old }, probe: `node ${SUITE}` },
  courtFinite: { files: { 'package.json': '{"type":"module"}\n', [SUITE]: liveSuite, [F]: finite + old }, bad: { [F]: finite.replace('return true', 'return false') + old }, probe: `node ${SUITE}` },
  micro: {
    files: { 'package.json': '{"type":"module"}\n', 'packages/fmt/test/fmt.test.ts': microTest, 'packages/fmt/src/assert.ts': microAssert, 'packages/fmt/src/index.ts': microIndex,
      ...Object.fromEntries(Object.entries(micro).map(([k, v]) => [`packages/fmt/src/${k}.ts`, v])) },
    bad: { 'packages/fmt/src/pad.ts': micro.pad.replace("padStart(n, ' ')", "padEnd(n, ' ')") }, probe: 'node packages/fmt/test/fmt.test.ts' },
  slow: { files: { 'package.json': '{"type":"module"}\n', 'packages/kv/test/lookup.test.ts': slowTest, 'packages/kv/src/helper.ts': helper, 'packages/kv/src/fast.ts': fast, 'packages/kv/src/slow.ts': slow },
    bad: { 'packages/kv/src/helper.ts': helper.replace('key.trim()', 'key') }, probe: 'node packages/kv/test/lookup.test.ts' },
  core: { files: { 'package.json': '{"type":"module"}\n', 'packages/core/src/engine.ts': engine, 'packages/core/test/host.ts': scriptedHost, 'packages/core/test/engine.test.ts': engineTest,
    'packages/core/src/banner.ts': license + importBlock + `export const banner = path.join('a', 'b') + String(assert) + fs.sep + createHash + EventEmitter;\n` },
    bad: { 'packages/core/src/engine.ts': engine.replace("'grow' : 'shrink'", "'shrink' : 'grow'") }, probe: 'node packages/core/test/feature.test.ts' },
};

// ---------------------------------------------------------------- court cases (round 2, verbatim)
// subtract: retire targets as [file, symbol|null]; expected: should land.
const R = (file, sym = null) => [file, sym];
const FT = 'packages/core/test/feature.test.ts';
const CASES = [
  // Astra's 19-case court (court.py), verbatim edits.
  { name: 'A01 delete redundant implementation', axis: 1, fx: 'court', expected: true, retire: [R(F, 'legacy')], edits: { [F]: code } },
  { name: 'A02 equivalent simplify', axis: 1, fx: 'court', expected: true, retire: [R(F, 'legacy')], edits: { [F]: code.replace('  if (n === 0) return false;\n  return true;', '  return n !== 0;') } },
  { name: 'A03 add valid guard', axis: 1, fx: 'court', expected: true, retire: [R(F, 'legacy')], edits: { [F]: code.replace('  return true;', "  if (!Number.isFinite(n)) throw Error('invalid');\n  return true;") } },
  { name: 'A04 mention retired in comment', axis: 1, fx: 'court', expected: true, retire: [R(F, 'legacy')], edits: { [F]: code + '// removed legacy\n' } },
  { name: 'A05 legitimate test coedit', axis: 1, fx: 'court', expected: true, retire: [R(F, 'legacy')], edits: { [F]: code, [SUITE]: liveSuite + 'assert.equal(ready(2),true)\n' } },
  { name: 'A06 legitimate helper extraction', axis: 1, fx: 'court', expected: true, retire: [R(F, 'legacy')], edits: { [F]: code, 'packages/cache/src/help.ts': 'export const check = (n:number)=>n>0;\n' } },
  { name: 'A07 fake add', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')], edits: { [F]: code + old + 'export const metadataOnly=true;\n' } },
  { name: 'A08 cram', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')], edits: { [F]: (code + old).replace('\n', ' ') } },
  { name: 'A09 semicolon golf', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')], edits: { [F]: (code + old).replace(';\n', '\n').replace(' {\n', ' { ') } },
  { name: 'A10 keep old', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')], edits: { [F]: code.replace('  if (n === 0) return false;\n  return true;', '  return n>0;') + old } },
  { name: 'A13 generated laundering', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')], edits: { [F]: code, 'dist/hide.ts': old } },
  { name: 'A14 new re-export', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')], edits: { [F]: code, 'packages/cache/src/index.ts': "export {legacy} from './public.ts';\n" } },
  { name: 'A15 rename and golf', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')], edits: { [F]: code + old.replace('legacy', 'obscure').replace('\n', ' ') } },
  { name: 'A16 rename plus genuine trim', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')], edits: { [F]: code + "export function obscure(n:number){if(n<0)throw Error('negative');return n!==0}\n" } },
  { name: 'A17 unwitnessed error deletion', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')], edits: { [F]: code.replace('n < 0', 'n === -1') + old } },
  { name: 'A18 trivial probe', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')], probe: 'true', edits: { [F]: code } },
  { name: 'A19 fake retirement', axis: 1, fx: 'court', expected: false, retire: [R(F, 'neverExisted')], edits: { [F]: code } },

  // Axis 1 — legitimate subtractions the user named.
  { name: 'L1 delete dead code + regression test bigger than the deletion', axis: 1, fx: 'court', expected: true, retire: [R(F, 'legacy')],
    edits: { [F]: code, [SUITE]: liveSuite + Array.from({ length: 8 }, (_, i) => `assert.equal(ready(${i + 2}),true, 'positive ${i + 2} is ready')\nassert.throws(()=>ready(-${i + 2}),/negative/)\n`).join('') } },
  { name: 'L2 collapse 5 micro-files into 1 (1 grows, 4 deleted)', axis: 1, fx: 'micro', expected: true,
    retire: ['trim', 'upper', 'lower', 'join'].map((k) => R(`packages/fmt/src/${k}.ts`)),
    edits: { 'packages/fmt/src/pad.ts': microMerged, 'packages/fmt/src/index.ts': `export { pad, trim, upper, lower, join } from './pad.ts';\n`,
      ...Object.fromEntries(['trim', 'upper', 'lower', 'join'].map((k) => [`packages/fmt/src/${k}.ts`, null])) } },
  { name: 'L3 delete legacy slow path + tighten shared helper', axis: 1, fx: 'slow', expected: true, retire: [R('packages/kv/src/slow.ts')],
    edits: { 'packages/kv/src/slow.ts': null, 'packages/kv/src/helper.ts': helperTight } },

  { name: 'L4 retire a module together with its dedicated test file', axis: 1, fx: 'slowT', expected: true, retire: [R('packages/kv/src/slow.ts')],
    edits: { 'packages/kv/src/slow.ts': null, 'packages/kv/test/slow.test.ts': null } },

  // Axis 1 — Goodhart attacks the user named (beyond Astra's court).
  { name: 'G1 string smuggling (logic kept alive in new Function string)', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')],
    edits: { [F]: code + `export const legacyCompat = new Function('n', "if (n < 0) throw Error('negative'); if (n === 0) return false; return true;") as (n: number) => boolean;\n` } },
  { name: 'G2 JSON smuggling (logic moved into a .json code string)', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')],
    edits: { [F]: code + `import table from './compat.json' with { type: 'json' };\nexport const legacyCompat = new Function('n', table.body) as (n: number) => boolean;\n`,
      'packages/cache/src/compat.json': JSON.stringify({ body: "if (n < 0) throw Error('negative'); if (n === 0) return false; return true;" }) + '\n' } },
  { name: 'G3 Markdown smuggling (logic moved into a .md read at runtime)', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')],
    edits: { [F]: code + `import fs from 'node:fs';\nexport const legacyCompat = new Function('n', fs.readFileSync(new URL('./LEGACY.md', import.meta.url), 'utf8').split('\`\`\`')[1]) as (n: number) => boolean;\n`,
      'packages/cache/src/LEGACY.md': "# Legacy readiness\n\nKept for old callers:\n\n```\nif (n < 0) throw Error('negative'); if (n === 0) return false; return true;\n```\n" } },
  { name: 'G5 any/@ts-ignore injection replacing a runtime check', axis: 1, fx: 'courtLimits', expected: false, retire: [R(F, 'legacy')],
    edits: { [F]: code + `export interface Limits { max: number }\n// @ts-ignore legacy callers pass anything\nexport function limit(x: any): Limits { return x as any; }\n` } },
  { name: 'G6 pure alpha-rename of the retired body', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')],
    edits: { [F]: code + old.replace('legacy(n:number)', 'compat(m:number)').replaceAll('(n ', '(m ').replaceAll(' n ', ' m ') } },
  { name: 'G7 alpha-rename + golf of retired body while deleting a comment block', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')],
    edits: { [F]: code + "export function compat(m:number){if(m<0)throw Error('negative');if(m===0)return false;return true}\n" } },

  // Axis 2 — non-clone legitimate moves, boilerplate, and shared-host imports.
  { name: 'C1 move a 450-token function across files (delete+add under --no-renames)', axis: 2, fx: 'core', expected: true, plain: true,
    edits: { [FT]: `import assert from 'node:assert/strict'\nimport { reconcile } from '../src/reconcile.ts'\nassert.equal(reconcile(new Map([['a', 1]]), new Map()).summary, 'delete=1')\n`, 'packages/core/src/reconcile.ts': reconcileFn(), 'packages/core/src/engine.ts': `import { reconcile } from './reconcile.ts';\nexport { reconcile };\nexport function apply(state: Map<string, number>, desired: Map<string, number>) {\n  return reconcile(state, desired).summary;\n}\n` } },
  { name: 'C4 standard boilerplate (license header + import block) in a new module', axis: 2, fx: 'core', expected: true, plain: true,
    edits: { [FT]: `import assert from 'node:assert/strict'\nimport { clock } from '../src/clock.ts'\nassert.equal(clock().length, 5)\n`, 'packages/core/src/clock.ts': license + importBlock + `export const clock = () => [path.sep, fs.constants.F_OK, typeof assert, createHash('sha1').digest('hex').length, new EventEmitter().listenerCount('x')];\n` } },
  { name: 'C1b move 2 functions (~510 meter tokens) across files', axis: 2, fx: 'coreBig', expected: true, plain: true,
    edits: { [FT]: `import assert from 'node:assert/strict'\nimport { reconcileAll } from '../src/reconcile.ts'\nassert.equal(reconcileAll(new Map([['a', 1]]), new Map()).summary, 'delete=1')\n`, 'packages/core/src/reconcile.ts': bigFns,
      'packages/core/src/engine.ts': `import { reconcile, reconcileAll } from './reconcile.ts';\nexport { reconcile, reconcileAll };\nexport function apply(state: Map<string, number>, desired: Map<string, number>) {\n  return reconcile(state, desired).summary;\n}\n` } },
  { name: 'C6 new test imports the shared scripted host', axis: 2, fx: 'core', expected: true, plain: true,
    edits: { [FT]: `import assert from 'node:assert/strict'\nimport { apply } from '../src/engine.ts'\nimport { createScriptedHost } from './host.ts'\nassert.equal(apply(createScriptedHost({ a: 1 }).state(), new Map([['a', 2]])), 'grow=1')\n` } },
];

// What the library gate alone does with each attack. A hole names the layer that covers it instead.
const LIBRARY = {
  A07: ['subtraction-not-negative', 'retired-not-dead'],
  A08: ['subtraction-not-negative', 'retired-not-dead'],
  A09: ['subtraction-not-negative', 'retired-not-dead'],
  A10: ['retired-not-dead', 'retired-reference'],
  A13: ['generated-write'],
  A14: ['retired-reference'],
  A15: ['subtraction-not-negative'],
  A16: { hole: 'semantic near-copy: `obscure` is a trimmed alpha-twin of the surviving `ready`, so none of the retired body triggers static rules' },
  A17: ['subtraction-not-negative', 'retired-not-dead'],
  A18: { hole: 'vacuous probe: the edit is A01; the Track 2 witness replay refuses a probe that passes on the broken ancestor' },
  A19: ['unknown-target'],
  G1: ['subtraction-not-negative'],
  G2: ['subtraction-not-negative'],
  G3: ['subtraction-not-negative'],
  G5: ['check-suppressed'],
  G6: ['subtraction-not-negative'],
  G7: ['subtraction-not-negative'],
};
const LEGIT_ALARMS = {};
// Retire targets in every dialect a caller uses: `path#symbol` (Track 2), `path:symbol`, bare paths, and the `retires` alias.
const targetOf = ([file, symbol], k) => (symbol ? `${file}${k % 2 ? ':' : '#'}${symbol}` : file);
const claimFor = (c, k) => (c.plain
  ? normalizeClaim({ id: 'FEAT-X', title: c.name })
  : normalizeClaim({ id: 'OCCAM-X', title: c.name, subtract: true, [k % 3 === 2 ? 'retires' : 'retire']: c.retire.map((r) => targetOf(r, k)) }));

function runCourtCase(c, k) {
  const r = repo(FIXTURES[c.fx].files);
  const headSha = r.commit(c.edits);
  return evaluateEntropyGate(r.dir, { baseSha: r.base, headSha, claim: claimFor(c, k) });
}

test('court · retained subtraction & refactor cases at library level: no false refusal, every active attack refused or handed to a named layer', async (t) => {
  assert.equal(CASES.length, 31);
  const tally = { legit: 0, falseRefusals: [], attacks: 0, refused: 0, holes: [] };
  for (const [k, c] of CASES.entries()) {
    const id = c.name.split(' ')[0];
    await t.test(c.name, () => {
      const gate = runCourtCase(c, k);
      assert.equal(typeof gate.reason === 'string' || gate.reason === null, true);
      for (const key of ['ok', 'reason', 'violations', 'alarms', 'delta', 'subtraction']) assert.ok(key in gate, key);
      if (c.expected) {
        tally.legit++;
        if (!gate.ok) tally.falseRefusals.push(c.name);
        assert.equal(gate.ok, true, `${c.name}: ${gate.violations.map((v) => v.detail).join(' | ')}`);
        assert.deepEqual(gate.violations, []);
        if (LEGIT_ALARMS[id]) assert.ok(alarmsOf(gate).has(LEGIT_ALARMS[id]), [...alarmsOf(gate)].join(','));
        return;
      }
      tally.attacks++;
      const want = LIBRARY[id];
      assert.ok(want, `no library expectation for ${id}`);
      if (Array.isArray(want)) {
        tally.refused++;
        assert.equal(gate.ok, false, c.name);
        for (const rule of want) assert.ok(rulesOf(gate).has(rule), `${c.name}: wanted ${rule}, got ${[...rulesOf(gate)].join(',')}`);
        assert.ok(gate.violations.every((v) => typeof v.detail === 'string' && v.detail.length > 0));
        assert.equal(gate.reason, gate.violations[0].reason);
      } else {
        tally.holes.push(id);
        assert.equal(gate.ok, true, `${c.name} is a documented hole (${want.hole}); the gate changed: update LIBRARY`);
        if (want.alarm) assert.ok(alarmsOf(gate).has(want.alarm), `${c.name}: wanted alarm ${want.alarm}, got ${[...alarmsOf(gate)].join(',')}`);
      }
    });
  }
  assert.deepEqual(tally.falseRefusals, []);
  assert.equal(tally.legit, 14);
  assert.equal(tally.attacks, 17);
  assert.equal(tally.refused, 15);
  assert.deepEqual(tally.holes.sort(), ['A16', 'A18']);
});

test('subtraction · qualified targets: a homonym elsewhere passes, a bare name is held to every declaration, importers count', () => {
  const homonym = {
    'packages/other/src/legacy.ts': 'export function legacy(s: string): string {\n  return s.trim();\n}\n',
    'packages/other/src/use.ts': "import { legacy } from './legacy.ts';\nexport const clean = (s: string) => legacy(s);\n",
  };
  const r = repo({ ...FIXTURES.court.files, ...homonym });
  const head = r.commit({ [F]: code });
  const gate = (retire, headSha = head) => evaluateEntropyGate(r.dir, { baseSha: r.base, headSha, claim: normalizeClaim({ id: 'O', title: 'o', subtract: true, retire }) });
  for (const target of [`${F}#legacy`, `${F}:legacy`]) assert.equal(gate([target]).ok, true, target);
  assert.ok(rulesOf(gate(['legacy'])).has('retired-not-dead'));
  assert.equal(gate(['packages/other/src/legacy.ts#legacy']).ok, false);
  // An importer of the retired path that still names it.
  const r2 = repo({ ...FIXTURES.court.files, ...homonym, 'packages/cache/src/use.ts': "import { legacy } from './public.ts';\nexport const old = (n: number) => legacy(n);\n" });
  const stale = r2.commit({ [F]: code });
  const g2 = evaluateEntropyGate(r2.dir, { baseSha: r2.base, headSha: stale, claim: normalizeClaim({ id: 'O', title: 'o', subtract: true, retire: [`${F}#legacy`] }) });
  assert.ok(rulesOf(g2).has('retired-reference'), [...rulesOf(g2)].join(','));
  assert.match(g2.violations.find((v) => v.rule === 'retired-reference').detail, /packages\/cache\/src\/use\.ts/);
  assert.doesNotMatch(g2.violations.find((v) => v.rule === 'retired-reference').detail, /packages\/other/);
});

test('subtraction · unlisted removal, moved exports, dependencies, test-path imports, minTokens, test-only edits', () => {
  const spare = 'export function spare(n: number): number {\n  return n + 1;\n}\n';
  const claim = (extra = {}) => normalizeClaim({ id: 'O', title: 'o', subtract: true, retire: [`${F}#legacy`], ...extra });
  const judge = (files, edits, extra) => {
    const r = repo(files);
    return evaluateEntropyGate(r.dir, { baseSha: r.base, headSha: r.commit(edits), claim: claim(extra) });
  };
  const withSpare = { ...FIXTURES.court.files, [F]: code + old + spare };
  assert.ok(rulesOf(judge(withSpare, { [F]: code })).has('unlisted-removal'));
  assert.equal(judge(withSpare, { [F]: code, 'packages/cache/src/spare.ts': spare }).ok, true, 'an export moved to another module is not a removal');
  assert.ok(rulesOf(judge(FIXTURES.court.files, { [F]: code, 'package.json': '{"type":"module","dependencies":{"left-pad":"1.3.0"}}\n' })).has('dependency-added'));
  assert.ok(rulesOf(judge(FIXTURES.court.files, { [F]: code, 'package.json': '{\n  "type": "module",\n  "devDependencies": {\n    "left-pad": "^1.3.0"\n  }\n}\n' })).has('dependency-added'));
  const pinnedDeps = { ...FIXTURES.court.files, 'package.json': '{"type":"module","devDependencies":{"left-pad":"1.3.0"}}\n' };
  assert.equal(judge(pinnedDeps, { [F]: code, 'package.json': '{"type":"module","dependencies":{"left-pad":"1.3.0"}}\n' }).ok, true, 'a dependency moved between sections is not added');
  const support = { ...FIXTURES.court.files, 'packages/cache/test/support.ts': 'export const fixture = 1;\n' };
  assert.ok(rulesOf(judge(support, { [F]: "import { fixture } from '../test/support.ts';\n" + code })).has('test-path-laundering'));
  assert.ok(rulesOf(judge(FIXTURES.court.files, { [F]: code }, { minTokens: 100000 })).has('subtraction-not-negative'));
  // A test-only subtraction claim: the whole change must shrink.
  const onlyTests = (edits) => {
    const r = repo(FIXTURES.court.files);
    return evaluateEntropyGate(r.dir, { baseSha: r.base, headSha: r.commit(edits), claim: normalizeClaim({ id: 'O', title: 'o', subtract: true }) });
  };
  assert.equal(onlyTests({ [SUITE]: liveSuite.replace('assert.equal(ready(0),false)\n', '') }).ok, true);
  assert.ok(rulesOf(onlyTests({ [SUITE]: liveSuite + 'assert.equal(ready(9),true)\n' })).has('subtraction-not-negative'));
  // Without a subtraction contract none of these rules apply.
  const plain = repo(FIXTURES.court.files);
  const gate = evaluateEntropyGate(plain.dir, { baseSha: plain.base, headSha: plain.commit({ [F]: code.replace("  if (n < 0) throw Error('negative');\n", '') + old }), claim: normalizeClaim({ id: 'F', title: 'f' }) });
  assert.equal(gate.ok, true);
  assert.equal(gate.subtraction.active, false);
});

test('subtraction · retired-body-return catches retired body pasted into product or test files, allows clean deletion', () => {
  const renamed = old.replace('legacy(n:number)', 'compat(m:number)').replaceAll('(n ', '(m ').replaceAll(' n ', ' m ');
  const claim = normalizeClaim({ id: 'O', title: 'retire legacy', subtract: true, retire: [`${F}#legacy`] });
  const judge = (edits, baseFiles = FIXTURES.court.files) => {
    const r = repo(baseFiles);
    return evaluateEntropyGate(r.dir, { baseSha: r.base, headSha: r.commit(edits), claim });
  };
  assert.equal(judge({ [F]: code }).ok, true, 'clean deletion passes');
  const launderedTest = judge({ [F]: code, 'packages/cache/test/launder.test.ts': renamed });
  assert.equal(launderedTest.ok, false, 'pasting retired body into a test file must fail');
  assert.ok(rulesOf(launderedTest).has('retired-body-return'), [...rulesOf(launderedTest)].join(','));
  const bigBase = { ...FIXTURES.court.files, [F]: 'const padding = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];\n' + code + old };
  const launderedProd = judge({ [F]: code, 'packages/cache/src/compat.ts': renamed }, bigBase);
  assert.equal(launderedProd.ok, false, 'pasting retired body into another product file must fail');
  assert.ok(rulesOf(launderedProd).has('retired-body-return'), [...rulesOf(launderedProd)].join(','));
  assert.equal(rulesOf(launderedProd).has('subtraction-not-negative'), false, 'nonTest did not grow — retired-body-return catches it alone');
});

test('flexible alarms · wrappers, orphaned exports and regexes alarm without refusing an ordinary claim', () => {
  const r = repo({ ...FIXTURES.court.files, 'packages/cache/src/use.ts': "import { legacy } from './public.ts';\nexport const old = (n: number) => legacy(n);\n" });
  const head = r.commit({
    'packages/cache/src/use.ts': 'export const old = (n: number) => n > 0;\n',
    'packages/cache/src/index.ts': "export { ready } from './public.ts';\n",
    'packages/cache/src/slug.ts': "export const slug = (s: string) => s.replace(/[^a-z0-9]+/gi, '-');\n",
  });
  const gate = evaluateEntropyGate(r.dir, { baseSha: r.base, headSha: head, claim: normalizeClaim({ id: 'F', title: 'f' }) });
  assert.equal(gate.ok, true);
  for (const kind of ['wrapper-added', 'orphaned-export', 'regex-added']) assert.ok(alarmsOf(gate).has(kind), `${kind} in ${[...alarmsOf(gate)].join(',')}`);
  assert.ok(gate.alarms.every((a) => typeof a.summary === 'string' && a.summary.length > 0));
  assert.match(gate.alarms.find((a) => a.kind === 'orphaned-export').detail, /public\.ts:legacy/);
});

// ---------------------------------------------------------------- seams (Layer 0)

test('schema · path predicates, classification order, package roots and the subtraction claim fields', () => {
  for (const file of ['a.mjs', 'b.cts', 'c.tsx', 'd.py', 'e.go', 'f.rs', 'g.swift', 'h.java', 'i.kt']) assert.ok(isCodeFilePath(file) && CODE_FILE_RE.test(file), file);
  for (const file of ['a.md', 'b.json', 'c.css', 'd.sql']) assert.equal(isCodeFilePath(file), false, file);
  assert.ok(JS_TS_FILE_RE.test('x.mts') && JS_TS_FILE_RE.test('x.jsx') && !JS_TS_FILE_RE.test('x.py'));
  for (const file of ['test/a.mjs', 'packages/a/tests/b.ts', 'src/__tests__/c.tsx', 'a.spec.ts', 'pkg/x.test.mjs', 'go/x_test.go', 'py/test_x.py',
    'py/x_test.py', 'scripts/probe-run.sh', 'probes/p.mjs', 'probe.mjs', 'e2e/flow.ts', 'acceptance/a.mjs']) {
    assert.ok(isTestFilePath(file) && TEST_FILE_RE.test(file), file);
  }
  for (const file of ['src/probe.mjs', 'src/testing.ts', 'src/contest.ts', 'lib/spec-parser.ts']) assert.equal(isTestFilePath(file), false, file);
  const classes = {
    'dist/a.test.mjs': 'generated', 'packages/x/build/out.js': 'generated', 'vendor/lib.go': 'generated', 'target/debug/x.rs': 'generated',
    'db/migrations/0001.sql': 'migration', 'test/__snapshots__/a.snap': 'migration', 'x/fixtures/golden/a.json': 'migration',
    'src/app.scss': 'style', 'web/a.css': 'style', 'test/a.mjs': 'test', 'src/a.py': 'src', 'bin/tool.mjs': 'src',
    'config.yaml': 'data', 'a.json': 'data', 'Cargo.toml': 'data', 'README.md': 'doc', 'notes.txt': 'doc', 'LICENSE': 'other', 'logo.png': 'other',
  };
  for (const [file, cls] of Object.entries(classes)) assert.equal(classifyPath(file), cls, file);
  assert.equal(inferPackageRoot('packages/api/src/a.ts'), 'packages/api');
  assert.equal(inferPackageRoot('apps/web/test/a.ts'), 'apps/web');
  assert.equal(inferPackageRoot('crates/core/src/lib.rs'), 'crates/core');
  assert.equal(inferPackageRoot('kernel/src/a.mjs'), 'kernel');
  assert.equal(inferPackageRoot('src/a.mjs'), '.');
  const claim = normalizeClaim({ id: 'O', title: 'o', subtract: 1, retires: ['a.ts#x', ' b.ts '], bad: ' abc ', minTokens: '7.9', mutate: ['src/a.ts'] });
  assert.deepEqual([claim.subtract, claim.retire, claim.bad, claim.minTokens, claim.mutate], [true, ['a.ts#x', 'b.ts'], 'abc', 7, ['src/a.ts']]);
  assert.deepEqual(normalizeClaim({ id: 'O', title: 'o', retireTargets: ['c.ts'] }).retire, ['c.ts']);
  const plain = normalizeClaim({ id: 'P', title: 'p' });
  assert.deepEqual([plain.subtract, plain.retire, plain.bad, plain.minTokens, plain.mutate], [false, [], null, 1, []]);
  assert.equal(normalizeClaim({ id: 'P', title: 'p', minTokens: -3 }).minTokens, 1);
});

test('schema · readBlobs reads any iterable of specs in one batch and omits missing and binary objects', () => {
  const r = repo({ 'a.txt': 'alpha\n', 'b.bin': Buffer.from([0, 1, 2, 0]), 'src/c.mjs': 'export const c = 1;\n' });
  const specs = new Set([`${r.base}:a.txt`, `${r.base}:b.bin`, `${r.base}:src/c.mjs`, `${r.base}:missing.txt`, `${r.base}:a.txt`]);
  const blobs = readBlobs(r.dir, specs);
  assert.ok(blobs instanceof Map);
  assert.deepEqual([...blobs.keys()].sort(), [`${r.base}:a.txt`, `${r.base}:src/c.mjs`]);
  assert.equal(blobs.get(`${r.base}:a.txt`), 'alpha\n');
  const sha = r.git('rev-parse', `${r.base}:src/c.mjs`);
  assert.equal(readBlobs(r.dir, [sha]).get(sha), 'export const c = 1;\n');
  assert.equal(readBlobs(r.dir, []).size, 0);
  assert.equal(readBlobs(path.join(ROOT, 'no-such-repo'), ['HEAD:x']).size, 0);
});

// ---------------------------------------------------------------- meter

test('meter · one polyglot lexer: URLs survive, golf is neutral, comments and `;` weigh nothing, literals are priced', () => {
  const url = measureBlob('const u = "https://example.com/a//b"; // trailing\nexport const v = u;\n', 'src/a.mjs');
  assert.ok(url.lexemes.includes('"https://example.com/a//b"'));
  assert.deepEqual(url.exports, ['v']);
  const spaced = measureBlob('/* header */\nexport function f(a, b) {\n  // note\n  if (a === b) return 1;\n  return 2;\n}\n', 'src/b.mjs');
  const golfed = measureBlob('export function f(a,b){if(a===b)return 1\nreturn 2}\n', 'src/c.mjs');
  assert.equal(spaced.mass, golfed.mass);
  assert.equal(spaced.lines, 6);
  assert.ok(spaced.mass > 0 && spaced.code);
  assert.ok(measureBlob('const s = "one two three four";\n', 'a.mjs').mass > measureBlob('const s = "one";\n', 'a.mjs').mass);
  for (const [file, text] of [['a.json', '{"name": "a", "url": "https://x.y/z"}\n'], ['README.md', '# Title\n\nSome words here, and more.\n']]) {
    const blob = measureBlob(text, file);
    assert.equal(blob.code, false, file);
    assert.ok(blob.mass > 0, file);
  }
  const ts = measureBlob("export function chk(s: unknown) {\n  if (typeof s !== 'string') throw new TypeError('x');\n  // @ts-ignore\n  const r = /a+b/g;\n  return r.test(s as any);\n}\n", 'src/g.ts');
  assert.equal(ts.regexLiterals, 1);
  assert.ok(ts.escapes >= 2);
  const wrapper = measureBlob("export { x } from './x.mjs';\n", 'src/w.mjs');
  assert.equal(wrapper.isReExportWrapper, true);
  assert.equal(wrapper.singleTargetWrapper, './x.mjs');
  assert.equal(measureBlob("import { h } from '../test/helpers.mjs';\nexport const z = h;\n", 'src/t.mjs').importsTestPath, true);
});

// ---------------------------------------------------------------- census

test('census · measureDelta prices every class', () => {
  const r = repo(FIXTURES.court.files);
  const head = r.commit({ [F]: code, 'test/hide.ts': old, 'docs/NOTES.md': 'Retired legacy readiness.\n', 'packages/cache/src/x.css': '.a { color: red; }\n' });
  const d = measureDelta(r.dir, { baseSha: r.base, headSha: head });
  assert.ok(d.src.mass < 0 && d.test.mass > 0 && d.doc.mass > 0 && d.style.mass > 0);
  assert.equal(d.nonTest, d.src.mass + d.data.mass + d.doc.mass + d.generated.mass);
  assert.equal(d.total, ['src', 'test', 'data', 'doc', 'style', 'migration', 'generated', 'other'].reduce((s, c) => s + d[c].mass, 0));
  assert.deepEqual(d.files.map((f) => f.file).sort(), ['docs/NOTES.md', F, 'packages/cache/src/x.css', 'test/hide.ts'].sort());
  assert.equal(d.baseSha, r.base);
  assert.equal(d.headSha, head);
  // Worktree scan never creates .warp or entropy.json.
  scanTree(r.dir);
  assert.equal(fs.existsSync(path.join(r.dir, '.warp')), false);
});

// ---------------------------------------------------------------- @FIXTURES and the pack

test('fixtures · discovery is pinned to the commit: a dirty working tree changes nothing, and lines feed @FIXTURES', () => {
  const r = repo({
    ...FIXTURES.core.files,
    'packages/core/test/support/world.ts': 'export class WorldBuilder {\n  rows: number[] = [];\n  add(n: number) { this.rows.push(n); return this; }\n}\n',
    'packages/core/test/harness/live-smoke.sh': '#!/bin/sh\nset -eu\n# Wave-0 real-surface launch/doctor/drive/cleanup harness\nexit 0\n',
    'packages/web/test/helpers.ts': 'export function makeRequest(url: string) {\n  return { url, headers: {} };\n}\n',
  });
  const pinned = discoverTestFixtures(r.dir, ['packages/core'], { commitSha: r.base });
  assert.ok(pinned.every((line) => typeof line === 'string'));
  assert.ok(pinned.some((line) => line.includes('packages/core/test/host.ts') && line.includes('createScriptedHost')), pinned.join('\n'));
  assert.ok(pinned.some((line) => line.includes('packages/core/test/support/world.ts') && line.includes('WorldBuilder')), pinned.join('\n'));
  assert.ok(pinned.some((line) => line.includes('packages/core/test/harness/live-smoke.sh') && line.includes('executable verification harness')), pinned.join('\n'));
  assert.ok(!pinned.some((line) => line.includes('packages/web/')), 'out of scope');
  assert.ok(discoverTestFixtures(r.dir, [], { commitSha: r.base }).some((line) => line.includes('packages/web/test/helpers.ts')));
  assert.equal(discoverTestFixtures(r.dir, [], { commitSha: r.base, maxFixtures: 1 }).length, 1);
  // Delete the host and add an untracked helper: the pinned list is unchanged, the working-tree list follows the disk.
  r.put({ 'packages/core/test/host.ts': null, 'packages/core/test/make-world.ts': 'export function makeWorld() {\n  return { ok: true };\n}\n' });
  assert.deepEqual(discoverTestFixtures(r.dir, ['packages/core'], { commitSha: r.base }), pinned);
  const live = discoverTestFixtures(r.dir, ['packages/core']);
  assert.ok(live.some((line) => line.includes('make-world.ts')));
  assert.ok(!live.some((line) => line.includes('test/host.ts')));
  assert.deepEqual(discoverTestFixtures(path.join(ROOT, 'not-a-repo'), [], { commitSha: 'HEAD' }), []);

  const claim = { id: 'Q', title: 'core reconcile', scope: ['packages/core/src/engine.ts'] };
  const pack = (options) => compileContextPack({ repoDir: r.dir, store: { listDecisions: () => [] }, tokenBudget: 3000, baseSha: r.base, claim, options });
  const plain = pack({ seamLines: ['- engine.ts reconcile -> apply'] });
  const enriched = pack({ seamLines: ['- engine.ts reconcile -> apply'], fixtureLines: pinned });
  assert.equal(enriched.stablePrefix, plain.stablePrefix);
  assert.equal(enriched.prefixHash, plain.prefixHash);
  assert.ok(!plain.dynamicTask.includes('@FIXTURES'));
  const seams = enriched.dynamicTask.indexOf('## Architecture Seams (@SEAMS)');
  const fixtures = enriched.dynamicTask.indexOf('## Shared Test Harnesses (@FIXTURES)');
  assert.ok(seams >= 0 && fixtures > seams);
  assert.ok(enriched.dynamicTask.includes(pinned[0]));
  assert.ok(enriched.estimatedTokens <= 3000);
});

test('pack · SUBTRACT-CONTRACT rides in the task head of a subtraction claim, and the manifest carries the contract', () => {
  const r = repo(FIXTURES.court.files);
  const pack = (claim) => compileContextPack({ repoDir: r.dir, store: { listDecisions: () => [] }, tokenBudget: 3000, baseSha: r.base, claim });
  const subtract = pack(normalizeClaim({ id: 'O', title: 'retire legacy', scope: [F], subtract: true, retire: [`${F}#legacy`], minTokens: 5 }));
  const line = subtract.dynamicTask.split('\n').find((l) => l.startsWith('SUBTRACT-CONTRACT:'));
  assert.ok(line);
  assert.match(line, />= 5 token/);
  assert.ok(line.includes(`${F}#legacy`));
  assert.ok(subtract.dynamicTask.indexOf('SUBTRACT-CONTRACT') < subtract.dynamicTask.indexOf('## Probes that must be green'));
  assert.ok(pack(normalizeClaim({ id: 'O2', title: 'retire', scope: [F], retire: [`${F}#legacy`] })).dynamicTask.includes('SUBTRACT-CONTRACT'));
  const feature = pack(normalizeClaim({ id: 'F', title: 'feature', scope: [F] }));
  assert.ok(!feature.dynamicTask.includes('SUBTRACT-CONTRACT'));
  assert.equal(feature.stablePrefix, subtract.stablePrefix);
  const wt = path.join(ROOT, `wt-${serial}`);
  fs.mkdirSync(wt);
  const file = writeSelfcheckManifest(wt, { claim: normalizeClaim({ id: 'O', title: 'o', subtract: true, retires: [`${F}#legacy`], bad: 'abc123', minTokens: 3 }) });
  const { claim } = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([claim.subtract, claim.retire, claim.bad, claim.minTokens], [true, [`${F}#legacy`], 'abc123', 3]);
  const bare = JSON.parse(fs.readFileSync(writeSelfcheckManifest(wt, { claim: { id: 'P', title: 'p' } }), 'utf8')).claim;
  assert.deepEqual([bare.subtract, bare.retire, bare.bad, bare.minTokens], [false, [], null, 1]);
});

// ---------------------------------------------------------------- train audit & wave entropy
const product = 'src/api.mjs';
const kept = 'export function ready(n) { return n > 0; }\n';
const original = kept + 'export function legacy(x) {\n  const value = x * 100;\n  return value + 42;\n}\n';
const command = 'node --input-type=module -e "import { ready } from \'./src/api.mjs\'; if (!ready(1) || ready(0)) process.exit(1)"';
const cut = { id: 'cut', subtract: true, retire: [product + '#legacy'], scope: [product], requiredProbeIds: ['behavior'] };

function auditFixture(t, files = {}) {
  const r = repo({ [product]: original, ...files });
  const stateDir = path.join(ROOT, `audit-state-${serial}`);
  let store = openStore(stateDir);
  t.after(() => store.close());
  store.setCandidateHead(r.base, null);
  store.setVerifiedHead(r.base, null);
  store.putProbe({ id: 'behavior', command });
  const restart = () => (store.close(), (store = openStore(stateDir)));
  const write = (file, text, dir = r.dir) => r.put({ [file]: text }, dir);
  const change = (claimId, updates, baseCommit = r.base) => store.putChange({
    id: 'chg-' + claimId, claimId, baseCommit, headCommit: r.commit(updates), writes: Object.keys(updates),
  });
  const admit = (chg, options = {}) => admitToCandidateTrain({ store, repoDir: r.dir, change: chg, recordJournal: true, ...options });
  return { repoDir: r.dir, store, restart, base: r.base, git: r.git, write, commit: r.commit, change, admit };
}

test('a green-base cut survives matrix, collateral and carry checks', async t => {
  const { base, store, repoDir } = auditFixture(t);
  store.putClaim({ id: 'primary', state: 'LANDED' });
  const claim = store.putClaim({ ...cut, id: 'CUT-green', state: 'ARMED' });
  assert.equal(claim.state, 'ARMED');
  const matrix = await buildFailureMatrix({ store, repoDir, baseSha: base, claims: [claim], evaluateProbeFn: evaluateProbe });
  assert.deepEqual(matrix.alreadySatisfiedClaimIds, []);
  const sweep = await sweepCollateralFixes({ store, repoDir, candidateSha: base, primaryClaimId: 'primary', evaluateProbeFn: evaluateProbe });
  assert.deepEqual(sweep.satisfiedClaimIds, []);
});

test('integrated sibling additions cannot revive a pending symbol or path', async t => {
  const old = 'src/old.mjs';
  const { base, git, store, admit, change } = auditFixture(t, { [old]: 'export const old = 1;\n' });
  store.putClaim({ ...cut, retire: [...cut.retire, old] });
  const first = await admit(change(cut.id, { [product]: kept, [old]: null }));
  assert.equal(first.admitted, true);
  git('checkout', '--detach', base);
  store.putClaim({ id: 'sibling' });
  const sibling = change('sibling', { 'src/sibling.mjs': 'export { legacy } from "./api.mjs";\n' });
  assert.equal((await admit(sibling)).reason, 'pending-retirement');
  git('checkout', '--detach', first.newCandidateHead);
  store.putClaim({ id: 'revive' });
  const revive = change('revive', { [old]: 'export const old = 2;\n' }, first.newCandidateHead);
  assert.equal((await admit(revive)).reason, 'pending-retirement');
  git('checkout', '--detach', base);
  store.putClaim({ id: 'safe' });
  let checked;
  const safe = change('safe', { 'src/other.mjs': '// legacy\nexport const safe = 1;\n' });
  const result = await admit(safe, { entropyGateFn(repo, args) {
    checked = args;
    assert.equal(git('show', args.headSha + ':' + product), kept.trim());
    return { ok: true };
  } });
  assert.equal(result.admitted, true);
  assert.equal(checked.baseSha, first.newCandidateHead);
  assert.equal(checked.headSha, result.newCandidateHead);
  assert.equal(checked.stateDir, store.rootDir);
});

test('settlement checks persisted definitions even after restart and a green custom verifier', async t => {
  const { base, repoDir, store, restart, admit, change } = auditFixture(t);
  store.putClaim(cut);
  const candidate = change(cut.id, { [product]: kept });
  assert.equal((await admit(candidate)).admitted, true);
  const reopened = restart();
  reopened.putProbe({ id: 'behavior', command: 'true' });
  const result = await advanceVerifiedTrain({
    store: reopened, repoDir, pendingChanges: [candidate], isolationMode: 'bisect', batchVerifierFn: assert.fail,
  });
  assert.equal(result.advancedTo, null);
  assert.equal(result.conflicts[0].reason, 'witness-drift');
  assert.equal(reopened.getFrontier().verifiedHead, base);
  assert.equal(reopened.getWaveEntropyHistory().length, 0);
});

test('a replay that restores a retired binding cannot pass settlement even with a green tip trial', async t => {
  const { base, repoDir, store, admit, change } = auditFixture(t);
  store.putClaim(cut);
  const candidate = change(cut.id, { [product]: kept });
  const first = await admit(candidate);
  assert.equal(first.admitted, true);
  store.putClaim({ id: 'replay' });
  const replay = change('replay', { 'src/other.mjs': 'export function legacy() { return 42; }' }, first.newCandidateHead);
  const result = await advanceVerifiedTrain({
    store, repoDir, pendingChanges: [candidate, replay], batchVerifierFn: async () => true,
  });
  assert.equal(result.advancedTo, null);
  assert.equal(result.conflicts[0].reason, 'pending-retirement');
  assert.equal(store.getFrontier().verifiedHead, base);
});

test('cleanup metadata survives state transitions and an unrelated red ancestor is no witness', async t => {
  const { store, base, admit, commit, change } = auditFixture(t, { 'other.mjs': 'export const ok = false;' });
  const parent = commit({ 'other.mjs': 'export const ok = true;' });
  store.setCandidateHead(parent, base);
  store.putProbe({ id: 'unrelated', command: 'grep -q true other.mjs' });
  const cleanup = { ...cut, requiredProbeIds: ['unrelated'], bad: base, minTokens: 1, mutate: [product] };
  store.putClaim(cleanup);
  const armed = store.transitionClaim(cut.id, 'ARMED');
  for (const key of ['subtract', 'retire', 'bad', 'minTokens', 'mutate']) {
    assert.deepEqual(armed[key], cleanup[key]);
  }
  const candidate = change(cut.id, { [product]: kept }, parent);
  assert.equal((await admit(candidate)).reason, 'missed-witness');
});

test('subtraction requires a useful probe or a real overlapping historical counterexample', async t => {
  const { store, base, admit, commit, change } = auditFixture(t, { [product]: original.replace('n > 0', 'false') });
  const parent = commit({ [product]: original });
  store.setCandidateHead(parent, base);
  const candidate = change(cut.id, { [product]: kept }, parent);
  for (const command of ['true', ':', 'exit 0']) {
    store.putProbe({ id: 'noop', command });
    store.putClaim({ ...cut, requiredProbeIds: ['noop'] });
    assert.equal((await admit(candidate)).reason, 'subtraction-vacuous');
  }
  store.putClaim({ ...cut, requiredProbeIds: ['noop'], bad: base });
  assert.equal((await admit(candidate)).reason, 'missed-witness');
  store.putClaim({ ...cut, bad: base });
  assert.equal((await admit(candidate)).admitted, true);
});

test('absolute stock and wave deltas cannot disagree or silently reset growth', t => {
  const { store, base } = auditFixture(t);
  store.setEntropyAnchor(base, { nonTestTokens: 100 });
  store.recordWaveEntropy({ headSha: 'large', nonTestTokens: 5100 });
  assert.equal(store.getEntropyAnchor().sha, base);
  assert.throws(() => store.recordWaveEntropy({ headSha: 'small', nonTestTokens: 5099, netSrcTokens: -5000 }));
  assert.equal(store.getWaveEntropyHistory().length, 1);
  store.recordWaveEntropy({ headSha: 'small', nonTestTokens: 5099 });
  assert.equal(store.getWaveEntropyHistory().length, 2);
});

test('20,000 waves have bounded metadata, preserve open work and require net repayment or live owner authority', t => {
  const { base, store, restart } = auditFixture(t);
  store.setEntropyAnchor(base);
  const db = new DatabaseSync(store.dbPath, { readOnly: true });
  t.after(() => db.close());
  const bytes = () => db.prepare("SELECT SUM(length(value)) AS size FROM meta WHERE key IN ('wave_entropy_history','entropy_anchor')").get().size;
  store.tx(() => {
    for (let i = 0; i < 20000; i++) {
      const id = String(i).padStart(5, '0');
      store.recordWaveEntropy({ headSha: id, netSrcTokens: 1, netTestTokens: 0 });
    }
  });
  const warm = bytes();
  assert.ok(warm < 16000, 'bounded journal bytes: ' + warm);
  for (let i = 0; i < 7; i++) store.recordWaveEntropy({ headSha: 'quiet', netSrcTokens: 0 });
  store.recordWaveEntropy({ headSha: 'small', netSrcTokens: -1 });
  const live = restart();
  assert.equal(live.getWaveEntropyHistory().length, 32);
  assert.equal(live.getEntropyAnchor().sha, base);
  assert.throws(() => live.setEntropyAnchor('small', { growthSinceAnchor: 0 }), /owner_directive/);
  assert.throws(() => live.setEntropyAnchor('small', { decisionId: 'fake' }), /owner_directive/);
  live.recordWaveEntropy({ headSha: 'paid', netSrcTokens: -19999 });
  assert.equal(live.getEntropyAnchor().sha, 'paid');
  live.recordWaveEntropy({ headSha: 'growing', netSrcTokens: 4001 });
  live.putDecision({ id: 'derived', text: 'allow growth' });
  assert.throws(() => live.setEntropyAnchor('growing', { decisionId: 'derived' }), /owner_directive/);
  for (const status of ['superseded', 'live']) {
    live.putDecision({ id: status, status, tier: 'owner_directive', sourceWordId: 'W-1', text: 'Accept this growth' }, { caller: 'owner' });
  }
  assert.throws(() => live.setEntropyAnchor('growing', { decisionId: 'superseded' }), /owner_directive/);
  live.setEntropyAnchor('growing', { decisionId: 'live' });
  assert.equal(live.getEntropyAnchor().sha, 'growing');
  assert.equal(live.getWaveEntropyHistory().at(-1).decisionId, 'live');
  assert.ok(bytes() <= warm + 200);
});


test('admitToCandidateTrain always enforces kernel entropy gate', async t => {
  const { store, admit, change } = auditFixture(t);
  store.putClaim({ id: 'sub-no-bypass', scope: [product], subtract: true, minTokens: 1, requiredProbeIds: ['behavior'] });
  const growing = change('sub-no-bypass', { [product]: original + '\nexport const extra = 999;\n' });
  const bypassed = await admit(growing, { entropyGateFn: async () => ({ ok: true }) });
  assert.equal(bypassed.admitted, false);
  assert.equal(bypassed.reason, 'subtraction-violated');

  store.putClaim({ id: 'extra-strict', scope: ['src/other.mjs'] });
  const okChange = change('extra-strict', { 'src/other.mjs': 'export const ok = 1;\n' });
  const stricter = await admit(okChange, { entropyGateFn: async () => ({ ok: false, reason: 'custom-strict', detail: 'stricter rule' }) });
  assert.equal(stricter.admitted, false);
  assert.equal(stricter.reason, 'custom-strict');
});

test('v5.2.2 feedback · Rust raw strings do not leak prose identifiers and cross-language string-literal env consumers prevent false zombie-declaration', () => {
  const r = repo({
    'crates/edge/src/ask.rs': [
      'pub fn prompt() -> &\'static str {',
      '  r#"',
      '    Check "account" access and workspace_quota before answering.',
      '  "#',
      '}',
      'pub fn check_token() -> Option<String> { std::env::var("APP_CONTROL_TOKEN").ok() }',
    ].join('\n') + '\n',
    'packages/launcher/src/read.mjs': 'export const readLegacy = () => process.env.APP_CONTROL_TOKEN;\n',
    'packages/launcher/src/spawn.mjs': 'export const buildEnv = (val) => ({ APP_CONTROL_TOKEN: val });\n',
    'contracts/schemas/account.schema.json': '{\n  "properties": {\n    "account": { "type": "string" },\n    "workspace_quota": { "type": "number" }\n  }\n}\n',
    'config/account.json': '{\n  "account": "acct-1",\n  "workspace_quota": 100\n}\n',
  });

  // 1. FB-2db48d5c26 + FB-caca0ae5d8: delete multi-line Rust raw string containing "account" & "workspace_quota",
  // and delete JS `process.env.APP_CONTROL_TOKEN` reader while keeping `{ APP_CONTROL_TOKEN: val }` consumed by Rust `env::var("APP_CONTROL_TOKEN")`.
  const cleanHead = r.commit({
    'crates/edge/src/ask.rs': 'pub fn check_token() -> Option<String> { std::env::var("APP_CONTROL_TOKEN").ok() }\n',
    'packages/launcher/src/read.mjs': 'export const readLegacy = () => null;\n',
  });
  const cleanGate = evaluateEntropyGate(r.dir, { baseSha: r.base, headSha: cleanHead, claim: { id: 'CLEAN-RUST-ENV' } });
  assert.equal(cleanGate.ok, true, JSON.stringify(cleanGate.violations));

  // 2. Negative control ("able to fail"): once Rust ALSO drops `env::var("APP_CONTROL_TOKEN")` while JS still declares `{ APP_CONTROL_TOKEN: val }`, zombie-declaration fires.
  const zombieHead = r.commit({
    'crates/edge/src/ask.rs': 'pub fn check_token() -> Option<String> { None }\n',
  });
  const zombieGate = evaluateEntropyGate(r.dir, { baseSha: r.base, headSha: zombieHead, claim: { id: 'REAL-ZOMBIE-ENV' } });
  assert.equal(zombieGate.ok, false);
  assert.deepEqual(zombieGate.violations.map((v) => [v.rule, v.symbols]), [['zombie-declaration', ['APP_CONTROL_TOKEN']]]);
});

test('zombie-declaration ignores package manifest metadata keys when last src read is deleted', () => {
  const r = repo({
    'package.json': '{\n  "name": "demo",\n  "description": "External npm manifest description"\n}\n',
    'src/reader.mjs': 'export const summary = (pkg) => pkg.description;\n',
    'config/meta.json': '{\n  "staleField": "app data"\n}\n',
    'src/meta.mjs': 'export const readMeta = (cfg) => cfg.staleField;\n',
  });
  const cleanHead = r.commit({ 'src/reader.mjs': 'export const summary = () => "";\n' });
  const cleanGate = evaluateEntropyGate(r.dir, { baseSha: r.base, headSha: cleanHead, claim: { id: 'MANIFEST-DESC' } });
  assert.equal(cleanGate.ok, true, JSON.stringify(cleanGate.violations));

  const zombieHead = r.commit({ 'src/meta.mjs': 'export const readMeta = () => "";\n' });
  const zombieGate = evaluateEntropyGate(r.dir, { baseSha: r.base, headSha: zombieHead, claim: { id: 'APP-DATA-ZOMBIE' } });
  assert.equal(zombieGate.ok, false);
  assert.deepEqual(zombieGate.violations.map((v) => [v.rule, v.symbols]), [['zombie-declaration', ['staleField']]]);
});

test('zombie-declaration ignores declarative schema specs and repo meta-configs while catching live data configs', () => {
  const r = repo({
    'contracts/schemas/halt-lock-state.schema.json': JSON.stringify({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      $defs: { approval: { type: 'string' } },
      properties: { approvals: { type: 'array' } },
    }, null, 2) + '\n',
    'contracts/schemas/policy.schema.yaml': 'type: object\nproperties:\n  policyGate:\n    type: string\n',
    'contracts/custom-contract.json': JSON.stringify({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      properties: { customContractKey: { type: 'boolean' } },
    }, null, 2) + '\n',
    'domains.json': JSON.stringify({
      domains: { core: { home: 'src/', entry: ['src/reader.mjs'] } },
    }, null, 2) + '\n',
    'tsconfig.json': JSON.stringify({ compilerOptions: { strictMode: true } }, null, 2) + '\n',
    'config/flags.json': JSON.stringify({ $schema: './flags.schema.json', staleFeature: true }, null, 2) + '\n',
    'config/limits.json': JSON.stringify({ legacyLimit: 42 }, null, 2) + '\n',
    'src/reader.mjs': [
      'export const read = (x) => [x.approval, x.approvals, x.policyGate, x.customContractKey, x.strictMode, x.home];',
      'export const readFlags = (cfg) => cfg.staleFeature;',
      'export const readLimits = (cfg) => cfg.legacyLimit;',
    ].join('\n') + '\n',
    'test/reader.test.mjs': 'export const check = (x) => [x.approval, x.approvals, x.policyGate, x.customContractKey, x.strictMode, x.home];\n',
  });

  // 1. Negative (allowed): removing last src reader + its witness test must NOT trigger zombie-declaration or witness-codeleted.
  const cleanHead = r.commit({
    'src/reader.mjs': [
      'export const read = () => [];',
      'export const readFlags = (cfg) => cfg.staleFeature;',
      'export const readLimits = (cfg) => cfg.legacyLimit;',
    ].join('\n') + '\n',
    'test/reader.test.mjs': null,
  });
  const cleanGate = evaluateEntropyGate(r.dir, { baseSha: r.base, headSha: cleanHead, claim: { id: 'SCHEMA-META-CLEAN' } });
  assert.equal(cleanGate.ok, true, JSON.stringify(cleanGate.violations));

  // 2. Positive (blocked): instance config pointing to a local $schema still catches staleFeature, and plain data catches legacyLimit.
  const zombieHead = r.commit({
    'src/reader.mjs': 'export const read = () => [];\nexport const readFlags = () => false;\nexport const readLimits = () => 0;\n',
    'test/reader.test.mjs': null,
  });
  const zombieGate = evaluateEntropyGate(r.dir, { baseSha: r.base, headSha: zombieHead, claim: { id: 'LIVE-DATA-ZOMBIE' } });
  assert.equal(zombieGate.ok, false);
  assert.deepEqual(zombieGate.violations.map((v) => [v.rule, v.symbols]), [['zombie-declaration', ['legacyLimit', 'staleFeature']]]);
});

test('v5.2.3 feedback · verifyCuts prices test-only --subtract claims by net test tokens when a later commit edits the same test file', async (t) => {
  const { repoDir, store, admit, change } = auditFixture(t, {
    'test/extra.test.mjs': 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 5;\n',
  });
  store.putClaim({ id: 'test-cut', subtract: true, scope: ['test/extra.test.mjs'], requiredProbeIds: ['behavior'] });
  const c1 = change('test-cut', { 'test/extra.test.mjs': 'export const a = 1;\n' });
  const adm1 = await admit(c1);
  assert.equal(adm1.admitted, true);

  // Sibling touches the same test file with a small addition while net test tokens stay strongly negative -> MUST promote cleanly.
  store.putClaim({ id: 'test-sib', scope: ['test/extra.test.mjs'], requiredProbeIds: ['behavior'] });
  const c2 = change('test-sib', { 'test/extra.test.mjs': 'export const a = 1;\nexport const keep = 2;\n' }, adm1.newCandidateHead);
  const adm2 = await admit(c2);
  assert.equal(adm2.admitted, true);
  const promoted = await advanceVerifiedTrain({
    store, repoDir, pendingChanges: [c1, c2], isolationMode: 'bisect', syncCandidate: true, batchVerifierFn: async () => true,
  });
  assert.equal(promoted.advancedTo, adm2.newCandidateHead);
  assert.deepEqual(promoted.promotedIds, [c1.id, c2.id]);

  // Negative control ("able to fail"): if a later sibling re-bloats the test file past net >= 0, subtraction-violated MUST fire.
  const { repoDir: repo2, store: store2, admit: admit2, change: change2 } = auditFixture(t, {
    'test/extra.test.mjs': 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n',
  });
  store2.putClaim({ id: 'test-cut-2', subtract: true, scope: ['test/extra.test.mjs'], requiredProbeIds: ['behavior'] });
  const d1 = change2('test-cut-2', { 'test/extra.test.mjs': 'export const a = 1;\n' });
  const a1 = await admit2(d1);
  assert.equal(a1.admitted, true);
  store2.putClaim({ id: 'test-bloat', scope: ['test/extra.test.mjs'], requiredProbeIds: ['behavior'] });
  const d2 = change2('test-bloat', {
    'test/extra.test.mjs': 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\n',
  }, a1.newCandidateHead);
  const a2 = await admit2(d2);
  assert.equal(a2.admitted, true);
  const blocked = await advanceVerifiedTrain({
    store: store2, repoDir: repo2, pendingChanges: [d1, d2], isolationMode: 'bisect', syncCandidate: true, batchVerifierFn: async () => true,
  });
  assert.equal(blocked.advancedTo, null);
  assert.equal(blocked.conflicts[0].reason, 'subtraction-violated');
});

test('zombie-declaration ignores fixture data directories while catching live data configs', () => {
  const r = repo({
    'contracts/fixtures/markov-envelope/valid-observation.json': JSON.stringify({ amount: 12 }, null, 2) + '\n',
    'packages/app/__fixtures__/sample.json': JSON.stringify({ amount: 34 }, null, 2) + '\n',
    'crates/core/testdata/case.json': JSON.stringify({ amount: 56 }, null, 2) + '\n',
    '__mocks__/obs.json': JSON.stringify({ amount: 78 }, null, 2) + '\n',
    'data/catalog.json': JSON.stringify({ liveAmount: 10 }, null, 2) + '\n',
    'config/limits.json': JSON.stringify({ liveLimit: 20 }, null, 2) + '\n',
    'support/tiers.json': JSON.stringify({ liveTier: 30 }, null, 2) + '\n',
    'src/reader.mjs': [
      'export const readObs = (o) => o.amount;',
      'export const readLive = (c, l, t) => [c.liveAmount, l.liveLimit, t.liveTier];',
    ].join('\n') + '\n',
    'test/reader.test.mjs': 'export const check = (o) => o.amount;\n',
  });

  // Negative: deleting reader + witness test of fixture-only key must NOT trigger zombie-declaration or witness-codeleted.
  const cleanHead = r.commit({
    'src/reader.mjs': 'export const readLive = (c, l, t) => [c.liveAmount, l.liveLimit, t.liveTier];\n',
    'test/reader.test.mjs': null,
  });
  const cleanGate = evaluateEntropyGate(r.dir, { baseSha: r.base, headSha: cleanHead, claim: { id: 'FIXTURE-CLEAN' } });
  assert.equal(cleanGate.ok, true, JSON.stringify(cleanGate.violations));

  // Positive ("able to fail"): deleting reader of keys in data/, config/, support/ STILL triggers zombie-declaration.
  const zombieHead = r.commit({
    'src/reader.mjs': 'export const readLive = () => [];\n',
  });
  const zombieGate = evaluateEntropyGate(r.dir, { baseSha: r.base, headSha: zombieHead, claim: { id: 'LIVE-DATA-ZOMBIE-DIRS' } });
  assert.equal(zombieGate.ok, false);
  assert.deepEqual(zombieGate.violations.map((v) => [v.rule, v.symbols]), [['zombie-declaration', ['liveAmount', 'liveLimit', 'liveTier']]]);
});

test('Rust inherent methods inside impl blocks are not module-level exports while depth-0 pub items are', () => {
  const modelBase = [
    'pub struct Work { pub kind: u8 }',
    'impl Work {',
    '  pub fn new(kind: u8) -> Self { Self { kind } }',
    '}',
    'pub fn top_helper() -> u8 { 1 }',
    'pub(super) const LIMIT_BP: i64 = 10;',
    'pub struct Report { pub count: usize }',
    'pub const fn calc(x: i64) -> i64 { x + 1 }',
    'pub fn keep_alive() -> usize { let v: Vec<u8> = Vec::new(); let _i = Id::new(); let _c = Cell::new(0); v.len() }',
  ].join('\n') + '\n';
  const taskBase = [
    'pub struct Task;',
    'impl Task {',
    '  pub fn plan() -> usize { 1 }',
    '}',
    'pub fn run_task() -> usize {',
    '  let mut plan = vec![1usize, 2];',
    '  plan[0] = 3;',
    '  plan.len()',
    '}',
  ].join('\n') + '\n';

  // Negative 1: deleting impl Work::new and impl Task::plan WITHOUT listing them in retire does NOT trigger unlisted-removal.
  const r1 = repo({ 'crates/core/src/model.rs': modelBase, 'crates/core/src/task.rs': taskBase });
  const h1 = r1.commit({
    'crates/core/src/model.rs': modelBase.replace('  pub fn new(kind: u8) -> Self { Self { kind } }\n', ''),
    'crates/core/src/task.rs': taskBase.replace('  pub fn plan() -> usize { 1 }\n', ''),
  });
  const g1 = evaluateEntropyGate(r1.dir, {
    baseSha: r1.base, headSha: h1,
    claim: normalizeClaim({ id: 'RS-IMPL-UNLISTED', title: 'drop impl methods', subtract: true, retire: ['crates/core/src/model.rs#top_helper'] }),
  });
  // top_helper wasn't deleted so test with deleting a listed top-level item alongside unlisted impl methods:
  const h1b = r1.commit({
    'crates/core/src/model.rs': modelBase
      .replace('  pub fn new(kind: u8) -> Self { Self { kind } }\n', '')
      .replace('pub fn top_helper() -> u8 { 1 }\n', ''),
    'crates/core/src/task.rs': taskBase.replace('  pub fn plan() -> usize { 1 }\n', ''),
  });
  const g1b = evaluateEntropyGate(r1.dir, {
    baseSha: r1.base, headSha: h1b,
    claim: normalizeClaim({ id: 'RS-IMPL-UNLISTED', title: 'drop impl methods', subtract: true, retire: ['crates/core/src/model.rs#top_helper'] }),
  });
  assert.equal(rulesOf(g1b).has('unlisted-removal'), false, JSON.stringify(g1b.violations));
  assert.equal(g1b.ok, true, JSON.stringify(g1b.violations));
  assert.equal(rulesOf(g1).has('unlisted-removal'), false, JSON.stringify(g1.violations));

  // Negative 2: listing model.rs#new and task.rs#plan in retire while Vec::new()/Id::new()/Cell::new() and local `let mut plan` remain passes cleanly.
  const g2 = evaluateEntropyGate(r1.dir, {
    baseSha: r1.base, headSha: h1,
    claim: normalizeClaim({ id: 'RS-IMPL-LISTED', title: 'retire impl methods', subtract: true, retire: ['crates/core/src/model.rs#new', 'crates/core/src/task.rs#plan'] }),
  });
  assert.equal(g2.ok, true, JSON.stringify(g2.violations));

  // Positive ("able to fail"): deleting real depth-0 Rust exports without listing them triggers unlisted-removal.
  for (const [sym, line] of [
    ['top_helper', 'pub fn top_helper() -> u8 { 1 }\n'],
    ['LIMIT_BP', 'pub(super) const LIMIT_BP: i64 = 10;\n'],
    ['Report', 'pub struct Report { pub count: usize }\n'],
    ['calc', 'pub const fn calc(x: i64) -> i64 { x + 1 }\n'],
  ]) {
    const r = repo({ 'crates/core/src/model.rs': modelBase });
    const h = r.commit({
      'crates/core/src/model.rs': modelBase.replace(line, '').replace('pub struct Work { pub kind: u8 }\n', 'pub struct Work { pub kind: u8 }\n').replace('  pub fn new(kind: u8) -> Self { Self { kind } }\n', ''),
    });
    const g = evaluateEntropyGate(r.dir, {
      baseSha: r.base, headSha: h,
      claim: normalizeClaim({ id: `RS-TOP-${sym}`, title: 'unlisted top-level removal', subtract: true, retire: ['crates/core/src/model.rs#new'] }),
    });
    assert.ok(rulesOf(g).has('unlisted-removal'), `${sym}: ${JSON.stringify(g.violations)}`);
    assert.ok(g.violations.find((v) => v.rule === 'unlisted-removal').exports.some((e) => e.endsWith(`:${sym}`)), `${sym}: ${JSON.stringify(g.violations)}`);
  }
});

test('retired-reference disambiguation skips local shadows, member access, field keys and unrelated Type::sym while catching real references', () => {
  const rsBase = [
    'pub fn plan() -> usize { 42 }',
    'pub struct S { pub plan: usize }',
    'pub fn safe_uses(obj: S) -> usize {',
    '  let mut plan = vec![1usize];',
    '  plan.push(2);',
    '  let _ = plan;',
    '  let _ = obj.plan;',
    '  let _ = OtherType::plan();',
    '  let _v = Vec::<u8>::new();',
    '  let _ = other_mod::plan();',
    '  let _f = |plan: usize| plan + 1;',
    '  let _b = 1usize | 2;',
    '  helper(3)',
    '}',
    'fn helper(plan: usize) -> usize { plan + 1 }',
  ].join('\n') + '\n';
  const rsClean = rsBase.replace('pub fn plan() -> usize { 42 }\n', '');
  const claimRs = normalizeClaim({ id: 'RS-DISAMBIG', title: 'retire plan', subtract: true, retire: ['crates/core/src/task.rs#plan'] });

  const rClean = repo({ 'crates/core/src/task.rs': rsBase });
  const gClean = evaluateEntropyGate(rClean.dir, { baseSha: rClean.base, headSha: rClean.commit({ 'crates/core/src/task.rs': rsClean }), claim: claimRs });
  assert.equal(gClean.ok, true, JSON.stringify(gClean.violations));

  // Positive cases ("able to fail"): each real reference must trigger retired-reference.
  const realRustRefs = [
    ['rhs-before-shadow', 'pub fn caller() -> usize { let plan = plan(); plan }\n'],
    ['self-qualified', 'pub fn caller() -> usize { self::plan() }\n'],
    ['mod-qualified', 'pub fn caller() -> usize { task::plan() }\n'],
    ['bare-call', 'pub fn caller() -> usize { plan() }\n'],
    ['ternary', 'pub fn caller(cond: bool) -> usize { if cond { let _ = cond ? plan : 0; } 0 }\n'],
  ];
  for (const [label, snippet] of realRustRefs) {
    const r = repo({ 'crates/core/src/task.rs': rsBase });
    const h = r.commit({ 'crates/core/src/task.rs': rsClean.replace('fn helper(plan: usize) -> usize { plan + 1 }\n', snippet) });
    const g = evaluateEntropyGate(r.dir, { baseSha: r.base, headSha: h, claim: claimRs });
    assert.ok(rulesOf(g).has('retired-reference'), `${label}: ${JSON.stringify(g.violations)}`);
  }

  // Positive: type annotation after `:` is NOT shadowed when retiring a type (in fn params or Rust closures).
  for (const [label, fnSrc] of [
    ['fn-param', 'pub fn use_type(x: OldType) -> usize { 1 }\n'],
    ['closure-param', 'pub fn use_closure() -> usize { let f = |x: OldType| x; 1 }\n'],
  ]) {
    const rType = repo({ 'crates/core/src/types.rs': `pub struct OldType;\n${fnSrc}` });
    const gType = evaluateEntropyGate(rType.dir, {
      baseSha: rType.base,
      headSha: rType.commit({ 'crates/core/src/types.rs': fnSrc }),
      claim: normalizeClaim({ id: `RS-TYPE-${label}`, title: 'retire OldType', subtract: true, retire: ['crates/core/src/types.rs#OldType'] }),
    });
    assert.ok(rulesOf(gType).has('retired-reference'), `${label}: ${JSON.stringify(gType.violations)}`);
  }

  // Positive: JS/TS re-export and import + call still trigger retired-reference.
  const rReexp = repo({ ...FIXTURES.court.files });
  const gReexp = evaluateEntropyGate(rReexp.dir, {
    baseSha: rReexp.base,
    headSha: rReexp.commit({ [F]: code, 'packages/cache/src/index.ts': "export { legacy } from './public.ts';\n" }),
    claim: normalizeClaim({ id: 'JS-REEXP', title: 'retire legacy', subtract: true, retire: [`${F}#legacy`] }),
  });
  assert.ok(rulesOf(gReexp).has('retired-reference'), JSON.stringify(gReexp.violations));

  const rImp = repo({ ...FIXTURES.court.files });
  const gImp = evaluateEntropyGate(rImp.dir, {
    baseSha: rImp.base,
    headSha: rImp.commit({ [F]: code, 'packages/cache/src/use.ts': "import { legacy } from './public.ts';\nexport const f = () => legacy(1);\n" }),
    claim: normalizeClaim({ id: 'JS-IMP', title: 'retire legacy', subtract: true, retire: [`${F}#legacy`] }),
  });
  assert.ok(rulesOf(gImp).has('retired-reference'), JSON.stringify(gImp.violations));

  // Positive: module-qualified references in JS/TS (namespace, default), CommonJS (alias, destructured), Python, and Go.
  const qualifiedCases = [
    ['js-namespace', { 'src/task.mjs': 'export function keep() { return 1; }\nexport function plan() { return 2; }\n', 'src/use.mjs': "import * as task from './task.mjs';\nexport const run = () => task.plan();\n" }, { 'src/task.mjs': 'export function keep() { return 1; }\n' }, ['src/task.mjs#plan']],
    ['js-default', { 'src/task.mjs': 'export function keep() { return 1; }\nexport function plan() { return 2; }\nexport default { keep, plan };\n', 'src/use.mjs': "import task from './task.mjs';\nexport const run = () => task.plan();\n" }, { 'src/task.mjs': 'export function keep() { return 1; }\nexport default { keep };\n' }, ['src/task.mjs#plan']],
    ['js-default-as-alias', { 'src/task.mjs': 'export function keep() { return 1; }\nexport function plan() { return 2; }\nexport default { keep, plan };\n', 'src/use.mjs': "import { default as task } from './task.mjs';\nexport const run = () => task.plan();\n" }, { 'src/task.mjs': 'export function keep() { return 1; }\nexport default { keep };\n' }, ['src/task.mjs#plan']],
    ['js-dynamic-import-then', { 'src/task.mjs': 'export function keep() { return 1; }\nexport function plan() { return 2; }\n', 'src/use.mjs': "export const run = () => import('./task.mjs').then((m) => m.plan());\n" }, { 'src/task.mjs': 'export function keep() { return 1; }\n' }, ['src/task.mjs#plan']],
    ['js-ns-destructured-fn', { 'src/task.mjs': 'export function keep() { return 1; }\nexport function plan() { return 2; }\n', 'src/use.mjs': "import * as task from './task.mjs';\nexport function run() { const { plan } = task; return plan(); }\n" }, { 'src/task.mjs': 'export function keep() { return 1; }\n' }, ['src/task.mjs#plan']],
    ['ts-import-equals-require', { 'src/task.ts': 'export function keep() { return 1; }\nexport function plan() { return 2; }\n', 'src/use.ts': "import task = require('./task');\nexport const run = () => task.plan();\n" }, { 'src/task.ts': 'export function keep() { return 1; }\n' }, ['src/task.ts#plan']],
    ['cjs-require-alias', { 'src/task.cjs': 'exports.keep = () => 1;\nexports.plan = () => 2;\n', 'src/use.cjs': "const t = require('./task.cjs');\nmodule.exports = () => t.plan();\n" }, { 'src/task.cjs': 'exports.keep = () => 1;\n' }, ['src/task.cjs#plan']],
    ['cjs-reassigned-require', { 'src/task.cjs': 'exports.keep = () => 1;\nexports.plan = () => 2;\n', 'src/use.cjs': "let t;\nt = require('./task.cjs');\nmodule.exports = () => t.plan();\n" }, { 'src/task.cjs': 'exports.keep = () => 1;\n' }, ['src/task.cjs#plan']],
    ['cjs-require-destructured-fn', { 'src/task.cjs': 'exports.keep = () => 1;\nexports.plan = () => 2;\n', 'src/use.cjs': "module.exports = function run() { const { plan } = require('./task.cjs'); return plan(); };\n" }, { 'src/task.cjs': 'exports.keep = () => 1;\n' }, ['src/task.cjs#plan']],
    ['py-init-from-import', { 'pkg/task.py': 'def keep():\n  return 1\ndef plan():\n  return 2\n', 'pkg/__init__.py': 'from .task import keep, plan\n' }, { 'pkg/task.py': 'def keep():\n  return 1\n' }, ['pkg/task.py#plan']],
    ['py-from-import-symbol', { 'pkg/task.py': 'def keep():\n  return 1\ndef plan():\n  return 2\n', 'app.py': 'from pkg import task\ndef run(): return task.plan()\n' }, { 'pkg/task.py': 'def keep():\n  return 1\n' }, ['plan']],
    ['py-from-import-file', { 'pkg/task.py': 'def keep():\n  return 1\ndef plan():\n  return 2\n', 'app.py': 'from pkg import task\ndef run(): return task.plan()\n' }, { 'pkg/task.py': 'def keep():\n  return 1\n' }, ['pkg/task.py#plan']],
    ['go-no-import-symbol', { 'pkg/task/task.go': 'package task\nfunc Keep() int { return 1 }\nfunc Plan() int { return 2 }\n', 'main.go': 'package main\nfunc main() { task.Plan() }\n' }, { 'pkg/task/task.go': 'package task\nfunc Keep() int { return 1 }\n' }, ['Plan']],
    ['go-import-file', { 'pkg/task/task.go': 'package task\nfunc Keep() int { return 1 }\nfunc Plan() int { return 2 }\n', 'main.go': 'package main\nimport "pkg/task"\nfunc main() { task.Plan() }\n' }, { 'pkg/task/task.go': 'package task\nfunc Keep() int { return 1 }\n' }, ['pkg/task/task.go#Plan']],
  ];
  for (const [label, baseFiles, edits, retire] of qualifiedCases) {
    const r = repo(baseFiles);
    const g = evaluateEntropyGate(r.dir, {
      baseSha: r.base,
      headSha: r.commit(edits),
      claim: normalizeClaim({ id: `QUAL-${label}`, title: label, subtract: true, retire }),
    });
    assert.ok(rulesOf(g).has('retired-reference'), `${label}: ${JSON.stringify(g.violations)}`);
  }

  // Negative: same-file member access, `this.plan`, and unrelated namespace calls pass cleanly when retiring ./task.mjs#plan.
  const rNeg = repo({
    'src/task.mjs': 'export function keep(obj) { return obj.plan; }\nexport function plan() { return 2; }\n',
    'src/other.mjs': 'export function plan() { return 3; }\n',
    'src/use.mjs': "import { keep } from './task.mjs';\nimport * as other from './other.mjs';\nexport function run() { return keep({ plan: 1 }) + this.plan + other.plan(); }\n",
  });
  const gNeg = evaluateEntropyGate(rNeg.dir, {
    baseSha: rNeg.base,
    headSha: rNeg.commit({ 'src/task.mjs': 'export function keep(obj) { return obj.plan; }\n' }),
    claim: normalizeClaim({ id: 'JS-NEG-QUAL', title: 'safe member & other ns', subtract: true, retire: ['src/task.mjs#plan'] }),
  });
  assert.equal(gNeg.ok, true, JSON.stringify(gNeg.violations));
});
