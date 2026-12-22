// Self-host push gating, PreToolUse hooks, offline installer migration & monorepo fences/dispatch isolation.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { cleanGitEnv, sha256 } from '../src/schema.mjs';
import { openStore } from '../src/store.mjs';
import { buildFailureMatrix, sweepCollateralFixes } from '../src/cluster.mjs';
import { evaluateProbe } from '../src/probe.mjs';
import { checkWriteFences } from '../src/intent.mjs';
import { CLI_COMMANDS, renderCommandHelp } from '../src/cli.mjs';
import { createTempGitRepoFixture } from './helpers/repo-fixture.mjs';
import { scratch, eventsOf } from './helpers/store-fixture.mjs';
import { checkSetupCache } from './helpers/steady-state.mjs';

const checkout = path.resolve(import.meta.dirname, '..');
const CLI = path.join(checkout, 'src/cli.mjs');
const baseEnv = cleanGitEnv({ NODE_TEST_CONTEXT: null });

function spawnCli(cwd, args, { env = baseEnv, expect, input = '' } = {}) {
  const res = spawnSync(process.execPath, ['--no-warnings', CLI, ...args], { cwd, env, encoding: 'utf8', input });
  if (expect !== undefined) assert.equal(res.status, expect, [args.join(' '), res.stdout, res.stderr].join('\n'));
  return res;
}

function fixture(t, inherited = {}) {
  const fx = createTempGitRepoFixture(t, { tracked: 'base' });
  const home = path.join(fx.root, 'home');
  fs.mkdirSync(home);
  // The outer install may target a release tag and real user paths. Only the fixture chooses these.
  const env = cleanGitEnv({
    ...inherited, HOME: home,
    SELF_LOOP_BRANCH: null, SELF_LOOP_REPO_URL: null, SELF_LOOP_LOCAL_SRC: null, SELF_LOOP_HOME: null, SELF_LOOP_BIN_DIR: null,
    WARP_BRANCH: null, WARP_REPO_URL: null, WARP_LOCAL_SRC: null, WARP_HOME: path.join(home, 'install'), WARP_BIN_DIR: path.join(home, 'bin'),
  });
  const run = (args, status = 0, input = '') => spawnCli(fx.repoDir, args, { env, expect: status, input }).stdout;
  const cli = (...args) => JSON.parse(run([...args, '--json']));
  const refuse = (reason, ...args) => {
    const out = JSON.parse(run(['push', '--json', ...args], 1));
    assert.equal(out.ok, false);
    assert.equal(out.reason, reason);
    return out;
  };
  const hook = (payload, ...args) => run(['hook', 'pre-tool', ...args], 0, JSON.stringify(payload));
  const remote = path.join(fx.root, 'remote.git');
  const initRemote = () => {
    fx.git('init', '--bare', '-q', remote);
    fx.git('remote', 'add', 'origin', remote);
  };
  return { ...fx, home, env, cli, refuse, hook, run, remote, initRemote };
}

test('push rejects force, missing state, empty frontier and tracked dirt before contacting Git remotes', (t) => {
  const { repoDir, write, git, cli, refuse } = fixture(t);
  for (const arg of ['--force', '-f', '--force-with-lease', '--force-with-lease=main', '+main:main']) {
    refuse('force-push-forbidden', arg);
  }
  assert.match(refuse('unverified-frontier').hint, /self-loop promote/);
  const state = path.join(repoDir, '.warp');
  assert.ok(!fs.existsSync(state));
  openStore(state).close();
  refuse('unverified-frontier');
  cli('init');
  write('tracked', 'changed');
  refuse('dirty-worktree', '--dry-run');
  git('add', 'tracked');
  refuse('dirty-worktree', 'main');
});

test('push certifies the entire batch, preserves annotated tags and records only real publications', (t) => {
  const { repoDir, git, cli, commit, write, baseSha, remote, initRemote, refuse } = fixture(t);
  initRemote();
  cli('init');
  git('branch', 'v3');
  const tip = commit('manual change', { tracked: 'changed' });
  assert.deepEqual(refuse('unpromoted-commit', 'v3', 'main'), {
    ok: false, reason: 'unpromoted-commit', ref: 'main', commitSha: tip, verifiedHead: baseSha,
  });
  const refsOnRemote = () => git('--git-dir', remote, 'for-each-ref', '--format=%(refname)');
  assert.equal(refsOnRemote(), '');
  const store = openStore(path.join(repoDir, '.warp'));
  t.after(() => store.close());
  store.setCandidateHead(tip, baseSha);
  refuse('unpromoted-commit', 'HEAD:main');
  assert.equal(cli('promote', '--target', 'main').advancedTo, tip);
  git('tag', '-a', 'v3.6.1', '-m', 'release');
  write('.warp-selfcheck.json', '{}');
  const refs = ['main', 'v3', 'v3.6.1'];
  const dry = cli('push', '--dry-run', '--remote', remote, ...refs);
  assert.deepEqual(dry, {
    ok: true, pushed: false, dryRun: true, remote, verifiedHead: tip,
    refs: refs.map((ref) => ({ ref, commitSha: ref === 'v3' ? baseSha : tip })),
  });
  assert.equal(refsOnRemote(), '');
  assert.deepEqual(eventsOf(store, 'PUSH'), []);
  const publication = { remote: 'origin', refs, verifiedHead: tip };
  assert.deepEqual(cli('push', ...refs), { ok: true, pushed: true, ...publication });
  assert.deepEqual(eventsOf(store, 'PUSH'), [publication]);
  for (const ref of refs) assert.equal(git('--git-dir', remote, 'rev-parse', ref), git('rev-parse', ref));
  for (const extra of [['--dry-run'], []]) {
    assert.match(refuse('git-push-failed', ...extra, 'v3:main').stderr, /rejected/);
  }
  assert.deepEqual(eventsOf(store, 'PUSH'), [publication]);
  git('switch', '-qc', 'divergent', baseSha);
  const divergent = commit('diverged', { tracked: 'other' });
  assert.equal(refuse('unpromoted-commit', 'divergent').commitSha, divergent);
});

