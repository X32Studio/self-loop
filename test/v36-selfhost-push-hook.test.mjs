import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { cleanGitEnv } from '../src/schema.mjs';
import { openStore } from '../src/store.mjs';
import { createTempGitRepoFixture } from './helpers/repo-fixture.mjs';
import { eventsOf } from './helpers/store-fixture.mjs';

const checkout = path.resolve(import.meta.dirname, '..');
function fixture(t) {
  const fx = createTempGitRepoFixture(t, { tracked: 'base' });
  const home = path.join(fx.root, 'home');
  fs.mkdirSync(home);
  const env = cleanGitEnv({ HOME: home, WARP_HOME: path.join(home, 'install'), WARP_BIN_DIR: path.join(home, 'bin'), WARP_LOCAL_SRC: null });
  const run = (args, status = 0, input = '') => {
    const res = spawnSync(process.execPath, ['--no-warnings', path.join(checkout, 'src/cli.mjs'), ...args], {
      cwd: fx.repoDir, encoding: 'utf8', env, input,
    });
    assert.equal(res.status, status, [args.join(' '), res.stdout, res.stderr].join('\n'));
    return res.stdout;
  };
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

test('push rejects force, missing state, empty frontier and tracked dirt before contacting Git remotes', t => {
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

test('push certifies the entire batch, preserves annotated tags and records only real publications', t => {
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
    refs: refs.map(ref => ({ ref, commitSha: ref === 'v3' ? baseSha : tip })),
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

test('push handles detached HEAD, missing remotes, default branch and explicit destinations without deleting', t => {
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
  test(harness + ' hook checks command positions, wrappers and substitutions without matching prose', t => {
    const { hook, run } = fixture(t);
    const shell = cmd => harness === 'antigravity' ? ag('run_command', { CommandLine: cmd }) : claude('Bash', { command: cmd });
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

test('hook decodes all argument carriers and locks only the host hook settings', t => {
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

test('hook guards only non-ignored orchestrator edits while a builder ticket is live', t => {
  const { root, repoDir, cli, write, hook } = fixture(t);
  const edit = file_path => hook({ cwd: repoDir, ...claude('Edit', { file_path }) });
  assert.equal(edit('tracked'), '');
  assert.ok(!fs.existsSync(path.join(repoDir, '.warp')));
  cli('init');
  write('.gitignore', 'ignored/\ntracked\n');
  const wtDir = path.join(repoDir, '.warp/worktrees/C');
  fs.mkdirSync(wtDir, { recursive: true });
  const ticket = role => write('.warp/dispatch/C.json', JSON.stringify({ role, wtDir }));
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

function installer(t) {
  const { repoDir, home, env, commit } = fixture(t);
  for (const item of ['src', 'bin', 'install.sh', 'SKILL.md']) {
    fs.cpSync(path.join(checkout, item), path.join(repoDir, item), { recursive: true });
  }
  // Exercise the real installer and launchers without recursively invoking this test.
  commit('offline installer', { 'package.json': JSON.stringify({ scripts: { test: './bin/self-loop hook --help' } }) });
  const install = (args, overrides = {}) => execFileSync('bash', ['install.sh', ...args], {
    cwd: repoDir, encoding: 'utf8', env: { ...env, WARP_REPO_URL: repoDir, ...overrides }, stdio: 'pipe',
  });
  const agFile = path.join(home, '.gemini/config/hooks.json');
  const ccFile = path.join(home, '.claude/settings.json');
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  const save = (file, data) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data));
  };
  return { agFile, ccFile, repoDir, home, env, install, read, save };
}

test('installer leaves hooks untouched by default and migrates both legacy formats with backups', t => {
  const { agFile, ccFile, install, read, save } = installer(t);
  const paseo = { type: 'command', command: 'paseo hooks claude' };
  const legacy = ['lead-guard', 'word-gate', 'owner-words'].map(name => ({ command: 'node ~/self-loop-release/' + name + '.mjs' }));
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

test('offline migrate + enable installs live hooks exactly once, disable preserves user settings', t => {
  const { agFile, ccFile, repoDir, env, install, read, save } = installer(t);
  const user = { matcher: '*', hooks: [{ command: 'paseo hooks claude' }] };
  const agOriginal = { other: { enabled: false } };
  const ccOriginal = { model: 'custom', hooks: { PreToolUse: [user] } };
  save(agFile, { ...agOriginal, 'self-loop': { PreToolUse: [{ command: '/self-loop-release/custom' }] } });
  save(ccFile, { ...ccOriginal, hooks: { PreToolUse: [user, { command: 'lead-guard.mjs' }] } });
  const args = ['--local', '--migrate-v09', '--enable-v3-hooks'];
  install(args, { WARP_REPO_URL: path.join(repoDir, 'missing') });
  install(args);
  const group = harness => ({
    matcher: '*', hooks: [{ type: 'command', command: env.WARP_BIN_DIR + '/self-loop hook pre-tool --harness ' + harness, timeout: 10 }],
  });
  const agInstalled = read(agFile);
  const ccInstalled = read(ccFile);
  assert.deepEqual(agInstalled, { ...agOriginal, 'self-loop': { enabled: true, PreToolUse: [group('antigravity')] } });
  assert.deepEqual(ccInstalled, { ...ccOriginal, hooks: { PreToolUse: [user, group('claude')] } });
  const invoke = (group, payload) => execFileSync('sh', ['-c', group.hooks[0].command], {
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

test('WARP_LOCAL_SRC creates missing config files only in existing harness homes', t => {
  const { home, repoDir, agFile, ccFile, install, read } = installer(t);
  fs.mkdirSync(path.join(home, '.gemini'));
  install(['--enable-v3-hooks'], { WARP_LOCAL_SRC: repoDir, WARP_REPO_URL: path.join(repoDir, 'missing') });
  assert.ok(read(agFile)['self-loop'].enabled);
  assert.ok(!fs.existsSync(ccFile));
});
