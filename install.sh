#!/usr/bin/env bash
set -euo pipefail

MIGRATE_V09=0
HOOK_MODE=keep
LOCAL_SRC="${SELF_LOOP_LOCAL_SRC:-${WARP_LOCAL_SRC:-}}"
for arg in "$@"; do
  case "$arg" in
    --local) LOCAL_SRC="${LOCAL_SRC:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}" ;;
    --migrate-v09) MIGRATE_V09=1 ;;
    --enable-v3-hooks) HOOK_MODE=enable ;;
    --disable-v3-hooks) HOOK_MODE=disable ;;
    -h|--help)
      cat <<'EOF'
Self-Loop v5 Installer

Usage:
  ./install.sh [--local] [--migrate-v09] [--enable-v3-hooks|--disable-v3-hooks]

Options:
  --local             Install the local checkout's committed HEAD offline.
  --migrate-v09       Remove legacy Self-Loop hooks from ~/.gemini/config/hooks.json
                      and ~/.claude/settings.json (creates .v09.bak backups).
  --enable-v3-hooks   Register the native PreToolUse guard for existing harnesses.
  --disable-v3-hooks  Remove the native guard. Hook settings stay untouched by default.

Environment overrides:
  SELF_LOOP_LOCAL_SRC  Local Git checkout to install instead of fetching a remote branch
  SELF_LOOP_REPO_URL   Git repository URL (default: https://github.com/X32Studio/self-loop.git)
  SELF_LOOP_BRANCH     Git branch or tag  (default: main)
  SELF_LOOP_HOME       Install directory  (default: ~/.self-loop)
  SELF_LOOP_BIN_DIR    Symlink directory  (default: ~/.local/bin)
EOF
      exit 0
      ;;
    *) echo "Unknown installer option: $arg" >&2; exit 2 ;;
  esac
done

REPO_URL="${SELF_LOOP_REPO_URL:-${WARP_REPO_URL:-https://github.com/X32Studio/self-loop.git}}"
BRANCH="${SELF_LOOP_BRANCH:-${WARP_BRANCH:-main}}"
INSTALL_DIR="${SELF_LOOP_HOME:-${WARP_HOME:-$HOME/.self-loop}}"
BIN_DIR="${SELF_LOOP_BIN_DIR:-${WARP_BIN_DIR:-$HOME/.local/bin}}"

echo "==> Installing Self-Loop v5 to $INSTALL_DIR ..."
mkdir -p "$BIN_DIR"

if [ -n "$LOCAL_SRC" ]; then
  LOCAL_SRC="$(cd "$LOCAL_SRC" && pwd -P)"
  if [ ! -d "$INSTALL_DIR/.git" ]; then
    git init -q -b main "$INSTALL_DIR"
    git -C "$INSTALL_DIR" remote add origin "$REPO_URL"
  fi
  git -C "$INSTALL_DIR" fetch "$LOCAL_SRC" HEAD
  git -C "$INSTALL_DIR" checkout -B main FETCH_HEAD
elif [ -d "$INSTALL_DIR/.git" ]; then
  git -C "$INSTALL_DIR" fetch --depth 1 origin "$BRANCH"
  git -C "$INSTALL_DIR" checkout -B "$BRANCH" FETCH_HEAD
else
  git clone --depth 1 --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
fi

chmod +x "$INSTALL_DIR/bin/self-loop" "$INSTALL_DIR/src/cli.mjs"
ln -sfn "$INSTALL_DIR/bin/self-loop" "$BIN_DIR/self-loop"
rm -f "$BIN_DIR/warp" "$BIN_DIR/self-loop-v3"
if [ "${INSTALL_DIR%/}" != "$HOME/.warp-loop" ] && [ -d "$HOME/.warp-loop/.git" ]; then
  rm -rf "$HOME/.warp-loop"
fi

has_legacy_hooks() {
  [ -f "$1" ] && grep -qE 'self-loop-release|lead-guard|word-gate|owner-words|self-loop\.mjs[[:space:]]+start' "$1"
}

