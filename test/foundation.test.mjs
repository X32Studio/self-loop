import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  ISOLATED_CLAIM_STATES,
  KERNEL_MINT,
  SETTLED_CLAIM_STATES,
  TERMINAL_OR_ISOLATED_STATES,
  computeEvidenceKey,
  isIndependentVendor,
  isTestFilePath,
  LEX_KINDS,
  lexCode,
  normalizeClaim,
  normalizeReceipt,
  normalizeChallenge,
  normalizeVendor,
  scopeCovers,
} from '../src/schema.mjs';
import { createTempGitRepoFixture } from './helpers/repo-fixture.mjs';
import { scratch } from './helpers/store-fixture.mjs';
import { analyzeDomainArchitecture, checkLayerViolations, lex as graphLex, scanCommitGraph, scanModuleGraph } from '../src/graph.mjs';
import { evaluateEntropyGate, scanContextHygiene } from '../src/debt.mjs';

test('repository fixture starts clean and keeps the baseline pinned across commits', t => {
  const { git, baseSha, commit } = createTempGitRepoFixture(t);
  assert.equal(git('rev-parse', 'main'), baseSha);
  assert.equal(git('ls-files'), '');
  const tip = commit('add source', { 'src/value': 'one' });
  assert.equal(git('rev-parse', 'HEAD^'), baseSha);
  assert.equal(git('show', tip + ':src/value'), 'one');
  assert.equal(git('status', '--porcelain'), '');
});

test('Layer 0 hard invariants: kernel-only receipt minting, zero-veto schema, monotonic repair budget, owner decision protection, leases & CAS', (t) => {
  const store = scratch(t).open();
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

  // 5. Frontier CAS
  store.setCandidateHead('commit-a', null);
  assert.throws(() => store.setCandidateHead('commit-b', 'wrong-expected'), /CAS mismatch/);
  store.setCandidateHead('commit-b', 'commit-a');
  assert.equal(store.getFrontier().candidateHead, 'commit-b');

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
});

test('graph · tsconfig paths and baseUrl resolve aliases on disk and at a commit; dangling relative and alias specifiers are recorded', t => {
  const { repoDir, baseSha } = createTempGitRepoFixture(t, {
    'tsconfig.json': '{\n  // aliases\n  "compilerOptions": { /* root */ "baseUrl": ".", "paths": { "@/*": ["src/*"], "#url": ["src/lib/http://x.ts"], }, },\n}\n',
    'src/app.ts': "import { a } from '@/lib/a';\nimport 'lib/b';\nimport '@/missing';\nimport './gone.js';\nimport 'react';\n",
    'src/lib/a.ts': 'export const a = 1;\n',
    'lib/b.ts': 'export const b = 2;\n',
  });
  for (const graph of [scanModuleGraph(repoDir), scanCommitGraph(repoDir, baseSha)]) {
    assert.deepEqual(graph.nodes.get('src/app.ts').imports, ['lib/b.ts', 'src/lib/a.ts']);
    assert.deepEqual(graph.unresolvedSpecifiers, [{ file: 'src/app.ts', spec: '@/missing' }, { file: 'src/app.ts', spec: './gone.js' }]);
    assert.deepEqual(graph.reverse.get('src/lib/a.ts'), ['src/app.ts']);
  }
});

test('graph · directory layer rules allow imports inside a layer, exact-file and kernel layers stay strict, no rules is vacuous', t => {
  const { repoDir } = createTempGitRepoFixture(t, {
    'app/a.mjs': "import './b.mjs'; import '../core/c.mjs';",
    'app/b.mjs': '',
    'core/c.mjs': "import './d.mjs';",
    'core/d.mjs': "import '../app/b.mjs';",
  });
  const graph = scanModuleGraph(repoDir);
  const dirs = checkLayerViolations(graph, { 'core/': 0, app: 1 });
  assert.deepEqual(dirs.violations.map(({ from, to }) => [from, to]), [['core/d.mjs', 'app/b.mjs']]);
  assert.equal(dirs.vacuous, false);
  assert.deepEqual(checkLayerViolations(graph, { 'app/a.mjs': 1, 'app/b.mjs': 1 }).violations.map(v => v.to), ['app/b.mjs']);
  const none = checkLayerViolations(graph);
  assert.equal(none.ok, true);
  assert.equal(none.vacuous, true);
});

