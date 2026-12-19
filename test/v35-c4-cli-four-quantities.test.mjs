// Self-Loop v3.5 · C4: the four first-principles quantities, driven end to end through the CLI.
//   1. Verification throughput   `promote` streams tip failures, searches prefixes for the red set only, stays inside the lockfile epoch
//   2. Intent channel bitrate    `where` answers "where is it and who depends on it" in under 150 tokens
//   3. Contract graph width      `pack` / `dispatch` carry the @SEAMS map; `admit` re-observes a sibling across a changed seam
//   4. Cleanliness               `consolidate`, probe tiers and rent, the `--consolidate` dominance gate, `metrics` / `status`
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compileContextPack, estimateTokens } from '../src/pack.mjs';
import { openStore } from '../src/store.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const env = (() => {
  const e = { ...process.env };
  for (const k of Object.keys(e)) if (k.startsWith('GIT_') || k === 'NODE_TEST_CONTEXT') delete e[k];
  return e;
})();

// An npm lock whose only third-party install is esbuild.
const lock = (esbuild) => JSON.stringify({
  name: 'app', version: '1.0.0', lockfileVersion: 3,
  packages: {
    '': { name: 'app', version: '1.0.0' },
    'node_modules/esbuild': { version: esbuild, resolved: `https://registry.npmjs.org/esbuild/-/esbuild-${esbuild}.tgz`, integrity: 'sha512-' + esbuild },
  },
}, null, 2) + '\n';

function makeRepo(t, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-v35-c4-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const write = (root, name, body) => {
    const target = path.join(root, name);
    if (body === null) return fs.rmSync(target);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
  };
  for (const [name, body] of Object.entries({ '.gitignore': '.warp/\nnode_modules\n', ...files })) write(repo, name, body);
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
  /** A builder: the worktree `dispatch` hands out, with `edits` left uncommitted in it. */
  const build = (claimId, edits, flags = []) => {
    const { worktree } = cli(['dispatch', '--claim', claimId, ...flags], { expect: 0 });
    for (const [name, body] of Object.entries(edits)) write(worktree, name, body);
    return worktree;
  };
  const stateDir = path.join(repo, '.warp');
  /** The kernel's own store, read between CLI calls. */
  const inStore = (fn) => {
    const store = openStore(stateDir);
    try { return fn(store); } finally { store.close(); }
  };
  cli(['init'], { expect: 0 });
  return { dir, repo, git, run, cli, build, write: (name, body) => write(repo, name, body), inStore, stateDir, baseSha: git('rev-parse', 'HEAD') };
}