test('push handles detached HEAD, missing remotes, default branch and explicit destinations without deleting', (t) => {
  const { git, cli, refuse, initRemote, remote, run, baseSha } = fixture(t);
  cli('init');
  refuse('git-push-failed', '--dry-run', '--remote', remote);
  initRemote();
  assert.match(run(['push']), /^PUSHED main -> origin \(Verified Head /);
  git('switch', '--detach', '-q');
  refuse('detached-head');
  refuse('invalid-ref', 'unknown');
  assert.ok(cli('push', 'HEAD:other').pushed);
  assert.ok(cli('push', ':other').pushed);
  assert.equal(git('--git-dir', remote, 'rev-parse', 'other'), baseSha);
});

test('push --wait-ci polls GitHub Actions until green, fails closed with log excerpt + feedback on red, and rejects non-GitHub remotes', (t) => {
  const { root, repoDir, cli, initRemote, env, baseSha, commit, git } = fixture(t);
  initRemote();
  cli('init');

  // Dry-run skips waiting on remote CI.
  const dryWait = cli('push', '--dry-run', '--wait-ci', 'main');
  assert.deepEqual(dryWait.ci, { waited: false, skipped: 'dry-run' });

  // Local bare remote without GitHub URL or SELF_LOOP_GH_REPO fails closed with ci-unsupported-remote.
  const unsupported = JSON.parse(spawnCli(repoDir, ['push', '--wait-ci', '--json', 'main'], { env, expect: 1 }).stdout);
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.reason, 'ci-unsupported-remote');
  assert.equal(unsupported.pushed, true);

  // Fake gh binary simulating multi-poll in_progress -> success, then failure with --log-failed output.
  const fakeBin = path.join(root, 'fake-gh-bin');
  const stateFile = path.join(root, 'gh-state.json');
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.writeFileSync(path.join(fakeBin, 'gh'), [
    '#!/usr/bin/env node',
    "import fs from 'node:fs';",
    `const statePath = ${JSON.stringify(stateFile)};`,
    'const st = JSON.parse(fs.readFileSync(statePath, "utf8"));',
    'const args = process.argv.slice(2);',
    'if (args[0] === "run" && args[1] === "list") {',
    '  st.polls = (st.polls || 0) + 1;',
    '  fs.writeFileSync(statePath, JSON.stringify(st));',
    '  if (st.mode === "pass") {',
    '    const done = st.polls >= 2;',
    '    console.log(JSON.stringify([{ databaseId: 901, status: done ? "completed" : "in_progress", conclusion: done ? "success" : null, name: "CI", workflowName: "CI", url: "https://example.invalid/runs/901" }]));',
    '  } else {',
    '    console.log(JSON.stringify([{ databaseId: 902, status: "completed", conclusion: "failure", name: "CI", workflowName: "CI", url: "https://example.invalid/runs/902" }]));',
    '  }',
    '  process.exit(0);',
    '}',
    'if (args[0] === "run" && args[1] === "view") {',
    '  console.log("some preamble\\nnot ok 1 - simulated remote CI test failure\\nAssertionError: 0 !== 1");',
    '  process.exit(0);',
    '}',
    'process.exit(1);',
  ].join('\n'), { mode: 0o755 });

  // Add a workflow file, promote, and push --wait-ci under passing CI.
  const tip1 = commit('add workflow', { '.github/workflows/ci.yml': 'name: CI\n' });
  const st1 = openStore(path.join(repoDir, '.warp'));
  try { st1.setCandidateHead(tip1, baseSha); } finally { st1.close(); }
  cli('promote', '--target', 'main');
  fs.writeFileSync(stateFile, JSON.stringify({ mode: 'pass', polls: 0 }));
  const ghEnv = { ...env, PATH: `${fakeBin}:${env.PATH}`, SELF_LOOP_GH_REPO: 'X32Studio/self-loop', SELF_LOOP_CI_POLL_MS: '15' };
  const greenOut = JSON.parse(spawnCli(repoDir, ['push', '--wait-ci', 'main', 'HEAD:v4', '--json'], { env: ghEnv, expect: 0 }).stdout);
  assert.equal(greenOut.ok, true);
  assert.deepEqual(greenOut.refs, ['main', 'HEAD:v4']);
  assert.equal(greenOut.ci.status, 'passed');
  assert.equal(greenOut.ci.runs.length, 1);
  assert.ok(JSON.parse(fs.readFileSync(stateFile, 'utf8')).polls >= 2, 'waited across in_progress -> completed');

  // Advance Verified Head and simulate remote CI failure -> fails closed, includes failedLogExcerpt, and files feedback.
  git('checkout', 'main');
  const tip2 = commit('second commit', { tracked: 'v2' });
  const st2 = openStore(path.join(repoDir, '.warp'));
  try { st2.setCandidateHead(tip2, tip1); } finally { st2.close(); }
  cli('promote', '--target', 'main');
  fs.writeFileSync(stateFile, JSON.stringify({ mode: 'fail', polls: 0 }));
  const redRes = spawnCli(repoDir, ['push', '--wait-ci', '--json', 'main'], { env: ghEnv, expect: 1 });
  const redOut = JSON.parse(redRes.stdout);
  assert.equal(redOut.ok, false);
  assert.equal(redOut.reason, 'remote-ci-failed');
  assert.equal(redOut.pushed, true);
  assert.match(redOut.failedLogExcerpt, /not ok 1 - simulated remote CI test failure/);
  const fbList = JSON.parse(spawnCli(repoDir, ['feedback', 'list', '--json'], { env: ghEnv, expect: 0 }).stdout);
  assert.ok(fbList.items.some((i) => i.reason === 'remote-ci-failed'), 'remote CI failure recorded in feedback store');
});

const ag = (name, args) => ({ toolCall: { name, args } });
const claude = (tool_name, tool_input) => ({ tool_name, tool_input });
function denied(output, pattern) {
  const { decision, reason, hookSpecificOutput: details } = JSON.parse(output);
  if (details) assert.equal(details.hookEventName, 'PreToolUse');
  assert.equal(decision ?? details.permissionDecision, 'deny');
  const message = reason ?? details.permissionDecisionReason;
  assert.match(message, /^self-loop guard: /);
  assert.match(message, pattern);
}

for (const harness of ['antigravity', 'claude']) {
  test(harness + ' hook checks command positions, wrappers and substitutions without matching prose', (t) => {
    const { hook, run } = fixture(t);
    const shell = (cmd) => (harness === 'antigravity' ? ag('run_command', { CommandLine: cmd }) : claude('Bash', { command: cmd }));
    assert.equal(run(['hook', 'pre-tool']), '');
    for (const cmd of [
      'git push origin main', 'cd repo && GIT_SSH_COMMAND=ssh git -C . push',
      'true || env FOO="a b" command nohup timeout 15 /usr/bin/git -c color.ui=never push',
      'echo hi | (git --git-dir=.git --work-tree=. --no-optional-locks push)',
      'echo "$(git push)"', 'date; git push', 'echo \x60git push\x60', '# comment\ngit push',
    ]) {
      const output = hook(shell(cmd));
      assert.ok(harness === 'antigravity' ? JSON.parse(output).decision : JSON.parse(output).hookSpecificOutput);
      denied(output, /direct 'git push'/);
    }
    for (const cmd of [
      'self-loop push origin main', 'warp push', 'git commit -m "fix git push"', 'echo "git push"',
      'git push -h', 'git push --help', "echo '$(git push)'", 'git status # ; git push',
    ]) assert.equal(hook(shell(cmd), '--harness', harness), '', cmd);
  });
}

test('hook decodes all argument carriers and locks only the host hook settings', (t) => {
  const { home, root, hook } = fixture(t);
  const agPath = path.join(home, '.gemini/config/hooks.json');
  const claudePath = path.join(home, '.claude/settings.json');
  fs.mkdirSync(path.dirname(agPath), { recursive: true });
  fs.symlinkSync(path.dirname(agPath), path.join(root, 'alias'));
  const lock = /host supervisor hook configuration/;
  denied(hook({ toolCall: { name: 'edit_file', argumentsJson: JSON.stringify({ Path: agPath }) } }), lock);
  denied(hook({ toolCall: { name: 'write_to_file', arguments: { TargetFile: '~/.claude/settings.json.tmp' } } }), lock);
  denied(hook(claude('MultiEdit', JSON.stringify({ file_path: claudePath }))), lock);
  denied(hook(ag('write_file', { AbsolutePath: path.join(root, 'alias/hooks.json') })), lock);
  for (const command of [
    'echo {} > "$HOME/.gemini/config/hooks.json"', 'tee ~/.claude/settings.json',
    'mv new ' + agPath, 'cp foo ' + claudePath, 'rm ~/.claude/settings.json',
    "sed -i 's/a/b/' " + agPath, 'node -e "fs.writeFileSync(\'' + claudePath + '\', data)"',
    'node -e "fs.writeFileSync(process.env.HOME + \'/.claude/settings.json\', data)"',
    'update --write=' + agPath,
    './install.sh --migrate-v09', 'bash install.sh --enable-v3-hooks', './install.sh --disable-v3-hooks',
  ]) denied(hook(claude('Bash', { command })), lock);
  assert.equal(hook(ag('read_file', { Path: agPath })), '');
  assert.equal(hook(ag('shell_exec', { command: 'cat ' + agPath })), '');
  assert.equal(hook(claude('Bash', { command: 'echo ">" ' + claudePath })), '');
  const other = path.join(root, 'other/.gemini/config/hooks.json');
  assert.equal(hook(claude('Write', { file_path: other })), '');
  assert.equal(hook(claude('Bash', { command: 'echo {} > ' + other })), '');
  assert.equal(hook(claude('Bash', { command: 'HOME=' + root + '/other ./install.sh --enable-v3-hooks' })), '');
});

test('hook guards only non-ignored orchestrator edits while a builder ticket is live', (t) => {
  const { root, repoDir, cli, write, hook } = fixture(t);
  const edit = (file_path) => hook({ cwd: repoDir, ...claude('Edit', { file_path }) });
  assert.equal(edit('tracked'), '');
  assert.ok(!fs.existsSync(path.join(repoDir, '.warp')));
  cli('init');
  write('.gitignore', 'ignored/\ntracked\n');
  const wtDir = path.join(repoDir, '.warp/worktrees/C');
  fs.mkdirSync(wtDir, { recursive: true });
  const ticket = (role) => write('.warp/dispatch/C.json', JSON.stringify({ role, wtDir }));
  ticket('prober');
  assert.equal(edit('tracked'), '');
  ticket('builder');
  denied(edit('tracked'), /tracked is in the orchestrator checkout/);
  denied(hook({ workspaceRoots: [repoDir], ...ag('replace_file_content', { TargetFile: 'src/new' }) }), /src\/new is in/);
  for (const file of [path.join(wtDir, 'src/new'), '.warp/config.json', '.warp-selfcheck.json', 'ignored/output', path.join(root, 'outside')]) {
    assert.equal(edit(file), '', file);
  }
  fs.rmSync(wtDir, { recursive: true });
  assert.equal(edit('tracked'), '');
  fs.mkdirSync(wtDir);
  fs.unlinkSync(path.join(repoDir, '.warp/dispatch/C.json'));
  assert.equal(edit('tracked'), '');
});