test('graph · domain architecture counts deep imports past an entry, unowned files, homonyms and unresolved specifiers', t => {
  const domains = {
    domains: {
      billing: { home: 'src/billing/', entry: 'index.ts' },
      users: { home: 'src/users/', owns: ['src/shared/user-format.ts'], entry: ['src/users/api.ts'] },
    },
    adapters: ['protocol/'],
  };
  const { repoDir, commit } = createTempGitRepoFixture(t, {
    'src/billing/index.ts': "export * from './invoice';\n",
    'src/billing/invoice.ts': "import { fmt } from '../shared/user-format';\nexport const invoice = fmt;\n",
    'src/users/api.ts': "import { invoice } from '../billing/index';\nexport const api = invoice;\n",
    'src/users/format.ts': "import { invoice } from '../billing/invoice';\nexport const f = invoice;\n",
    'src/shared/user-format.ts': 'export const fmt = 1;\n',
    'src/shared/format.ts': "import './nowhere';\nexport const g = 1;\n",
    'protocol/http.ts': "import { api } from '../src/users/api';\nimport { f } from '../src/users/format';\n",
    'test/users.test.ts': "import { f } from '../src/users/format';\n",
  });
  const unconfigured = analyzeDomainArchitecture(repoDir);
  assert.deepEqual({ ...unconfigured, deepImportEdges: unconfigured.deepImportEdges.length },
    { configured: false, deepImports: 0, deepImportEdges: 0, unownedFiles: 0, homonyms: 1, unresolvedSpecifiers: 1 });
  const sha = commit('domains', { 'domains.json': JSON.stringify(domains) });
  for (const report of [analyzeDomainArchitecture(repoDir), analyzeDomainArchitecture(repoDir, { commitSha: sha }), analyzeDomainArchitecture(repoDir, { domainsConfig: domains })]) {
    assert.equal(report.configured, true);
    assert.deepEqual(report.deepImportEdges, [
      { from: 'protocol/http.ts', to: 'src/users/format.ts', domain: 'users' },
      { from: 'src/billing/invoice.ts', to: 'src/shared/user-format.ts', domain: 'users' },
      { from: 'src/users/format.ts', to: 'src/billing/invoice.ts', domain: 'billing' },
    ]);
    assert.equal(report.deepImports, 3);
    assert.equal(report.unownedFiles, 1, 'src/shared/format.ts belongs to no domain; protocol/ is an adapter');
    assert.equal(report.homonyms, 1);
    assert.equal(report.unresolvedSpecifiers, 1);
  }
});