configure_hooks() {
  node --no-warnings --input-type=module - "$BIN_DIR" "$MIGRATE_V09" "$HOOK_MODE" <<'NODE'
import fs from 'node:fs';
import path from 'node:path';

const [, , bin, migrate, mode] = process.argv;
const legacy = /lead-guard|word-gate|owner-words|self-loop\.mjs\s+start\b/;
const native = /(?:^|[/'"])self-loop['"]?\s+hook\s+pre-tool\s+--harness\s+(?:claude|antigravity)\s*$/;
const executable = path.resolve(bin, 'self-loop');
const quoted = /^[\w./-]+$/.test(executable) ? executable : "'" + executable.replaceAll("'", "'\\''") + "'";

// Keep unrelated commands within the same matcher, including their original options.
function strip(groups, matches, onlyEvent) {
  if (!groups || typeof groups !== 'object') return;
  for (const [event, entries] of Object.entries(groups)) {
    if (onlyEvent && event !== onlyEvent) continue;
    if (!Array.isArray(entries) || !entries.length) continue;
    groups[event] = entries.filter(entry => {
      if (matches.test(entry?.command)) return false;
      if (!Array.isArray(entry?.hooks) || !entry.hooks.length) return true;
      entry.hooks = entry.hooks.filter(hook => !matches.test(hook?.command));
      return entry.hooks.length > 0;
    });
    if (!groups[event].length) delete groups[event];
  }
}

for (const harness of ['antigravity', 'claude']) {
  const ag = harness === 'antigravity';
  const base = path.join(process.env.HOME, ag ? '.gemini' : '.claude');
  if (!fs.existsSync(base)) continue;
  const file = path.join(base, ag ? 'config/hooks.json' : 'settings.json');
  const exists = fs.existsSync(file);
  if (!exists && mode !== 'enable') continue;
  const data = exists ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const before = JSON.stringify(data);
  if (migrate === '1') {
    if (ag) {
      for (const groups of [data, data.hooks]) {
        const block = JSON.stringify(groups?.['self-loop']);
        if (block && (block.includes('self-loop-release') || legacy.test(block))) delete groups['self-loop'];
      }
    }
    strip(data.hooks, legacy);
    if (JSON.stringify(data) !== before) {
      fs.copyFileSync(file, file + '.v09.bak');
      console.log('==> Removed legacy v0.9 hooks in ' + file + ' (backup: ' + file + '.v09.bak)');
    }
  }
  if (mode !== 'keep') {
    const command = quoted + ' hook pre-tool --harness ' + harness;
    const group = { matcher: '*', hooks: [{ type: 'command', command, timeout: 10 }] };
    if (ag) {
      if (mode === 'enable') data['self-loop'] = { enabled: true, PreToolUse: [group] };
      else {
        const block = data['self-loop'];
        if (block?.PreToolUse) {
          strip(block, native, 'PreToolUse');
          if (Object.keys(block).every(key => key === 'enabled')) delete data['self-loop'];
        }
      }
    } else {
      strip(data.hooks, native, 'PreToolUse');
      if (mode === 'enable') {
        data.hooks ??= {};
        data.hooks.PreToolUse ??= [];
        data.hooks.PreToolUse.push(group);
      }
    }
  }
  if (JSON.stringify(data) === before) continue;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const dest = exists ? fs.realpathSync(file) : file;
  const tmp = dest + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: exists ? fs.statSync(file).mode : 0o600 });
  fs.renameSync(tmp, dest);
}
NODE
}

if [ "$MIGRATE_V09" -eq 1 ] || [ "$HOOK_MODE" != keep ]; then
  configure_hooks
elif has_legacy_hooks "$HOME/.gemini/config/hooks.json" || has_legacy_hooks "$HOME/.claude/settings.json"; then
  echo "   NOTE   : Legacy Self-Loop v0.9 hooks detected (left untouched). Re-run with --migrate-v09 to disarm them."
fi

# Install SKILL.md into existing agent skill directories as a regular file. A symlink into
# $INSTALL_DIR is outside what an agent sandbox grants to its skills directory (Permission denied).
# Re-running install.sh refreshes the copy; an older symlink is removed first, never written through.
# Any retired `warp` skill directory is actively removed.
for base in "$HOME/.agents/skills" "$HOME/.claude/skills" "$HOME/.codex/skills" "$HOME/.gemini/config/skills" "$HOME/.pi/agent/skills"; do
  if [ -d "$(dirname "$base")" ]; then
    if [ -f "$INSTALL_DIR/skills/intent-negotiator/SKILL.md" ]; then
      if [ -L "$base/intent-negotiator" ]; then rm -f "$base/intent-negotiator"; fi
      mkdir -p "$base/intent-negotiator"
      tmp="$base/intent-negotiator/.SKILL.md.tmp.$$"
      install -m 0644 "$INSTALL_DIR/skills/intent-negotiator/SKILL.md" "$tmp"
      mv -f "$tmp" "$base/intent-negotiator/SKILL.md"
    fi
    if [ -L "$base/self-loop" ]; then rm -f "$base/self-loop"; fi
    mkdir -p "$base/self-loop"
    tmp="$base/self-loop/.SKILL.md.tmp.$$"
    install -m 0644 "$INSTALL_DIR/SKILL.md" "$tmp"
    mv -f "$tmp" "$base/self-loop/SKILL.md"
    rm -rf "$base/warp"
  fi
done


echo "==> Running self-verification suite on this host ($(node -v)) ..."
(cd "$INSTALL_DIR" && npm test --silent && ./bin/self-loop check --repo .)

echo ""
echo "Self-Loop v5 installed and verified!"
echo "   Binary   : $BIN_DIR/self-loop"
if [[ ":$PATH:" != *":$BIN_DIR:"* ]]; then
  echo "   NOTE     : Add $BIN_DIR to PATH: export PATH=\"$BIN_DIR:\$PATH\""
fi