function installer(t, inherited) {
  const { repoDir, home, env, commit } = fixture(t, inherited);
  for (const item of ['src', 'bin', 'install.sh', 'SKILL.md']) {
    fs.cpSync(path.join(checkout, item), path.join(repoDir, item), { recursive: true });
  }
  commit('offline installer', { 'package.json': JSON.stringify({ scripts: { test: './bin/self-loop hook --help' } }) });
  const install = (args, overrides = {}) => execFileSync('bash', ['install.sh', ...args], {
    cwd: repoDir, encoding: 'utf8', env: { ...env, WARP_REPO_URL: repoDir, ...overrides }, stdio: 'pipe',
  });
  const agFile = path.join(home, '.gemini/config/hooks.json');
  const ccFile = path.join(home, '.claude/settings.json');
  const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
  const save = (file, data) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data));
  };
  return { agFile, ccFile, repoDir, home, env, install, read, save };
}

test('installer leaves hooks untouched by default and migrates both legacy formats with backups', (t) => {
  const { agFile, ccFile, install, read, save } = installer(t, {
    SELF_LOOP_BRANCH: 'v-outer-release', WARP_BRANCH: 'legacy-outer-tag',
  });
  const paseo = { type: 'command', command: 'paseo hooks claude' };
  const legacy = ['lead-guard', 'word-gate', 'owner-words'].map((name) => ({ command: 'node ~/self-loop-release/' + name + '.mjs' }));
  const agConfig = {
    other: { enabled: true }, 'self-loop': { enabled: true, PreToolUse: [{ matcher: '*', hooks: legacy }] },
    hooks: { PreToolUse: [paseo, ...legacy] },
  };
  const ccConfig = {
    theme: 'dark', hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [...legacy, paseo] }],
      SessionStart: [{ command: 'node /scripts/self-loop.mjs start' }],
    },
  };
  save(agFile, agConfig);
  save(ccFile, ccConfig);
  install([]);
  for (const [file, data] of [[agFile, agConfig], [ccFile, ccConfig]]) {
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(data));
    assert.ok(!fs.existsSync(file + '.v09.bak'));
  }
  install(['--local', '--migrate-v09']);
  assert.deepEqual(read(agFile + '.v09.bak'), agConfig);
  assert.deepEqual(read(ccFile + '.v09.bak'), ccConfig);
  assert.deepEqual(read(agFile), { other: agConfig.other, hooks: { PreToolUse: [paseo] } });
  assert.deepEqual(read(ccFile), { theme: 'dark', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [paseo] }] } });
});

test('offline migrate + enable installs live hooks exactly once, disable preserves user settings', (t) => {
  const { agFile, ccFile, repoDir, env, install, read, save } = installer(t);
  const user = { matcher: '*', hooks: [{ command: 'paseo hooks claude' }] };
  const agOriginal = { other: { enabled: false } };
  const ccOriginal = { model: 'custom', hooks: { PreToolUse: [user] } };
  save(agFile, { ...agOriginal, 'self-loop': { PreToolUse: [{ command: '/self-loop-release/custom' }] } });
  save(ccFile, { ...ccOriginal, hooks: { PreToolUse: [user, { command: 'lead-guard.mjs' }] } });
  const args = ['--local', '--migrate-v09', '--enable-v3-hooks'];
  install(args, { WARP_REPO_URL: path.join(repoDir, 'missing') });
  install(args);
  const group = (harness) => ({
    matcher: '*', hooks: [{ type: 'command', command: env.WARP_BIN_DIR + '/self-loop hook pre-tool --harness ' + harness, timeout: 10 }],
  });
  const agInstalled = read(agFile);
  const ccInstalled = read(ccFile);
  assert.deepEqual(agInstalled, { ...agOriginal, 'self-loop': { enabled: true, PreToolUse: [group('antigravity')] } });
  assert.deepEqual(ccInstalled, { ...ccOriginal, hooks: { PreToolUse: [user, group('claude')] } });
  const invoke = (grp, payload) => execFileSync('sh', ['-c', grp.hooks[0].command], {
    cwd: repoDir, env, encoding: 'utf8', input: JSON.stringify(payload),
  });
  const guard = agInstalled['self-loop'].PreToolUse[0];
  denied(invoke(guard, ag('run_command', { CommandLine: 'git push' })), /direct 'git push'/);
  assert.equal(invoke(guard, ag('run_command', { CommandLine: 'self-loop push' })), '');
  denied(invoke(ccInstalled.hooks.PreToolUse[1], claude('Bash', { command: 'git push' })), /direct 'git push'/);
  install(['--disable-v3-hooks'], { WARP_LOCAL_SRC: repoDir });
  assert.deepEqual(read(agFile), agOriginal);
  assert.deepEqual(read(ccFile), ccOriginal);
});

test('WARP_LOCAL_SRC creates missing config files only in existing harness homes', (t) => {
  const { home, repoDir, agFile, ccFile, install, read } = installer(t);
  fs.mkdirSync(path.join(home, '.gemini'));
  install(['--enable-v3-hooks'], { WARP_LOCAL_SRC: repoDir, WARP_REPO_URL: path.join(repoDir, 'missing') });
  assert.ok(read(agFile)['self-loop'].enabled);
  assert.ok(!fs.existsSync(ccFile));
});

// ---- Monorepo setups, write fences, lead guard & wave/dispatch DAGs. ----
function monorepo(t, { buildEmitsTypes = false } = {}) {
  const { root: dir, repoDir: repo, git, write, baseSha: base } = createTempGitRepoFixture(t, {
    '.gitignore': 'node_modules/\ndist/\n.warp/\n',
    'packages/contracts/package.json': '{"name":"@dk/contracts","type":"module","main":"dist/index.js","types":"dist/index.d.ts"}',
    'packages/contracts/src/index.js': 'export const VERSION = 1;\n',
    'packages/contracts/build.sh': [
      'mkdir -p dist && cp src/index.js dist/index.js',
      buildEmitsTypes ? 'echo "export declare const VERSION: number;" > dist/index.d.ts' : '# BUG: no .d.ts',
      'echo built >> "$BUILD_LOG"', ''].join('\n'),
    'packages/ops/src/ops.js': "import { VERSION } from '@dk/contracts';\nexport const version = VERSION;\n",
    'packages/ops/check.mjs': [
      "import fs from 'node:fs'; import { createRequire } from 'node:module';",
      "const root = fs.realpathSync(createRequire(import.meta.url).resolve('@dk/contracts/package.json')).replace(/.package.json$/, '');",
      "console.log('RESOLVED ' + root);",
      "if (!fs.existsSync(root + '/dist/index.d.ts')) { console.log(\"src/ops.js(1,25): error TS7016: Could not find a declaration file for module '@dk/contracts'.\"); process.exit(2); }",
      "await import('./src/ops.js'); console.log('ok');", ''].join('\n'),
    'alphax-kernel/k1.js': 'export const k1 = 1;\n',
    'alphax-kernel/k2.js': 'export const k2 = 2;\n',
    VERSION: '0\n',
  });
  git('tag', '-a', 'v9', '-m', 'release v9');
  write('node_modules/tiny-dep/index.js', 'module.exports = 1;\n');
  fs.mkdirSync(path.join(repo, 'node_modules/@dk'), { recursive: true });
  fs.symlinkSync('../../packages/contracts', path.join(repo, 'node_modules/@dk/contracts'));
  const buildLog = path.join(dir, 'builds.log');
  fs.writeFileSync(buildLog, '');
  const monoEnv = { ...baseEnv, BUILD_LOG: buildLog };
  const run = (args, { cwd = repo, expect } = {}) => spawnCli(cwd, args, { env: monoEnv, expect });
  const cli = (args, opts) => {
    const res = run([...args, '--json'], opts);
    try { return JSON.parse(res.stdout); } catch { throw new Error(args.join(' ') + ' -> ' + res.stdout + res.stderr); }
  };
  const commit = (files, message = 'change', onto = 'HEAD') => {
    const wt = path.join(dir, 'wt-' + Math.random().toString(36).slice(2, 8));
    git('worktree', 'add', '-q', '--detach', wt, onto);
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(wt, rel)), { recursive: true });
      fs.writeFileSync(path.join(wt, rel), text);
    }
    execFileSync('git', ['add', '-A'], { cwd: wt, env: baseEnv });
    execFileSync('git', ['commit', '-q', '-m', message], { cwd: wt, env: baseEnv });
    return { sha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wt, env: baseEnv, encoding: 'utf8' }).trim(), wt };
  };
  const profile = (probe) => {
    const file = path.join(repo, '.warp/config.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), probe }));
  };
  const inStore = (fn) => {
    const s = openStore(path.join(repo, '.warp'));
    try { return fn(s); } finally { s.close(); }
  };
  run(['init'], { expect: 0 });
  return { dir, repo, git, write, run, cli, commit, profile, inStore, base, builds: () => fs.readFileSync(buildLog, 'utf8').split('\n').filter(Boolean).length };
}

const CONTRACTS_SETUP = { id: 'contracts', command: 'sh build.sh', cwd: 'packages/contracts', reads: ['packages/contracts'], outputs: ['packages/contracts/dist'] };

