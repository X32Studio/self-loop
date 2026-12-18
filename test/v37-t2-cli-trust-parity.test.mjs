import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTempGitRepoFixture } from './helpers/repo-fixture.mjs';
import { cleanGitEnv } from '../src/schema.mjs';
import { ownerFrame } from '../src/intent.mjs';
import { openStore } from '../src/store.mjs';

const checkout = fileURLToPath(new URL('../', import.meta.url));
const charter = {
  id: 'C-JOBS', claims: ['A', 'B'], scope: ['src/queue.mjs'],
  scene: 'When src/queue.mjs loses its connection, retry delivery after 500 ms',
  fence: 'Never overwrite data/pending.csv',
  verify: 'Run node --test test/redelivery.test.mjs and observe a single receipt',
};
const claims = ['A', 'B'].map(id => ({ id, probe: 'test -f README.md' }));

function fixture(t) {
  const fx = createTempGitRepoFixture(t, {
    'src/queue.mjs': 'export function deliverJob() {}',
    'test/helpers/jobs.mjs': "import { deliverJob } from '../../src/queue.mjs'; export const send = () => deliverJob();",
    'README.md': 'Transport', 'src/other.mjs': 'export const other = 0;',
  });
  const { root, repoDir, write } = fx;
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const env = cleanGitEnv({ HOME: home, SELF_LOOP_OWNER_KEY: path.join(home, 'owner.key') });
  const state = path.join(repoDir, '.warp');
  // The real passwd home takes precedence over HOME for an enrolled user.
  // Isolate that home too, so the tests never append to a developer's ledger.
  const sandboxHome = "import os from 'node:os';const user=os.userInfo();os.userInfo=()=>({...user,homedir:process.env.HOME})";
  function run(args, status = 0, input = '') {
    const result = spawnSync(process.execPath, ['--no-warnings', '--import=data:text/javascript,' + encodeURIComponent(sandboxHome),
      path.join(checkout, 'src/cli.mjs'), ...args], { cwd: repoDir, env, encoding: 'utf8', input });
    assert.equal(result.status, status, [args.join(' '), result.stdout, result.stderr].join('\n'));
    return result.stdout.trim();
  }
  const json = (args, status) => JSON.parse(run([...args, '--json'], status));
  const intent = (...args) => json(['intent', ...args]);
  const file = (name, data) => { write(name, JSON.stringify(data)); return name; };
  const draft = () => intent('charter', '--file', file('draft.json', charter));
  const wave = (plan, status) => json(['wave', '--file', file('plan.json', plan)], status);
  const enforce = () => file('.warp/config.json', { intent: { gate: 'enforce' } });
  const hook = payload => run(['hook', 'pre-tool'], 0, JSON.stringify({ cwd: repoDir, ...payload }));
  const prompt = data => assert.equal(run(['hook', 'user-prompt'], 0, JSON.stringify(data)), '');
  const fix = (id, risk = '0.2', status) => json(['fix', '--id', id, '--risk', risk, '--probe', 'test -f README.md'], status);
  const inspect = fn => {
    const db = openStore(state);
    try { return fn(db); } finally { db.close(); }
  };
  return { ...fx, home, env, state, run, json, intent, file, draft, wave, enforce, hook, prompt, fix, inspect };
}

test('sense is read-only, repairs ASR and respects both advisory and structural blast', t => {
  const { intent, state } = fixture(t);
  const sense = (...args) => intent('sense', '--text', '老板的行道的比特币', ...args);
  const r = sense('--route', 'R2', '--scope', 'src/queue.mjs');
  assert.equal(r.normalized, '老板信道的比特率');
  assert.ok(r.needsProbe && r.probe.anchor);
  for (const kind of ['hot-file', 'seam', 'fixture']) assert.ok(r.hints.some(h => h.kind === kind), kind);
  assert.equal(sense('--route', 'X').path, 'X');
  assert.equal(sense('--route', 'X', '--claims', '2').path, 'Y');
  assert.equal(sense('--route', 'FAST', '--risk', '0.7').sealAs, 'assumed');
  assert.equal(fs.existsSync(state), false);
});

