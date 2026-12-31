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
import {
  analyzeDomainArchitecture,
  checkLayerViolations,
  diagnoseArchitecture,
  diffArchitectureRatchet,
  evaluateArchitectureCohesion,
  lex as graphLex,
  scanCommitGraph,
  scanModuleGraph,
} from '../src/graph.mjs';
import { evaluateEntropyGate, scanContextHygiene } from '../src/debt.mjs';
import { compileContextPack } from '../src/pack.mjs';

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

test('v7.0.0 · Cargo dotted-key .workspace = true, target cfg dependencies, compiler-grade Rust super/path/include/cfg(test)/aliases & inline qualified calls', t => {
  const { repoDir, baseSha } = createTempGitRepoFixture(t, {
    'Cargo.toml': [
      '[workspace]',
      'members = ["crates/*"]',
      '[workspace.dependencies]',
      'acme-spi.path = "crates/spi"',
      'acme-pod = { path = "crates/pod" }',
    ].join('\n') + '\n',
    'crates/spi/Cargo.toml': '[package]\nname = "acme-spi"\nversion = "0.1.0"\n',
    'crates/spi/src/lib.rs': 'pub mod vault;\npub trait Store { fn append(); }\n',
    'crates/spi/src/vault.rs': 'pub fn seal() {}\n',
    'crates/pod/Cargo.toml': '[package]\nname = "acme-pod"\nversion = "0.1.0"\n',
    'crates/pod/src/lib.rs': 'pub mod unix_sock;\npub fn boot() {}\n',
    'crates/pod/src/unix_sock.rs': 'pub fn bind() {}\n',
    'crates/core/Cargo.toml': [
      '[package]',
      'name = "acme-core"',
      'version = "0.1.0"',
      '[dependencies]',
      'acme-spi.workspace = true',
      '[target.\'cfg(unix)\'.dependencies]',
      'pod_dep = { package = "acme-pod", workspace = true }',
    ].join('\n') + '\n',
    'crates/core/src/lib.rs': [
      'pub mod a;',
      'pub mod sub;',
      '#[path = "custom/alt.rs"]',
      'pub mod custom_mod;',
      'include!("gen/snippet.rs");',
      '#[cfg(test)]',
      'mod unit_tests {',
      '  use acme_spi::vault::seal;',
      '  fn t() { crate::sub::internal::run(); }',
      '}',
      '#[cfg(all(unix, not(windows), test))]',
      'use pod_dep::unix_sock::bind;',
      'pub fn entry() {',
      '  crate::sub::internal::run();',
      '  <::acme_spi::Store>::append();',
      '}',
    ].join('\n') + '\n',
    'crates/core/src/custom/alt.rs': 'pub fn alt() {}\n',
    'crates/core/src/gen/snippet.rs': 'pub const GEN: u8 = 1;\n',
    'crates/core/src/sub/mod.rs': 'pub mod internal;\n',
    'crates/core/src/sub/internal.rs': 'pub fn run() {}\n',
    'crates/core/src/a/mod.rs': [
      'pub mod foo;',
      'pub mod sib;',
      'use super::sub::internal;',
      'pub fn from_mod() { internal::run(); }',
    ].join('\n') + '\n',
    'crates/core/src/a/sib.rs': 'pub fn help() {}\n',
    'crates/core/src/a/foo.rs': [
      'mod leaf_child;',
      'use super::sib;',
      'use super::super::custom_mod as cm;',
      'use pod_dep as pod_alias;',
      '#[cfg(test)]',
      'fn only_test() { acme_spi::vault::seal(); }',
      'pub fn work() {',
      '  sib::help();',
      '  cm::alt();',
      '  pod_alias::unix_sock::bind();',
      '}',
    ].join('\n') + '\n',
    'crates/core/src/a/foo/leaf_child.rs': 'pub fn leaf() {}\n',
    'crates/core/src/foo_tests.rs': [
      '#[cfg(test)]',
      'use acme_spi::vault::seal;',
    ].join('\n') + '\n',
  });

  for (const graph of [scanModuleGraph(repoDir), scanCommitGraph(repoDir, baseSha)]) {
    const ws = graph.cargoWorkspace;
    assert.ok(ws);
    const coreCrate = ws.crates.get('acme-core');
    assert.equal(coreCrate.depAliases.get('acme_spi')?.name, 'acme-spi');
    assert.equal(coreCrate.depAliases.get('pod_dep')?.name, 'acme-pod');
    assert.deepEqual(
      ws.manifestEdges.map((e) => [e.fromCrate, e.toCrate, e.kind]).sort(),
      [['acme-core', 'acme-pod', 'normal'], ['acme-core', 'acme-spi', 'normal']],
    );
    // Prod lib.rs resolves #[path], include!(), inline crate::sub::internal::run() & <::acme_spi::Store>::append,
    // while stripping #[cfg(test)] and #[cfg(all(unix, not(windows), test))] edges (vault.rs & unix_sock.rs absent!).
    assert.deepEqual(graph.nodes.get('crates/core/src/lib.rs').imports, [
      'crates/core/src/a/mod.rs',
      'crates/core/src/custom/alt.rs',
      'crates/core/src/gen/snippet.rs',
      'crates/core/src/sub/internal.rs',
      'crates/core/src/sub/mod.rs',
      'crates/spi/src/lib.rs',
    ]);
    // src/a/mod.rs: 1st super is src/, resolving src/sub/internal.rs.
    assert.deepEqual(graph.nodes.get('crates/core/src/a/mod.rs').imports, [
      'crates/core/src/a/foo.rs',
      'crates/core/src/a/sib.rs',
      'crates/core/src/sub/internal.rs',
      'crates/core/src/sub/mod.rs',
    ]);
    // Leaf src/a/foo.rs: mod leaf_child -> src/a/foo/leaf_child.rs; 1st super -> src/a/sib.rs;
    // 2nd super -> src/ (custom_mod doesn't match custom_mod.rs, only its real path); alias pod_alias::unix_sock::bind() -> pod lib + unix_sock;
    // #[cfg(test)] fn only_test() stripped so acme_spi/src/vault.rs is NOT imported!
    assert.deepEqual(graph.nodes.get('crates/core/src/a/foo.rs').imports, [
      'crates/core/src/a/foo/leaf_child.rs',
      'crates/core/src/a/sib.rs',
      'crates/pod/src/lib.rs',
      'crates/pod/src/unix_sock.rs',
    ]);
    // Explicit test file foo_tests.rs retains #[cfg(test)] imports.
    assert.deepEqual(graph.nodes.get('crates/core/src/foo_tests.rs').imports, [
      'crates/spi/src/lib.rs',
      'crates/spi/src/vault.rs',
    ]);
  }
});