test('F1 · dependency roots are found from a linked worktree or subdirectory and never lead into the host tree', (t) => {
  const { repo, dir, git, write, cli, base } = monorepo(t);
  cli(['probe', 'add', '--id', 'P', '--cmd', 'node packages/ops/check.mjs']);
  cli(['claim', 'add', '--id', 'C', '--probes', 'P']);
  write('packages/contracts/dist/index.js', 'export const VERSION = 1;\n');
  write('packages/contracts/dist/index.d.ts', 'export {};\n');
  const wt = path.join(dir, 'linked');
  git('worktree', 'add', '-q', '--detach', wt, base);
  for (const where of [repo, wt, path.join(repo, 'packages/ops')]) {
    const res = cli(['verify', '--claim', 'C', '--repo', where, '--state', path.join(repo, '.warp')]);
    const [receipt] = res.receipts;
    assert.notEqual(receipt.dependencyDigest, 'none', 'node_modules found from ' + where);
    assert.match(receipt.stdoutPreview, /RESOLVED <checkout>\/packages\/contracts/, 'workspace link resolves inside the clean checkout');
    assert.match(receipt.stdoutPreview, /TS7016/, 'the dirty host dist/ cannot fake the missing declaration file');
    assert.equal(res.verdict, 'FAIL');
  }
  cli(['probe', 'add', '--id', 'WIPE', '--cmd', 'rm -rf node_modules/* node_modules/.bin && echo x > node_modules/tiny-dep 2>/dev/null; true']);
  cli(['claim', 'add', '--id', 'CW', '--probes', 'WIPE']);
  assert.equal(cli(['verify', '--claim', 'CW']).verdict, 'PASS');
  assert.equal(fs.readFileSync(path.join(repo, 'node_modules/tiny-dep/index.js'), 'utf8'), 'module.exports = 1;\n');
  assert.equal(fs.readlinkSync(path.join(repo, 'node_modules/@dk/contracts')), '../../packages/contracts');
});

test('F1 · --timeout-ms reaches the stored probe, the profile supplies a default, and promote --verify-cmd is not capped at 30s', (t) => {
  const { cli, run, profile, inStore } = monorepo(t);
  assert.equal(cli(['probe', 'add', '--id', 'A', '--cmd', 'true', '--timeout-ms', '120000']).timeoutMs, 120000);
  assert.equal(cli(['probe', 'add', '--id', 'B', '--cmd', 'true', '--timeout-ms=90000']).timeoutMs, 90000);
  assert.equal(run(['probe', 'add', '--id', 'X', '--cmd', 'true', '--timeout-ms', 'soon']).status, 1);
  profile({ timeoutMs: 45000 });
  assert.equal(cli(['fix', '--id', 'F', '--probe', 'true']).requiredProbeIds[0], 'P-F');
  assert.equal(inStore((s) => s.getProbe('P-F').timeoutMs), 45000);
  cli(['probe', 'add', '--id', 'SLOW', '--cmd', 'sleep 2', '--timeout-ms', '200']);
  cli(['claim', 'add', '--id', 'CS', '--probes', 'SLOW']);
  const timedOut = cli(['verify', '--claim', 'CS']);
  assert.equal(timedOut.verdict, 'UNKNOWN');
  assert.match(timedOut.receipts[0].stderrPreview, /timed out after 200ms/);
  profile({ timeoutMs: 300 });
  assert.equal(cli(['promote', '--verify-cmd', 'sleep 1']).infraBlocked, true, 'the profile timeout applies to --verify-cmd');
  assert.ok(cli(['promote', '--verify-cmd', 'sleep 1', '--verify-timeout-ms', '20000']).advancedTo);
});

test('F1 · setup outputs are built once in a clean tree, restored into every probe, re-keyed by content, and rebuilt for certification', (t) => {
  const { cli, commit, profile, builds, write, base, repo } = monorepo(t);
  profile({ setup: [CONTRACTS_SETUP] });
  write('packages/contracts/dist/index.d.ts', 'export {};\n');
  for (const id of ['A', 'B', 'C']) cli(['fix', '--id', id, '--probe', `node packages/ops/check.mjs # ${id}`]);
  const matrix = cli(['matrix', '--jobs', '3']);
  assert.equal(builds(), 1, 'three probes, one build');
  for (const id of ['A', 'B', 'C']) assert.match(Object.values(matrix.matrix[id])[0].signature, /TS7016/, 'the build script bug is still observed');
  assert.deepEqual(matrix.clusters.map((c) => c.claimIds), [['A', 'B', 'C']], 'same diagnostic at the same file: one root cause');

  const unrelated = commit({ VERSION: '1\n' });
  cli(['verify', '--claim', 'A', '--commit', unrelated.sha]);
  assert.equal(builds(), 1);
  const fixed = commit({ 'packages/contracts/build.sh': 'mkdir -p dist && cp src/index.js dist/index.js\necho "export declare const VERSION: number;" > dist/index.d.ts\necho built >> "$BUILD_LOG"\n' });
  assert.equal(cli(['admit', '--claim', 'A', '--base', base, '--commit', fixed.sha]).admitted, true);
  assert.equal(builds(), 2);
  assert.deepEqual(cli(['admit', '--claim', 'A', '--base', base, '--commit', fixed.sha]).reason, undefined);
  const before = builds();
  assert.ok(cli(['promote']).advancedTo);
  assert.equal(builds(), before + 1);
  assert.ok(fs.readdirSync(path.join(repo, '.warp/cache/setup')).length <= 2);

  const broken = commit({ 'packages/contracts/build.sh': 'echo "src/index.ts(3,1): error TS1005: \';\' expected." && exit 2\n' });
  const red = cli(['verify', '--claim', 'B', '--commit', broken.sha]);
  assert.equal(red.verdict, 'FAIL');
  assert.match(red.receipts[0].stderrPreview, /\[kernel\] setup contracts failed \(exit 2\)[\s\S]*TS1005/);
});

test('F1 · the setup cache stays inside its entry and byte budget over 400 rounds', (t) => checkSetupCache(t, 400));

