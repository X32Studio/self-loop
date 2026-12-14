import fs from 'node:fs';
import path from 'node:path';

export const PONYTAIL_LADDER_PROMPT = [
  'PONYTAIL 6-RUNG MINIMALISM LADDER (Lazy, Never Careless):',
  '  1. YAGNI: Does this abstraction/branch need to exist at all? If not, delete or skip it.',
  '  2. Existing Repo: Reuse helpers/patterns already in the codebase before inventing new ones.',
  '  3. Standard Library: Prefer built-in runtime stdlib (e.g. node:sqlite, node:crypto, node:test).',
  '  4. Native Platform: Use native OS / Git plumbing / browser features over custom wrappers.',
  '  5. Installed Manifest: Reuse already-installed packages; avoid adding new third-party dependencies.',
  '  6. Minimum Viable Diff: Write the smallest safe change; never skip security, data-loss, or boundary validation.',
  '  Deliberate pragmatic shortcuts or product-side lubrications may be tagged inline with `shortcut: <reason>` or `lubricate: <reason>`.',
].join('\n');

const IGNORED_DIRS = new Set(['.git', '.warp', 'node_modules', 'dist', 'build', '.next', 'coverage']);
const TAG_RE = /^\s*(?:\/\/|#|\/\*+|\*|--)\s*(shortcut|ponytail|lubricate)\s*:\s*(.+?)(?:\*\/)?$/i;

export function harvestShortcuts(repoDir) {
  const entries = [];
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (IGNORED_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && /\.(mjs|cjs|js|ts|tsx|jsx|py|go|rs|sh|sql|yaml|yml)$/i.test(ent.name)) {
        const rel = path.relative(repoDir, full).split(path.sep).join('/');
        const lines = fs.readFileSync(full, 'utf8').split('\n');
        for (let i = 0; i < lines.length; i++) {
          const m = lines[i].match(TAG_RE);
          if (m) {
            entries.push({
              kind: m[1].toLowerCase(),
              file: rel,
              line: i + 1,
              note: m[2].trim(),
            });
          }
        }
      }
    }
  }
  if (fs.existsSync(repoDir)) walk(repoDir);
  return entries;
}

export function countManifestDependencyDelta(rawDiff) {
  let delta = 0;
  let inDeps = false;
  for (const line of rawDiff.split('\n')) {
    if (line.startsWith('+++ b/')) {
      const f = line.slice(6).trim();
      inDeps = /(?:package\.json|pyproject\.toml|Cargo\.toml|go\.mod)$/.test(f);
      continue;
    }
    if (!inDeps || line.startsWith('+++') || line.startsWith('---')) continue;
    if (/^\+\s*"[^"]+"\s*:\s*"[\^~>=<0-9*]/.test(line) && !/"(?:name|version|type|main|node)"/.test(line)) delta++;
    if (/^-\s*"[^"]+"\s*:\s*"[\^~>=<0-9*]/.test(line) && !/"(?:name|version|type|main|node)"/.test(line)) delta--;
  }
  return delta;
}