test('v7.0.0 · nearest-ancestor web/tsconfig.json + NodeNext .[cm]?jsx? -> .[cm]?tsx?, Lean 4 .lean imports, and Python subpackage __init__.py', t => {
  const { repoDir, baseSha } = createTempGitRepoFixture(t, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['server/*'] } } }),
    'server/entry.ts': "import { db } from '@/db.js';\nimport { cfg } from './cfg.mjs';\nexport const run = () => [db, cfg];\n",
    'server/db.ts': 'export const db = 1;\n',
    'server/cfg.mts': 'export const cfg = 2;\n',
    'web/tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }),
    'web/src/app.tsx': "import { card } from '@/ui/Card.jsx';\nimport { util } from './util.js';\nimport { cjs } from './legacy.cjs';\nexport const App = () => [card, util, cjs];\n",
    'web/src/ui/Card.tsx': 'export const card = "c";\n',
    'web/src/util.ts': 'export const util = "u";\n',
    'web/src/legacy.cts': 'export const cjs = "l";\n',
    'formal/Acme/Core/Base.lean': 'def baseVal : Nat := 1\n',
    'formal/Acme/Plane/Policy.lean': '-- import Fake.Ignored\nimport Acme.Core.Base\ndef ok : Nat := baseVal\n',
    'src/py_acme/__init__.py': 'X = 1\n',
    'src/py_acme/subpkg/__init__.py': 'Y = 2\n',
    'src/py_acme/runner.py': 'from py_acme import subpkg\n',
  });

  for (const graph of [scanModuleGraph(repoDir), scanCommitGraph(repoDir, baseSha)]) {
    assert.deepEqual(graph.unresolvedSpecifiers, []);
    assert.deepEqual(graph.nodes.get('server/entry.ts').imports, ['server/cfg.mts', 'server/db.ts']);
    assert.deepEqual(graph.nodes.get('web/src/app.tsx').imports, ['web/src/legacy.cts', 'web/src/ui/Card.tsx', 'web/src/util.ts']);
    assert.deepEqual(graph.nodes.get('formal/Acme/Plane/Policy.lean').imports, ['formal/Acme/Core/Base.lean']);
    assert.deepEqual(graph.nodes.get('src/py_acme/runner.py').imports, ['src/py_acme/__init__.py', 'src/py_acme/subpkg/__init__.py']);
  }
});