test('F2 · runner noise is never a signature, unrelated modules never merge on it, and a timeout is not a symptom', async (t) => {
  const { root, open } = scratch(t);
  const store = open();
  const noise = 'added 445 packages in 9s\n\n> build\ncontracts built\n';
  const outputs = {
    ops: { stdoutPreview: noise + "src/ops.ts(3,1): error TS2339: Property 'opsProjection' does not exist on type 'Ops'." },
    vara: { stdoutPreview: noise + "src/vara.ts(3,1): error TS2339: Property 'streamRun' does not exist on type 'Vara'." },
    authA: { stdoutPreview: 'added 445 packages in 9s\n', stderrPreview: 'npm warn deprecated x\nTypeError: invalid session token\n    at auth (/tmp/x/warp-probe-aaa/tree/src/auth.js:3:9)' },
    authB: { stdoutPreview: 'added 445 packages in 20s\n', stderrPreview: 'TypeError: invalid session token\n    at auth (/tmp/x/warp-probe-bbb/tree/src/auth.js:3:9)' },
    vagueA: { stdoutPreview: noise + 'expected true to be false' },
    vagueB: { stdoutPreview: noise + 'expected true to be false' },
    slowA: { verdict: 'UNKNOWN', timedOut: true, stderrPreview: '\n[kernel] probe timed out after 30000ms' },
    slowB: { verdict: 'UNKNOWN', timedOut: true, stderrPreview: '\n[kernel] probe timed out after 30000ms' },
  };
  const claims = Object.keys(outputs).map((id) => {
    store.putProbe({ id: 'P-' + id, command: 'false # ' + id });
    return store.putClaim({ id, scope: ['packages/' + id], requiredProbeIds: ['P-' + id] });
  });
  const evaluateProbeFn = async ({ probe }) => ({ receipt: { passed: false, exitCode: 2, ...outputs[probe.id.slice(2)] } });
  const res = await buildFailureMatrix({ store, repoDir: root, baseSha: 'x', claims, evaluateProbeFn });
  const clusterOf = Object.fromEntries(res.clusters.flatMap((c) => c.claimIds.map((id) => [id, c.clusterId])));
  assert.match(res.matrix.ops['P-ops'].signature, /^src\/ops\.ts\(#\): error TS2339/);
  assert.notEqual(clusterOf.ops, clusterOf.vara, 'WORK-OPS and WORK-VARA are different root causes');
  assert.equal(clusterOf.authA, clusterOf.authB, 'same diagnostic at the same place merges, whatever the noise around it');
  assert.equal(res.clusters.find((c) => c.clusterId === clusterOf.authA).anchored, true);
  assert.notEqual(clusterOf.vagueA, clusterOf.vagueB, 'an unanchored signature keeps its probe identity');
  assert.deepEqual(res.unknownClaimIds.sort(), ['slowA', 'slowB']);
  assert.equal(clusterOf.slowA, undefined);
  assert.equal(store.getClaim('slowA').rootCauseCluster, null);
  for (const [id, row] of Object.entries(res.matrix)) assert.doesNotMatch(Object.values(row)[0].signature, /added \d+ packages/, id);
});

test('F2 · a cluster sibling that the admitted fix did not turn green leaves the cluster', (t) => {
  const { cli, commit, base, inStore } = monorepo(t);
  const crash = "node -e \"const v=require('fs').readFileSync('VERSION','utf8').trim(); if(v!==process.argv[1]){console.error('Error: wrong version\\n    at check ('+process.cwd()+'/VERSION:1:1)');process.exit(1)}\"";
  cli(['fix', '--id', 'one', '--probe', crash + ' 1']);
  cli(['fix', '--id', 'two', '--probe', crash + ' 2']);
  const matrix = cli(['matrix']);
  assert.deepEqual(matrix.clusters.map((c) => c.claimIds), [['one', 'two']]);
  const fix = commit({ VERSION: '1\n' });
  const adm = cli(['admit', '--claim', 'one', '--base', base, '--commit', fix.sha]);
  assert.equal(adm.admitted, true);
  assert.deepEqual(adm.collateralSaved, []);
  assert.deepEqual(adm.clusterRefuted, ['two']);
  inStore((store) => {
    assert.equal(store.getClaim('two').rootCauseCluster, null);
    assert.equal(store.getClaim('two').state, 'ARMED');
  });
});

test('F3 · a probe reads tags and branches from a private snapshot and cannot change a single host ref or object', (t) => {
  const { cli, git, repo, dir, commit } = monorepo(t);
  git('branch', 'feature/x');
  const hostRefs = () => git('for-each-ref', '--format=%(refname) %(objectname)');
  const observe = (id, cmd, extra = []) => {
    cli(['probe', 'add', '--id', id, '--cmd', cmd, ...extra]);
    cli(['claim', 'add', '--id', 'C-' + id, '--probes', id]);
    return cli(['verify', '--claim', 'C-' + id]);
  };
  assert.equal(observe('DEFAULT', 'git describe --tags').verdict, 'PASS', 'init turns on the tags of the commit\'s own history: no flag to discover');
  assert.equal(observe('NO-BRANCH', 'git rev-parse --verify -q main').verdict, 'FAIL', 'branches stay opt-in');
  const tagged = observe('TAGS', 'git describe --tags && test "$(git cat-file -t v9)" = tag', ['--git-refs', 'refs/tags/*']);
  assert.equal(tagged.verdict, 'PASS');
  assert.equal(tagged.receipts[0].stdoutPreview, 'v9');
  assert.equal(observe('BRANCH', 'git rev-parse --verify -q main', ['--git-refs', 'refs/tags/*']).verdict, 'FAIL', 'only the declared refs');
  assert.equal(observe('ALL', 'git merge-base HEAD feature/x && git rev-parse --verify -q main', ['--git-refs', '*']).verdict, 'PASS');

  const before = hostRefs();
  const objects = git('count-objects', '-v');
  const vandal = 'git tag -d v9 && git branch -D feature/x && git update-ref -d refs/heads/main && git update-ref refs/tags/evil HEAD'
    + ' && git pack-refs --all --prune && git reflog expire --all --expire=now && git gc -q --prune=now --aggressive && git prune --expire=now'
    + ' && test "$(git for-each-ref | wc -l)" -eq 1';
  assert.equal(observe('VANDAL', vandal, ['--git-refs', '*']).verdict, 'PASS', 'inside the probe every mutation succeeds');
  assert.equal(hostRefs(), before);
  assert.equal(git('count-objects', '-v'), objects);
  assert.equal(git('fsck', '--no-dangling'), '');
  assert.equal(git('describe', '--tags'), 'v9');

  const key = () => cli(['verify', '--claim', 'C-TAGS']);
  assert.equal(key().cacheHits, 1);
  const k1 = key().receipts[0].evidenceKey;
  git('tag', 'v10');
  const after = key();
  assert.equal(after.cacheHits, 0);
  assert.notEqual(after.receipts[0].evidenceKey, k1);

  git('merge', '-q', '--ff-only', commit({ VERSION: '2\n' }).sha);
  assert.equal(git('rev-list', '--count', 'main'), '2', 'the host has history the shallow clone will not');
  const shallow = path.join(dir, 'shallow');
  execFileSync('git', ['clone', '-q', '--depth', '1', 'file://' + repo, shallow], { env: baseEnv, stdio: 'ignore' });
  spawnCli(shallow, ['init'], { expect: 0 });
  const sh = (args) => JSON.parse(spawnCli(shallow, [...args, '--json'], { expect: 0 }).stdout);
  sh(['probe', 'add', '--id', 'LOG', '--cmd', 'test "$(git rev-list --count HEAD)" -eq 1']);
  sh(['claim', 'add', '--id', 'C-LOG', '--probes', 'LOG']);
  assert.equal(sh(['verify', '--claim', 'C-LOG']).verdict, 'PASS');
});

test('F4 · every flag a command reads is in its --help, and a flag it does not read is an error', (t) => {
  const { run } = monorepo(t);
  const help = run(['probe', 'add', '--help'], { expect: 0 }).stdout;
  for (const flag of ['--id', '--cmd', '--timeout-ms', '--git-refs', '--reads', '--holdout', '--exclusive']) assert.ok(help.includes(flag), flag);
  assert.equal(run(['help', 'fix'], { expect: 0 }).stdout, renderCommandHelp('fix') + '\n');
  assert.match(run(['help'], { expect: 0 }).stdout, /self-loop <command> --help/);
  const typo = run(['fix', '--id', 'X', '--probe', 'true', '--timeout', '5000'], { expect: 2 });
  assert.match(typo.stderr, /Unknown flag for 'fix': --timeout \(did you mean --timeout-ms\?\)/);
  const source = fs.readFileSync(CLI, 'utf8');
  const read = new Set([...source.matchAll(/\bflags(?:\.([a-z]\w*)|\['([\w-]+)'\])/g)].map((m) => m[1] ?? m[2]));
  const declared = new Set(['repo', 'state', 'json', 'help', '--', 'decision', 'probe', ...CLI_COMMANDS.flatMap((c) => Object.keys(c.flags).map((spec) => spec.split(' ')[0]))]);
  assert.deepEqual([...read].filter((name) => !declared.has(name)), []);
  for (const c of CLI_COMMANDS) {
    const own = new Set([...Object.keys(c.flags).map((spec) => spec.split(' ')[0]), 'repo', 'json']);
    for (const [, name] of c.usage.matchAll(/--([\w-]+)/g)) assert.ok(own.has(name), `${c.cmd}: --${name} in usage but not in flags`);
  }
});

test('F4 · install.sh installs SKILL.md as a regular file an agent sandbox can read', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-home-'));
  const installDir = path.join(home, '.self-loop');
  t.after(() => { fs.chmodSync(installDir, 0o755); fs.rmSync(home, { recursive: true, force: true }); });
  for (const dir of ['.gemini/config', '.claude']) fs.mkdirSync(path.join(home, dir), { recursive: true });
  const script = fs.readFileSync(path.join(checkout, 'install.sh'), 'utf8');
  const step = script.slice(script.indexOf('# Install SKILL.md'), script.indexOf('echo "==> Running self-verification'));
  fs.mkdirSync(installDir);
  fs.copyFileSync(path.join(checkout, 'SKILL.md'), path.join(installDir, 'SKILL.md'));
  fs.mkdirSync(path.join(home, '.claude/skills/self-loop'), { recursive: true });
  fs.symlinkSync(path.join(installDir, 'SKILL.md'), path.join(home, '.claude/skills/self-loop/SKILL.md'));
  for (const dir of ['.gemini/config/skills/warp', '.claude/skills/warp']) {
    fs.mkdirSync(path.join(home, dir), { recursive: true });
    fs.writeFileSync(path.join(home, dir, 'SKILL.md'), '---\nname: warp\n---\n');
  }
  execFileSync('bash', ['-euo', 'pipefail', '-c', step], { env: { ...baseEnv, HOME: home, INSTALL_DIR: installDir } });
  fs.chmodSync(installDir, 0o000);
  for (const dir of ['.gemini/config/skills/self-loop', '.claude/skills/self-loop']) {
    const file = path.join(home, dir, 'SKILL.md');
    assert.ok(fs.lstatSync(file).isFile(), file);
    assert.match(fs.readFileSync(file, 'utf8'), /^---\nname: self-loop\n/);
  }
  for (const dir of ['.gemini/config/skills/warp', '.claude/skills/warp']) {
    assert.ok(!fs.existsSync(path.join(home, dir)), dir);
  }
});

test('F5 · an owner fence refuses a green change that crosses it, in admit and in the builder selfcheck', (t) => {
  const { cli, run, commit, base, inStore } = monorepo(t);
  cli(['intent', 'add', '--id', 'D-ZERO-KERNEL', '--kind', 'non-goal', '--word', 'W-1', '--deny-writes', 'alphax-kernel/**', '--text', 'zero-kernel projection']);
  cli(['fix', '--id', 'OPS', '--decisions', 'D-ZERO-KERNEL', '--scope', 'packages/ops', '--probe', 'grep -q projection packages/ops/src/ops.js']);
  cli(['fix', '--id', 'NARROW', '--write-scope', 'packages/ops', '--probe', 'grep -q narrow packages/ops/src/ops.js']);
  const hack = commit({ 'packages/ops/src/ops.js': 'export const projection = 1;\n', 'alphax-kernel/k1.js': 'export const k1 = 99;\n', 'alphax-kernel/k2.js': 'export const k2 = 99;\n' });
  const refused = cli(['admit', '--claim', 'OPS', '--base', base, '--commit', hack.sha], { expect: 1 });
  assert.deepEqual([refused.admitted, refused.reason, refused.state], [false, 'fence-violation', 'REPAIR']);
  assert.deepEqual(refused.violations[0].files, ['alphax-kernel/k1.js', 'alphax-kernel/k2.js']);
  assert.equal(refused.violations[0].sourceWordId, 'W-1');
  inStore((store) => {
    assert.match(store.getClaim('OPS').lastFailureSummary, /FENCE D-ZERO-KERNEL \[W-1\].*2 file\(s\)/);
    assert.equal(store.getFrontier().candidateHead, base, 'nothing entered the train');
    assert.deepEqual(checkWriteFences(store, store.getClaim('NARROW'), ['packages/ops/src/ops.js', 'VERSION']).map((v) => v.files), [['VERSION']]);
  });
  assert.match(cli(['pack', '--claim', 'OPS']).dynamicTask, /FENCE \[D-ZERO-KERNEL\]: do not write alphax-kernel\/\*\*/);

  const ticket = cli(['dispatch', '--claim', 'OPS']);
  fs.writeFileSync(path.join(ticket.worktree, 'alphax-kernel/k1.js'), 'export const k1 = 7;\n');
  fs.writeFileSync(path.join(ticket.worktree, 'packages/ops/src/ops.js'), 'export const projection = 1;\n');
  const selfcheck = run(['selfcheck', '--claim', 'OPS'], { cwd: ticket.worktree, expect: 1 });
  assert.match(selfcheck.stdout, /SELFCHECK OPS FENCE\nFENCE D-ZERO-KERNEL/);
  execFileSync('git', ['checkout', '-q', 'alphax-kernel'], { cwd: ticket.worktree, env: baseEnv });
  assert.equal(run(['selfcheck', '--claim', 'OPS'], { cwd: ticket.worktree }).status, 0);
  const admitted = cli(['admit', '--claim', 'OPS']);
  assert.equal(admitted.admitted, true);
  assert.equal(fs.existsSync(ticket.worktree), false, 'the worktree is released on admission');
  const wide = commit({ 'packages/ops/src/ops.js': 'export const projection = 1; // narrow\n', VERSION: '9\n' }, 'narrow', admitted.newCandidateHead);
  assert.equal(cli(['admit', '--claim', 'NARROW', '--base', admitted.newCandidateHead, '--commit', wide.sha], { expect: 1 }).reason, 'fence-violation');
});

test('F5 · a change no probe can have observed is refused, a green base is only said, and a decision with a probe binds every claim that serves it', (t) => {
  const { cli, commit, base, inStore } = monorepo(t);
  cli(['fix', '--id', 'VACUOUS', '--probe', 'test -f packages/ops/check.mjs', '--reads', 'packages/ops']);
  const change = commit({ VERSION: '1\n' });
  const refused = cli(['admit', '--claim', 'VACUOUS', '--base', base, '--commit', change.sha], { expect: 1 });
  assert.equal(refused.reason, 'vacuous-claim');
  cli(['fix', '--id', 'TDD', '--probe', 'for f in tests/*.sh; do sh "$f" || exit 1; done']);
  const tdd = commit({ 'tests/existing.sh': 'true\n' }, 'existing suite');
  const feature = commit({ 'tests/new.sh': 'grep -q feature VERSION\n', VERSION: 'feature\n' }, 'test and code together', tdd.sha);
  const together = cli(['admit', '--claim', 'TDD', '--base', tdd.sha, '--commit', feature.sha]);
  assert.equal(together.admitted, true, 'not a refusal: the probe did read what the change touched');
  assert.match(together.attention.join('\n'), /every probe already passed on the base/);
  assert.deepEqual(inStore((s) => [s.getClaim('VACUOUS').state, s.getClaim('VACUOUS').repairBudgetRemaining]), ['ARMED', 1], 'no budget is spent');
  const allowed = cli(['admit', '--claim', 'VACUOUS', '--base', feature.sha, '--commit', commit({ VERSION: 'feature 1\n' }, 'x', feature.sha).sha, '--allow-green-base']);
  assert.equal(allowed.admitted, true);
  assert.match(allowed.attention.join('\n'), /no probe distinguishes this change from its base/);

  const watch = `node ${CLI} watch --max-gap-ms 350 --for-ms 1000 -- node stream.mjs`;
  cli(['probe', 'add', '--id', 'P-STREAM', '--cmd', watch]);
  cli(['intent', 'add', '--id', 'D-STREAM', '--kind', 'invariant', '--word', 'W-2', '--probes', 'P-STREAM', '--text', 'active runs stream an update at least every 350ms']);
  const fix = cli(['fix', '--id', 'VARA', '--decisions', 'D-STREAM', '--risk', '0.6', '--probe', 'test -f stream.mjs']);
  assert.deepEqual(fix.requiredProbeIds, ['P-VARA', 'P-STREAM']);
  const stream = (gap) => `let n = 0; console.log('update 0'); setInterval(() => console.log('update ' + (++n)), ${gap});\n`;
  const blind = commit({ 'stream.mjs': stream(800) }, 'happy path with a blind spot', allowed.newCandidateHead);
  const red = cli(['admit', '--claim', 'VARA', '--base', allowed.newCandidateHead, '--commit', blind.sha], { expect: 1 });
  assert.deepEqual([red.admitted, red.outcome, red.state], [false, 'FAIL', 'REPAIR']);
  const live = commit({ 'stream.mjs': stream(40) }, 'streams', allowed.newCandidateHead);
  const green = cli(['admit', '--claim', 'VARA', '--base', allowed.newCandidateHead, '--commit', live.sha]);
  assert.equal(green.admitted, true);
  assert.match(green.attention.join('\n'), /no independent probe/);
  assert.equal(inStore((s) => s.getClaim('VARA').state), 'PROVEN');
});

test('F6 · the lead hands work off through dispatch; once work is handed out, its own commits in the orchestrator checkout need --solo', (t) => {
  const { cli, run, git, write, repo, inStore } = monorepo(t);
  cli(['fix', '--id', 'ONLY', '--probe', 'grep -q only VERSION']);
  write('VERSION', 'only\n');
  git('commit', '-qam', 'solo task');
  assert.equal(cli(['admit', '--claim', 'ONLY', '--commit', 'HEAD']).admitted, true);
  cli(['promote']);

  cli(['fix', '--id', 'A', '--probe', 'grep -q aaa VERSION']);
  cli(['fix', '--id', 'B', '--probe', 'grep -q bbb NOTES']);
  cli(['fix', '--id', 'Z', '--probe', 'grep -q zzz VERSION']);
  write('VERSION', 'only zzz\n');
  git('commit', '-qam', 'lead writes claim Z itself');
  const manual = cli(['admit', '--claim', 'Z', '--commit', 'HEAD']);
  assert.equal(manual.admitted, true);
  assert.match(manual.attention.join('\n'), /written in the orchestrator checkout with other claims in flight \(ledger: vendor=lead\)/);
  assert.equal(inStore((s) => s.listChangesForClaim('Z').at(-1).vendor), 'lead', 'never recorded as a subagent');

  const ticket = cli(['dispatch', '--claim', 'B']);
  write('VERSION', 'only zzz aaa\n');
  git('commit', '-qam', 'lead hacks claim A in the orchestrator checkout');
  const refused = run(['admit', '--claim', 'A', '--commit', 'HEAD'], { expect: 1 });
  assert.match(refused.stderr, /ADMIT REFUSED \(lead-solo-commit\).*self-loop dispatch --claim A.*--solo/);
  write('VERSION', 'only zzz aaa dirty\n');
  assert.match(run(['status']).stdout, /LEAD GUARD\s+: 1 uncommitted tracked edit\(s\).*VERSION/);
  git('checkout', '-q', 'VERSION');
  const solo = cli(['admit', '--claim', 'A', '--commit', 'HEAD', '--solo']);
  assert.equal(solo.admitted, true);
  assert.match(solo.attention.join('\n'), /solo: written by the lead/);
  assert.equal(inStore((s) => s.listChangesForClaim('A').at(-1).vendor), 'lead', 'the ledger no longer calls the lead a subagent');

  assert.ok(ticket.worktree.startsWith(path.join(repo, '.warp/worktrees')));
  assert.match(ticket.handoff, /Spawn ONE builder subagent with cwd=.*do not open, edit or commit product files yourself/);
  assert.match(fs.readFileSync(ticket.packFile, 'utf8'), /# TASK B\nRole: builder \(for the agent this pack is handed to/);
  fs.writeFileSync(path.join(ticket.worktree, 'NOTES'), 'bbb\n');
  const adm = cli(['admit', '--claim', 'B']);
  assert.equal(adm.admitted, true);
  assert.equal(git('status', '--porcelain'), '', 'the orchestrator checkout was never written');
  assert.equal(fs.existsSync(ticket.packFile), false);
  assert.equal(run(['admit', '--claim', 'B'], { expect: 1 }).stderr.includes('no-commit'), true);
});

test('F5 · the autonomous loop never admits a candidate that crosses a fence, and tells the next builder why', (t) => {
  const { cli, repo, base, dir, inStore } = monorepo(t);
  cli(['intent', 'add', '--id', 'D-ZERO-KERNEL', '--kind', 'non-goal', '--word', 'W-1', '--deny-writes', 'alphax-kernel', '--text', 'zero-kernel']);
  cli(['fix', '--id', 'OPS', '--scope', 'packages/ops', '--probe', 'grep -q projection packages/ops/src/ops.js']);
  const prompts = path.join(dir, 'prompts.log');
  const agent = `cat >> ${prompts}; echo "export const projection = 1;" >> packages/ops/src/ops.js; echo "// hacked" >> alphax-kernel/k1.js`;
  spawnCli(repo, ['run', '--max-ticks', '4'], { env: { ...baseEnv, WARP_AGENT_CMD: agent }, expect: 0 });
  inStore((store) => {
    assert.equal(store.getClaim('OPS').state, 'QUARANTINE', 'one repair, then isolated: never PROVEN');
    assert.match(store.getClaim('OPS').lastFailureSummary, /FENCE D-ZERO-KERNEL \[W-1\].*alphax-kernel\/k1\.js/);
    assert.equal(store.getFrontier().candidateHead, base);
    assert.equal(store.listAdmissions().length, 0);
  });
  assert.match(fs.readFileSync(prompts, 'utf8'), /FENCE \[D-ZERO-KERNEL\]: do not write alphax-kernel[\s\S]*FENCE D-ZERO-KERNEL \[W-1\] \(deny-writes alphax-kernel\): 1 file\(s\) written across the boundary/,
    'the fence is in the first prompt and the violation is in the repair prompt');
});

test('F5 · a decision probe that is green on Verified Head is owed by every later promotion, and the train names the change that broke it', (t) => {
  const { cli, commit, base, git, inStore } = monorepo(t);
  cli(['probe', 'add', '--id', 'P-KERNEL-API', '--cmd', 'grep -q "export const k1 = 1" alphax-kernel/k1.js']);
  cli(['intent', 'add', '--id', 'D-KERNEL-API', '--kind', 'invariant', '--word', 'W-3', '--probes', 'P-KERNEL-API', '--text', 'k1 stays 1']);
  cli(['probe', 'add', '--id', 'P-LATER', '--cmd', 'test -f later.txt']);
  cli(['intent', 'add', '--id', 'D-LATER', '--kind', 'invariant', '--word', 'W-4', '--probes', 'P-LATER', '--text', 'not built yet']);
  cli(['fix', '--id', 'GOOD', '--probe', 'grep -q good VERSION']);
  cli(['fix', '--id', 'BAD', '--probe', 'test -f bad.txt']);
  const good = commit({ VERSION: 'good\n' });
  assert.equal(cli(['admit', '--claim', 'GOOD', '--base', base, '--commit', good.sha]).admitted, true);
  const bad = commit({ 'bad.txt': 'x\n', 'alphax-kernel/k1.js': 'export const k1 = 2;\n' }, 'breaks the invariant, own probe green');
  assert.equal(cli(['admit', '--claim', 'BAD', '--base', base, '--commit', bad.sha]).admitted, true, 'no claim-level probe sees it');
  const promoted = cli(['promote'], { expect: 0 });
  assert.deepEqual(promoted.regressedDecisions, ['D-KERNEL-API']);
  assert.match(promoted.promotedIds.join(), /^chg-GOOD-/, 'the innocent change still lands');
  assert.match(promoted.conflicts.map((c) => c.changeIds.join()).join(), /^chg-BAD-/, 'ddmin isolates the change that broke the decision');
  assert.match(promoted.attention.join('\n'), /decision D-LATER: its probe is not green on Verified Head and no claim in flight owes it/);
  assert.deepEqual(inStore((s) => [s.getClaim('GOOD').state, s.getClaim('BAD').state]), ['LANDED', 'REPAIR']);
  assert.match(git('show', promoted.advancedTo + ':alphax-kernel/k1.js'), /k1 = 1/);
});

test('F6 · dispatch tickets and worktrees are bounded by the claims still in flight', (t) => {
  const { cli, repo, inStore } = monorepo(t);
  const tickets = () => fs.readdirSync(path.join(repo, '.warp/dispatch')).sort();
  const worktrees = () => fs.readdirSync(path.join(repo, '.warp/worktrees')).length;
  for (let round = 0; round < 6; round++) {
    const id = 'DEAD-' + round;
    cli(['fix', '--id', id, '--probe', 'test -f never-' + round + '.txt']);
    const { worktree } = cli(['dispatch', '--claim', id]);
    for (const attempt of [1, 2]) {
      fs.writeFileSync(path.join(worktree, 'VERSION'), `${round}.${attempt}\n`);
      assert.equal(cli(['admit', '--claim', id], { expect: 1 }).admitted, false);
    }
    assert.equal(inStore((s) => s.getClaim(id).state), 'QUARANTINE');
    assert.ok(tickets().length <= 2 && worktrees() <= 1, `round ${round}: ${tickets()} / ${worktrees()} worktree(s)`);
  }
  cli(['fix', '--id', 'LIVE', '--probe', 'test -f live.txt']);
  cli(['dispatch', '--claim', 'LIVE']);
  assert.deepEqual(tickets(), ['LIVE.builder.md', 'LIVE.json']);
  assert.equal(worktrees(), 1);
});

test('R2 · projection · a setup is built from exactly what it declares to read, so an under-declared input fails closed', (t) => {
  const { cli, profile, builds } = monorepo(t, { buildEmitsTypes: true });
  profile({ setup: [{ ...CONTRACTS_SETUP, reads: ['packages/contracts/src'] }] });
  cli(['fix', '--id', 'A', '--probe', 'node packages/ops/check.mjs']);
  const narrow = cli(['verify', '--claim', 'A']);
  assert.equal(narrow.verdict, 'FAIL');
  assert.match(narrow.receipts[0].stderrPreview, /\[kernel\] setup contracts failed/);
  assert.equal(builds(), 0, 'nothing was built, nothing was published');
  profile({ setup: [CONTRACTS_SETUP] });
  assert.equal(cli(['verify', '--claim', 'A']).verdict, 'PASS');
  assert.equal(builds(), 1);
});

test('R2 · dependencies · host packages are used only while they match the commit, and never lead back into the host tree', (t) => {
  const { cli, commit, git, write, repo } = monorepo(t);
  const lock = (version, workspace = 'packages/contracts') => JSON.stringify({ lockfileVersion: 3, packages: {
    '': { name: 'mono' }, 'node_modules/@dk/contracts': { resolved: workspace, link: true },
    'node_modules/tiny-dep': { version, resolved: 'https://registry.invalid/tiny-dep-' + version + '.tgz', integrity: 'sha512-' + version } } }) + '\n';
  write('package-lock.json', lock('1.0.0'));
  write('node_modules/plugin/package.json', '{"name":"plugin","version":"1.0.0","peerDependencies":{"@dk/contracts":"*"}}');
  write('node_modules/plugin/index.js', "module.exports = require('fs').realpathSync(require.resolve('@dk/contracts/package.json'));\n");
  git('add', 'package-lock.json');
  git('commit', '-q', '-m', 'lock');
  cli(['fix', '--id', 'P', '--probe', `node -e "const p = require('plugin'); console.log(p.startsWith('${repo}/') ? 'HOST-LEAK' : 'IN-CHECKOUT')"`]);
  assert.match(cli(['verify', '--claim', 'P']).receipts[0].stdoutPreview, /IN-CHECKOUT/);
  assert.ok(fs.existsSync(path.join(repo, 'node_modules/plugin/index.js')), 'the host copy is untouched');
  const drift = cli(['verify', '--claim', 'P', '--commit', commit({ 'package-lock.json': lock('2.0.0') }).sha]);
  assert.equal(drift.verdict, 'UNKNOWN');
  assert.match(drift.receipts[0].stderrPreview, /dependency drift: package-lock\.json/);
  assert.equal(cli(['verify', '--claim', 'P', '--commit', commit({ 'package-lock.json': lock('1.0.0', 'packages/contracts-next') }).sha]).verdict, 'PASS');
});

test('R2 · diagnostics · the first real diagnostic is captured while the stream flows, and a bound in a message is part of it', (t) => {
  const { cli } = monorepo(t);
  const flood = "printf '%010000d\\n' 0";
  for (const id of ['ops', 'vara']) {
    const fix = (name, probe) => cli(['fix', '--id', name + '-' + id, '--scope', 'packages/' + id, '--probe', probe]);
    fix('MID', `${flood}; echo "src/shared.ts(7,3): error TS2339: Property 'x' does not exist"; ${flood}; false # ${id}`);
    fix('GAP', `echo "AssertionError: max gap ${id === 'ops' ? 350 : 5000}ms exceeded" >&2; echo "    at check ($PWD/src/stream.mjs:10:1)" >&2; false`);
    fix('DUR', `echo "Error: socket closed after ${id === 'ops' ? 1203 : 1377}ms" >&2; echo "    at read ($PWD/src/net.mjs:20:1)" >&2; false`);
  }
  const res = cli(['matrix', '--jobs', '4']);
  const clusterOf = Object.fromEntries(res.clusters.flatMap((c) => c.claimIds.map((id) => [id, c.clusterId])));
  assert.match(res.matrix['MID-ops']['P-MID-ops'].signature, /^src\/shared\.ts\(#\): error TS2339/, '20 KB of output around it, 4 KiB kept at each end');
  assert.equal(clusterOf['MID-ops'], clusterOf['MID-vara'], 'one diagnostic at one place in shared code: one root cause');
  assert.notEqual(clusterOf['GAP-ops'], clusterOf['GAP-vara'], '350ms and 5000ms are different requirements');
  assert.equal(clusterOf['DUR-ops'], clusterOf['DUR-vara'], 'a measured duration is noise');
});

test('R2 · holdout and race · a holdout clusters on what it saw and publishes nothing; a probe redefined mid-sweep earns no credit', async (t) => {
  const { repo, dir, git, base } = monorepo(t);
  const store = openStore(path.join(dir, 'db'));
  t.after(() => store.close());
  const detail = 'TypeError: oracle expects the secret shape\n    at check (/tmp/x/warp-probe-aaa/tree/src/auth.js:3:9)';
  const claims = ['a', 'b'].map((id) => {
    store.putProbe({ id: 'H-' + id, command: 'false # ' + id, holdout: true });
    return store.putClaim({ id, scope: ['packages/' + id], requiredProbeIds: ['H-' + id] });
  });
  const res = await buildFailureMatrix({ store, repoDir: repo, baseSha: base, claims, evaluateProbeFn: async () => ({ receipt: { passed: false, exitCode: 1, stderrPreview: detail } }) });
  assert.equal(res.matrix.a['H-a'].signature, 'holdout failed');
  assert.deepEqual(res.clusters.map((c) => c.claimIds), [['a', 'b']], 'the same hidden failure is still one root cause');
  assert.doesNotMatch(JSON.stringify(res), /secret shape/);

  store.setCandidateHead(base, null);
  store.setVerifiedHead(base, null);
  const open = ['x', 'y'].map((id) => {
    store.putProbe({ id: 'R-' + id, command: 'grep -q ' + id + ' VERSION' });
    return store.putClaim({ id, scope: [id], requiredProbeIds: ['R-' + id] });
  });
  await buildFailureMatrix({ store, repoDir: repo, baseSha: base, claims: open, evaluateProbeFn: evaluateProbe });
  fs.writeFileSync(path.join(repo, 'VERSION'), 'x\n');
  git('commit', '-qam', 'x only');
  const head = git('rev-parse', 'HEAD');
  store.setCandidateHead(head, base);
  const race = await sweepCollateralFixes({ store, repoDir: repo, candidateSha: head, primaryClaimId: 'x', changeId: 'race',
    evaluateProbeFn: async ({ probe }) => { store.putProbe({ ...probe, command: 'false' }); return { receipt: { passed: true } }; } });
  assert.equal(race.canceledCount, 0, 'a pass observed for a definition that no longer exists cancels nothing');
});

test('R2 · retention · receipts of one head stay bounded while its evidence keys keep changing', (t) => {
  const { open, stateDir } = scratch(t);
  let store = open();
  store.setVerifiedHead('fixed', null);
  store.setCandidateHead('fixed', null);
  for (let i = 1; i <= 3000; i++) {
    store.mintAndStoreReceipt({ probeId: 'one', commitSha: 'fixed', exitCode: 0, evidenceKey: sha256('environment ' + i) });
    if (i % 100 === 0) { store.close(); store = open(stateDir); }
  }
  assert.ok(store.listReceiptsForCommit('fixed').length < 600, 'bounded without anyone calling compact');
  store.compact();
  assert.ok(store.listReceiptsForCommit('fixed').length <= 4);
  assert.ok(store.getCachedReceipt(sha256('environment 3000')), 'the newest evidence is still a cache hit');
});

test('R2 · tags · a tag is part of a commit only when it is reachable from it', (t) => {
  const { cli, commit, git, base } = monorepo(t);
  cli(['fix', '--id', 'T', '--probe', 'git describe --tags --abbrev=0 && git tag | wc -l']);
  const before = cli(['verify', '--claim', 'T', '--commit', base]).receipts[0];
  assert.match(before.stdoutPreview, /^v9\n\s*1\b/);
  git('tag', 'v10', commit({ VERSION: '1\n' }).sha);
  const after = cli(['verify', '--claim', 'T', '--commit', base]).receipts[0];
  assert.equal(after.evidenceKey, before.evidenceKey, 'a tag on a later commit is invisible and changes nothing');
  git('tag', '-d', 'v9');
  git('tag', 'v9b', base);
  const moved = cli(['verify', '--claim', 'T', '--commit', base]).receipts[0];
  assert.notEqual(moved.evidenceKey, before.evidenceKey, 'a reachable tag that changed is new evidence, never a stale cache hit');
  assert.match(moved.stdoutPreview, /^v9b\n/);
});

test('R2 · wave · one file registers probes, decisions and a slice DAG, and dispatch follows the DAG', (t) => {
  const { cli, run, dir, inStore } = monorepo(t);
  const plan = path.join(dir, 'plan.json');
  const put = (value) => fs.writeFileSync(plan, JSON.stringify(value));
  put({ claims: [{ id: 'A', after: ['B'], probe: 'true' }, { id: 'B', after: ['A'], probe: 'true' }] });
  const cycle = run(['wave', '--file', plan]);
  assert.equal(cycle.status, 1);
  assert.match(cycle.stdout + cycle.stderr, /cycle or unknown prerequisite among A, B/);
  put({
    probes: [{ id: 'P-KERNEL-API', cmd: 'grep -q "k1 = 1" alphax-kernel/k1.js' }],
    decisions: [{ id: 'D-ZERO-KERNEL', kind: 'non-goal', word: 'W-1', denyWrites: 'alphax-kernel/**', text: 'zero-kernel projection' },
      { id: 'D-KERNEL-API', kind: 'invariant', word: 'W-2', probes: 'P-KERNEL-API', text: 'k1 stays 1' }],
    claims: [{ id: 'WIRE', probe: 'grep -q wire VERSION' }, { id: 'OPS', after: ['WIRE'], probe: 'grep -q ops VERSION' }, { id: 'VARA', after: ['WIRE'], probe: 'grep -q vara VERSION' }],
  });
  assert.deepEqual(cli(['wave', '--file', plan]).levels, [['WIRE'], ['OPS', 'VARA']]);
  inStore((store) => {
    assert.deepEqual(store.getClaim('OPS').after, ['WIRE']);
    assert.equal(store.getClaim('A'), null, 'the refused plan registered nothing');
  });
  const early = cli(['dispatch', '--claim', 'OPS']);
  assert.deepEqual([early.dispatched, early.reason, early.pending], [false, 'prerequisite-pending', ['WIRE']]);
  const ticket = cli(['dispatch', '--claim', 'WIRE']);
  fs.writeFileSync(path.join(ticket.worktree, 'VERSION'), 'wire\n');
  execFileSync('git', ['commit', '-qam', 'wire'], { cwd: ticket.worktree, env: baseEnv });
  assert.equal(cli(['admit', '--claim', 'WIRE']).admitted, true);
  const next = cli(['dispatch', '--claim', 'OPS']);
  assert.equal(fs.readFileSync(path.join(next.worktree, 'VERSION'), 'utf8'), 'wire\n', 'the downstream slice starts from the admitted contract');
});