test('C4 · promote streams the red tip, isolates the red set inside the lockfile epoch, lands every healthy change and records probe rent', (t) => {
  const { repo, run, cli, build, write, inStore, git } = makeRepo(t, { 'package-lock.json': lock('0.24.0'), 'base.txt': '0\n' });
  // The install a developer made in the working tree: what the kernel links into a clean checkout.
  fs.mkdirSync(path.join(repo, 'node_modules/esbuild'), { recursive: true });
  const fix = (id, probe, reads) => cli(['fix', '--id', id, '--probe', probe, ...(reads ? ['--reads', reads] : [])], { expect: 0 });
  const land = (id, edits) => {
    build(id, edits);
    return cli(['admit', '--claim', id], { expect: 0 }).changeId;
  };
  const rent = (probeId) => inStore((store) => {
    const { runs, catches, consecutive_green_promotes: greens, last_red_at: lastRedAt } = store.getProbeRent(probeId) ?? {};
    return { runs, catches, greens, red: Boolean(lastRedAt) };
  });

  // A standing obligation with no declared reads: the whole tree is its closure, so nothing singles out a suspect.
  fix('GUARD', 'grep -q stable base.txt && { test ! -e poison.txt || { echo "Error: poison.txt present" >&2; exit 1; }; }');
  land('GUARD', { 'base.txt': 'stable\n' });
  const first = cli(['promote'], { expect: 0 });
  assert.deepEqual([first.tipFailures, first.certificationStats.trials], [[], 1], 'a green promotion reports no tip failure');
  assert.deepEqual(rent('P-GUARD'), { runs: 1, catches: 0, greens: 1, red: false });

  // Two changes in the old lockfile epoch ...
  fix('ONE', 'test -f one.txt', 'one.txt');
  fix('TWO', 'test -f two.txt', 'two.txt');
  build('ONE', { 'one.txt': '1\n' });
  build('TWO', { 'two.txt': '2\n' });
  const changes = { ONE: cli(['admit', '--claim', 'ONE'], { expect: 0 }).changeId, TWO: cli(['admit', '--claim', 'TWO'], { expect: 0 }).changeId };
  // ... then the bump: the developer installs the new lockfile, and the host install now vouches
  // for no tree older than it.
  write('package-lock.json', lock('0.25.0'));
  fix('BUMP', 'grep -q 0.25.0 package-lock.json', 'package-lock.json');
  changes.BUMP = land('BUMP', { 'package-lock.json': lock('0.25.0') });
  // A later change, green on its own probe, breaks the standing claim. One healthy change follows it.
  fix('BREAK', 'test -f four.txt', 'four.txt');
  changes.BREAK = land('BREAK', { 'four.txt': '4\n', 'poison.txt': 'x\n' });
  fix('TAIL', 'test -f five.txt', 'five.txt');
  changes.TAIL = land('TAIL', { 'five.txt': '5\n' });

  const promoted = run(['promote'], { expect: 0 });
  const [headline, ...summary] = promoted.stdout.trimEnd().split('\n');
  assert.match(headline, /^PROMOTED [0-9a-f]{40}$/);
  const verifiedHead = headline.split(' ')[1];
  // The failing receipt is said on stderr while the promotion is still running, and repeated in the summary.
  const tipFail = /^ {2}TIP FAIL \[GUARD\/P-GUARD\]: Error: poison\.txt present \((\/.+)\)$/;
  assert.deepEqual(promoted.stderr.trimEnd().split('\n').map((line) => tipFail.test(line)), [true]);
  assert.deepEqual(summary, [promoted.stderr.trimEnd()]);
  const witnessPath = tipFail.exec(summary[0])[1];
  assert.match(fs.readFileSync(witnessPath, 'utf8'), /Error: poison\.txt present/);

  // Every healthy change landed, on both sides of the bump; only the regression was evicted.
  assert.deepEqual(git('ls-tree', '-r', '--name-only', verifiedHead).split('\n').filter((file) => /^(one|two|four|five|poison)\.txt$/.test(file)), ['five.txt', 'one.txt', 'two.txt']);
  assert.equal(git('show', `${verifiedHead}:package-lock.json`), lock('0.25.0').trim());
  const status = cli(['status'], { expect: 0 });
  assert.deepEqual(status.byState, { LANDED: 5, REPAIR: 1 });
  assert.deepEqual([status.frontier.verifiedHead, status.frontier.candidateHead], [verifiedHead, verifiedHead]);
  inStore((store) => {
    assert.equal(store.getClaim('BREAK').state, 'REPAIR');
    assert.deepEqual(store.listAdmissions({ unpromotedOnly: true }), []);
    // The evicted change left the journal; the floor was the bump, with two changes of this batch below it.
    assert.deepEqual(store.listAdmissions().map((row) => row.changeId).slice(1), [changes.ONE, changes.TWO, changes.BUMP, changes.TAIL]);
  });
  // Rent: the tip is the observation (a FAIL is a catch); green on the promoted tree extends the streak.
  assert.deepEqual(rent('P-GUARD'), { runs: 2, catches: 1, greens: 0, red: true });
  assert.deepEqual(rent('P-ONE'), { runs: 1, catches: 0, greens: 1, red: false });
  assert.deepEqual(rent('P-BREAK'), { runs: 1, catches: 0, greens: 0, red: false }, 'green at the tip, but not part of what was promoted');

  // The same regression alone: nothing survives, and the JSON result still carries the witness.
  fix('AGAIN', 'test -f six.txt', 'six.txt');
  changes.AGAIN = land('AGAIN', { 'six.txt': '6\n', 'poison.txt': 'x\n' });
  const refusedRun = run(['promote', '--json'], { expect: 1 });
  assert.equal(refusedRun.stderr, '', 'under --json nothing is streamed: stdout is the result');
  const refused = JSON.parse(refusedRun.stdout);
  assert.deepEqual([refused.advancedTo, refused.promotedIds, refused.conflicts], [null, [], [{ changeIds: [changes.AGAIN], reason: 'verification-failed' }]]);
  assert.deepEqual(refused.tipFailures.map((f) => [f.claimId, f.probeId, f.verdict, f.diagnostic]), [['GUARD', 'P-GUARD', 'FAIL', 'Error: poison.txt present']]);
  assert.ok(fs.existsSync(refused.tipFailures[0].witnessPath));
  assert.deepEqual(rent('P-GUARD'), { runs: 3, catches: 2, greens: 0, red: true });
  assert.equal(rent('P-ONE').greens, 1, 'no promotion, no streak');

  // The host install drifts from the tip: nothing can be observed, so the promotion is deferred, with why.
  write('package-lock.json', lock('0.24.0'));
  const deferredRun = run(['promote'], { expect: 1 });
  const deferredLines = deferredRun.stdout.trimEnd().split('\n');
  assert.equal(deferredLines[0], 'PROMOTION DEFERRED (UNKNOWN / INFRA)');
  assert.equal(deferredLines.length, 6, 'one line per standing probe that could not be observed');
  for (const line of deferredLines.slice(1)) assert.match(line, /^ {2}TIP FAIL \[\w+\/P-\w+\]: .*dependency drift: package-lock\.json/);
  assert.deepEqual(deferredRun.stderr.trimEnd().split('\n').sort(), deferredLines.slice(1).sort());
  const deferred = cli(['promote'], { expect: 1 });
  assert.deepEqual([deferred.infraBlocked, deferred.conflicts[0].reason, deferred.tipFailures.length], [true, 'verification-unknown', 5]);
  assert.ok(deferred.tipFailures.every((f) => f.verdict === 'UNKNOWN'));
  assert.equal(cli(['status']).frontier.verifiedHead, verifiedHead, 'a deferred promotion moves nothing');
});

test('C4 · the red set and the epoch floor keep the search to four trials, and one evicted change costs one probe run per trial', (t) => {
  const { repo, cli, build, write } = makeRepo(t, { 'package-lock.json': lock('0.24.0'), 'base.txt': 'stable\n' });
  fs.mkdirSync(path.join(repo, 'node_modules/esbuild'), { recursive: true });
  const land = (id, probe, reads, edits) => {
    cli(['fix', '--id', id, '--probe', probe, ...(reads ? ['--reads', reads] : [])], { expect: 0 });
    build(id, edits);
    return cli(['admit', '--claim', id, '--allow-green-base'], { expect: 0 }).changeId;
  };
  land('GUARD', 'grep -q stable base.txt && test ! -e poison.txt', null, { 'guard.txt': 'g\n' });
  cli(['promote'], { expect: 0 });
  const ids = [land('ONE', 'test -f one.txt', 'one.txt', { 'one.txt': '1\n' }), land('TWO', 'test -f two.txt', 'two.txt', { 'two.txt': '2\n' })];
  write('package-lock.json', lock('0.25.0'));
  ids.push(land('BUMP', 'grep -q 0.25.0 package-lock.json', 'package-lock.json', { 'package-lock.json': lock('0.25.0') }));
  const culprit = land('BREAK', 'test -f four.txt', 'four.txt', { 'four.txt': '4\n', 'poison.txt': 'x\n' });
  ids.push(land('TAIL', 'test -f five.txt', 'five.txt', { 'five.txt': '5\n' }));

  const promoted = cli(['promote'], { expect: 0 });
  assert.deepEqual([promoted.promotedIds, promoted.conflicts], [ids, [{ changeIds: [culprit], reason: 'verification-failed' }]]);
  assert.deepEqual([promoted.infraBlocked, promoted.lockfileEpochBlocked], [undefined, undefined], 'no trial entered the old epoch');
  assert.deepEqual(promoted.tipFailures.map((f) => [f.claimId, f.probeId]), [['GUARD', 'P-GUARD']]);
  // tip (6 probes cold) -> the floor prefix (GUARD) -> the prefix with the regression (GUARD) -> the
  // survivor tip (GUARD cold, the four survivors from the session). Halving from the base instead
  // would have asked a prefix of the old epoch first, which no install can answer.
  const { trials, probeRuns, sessionCacheHits } = promoted.certificationStats;
  assert.deepEqual({ trials, probeRuns, sessionCacheHits }, { trials: 4, probeRuns: 9, sessionCacheHits: 4 });
});