test('v7.0.0 · strict stateless domains.json verifier and delta ratchets block credit-swapping, intra-SCC back-edges, fan-out, tier inversion & homonym dir-swaps', t => {
  const strictDomains = {
    strict: true,
    strictEntries: true,
    noCycles: true,
    maxHomonyms: 0,
    maxFanOut: 1,
    domains: {
      'acme-core': { tier: 0, home: 'src/core/', entry: ['src/core/index.ts'] }, // omitted allowDeps -> fail-closed []
      'acme-pod': { tier: 1, home: 'src/pod/', entry: ['src/pod/index.ts'], allowDeps: ['acme-core'] },
      'acme-plane': { tier: 1, home: 'src/plane/', entry: ['src/plane/index.ts'], allowDeps: ['acme-core'] },
      'acme-edge': { tier: 2, home: 'src/edge/', entry: ['src/edge/index.ts'], allowDeps: ['acme-core', 'acme-pod', 'acme-plane'] }, // inherits maxFanOut: 1
    },
    adapters: ['src/cli/', 'src/gates/'],
  };
  const { repoDir } = createTempGitRepoFixture(t, {
    'domains.json': JSON.stringify(strictDomains),
    'src/core/index.ts': "import { pod } from '../pod/index.ts';\nexport const core = pod;\n", // tier 0 -> tier 1 inversion + fail-closed allowDeps violation!
    'src/pod/index.ts': "import './cycle_b.ts';\nexport const pod = 1;\n",
    'src/pod/cycle_b.ts': "import './index.ts';\nexport const b = 2;\n", // prod module-cycle
    'src/pod/secret.ts': 'export const hiddenPod = 9;\n',
    'src/pod/twin.ts': 'export const t1 = 1;\n',
    'src/plane/index.ts': 'export const plane = 1;\n',
    'src/plane/twin.ts': 'export const t2 = 2;\n', // homonym > maxHomonyms: 0
    'src/edge/index.ts': "import { hiddenPod } from '../pod/secret.ts';\nimport { plane } from '../plane/index.ts';\nexport const edge = [hiddenPod, plane];\n", // deep import + fanOut 2 > 1
    'src/cli/main.ts': "import { edge } from '../edge/index.ts';\nexport const cli = edge;\n",
  });

  const stateless = evaluateArchitectureCohesion(repoDir, { strict: true, deltaOnly: false });
  assert.equal(stateless.ok, false);
  const kinds = new Set(stateless.findings.map((f) => f.kind));
  assert.ok(kinds.has('domain-deep-import'), 'catches stateless deep import');
  assert.ok(kinds.has('domain-dep-violation'), 'fail-closed omitted allowDeps on acme-core');
  assert.ok(kinds.has('module-cycle'), 'catches stateless prod module cycle');
  assert.ok(kinds.has('domain-fanout-exceeded'), 'catches acme-edge fanOut 2 > maxFanOut 1');
  assert.ok(kinds.has('homonym-growth'), 'catches stateless homonyms > maxHomonyms 0');
  assert.ok(stateless.lv.violations.some((v) => v.from === 'src/core/index.ts' && v.to === 'src/pod/index.ts' && v.fromLayer === 0 && v.toLayer === 1), 'domains.json tier enforces layer DAG without config layerRules');

  // Delta-mode anti-gaming ratchets:
  // 1) Deep-import credit-swapping (delete 1 old deep import, add 1 new deep import -> total stays 1, MUST fail!)
  // 2) Intra-SCC new back-edge (existing 3-node cycle a->b->c->a gets c->b added -> node count stays 3, MUST fail!)
  // 3) Homonym directory-swapping (delete twin.ts in dir B, create twin.ts in dir C -> dir count stays 2, MUST fail!)
  const deltaDomains = {
    domains: {
      'acme-core': { tier: 0, home: 'src/core/', entry: ['src/core/index.ts'], allowDeps: [] },
      'acme-pod': { tier: 1, home: 'src/pod/', entry: ['src/pod/index.ts'], allowDeps: ['acme-core'] },
      'acme-edge': { tier: 2, home: 'src/edge/', entry: ['src/edge/index.ts'], allowDeps: ['acme-core', 'acme-pod'] },
    },
  };
  const deltaRepo = createTempGitRepoFixture(t, {
    'domains.json': JSON.stringify(deltaDomains),
    'src/core/index.ts': 'export const core = 1;\n',
    'src/core/secret_old.ts': 'export const oldSec = 1;\n',
    'src/core/secret_new.ts': 'export const newSec = 2;\n',
    'src/core/dup.ts': 'export const d1 = 1;\n',
    'src/pod/index.ts': "import { oldSec } from '../core/secret_old.ts';\nimport './b.ts';\nexport const pod = oldSec;\n",
    'src/pod/b.ts': "import './c.ts';\nexport const b = 1;\n",
    'src/pod/c.ts': "import './index.ts';\nexport const c = 1;\n",
    'src/pod/dup.ts': 'export const d2 = 2;\n',
    'src/edge/index.ts': "import { pod } from '../pod/index.ts';\nexport const edge = pod;\n",
  });
  fs.unlinkSync(path.join(deltaRepo.repoDir, 'src/pod/dup.ts'));
  const gamedSha = deltaRepo.commit('credit-swap + back-edge + homonym-swap', {
    // Swap oldSec deep import in pod for newSec deep import in edge (global deepImports stays 1 -> 1!)
    'src/pod/index.ts': "import { core } from '../core/index.ts';\nimport './b.ts';\nexport const pod = core;\n",
    'src/edge/index.ts': "import { newSec } from '../core/secret_new.ts';\nexport const edge = newSec;\n",
    // Add back-edge c.ts -> b.ts inside existing 3-node SCC (index -> b -> c -> index, cycle size stays 3 -> 3!)
    'src/pod/c.ts': "import './index.ts';\nimport './b.ts';\nexport const c = 1;\n",
    // Add src/edge/dup.ts after unlinking src/pod/dup.ts (homonym dirs stay 2 -> 2!)
    'src/edge/dup.ts': 'export const d3 = 3;\n',
  });

  const baseG = scanCommitGraph(deltaRepo.repoDir, deltaRepo.baseSha);
  const headG = scanCommitGraph(deltaRepo.repoDir, gamedSha);
  const ratchet = diffArchitectureRatchet(baseG, headG, { strict: true });
  assert.equal(ratchet.grownCycleModules.length, 0, 'SCC node count stayed 3');
  assert.deepEqual(ratchet.newCycleEdges, [{ from: 'src/pod/c.ts', to: 'src/pod/b.ts' }]);
  assert.equal(ratchet.ok, false, 'new intra-SCC back-edge fails strict ratchet');

  const deltaEval = evaluateArchitectureCohesion(deltaRepo.repoDir, {
    baseSha: deltaRepo.baseSha,
    headSha: gamedSha,
    strict: true,
    deltaOnly: true,
  });
  assert.equal(deltaEval.ok, false);
  assert.ok(deltaEval.findings.some((f) => f.kind === 'domain-deep-import-growth' && f.from === 'src/edge/index.ts' && f.to === 'src/core/secret_new.ts'), 'blocks deep-import credit-swapping');
  assert.ok(deltaEval.findings.some((f) => f.kind === 'cycle-growth' && f.from === 'src/pod/c.ts' && f.to === 'src/pod/b.ts'), 'blocks intra-SCC newCycleEdges');
  assert.ok(deltaEval.findings.some((f) => f.kind === 'homonym-growth' && f.from === 'src/edge/dup.ts'), 'blocks homonym directory-swapping');

  // Builder & reviewer context packs teach Wrong-Design recognition and unified 2-strike escalation.
  const mockStore = { listDecisions: () => [], listContracts: () => [], getProbe: () => null };
  const builderPack = compileContextPack({ store: mockStore, repoDir: deltaRepo.repoDir, claim: { id: 'C-PACK', scope: ['src/edge/index.ts'] }, role: 'builder' });
  assert.ok(builderPack.stablePrefix.startsWith('# SELF-LOOP CONTEXT\n'));
  assert.ok(builderPack.stablePrefix.length <= 540, `ROLE_RULES prefix stays compact (${builderPack.stablePrefix.length})`);
  assert.match(builderPack.stablePrefix, /Object-agnostic: .*come from config, never src\/\.lean literals; IDs stay opaque/);
  assert.ok(builderPack.dynamicTask.includes('2 Four-Pillars or 2 sham reprimands -> Host-Agent escalation'));
  const reviewerPack = compileContextPack({ store: mockStore, repoDir: deltaRepo.repoDir, claim: { id: 'C-PACK', scope: ['src/edge/index.ts'] }, role: 'reviewer', baseSha: deltaRepo.baseSha, options: { commitSha: gamedSha } });
  for (const phrase of ['Four-Pillars Blind White-Box Diff Review Protocol', 'alias/UFCS gate evasion', 'k>1', '2 strikes -> worktree preserved + Host-Agent escalation']) {
    assert.ok(reviewerPack.dynamicTask.includes(phrase), phrase);
  }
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

test('v7.1.0 · unused-manifest-dep, maxFileLines, fixture-clean homonyms, 12-axis diagnoseArchitecture (pure-domain-io, zeroMock, hubKnots, lateralPeerDeps, wideEntries) & pack @DIAGNOSIS', t => {
  // 1. Cargo unused-manifest-dep + maxFileLines + fixture-clean homonyms + intra- vs cross-language homonyms.
  const cargoDomains = {
    strict: true,
    maxFileLines: 10,
    domains: {
      spi: { tier: 0, home: 'crates/spi/', entry: ['crates/spi/src/lib.rs'], allowDeps: [] },
      unused: { tier: 0, home: 'crates/unused/', entry: ['crates/unused/src/lib.rs'], allowDeps: [] },
      core: { tier: 1, home: 'crates/core/', owns: ['crates/core/**', 'formal/**'], entry: ['crates/core/src/lib.rs'], allowDeps: ['spi', 'unused'] },
    },
  };
  const cargoRepo = createTempGitRepoFixture(t, {
    'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n',
    'domains.json': JSON.stringify(cargoDomains),
    'crates/spi/Cargo.toml': '[package]\nname = "acme-spi"\nversion = "0.1.0"\n',
    'crates/spi/src/lib.rs': 'pub mod policy;\npub struct Token;\n',
    'crates/spi/src/policy.rs': 'pub fn allow() -> bool { true }\n',
    'crates/spi/src/fixtures/helper.rs': 'pub fn sample() {}\n',
    'crates/unused/Cargo.toml': '[package]\nname = "acme-unused"\nversion = "0.1.0"\n',
    'crates/unused/src/lib.rs': 'pub fn idle() {}\n',
    'crates/core/Cargo.toml': [
      '[package]',
      'name = "acme-core"',
      'version = "0.1.0"',
      '[dependencies]',
      'acme-spi = { path = "../spi" }',
      'acme-unused = { path = "../unused" }',
    ].join('\n') + '\n',
    'crates/core/src/lib.rs': [
      'pub mod policy;',
      'pub mod spec;',
      'use acme_spi::Token;',
      ...Array.from({ length: 9 }, (_, i) => `pub const C_${i}: usize = ${i};`),
      '#[cfg(test)]',
      'use acme_unused::idle;',
    ].join('\n') + '\n',
    'crates/core/src/policy.rs': 'pub fn check() -> bool { true }\n',
    'crates/core/src/spec.rs': 'pub fn spec_fn() {}\n',
    'crates/core/src/testdata/helper.rs': 'pub fn fixture_copy() {}\n',
    'formal/Acme/spec.lean': 'def specVal : Nat := 1\n',
  });

  const domReport = analyzeDomainArchitecture(cargoRepo.repoDir);
  assert.equal(domReport.unusedDeps, 1);
  assert.deepEqual(domReport.unusedManifestDeps, [
    { from: 'crates/core/Cargo.toml', to: 'crates/unused/Cargo.toml', fromCrate: 'acme-core', toCrate: 'acme-unused' },
  ]);
  // `helper.rs` under `fixtures/` and `testdata/` is excluded from homonymGroups; only `policy` (.rs/.rs) and `spec` (.rs/.lean) remain!
  assert.deepEqual(domReport.homonymGroups.map((h) => h.name), ['policy', 'spec']);
  assert.equal(domReport.oversizedFiles.length, 1);
  assert.equal(domReport.oversizedFiles[0].file, 'crates/core/src/lib.rs');

  const badCohesion = evaluateArchitectureCohesion(cargoRepo.repoDir, { strict: true, deltaOnly: false });
  assert.equal(badCohesion.ok, false);
  assert.ok(badCohesion.findings.some((f) => f.kind === 'unused-manifest-dep' && f.from === 'crates/core/Cargo.toml' && f.to === 'crates/unused/Cargo.toml'));
  assert.ok(badCohesion.findings.some((f) => f.kind === 'domain-file-too-large' && f.from === 'crates/core/src/lib.rs'));

  const cargoDiag = diagnoseArchitecture(cargoRepo.repoDir);
  assert.equal(Object.keys(cargoDiag.axes).length, 12);
  assert.deepEqual(cargoDiag.axes.singleTruth.intraLangHomonyms.map((h) => h.name), ['policy']);
  assert.deepEqual(cargoDiag.axes.singleTruth.crossLangHomonyms.map((h) => h.name), ['spec']);
  assert.equal(cargoDiag.axes.occam.ok, false);
  assert.equal(cargoDiag.axes.cohesionCoupling.ok, false);

  // Fix unused dep + split oversized file + remove intra-lang homonym -> stateless cohesion passes!
  fs.unlinkSync(path.join(cargoRepo.repoDir, 'crates/core/src/policy.rs'));
  const fixedSha = cargoRepo.commit('fix unused dep & split file', {
    'crates/core/Cargo.toml': '[package]\nname = "acme-core"\nversion = "0.1.0"\n[dependencies]\nacme-spi = { path = "../spi" }\n',
    'crates/core/src/lib.rs': 'pub mod spec;\nuse acme_spi::Token;\npub fn boot(_t: Token) {}\n',
  });
  const fixedCohesion = evaluateArchitectureCohesion(cargoRepo.repoDir, { headSha: fixedSha, strict: true, deltaOnly: false });
  assert.equal(fixedCohesion.ok, true);
  assert.deepEqual(fixedCohesion.findings, []);

  // 2. 12-axis matrix: pure-domain-io, zeroMock (ignoring gate/scanner scripts), hubKnots, lateralPeerDeps, wideEntries, sdpInversions, domainCycles, ceilingFiles, microShards & @DIAGNOSIS.
  const matrixDomains = {
    strict: true,
    noCycles: false,
    zeroMock: true,
    ceilingLines: 15,
    microShardLines: 6,
    domains: {
      base: { tier: 0, pure: true, home: 'src/base/', entry: ['src/base/index.ts', 'src/base/a.ts', 'src/base/b.ts', 'src/base/c.ts'], allowDeps: ['hub'] },
      d1: { tier: 0, home: 'src/d1/', entry: ['src/d1/index.ts'], allowDeps: [] },
      d2: { tier: 0, home: 'src/d2/', entry: ['src/d2/index.ts'], allowDeps: [] },
      d3: { tier: 0, home: 'src/d3/', entry: ['src/d3/index.ts'], allowDeps: [] },
      d4: { tier: 0, home: 'src/d4/', entry: ['src/d4/index.ts'], allowDeps: [] },
      hub: { tier: 1, home: 'src/hub/', entry: ['src/hub/index.ts'], allowDeps: ['base', 'd1', 'd2', 'd3', 'd4', 'peer'] },
      peer: { tier: 1, home: 'src/peer/', entry: ['src/peer/index.ts'], allowDeps: ['base'] },
      c1: { tier: 2, harnessAdapter: true, home: 'src/c1/', entry: ['src/c1/index.ts'], allowDeps: ['hub'] },
      c2: { tier: 2, home: 'src/c2/', entry: ['src/c2/index.ts'], allowDeps: ['hub'] },
      c3: { tier: 2, home: 'src/c3/', entry: ['src/c3/index.ts'], allowDeps: ['hub'] },
    },
    adapters: ['src/cli/', 'src/gates/'],
  };
  const matrixRepo = createTempGitRepoFixture(t, {
    'domains.json': JSON.stringify(matrixDomains),
    'src/base/index.ts': "import fs from 'node:fs';\nexport const read = () => fs.existsSync('.');\n", // pure-domain-io!
    'src/base/a.ts': "import { hub } from '../hub/index.ts';\nexport const a = () => hub.unwrap();\n", // cross-file domain cycle base <-> hub + purePanic
    'src/base/b.ts': 'export const b = 1;\n',
    'src/base/c.ts': 'export const c = 2;\n',
    'src/base/tiny.ts': 'export const tiny = 1;\n', // non-entry microShard (<=30L wrapperShard)
    'src/d1/index.ts': 'export const d1 = 1;\n',
    'src/d2/index.ts': 'export const d2 = 2;\n',
    'src/d3/index.ts': 'export const d3 = 3;\n',
    'src/d4/index.ts': 'export const d4 = 4;\n',
    'src/hub/index.ts': [
      "import { b } from '../base/b.ts';",
      "import { d1 } from '../d1/index.ts';",
      "import { d2 } from '../d2/index.ts';",
      "import { d3 } from '../d3/index.ts';",
      "import { d4 } from '../d4/index.ts';",
      "import { peer } from '../peer/index.ts';",
      '// @ts-ignore',
      'export const rx = new RegExp("x");',
      'export const vendor = "claude";',
      'export const poll = () => setInterval(() => {}, 500);',
      'export const swallow = () => { try { rx.test("x"); } catch {} };',
      ...Array.from({ length: 6 }, (_, i) => `export const H_${i} = ${i};`),
      'export const hub = { unwrap: () => [b, d1, d2, d3, d4, peer] };',
    ].join('\n') + '\n',
    'src/peer/index.ts': "import { c } from '../base/c.ts';\nexport const peer = c;\n",
    'src/c1/index.ts': "import { hub } from '../hub/index.ts';\nexport const adapterVendor = 'openai';\nexport const c1 = hub;\n",
    'src/c2/index.ts': "import { hub } from '../hub/index.ts';\nexport const c2 = hub;\n",
    'src/c3/index.ts': "import { hub } from '../hub/index.ts';\nexport const c3 = hub;\n",
    'src/cli/entry.ts': "import { c1 } from '../c1/index.ts';\nexport const main = c1;\n",
    'src/gates/no_mock_scanner.ts': 'export const FORBIDDEN_MOCKS = ["mockall", "sinon", "wiremock"];\nexport const RX = /\\b(?:mockall|sinon)\\b/;\n',
    'test/bad.test.ts': "import sinon from 'sinon';\nexport const spy = sinon;\n",
  });

  const mCohesion = evaluateArchitectureCohesion(matrixRepo.repoDir, { strict: true, deltaOnly: false });
  assert.ok(mCohesion.findings.some((f) => f.kind === 'pure-domain-io' && f.from === 'src/base/index.ts'));
  assert.ok(mCohesion.findings.some((f) => f.kind === 'mock-artifact' && f.from === 'test/bad.test.ts'));
  assert.equal(mCohesion.findings.some((f) => f.kind === 'mock-artifact' && f.from.includes('no_mock_scanner')), false, 'gate/scanner script excluded from mockArtifacts');

  const diag = diagnoseArchitecture(matrixRepo.repoDir, { ceilingLines: 15, microShardLines: 6 });
  assert.deepEqual(Object.keys(diag.axes), [
    'firstPrinciples', 'cohesionCoupling', 'singleControlPlane', 'singleTruth', 'modularity', 'occam',
    'acyclicity', 'privilegeIsolation', 'externalizedPolicy', 'harnessNeutralityReactivity', 'failClosedHygiene', 'verificationAuthenticity',
  ]);
  assert.equal(diag.axes.firstPrinciples.lintEscapes, 1);
  assert.equal(diag.axes.firstPrinciples.regexFiles, 1);
  assert.ok(diag.axes.cohesionCoupling.ceilingFiles.some((c) => c.file === 'src/hub/index.ts'));
  assert.deepEqual(diag.axes.cohesionCoupling.microShards.map((s) => s.file), ['src/base/tiny.ts'], 'declared entries & adapters excluded from microShards');
  assert.equal(diag.axes.occam.wrapperShards.length, 1);
  // hub has ca=4 (base, c1, c2, c3), ce=6 (base, d1..d4, peer) -> knotScore = 24 >= 20 -> hubKnot!
  assert.ok(diag.axes.cohesionCoupling.hubKnots.some((k) => k.domain === 'hub' && k.ca === 4 && k.ce === 6 && k.knotScore === 24));
  // hub (tier 1) -> peer (tier 1) -> lateralPeerDeps!
  assert.deepEqual(diag.axes.cohesionCoupling.lateralPeerDeps, [{ fromDomain: 'hub', toDomain: 'peer', tier: 1 }]);
  // base (ca=3, ce=1 -> I=0.25) -> hub (ca=4, ce=6 -> I=0.60) -> 0.25 + 0.20 < 0.60 -> sdpInversion!
  assert.ok(diag.axes.cohesionCoupling.sdpInversions.some((s) => s.from === 'base' && s.to === 'hub'));
  // base has 4 entries (>3) -> wideEntries!
  assert.deepEqual(diag.axes.modularity.wideEntries, [{ domain: 'base', entryCount: 4 }]);
  // base <-> hub across different files -> domainCycles === 1 while prodFileCycles === 0!
  assert.equal(diag.axes.acyclicity.domainCycles, 1);
  assert.equal(diag.axes.acyclicity.prodFileCycles, 0);
  assert.equal(diag.axes.acyclicity.ok, false);
  assert.deepEqual(diag.axes.privilegeIsolation.ambientIoInPureDomains, ['src/base/index.ts']);
  assert.equal(diag.axes.privilegeIsolation.ok, false);
  assert.equal(diag.axes.externalizedPolicy.hardcodedTimeouts, 1);
  // c1 has harnessAdapter: true ('openai' exempt), hub does not ('claude' counted -> 1)!
  assert.equal(diag.axes.harnessNeutralityReactivity.vendorBranchLeaks, 1);
  assert.equal(diag.axes.harnessNeutralityReactivity.pollingLoops, 1);
  assert.equal(diag.axes.failClosedHygiene.pureDomainPanics, 1);
  assert.equal(diag.axes.failClosedHygiene.prodUnwraps, 1);
  assert.equal(diag.axes.failClosedHygiene.emptyCatches, 1);
  assert.deepEqual(diag.axes.verificationAuthenticity.mockArtifacts, ['test/bad.test.ts']);
  assert.equal(diag.axes.verificationAuthenticity.ok, false);

  // Forward @DIAGNOSIS block in compileContextPack on strict domains.json repos.
  const store = { listDecisions: () => [], listContracts: () => [], getProbe: () => null };
  const pack = compileContextPack({
    store, repoDir: matrixRepo.repoDir, claim: { id: 'C-DIAG', scope: ['src/base/a.ts', 'src/hub/index.ts'] },
    role: 'builder', options: { preferWorktree: true },
  });
  assert.match(pack.dynamicTask, /## @DOMAINS\n[\s\S]*?\n\n## @DIAGNOSIS\n/);
  assert.match(pack.dynamicTask, /- base \(tier 0, 5 files, pure\): .*wide-entry \(4>3; narrow facade\).*micro-shards <6L \(tiny\.ts; fold if touched\).*pure-domain-io \(index\.ts\).*prodUnwraps=1/);
  assert.match(pack.dynamicTask, /- hub \(tier 1, 1 files\): .*hub-knot \(Ca=4, Ce=6, knot=24.*lateral-peer \(hub->peer@T1\).*ceiling >=15L \(index\.ts:\d+L; split instead of appending\).*hardcodedTimeouts=1/);
  assert.ok(pack.dynamicTask.includes('Verify forward rules: `self-loop check --repo . --strict --diagnose` && `self-loop selfcheck --claim C-DIAG`'));
});

test('v7.1.1 · Rust #[cfg(test)] and #[test]/#[*::test] spans stripped from production metrics while zeroMock still catches test mocks', t => {
  const domains = {
    strict: true,
    zeroMock: true,
    domains: {
      core: { tier: 0, pure: true, home: 'crates/core/', entry: ['crates/core/src/lib.rs'], allowDeps: [] },
    },
  };
  const pureWithInlineTests = [
    'pub fn add(a: i32, b: i32) -> Result<i32, &' + "'static str> {",
    '  a.checked_add(b).ok_or("overflow")',
    '}',
    '#[tokio::test(flavor = "multi_thread")]',
    'async fn standalone_async_test() {',
    '  let _ = std::time::Duration::from_secs(5);',
    '  let _ = "openai";',
    '  assert_eq!(add(1, 2).expect("sum"), 3);',
    '}',
    '#[cfg(test)]',
    'mod tests {',
    '  use std::fs;',
    '  #[allow(dead_code)]',
    '  #[test]',
    '  fn t() {',
    '    let _ = fs::metadata(".");',
    '    let _ = std::env::var("X").unwrap();',
    '  }',
    '}',
  ].join('\n') + '\n';

  const repo = createTempGitRepoFixture(t, {
    'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n',
    'domains.json': JSON.stringify(domains),
    'crates/core/Cargo.toml': '[package]\nname = "acme-core"\nversion = "0.1.0"\n',
    'crates/core/src/lib.rs': pureWithInlineTests,
  });

  // 1) Pure Rust code with inline #[cfg(test)] mod tests & #[*::test] passes cohesion and 0 panics/unwraps/leaks.
  const cleanCohesion = evaluateArchitectureCohesion(repo.repoDir, { strict: true, deltaOnly: false });
  assert.equal(cleanCohesion.ok, true);
  assert.deepEqual(cleanCohesion.findings, []);
  const cleanDiag = diagnoseArchitecture(repo.repoDir);
  assert.equal(cleanDiag.ok, true);
  assert.equal(cleanDiag.axes.privilegeIsolation.ambientIoInPureDomains.length, 0);
  assert.equal(cleanDiag.axes.failClosedHygiene.pureDomainPanics, 0);
  assert.equal(cleanDiag.axes.failClosedHygiene.prodUnwraps, 0);
  assert.equal(cleanDiag.axes.firstPrinciples.lintEscapes, 0);
  assert.equal(cleanDiag.axes.externalizedPolicy.hardcodedTimeouts, 0);
  assert.equal(cleanDiag.axes.harnessNeutralityReactivity.vendorBranchLeaks, 0);

  // 2) Adding `use mockito::Server;` inside #[cfg(test)] mod tests STILL triggers `mock-artifact` under zeroMock: true.
  const mockSha = repo.commit('add mockito inside cfg(test)', {
    'crates/core/src/lib.rs': pureWithInlineTests.replace('use std::fs;', 'use std::fs;\n  use mockito::Server;'),
  });
  const mockCohesion = evaluateArchitectureCohesion(repo.repoDir, { headSha: mockSha, strict: true, deltaOnly: false });
  assert.equal(mockCohesion.ok, false);
  assert.deepEqual(mockCohesion.findings.map((f) => [f.kind, f.from]), [['mock-artifact', 'crates/core/src/lib.rs']]);
  const mockDiag = diagnoseArchitecture(repo.repoDir, { commitSha: mockSha });
  assert.equal(mockDiag.axes.verificationAuthenticity.ok, false);
  assert.deepEqual(mockDiag.axes.verificationAuthenticity.mockArtifacts, ['crates/core/src/lib.rs']);

  // 3) Adding `let _ = std::fs::read("x");` (and `.unwrap()`) in non-test production Rust code STILL triggers `pure-domain-io` & panic metrics.
  const ioSha = repo.commit('add prod std::fs in non-test fn', {
    'crates/core/src/lib.rs': pureWithInlineTests + 'pub fn leak_io() { let _ = std::fs::read("x").unwrap(); }\n',
  });
  const ioCohesion = evaluateArchitectureCohesion(repo.repoDir, { headSha: ioSha, strict: true, deltaOnly: false });
  assert.equal(ioCohesion.ok, false);
  assert.deepEqual(ioCohesion.findings.map((f) => [f.kind, f.from]), [['pure-domain-io', 'crates/core/src/lib.rs']]);
  const ioDiag = diagnoseArchitecture(repo.repoDir, { commitSha: ioSha });
  assert.equal(ioDiag.axes.privilegeIsolation.ok, false);
  assert.deepEqual(ioDiag.axes.privilegeIsolation.ambientIoInPureDomains, ['crates/core/src/lib.rs']);
  assert.equal(ioDiag.axes.failClosedHygiene.pureDomainPanics, 1);
  assert.equal(ioDiag.axes.failClosedHygiene.prodUnwraps, 1);
});