test('hygiene · dead paths, legacy scripts, dangling links and imports, contradictory rules and shadow briefs; a clean set is ok', t => {
  const { repoDir, write } = createTempGitRepoFixture(t, {
    'AGENTS.md': '# Agents\nSee [[notes]] and @docs/rules.md.\n',
    'notes.md': 'n\n', 'docs/rules.md': 'r\n',
  });
  assert.deepEqual(scanContextHygiene(repoDir), { ok: true, issues: [], scannedFiles: ['AGENTS.md'] });
  write('CLAUDE.md', [
    'Run /home/nobody-here/bin/tool.sh first, then call.mjs and .warp-loop.',
    'Read [[missing-page]] and @docs/gone.md.',
    'Keep every file < 500 lines. Do not commit.',
  ].join('\n'));
  write('skills/x/SKILL.md', 'No <500L file-size gates. You must run git commit when done.\n');
  write('.warp/BRIEF-old.md', 'old brief\n');
  write('extra.txt', 'self-loop-release\n');
  const report = scanContextHygiene(repoDir, { extraFiles: ['extra.txt'] });
  assert.equal(report.ok, false);
  assert.deepEqual(report.scannedFiles, ['.warp/BRIEF-old.md', 'AGENTS.md', 'CLAUDE.md', 'extra.txt', 'skills/x/SKILL.md']);
  assert.deepEqual(report.issues.map(i => [i.kind, i.file, i.line]), [
    ['shadow-brief', '.warp/BRIEF-old.md', 1],
    ['dead-path', 'CLAUDE.md', 1],
    ['legacy-script', 'CLAUDE.md', 1],
    ['legacy-script', 'CLAUDE.md', 1],
    ['dangling-link', 'CLAUDE.md', 2],
    ['dangling-import', 'CLAUDE.md', 2],
    ['conflicting-rules', 'CLAUDE.md', 3],
    ['legacy-script', 'extra.txt', 1],
    ['conflicting-rules', 'skills/x/SKILL.md', 1],
  ]);
  assert.deepEqual(scanContextHygiene(repoDir, { extraFiles: ['extra.txt'] }), report, 'deterministic');
  write('AGENTS.md', 'Builder worktree rule: builders commit in their worktree; follow this pack.\n');
  assert.equal(scanContextHygiene(repoDir).issues.some(i => /do not commit/.test(i.detail)), false, 'a builder override settles the commit rule');

  // Standalone dogmatic <500 lines / 不超过 500 行 cap in AGENTS.md / CLAUDE.md conflicts with D-NO-500L even without SKILL.md.
  const solo = createTempGitRepoFixture(t, { 'AGENTS.md': '单文件不超过 500 行。\n' });
  const soloReport = scanContextHygiene(solo.repoDir);
  assert.equal(soloReport.ok, false);
  assert.deepEqual(soloReport.issues.map(i => [i.kind, i.file, i.line]), [['conflicting-rules', 'AGENTS.md', 1]]);

  // D-NO-500L: normalizeClaim has no maxFileLines and evaluateEntropyGate never emits line-ratchet-exceeded.
  assert.equal('maxFileLines' in normalizeClaim({ id: 'C-NO-CAP', maxFileLines: 5 }), false);
  const noCapRepo = createTempGitRepoFixture(t, { 'src/a.mjs': 'export const a = 1;\n' });
  const big = noCapRepo.commit('grow', { 'src/a.mjs': Array.from({ length: 12 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n' });
  assert.equal(evaluateEntropyGate(noCapRepo.repoDir, { baseSha: noCapRepo.baseSha, headSha: big }).ok, true);
});

test('graph · Cargo workspace manifest DAG, cross-crate & brace-group Rust use, allowDeps and manifest cycles', async t => {
  const domains = {
    domains: {
      spi: { home: 'crates/spi/', entry: ['src/lib.rs'], allowDeps: [] },
      kernel: { home: 'crates/kernel/', entry: ['src/lib.rs'], allowDeps: ['spi'] },
      mail: { home: 'crates/mail/', entry: ['src/lib.rs'], allowDeps: ['spi'] },
      router: { home: 'crates/router/', entry: ['src/lib.rs'], allowDeps: ['spi', 'kernel'] },
    },
  };
  const { repoDir, baseSha, commit } = createTempGitRepoFixture(t, {
    'Cargo.toml': '[workspace]\nmembers = [\n  "crates/*",\n]\n[workspace.dependencies]\nacme-spi = { path = "crates/spi" }\n',
    'domains.json': JSON.stringify(domains),
    'crates/spi/Cargo.toml': '[package]\nname = "acme-spi"\nversion = "0.1.0"\n',
    'crates/spi/src/lib.rs': 'pub mod alpha;\npub mod sub;\npub mod secret;\nuse crate::{alpha, sub::{self, beta}};\nmod inline { pub fn x() {} }\n',
    'crates/spi/src/alpha.rs': 'pub struct A;\n',
    'crates/spi/src/sub/mod.rs': 'pub mod beta;\n',
    'crates/spi/src/sub/beta.rs': 'pub struct B;\n',
    'crates/spi/src/secret.rs': 'pub fn hidden() {}\n',
    'crates/kernel/Cargo.toml': '[package]\nname = "acme-kernel"\nversion = "0.1.0"\n[dependencies]\nspi = { package = "acme-spi", workspace = true }\n[dev-dependencies]\nacme-mail = { path = "../mail" }\n',
    'crates/kernel/src/lib.rs': 'use spi::alpha::A;\npub fn boot() {}\n',
    'crates/mail/Cargo.toml': '[package]\nname = "acme-mail"\nversion = "0.1.0"\n[dependencies.acme-spi]\npath = "../spi"\n',
    'crates/mail/src/lib.rs': 'use acme_spi::secret::hidden;\npub fn send() {}\n',
    'crates/router/Cargo.toml': '[package]\nname = "acme-router"\nversion = "0.1.0"\n[dependencies]\nacme-spi = { workspace = true }\nacme-mail = { path = "../mail" }\n',
    'crates/router/src/lib.rs': 'pub fn route() {}\n',
  });

  // Both working tree and commit graph resolve brace-group and renamed cross-crate Rust imports.
  for (const graph of [scanModuleGraph(repoDir), scanCommitGraph(repoDir, baseSha)]) {
    assert.deepEqual(
      graph.nodes.get('crates/spi/src/lib.rs').imports,
      ['crates/spi/src/alpha.rs', 'crates/spi/src/secret.rs', 'crates/spi/src/sub/beta.rs', 'crates/spi/src/sub/mod.rs'],
    );
    assert.deepEqual(
      graph.nodes.get('crates/kernel/src/lib.rs').imports,
      ['crates/spi/src/alpha.rs', 'crates/spi/src/lib.rs'],
    );
    // Layer rules catch manifest-only violation (router -> mail has no `use` statement!) while ignoring dev-dependencies.
    const layers = checkLayerViolations(graph, {
      'crates/spi': 0, 'crates/kernel': 1, 'crates/router': 1, 'crates/mail': 2,
    });
    assert.deepEqual(
      layers.violations.filter(v => v.kind === 'manifest-layer-violation').map(v => [v.from, v.to]),
      [['crates/router/Cargo.toml', 'crates/mail/Cargo.toml']],
    );
    const arch = analyzeDomainArchitecture(repoDir, { graph, domainsConfig: domains });
    assert.deepEqual(arch.forbiddenDepEdges, [
      { from: 'crates/router/Cargo.toml', to: 'crates/mail/Cargo.toml', fromDomain: 'router', toDomain: 'mail', kind: 'manifest' },
    ]);
    assert.ok(arch.deepImportEdges.some(e => e.from === 'crates/mail/src/lib.rs' && e.to === 'crates/spi/src/secret.rs'));
  }

  // Subset commit scan still loads Cargo.toml workspace metadata.
  const subset = scanCommitGraph(repoDir, baseSha, { files: ['crates/mail/src/lib.rs'] });
  assert.deepEqual(subset.nodes.get('crates/mail/src/lib.rs').imports, ['crates/spi/src/lib.rs', 'crates/spi/src/secret.rs']);

  // Manifest cycle in Cargo.toml is flagged even via CLI `self-loop check`.
  const cycleSha = commit('cycle', {
    'crates/spi/Cargo.toml': '[package]\nname = "acme-spi"\nversion = "0.1.0"\n[dependencies]\nacme-kernel = { path = "../kernel" }\n',
  });
  const { spawnSync } = await import('node:child_process');
  const cliPath = path.resolve(import.meta.dirname, '../src/cli.mjs');
  const res = spawnSync(process.execPath, [cliPath, 'check', '--repo', repoDir, '--commit', cycleSha, '--json'], { encoding: 'utf8' });
  assert.equal(res.status, 1);
  const payload = JSON.parse(res.stdout);
  assert.ok(payload.findings.some(f => f.kind === 'domain-dep-violation' && f.from === 'crates/router/Cargo.toml' && f.to === 'crates/mail/Cargo.toml'));
  assert.ok(payload.findings.some(f => f.kind === 'domain-dep-violation' && f.from === 'crates/spi/Cargo.toml' && f.to === 'crates/kernel/Cargo.toml'));
  assert.ok(payload.findings.some(f => f.kind === 'manifest-cycle'));
});

test('single path truth recognizes Rust test files without false positives, and normalizeChallenge strips unknown pillars', () => {
  for (const p of ['tests.rs', 'crates/core/src/tests.rs', 'foo_test.rs', 'crates/core/src/foo_tests.rs']) {
    assert.equal(isTestFilePath(p), true, p);
  }
  for (const p of ['src/contests.rs', 'src/attests.rs', 'src/latest.rs']) {
    assert.equal(isTestFilePath(p), false, p);
  }
  const ok = normalizeChallenge({ id: 'ch-ok', claimId: 'C-1', pillar: 'dual-truth', evidence: 'src/a.mjs:3 duplicate regex', blocker: true, verdict: 'BLOCK' });
  assert.equal(ok.pillar, 'dual-truth');
  assert.equal(ok.evidence, 'src/a.mjs:3 duplicate regex');
  assert.equal('blocker' in ok, false);
  assert.equal('verdict' in ok, false);
  const bad = normalizeChallenge({ id: 'ch-bad', claimId: 'C-1', pillar: 'style-nitpick' });
  assert.equal('pillar' in bad, false);
  // Single vendor predicate and claim-state classifications.
  assert.equal(normalizeVendor('  OpenAI '), 'openai');
  assert.equal(normalizeVendor(null), '');
  assert.equal(isIndependentVendor('  Beta ', ' alpha '), true);
  assert.equal(isIndependentVendor(' Beta ', 'beta'), false);
  assert.equal(isIndependentVendor(' Unknown ', 'alpha'), false);
  assert.equal(isIndependentVendor('   ', 'alpha'), false);
  assert.equal(isIndependentVendor('beta', 'unknown'), true);
  assert.deepEqual([...ISOLATED_CLAIM_STATES].sort(), ['QUARANTINE', 'RETIRED']);
  assert.deepEqual([...SETTLED_CLAIM_STATES].sort(), ['LANDED', 'MOOT', 'QUARANTINE', 'RETIRED']);
  assert.deepEqual([...TERMINAL_OR_ISOLATED_STATES].sort(), ['CONTESTED', 'LANDED', 'MOOT', 'QUARANTINE', 'RETIRED']);
});

test('v6.0.0: single-lexer lexCode & graph.lex parity (comments, strings, templates, regexes, Rust nested comments) and scopeCovers ?-glob', () => {
  const jsSample = [
    '// line comment with secret',
    '/* block comment with fake() */',
    'const s = "string with // not comment";',
    'const t = `tmpl ${inner(1 + 2)} literal`;',
    'const r = /foo\\/bar/gi;',
    'export function ok() { return s.length + r.source.length; }',
  ].join('\n');
  const raw = lexCode(jsSample, '.mjs');
  const codeToks = raw.toks.filter((_, i) => raw.kinds[i] !== LEX_KINDS.S && raw.kinds[i] !== LEX_KINDS.R);
  for (const hidden of ['secret', 'fake', 'string with', 'foo']) assert.equal(codeToks.some((t) => t.includes(hidden)), false, hidden);
  assert.equal(codeToks.includes('inner'), false, 'lexCode keeps entire template literal as S without expandTemplates');
  assert.ok(codeToks.includes('export') && codeToks.includes('ok'));
  assert.equal(raw.regexes, 1);
  assert.equal(raw.lines.at(-1), jsSample.split('\n').length, 'line numbers preserved');
  const gLex = graphLex(jsSample, '.mjs');
  const sLex = lexCode(jsSample, '.mjs', { splitOps: true, expandTemplates: true });
  assert.deepEqual(gLex.tokens, sLex.toks);
  assert.deepEqual(gLex.offsets, sLex.starts);
  assert.ok(gLex.tokens.includes('inner'), 'template interpolation expanded by canonical lexer');
  assert.equal(gLex.tokens.includes('secret'), false);
  assert.equal(gLex.tokens.includes('fake'), false);

  const rsSample = '/* outer /* nested fake_fn */ still comment */ pub fn real_fn() -> i32 { 1 }';
  const rsGraph = graphLex(rsSample, '.rs');
  assert.equal(rsGraph.tokens.includes('fake_fn'), false);
  assert.equal(rsGraph.tokens.includes('still'), false);
  assert.ok(rsGraph.tokens.includes('pub') && rsGraph.tokens.includes('real_fn'));
  // Note: nested block comments also honor Rust mode in lexCode directly.
  assert.deepEqual(rsGraph.tokens, lexCode(rsSample, '.rs', { splitOps: true, expandTemplates: true }).toks);

  // scopeCovers ?-glob parity (matches single non-slash char, directory prefix, never crosses '/').
  assert.equal(scopeCovers('src/a?.mjs', 'src/a1.mjs'), true);
  assert.equal(scopeCovers('src/a?.mjs', 'src/ab.mjs'), true);
  assert.equal(scopeCovers('src/a?.mjs', 'src/a12.mjs'), false);
  assert.equal(scopeCovers('src/a?.mjs', 'src/a/.mjs'), false);
  assert.equal(scopeCovers('pkg?', 'pkg1/sub/file.mjs'), true);
  assert.equal(scopeCovers('pkg?', 'pkg12/sub/file.mjs'), false);
  // v6.1.0: `**` globs survive translation (a translated `**` was re-read as `*`/`?` and never matched).
  for (const [pat, file, want] of [['**/config/**', 'config/a.ts', true], ['**/config/**', 'pkg/config/a.ts', true], ['**/config/**', 'pkg/configs/a.ts', false], ['src/**/*.ts', 'src/a/b.ts', true], ['src/**/*.ts', 'src/b.ts', true], ['a.b/*', 'axb/c', false]]) {
    assert.equal(scopeCovers(pat, file), want, `${pat} ~ ${file}`);
  }
});

test('graph · nested cohesive subdomains resolve to most-specific home and multi-root crates skip lib.rs homonyms', t => {
  const domains = {
    domains: {
      spi: { home: 'crates/spi', owns: ['crates/spi/**'], entry: ['crates/spi/src/lib.rs'], allowDeps: [] },
      edge: { home: 'crates/edge', owns: ['crates/edge/**'], entry: ['crates/edge/src/lib.rs'], allowDeps: ['spi', 'edge-plane', 'edge-connectors'] },
      'edge-plane': { home: 'crates/edge/src/plane', owns: ['crates/edge/src/plane/**'], entry: ['crates/edge/src/plane/mod.rs'], allowDeps: ['spi'] },
      'edge-connectors': { home: 'crates/edge/src/connectors', owns: ['crates/edge/src/connectors/**'], entry: ['crates/edge/src/connectors/mod.rs'], allowDeps: ['spi', 'edge-plane'] },
    },
  };
  const { repoDir, baseSha } = createTempGitRepoFixture(t, {
    'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n',
    'domains.json': JSON.stringify(domains),
    'crates/spi/Cargo.toml': '[package]\nname = "acme-spi"\nversion = "0.1.0"\n',
    'crates/spi/src/lib.rs': 'pub struct Id;\n',
    'crates/edge/Cargo.toml': '[package]\nname = "acme-edge"\nversion = "0.1.0"\n[dependencies]\nacme-spi = { path = "../spi" }\n',
    'crates/edge/src/lib.rs': 'pub mod plane;\npub mod connectors;\n',
    'crates/edge/src/plane/mod.rs': 'pub mod secret;\npub fn boot() {}\n',
    'crates/edge/src/plane/secret.rs': 'pub fn internal_bus() {}\n',
    'crates/edge/src/connectors/mod.rs': 'use crate::plane::secret::internal_bus;\npub fn run() { internal_bus(); }\n',
  });
  const arch = analyzeDomainArchitecture(repoDir, { commitSha: baseSha });
  assert.equal(arch.homonyms, 0, 'two Cargo crates each with src/lib.rs and nested mod.rs produce zero false homonyms');
  assert.equal(arch.unownedFiles, 0);
  assert.deepEqual(arch.deepImportEdges, [
    { from: 'crates/edge/src/connectors/mod.rs', to: 'crates/edge/src/plane/secret.rs', domain: 'edge-plane' },
  ]);
});

test('repository contains zero tracked private codename references', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const enRe = new RegExp(['org', '-?', 'flow'].join(''), 'i');
  const zh = String.fromCharCode(0x7ec4, 0x7ec7, 0x6d41);
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  const hits = [];
  for (const file of files) {
    const abs = path.join(root, file);
    if (!fs.statSync(abs, { throwIfNoEntry: false })?.isFile()) continue;
    const text = fs.readFileSync(abs, 'utf8');
    if (enRe.test(text) || text.includes(zh)) hits.push(file);
  }
  assert.deepEqual(hits, []);
});
