import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanGitEnv, sha256 } from '../src/schema.mjs';
import {
  compileSeamMap, detectCrossChangeSeams, lookupSymbolWhere, scanCommitGraph, scanModuleGraph,
} from '../src/graph.mjs';
import { compileContextPack } from '../src/pack.mjs';
import { verifyDecisionLedgerIntegrity } from '../src/intent.mjs';

const root = path.resolve(import.meta.dirname, '..');
const pack = (scope, options = {}) => compileContextPack({
  repoDir: root, store: { listDecisions: () => [] }, tokenBudget: 3000, options,
  claim: { id: 'Q5', title: 'README self-loop kernel train', scope },
});

function fixture(t) {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-c2-'));
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, env: cleanGitEnv(), encoding: 'utf8' }).trim();
  git('init', '-q');
  const write = (file, source) => fs.writeFileSync(path.join(repoDir, file), source);
  function commit(changes) {
    for (const [file, source] of Object.entries(changes)) write(file, source);
    git('add', '--', ...Object.keys(changes));
    git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '--no-gpg-sign', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  }
  return { repoDir, git, write, commit };
}

test('scheduler seams include injected hooks and inbound consumers without changing the shared prefix', () => {
  const graph = scanModuleGraph(root);
  const focalFiles = ['src/scheduler.mjs'];
  const { seams, lines } = compileSeamMap(graph, focalFiles, { maxSeams: 25 });
  assert.ok(new Set(seams.map(s => s.symbol)).size >= 19 && seams.length <= 25);
  assert.equal(lines.length, seams.length);
  assert.ok(lines.every(line => line.split(/\s+/).length < 40));
  assert.deepEqual(compileSeamMap({ graph, focalFiles: ['./src/sched'], maxSeams: 25 }), { seams, lines });
  assert.equal(compileSeamMap(graph, focalFiles, { maxSeams: 1 }).seams.length, 1);
  assert.ok(seams.some(s => s.symbol === 'compileContextPack' && s.defFile === 'src/pack.mjs'));
  assert.ok(seams.some(s => s.symbol === 'runUntilIdle' && s.direction === 'inbound' && s.sites.includes('src/cli.mjs')));
  for (const symbol of ['createCertificationSession', 'certifyStanding']) {
    const seam = seams.find(s => s.symbol === symbol);
    assert.equal(seam.direction, 'outbound');
    assert.equal(seam.defFile, 'src/probe.mjs');
    assert.ok(seam.defLine > 0 && seam.signature.includes(symbol));
    assert.deepEqual(seam.sites, focalFiles);
  }
  const plain = pack(focalFiles);
  const enriched = pack(focalFiles, { seamLines: lines });
  assert.equal(enriched.stablePrefix, plain.stablePrefix);
  assert.equal(enriched.prefixHash, plain.prefixHash);
  assert.ok(!plain.fullPrompt.includes('@SEAMS'));
  assert.ok(enriched.dynamicTask.includes(['## Architecture Seams (@SEAMS)', ...lines, '', '## Outline'].join('\n')));
  assert.ok(enriched.estimatedTokens <= 3000);
});