test('recon includes visible failures, frozen contracts and decisions but hides holdouts', t => {
  const { intent, inspect, json } = fixture(t);
  json(['contract', 'freeze', '--id', 'C-Q', '--owns', 'src/queue.mjs']);
  intent('add', '--id', 'D-Q', '--text', 'queue delivery', '--word', 'W-Q');
  inspect(db => {
    for (const holdout of [true, false]) {
      const id = holdout ? 'HIDDEN' : 'VISIBLE';
      db.putProbe({ id, command: 'false', holdout });
      db.putClaim({ id, requiredProbeIds: [id], lastFailureSummary: id + ' queue timeout' });
    }
  });
  const hints = JSON.stringify(intent('sense', '--text', 'queue timeout bug').hints);
  for (const token of ['VISIBLE', 'D-Q', 'C-Q']) assert.ok(hints.includes(token), hints);
  assert.doesNotMatch(hints, /HIDDEN/);
});

test('probe checks anchored dilemmas and rejects questionnaires, indistinct options and long samples', t => {
  const { intent, file, json } = fixture(t);
  const options = 'Retry in 10 ms|Show a Cancel button';
  assert.ok(intent('probe', '--text', 'src/queue.mjs is offline', '--options', options, '--dilemma', 'Keep 1 pending job in data/jobs.csv?').ok);
  const bad = (prompt, a, b) => json(['intent', 'probe', '--file', file('probe.json',
    { kind: 'ab-sample', prompt, options: [{ label: 'A', text: a }, { label: 'B', text: b }] })], 1).problems;
  assert.ok(bad('Please describe your requirements', '', 'B').includes('abstract-questionnaire'));
  assert.ok(bad('Choose', 'Retry in 10 ms', 'Cancel button').includes('no-concrete-anchor'));
  assert.ok(bad('src/queue.mjs', 'Retry in 10 ms', 'Retry in 10 ms').includes('options-indistinct'));
  assert.ok(bad('src/queue.mjs', '1\n2\n3\n4\n5\n6', 'Cancel button').includes('option-A-longer-than-5-lines'));
});

test('a MACed prompt answering the rendered code seals before registration and links both claims', t => {
  const { intent, prompt, repoDir, wave, inspect, state, json } = fixture(t);
  const d = intent('charter', '--id', charter.id, '--scene', charter.scene, '--verify', charter.verify,
    '--fence', charter.fence, '--claims', 'A,B', '--text', 'retry delivery');
  assert.ok(d.text.includes('#' + d.code));
  prompt({ cwd: repoDir, prompt: 'yes #' + d.code });
  const seal = intent('seal', '--charter', d.charterId, '--word', 'OW-1');
  assert.equal(seal.status, 'sealed');
  assert.equal(wave({ claims }).intentGate.status, 'sealed');
  assert.ok(fs.readFileSync(path.join(state, 'NORTH_STAR.md'), 'utf8').includes(d.code));
  assert.ok(inspect(db => db.listClaims().every(c => c.goalDecisionIds.includes(seal.decisionId))));
  assert.equal(json(['run']).prerequisiteBlocked, undefined);
  assert.deepEqual(inspect(db => db.listClaims().map(c => c.state)), ['MOOT', 'MOOT']);
  assert.equal(intent('audit').charters.at(-1).status, 'settled');
});

test('host signature is verified against the pinned key, ignoring trust embedded in an event', t => {
  const { draft, file, write, json, intent } = fixture(t);
  const keys = generateKeyPairSync('ed25519');
  write('.git/warp-owner.pub', keys.publicKey.export({ type: 'spki', format: 'pem' }));
  const { charterId, digest, presentedSeq } = draft();
  const word = { role: 'owner', text: 'yes', seq: 1, wordId: 'HW-1' };
  const args = ['seal', '--charter', charterId, '--file', file('event.json', { ...word, trust: { tier: 'unenrolled' } })];
  assert.equal(json(['intent', ...args], 1).reason, 'host-signature-refused');
  const frame = ownerFrame({ charterId, digest, presentedSeq }, word);
  file('event.json', { ...word, signature: sign(null, Buffer.from(frame), keys.privateKey).toString('base64') });
  assert.equal(intent(...args).trustTier, 'host-signed');
});

test('wave never self-seals and refuses before any configuration, decisions or claims', t => {
  const { wave, enforce, inspect, state } = fixture(t);
  enforce();
  const plan = { claims, charter: { ...charter, status: 'sealed' }, trust: { enforced: false },
    probe: { timeoutMs: 4 }, decisions: [{ id: 'D', text: 'yes' }], probes: [{ id: 'P', cmd: 'true' }] };
  assert.equal(wave(plan, 1).reason, 'intent-gate');
  assert.deepEqual(inspect(db => [db.listClaims(), db.listDecisions(), db.listProbes()]), [[], [], []]);
  assert.ok(!JSON.parse(fs.readFileSync(path.join(state, 'config.json'))).probe);
});

