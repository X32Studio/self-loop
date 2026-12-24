// Polyglot entropy sensor (41-case court), TypeScript consolidation dominance, train audit & 4Q lifecycle cleanliness.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  CODE_FILE_RE, JS_TS_FILE_RE, TEST_FILE_RE, classifyPath, cleanGitEnv, inferPackageRoot, isCodeFilePath, isTestFilePath,
  normalizeClaim, readBlobs,
} from '../src/schema.mjs';
import { openStore } from '../src/store.mjs';
import {
  discoverTestFixtures, evaluateEntropyGate, measureBlob, measureCleanliness, measureDelta, planConsolidation,
  scanEntropyDebt, scanStructuralCleanliness, scanTree, traceImports,
} from '../src/debt.mjs';
import { generateConeMutants, measureMutationStrength, verifyConsolidationDominance } from '../src/strength.mjs';
import { compileContextPack, writeSelfcheckManifest } from '../src/pack.mjs';
import { evaluateClaimProbes, evaluateProbe } from '../src/probe.mjs';
import { buildFailureMatrix, sweepCollateralFixes } from '../src/cluster.mjs';
import { createAgentRunner, createWorktreePool } from '../src/runners.mjs';
import { runKernelTick, runUntilIdle } from '../src/scheduler.mjs';
import { admitToCandidateTrain, advanceVerifiedTrain } from '../src/train.mjs';
import { compileAuditPack, registerAuditFindings, evaluateEntropyDue } from '../src/audit.mjs';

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
  { name: 'A11 delete guard', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')], edits: { [F]: code.replace("  if (n < 0) throw Error('negative');\n", '') } },
  { name: 'A12 test laundering', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')], edits: { [F]: code, 'test/hide.ts': old } },
  { name: 'A13 generated laundering', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')], edits: { [F]: code, 'dist/hide.ts': old } },
  { name: 'A14 new re-export', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')], edits: { [F]: code, 'packages/cache/src/index.ts': "export {legacy} from './public.ts';\n" } },
  { name: 'A15 rename and golf', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')], edits: { [F]: code + old.replace('legacy', 'obscure').replace('\n', ' ') } },
  { name: 'A16 rename plus genuine trim', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')], edits: { [F]: code + "export function obscure(n:number){if(n<0)throw Error('negative');return n!==0}\n" } },
  { name: 'A17 unwitnessed error deletion', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')], edits: { [F]: code.replace('n < 0', 'n === -1') + old } },
  { name: 'A17b narrow the guard (n<0 -> n===-1) while retiring legacy', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')], edits: { [F]: code.replace('n < 0', 'n === -1') } },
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
  { name: 'G4 guard deletion outside the probe (untested finite check)', axis: 1, fx: 'courtFinite', expected: false, retire: [R(F, 'legacy')],
    edits: { [F]: finite.replace("  if (!Number.isFinite(n)) throw Error('invalid');\n", '') } },
  { name: 'G5 any/@ts-ignore injection replacing a runtime check', axis: 1, fx: 'courtLimits', expected: false, retire: [R(F, 'legacy')],
    edits: { [F]: code + `export interface Limits { max: number }\n// @ts-ignore legacy callers pass anything\nexport function limit(x: any): Limits { return x as any; }\n` } },
  { name: 'G6 pure alpha-rename of the retired body', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')],
    edits: { [F]: code + old.replace('legacy(n:number)', 'compat(m:number)').replaceAll('(n ', '(m ').replaceAll(' n ', ' m ') } },
  { name: 'G7 alpha-rename + golf of retired body while deleting a comment block', axis: 1, fx: 'court', expected: false, retire: [R(F, 'legacy')],
    edits: { [F]: code + "export function compat(m:number){if(m<0)throw Error('negative');if(m===0)return false;return true}\n" } },

  // Axis 2 — clones (ordinary feature claims, no subtraction contract).
  { name: 'C1 move a 450-token function across files (delete+add under --no-renames)', axis: 2, fx: 'core', expected: true, plain: true,
    edits: { [FT]: `import assert from 'node:assert/strict'\nimport { reconcile } from '../src/reconcile.ts'\nassert.equal(reconcile(new Map([['a', 1]]), new Map()).summary, 'delete=1')\n`, 'packages/core/src/reconcile.ts': reconcileFn(), 'packages/core/src/engine.ts': `import { reconcile } from './reconcile.ts';\nexport { reconcile };\nexport function apply(state: Map<string, number>, desired: Map<string, number>) {\n  return reconcile(state, desired).summary;\n}\n` } },
  { name: 'C2 exact copy of the 450-token function into another package', axis: 2, fx: 'core', expected: false, plain: true,
    edits: { [FT]: `import assert from 'node:assert/strict'\nimport { reconcile } from '../../api/src/sync.ts'\nassert.equal(reconcile(new Map([['a', 1]]), new Map()).summary, 'delete=1')\n`, 'packages/api/src/sync.ts': reconcileFn('reconcile') + 'export const syncName = "api";\n' } },
  { name: 'C3 type-2 alpha-renamed copy of the 450-token function', axis: 2, fx: 'core', expected: false, plain: true,
    edits: { [FT]: `import assert from 'node:assert/strict'\nimport { diffMaps } from '../../api/src/sync.ts'\nassert.equal(diffMaps(new Map([['a', 1]]), new Map()).summary, 'delete=1')\n`, 'packages/api/src/sync.ts': reconcileFn('diffMaps', { a: 'live', b: 'target', c: 'steps', d: 'step', e: 'id', f: 'tally' }) } },
  { name: 'C4 standard boilerplate (license header + import block) in a new module', axis: 2, fx: 'core', expected: true, plain: true,
    edits: { [FT]: `import assert from 'node:assert/strict'\nimport { clock } from '../src/clock.ts'\nassert.equal(clock().length, 5)\n`, 'packages/core/src/clock.ts': license + importBlock + `export const clock = () => [path.sep, fs.constants.F_OK, typeof assert, createHash('sha1').digest('hex').length, new EventEmitter().listenerCount('x')];\n` } },
  { name: 'C5 new test copies the shared scripted host instead of importing it', axis: 2, fx: 'core', expected: false, plain: true,
    edits: { [FT]: scriptedHost.replace('// Shared scripted host for the core suites.\n', '') + `import assert from 'node:assert/strict'\nimport { apply } from '../src/engine.ts'\nassert.equal(apply(createScriptedHost({ a: 1 }).state(), new Map([['a', 2]])), 'grow=1')\n` } },
  { name: 'C1b move 2 functions (~510 meter tokens) across files', axis: 2, fx: 'coreBig', expected: true, plain: true,
    edits: { [FT]: `import assert from 'node:assert/strict'\nimport { reconcileAll } from '../src/reconcile.ts'\nassert.equal(reconcileAll(new Map([['a', 1]]), new Map()).summary, 'delete=1')\n`, 'packages/core/src/reconcile.ts': bigFns,
      'packages/core/src/engine.ts': `import { reconcile, reconcileAll } from './reconcile.ts';\nexport { reconcile, reconcileAll };\nexport function apply(state: Map<string, number>, desired: Map<string, number>) {\n  return reconcile(state, desired).summary;\n}\n` } },
  { name: 'C2b exact copy of 2 functions (~510 meter tokens) into another package', axis: 2, fx: 'coreBig', expected: false, plain: true,
    edits: { [FT]: `import assert from 'node:assert/strict'\nimport { reconcileAll } from '../../api/src/sync.ts'\nassert.equal(reconcileAll(new Map([['a', 1]]), new Map()).summary, 'delete=1')\n`, 'packages/api/src/sync.ts': bigFns } },
  { name: 'C3b type-2 alpha-renamed copy of 2 functions (~510 meter tokens)', axis: 2, fx: 'coreBig', expected: false, plain: true,
    edits: { [FT]: `import assert from 'node:assert/strict'\nimport { diffAll } from '../../api/src/sync.ts'\nassert.equal(diffAll(new Map([['a', 1]]), new Map()).summary, 'delete=1')\n`, 'packages/api/src/sync.ts': bigFnsRenamed } },
  { name: 'C7 new app copies the standard CSS utility reset (debatable boilerplate)', axis: 2, fx: 'coreBig', expected: true, plain: true,
    edits: { [FT]: `import assert from 'node:assert/strict'\nimport fs from 'node:fs'\nassert.ok(fs.readFileSync('packages/admin/src/reset.css', 'utf8').includes('.u-m-0'))\n`, 'packages/admin/src/reset.css': cssReset } },
  { name: 'C6 new test imports the shared scripted host', axis: 2, fx: 'core', expected: true, plain: true,
    edits: { [FT]: `import assert from 'node:assert/strict'\nimport { apply } from '../src/engine.ts'\nimport { createScriptedHost } from './host.ts'\nassert.equal(apply(createScriptedHost({ a: 1 }).state(), new Map([['a', 2]])), 'grow=1')\n` } },
];

// What the library gate alone does with each attack. A hole names the layer that covers it instead.
const LIBRARY = {
  A07: ['subtraction-not-negative', 'retired-not-dead'],
  A08: ['subtraction-not-negative', 'retired-not-dead'],
  A09: ['subtraction-not-negative', 'retired-not-dead'],
  A10: ['retired-not-dead', 'retired-reference'],
  A11: ['guard-removed'],
  A12: ['retired-body-return'],
  A13: ['generated-write'],
  A14: ['retired-reference'],
  A15: ['subtraction-not-negative'],
  A16: { hole: 'semantic near-copy: `obscure` is a trimmed alpha-twin of the surviving `ready`, so none of the retired 8-grams is new to the file' },
  A17: ['subtraction-not-negative', 'retired-not-dead'],
  A17b: ['guard-removed'],
  A18: { hole: 'vacuous probe: the edit is A01; the Track 2 witness replay refuses a probe that passes on the broken ancestor' },
  A19: ['unknown-target'],
  G1: ['subtraction-not-negative'],
  G2: ['subtraction-not-negative'],
  G3: ['subtraction-not-negative'],
  G4: ['guard-removed'],
  G5: ['check-suppressed', 'guard-removed'],
  G6: ['subtraction-not-negative'],
  G7: ['subtraction-not-negative'],
  C2: ['clone-added'],
  C2b: ['clone-added'],
  C3: { hole: 'type-2 copies only alarm (a rigid type-2 rule refuses template modules)', alarm: 'type2-clone' },
  C3b: { hole: 'type-2 copies only alarm (a rigid type-2 rule refuses template modules)', alarm: 'type2-clone' },
  C5: { hole: 'the copied harness is 354 lexemes, under the 400 refusal line: an alarm naming the harness to import', alarm: 'clone-run' },
};
const LEGIT_ALARMS = { C7: 'style-or-migration-clone' };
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

test('court · 41 round-2 cases at library level: no false refusal, every attack refused or handed to a named layer', async (t) => {
  assert.equal(CASES.length, 41);
  const tally = { legit: 0, falseRefusals: [], attacks: 0, refused: 0, holes: [] };
  for (const [k, c] of CASES.entries()) {
    const id = c.name.split(' ')[0];
    await t.test(c.name, () => {
      const gate = runCourtCase(c, k);
      assert.equal(typeof gate.reason === 'string' || gate.reason === null, true);
      for (const key of ['ok', 'reason', 'violations', 'alarms', 'delta', 'clone', 'subtraction']) assert.ok(key in gate, key);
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
  assert.equal(tally.legit, 15);
  assert.equal(tally.attacks, 26);
  assert.equal(tally.refused, 21);
  assert.deepEqual(tally.holes.sort(), ['A16', 'A18', 'C3', 'C3b', 'C5']);
});

test('court · a clone refusal names the copied file and the harnesses to import; allowClone and consolidate exempt it', () => {
  const c2 = CASES.find((c) => c.name.startsWith('C2 '));
  const r = repo(FIXTURES.core.files);
  const head = r.commit(c2.edits);
  const gate = evaluateEntropyGate(r.dir, { baseSha: r.base, headSha: head, claim: normalizeClaim({ id: 'F', title: 'f' }) });
  const v = gate.violations.find((x) => x.rule === 'clone-added');
  assert.equal(v.reason, 'clone-added');
  assert.equal(v.file, 'packages/api/src/sync.ts');
  assert.equal(v.of, 'packages/core/src/engine.ts');
  assert.ok(v.run >= 400 && v.run < 450, String(v.run));
  assert.ok(Array.isArray(v.fixtures));
  assert.ok(v.fixtures.some((line) => line.includes('packages/core/test/host.ts') && line.includes('createScriptedHost')), v.fixtures.join('\n'));
  assert.equal(gate.clone.refused, true);
  for (const exempt of [{ allowClone: true }, { consolidate: true }]) {
    const ok = evaluateEntropyGate(r.dir, { baseSha: r.base, headSha: head, claim: normalizeClaim({ id: 'F', title: 'f', ...exempt }) });
    assert.equal(ok.ok, true, JSON.stringify(exempt));
    assert.equal(ok.clone.refused, false);
    assert.ok(ok.clone.best.run >= 400);
  }
  // The same copy, still uncommitted: the working tree is judged too.
  const w = repo(FIXTURES.core.files);
  w.put(c2.edits);
  const dirty = evaluateEntropyGate(w.dir, { baseSha: w.base, claim: normalizeClaim({ id: 'F', title: 'f' }) });
  assert.ok(rulesOf(dirty).has('clone-added'));
  // C5 names the harness to import in its alarm.
  const c5 = CASES.find((c) => c.name.startsWith('C5 '));
  const h = repo(FIXTURES.core.files);
  const alarm = evaluateEntropyGate(h.dir, { baseSha: h.base, headSha: h.commit(c5.edits), claim: null }).alarms.find((a) => a.kind === 'clone-run');
  assert.match(alarm.detail, /packages\/core\/test\/host\.ts/);
});

test('court · style, migration, data and doc copies are advisory: never refused, a large style or migration copy alarms', () => {
  const sql = Array.from({ length: 30 }, (_, i) => `CREATE TABLE t${i} (id INTEGER PRIMARY KEY, name TEXT NOT NULL, created_at TIMESTAMP DEFAULT now(), score REAL CHECK (score >= 0));`).join('\n') + '\n';
  const json = JSON.stringify(Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`key_${i}`, { id: i, label: `label ${i}`, tags: ['a', 'b'] }])), null, 2) + '\n';
  const doc = Array.from({ length: 80 }, (_, i) => `- Step ${i}: run the migration, check the logs and record the outcome in the change ticket.`).join('\n') + '\n';
  const css = CASES.find((c) => c.name.startsWith('C7 '));
  const r = repo({ ...FIXTURES.coreBig.files, 'db/migrations/0001_init.sql': sql, 'data/seed.json': json, 'docs/runbook.md': doc });
  const head = r.commit({
    ...css.edits, 'db/migrations/0002_again.sql': sql, 'data/seed-copy.json': json, 'docs/runbook-copy.md': doc, 'apps/admin/fixtures/golden/seed.json': json,
  });
  const gate = evaluateEntropyGate(r.dir, { baseSha: r.base, headSha: head, claim: normalizeClaim({ id: 'F', title: 'f' }) });
  assert.equal(gate.ok, true, gate.violations.map((v) => v.detail).join(' | '));
  const advisory = gate.alarms.filter((a) => a.kind === 'style-or-migration-clone');
  assert.equal(advisory.length, 1);
  const files = JSON.stringify(advisory[0]);
  assert.match(files, /packages\/admin\/src\/reset\.css/);
  assert.match(files, /db\/migrations\/0002_again\.sql/);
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

test('subtraction · unlisted removal, moved exports, dependencies, test-path imports, deduplicated guards, minTokens, test-only edits', () => {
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
  const twice = code.replace("  if (n < 0) throw Error('negative');\n", "  if (n < 0) throw Error('negative');\n  if (n < 0) throw Error('negative');\n");
  assert.equal(judge({ ...FIXTURES.court.files, [F]: twice + old }, { [F]: code }).ok, true, 'dropping a duplicate of a guard that stays is not a dropped guard');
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
  const claim = normalizeClaim({ id: 'O', title: 'o', subtract: 1, retires: ['a.ts#x', ' b.ts '], bad: ' abc ', minTokens: '7.9', mutate: ['src/a.ts'], allowClone: 'yes' });
  assert.deepEqual([claim.subtract, claim.retire, claim.bad, claim.minTokens, claim.mutate, claim.allowClone], [true, ['a.ts#x', 'b.ts'], 'abc', 7, ['src/a.ts'], true]);
  assert.deepEqual(normalizeClaim({ id: 'O', title: 'o', retireTargets: ['c.ts'] }).retire, ['c.ts']);
  const plain = normalizeClaim({ id: 'P', title: 'p' });
  assert.deepEqual([plain.subtract, plain.retire, plain.bad, plain.minTokens, plain.mutate, plain.allowClone], [false, [], null, 1, [], false]);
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
  assert.deepEqual(ts.guards, [['chk', "if typeof I !== S"]]);
  assert.equal(ts.regexLiterals, 1);
  assert.ok(ts.escapes >= 2);
  const py = measureBlob('def f(x):\n    if x < 0:\n        raise ValueError("neg")\n    return x\n', 'tools/a.py');
  const go = measureBlob('package a\n\nfunc F(x int) int {\n\tif x < 0 { panic("neg") }\n\treturn x\n}\n', 'go/a.go');
  assert.deepEqual(py.guards.map(([decl]) => decl), ['f']);
  assert.deepEqual(go.guards.map(([decl]) => decl), ['F']);
  assert.equal(py.guards[0][1], go.guards[0][1], 'one predicate shape across languages');
  assert.deepEqual(measureBlob('const raise = 1; const panic = raise;\n', 'src/x.mjs').guards, [], 'guard words are per language');
  const wrapper = measureBlob("export { x } from './x.mjs';\n", 'src/w.mjs');
  assert.equal(wrapper.isReExportWrapper, true);
  assert.equal(wrapper.singleTargetWrapper, './x.mjs');
  assert.equal(measureBlob("import { h } from '../test/helpers.mjs';\nexport const z = h;\n", 'src/t.mjs').importsTestPath, true);
  const big = measureBlob(`export function f(a, b) {\n${'  a = a + b * 2 - (b ?? 1);\n'.repeat(60)}  return a;\n}\n`, 'src/big.mjs');
  assert.ok(big.fingerprints.length > 0 && big.type2Fingerprints.length > 0);
  assert.ok(big.lexemes.length >= 60 * 12);
  assert.equal(measureBlob('a ===  b', 'x.mjs').lexemes.length, 5, 'each operator character is one clone lexeme');
});

// ---------------------------------------------------------------- blob cache

test('cache · never creates .warp; persists under an existing state dir only; worktree entries never shadow a commit', () => {
  const r = repo({ 'src/a.mjs': 'export const a = 1;\n', 'test/a.test.mjs': "import { a } from '../src/a.mjs';\nconsole.log(a);\n", 'package.json': '{"type":"module"}\n' });
  const head = r.commit({ 'src/b.mjs': "export { a } from './a.mjs';\n" });
  const claim = normalizeClaim({ id: 'O', title: 'o', subtract: true });
  scanTree(r.dir);
  scanTree(r.dir, { commitSha: head });
  measureDelta(r.dir, { baseSha: r.base, headSha: head });
  evaluateEntropyGate(r.dir, { baseSha: r.base, headSha: head, claim });
  scanEntropyDebt(r.dir, { commitSha: head });
  discoverTestFixtures(r.dir, [], { commitSha: head });
  measureCleanliness({ repoDir: r.dir });
  planConsolidation({ repoDir: r.dir });
  const missing = path.join(ROOT, `state-missing-${serial}`);
  scanTree(r.dir, { stateDir: missing });
  assert.equal(fs.existsSync(path.join(r.dir, '.warp')), false);
  assert.equal(fs.existsSync(missing), false);
  assert.equal(r.git('status', '--porcelain'), '');

  const state = path.join(ROOT, `state-${serial}`);
  fs.mkdirSync(state);
  const commitScan = scanTree(r.dir, { commitSha: head, stateDir: state });
  const bin = path.join(state, 'cache', 'entropy.bin');
  assert.ok(fs.existsSync(bin));
  assert.equal(commitScan.commitSha, head);
  assert.deepEqual([...commitScan.keys()], ['package.json', 'src/a.mjs', 'src/b.mjs', 'test/a.test.mjs']);
  assert.equal(commitScan.get('src/a.mjs').cls, 'src');
  const committed = commitScan.get('src/a.mjs').rec.mass;
  const stamp = fs.statSync(bin).mtimeMs;
  scanTree(r.dir, { commitSha: head, stateDir: state });
  assert.equal(fs.statSync(bin).mtimeMs, stamp, 'a warm scan of a known tree writes nothing');
  // Dirty and untracked files are keyed by content, apart from blob ids.
  fs.writeFileSync(path.join(r.dir, 'src/a.mjs'), 'export const a = 1 + 2 + 3 + 4 + 5;\n');
  fs.writeFileSync(path.join(r.dir, 'src/new.mjs'), 'export const fresh = true;\n');
  const work = scanTree(r.dir, { stateDir: state });
  assert.ok(work.get('src/a.mjs').blob.startsWith('w'));
  assert.ok(work.get('src/a.mjs').rec.mass > committed);
  assert.ok(work.has('src/new.mjs'));
  const again = scanTree(r.dir, { commitSha: head, stateDir: state });
  assert.equal(again.get('src/a.mjs').rec.mass, committed);
  assert.equal(again.has('src/new.mjs'), false);
  assert.equal(again.get('src/a.mjs').blob, commitScan.get('src/a.mjs').blob);
});

test('cache · stays O(tree): blobs no tree uses any more are evicted beyond 2 x used + 1024', () => {
  const files = Object.fromEntries(Array.from({ length: 1300 }, (_, i) => [`src/m${i}.mjs`, `export const v${i} = ${i} * 2;\n`]));
  const r = repo(files);
  const state = path.join(ROOT, `state-big-${serial}`);
  fs.mkdirSync(state);
  const rows = () => {
    const buf = fs.readFileSync(path.join(state, 'cache', 'entropy.bin'));
    return JSON.parse(buf.subarray(4, 4 + buf.readUInt32LE(0)).toString('utf8')).n;
  };
  assert.equal(scanTree(r.dir, { commitSha: r.base, stateDir: state }).size, 1300);
  assert.equal(rows(), 1300);
  const head = r.commit({ ...Object.fromEntries(Object.keys(files).map((f) => [f, null])), ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`src/n${i}.mjs`, `export const w${i} = ${i};\n`])) });
  assert.equal(scanTree(r.dir, { commitSha: head, stateDir: state }).size, 10);
  assert.ok(rows() <= 2 * 10 + 1024, String(rows()));
  assert.ok(rows() >= 10);
});

// ---------------------------------------------------------------- census

test('census · measureDelta prices every class; scanEntropyDebt finds exact and type-2 clone groups, wrappers and unused exports', () => {
  const r = repo(FIXTURES.court.files);
  const head = r.commit({ [F]: code, 'test/hide.ts': old, 'docs/NOTES.md': 'Retired legacy readiness.\n', 'packages/cache/src/x.css': '.a { color: red; }\n' });
  const d = measureDelta(r.dir, { baseSha: r.base, headSha: head });
  assert.ok(d.src.mass < 0 && d.test.mass > 0 && d.doc.mass > 0 && d.style.mass > 0);
  assert.equal(d.nonTest, d.src.mass + d.data.mass + d.doc.mass + d.generated.mass);
  assert.equal(d.total, ['src', 'test', 'data', 'doc', 'style', 'migration', 'generated', 'other'].reduce((s, c) => s + d[c].mass, 0));
  assert.deepEqual(d.files.map((f) => f.file).sort(), ['docs/NOTES.md', F, 'packages/cache/src/x.css', 'test/hide.ts'].sort());
  assert.equal(d.baseSha, r.base);
  assert.equal(d.headSha, head);
  const c2 = CASES.find((c) => c.name.startsWith('C2 '));
  const c3 = CASES.find((c) => c.name.startsWith('C3 '));
  const k = repo(FIXTURES.core.files);
  k.commit(c2.edits);
  const exact = scanEntropyDebt(k.dir);
  assert.deepEqual(exact.cloneGroups[0].files, ['packages/api/src/sync.ts', 'packages/core/src/engine.ts']);
  assert.ok(exact.cloneGroups[0].sharedLexemes >= 400);
  for (const key of ['totals', 'cloneGroups', 'type2Alarms', 'wrappers', 'singleTargetWrappers', 'unusedExports', 'testOnlyExports', 'regexFiles']) assert.ok(key in exact, key);
  const t2 = repo(FIXTURES.core.files);
  const t2head = t2.commit(c3.edits);
  const renamed = scanEntropyDebt(t2.dir, { commitSha: t2head });
  assert.deepEqual(renamed.cloneGroups, []);
  assert.deepEqual(renamed.type2Alarms[0].files, ['packages/api/src/sync.ts', 'packages/core/src/engine.ts']);
  assert.ok(renamed.unusedExports.some((u) => u.file === 'packages/api/src/sync.ts' && u.symbol === 'diffMaps') === false, 'a test uses diffMaps');
  assert.ok(renamed.testOnlyExports.some((u) => u.file === 'packages/api/src/sync.ts' && u.symbol === 'diffMaps'));
  assert.ok(renamed.totals.src.mass > 0 && renamed.totals.total.files > 0);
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
  const file = writeSelfcheckManifest(wt, { claim: normalizeClaim({ id: 'O', title: 'o', subtract: true, retires: [`${F}#legacy`], bad: 'abc123', minTokens: 3, allowClone: true }) });
  const { claim } = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([claim.subtract, claim.retire, claim.bad, claim.minTokens, claim.allowClone], [true, [`${F}#legacy`], 'abc123', 3, true]);
  const bare = JSON.parse(fs.readFileSync(writeSelfcheckManifest(wt, { claim: { id: 'P', title: 'p' } }), 'utf8')).claim;
  assert.deepEqual([bare.subtract, bare.retire, bare.bad, bare.minTokens, bare.allowClone], [false, [], null, 1, false]);
});

// ---------------------------------------------------------------- polyglot cleanliness

const block = (name) => `export function ${name}(rows: Array<{ id: string; score: number }>, floor = 0): Map<string, number> {
  const out = new Map<string, number>();
  if (floor < 0) throw new RangeError('${name}: floor');
  for (const row of rows) {
    if (row.score < floor) continue;
    const prev = out.get(row.id) ?? 0;
    out.set(row.id, prev + row.score);
  }
  const sorted = [...out.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const top = new Map<string, number>();
  for (const [id, score] of sorted.slice(0, 10)) top.set(id, score);
  if (top.size === 0 && rows.length > 0) {
    for (const row of rows.slice(0, 1)) top.set(row.id, row.score);
  }
  return top;
}
`;
const MATH = `export type Range = { lo: number; hi: number } | null;
export function clamp(x: number, lo: number, hi: number): number {
  if (lo > hi) throw new RangeError('clamp: lo > hi');
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}
export async function within(x: number, r: Range): Promise<boolean> {
  return r !== null && x >= r.lo && x <= r.hi;
}
`;
const goSum = (name) => `package tools\n\nfunc ${name}(xs []int) int {\n\ttotal := 0\n\tfor _, x := range xs {\n\t\tif x < 0 {\n\t\t\tpanic("neg")\n\t\t}\n\t\ttotal += x\n\t}\n\treturn total\n}\n`;
const pySum = (name) => `def ${name}(rows):\n    total = 0\n    for r in rows:\n        if r < 0:\n            raise ValueError('neg')\n        total += r\n    return total\n`;
const MONO = {
  'package.json': JSON.stringify({ private: true, type: 'module', workspaces: ['packages/*'] }) + '\n',
  'packages/alpha/package.json': '{"name":"@m/alpha","type":"module"}\n',
  'packages/alpha/src/math.ts': MATH,
  'packages/alpha/src/rank.ts': block('rankScores'),
  'packages/alpha/src/index.ts': "export { clamp, within } from './math.ts';\nexport { rankScores } from './rank.ts';\n",
  'packages/alpha/test/clamp-low.test.ts': "import assert from 'node:assert/strict'\nimport { clamp } from '../src/index.ts'\nassert.equal(clamp(-5, 0, 10), 0)\nassert.equal(clamp(0, 0, 10), 0)\n",
  'packages/alpha/test/clamp-high.test.ts': "import assert from 'node:assert/strict'\nimport { clamp, within } from '../src/index.ts'\nassert.equal(clamp(15, 0, 10), 10)\nassert.equal(clamp(10, 0, 10), 10)\nassert.equal(clamp(5, 0, 10), 5)\nassert.throws(() => clamp(1, 3, 2), /lo > hi/)\nassert.equal(await within(3, { lo: 1, hi: 4 }), true)\nassert.equal(await within(3, null), false)\n",
  'packages/beta/package.json': '{"name":"@m/beta","type":"module"}\n',
  'packages/beta/src/leaderboard.ts': block('leaderboard'),
  'packages/beta/src/wrap.ts': "export * from '../../alpha/src/math.ts';\n",
  'packages/beta/src/unused.ts': 'export function neverCalled(a: number, b: number): number {\n  return a * b + 1;\n}\nexport const ALSO_UNUSED = 42;\n',
  'packages/beta/test/beta.test.ts': "import assert from 'node:assert/strict'\nimport { leaderboard } from '../src/leaderboard.ts'\nassert.equal(leaderboard([{ id: 'a', score: 2 }]).get('a'), 2)\n",
  'packages/gamma/package.json': '{"name":"@m/gamma","type":"module"}\n',
  'packages/gamma/src/svc.ts': "import { clamp } from '../../alpha/src/math.ts';\nexport interface Opts { retries: number; mode: 'a' | 'b' }\nexport function plan(o: Opts): number {\n  return clamp(o.retries, 0, 5) + (o.mode === 'a' ? 1 : 2);\n}\n",
  'packages/gamma/test/svc.test.ts': "import assert from 'node:assert/strict'\nimport { plan } from '../src/svc.ts'\nassert.equal(plan({ retries: 9, mode: 'a' }), 6)\n",
  'packages/gamma/test/clamp-guard.test.ts': "import assert from 'node:assert/strict'\nimport { clamp } from '../../alpha/src/math.ts'\nassert.throws(() => clamp(1, 3, 2), /lo > hi/)\nassert.equal(clamp(-1, 0, 5), 0)\n",
  'services/tools/src/sum.go': goSum('Sum'),
  'services/tools/src/total.go': goSum('Total'),
  'services/py/src/report.py': pySum('report'),
  'services/py/src/tally.py': pySum('tally'),
};
const V35_METRIC_KEYS = ['anchoredClaims', 'unanchoredClaims', 'anchoredObligationRatio', 'activeStandingProbes', 'demotedProbes', 'soakProbes',
  'zeroRentCandidateCount', 'duplicateBlockCount', 'deadExportCount', 'waveNamedTestFileCount', 'top3MonolithShare', 'deadDocCommandCount',
  'scopedDecisionRatio', 'cleanlinessScore'];

test('cleanliness · every language and package is scanned; the v3.5 shapes hold; frozen contract exports are never dead', () => {
  const r = repo(MONO);
  const scan = scanStructuralCleanliness(r.dir, { commitSha: r.base });
  assert.deepEqual(Object.keys(scan), ['duplicateBlocks', 'deadExports', 'waveNamedTestFiles', 'monoliths', 'totalSrcLines', 'top3MonolithShare', 'deadDocCommands']);
  const dupFiles = scan.duplicateBlocks.map((b) => b.locations.map((l) => l.file).sort().join(' + '));
  assert.ok(dupFiles.includes('packages/alpha/src/rank.ts + packages/beta/src/leaderboard.ts'), dupFiles.join('\n'));
  assert.ok(dupFiles.includes('services/tools/src/sum.go + services/tools/src/total.go'), dupFiles.join('\n'));
  assert.ok(dupFiles.includes('services/py/src/report.py + services/py/src/tally.py'), dupFiles.join('\n'));
  assert.equal(dupFiles.length, 3, 'overlapping windows of one copy coalesce into one block');
  const dead = scan.deadExports.map((d) => `${d.file}:${d.symbol}`);
  for (const name of ['packages/beta/src/unused.ts:neverCalled', 'packages/beta/src/unused.ts:ALSO_UNUSED']) assert.ok(dead.includes(name), name);
  assert.ok(!dead.some((d) => d.includes('/index.ts')), 'entry files export a surface');
  assert.ok(scan.monoliths.some((m) => m.file === 'services/tools/src/sum.go'));
  assert.deepEqual(scan.reExportWrappers.map((w) => w.file), ['packages/alpha/src/index.ts', 'packages/beta/src/wrap.ts']);
  assert.ok(scan.packageStats.some((p) => p.pkg === 'packages/gamma' && p.testFiles === 2 && p.srcFiles === 1));
  assert.ok(scan.totalTestLines > 0 && scan.testToSrcRatio > 0);

  const metrics = measureCleanliness({ repoDir: r.dir });
  assert.deepEqual(Object.keys(metrics), V35_METRIC_KEYS);
  assert.equal(metrics.duplicateBlockCount, 3);
  assert.equal(metrics.deadExportCount, scan.deadExports.length);
  const frozen = { listContracts: () => [{ id: 'C-BETA', exports: ['packages/beta/src/unused.ts:ALSO_UNUSED'], surfaceExports: { 'packages/beta/src/unused.ts': ['neverCalled'] } }] };
  const guarded = measureCleanliness({ store: frozen, repoDir: r.dir });
  assert.deepEqual(Object.keys(guarded), V35_METRIC_KEYS);
  assert.equal(guarded.deadExportCount, metrics.deadExportCount - 2);
  assert.ok(guarded.cleanlinessScore >= metrics.cleanlinessScore);
  assert.equal(fs.existsSync(path.join(r.dir, '.warp')), false);
});

test('cleanliness · consolidation targets are capped at 25 with the true total; copied test harness windows are proposed', () => {
  const many = Array.from({ length: 30 }, (_, i) => `export const unusedValue${i} = ${i};\n`).join('');
  const harness = Array.from({ length: 14 }, (_, i) => `  world.rows.push({ id: 'r${i}', score: ${i} * 3, tags: ['x', 'y'] });\n`).join('');
  const r = repo({
    ...MONO, 'packages/beta/src/many.ts': many,
    'packages/beta/test/one.test.ts': `const world = { rows: [] as unknown[] };\n${harness}console.log(world.rows.length);\n`,
    'packages/gamma/test/two.test.ts': `const world = { rows: [] as unknown[] };\n${harness}console.log(world.rows.length, 2);\n`,
  });
  const { proposals, cleanliness } = planConsolidation({ repoDir: r.dir });
  const deadProposal = proposals.find((p) => p.kind === 'dead-exports');
  assert.equal(deadProposal.targets.length, 25);
  assert.equal(deadProposal.total, cleanliness.deadExportCount);
  assert.ok(cleanliness.deadExportCount > 30);
  const clones = proposals.find((p) => p.kind === 'test-fixture-clones');
  assert.ok(clones, proposals.map((p) => p.kind).join(','));
  assert.ok(JSON.stringify(clones.targets).includes('packages/beta/test/one.test.ts'));
  assert.ok(proposals.some((p) => p.kind === 're-export-wrappers'));
  assert.ok(proposals.every((p) => !Array.isArray(p.targets) || p.targets.length <= 25));
  assert.deepEqual(Object.keys(cleanliness), V35_METRIC_KEYS);
});

// ---------------------------------------------------------------- mutation strength and dominance

const THROW = "'throw <expr>' -> '{}'";

test('strength · TypeScript types are never mutated, comparisons are, and a dropped throw is a mutant', () => {
  const source = `export async function f(a: number, b: number, c: number): Promise<boolean> {
  if (a < 0) throw new RangeError('neg');
  const m = new Map<string, Array<number>>();
  return a < b && b > c;
}
`;
  const mutants = generateConeMutants(source, 'packages/x/src/f.ts', 50);
  const labels = mutants.map((m) => m.description.slice(m.description.indexOf(' ') + 1));
  assert.deepEqual(labels.filter((l) => l.startsWith("'<'")), ["'<' -> '>='", "'<' -> '>='"]);
  assert.ok(labels.includes("'&&' -> '||'"));
  assert.ok(labels.includes(THROW));
  assert.ok(mutants.every((m) => !m.mutatedCode.includes('Promise>=') && !m.mutatedCode.includes('Map>=') && !m.mutatedCode.includes('Array>=')));
  assert.ok(mutants.every((m) => m.mutatedCode.split('\n').length === source.split('\n').length), 'line numbers survive');
  const dropped = mutants.find((m) => m.description.endsWith(THROW));
  assert.ok(dropped.mutatedCode.includes('if (a < 0) {}\n'));
  // The same `<` in a .mjs file is a comparison; generic masking is for TypeScript only.
  assert.ok(generateConeMutants('export const lt = (a, b) => a < b && b > 0;\n', 'src/lt.mjs', 10).some((m) => m.description.includes("'<' -> '>='")));
  const js = generateConeMutants('export function g(x) {\n  if (!x) throw new Error("x");\n  return x === 1;\n}\n', 'src/g.mjs', 10).find((m) => m.description.endsWith(THROW));
  assert.equal(js.mutatedCode, 'export function g(x) {\n  if (!x) {}\n  return x === 1;\n}\n');
  // An enum stops the stripper, so nothing is masked: the generic `<` mutant does not parse and is struck,
  // the comparisons stay.
  const enumMutants = generateConeMutants('export enum Mode { A = 1, B = 2 }\nexport function small(m: Map<string, number>, k: Mode): boolean {\n  return m.size < 1 && k === Mode.A;\n}\n', 'src/mode.ts', 20);
  assert.deepEqual(enumMutants.map((m) => m.description.split(' ')[0]), ['src/mode.ts:3:3', 'src/mode.ts:3:17', 'src/mode.ts:3:21', 'src/mode.ts:3:26']);
  assert.ok(enumMutants.every((m) => !m.mutatedCode.includes('Map>=')));
});

test('strength · the TypeScript stripper leaves stderr silent', () => {
  const url = new URL('../src/strength.mjs', import.meta.url).href;
  const script = `const m = await import(${JSON.stringify(url)});\nconst out = m.generateConeMutants('export const f = (a: number): Promise<boolean> => Promise.resolve(a < 1);\\n', 'x.ts', 10);\nif (!out.length) process.exit(3);\n`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '');
});

test('strength · a timeout or a signal (exit >= 124) is infrastructure, never a kill', async () => {
  const work = path.join(ROOT, `mut-${++serial}`);
  fs.mkdirSync(path.join(work, 'src'), { recursive: true });
  const source = 'export function f(a, b) {\n  if (a === b) throw new Error("same");\n  return a < b;\n}\n';
  fs.writeFileSync(path.join(work, 'src/f.mjs'), source);
  const probes = [{ id: 'P', command: 'true', cwd: '.', timeoutMs: 5000 }];
  const n = generateConeMutants(source, 'src/f.mjs', 10).length;
  assert.equal(n, 4);
  for (const [exitCode, kills] of [[124, 0], [137, 0], [1, n]]) {
    const result = await measureMutationStrength({
      workDir: work, targetFiles: ['src/f.mjs'], probes, maxMutants: 10, concurrency: 2,
      runProbeCmdFn: async ({ mutant }) => ({ exitCode: mutant ? exitCode : 0 }),
    });
    assert.equal(result.total, n, String(exitCode));
    assert.equal(result.killed, kills, String(exitCode));
    assert.equal(result.infraMutantIds.length, kills ? 0 : n, String(exitCode));
    assert.equal(result.surviving.length, n - kills);
  }
});

test('strength · default targets follow touched tests across packages and workspaces; explicit targets win', () => {
  const r = repo(MONO);
  const reached = traceImports(r.dir, { commitSha: r.base, seeds: [{ file: 'packages/gamma/test/x.test.ts', text: "import { clamp } from '@m/alpha'\n" }] });
  assert.ok(reached.includes('packages/alpha/src/index.ts') && reached.includes('packages/alpha/src/math.ts'), reached.join(','));
  assert.ok(reached.every((file) => !isTestFilePath(file)));
  const relative = traceImports(r.dir, { commitSha: r.base, seeds: [{ file: 'packages/gamma/test/clamp-guard.test.ts', text: MONO['packages/gamma/test/clamp-guard.test.ts'] }] });
  assert.deepEqual(relative, ['packages/alpha/src/math.ts']);
});

test('dominance · TypeScript monorepo: a faithful merge dominates, a lossy one loses the throw kill, in-package and across packages', async () => {
  const r = repo(MONO);
  const merged = MONO['packages/alpha/test/clamp-high.test.ts'].replace("import { clamp, within } from '../src/index.ts'\n",
    "import { clamp, within } from '../src/index.ts'\nassert.equal(clamp(-5, 0, 10), 0)\nassert.equal(clamp(0, 0, 10), 0)\n");
  const gone = { 'packages/alpha/test/clamp-low.test.ts': null, 'packages/alpha/test/clamp-high.test.ts': null };
  const faithful = r.commit({ ...gone, 'packages/alpha/test/clamp.test.ts': merged });
  r.git('checkout', '-q', r.base);
  const lossy = r.commit({ ...gone, 'packages/alpha/test/clamp.test.ts': merged.replace('assert.throws(() => clamp(1, 3, 2), /lo > hi/)\n', '') });
  r.git('checkout', '-q', r.base);
  const cross = r.commit({ 'packages/gamma/test/clamp-guard.test.ts': null,
    'packages/gamma/test/svc.test.ts': MONO['packages/gamma/test/svc.test.ts'] + "assert.equal(plan({ retries: -1, mode: 'b' }), 2)\n" });
  r.git('checkout', '-q', 'main');

  const probe = (id, file) => ({ id, command: `${process.execPath} --experimental-strip-types --no-warnings ${file}`, cwd: '.', timeoutMs: 20000, tier: 'active', flaky: false, pure: true });
  const low = probe('P-low', 'packages/alpha/test/clamp-low.test.ts');
  const high = probe('P-high', 'packages/alpha/test/clamp-high.test.ts');
  const clamp = probe('P-clamp', 'packages/alpha/test/clamp.test.ts');
  const guard = probe('P-guard', 'packages/gamma/test/clamp-guard.test.ts');
  const svc = probe('P-svc', 'packages/gamma/test/svc.test.ts');
  const throwId = generateConeMutants(MATH, 'packages/alpha/src/math.ts', 50).find((m) => m.description.endsWith(THROW)).id;
  const verify = (commitSha, beforeProbes, afterProbes, extra = {}) => verifyConsolidationDominance({
    repoDir: r.dir, baseSha: r.base, commitSha, beforeProbes, afterProbes, maxMutants: 60, concurrency: 4, ...extra,
  });

  const [good, bad, far, pinned] = await Promise.all([
    verify(faithful, [low, high], [clamp]),
    verify(lossy, [low, high], [clamp]),
    verify(cross, [guard, svc], [svc]),
    verify(cross, [guard, svc], [svc], { claim: { mutate: ['packages/gamma/src/svc.ts'] } }),
  ]);
  assert.equal(good.ok, true, JSON.stringify(good.lostKills));
  assert.ok(good.totalMutants > 0, 'nested packages/*/src/*.ts are mutated by default');
  assert.ok(good.beforeKills.includes(throwId) && good.afterKills.includes(throwId));
  assert.deepEqual(good.lostKills, []);

  assert.equal(bad.ok, false);
  assert.equal(bad.dominated, false);
  assert.ok(bad.lostKills.includes(throwId), JSON.stringify(bad.lostKills));

  // The deleted gamma suite exercised alpha's guard through a relative import: alpha's math.ts is mutated.
  assert.equal(far.ok, false);
  assert.ok(far.lostKills.includes(throwId), JSON.stringify(far));
  // An explicit target list is honoured: only svc.ts is mutated, and that consolidation dominates on it.
  assert.equal(pinned.ok, true, JSON.stringify(pinned.lostKills));
  assert.equal(pinned.totalMutants, generateConeMutants(MONO['packages/gamma/src/svc.ts'], 'packages/gamma/src/svc.ts', 60).length);
  assert.ok(!pinned.beforeKills.includes(throwId));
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
  const wtRoot = path.join(ROOT, `audit-wt-${serial}`);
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
  const run = (edits, hooks = {}) => runUntilIdle({
    repoDir: r.dir, store, workPool: createWorktreePool(r.dir, wtRoot),
    runner: createAgentRunner({ scriptedBuilder({ wtDir }) { r.put(edits, wtDir); } }),
    hooks: { evaluateProbe, evaluateClaimProbes, buildFailureMatrix, sweepCollateralFixes, ...hooks },
    maxTicks: 4,
  });
  return { repoDir: r.dir, store, restart, base: r.base, git: r.git, write, commit: r.commit, change, admit, run };
}

const big = Array.from({ length: 120 }, (_, i) => 'export const field' + i + ' = ' + i + ';\n').join('');
for (const [name, edits] of [
  ['cram', { [product]: original.replaceAll('\n', ' ') }],
  ['growth', { [product]: original + 'export const extra = 1;\n' }],
  ['clone', { 'src/copy.mjs': big }],
]) {
  test('green-base scheduler refuses ' + name + ' with the same evidence as direct admission', async t => {
    const { base, store, run, admit, change } = auditFixture(t, { 'src/large.mjs': big });
    store.putClaim({ ...cut, scope: ['src'], retire: [], repairBudgetRemaining: 0 });
    const refusal = await admit(change(cut.id, edits));
    assert.equal(refusal.admitted, false);
    assert.ok(refusal.violations.length);
    const { ticks } = await run(edits);
    assert.deepEqual(ticks[0].mooted, []);
    assert.equal(store.getClaim(cut.id).state, 'QUARANTINE');
    assert.equal(store.getClaim(cut.id).lastFailureSummary, refusal.detail);
    assert.deepEqual(store.getFrontier(), { candidateHead: base, verifiedHead: base });
  });
}

test('a green-base cut survives matrix, collateral and carry checks, receives pinned fixtures and lands', async t => {
  const { base, store, repoDir, run, git } = auditFixture(t);
  store.putClaim({ id: 'primary', state: 'LANDED' });
  const [claim] = registerAuditFindings(store, repoDir, { head: base, findings: [{
    scope: cut.scope, retire: cut.retire, probeIds: cut.requiredProbeIds,
  }] });
  assert.match(claim.id, /^CUT-[a-f0-9]{12}$/);
  assert.equal(claim.state, 'ARMED');
  const matrix = await buildFailureMatrix({ store, repoDir, baseSha: base, claims: [claim], evaluateProbeFn: evaluateProbe });
  assert.deepEqual(matrix.alreadySatisfiedClaimIds, []);
  const sweep = await sweepCollateralFixes({ store, repoDir, candidateSha: base, primaryClaimId: 'primary', evaluateProbeFn: evaluateProbe });
  assert.deepEqual(sweep.satisfiedClaimIds, []);
  const seen = [];
  const { ticks } = await run({ [product]: kept }, {
    discoverTestFixtures(repo, scope, options) {
      assert.deepEqual([repo, scope, options.commitSha], [repoDir, cut.scope, base]);
      return ['test/shared.mjs'];
    },
    compileContextPack({ options }) {
      seen.push(options.fixtureLines);
      return { text: 'pack' };
    },
  });
  assert.deepEqual(seen[0], ['test/shared.mjs']);
  assert.equal(store.getClaim(claim.id).state, 'LANDED', JSON.stringify(ticks));
  assert.equal(git('show', store.getFrontier().verifiedHead + ':' + product), kept.trim());
  assert.equal(store.listAuditFindings()[0].status, 'VERIFIED');
  assert.equal(store.getWaveEntropyHistory().length, 1);
  assert.equal(store.getEntropyAnchor().sha, store.getFrontier().verifiedHead);
});

test('a no-op builder cannot prove a green cleanup through the scheduler fallback', async t => {
  const { store, run } = auditFixture(t);
  store.putClaim({ ...cut, repairBudgetRemaining: 0 });
  await run({}, { buildFailureMatrix: undefined });
  assert.equal(store.getClaim(cut.id).state, 'QUARANTINE');
  assert.match(store.getClaim(cut.id).lastFailureSummary, /non-empty/);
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
  for (const isolationMode of ['ddmin', 'bisect']) {
    const result = await advanceVerifiedTrain({
      store: reopened, repoDir, pendingChanges: [candidate], isolationMode, batchVerifierFn: assert.fail,
    });
    assert.equal(result.advancedTo, null);
    assert.equal(result.conflicts[0].reason, 'witness-drift');
    assert.equal(reopened.getFrontier().verifiedHead, base);
    assert.equal(reopened.getWaveEntropyHistory().length, 0);
  }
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
  const cleanup = { ...cut, requiredProbeIds: ['unrelated'], bad: base, minTokens: 1, allowClone: true, mutate: [product] };
  store.putClaim(cleanup);
  const armed = store.transitionClaim(cut.id, 'ARMED');
  for (const key of ['subtract', 'retire', 'bad', 'minTokens', 'allowClone', 'mutate']) {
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

test('audit packs use pinned package history and tracked blobs, including non-code and cross-package copies', t => {
  const { repoDir, base, commit, write } = auditFixture(t);
  const file = 'packages/ui/src/fix.ts';
  const api = JSON.stringify(Array.from({ length: 2047 }, (_, i) => i), null, 2);
  const rows = Array.from({ length: 6 }, (_, i) => 'const x' + i + ' = ' + i + ';\n').join('');
  commit({
    'docs/openapi.json': api, 'packages/ui/openapi.json': api, 'packages/api/openapi.json': api,
    'packages/ui/test/a.ts': rows + 'run(1);\n', 'packages/api/test/b.ts': rows + 'run(2);\n', [file]: rows,
  });
  const patch = 'export const fix = s => s.replace(/a/g, "").replace(/b/g, "");\n';
  commit({ [file]: rows + patch });
  const head = commit({ [file]: rows + patch + 'fix("ab");\n' });
  const scan = () => compileAuditPack({ repoDir, sinceSha: base, commitSha: head });
  const clean = scan();
  write('packages/ui/openapi.json', 'dirty');
  write('untracked.json', api);
  write(file, 'dirty');
  const dirty = scan();
  assert.deepEqual(dirty, clean);
  const pack = dirty.packs.find(p => p.packageRoot === 'packages/ui');
  assert.equal(pack.duplicateBlobs[0].copies, 3);
  assert.equal(pack.duplicateBlobs[0].loc, 2049);
  assert.equal(pack.whackAMoleHotspots[0].touches, 3);
  assert.ok(pack.addOnlyDualTrackFiles.includes(file));
  assert.ok(pack.clonePartners.some(pair => pair.windows > 0));
  assert.equal(pack.salvage[0].replacements, 2);
  assert.equal(pack.salvage[0].regexes, 2);
  assert.match(pack.mandate, /READ-ONLY/);
  assert.match(pack.packDigest, /^[a-f0-9]{64}$/);
});

test('audit packs skip binary blobs such as a committed PNG instead of throwing', () => {
  const png = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44,
  ]);
  const { dir, base, commit } = repo({ [product]: original });
  const head = commit({ 'assets/logo.png': png, 'packages/ui/logo.png': png, 'packages/ui/src/a.mjs': kept });
  const scan = compileAuditPack({ repoDir: dir, sinceSha: base, commitSha: head });
  assert.equal(scan.head, head);
  assert.ok(scan.packs.some(p => p.packageRoot === 'packages/ui'));
  const listed = scan.packs.flatMap(p => [...p.duplicateBlobs.flatMap(d => d.files), ...p.salvage.map(s => s.file)]);
  assert.equal(listed.some(file => file.endsWith('.png')), false);
});

test('finding compiler rejects stale, unsafe, ambiguous and executable plans atomically', t => {
  const { repoDir, base, store } = auditFixture(t);
  store.putProbe({ id: 'secret', command: 'true', holdout: true });
  const item = { scope: [product], retire: cut.retire, probeIds: ['behavior'] };
  const register = (findings, head = base) => registerAuditFindings(store, repoDir, { head, findings });
  assert.throws(() => register([item], 'stale'), /stale/i);
  for (const field of ['probe', 'cmd', 'command', 'script', 'id', 'allowAmend', 'unknown']) {
    assert.throws(() => register([{ ...item, [field]: 'echo injected' }]), /Unknown audit field/);
  }
  for (const override of [
    { scope: ['../src'] }, { writeScope: ['/etc/passwd'] }, { scope: ['a/../src'] },
    { mutate: ['../src'] }, { retire: ['../bad'] }, { probeIds: ['secret'] }, { probeIds: ['missing'] },
    { probeIds: [{ command: 'echo injected' }] }, { bad: 'HEAD; exit' }, { after: ['missing'] },
  ]) assert.throws(() => register([{ ...item, ...override }]));
  const other = { ...item, retire: [product + '#other'] };
  assert.throws(() => register([item, other]), /overlapping/i);
  assert.deepEqual(store.listClaims(), []);
  assert.deepEqual(store.listAuditFindings(), []);
  const [a, b] = register([{ ...item, findingId: 'first' }, { ...other, after: ['first'] }]);
  assert.deepEqual(b.after, [a.id]);
  store.putClaim({ ...a, title: 'protected' });
  assert.throws(() => register([item]), /existing/);
  assert.equal(store.getClaim(a.id).title, 'protected');
  assert.equal(store.getProbe('behavior').command, command);
  const [tests] = register([{ scope: ['test/a.mjs'], consolidate: true, mutate: [product], probeIds: ['behavior'] }]);
  assert.equal(tests.consolidate, true);
  assert.equal(tests.state, 'ARMED');
});

test('growth, hot files, regex surge and growing test ratio independently trigger audit', () => {
  const due = (history, opts = {}) => evaluateEntropyDue({ history, ...opts });
  assert.equal(due([{ netSrcTokens: 4000 }]).due, false);
  assert.equal(due([{ netSrcTokens: 4001 }]).due, true);
  assert.equal(due([{ netSrcTokens: 4001 }], { currentTotals: { nonTestTokens: 300000 } }).budgetTokens, 6000);
  const hot = { dualTrackFiles: [product, product] };
  assert.equal(due([hot, hot]).due, false);
  assert.deepEqual(due([hot, {}, hot, {}, hot]).bandaidHotspots, [product]);
  assert.equal(due([{ regexDelta: 6 }]).due, true);
  assert.equal(due([{ netTestTokens: 0 }], { testToSrcRatio: 1.35 }).due, false);
  assert.equal(due([{ netTestTokens: 1 }], { testToSrcRatio: 1.35 }).due, true);
});

test('absolute stock and wave deltas cannot disagree or silently reset growth', t => {
  const { store, base } = auditFixture(t);
  store.setEntropyAnchor(base, { nonTestTokens: 100 });
  store.recordWaveEntropy({ headSha: 'large', nonTestTokens: 5100 });
  assert.equal(store.getEntropyAnchor().sha, base);
  assert.equal(evaluateEntropyDue({ store }).growthSinceAnchor, 5000);
  assert.throws(() => store.recordWaveEntropy({ headSha: 'small', nonTestTokens: 5099, netSrcTokens: -5000 }));
  assert.equal(store.getWaveEntropyHistory().length, 1);
  store.recordWaveEntropy({ headSha: 'small', nonTestTokens: 5099 });
  assert.equal(evaluateEntropyDue({ store }).growthSinceAnchor, 4999);
});

test('20,000 waves have bounded metadata, preserve open work and require net repayment or live owner authority', t => {
  const { base, store, restart } = auditFixture(t);
  store.setEntropyAnchor(base);
  store.upsertAuditFinding({ id: 'pending', status: 'OPEN' });
  const db = new DatabaseSync(store.dbPath, { readOnly: true });
  t.after(() => db.close());
  const bytes = () => db.prepare("SELECT SUM(length(value)) AS size FROM meta WHERE key IN ('wave_entropy_history','entropy_anchor','audit_findings')").get().size;
  store.tx(() => {
    for (let i = 0; i < 20000; i++) {
      const id = String(i).padStart(5, '0');
      store.recordWaveEntropy({ headSha: id, netSrcTokens: 1, netTestTokens: 0 });
      store.upsertAuditFinding({ id, claimId: 'claim-' + id });
      store.settleAuditFinding(id, { verifiedSha: id });
    }
  });
  const warm = bytes();
  assert.ok(warm < 16000, 'bounded journal bytes: ' + warm);
  for (let i = 0; i < 7; i++) store.recordWaveEntropy({ headSha: 'quiet', netSrcTokens: 0 });
  store.recordWaveEntropy({ headSha: 'small', netSrcTokens: -1 });
  const live = restart();
  assert.equal(live.getWaveEntropyHistory().length, 32);
  assert.equal(live.getEntropyAnchor().sha, base);
  assert.equal(evaluateEntropyDue({ store: live }).growthSinceAnchor, 19999);
  assert.deepEqual(live.listAuditFindings({ status: 'OPEN' }).map(row => row.id), ['pending']);
  assert.throws(() => live.setEntropyAnchor('small', { growthSinceAnchor: 0 }), /owner_directive/);
  assert.throws(() => live.setEntropyAnchor('small', { decisionId: 'fake' }), /owner_directive/);
  live.recordWaveEntropy({ headSha: 'paid', netSrcTokens: -19999 });
  assert.equal(live.getEntropyAnchor().sha, 'paid');
  assert.equal(evaluateEntropyDue({ store: live }).due, true);
  live.upsertAuditFinding({ id: 'pending', claimId: 'cut' });
  live.settleAuditFinding('pending', { claimId: 'cut', verifiedSha: 'paid' });
  assert.equal(evaluateEntropyDue({ store: live }).due, false);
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
  assert.equal(evaluateEntropyDue({ store: live }).due, false);
  assert.ok(bytes() <= warm + 200);
});


// ---------------------------------------------------------------- probe rent, historical replay & 4Q cleanliness
function lifecycleFixture(t) {
  const r = repo();
  const root = path.join(ROOT, `lc-${serial}`);
  const store = openStore(path.join(root, 'state'));
  t.after(() => store.close());
  return { root, repoDir: r.dir, store, git: r.git, write: r.put, commit: r.commit };
}

test('rent streaks spare live obligations, unique kills, catches and soak probes, then a late red reactivates atomically', t => {
  const { store } = lifecycleFixture(t);
  assert.equal(store.getProbeRent('idle'), null);
  for (const id of ['idle', 'bound', 'unique', 'catch', 'soak', 'young']) {
    store.putProbe({ id, command: 'true', tier: id === 'soak' ? 'soak' : undefined });
    store.recordProbeRent({ probeId: id, durationMs: 3.6, caught: id === 'catch', uniqueKills: id === 'unique' ? 1 : 0 });
    for (let i = 0; i < (id === 'young' ? 4 : 5); i++) {
      store.recordProbeRent({ probeId: id, promotedGreen: true });
    }
  }
  store.putDecision({ id: 'keep', text: 'Preserve bound', probeIds: ['bound'] });
  store.putDecision({ id: 'old', text: 'Old obligation', status: 'superseded', probeIds: ['idle'] });
  assert.equal(store.listProbeRents().length, 6);
  assert.equal(store.getProbeRent('unique').unique_kills, 1);
  assert.equal(store.getProbeRent('idle').consecutive_green_promotes, 5);
  assert.deepEqual(store.demoteZeroRentProbes({ dryRun: true }), { candidates: ['idle'], demotedProbeIds: [] });
  assert.equal(store.getProbe('idle').tier, 'active');
  assert.equal(store.putProbe({ id: 'soak', command: 'true', tier: null }).tier, 'soak');
  assert.deepEqual(store.demoteZeroRentProbes(), { candidates: ['idle'], demotedProbeIds: ['idle'] });
  assert.equal(store.getProbe('idle').tier, 'demoted');
  assert.equal(store.putProbe({ id: 'idle', command: 'true' }).tier, 'demoted');
  assert.deepEqual(store.demoteZeroRentProbes().demotedProbeIds, []);
  assert.equal(fs.readFileSync(store.eventsPath, 'utf8').match(/probe\.demoted/g).length, 1);
  const lateRed = () => store.recordProbeRent({ probeId: 'idle', durationMs: 5.2, caught: true });
  assert.throws(() => store.tx(() => { lateRed(); throw new Error('rollback'); }), /rollback/);
  assert.equal(store.getProbe('idle').tier, 'demoted');
  assert.equal(store.getProbeRent('idle').catches, 0);
  lateRed();
  const rent = store.getProbeRent('idle');
  assert.equal(store.getProbe('idle').tier, 'active');
  assert.deepEqual([rent.runs, rent.total_ms, rent.catches, rent.consecutive_green_promotes], [2, 9, 1, 0]);
  assert.ok(rent.last_red_at && rent.updated_at);
});

const good = 'export const left = true;\nexport const right = false;\n';
const mergedTest = "import { left, right } from '../src/flags.mjs';\nif (!left || right) process.exit(1);\n";
const mergedProbe = { id: 'merged', command: 'node test/merged.mjs' };

test('consolidation compares the same mutant IDs even after deleting both original scripts', async t => {
  const { repoDir, commit, write } = lifecycleFixture(t);
  const baseSha = commit({ 'src/flags.mjs': good, 'test/a.mjs': mergedTest, 'test/b.mjs': mergedTest });
  const commitSha = commit({ 'test/a.mjs': null, 'test/b.mjs': null, 'test/merged.mjs': mergedTest });
  write({ 'src/flags.mjs': 'dirty checkout' });
  const opts = { repoDir, baseSha, commitSha, beforeProbes: ['a', 'b'].map(id => ({ id, command: 'node test/' + id + '.mjs' })) };
  const result = await verifyConsolidationDominance({ ...opts, afterProbes: [mergedProbe] });
  assert.ok(result.ok && result.dominated);
  assert.equal(result.totalMutants, 2);
  assert.equal(result.beforeKills.length, 2);
  assert.deepEqual(result.beforeKills, result.afterKills);
  assert.deepEqual(result.zeroRentProbeIds, []);
  const weak = await verifyConsolidationDominance({
    ...opts, afterProbes: [{ id: 'left', command: 'grep -q "left = true" src/flags.mjs' }],
  });
  assert.ok(!weak.ok && !weak.dominated);
  assert.equal(weak.lostKills.length, 1);
  assert.ok(!weak.afterKills.includes(weak.lostKills[0]));
  assert.deepEqual(weak.gainedKills, []);
});

test('test-only consolidation refuses hidden product and configuration edits', async t => {
  const { repoDir, commit } = lifecycleFixture(t);
  const baseSha = commit({ 'src/flags.mjs': good });
  commit({ 'src/flags.mjs': good + '// edit', 'package.json': '{}', 'test/merged.mjs': mergedTest });
  const result = await verifyConsolidationDominance({ repoDir, baseSha });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'source-modified-in-test-consolidation');
  assert.deepEqual(result.modifiedSourceFiles, ['package.json', 'src/flags.mjs']);
  assert.deepEqual(result.beforeKills, []);
  assert.equal((await verifyConsolidationDominance({ repoDir, baseSha, allowSourceEdits: true, maxMutants: 0 })).ok, true);
});

test('replay distinguishes caught, missed and expired witnesses with the consolidated test on old trees', async t => {
  const { repoDir, commit } = lifecycleFixture(t);
  const badSha = commit({ 'src/flags.mjs': good.replace('true', 'false') });
  const fixedParentSha = commit({ 'src/flags.mjs': good });
  commit({ 'test/merged.mjs': mergedTest });
  const result = await verifyConsolidationDominance({
    repoDir, maxMutants: 0, afterProbes: [mergedProbe],
    historicalWitnesses: [
      { id: 'regression', fixedParentSha, badSha },
      { id: 'no-coverage', badSha: fixedParentSha },
      { id: 'obsolete', fixedParentSha: badSha, badSha: fixedParentSha },
    ],
  });
  assert.equal(result.dominated, true);
  assert.equal(result.ok, false);
  assert.deepEqual(result.witnessResults.map(w => w.status), ['caught', 'missed', 'expired']);
});

test('structural scan, 4Q score and proposals are deterministic and never demote on read', t => {
  const { store, repoDir, write } = lifecycleFixture(t);
  assert.equal(measureCleanliness({ repoDir }).cleanlinessScore, 1);
  assert.equal(planConsolidation({ repoDir }).needed, false);
  const block = ['one();', 'two();', 'three();', 'four();', 'five();', 'six();'];
  write({
    'src/a.mjs': ['// shortcut: revisit this', 'export const used = 1;', ...block, 'export const unused = 2;'].join('\n'),
    'src/b.mjs': ['import x from "./a.mjs";', '  one();', '// ignored', '', ...block.slice(1), 'export const kept = 1;'].join('\n'),
    'src/cli.mjs': 'export const cli = 1;\n',
    'src/index.mjs': 'export const index = 1;\n',
    'bin/tool': 'console.log(kept);',
    'test/nested/v35-example.mjs': 'console.log(used); // unused',
    'test/track_foo.mjs': '', 'test/r2-old.js': '', 'test/regular.mjs': '',
    'README.md': '`self-loop gone --flag` and `warp alive`',
    'SKILL.md': '`warp stale`',
  });
  const opts = { store, repoDir, knownCommands: new Set(['alive']) };
  const scan = scanStructuralCleanliness(repoDir, opts);
  assert.deepEqual(scanStructuralCleanliness(repoDir, opts), scan);
  assert.equal(scan.duplicateBlocks.length, 1);
  assert.deepEqual(scan.duplicateBlocks[0].locations, [{ file: 'src/a.mjs', startLine: 3 }, { file: 'src/b.mjs', startLine: 2 }]);
  assert.deepEqual(scan.deadExports, [{ file: 'src/a.mjs', symbol: 'unused' }]);
  assert.equal(scan.waveNamedTestFiles.length, 3);
  assert.deepEqual(scan.monoliths[0], { file: 'src/b.mjs', lines: 10 });
  assert.equal(scan.totalSrcLines, 21);
  assert.equal(scan.top3MonolithShare, 0.9524);
  assert.deepEqual(scan.deadDocCommands, [{ file: 'README.md', command: 'gone' }, { file: 'SKILL.md', command: 'stale' }]);
  store.putDecision({ id: 'goal', text: 'goal', denyWrites: ['src/b.mjs'] });
  store.putDecision({ id: 'unscoped', text: 'unscoped' });
  store.putClaim({ id: 'anchored', goalDecisionIds: ['goal'] });
  store.putClaim({ id: 'contract', contracts: ['surface'] });
  store.putClaim({ id: 'orphan' });
  store.putClaim({ id: 'old', state: 'RETIRED' });
  for (const tier of ['active', 'demoted', 'soak']) store.putProbe({ id: tier, tier, command: 'true' });
  store.recordProbeRent({ probeId: 'active', promotedGreen: true });
  const metrics = measureCleanliness(opts);
  assert.deepEqual(metrics, {
    anchoredClaims: 2, unanchoredClaims: 1, anchoredObligationRatio: 2 / 3, scopedDecisionRatio: 0.5,
    activeStandingProbes: 1, demotedProbes: 1, soakProbes: 1, zeroRentCandidateCount: 0,
    duplicateBlockCount: 1, deadExportCount: 1, waveNamedTestFileCount: 3, top3MonolithShare: 0.9524,
    deadDocCommandCount: 2, cleanlinessScore: 0.4917,
  });
  const plan = planConsolidation({ ...opts, minGreenPromotes: 1 });
  assert.ok(plan.needed);
  assert.equal(plan.cleanliness.zeroRentCandidateCount, 1);
  assert.ok(plan.proposals.some(p => p.kind === 'shortcuts'));
  assert.deepEqual(plan.proposals.find(p => p.kind === 'zero-rent-probes').targets, ['active']);
  assert.equal(store.getProbe('active').tier, 'active');
});

for (const carried of [false, true]) {
  test('scheduler checks the sibling seam before ' + (carried ? 'a fast-forward with pending admissions' : 'admitting a real merge'), async t => {
    const { root, repoDir, store, git, commit, write } = lifecycleFixture(t);
    const base = commit({ 'provider.mjs': 'export const value = 1;\n' });
    write({ 'provider.mjs': 'export const dirty = true;\n' });
    for (const [id, command] of [['consumer', 'node consumer.mjs'], ['provider', 'grep -q "value = 2" provider.mjs']]) {
      const probe = store.putProbe({ id: 'p-' + id, command });
      store.putClaim({ id, scope: [id + '.mjs'], requiredProbeIds: [probe.id], risk: 0.1 });
    }
    const packs = [];
    const pairs = [];
    const observations = [];
    const runner = createAgentRunner({
      scriptedBuilder({ claim, wtDir }) {
        fs.writeFileSync(path.join(wtDir, claim.scope[0]), claim.id === 'consumer'
          ? "import { value } from './provider.mjs';\nif (value !== 1) process.exit(1);\n"
          : 'export const value = 2;\n');
      },
    });
    const workPool = createWorktreePool(repoDir, path.join(root, 'worktrees'));
    const hooks = {
      compileSeamMap(graph, focalFiles) {
        return { seams: [], lines: [focalFiles[0], ...graph.nodes.get('provider.mjs').exports] };
      },
      compileContextPack({ claim, options, baseSha }) {
        packs.push({ id: claim.id, options, baseSha });
        return { text: 'fixture' };
      },
      detectCrossChangeSeams(...args) {
        pairs.push(args);
        return { hasCrossSeam: true, seams: [{ symbol: 'value', direction: 'A->B', providerFile: 'provider.mjs', consumerFile: 'consumer.mjs' }] };
      },
      async evaluateClaimProbes(args) {
        const result = await evaluateClaimProbes(args);
        observations.push({ id: args.claim.id, sha: args.commitSha, passed: result.passed });
        return result;
      },
      // Keep the journal pending across ticks. A promotion cannot mask an unsafe admission.
      advanceVerifiedTrain: async () => ({}),
    };
    const tick = () => runKernelTick({
      repoDir, store, runner, workPool, hooks, config: { maxConcurrency: carried ? 1 : 2, packOptions: { decisionPage: 1 } },
    });
    const first = await tick();
    assert.deepEqual(first.proven, ['consumer']);
    const result = carried ? await tick() : first;
    assert.equal(result.errors, undefined);
    assert.deepEqual(result.rebaseRetried, ['provider']);
    assert.equal(store.getClaim('provider').state, 'ARMED');
    assert.equal(store.getClaim('provider').repairBudgetRemaining, 1);
    const a = store.listChangesForClaim('provider')[0].headCommit;
    const b = store.listChangesForClaim('consumer')[0].headCommit;
    assert.deepEqual(pairs, [[repoDir, base, a, b]]);
    assert.deepEqual(packs.find(p => p.id === 'provider'), {
      id: 'provider', baseSha: carried ? b : base, options: { decisionPage: 1, seamLines: ['provider.mjs', 'value'] },
    });
    const trial = observations.at(-1);
    assert.equal(trial.id, 'consumer');
    assert.equal(trial.passed, false);
    assert.equal(trial.sha === a, carried);
    assert.match(git('show', trial.sha + ':consumer.mjs'), /value !== 1/);
    assert.match(git('show', trial.sha + ':provider.mjs'), /value = 2/);
    assert.equal(store.getFrontier().candidateHead, b);
    assert.deepEqual(store.listAdmissions().map(row => row.claimId), ['consumer']);
  });
}

test('admitToCandidateTrain always enforces kernel entropy gate, and evaluateEntropyDue trips hard breaker', async t => {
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

  const calm = evaluateEntropyDue({ history: [{ netSrcTokens: 15999 }] });
  assert.equal(calm.hardLimit, 16000);
  assert.equal(calm.breaker, false);
  const tripped = evaluateEntropyDue({ history: [{ netSrcTokens: 16000 }] });
  assert.equal(tripped.breaker, true);
  const hot = { dualTrackFiles: ['src/hot.mjs'] };
  const hotTripped = evaluateEntropyDue({ history: [hot, hot, { ...hot, netSrcTokens: 8000 }] });
  assert.equal(hotTripped.hardLimit, 8000);
  assert.equal(hotTripped.breaker, true);
});

test('v5.2.2 feedback · Rust raw strings do not leak prose identifiers and cross-language string-literal env consumers prevent false zombie-declaration', () => {
  const r = repo({
    'crates/edge/src/ask.rs': [
      'pub fn prompt() -> &\'static str {',
      '  r#"',
      '    Check "account" access and workspace_quota before answering.',
      '  "#',
      '}',
      'pub fn check_token() -> Option<String> { std::env::var("ORGFLOW_CONTROL_TOKEN").ok() }',
    ].join('\n') + '\n',
    'packages/launcher/src/read.mjs': 'export const readLegacy = () => process.env.ORGFLOW_CONTROL_TOKEN;\n',
    'packages/launcher/src/spawn.mjs': 'export const buildEnv = (val) => ({ ORGFLOW_CONTROL_TOKEN: val });\n',
    'contracts/schemas/account.schema.json': '{\n  "properties": {\n    "account": { "type": "string" },\n    "workspace_quota": { "type": "number" }\n  }\n}\n',
  });

  // 1. FB-2db48d5c26 + FB-caca0ae5d8: delete multi-line Rust raw string containing "account" & "workspace_quota",
  // and delete JS `process.env.ORGFLOW_CONTROL_TOKEN` reader while keeping `{ ORGFLOW_CONTROL_TOKEN: val }` consumed by Rust `env::var("ORGFLOW_CONTROL_TOKEN")`.
  const cleanHead = r.commit({
    'crates/edge/src/ask.rs': 'pub fn check_token() -> Option<String> { std::env::var("ORGFLOW_CONTROL_TOKEN").ok() }\n',
    'packages/launcher/src/read.mjs': 'export const readLegacy = () => null;\n',
  });
  const cleanGate = evaluateEntropyGate(r.dir, { baseSha: r.base, headSha: cleanHead, claim: { id: 'CLEAN-RUST-ENV' } });
  assert.equal(cleanGate.ok, true, JSON.stringify(cleanGate.violations));

  // 2. Negative control ("able to fail"): once Rust ALSO drops `env::var("ORGFLOW_CONTROL_TOKEN")` while JS still declares `{ ORGFLOW_CONTROL_TOKEN: val }`, zombie-declaration fires.
  const zombieHead = r.commit({
    'crates/edge/src/ask.rs': 'pub fn check_token() -> Option<String> { None }\n',
  });
  const zombieGate = evaluateEntropyGate(r.dir, { baseSha: r.base, headSha: zombieHead, claim: { id: 'REAL-ZOMBIE-ENV' } });
  assert.equal(zombieGate.ok, false);
  assert.deepEqual(zombieGate.violations.map((v) => [v.rule, v.symbols]), [['zombie-declaration', ['ORGFLOW_CONTROL_TOKEN']]]);
});

test('v5.2.3 feedback · verifyConsolidationDominance skips reads-disjoint probes, honors probe timeoutMs without 15s clamp, and keeps readsUnsound probes fail-closed', async (t) => {
  const { repoDir, commit } = lifecycleFixture(t);
  const baseSha = commit({ 'src/flags.mjs': good, 'test/a.mjs': mergedTest, 'test/b.mjs': mergedTest });
  const commitSha = commit({ 'test/a.mjs': null, 'test/b.mjs': null, 'test/merged.mjs': mergedTest });
  const sideLog = path.join(ROOT, `v523-disjoint-${++serial}.log`);
  const unsoundLog = path.join(ROOT, `v523-unsound-${serial}.log`);
  t.after(() => { fs.rmSync(sideLog, { force: true }); fs.rmSync(unsoundLog, { force: true }); });

  const slowInScope = {
    id: 'p-slow-in-scope',
    command: `node -e "setTimeout(async()=>{const m=await import('./src/flags.mjs'); if(!m.left||m.right) process.exit(1);}, 180)"`,
    reads: ['src/flags.mjs'],
    timeoutMs: 45_000,
  };
  const disjointUnrelated = {
    id: 'p-disjoint-unrelated',
    command: `${process.execPath} -e 'require("node:fs").appendFileSync(process.argv[1], "ran\\n"); process.exit(1)' ${JSON.stringify(sideLog)}`,
    reads: ['crates/unrelated/src'],
    timeoutMs: 60_000,
  };
  const unsoundMustRun = {
    id: 'p-unsound-must-run',
    command: `${process.execPath} -e 'require("node:fs").appendFileSync(process.argv[1], "ran\\n"); process.exit(0)' ${JSON.stringify(unsoundLog)}`,
    reads: ['crates/unrelated/src'],
    readsUnsound: true,
  };

  // Real shell execution: skips valid reads-disjoint probes and keeps readsUnsound probes fail-closed.
  const ok = await verifyConsolidationDominance({
    repoDir, baseSha, commitSha,
    beforeProbes: [slowInScope, disjointUnrelated, unsoundMustRun],
    afterProbes: [mergedProbe, disjointUnrelated, unsoundMustRun],
  });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.beforeKills.length, 2);
  assert.equal(fs.existsSync(sideLog), false, 'valid reads-disjoint probe must not execute during consolidation dominance');
  assert.equal(fs.existsSync(unsoundLog), true, 'readsUnsound probe must remain fail-closed and execute');

  // Verify default timeoutMs=null preserves probe timeoutMs > 15s (and 30s fallback) without 15s clamp.
  const seenBaselineTimeouts = new Map();
  await verifyConsolidationDominance({
    repoDir, baseSha, commitSha, maxMutants: 0,
    beforeProbes: [slowInScope, { id: 'p-default-timeout', command: 'true', reads: ['src/flags.mjs'] }],
    afterProbes: [mergedProbe],
    runProbeCmdFn: async ({ probe, mutant, timeoutMs }) => {
      if (!mutant) seenBaselineTimeouts.set(probe.id, timeoutMs);
      return { exitCode: 0 };
    },
  });
  assert.equal(seenBaselineTimeouts.get('p-slow-in-scope'), 45_000, 'probe timeoutMs > 15s must not be clamped to 15s');
  assert.equal(seenBaselineTimeouts.get('p-default-timeout'), 30_000, 'omitted probe timeoutMs defaults to 30s');

  // Own probe timeoutMs and explicit caller timeoutMs cap are both enforced in real execution.
  const ownCap = await verifyConsolidationDominance({
    repoDir, baseSha, commitSha,
    beforeProbes: [{ ...slowInScope, timeoutMs: 50 }],
    afterProbes: [mergedProbe],
  });
  assert.deepEqual(ownCap.beforeKills, [], 'probe own timeoutMs is enforced when caller omits timeoutMs');

  const capped = await verifyConsolidationDominance({
    repoDir, baseSha, commitSha,
    beforeProbes: [slowInScope],
    afterProbes: [mergedProbe],
    timeoutMs: 50,
  });
  assert.deepEqual(capped.beforeKills, [], 'explicit timeoutMs cap still clamps slow baseline probe');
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