const PACK_SRC = 'export function compileContextPack({ store, claim, role = "builder" }) {\n  return { store, claim, role };\n}\nexport const renamedLater = 1;\n';
const CALLER_SRC = "import { compileContextPack } from './pack.mjs';\nexport const run = (claim) => compileContextPack({ claim });\nexport const again = (claim) => compileContextPack({ claim, role: 'prober' });\n";

function contextRepo(t) {
  const fx = makeRepo(t, { 'src/pack.mjs': PACK_SRC, 'src/cli.mjs': CALLER_SRC });
  const { cli } = fx;
  cli(['contract', 'freeze', '--id', 'C-PACK', '--owns', 'src/pack.mjs'], { expect: 0 });
  cli(['intent', 'add', '--id', 'D-PACK', '--word', 'W-1', '--kind', 'goal', '--scope', 'src/pack.mjs', '--text', 'packs stay commit-pinned'], { expect: 0 });
  cli(['fix', '--id', 'PACK-CLAIM', '--title', 'Pack carries its seams', '--scope', 'src/pack.mjs', '--contracts', 'C-PACK', '--decisions', 'D-PACK',
    '--probe', 'grep -q seams src/pack.mjs', '--holdout-probe', 'grep -q SECRET-EDGE-CASE src/pack.mjs', '--reads', 'src/pack.mjs'], { expect: 0 });
  return fx;
}