test('fix and claim add share a batch until the next authentic owner word', t => {
  const { fix, enforce, json, prompt, repoDir, inspect } = fixture(t);
  enforce();
  assert.equal(fix('R', '0.9', 1).reason, 'intent-gate');
  fix('A');
  assert.deepEqual(fix('B', '0.2', 1).intentGate.batch, ['A']);
  assert.ok(!inspect(db => db.getProbe('P-B')));
  const add = ['claim', 'add', '--id', 'B', '--probes', 'P-A'];
  assert.equal(json(add, 1).reason, 'intent-gate');
  prompt({ prompt: 'Please continue with delivery', cwd: repoDir });
  assert.equal(json(add).id, 'B');
  prompt({ prompt: 'Switch to the contract', cwd: repoDir });
  assert.equal(json(['claim', 'add', '--id', 'C', '--probes', 'P-A', '--allow-contract-update'], 1).reason, 'intent-gate');
});

test('a second single-claim wave cannot bypass enforcement', t => {
  const { wave, enforce } = fixture(t);
  enforce();
  wave({ claims: [claims[0]] });
  assert.deepEqual(wave({ steps: [claims[1]] }, 1).intentGate.batch, ['A']);
});

test('unenrolled waves report unsealed and high-risk dispatch stops on enrollment', t => {
  const { wave, enforce, json, state } = fixture(t);
  assert.equal(wave({ claims: [{ ...claims[0], risk: 0.9 }] }).intentGate.status, 'unsealed');
  enforce();
  assert.equal(json(['dispatch', '--claim', 'A'], 1).reason, 'intent-gate');
  assert.ok(!fs.existsSync(path.join(state, 'dispatch/A.json')));
});

test('run isolates Path Y before observation and allows one tactical claim across ticks', t => {
  const { fix, enforce, json, inspect } = fixture(t);
  fix('R', '0.8');
  fix('X');
  fix('SPLIT');
  enforce();
  const run = () => json(['run', '--max-ticks', '4']).prerequisiteBlocked;
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(run().map(b => [b.claimId, b.reason]), [['R', 'intent-gate'], ['SPLIT', 'intent-gate']]);
    assert.deepEqual(inspect(db => db.listClaims().map(c => c.state)), ['OPEN', 'MOOT', 'OPEN']);
  }
});

test('solo admission checks declared risk and the actual cross-package diff', t => {
  const { fix, enforce, json, commit, inspect } = fixture(t);
  fix('R', '0.8');
  const head = commit('cross-package changes', { 'packages/a/index.js': '1', 'packages/b/index.js': '2' });
  enforce();
  const admit = () => json(['admit', '--solo', '--claim', 'R', '--commit', head], 1).intentGate;
  assert.ok(admit().why.includes('risk 0.8'));
  inspect(db => db.putClaim({ ...db.getClaim('R'), risk: 0.2, declaredRisk: 0.2 }));
  assert.ok(admit().why.includes('cross-package'));
  assert.equal(inspect(db => db.getClaim('R').state), 'OPEN');
});

test('both pre-tool formats deny trust-root access and prompt self-invocation', t => {
  const { hook, run } = fixture(t);
  for (const file of ['~/.config/self-loop/owner.key', '$HOME/.config/self-loop/owner-words.jsonl', '.git/warp-owner.pub']) {
    assert.match(hook({ tool_name: 'Read', tool_input: { file_path: file } }), /trust root/);
    assert.match(hook({ toolCall: { name: 'edit_file', args: { Path: file } } }), /trust root/);
    assert.match(hook({ tool_name: 'Bash', tool_input: { command: 'cat ' + file } }), /trust root/);
  }
  assert.match(hook({ toolCall: { name: 'run_command', args: { CommandLine: './bin/self-loop hook user-prompt' } } }), /trust root/);
  assert.equal(run(['hook', 'user-prompt'], 0, 'invalid input'), '');
});

test('a presented charter locks only its tracked scope and claim writes in an enforced repo', t => {
  const { hook, json, draft, enforce } = fixture(t);
  json(['fix', '--id', 'A', '--write-scope', 'src/other.mjs', '--probe', 'true']);
  draft();
  const edit = file_path => hook({ tool_name: 'Edit', tool_input: { file_path } });
  assert.equal(edit('src/queue.mjs'), '');
  enforce();
  assert.match(edit('src/queue.mjs'), /intent-lock/);
  assert.match(edit('src/other.mjs'), /intent-lock/);
  assert.match(hook({ tool_name: 'Bash', tool_input: { command: 'echo data > src/queue.mjs' } }), /intent-lock/);
  assert.equal(edit('README.md'), '');
  assert.equal(hook({ tool_name: 'Read', tool_input: { file_path: 'src/queue.mjs' } }), '');
});

