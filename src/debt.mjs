import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from './schema.mjs';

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

function filesUnder(repoDir, dir, recursive = false) {
  const here = path.join(repoDir, dir);
  if (!fs.existsSync(here)) return [];
  const files = [];
  for (const entry of fs.readdirSync(here, { withFileTypes: true })) {
    const file = dir + '/' + entry.name;
    if (entry.isDirectory() && recursive && !IGNORED_DIRS.has(entry.name)) {
      files.push(...filesUnder(repoDir, file, true));
    } else if (entry.isFile()) files.push(file);
  }
  return files.sort();
}

// Cheap lexical scan when the caller has no graph. Skip quoted strings and comments
// so documentation of an unused export does not count as a use.
function identifiersOnly(source) {
  return source.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g, ' ');
}

function exportedNames(code) {
  const names = new Set();
  for (const m of code.matchAll(/\bexport\s+(?:(?:async\s+)?(?:function\s*\*?|class|\*\s+as)\s+([\w$]+)|\{([^}]*)\}|(?:const|let|var)\s+([^;\n]+))/g)) {
    if (m[1]) names.add(m[1]);
    else if (m[2]) {
      for (const item of m[2].split(',')) {
        const name = item.trim().split(/\s+as\s+/).at(-1);
        if (name) names.add(name);
      }
    } else if (m[3]) {
      // Multiple declarations can share an export. Ignore commas inside initializers.
      let depth = 0;
      let binding = true;
      for (const token of m[3].match(/[\w$]+|[()[\]{},]/g) ?? []) {
        if ('([{'.includes(token)) depth++;
        else if (')]}'.includes(token)) depth--;
        else if (!depth && token === ',') binding = true;
        else if (!depth && binding) { names.add(token); binding = false; }
      }
    }
  }
  return names;
}