test('Q5 gives both implementation files space before Markdown and shows public functions first', () => {
  const p = pack(['src/probe.mjs', 'src/train.mjs', 'README.md']);
  assert.ok(p.estimatedTokens <= 3000);
  assert.deepEqual(p.filesIncluded.slice(0, 2), ['src/probe.mjs', 'src/train.mjs']);
  assert.ok(p.coneFiles.slice(0, 2).every(f => f.includedLines > 0));
  const [outline, sections] = p.dynamicTask.split('## Cone files');
  assert.match(outline, /L\d+: export function createCertificationSession/);
  assert.match(outline, /L\d+: export async function certifyStanding/);
  assert.ok(outline.indexOf('certifyStanding') < outline.indexOf('function memoSet'));
  assert.match(sections, /### src\/probe\.mjs/);
  assert.doesNotMatch(p.fullPrompt, /v3\.0 instruction|warp check --claim/);
  const docs = pack(['README.md']);
  assert.ok(docs.coneFiles[0].includedLines > (p.coneFiles.find(f => f.path === 'README.md')?.includedLines ?? 0));
});

test('outline omits constant blocks already shown verbatim', t => {
  const { repoDir, write } = fixture(t);
  write('module.mjs', ['const LIMIT = 10;', 'let count = 0;', 'function internal() {', '}',
    'export class Public {', '}', ...Array(300).fill('// filler to exceed the budget')].join('\n'));
  const p = compileContextPack({ store: { listDecisions: () => [] }, repoDir, tokenBudget: 800,
    claim: { id: 'outline', scope: ['module.mjs'] } });
  assert.equal(p.dynamicTask.match(/const LIMIT/g).length, 1);
  assert.equal(p.dynamicTask.match(/let count/g).length, 1);
  assert.match(p.dynamicTask, /L5: export class Public\nL3: function internal/);
});

test('where follows snapshot references, claim and probe IDs and redacts builder holdouts', t => {
  const { repoDir, commit, write } = fixture(t);
  const commitSha = commit({
    'api.mjs': 'export function applyPlan(plan) {}\nexport class Plan {}\n',
    'caller.mjs': '// applyPlan()\nconst msg = "applyPlan()";\n/* applyPlan() */\nhooks.applyPlan?.(42);\n',
  });
  write('api.mjs', 'export const dirty = 1;');
  const claim = { id: 'C1', scope: ['api.mjs'], requiredProbeIds: ['V', 'H'], goalDecisionIds: ['D1'] };
  const probes = {
    H: { id: 'H', holdout: true, surface: 'cli', command: 'private', reads: ['secret.mjs'] },
    V: { id: 'V', surface: 'lib', reads: ['api.mjs'] },
  };
  const store = {
    getClaim: id => id === claim.id ? claim : null, listClaims: () => [claim],
    getProbe: id => probes[id], listProbes: () => Object.values(probes),
    listContracts: () => [{ id: 'contract', owns: ['api.mjs'] }],
  };
  const where = (query, role) => lookupSymbolWhere(repoDir, query, { store, commitSha, role });
  const symbol = where('applyPlan');
  assert.equal(symbol.kind, 'symbol');
  assert.deepEqual(symbol.definitions, [{ file: 'api.mjs', line: 1, signature: 'export function applyPlan(plan)', exported: true }]);
  assert.deepEqual(symbol.callers, [{ file: 'caller.mjs', line: 4, text: 'hooks.applyPlan?.(42);' }]);
  assert.deepEqual(symbol.contracts, ['contract']);
  assert.deepEqual(symbol.claims, ['C1']);
  assert.deepEqual(symbol.decisions, ['D1']);
  assert.equal(where('Plan').definitions.length, 1);
  assert.equal(where('applyP').definitions.length, 1);
  assert.equal(where('dirty').found, false);
  assert.ok(lookupSymbolWhere(repoDir, 'dirty').found);
  assert.equal(where('C1').kind, 'claim');
  assert.deepEqual(where('C1').probes, [{ id: 'V', surface: 'lib' }]);
  assert.deepEqual(where('V').claims, ['C1']);
  assert.deepEqual(where('H', 'BuIlDeR'), {
    found: true, kind: 'probe', query: 'H', redactedHoldout: true,
    definitions: [], callers: [], contracts: [], claims: [], decisions: [],
    probes: [{ id: 'H', holdout: true, redacted: true }],
  });
  assert.deepEqual(where('H', 'prober').probes, [{ id: 'H', surface: 'cli', holdout: true }]);
});

test('static import aliases preserve original names at call sites and small Markdown files still fit', t => {
  const { repoDir, write } = fixture(t);
  write('api.mjs', 'export default function renderView() {}\nexport function parseData() {}\n');
  write('app.mjs', "import render, { parseData as parse } from './api.mjs';\nrender(parse());\n");
  write('README.markdown', 'Short guide');
  const { seams } = compileSeamMap(scanModuleGraph(repoDir), ['app.mjs']);
  assert.deepEqual(seams.map(s => s.symbol).sort(), ['parseData', 'renderView']);
  for (const { symbol } of seams) {
    const where = lookupSymbolWhere(repoDir, symbol);
    assert.ok(where.callers.some(c => c.file === 'app.mjs' && c.line === 2));
  }
  const p = compileContextPack({ store: { listDecisions: () => [] }, repoDir,
    claim: { id: 'tiny', scope: ['README.markdown', 'app.mjs'] } });
  assert.deepEqual(p.filesIncluded, ['app.mjs', 'README.markdown']);
  assert.match(p.dynamicTask, /Short guide/);
});

test('Q1 × Q3 detects changed signatures, additions and removals in both directions only for edited consumers', t => {
  const { repoDir, git, commit } = fixture(t);
  const baseSha = commit({
    'probe.mjs': 'export function certifyStanding({ session }) {}\nexport const legacy = 1;',
    'scheduler.mjs': 'export function runTick() {}',
    'untouched.mjs': 'hooks.certifyStanding();',
  });
  const changeASha = commit({
    'probe.mjs': 'export function certifyStanding({\n  session, options\n}) { hooks.runTick(); }\nexport class Session {}',
  });
  git('checkout', '-q', '--detach', baseSha);
  const changeBSha = commit({
    'scheduler.mjs': "import { legacy as old, Session } from './probe.mjs';\nexport function runTick(input) { hooks.certifyStanding(input); }",
  });
  const graph = scanCommitGraph(repoDir, changeBSha);
  assert.ok(graph.nodes.get('scheduler.mjs').references.includes('certifyStanding'));
  const result = detectCrossChangeSeams(repoDir, baseSha, changeASha, changeBSha);
  assert.deepEqual(detectCrossChangeSeams({ repoDir, baseSha, changeASha, changeBSha }), result);
  assert.equal(result.hasCrossSeam, true);
  assert.deepEqual(result.seams, [
    ...['Session', 'certifyStanding', 'legacy'].map(symbol => ({
      symbol, direction: 'A->B', providerFile: 'probe.mjs', consumerFile: 'scheduler.mjs',
    })),
    { symbol: 'runTick', direction: 'B->A', providerFile: 'scheduler.mjs', consumerFile: 'probe.mjs' },
  ]);
  git('checkout', '-q', '--detach', baseSha);
  const bodyOnly = commit({ 'probe.mjs': 'export function certifyStanding({ session }) { return 42; }\nexport const legacy = 1;' });
  assert.deepEqual(detectCrossChangeSeams(repoDir, baseSha, bodyOnly, changeBSha), { hasCrossSeam: false, seams: [] });
});

test('ledger audits verbatim owner inputs and dead probes separately from live scope coverage', () => {
  const owner = { id: 'O', status: 'live', tier: 'owner_directive', sourceWordId: 'W', text: '原文', scope: ['src'] };
  const cards = [
    owner, { id: 'F', status: 'live', scope: ['*'], denyWrites: ['test'] },
    { id: 'P', status: 'live', scope: [], probeIds: ['live'] }, { id: 'U', status: 'live', scope: [] },
    { id: 'A', status: 'assumed', scope: [] },
  ];
  const store = {
    listDecisions: ({ statuses }) => cards.filter(d => statuses.includes(d.status)),
    getProbe: id => id === 'live' ? { id } : null,
  };
  const audit = recordedWords => verifyDecisionLedgerIntegrity(store, { recordedWords });
  assert.deepEqual(audit({ W: '原文' }), { ok: true, violations: [], deadProbeRefs: [],
    unscopedDecisionIds: ['F', 'P', 'U'], liveCount: 4, scopedOrExecutableCount: 3, page0ScopedRatio: 0.75 });
  owner.text = '改写';
  assert.equal(audit(new Map([['W', '原文']])).ok, false);
  owner.sourceSha256 = sha256('原文');
  assert.equal(audit().violations[0].decisionId, 'O');
  owner.text = '原文';
  cards.at(-1).probeIds = ['gone'];
  assert.equal(audit().ok, false);
  assert.deepEqual(audit().deadProbeRefs, [{ decisionId: 'A', probeId: 'gone' }]);
  delete owner.sourceWordId;
  owner.text = '<paseo-message>not owner input</paseo-message>';
  delete owner.sourceSha256;
  assert.equal(audit().violations.length, 2);
});
