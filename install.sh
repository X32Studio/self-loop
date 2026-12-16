#!/usr/bin/env bash
set -euo pipefail

MIGRATE_V09=0
for arg in "$@"; do
  case "$arg" in
    --migrate-v09)
      MIGRATE_V09=1
      ;;
    -h|--help)
      cat <<'EOF'
Self-Loop v3 (Warp Kernel) Installer

Usage:
  ./install.sh [--migrate-v09]

Options:
  --migrate-v09   Opt-in cleanup of legacy Self-Loop v0.9 blocking hooks in
                  ~/.gemini/config/hooks.json and ~/.claude/settings.json
                  (creates .v09.bak backups). By default, global agent hook
                  files are NEVER modified.

Environment overrides:
  WARP_REPO_URL   Git repository URL (default: https://github.com/X32Studio/self-loop.git)
  WARP_BRANCH     Git branch or tag  (default: main)
  WARP_HOME       Install directory  (default: ~/.warp-loop)
  WARP_BIN_DIR    Symlink directory  (default: ~/.local/bin)
EOF
      exit 0
      ;;
  esac
done

REPO_URL="${WARP_REPO_URL:-https://github.com/X32Studio/self-loop.git}"
BRANCH="${WARP_BRANCH:-main}"
INSTALL_DIR="${WARP_HOME:-$HOME/.warp-loop}"
BIN_DIR="${WARP_BIN_DIR:-$HOME/.local/bin}"

echo "==> Installing Self-Loop v3 (Warp Kernel) to $INSTALL_DIR ..."
mkdir -p "$BIN_DIR"

if [ -d "$INSTALL_DIR/.git" ]; then
  git -C "$INSTALL_DIR" fetch --depth 1 origin "$BRANCH"
  git -C "$INSTALL_DIR" checkout -B "$BRANCH" FETCH_HEAD
else
  rm -rf "$INSTALL_DIR"
  git clone --depth 1 --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
fi

chmod +x "$INSTALL_DIR/bin/self-loop" "$INSTALL_DIR/bin/warp" "$INSTALL_DIR/src/cli.mjs"
ln -sfn "$INSTALL_DIR/bin/self-loop" "$BIN_DIR/self-loop"
ln -sfn "$INSTALL_DIR/bin/warp" "$BIN_DIR/warp"
ln -sfn "$INSTALL_DIR/bin/self-loop" "$BIN_DIR/self-loop-v3"

has_legacy_hooks() {
  local file="$1"
  [ -f "$file" ] && grep -qE "lead-guard\.mjs|word-gate\.mjs|owner-words\.mjs" "$file" 2>/dev/null
}

clean_legacy_hooks() {
  local file="$1"
  if has_legacy_hooks "$file"; then
    cp "$file" "${file}.v09.bak"
    node --no-warnings - "$file" <<'NODE'
import fs from 'node:fs';
const p = process.argv[2];
try {
  const data = JSON.parse(fs.readFileSync(p, 'utf8'));
  const isLegacy = (s) => typeof s === 'string' && /(?:lead-guard|word-gate|owner-words)\.mjs/.test(s);
  const stripArr = (arr) => arr.filter((item) => {
    if (isLegacy(item?.command)) return false;
    if (Array.isArray(item?.hooks)) {
      item.hooks = item.hooks.filter((h) => !isLegacy(h?.command));
      return item.hooks.length > 0;
    }
    return true;
  });
  if (data && typeof data.hooks === 'object') {
    for (const k of Object.keys(data.hooks)) {
      if (Array.isArray(data.hooks[k])) data.hooks[k] = stripArr(data.hooks[k]);
      if (Array.isArray(data.hooks[k]) && data.hooks[k].length === 0) delete data.hooks[k];
    }
  }
  fs.writeFileSync(p, JSON.stringify(data, null, 2) + '\n', 'utf8');
  console.log(`==> Disarmed legacy v0.9 blocking hooks in ${p} (backup: ${p}.v09.bak)`);
} catch (e) {
  console.warn(`==> Skipped hook cleanup in ${p}: ${e.message}`);
}
NODE
  fi
}

if [ "$MIGRATE_V09" -eq 1 ]; then
  clean_legacy_hooks "$HOME/.gemini/config/hooks.json"
  clean_legacy_hooks "$HOME/.claude/settings.json"
elif has_legacy_hooks "$HOME/.gemini/config/hooks.json" || has_legacy_hooks "$HOME/.claude/settings.json"; then
  echo "   NOTE   : Legacy Self-Loop v0.9 hooks detected (left untouched). Re-run with --migrate-v09 to disarm them."
fi

# Install SKILL.md into existing agent skill directories as a regular file. A symlink into
# $INSTALL_DIR is outside what an agent sandbox grants to its skills directory (Permission denied).
# Re-running install.sh refreshes the copy; an older symlink is removed first, never written through.
# The `warp` copy is an alias: it takes its own name and is invoked by the user only, so an agent
# sees one skill to choose, not the same skill twice.
for base in "$HOME/.agents/skills" "$HOME/.claude/skills" "$HOME/.codex/skills" "$HOME/.gemini/config/skills"; do
  if [ -d "$(dirname "$base")" ]; then
    for name in self-loop warp; do
      mkdir -p "$base/$name"
      tmp="$base/$name/.SKILL.md.tmp.$$"
      if [ "$name" = "warp" ]; then
        awk 'NR<=5 && $0=="name: self-loop" { print "name: warp"; print "disable-model-invocation: true"; next } { print }' "$INSTALL_DIR/SKILL.md" > "$tmp"
        chmod 0644 "$tmp"
      else
        install -m 0644 "$INSTALL_DIR/SKILL.md" "$tmp"
      fi
      mv -f "$tmp" "$base/$name/SKILL.md"
    done
  fi
done


echo "==> Running self-verification suite on this host ($(node -v)) ..."
(cd "$INSTALL_DIR" && npm test --silent && ./bin/self-loop check --repo .)

echo ""
echo "Self-Loop v3 (Warp Kernel) installed and verified!"
echo "   Binaries : $BIN_DIR/self-loop  (alias: $BIN_DIR/warp)"
if [[ ":$PATH:" != *":$BIN_DIR:"* ]]; then
  echo "   NOTE     : Add $BIN_DIR to PATH: export PATH=\"$BIN_DIR:\$PATH\""
fi