test('C4 · where locates a symbol, a claim and a probe in under 150 tokens and redacts a holdout for a builder', (t) => {
  const { run, cli, write, baseSha } = contextRepo(t);

  const symbol = cli(['where', 'compileContextPack'], { expect: 0 });
  assert.deepEqual([symbol.found, symbol.kind, symbol.query], [true, 'symbol', 'compileContextPack']);
  assert.deepEqual(symbol.definitions.map((d) => [d.file, d.line, d.exported]), [['src/pack.mjs', 1, true]]);
  assert.match(symbol.definitions[0].signature, /^export function compileContextPack\(/);
  assert.deepEqual(symbol.callers.map((c) => `${c.file}:${c.line}`), ['src/cli.mjs:1', 'src/cli.mjs:2', 'src/cli.mjs:3']);
  assert.deepEqual([symbol.contracts, symbol.claims, symbol.decisions], [['C-PACK'], ['PACK-CLAIM'], ['D-PACK']]);
  assert.deepEqual(symbol.probes, [{ id: 'P-PACK-CLAIM', surface: 'cli' }], 'the default role is builder: no holdout');
  assert.deepEqual(cli(['where', '--query', 'compileContextPack'], { expect: 0 }), symbol, '--query is the positional');

  const text = run(['where', 'compileContextPack'], { expect: 0 }).stdout.trimEnd();
  assert.deepEqual(text.split('\n'), [
    'WHERE compileContextPack [symbol]',
    'DEF: src/pack.mjs:1 export function compileContextPack({ store, claim, role = "builder" })',
    'CALLERS: src/cli.mjs:1, src/cli.mjs:2, src/cli.mjs:3',
    'CONTRACTS: C-PACK',
    'CLAIMS/PROBES: PACK-CLAIM / P-PACK-CLAIM',
    'DECISIONS: D-PACK',
  ]);
  assert.ok(estimateTokens(text) < 150);

  // A claim id and a probe id resolve before code names do.
  const claim = cli(['where', 'PACK-CLAIM'], { expect: 0 });
  assert.deepEqual([claim.kind, claim.claims, claim.contracts, claim.decisions], ['claim', ['PACK-CLAIM'], ['C-PACK'], ['D-PACK']]);
  assert.ok(claim.definitions.some((d) => d.file === 'src/pack.mjs'));
  assert.deepEqual([cli(['where', 'P-PACK-CLAIM'], { expect: 0 }).kind, cli(['where', 'P-PACK-CLAIM']).claims], ['probe', ['PACK-CLAIM']]);

  // A builder learns that the holdout exists, and nothing else about it.
  const hidden = run(['where', 'P-PACK-CLAIM-holdout', '--json'], { expect: 0 });
  assert.deepEqual(JSON.parse(hidden.stdout), {
    found: true, kind: 'probe', query: 'P-PACK-CLAIM-holdout', definitions: [], callers: [], contracts: [], claims: [], decisions: [],
    redactedHoldout: true, probes: [{ id: 'P-PACK-CLAIM-holdout', holdout: true, redacted: true }],
  });
  const hiddenText = run(['where', 'P-PACK-CLAIM-holdout', '--role', 'builder'], { expect: 0 }).stdout;
  assert.equal(hiddenText, 'WHERE P-PACK-CLAIM-holdout [probe]: holdout probe, redacted for role builder\n');
  for (const out of [hidden.stdout, hiddenText, JSON.stringify(claim), text]) assert.doesNotMatch(out, /SECRET-EDGE-CASE/);
  for (const role of ['prober', 'lead']) {
    const cleared = cli(['where', 'P-PACK-CLAIM-holdout', '--role', role], { expect: 0 });
    assert.deepEqual([cleared.redactedHoldout, cleared.probes, cleared.claims], [undefined, [{ id: 'P-PACK-CLAIM-holdout', surface: 'cli', holdout: true }], ['PACK-CLAIM']]);
    assert.match(run(['where', 'PACK-CLAIM', '--role', role], { expect: 0 }).stdout, /^CLAIMS\/PROBES: PACK-CLAIM \/ P-PACK-CLAIM, P-PACK-CLAIM-holdout \(holdout\)$/m);
  }

  // The working tree by default, a commit with --base; nothing found is exit 1, in both formats.
  write('src/pack.mjs', PACK_SRC.replace('renamedLater', 'renamedNow'));
  assert.equal(cli(['where', 'renamedNow'], { expect: 0 }).definitions[0].line, 4);
  assert.deepEqual([cli(['where', 'renamedNow', '--base', baseSha], { expect: 1 }).found, cli(['where', 'renamedLater', '--base', 'HEAD'], { expect: 0 }).found], [false, true]);
  assert.equal(run(['where', 'noSuchSymbolAnywhere'], { expect: 1 }).stdout, 'WHERE noSuchSymbolAnywhere: not found (no symbol, claim or probe matches)\n');
  assert.match(run(['where'], { expect: 1 }).stderr, /where requires a <query>/);
  assert.match(run(['where', 'x', '--role', 'owner'], { expect: 1 }).stderr, /Invalid --role: owner \(expected builder, prober or lead\)/);
  assert.match(run(['where', 'x', '--frobnicate'], { expect: 2 }).stderr, /Unknown flag for 'where': --frobnicate/);

  // However many callers and claims there are, the answer stays under 150 tokens and says what it cut.
  const callers = Array.from({ length: 40 }, (_, i) => `export const callSiteNumber${i} = () => compileContextPack({ claim: ${i} });`);
  write('src/pack.mjs', PACK_SRC);
  write('src/deeply/nested/directory/with-a-long-name/consumer.mjs', ["import { compileContextPack } from '../../../../pack.mjs';", ...callers].join('\n') + '\n');
  for (let i = 0; i < 8; i++) cli(['fix', '--id', `WIDE-CLAIM-WITH-A-LONG-IDENTIFIER-${i}`, '--scope', 'src/pack.mjs', '--probe', 'true'], { expect: 0 });
  const wide = run(['where', 'compileContextPack'], { expect: 0 }).stdout.trimEnd();
  assert.ok(estimateTokens(wide) < 150, `${estimateTokens(wide)} tokens:\n${wide}`);
  assert.equal(wide.split('\n').length, 6);
  assert.match(wide, /^CALLERS: .* \+\d+$/m);
  assert.match(wide, /^CLAIMS\/PROBES: .* \+\d+ \/ .* \+\d+$/m);
  assert.equal(cli(['where', 'compileContextPack']).callers.length, 44, 'the JSON answer is complete');
});

test('C4 · pack and dispatch carry the @SEAMS map of the claim scope in the task, and the cacheable prefix does not move', (t) => {
  const { repo, run, cli, write, inStore, baseSha } = contextRepo(t);
  const seams = '## Architecture Seams (@SEAMS)';

  const pack = cli(['pack', '--claim', 'PACK-CLAIM'], { expect: 0 });
  const section = pack.dynamicTask.slice(pack.dynamicTask.indexOf(seams)).split('\n');
  assert.equal(section[0], seams);
  // The scope exports compileContextPack; src/cli.mjs calls it. That is the seam a change of its signature crosses.
  assert.equal(section[1], 'IN  src/pack.mjs:L1 compileContextPack <- src/cli.mjs');
  assert.doesNotMatch(pack.stablePrefix, /@SEAMS/);
  assert.equal(pack.snapshotSha, baseSha);

  // The same pack compiled without the map: an identical prefix, byte for byte, so the prompt cache still hits.
  const bare = inStore((store) => compileContextPack({ store, repoDir: repo, claim: store.getClaim('PACK-CLAIM'), role: 'builder', baseSha }));
  assert.doesNotMatch(bare.dynamicTask, /@SEAMS/);
  assert.deepEqual([pack.prefixHash, pack.stablePrefix], [bare.prefixHash, bare.stablePrefix]);
  assert.match(run(['pack', '--claim', 'PACK-CLAIM'], { expect: 0 }).stdout, /\n---\n# TASK PACK-CLAIM[\s\S]*## Architecture Seams \(@SEAMS\)\nIN {2}src\/pack\.mjs:L1 compileContextPack <- src\/cli\.mjs\n/);

  // The map is read from the commit the pack is pinned to; --worktree reads the working tree instead.
  write('src/extra.mjs', "import { compileContextPack } from './pack.mjs';\nexport const extra = compileContextPack({});\n");
  assert.doesNotMatch(cli(['pack', '--claim', 'PACK-CLAIM']).dynamicTask, /src\/extra\.mjs/);
  const dirty = cli(['pack', '--claim', 'PACK-CLAIM', '--worktree'], { expect: 0 });
  assert.match(dirty.dynamicTask, /IN {2}src\/pack\.mjs:L1 compileContextPack <- src\/cli\.mjs, src\/extra\.mjs/);
  assert.deepEqual([dirty.prefixHash, dirty.snapshotSha], [pack.prefixHash, null]);

  // A claim whose scope has no seam gets no section, and the builder hand-off file carries the same map.
  cli(['fix', '--id', 'DOCS', '--scope', 'notes.txt', '--probe', 'test -f notes.txt'], { expect: 0 });
  assert.doesNotMatch(cli(['pack', '--claim', 'DOCS']).dynamicTask, /@SEAMS/);
  const dispatched = cli(['dispatch', '--claim', 'PACK-CLAIM'], { expect: 0 });
  const handoff = fs.readFileSync(dispatched.packFile, 'utf8');
  assert.match(handoff, /## Architecture Seams \(@SEAMS\)\nIN {2}src\/pack\.mjs:L1 compileContextPack <- src\/cli\.mjs\n/);
  assert.doesNotMatch(handoff, /SECRET-EDGE-CASE/);
});

const FLAGS = 'export const left = true;\nexport const right = false;\n';
const LEFT_TEST = "import { left } from '../src/flags.mjs';\nif (!left) process.exit(1);\n";
const RIGHT_TEST = "import { right } from '../src/flags.mjs';\nif (right) process.exit(1);\n";
const MERGED_TEST = "import { left, right } from '../src/flags.mjs';\nif (!left || right) process.exit(1);\n";
const MERGE_EDITS = { 'test/left.mjs': null, 'test/right.mjs': null, 'test/merged.mjs': MERGED_TEST };

test('C4 · a --consolidate claim is refused for a product edit or a lost mutant kill, and admitted when the merged test dominates', (t) => {
  const { run, cli, build, inStore } = makeRepo(t, { 'src/flags.mjs': FLAGS, 'test/left.mjs': LEFT_TEST, 'test/right.mjs': RIGHT_TEST });
  const receipts = () => cli(['metrics']).verificationThroughput.totalReceipts;
  // Two standing obligations, each with its own test file.
  cli(['fix', '--id', 'LEFT', '--probe', 'node test/left.mjs'], { expect: 0 });
  cli(['fix', '--id', 'RIGHT', '--probe', 'node test/right.mjs'], { expect: 0 });
  assert.equal(cli(['matrix'], { expect: 0 }).alreadySatisfiedClaimIds.length, 2);
  cli(['promote'], { expect: 0 });

  for (const id of ['SNEAK', 'WEAK', 'MERGE']) {
    const registered = cli(['fix', '--id', id, '--consolidate', '--scope', 'test', '--probe', 'node test/merged.mjs'], { expect: 0 });
    assert.equal(registered.claim.consolidate, true);
  }
  assert.equal(cli(['claim', 'add', '--id', 'BY-HAND', '--probes', 'P-MERGE', '--consolidate'], { expect: 0 }).consolidate, true);
  assert.equal(inStore((store) => store.getClaim('LEFT').consolidate), false);

  // 1. The consolidation also "tidies" a product file. Certain from the diff: refused before a probe or a mutant runs.
  build('SNEAK', { ...MERGE_EDITS, 'src/flags.mjs': FLAGS + '// tidied\n' });
  const before = receipts();
  const sneak = cli(['admit', '--claim', 'SNEAK'], { expect: 1 });
  assert.deepEqual([sneak.admitted, sneak.reason, sneak.modifiedSourceFiles, sneak.state, sneak.repairBudgetRemaining],
    [false, 'source-modified-in-test-consolidation', ['src/flags.mjs'], 'REPAIR', 0]);
  assert.match(sneak.hint, /Consolidation claim SNEAK is test-only, but the change edits src\/flags\.mjs/);
  assert.equal(receipts(), before, 'a boundary is certain: refused without running a probe');

  // 2. The merged test is green, but it dropped the assertion on `right`: one mutant the old tests killed survives.
  build('WEAK', { ...MERGE_EDITS, 'test/merged.mjs': LEFT_TEST });
  const weak = cli(['admit', '--claim', 'WEAK'], { expect: 1 });
  assert.deepEqual([weak.admitted, weak.reason, weak.lostKills.length, weak.modifiedSourceFiles, weak.state], [false, 'consolidation-dominance-failed', 1, [], 'REPAIR']);
  assert.match(weak.hint, /Consolidation lost 1 of 2 mutant kill\(s\) the standing probes had: /);
  assert.equal(inStore((store) => store.getClaim('WEAK').lastFailureSummary), weak.hint.split('\n')[0], 'the repair pack says why');
  assert.equal(cli(['status']).frontier.candidateHead, cli(['status']).frontier.verifiedHead, 'neither refusal moved the candidate');

  // 3. One file, both assertions: every mutant that was killed still is.
  build('MERGE', MERGE_EDITS);
  const merged = cli(['admit', '--claim', 'MERGE'], { expect: 0 });
  assert.equal(merged.admitted, true);
  assert.deepEqual(merged.consolidation, { dominated: true, totalMutants: 2, beforeKills: 2, afterKills: 2, gainedKills: 0, zeroRentProbeIds: [] });
  assert.deepEqual(merged.attention.filter((line) => line.startsWith('consolidation')), []);
  // The standing probes follow their assertions into the merged file, and the consolidation lands.
  for (const id of ['P-LEFT', 'P-RIGHT']) inStore((s) => s.putProbe({ ...s.getProbe(id), command: 'node test/merged.mjs' }, { allowSupersede: true }));
  const promoted = cli(['promote'], { expect: 0 });
  assert.deepEqual([promoted.promotedIds, promoted.tipFailures], [[merged.changeId], []]);
  assert.deepEqual(cli(['status']).byState, { MOOT: 2, REPAIR: 2, LANDED: 1, OPEN: 1 });

  // A claim without the flag is not held to dominance, and says nothing about it.
  cli(['fix', '--id', 'PLAIN', '--probe', 'test -f plain.txt'], { expect: 0 });
  build('PLAIN', { 'plain.txt': 'p\n', 'src/flags.mjs': FLAGS + '// a product edit\n' });
  const plain = cli(['admit', '--claim', 'PLAIN'], { expect: 0 });
  assert.deepEqual([plain.admitted, plain.consolidation], [true, undefined]);
  assert.match(run(['fix', '--help'], { expect: 0 }).stdout, /--consolidate\s+Test-only consolidation/);
});

test('C4 · consolidate plans from probe rent, --apply demotes zero-rent probes, a demoted probe is owed only at --full-sweep and a red re-activates it', (t) => {
  const { run, cli, inStore } = makeRepo(t, { 'src/a.mjs': 'export const used = 1;\n', 'README.md': 'Run `self-loop where used`, then `self-loop consolidate`, never `self-loop frobnicate`.\n' });
  const tier = (id) => inStore((store) => store.getProbe(id).tier);
  cli(['intent', 'add', '--id', 'D-KEEP', '--word', 'W-1', '--kind', 'invariant', '--text', 'the export stays', '--probes', 'P-BOUND'], { expect: 0 });
  cli(['probe', 'add', '--id', 'P-BOUND', '--cmd', 'grep -q used src/a.mjs'], { expect: 0 });
  cli(['fix', '--id', 'IDLE', '--probe', 'test -f src/a.mjs'], { expect: 0 });
  cli(['fix', '--id', 'ANCHORED', '--decisions', 'D-KEEP', '--probe', 'grep -q export src/a.mjs'], { expect: 0 });
  cli(['matrix'], { expect: 0 });

  // Before anything was promoted no probe has a streak: the plan names the structure, not the probes.
  const fresh = cli(['consolidate'], { expect: 0 });
  assert.deepEqual([fresh.needed, fresh.demotedProbeIds, fresh.cleanliness.zeroRentCandidateCount], [true, undefined, 0]);
  assert.deepEqual(fresh.proposals.map((p) => [p.kind, p.severity, p.targets]), [
    ['unanchored-claims', 'high', ['IDLE']],
    ['dead-exports', 'medium', [{ file: 'src/a.mjs', symbol: 'used' }]],
    // `where` and `consolidate` are commands the docs may name; `frobnicate` is not.
    ['dead-doc-commands', 'medium', [{ file: 'README.md', command: 'frobnicate' }]],
  ]);
  for (let i = 0; i < 2; i++) assert.equal(cli(['promote'], { expect: 0 }).tipFailures.length, 0);

  // Two green promotions, no catch: zero rent at a threshold of 2, not at the default 5. A probe a live decision binds is never a candidate.
  assert.equal(cli(['consolidate']).cleanliness.zeroRentCandidateCount, 0);
  const plan = cli(['consolidate', '--min-promotes', '2'], { expect: 0 });
  assert.deepEqual(plan.proposals.find((p) => p.kind === 'zero-rent-probes'), { kind: 'zero-rent-probes', severity: 'medium', summary: 'Review probes eligible for demotion', targets: ['P-IDLE', 'P-ANCHORED'] });
  assert.deepEqual([plan.demotedProbeIds, tier('P-IDLE'), tier('P-ANCHORED')], [undefined, 'active', 'active'], 'a plan demotes nothing');
  const text = run(['consolidate', '--min-promotes', '2'], { expect: 0 }).stdout.trimEnd().split('\n');
  assert.match(text[0], /^CONSOLIDATION NEEDED: 4 proposal\(s\) \| cleanliness \d+\.\d% \| 2 zero-rent probe\(s\) after 2 green promotion\(s\)$/);
  assert.ok(text.includes('  [medium] zero-rent-probes (2): Review probes eligible for demotion: P-IDLE, P-ANCHORED'));
  assert.ok(text.includes('  [medium] dead-doc-commands (1): Update obsolete command examples: README.md: frobnicate'));

  const applied = cli(['consolidate', '--min-promotes', '2', '--apply'], { expect: 0 });
  assert.deepEqual(applied.demotedProbeIds, ['P-IDLE', 'P-ANCHORED']);
  assert.deepEqual([tier('P-IDLE'), tier('P-ANCHORED'), tier('P-BOUND')], ['demoted', 'demoted', 'active']);
  assert.deepEqual(cli(['consolidate', '--min-promotes', '2', '--apply']).demotedProbeIds, [], 'idempotent');
  assert.equal(run(['consolidate', '--min-promotes', '2', '--apply'], { expect: 0 }).stdout.trimEnd().split('\n').at(-1), '  DEMOTED: none');
  const { cleanliness } = cli(['metrics']);
  assert.deepEqual([cleanliness.activeStandingProbes, cleanliness.demotedProbes, cleanliness.zeroRentCandidateCount], [1, 2, 0]);
  assert.match(run(['consolidate', '--min-promotes', '0'], { expect: 1 }).stderr, /Invalid --min-promotes: 0/);

  // Registering a probe again without --tier keeps its tier; --tier sets it, and only to a tier that exists.
  assert.match(run(['probe', 'add', '--id', 'P-IDLE', '--cmd', 'test -f src/gone.mjs'], { expect: 1 }).stderr, /probe-immutable/);
  assert.equal(inStore((s) => s.putProbe({ ...s.getProbe('P-IDLE'), command: 'test -f src/gone.mjs' }, { allowSupersede: true })).tier, 'demoted');
  assert.equal(cli(['fix', '--id', 'NIGHTLY', '--probe', 'true', '--holdout-probe', 'true', '--tier', 'soak'], { expect: 0 }).requiredProbeIds.length, 2);
  assert.deepEqual([tier('P-NIGHTLY'), tier('P-NIGHTLY-holdout')], ['soak', 'soak']);
  assert.equal(cli(['probe', 'add', '--id', 'P-NIGHTLY', '--cmd', 'true', '--tier', 'active'], { expect: 0 }).tier, 'active');
  assert.match(run(['probe', 'add', '--id', 'P-X', '--cmd', 'true', '--tier', 'weekly'], { expect: 1 }).stderr, /Invalid --tier: weekly \(expected active \| demoted \| soak\)/);
  assert.equal(inStore((store) => store.getProbe('P-X')), null);

  // The demoted probe is red now. A routine promotion does not owe it; a full sweep does, says so, and the catch re-activates it.
  const routine = cli(['promote'], { expect: 0 });
  assert.deepEqual([routine.tipFailures, routine.certificationStats.probeRuns], [[], 2], 'only the decision-bound probe was owed: by its claim and by the decision');
  const sweep = cli(['promote', '--full-sweep'], { expect: 1 });
  assert.deepEqual(sweep.tipFailures.map((f) => [f.claimId, f.probeId, f.verdict]), [['IDLE', 'P-IDLE', 'FAIL']]);
  assert.equal(sweep.certificationStats.probeRuns, 4, 'the two demoted probes as well');
  assert.deepEqual([tier('P-IDLE'), tier('P-ANCHORED')], ['active', 'demoted']);
  assert.deepEqual(inStore((store) => [store.getProbeRent('P-IDLE').catches, store.getProbeRent('P-IDLE').consecutive_green_promotes]), [1, 0]);
  assert.equal(cli(['promote'], { expect: 1 }).tipFailures.length, 1, 'active again: owed at every promotion');
  // An amended claim registers its probe again: still demoted.
  cli(['fix', '--id', 'ANCHORED', '--decisions', 'D-KEEP', '--probe', 'grep -q export src/a.mjs', '--allow-amend'], { expect: 0 });
  assert.equal(tier('P-ANCHORED'), 'demoted');
});

const DUP = ['one();', 'two();', 'three();', 'four();', 'five();', 'six();'];

test('C4 · metrics [--json] and status report all four quantities, and the fourth is read from the working tree and the store', (t) => {
  const { run, cli } = makeRepo(t, {
    'src/a.mjs': ['export const used = 1;', ...DUP, 'export const unused = 2;'].join('\n') + '\n',
    'src/b.mjs': ["import { used } from './a.mjs';", ...DUP, 'const local = used;'].join('\n') + '\n',
  });
  const clean = cli(['metrics'], { expect: 0 });
  assert.deepEqual(Object.keys(clean), ['verificationThroughput', 'intentBitrate', 'contractGraphWidth', 'cleanliness']);
  // No claim, no decision, no probe: only the structure counts, and it has one duplicate block and one dead export.
  assert.deepEqual(clean.cleanliness, {
    anchoredClaims: 0, unanchoredClaims: 0, anchoredObligationRatio: 1, activeStandingProbes: 0, demotedProbes: 0, soakProbes: 0, zeroRentCandidateCount: 0,
    duplicateBlockCount: 1, deadExportCount: 1, waveNamedTestFileCount: 0, top3MonolithShare: 1, deadDocCommandCount: 0, scopedDecisionRatio: 1, cleanlinessScore: 0.95,
  });

  cli(['intent', 'add', '--id', 'D-GOAL', '--word', 'W-1', '--kind', 'goal', '--text', 'ship the thing'], { expect: 0 });
  cli(['fix', '--id', 'ANCHORED', '--decisions', 'D-GOAL', '--probe', 'true'], { expect: 0 });
  cli(['fix', '--id', 'ORPHAN', '--probe', 'true'], { expect: 0 });
  cli(['probe', 'add', '--id', 'P-OLD', '--cmd', 'true', '--tier', 'demoted'], { expect: 0 });
  cli(['probe', 'add', '--id', 'P-NIGHTLY', '--cmd', 'true', '--tier', 'soak'], { expect: 0 });
  const { cleanliness: c, ...three } = cli(['metrics'], { expect: 0 });
  assert.deepEqual([c.anchoredClaims, c.unanchoredClaims, c.anchoredObligationRatio, c.activeStandingProbes, c.demotedProbes, c.soakProbes], [1, 1, 0.5, 2, 1, 1]);
  // (anchored 0.5 + scoped decisions 1 + structure 0.8 + no dead doc command 1) / 4
  assert.equal(c.cleanlinessScore, 0.825);
  assert.deepEqual([three.verificationThroughput.totalReceipts, three.intentBitrate.liveDecisions, three.contractGraphWidth.readyNowIds], [0, 1, ['ANCHORED', 'ORPHAN']]);

  const text = run(['metrics'], { expect: 0 }).stdout.trimEnd().split('\n');
  assert.equal(text[0], '=== Self-Loop v3.7 · Four First-Principles Quantities ===');
  assert.match(text[1], /^1\. Verification Throughput : 0 receipt\(s\) \(0 pass \| 0 fail \| 0 unknown\) /);
  assert.match(text[2], /^2\. Intent Channel Bitrate  : 0\/1 live decision\(s\) executable \(0\.0%\) /);
  assert.match(text[3], /^3\. Contract Graph Width    : max width 2 \| depth 1 /);
  assert.equal(text[4], '4. Cleanliness (Anti-Rot)  : score 82.5% (1/2 anchored, 2 active / 1 demoted probe(s), 1 dup block(s), 1 dead export(s))');
  assert.equal(text.length, 5);

  const status = run(['status'], { expect: 0 }).stdout.trimEnd().split('\n');
  assert.deepEqual(status.map((line) => line.split(':')[0].trim()),
    ['=== Self-Loop v3.7 ===', 'Verified Head', 'Candidate Head', 'Claims', 'Efficiency', 'Work Eliminated', 'Anti-Nitpick', 'Physics (4Q)']);
  assert.match(status.at(-1), /^Physics \(4Q\) {4}: verify 0 probes\/s \(median 0ms, zero-retest 0\.0%\) \| intent 0\.0% executable \(0 assumed\) \| width 2 \(0 frozen contract\(s\)\) \| clean 82\.5% \(1 dup, 1 demoted\)$/);
  // The machine-readable status is the store's snapshot, as before.
  assert.deepEqual([cli(['status']).totalClaims, cli(['status']).cleanliness], [2, undefined]);

  const help = run(['help'], { expect: 0 }).stdout.split('\n');
  assert.equal(help[0], 'Self-Loop v3.7 — Deterministic Oracle & Incremental Behavioral Claim Engine');
  for (const cmd of ['where', 'consolidate', 'metrics']) assert.ok(help.some((line) => line.startsWith(`  self-loop ${cmd} `)), cmd);
  assert.match(run(['metrics', '--help'], { expect: 0 }).stdout, /four first-principles quantities: verification throughput, intent bitrate, contract graph width & cleanliness/);
  assert.match(run(['promote', '--help'], { expect: 0 }).stdout, /--full-sweep\s+Also certify demoted and soak probes/);
});

test('C4 · init names the install a lockfile implies and writes it into probe.setup only with --auto-setup', (t) => {
  const { cli, run, write, stateDir } = makeRepo(t, { 'package.json': '{"name":"app"}\n' });
  const config = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'config.json'), 'utf8'));
  // No lockfile: nothing to suggest, nothing to write.
  const none = cli(['init', '--auto-setup'], { expect: 0 });
  assert.deepEqual([none.suggestedSetup, none.setupApplied, config().probe.setup], [undefined, false, undefined]);
  assert.match(run(['init', '--auto-setup'], { expect: 0 }).stdout, /\n {2}probe\.setup unchanged: no pnpm-lock\.yaml, yarn\.lock or package-lock\.json here$/m);

  write('package-lock.json', lock('0.25.0'));
  const deps = { id: 'deps', command: 'npm ci --prefer-offline --no-audit --no-fund', reads: ['package-lock.json', 'package.json'], outputs: ['node_modules'] };
  // A plain init says what it would declare and leaves the profile alone.
  const plain = cli(['init'], { expect: 0 });
  assert.deepEqual([plain.suggestedSetup, plain.setupApplied, config().probe], [deps, undefined, { gitRefs: ['refs/tags/*'] }]);
  const applied = cli(['init', '--auto-setup', '--timeout-ms', '90000'], { expect: 0 });
  assert.deepEqual([applied.suggestedSetup, applied.setupApplied], [deps, true]);
  assert.deepEqual(config().probe, { gitRefs: ['refs/tags/*'], timeoutMs: 90000, setup: [deps] });
  assert.match(run(['init', '--auto-setup'], { expect: 0 }).stdout, /\n {2}probe\.setup: deps = npm ci --prefer-offline --no-audit --no-fund \(builds node_modules per commit\)$/m);
  assert.deepEqual(config().probe.setup, [deps], 'idempotent');

  // A setup that already builds node_modules is the owner's choice: it is kept, next to the others.
  const custom = { id: 'vendored', command: 'tar xf vendor/node_modules.tar', reads: ['vendor'], outputs: ['node_modules'] };
  const build = { id: 'contracts', command: 'npm run build', reads: ['src'], outputs: ['dist'] };
  fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({ ...config(), probe: { ...config().probe, setup: [build, custom] } }));
  assert.equal(cli(['init', '--auto-setup'], { expect: 0 }).setupApplied, false);
  assert.deepEqual(config().probe.setup, [build, custom]);
  fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({ ...config(), probe: { ...config().probe, setup: [build] } }));
  assert.equal(cli(['init', '--auto-setup'], { expect: 0 }).setupApplied, true);
  assert.deepEqual(config().probe.setup, [build, deps]);
});