function indexWindows(file, lines, windows) {
  const window = [];
  let inComment = false;
  let inImport = false;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();
    if (inComment || line.startsWith('/*')) {
      const end = line.indexOf('*/');
      inComment = end === -1;
      if (inComment) continue;
      line = line.slice(end + 2).trim();
    }
    if (!line || /^(?:\/\/|[{}];?$)/.test(line)) continue;
    if (inImport || /^import\b(?!\s*\()/.test(line)) {
      inImport = !/['";]/.test(line);
      continue;
    }
    window.push({ text: line.replace(/\s+/g, ' '), line: i + 1 });
    if (window.length < 6) continue;
    const key = window.map(row => row.text).join('\n');
    const location = { file, startLine: window[0].line };
    const existing = windows.get(key);
    if (existing) existing.push(location);
    else windows.set(key, [location]);
    window.shift();
  }
}

function findDeadCommands(repoDir, knownCommands) {
  if (knownCommands == null) return [];
  const known = new Set(knownCommands);
  const dead = [];
  for (const file of ['README.md', 'SKILL.md', 'ARCHITECTURE.md', 'src/pack.mjs']) {
    const full = path.join(repoDir, file);
    if (!fs.existsSync(full)) continue;
    const source = fs.readFileSync(full, 'utf8').replace(/\\`/g, '`');
    const commands = new Set();
    for (const m of source.matchAll(/`(?:self-loop|warp)[ \t]+([a-z][a-z0-9-]*)(?:[ \t][^`\n]*)?`/g)) {
      if (!known.has(m[1])) commands.add(m[1]);
    }
    for (const command of commands) dead.push({ file, command });
  }
  return dead;
}

export function scanStructuralCleanliness(repoDir, { graph = null, knownCommands = null } = {}) {
  const tests = filesUnder(repoDir, 'test', true);
  const waveNamedTestFiles = tests.filter(file => /^(v\d+[-_]|track\d*[-_]|r\d+[-_])/i.test(path.basename(file)));
  const windows = new Map();
  const monoliths = [];
  const definitions = [];
  const sources = new Map();
  let totalSrcLines = 0;
  for (const file of filesUnder(repoDir, 'src')) {
    if (!file.endsWith('.mjs')) continue;
    const source = fs.readFileSync(path.join(repoDir, file), 'utf8');
    const lines = source.split('\n');
    if (!lines.at(-1)) lines.pop();
    totalSrcLines += lines.length;
    monoliths.push({ file, lines: lines.length });
    indexWindows(file, lines, windows);
    const code = identifiersOnly(source);
    sources.set(file, code);
    if (file === 'src/cli.mjs' || file === 'src/index.mjs') continue;
    const names = graph?.nodes?.get(file)?.exports ?? exportedNames(code);
    for (const symbol of names) if (symbol !== 'default' && symbol !== '*') definitions.push({ file, symbol });
  }
  const duplicateBlocks = [];
  for (const [key, locations] of windows) {
    if (locations.some(loc => loc.file !== locations[0].file)) {
      duplicateBlocks.push({ hash: sha256(key), lineCount: 6, locations });
    }
  }

  // Remember the first file mentioning a symbol, and a sentinel once two files
  // mention it. Repeated self-references in the defining file never count.
  const uses = new Map(definitions.map(({ symbol }) => [symbol, undefined]));
  function recordUses(file, code) {
    for (const id of code.match(/[a-zA-Z_$][\w$]*/g) ?? []) {
      if (!uses.has(id)) continue;
      const first = uses.get(id);
      if (first === undefined) uses.set(id, file);
      else if (first && first !== file) uses.set(id, null);
    }
  }
  for (const [file, code] of sources) recordUses(file, code);
  for (const file of [...filesUnder(repoDir, 'bin'), ...tests.filter(f => f.endsWith('.mjs'))]) {
    recordUses(file, identifiersOnly(fs.readFileSync(path.join(repoDir, file), 'utf8')));
  }
  const deadExports = definitions.filter(({ file, symbol }) => uses.get(symbol) === file || uses.get(symbol) === undefined);
  monoliths.sort((a, b) => b.lines - a.lines);
  const top3 = monoliths.slice(0, 3).reduce((total, m) => total + m.lines, 0);
  return {
    duplicateBlocks, deadExports, waveNamedTestFiles, monoliths, totalSrcLines,
    top3MonolithShare: totalSrcLines ? Number((top3 / totalSrcLines).toFixed(4)) : 0,
    deadDocCommands: findDeadCommands(repoDir, knownCommands),
  };
}

function cleanlinessSnapshot({ store, repoDir, graph, knownCommands, minGreenPromotes = 5 }) {
  const scan = scanStructuralCleanliness(repoDir, { graph, knownCommands });
  const claims = (store?.listClaims?.() ?? []).filter(c => c.state !== 'RETIRED');
  const unanchored = claims.filter(c => !c.goalDecisionIds?.length && !c.contracts?.length);
  const anchoredClaims = claims.length - unanchored.length;
  const anchoredObligationRatio = claims.length ? anchoredClaims / claims.length : 1;
  const decisions = store?.listDecisions?.({ statuses: ['live'] }) ?? [];
  const unscoped = decisions.filter(d => !d.scope?.length && !d.denyWrites?.length && !d.probeIds?.length);
  const scopedDecisionRatio = decisions.length ? (decisions.length - unscoped.length) / decisions.length : 1;
  const probes = store?.listProbes?.() ?? [];
  const candidates = store?.demoteZeroRentProbes?.({ minGreenPromotes, dryRun: true })?.candidates ?? [];
  const duplicateBlockCount = scan.duplicateBlocks.length;
  const deadExportCount = scan.deadExports.length;
  const deadDocCommandCount = scan.deadDocCommands.length;
  const cleanliness = {
    anchoredClaims, unanchoredClaims: unanchored.length, anchoredObligationRatio,
    activeStandingProbes: probes.filter(p => (p.tier ?? 'active') === 'active').length,
    demotedProbes: probes.filter(p => p.tier === 'demoted').length,
    soakProbes: probes.filter(p => p.tier === 'soak').length,
    zeroRentCandidateCount: candidates.length,
    duplicateBlockCount, deadExportCount, waveNamedTestFileCount: scan.waveNamedTestFiles.length,
    top3MonolithShare: scan.top3MonolithShare, deadDocCommandCount, scopedDecisionRatio,
    cleanlinessScore: Number(((anchoredObligationRatio + scopedDecisionRatio +
      Math.max(0, 1 - duplicateBlockCount * 0.1 - deadExportCount * 0.1) + (deadDocCommandCount === 0 ? 1 : 0)) / 4).toFixed(4)),
  };
  return { cleanliness, scan, unanchored, unscoped, candidates };
}

export function measureCleanliness({ store = null, repoDir, graph = null, knownCommands = null } = {}) {
  return cleanlinessSnapshot({ store, repoDir, graph, knownCommands }).cleanliness;
}

export function planConsolidation({ store = null, repoDir, graph = null, knownCommands = null, minGreenPromotes = 5 } = {}) {
  const { cleanliness, scan, unanchored, unscoped, candidates } =
    cleanlinessSnapshot({ store, repoDir, graph, knownCommands, minGreenPromotes });
  const proposals = [];
  const propose = (kind, severity, summary, targets) => {
    if (targets.length) proposals.push({ kind, severity, summary, targets });
  };
  propose('unanchored-claims', 'high', 'Link claims to a goal or contract', unanchored.map(c => c.id));
  propose('unscoped-decisions', 'high', 'Specify scope, write fences or probes for live decisions', unscoped.map(d => d.id));
  propose('zero-rent-probes', 'medium', 'Review probes eligible for demotion', candidates);
  propose('duplicate-blocks', 'medium', 'Review identical code across modules', scan.duplicateBlocks);
  propose('dead-exports', 'medium', 'Check external consumers before removing unused exports', scan.deadExports);
  propose('dead-doc-commands', 'medium', 'Update obsolete command examples', scan.deadDocCommands);
  propose('wave-named-tests', 'low', 'Group tests by behavior', scan.waveNamedTestFiles);
  propose('shortcuts', 'low', 'Review recorded shortcuts', harvestShortcuts(repoDir));
  return { needed: proposals.length > 0, cleanliness, proposals };
}