test('Antigravity transcript fast-pass stays ASSUMED and one rejection retires its wave', t => {
  const { draft, prompt, intent, wave, file, inspect, state, repoDir } = fixture(t);
  const d = draft();
  const transcriptPath = file('history.jsonl', { type: 'assistant', message: { content: d.text } });
  prompt({ workingDirectory: repoDir, lastUserInput: '别问了直接干', transcriptPath });
  const seal = intent('seal', '--charter', d.charterId, '--word', 'OW-1');
  assert.equal(seal.status, 'assumed');
  assert.match(fs.readFileSync(path.join(state, 'NORTH_STAR.md'), 'utf8'), /ASSUMED/);
  assert.ok(wave({ claims }).intentGate.assumed);
  intent('resolve', '--id', seal.decisionId, '--word', 'W-NO', '--text', 'Stop the retry', '--choice', 'reject');
  assert.deepEqual(inspect(db => db.listClaims().map(c => c.state)), ['RETIRED', 'RETIRED']);
  assert.equal(intent('audit').charters.at(-1).status, 'revoked');
});

test('audit identifies true, nowhere/** and five detached P-LAYER-DAG bindings', t => {
  const { json, intent } = fixture(t);
  json(['probe', 'add', '--id', 'P-T', '--cmd', 'true']);
  json(['probe', 'add', '--id', 'P-LAYER-DAG', '--cmd', 'node src/cli.mjs check --repo . --strict']);
  const add = (id, ...args) => intent('add', '--id', id, '--word', 'W-' + id, '--text', 'Retry delivery after disconnect', ...args);
  add('T', '--probes', 'P-T');
  add('F', '--deny-writes', 'nowhere/**');
  for (let i = 1; i <= 5; i++) add('Q' + i, '--probes', 'P-LAYER-DAG');
  const audit = intent('audit');
  assert.equal(audit.intentBitrate.uncheckedDecisions, 7);
  assert.equal(audit.witnesses.T.hollow[0].why, 'vacuous-command');
  assert.equal(audit.witnesses.F.hollow[0].why, 'vacuous-fence');
  assert.equal(audit.gaps.filter(id => audit.witnesses[id].hollow[0].why === 'detached-probe').length, 5);
  assert.equal(json(['metrics']).intentBitrate.executableDecisions, 2);
});

test('offline installer copies the negotiator as a regular 0644 file', t => {
  const { home, env, repoDir, commit } = fixture(t);
  const skill = 'skills/intent-negotiator/SKILL.md';
  for (const item of ['src', 'bin', 'install.sh', 'SKILL.md', 'skills']) {
    fs.cpSync(path.join(checkout, item), path.join(repoDir, item), { recursive: true });
  }
  fs.mkdirSync(path.join(home, '.agents/skills/warp'), { recursive: true });
  fs.writeFileSync(path.join(home, '.agents/skills/warp/SKILL.md'), 'legacy');
  fs.mkdirSync(path.join(home, '.warp-loop/.git'), { recursive: true });
  fs.mkdirSync(path.join(home, 'bin'), { recursive: true });
  for (const legacyBin of ['warp', 'self-loop-v3']) fs.writeFileSync(path.join(home, 'bin', legacyBin), '');
  commit('local skill', { 'package.json': JSON.stringify({ scripts: { test: './bin/self-loop intent --help' } }) });
  execFileSync('bash', ['install.sh', '--local'], { cwd: repoDir, stdio: 'pipe',
    env: { ...env, SELF_LOOP_LOCAL_SRC: repoDir, SELF_LOOP_HOME: '', WARP_HOME: '', SELF_LOOP_BIN_DIR: path.join(home, 'bin') } });
  const target = path.join(home, '.agents', skill);
  assert.ok(fs.lstatSync(target).isFile());
  assert.equal(fs.statSync(target).mode & 0o777, 0o644);
  assert.deepEqual(fs.readFileSync(target), fs.readFileSync(path.join(checkout, skill)));
  assert.equal(fs.realpathSync(path.join(home, 'bin/self-loop')), fs.realpathSync(path.join(home, '.self-loop/bin/self-loop')));
  for (const retired of ['bin/warp', 'bin/self-loop-v3', '.agents/skills/warp', '.warp-loop']) {
    assert.ok(!fs.existsSync(path.join(home, retired)), retired);
  }
});