const PROVIDER = 'export function render(title) {\n  return title;\n}\n';
const PROVIDER_V2 = 'export function render({ title }) {\n  return title;\n}\n';
const PROVIDER_COMPATIBLE = 'export function render(title, options = {}) {\n  return options.upper ? title.toUpperCase() : title;\n}\n';
const CONSUMER = "import { render } from './provider.mjs';\nif (render('x') !== 'x') process.exit(1);\n";

test('C4 · admit re-observes an unpromoted sibling across a changed export seam: a merge both probes pass alone is refused free of charge', (t) => {
  const { cli, build, inStore, run } = makeRepo(t, { 'provider.mjs': PROVIDER, 'notes.txt': '0\n' });
  cli(['fix', '--id', 'CONSUMER', '--scope', 'consumer.mjs', '--reads', 'consumer.mjs,provider.mjs', '--probe', 'node consumer.mjs'], { expect: 0 });
  cli(['fix', '--id', 'PROVIDER', '--scope', 'provider.mjs', '--reads', 'provider.mjs', '--probe', 'grep -q "{ title }" provider.mjs'], { expect: 0 });
  cli(['fix', '--id', 'NOTES', '--scope', 'notes.txt', '--reads', 'notes.txt', '--probe', 'grep -q ready notes.txt'], { expect: 0 });
  // Three builders on one base. The consumer calls render(title); the provider changes its signature.
  build('CONSUMER', { 'consumer.mjs': CONSUMER });
  const providerTree = build('PROVIDER', { 'provider.mjs': PROVIDER_V2 });
  build('NOTES', { 'notes.txt': 'ready\n' });
  const consumer = cli(['admit', '--claim', 'CONSUMER'], { expect: 0 });
  // An unrelated sibling has no seam with the consumer: nothing is observed twice.
  const notes = cli(['admit', '--claim', 'NOTES'], { expect: 0 });
  assert.deepEqual([notes.admitted, notes.seamChecked], [true, undefined]);

  // The files are disjoint, so the merge is clean and the provider's own probe is green on it.
  const refused = cli(['admit', '--claim', 'PROVIDER'], { expect: 1 });
  assert.deepEqual([refused.admitted, refused.reason, refused.brokenSibling, refused.state, refused.repairBudgetRemaining], [false, 'seam-regression', 'CONSUMER', 'ARMED', 1]);
  assert.deepEqual(refused.seams, [{ symbol: 'render', providerFile: 'provider.mjs', consumerFile: 'consumer.mjs', direction: 'A->B' }]);
  assert.match(refused.hint, /^Seam regression: CONSUMER is red on the tree this change integrates into \(provider\.mjs:render used by consumer\.mjs\)\n.*self-loop dispatch --claim PROVIDER --reset$/);
  assert.equal(cli(['status']).frontier.candidateHead, notes.newCandidateHead, 'the candidate head did not move');
  assert.equal(inStore((store) => store.getClaim('CONSUMER').state), 'PROVEN');

  // Rebuilt on the head that has the consumer: still the same break, caught on the fast-forward too.
  fs.rmSync(providerTree, { recursive: true, force: true });
  build('PROVIDER', { 'provider.mjs': PROVIDER_V2 }, ['--reset']);
  const again = cli(['admit', '--claim', 'PROVIDER'], { expect: 1 });
  assert.deepEqual([again.reason, again.brokenSibling, again.state, again.repairBudgetRemaining], ['seam-regression', 'CONSUMER', 'ARMED', 1]);
  assert.deepEqual(cli(['status']).byState, { PROVEN: 2, ARMED: 1 });

  // A signature the consumer still fits: the seam is crossed, the sibling is observed green, the change is admitted.
  cli(['fix', '--id', 'PROVIDER', '--scope', 'provider.mjs', '--reads', 'provider.mjs', '--probe', 'grep -q "options = {}" provider.mjs', '--allow-amend'], { expect: 0 });
  build('PROVIDER', { 'provider.mjs': PROVIDER_COMPATIBLE }, ['--reset']);
  const admitted = cli(['admit', '--claim', 'PROVIDER'], { expect: 0 });
  assert.deepEqual([admitted.admitted, admitted.seamChecked], [true, ['CONSUMER']]);
  const promoted = cli(['promote'], { expect: 0 });
  assert.deepEqual([promoted.promotedIds, promoted.tipFailures], [[consumer.changeId, notes.changeId, admitted.changeId], []]);
});
