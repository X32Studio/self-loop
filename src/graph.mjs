import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { cleanGitEnv, scopeCovers, scopesIntersect, sha256 } from './schema.mjs';

const jsExtensions = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.mts', '.cts'];
const extensions = new Set([...jsExtensions, '.py', '.go', '.rs']);
export const SELF_LOOP_LAYERS = [
  ['schema', 'store'],
  ['graph', 'intent', 'pack', 'risk', 'debt'],
  ['probe', 'twin', 'strength', 'cluster'],
  ['train', 'runners'],
  ['scheduler'],
  ['cli'],
];
const SELF_LOOP_MODULE_TO_LAYER = new Map(
  SELF_LOOP_LAYERS.flatMap((group, idx) => group.map((name) => [`src/${name}.mjs`, idx])),
);
const sorted = values => [...new Set(values)].sort();

function relative(root, file) {
  return path.relative(root, path.resolve(root, file)).split(path.sep).join('/') || '.';
}

function* walk(root, file, entry, regularOnly = false) {
  if (file === '..' || file.startsWith('../')) return;
  const absolute = path.join(root, file);
  const stat = entry ?? fs.lstatSync(absolute, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) {
    if (!regularOnly || stat?.isFile()) yield file;
    return;
  }
  for (const child of fs.readdirSync(absolute, { withFileTypes: true })) {
    if (child.name === '.git' || child.name === 'node_modules' || child.name === '.warp') continue;
    yield* walk(root, path.posix.join(file, child.name), child, regularOnly);
  }
}

// Keep literals as single tokens (including delimiters), so only a syntactic
// module specifier can supply an edge. Recurse into template interpolations.
function lex(source, ext) {
  const python = ext === '.py';
  const js = jsExtensions.includes(ext);
  const tokens = [];
  const word = /[\p{ID_Start}_$][\p{ID_Continue}$]*/uy;
  let i = 0;
  function scan(interpolation = false) {
    let depth = 0;
    while (i < source.length) {
      const c = source[i];
      const start = i;
      if (/\s/.test(c)) { i++; continue; }
      if (python ? c === '#' : source.startsWith('//', i) || (i === 0 && source.startsWith('#!'))) {
        const end = source.indexOf('\n', i);
        i = end < 0 ? source.length : end;
        continue;
      }
      if (!python && source.startsWith('/*', i)) {
        i += 2;
        let nesting = 1;
        while (i < source.length && nesting) {
          if (source.startsWith('*/', i)) { nesting--; i += 2; }
          else if (ext === '.rs' && source.startsWith('/*', i)) { nesting++; i += 2; }
          else i++;
        }
        continue;
      }
      if (js && c === '/' && (!tokens.length || /^(?:[=:,(!?;\[{&|>]|return|=>)$/.test(tokens.at(-1)))) {
        const regex = /^\/(?:\\.|[^\n/\\[]|\[(?:\\.|[^\]\\])*\])+\/[a-z]*/.exec(source.slice(i));
        if (regex) { i += regex[0].length; tokens.push('/regex/'); continue; }
      }
      if (ext === '.rs' && c === "'" && /[a-z_]/i.test(source[i + 1]) && source[i + 2] !== "'") {
        i++; // Rust lifetime
        continue;
      }
      if (c === '"' || c === "'" || c === '`') {
        const quote = python && source.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
        i += quote.length;
        let dynamic = false;
        while (i < source.length && !source.startsWith(quote, i)) {
          if (js && c === '`' && source.startsWith('${', i)) {
            dynamic = true;
            i += 2;
            tokens.push('{');
            scan(true);
            tokens.push('}');
          } else if (source[i] === '\\' && !(ext === '.go' && c === '`')) i += 2;
          else i++;
        }
        i += quote.length;
        tokens.push(dynamic ? '<template>' : source.slice(start, i));
        continue;
      }
      word.lastIndex = i;
      const match = word.exec(source);
      if (match) { tokens.push(match[0]); i = word.lastIndex; continue; }
      i++;
      if (c === '{') depth++;
      if (c === '}' && --depth < 0 && interpolation) return;
      tokens.push(c);
    }
  }
  scan();
  return tokens;
}

const literal = token => /^['"`]/.test(token ?? '') ? token.slice(1, -1) : null;

function javascript(t, add, names) {
  for (let i = 0; i < t.length; i++) {
    const op = t[i];
    if (t[i - 1] === '.') continue;
    if (op === 'exports' || (op === 'module' && t[i + 1] === '.' && t[i + 2] === 'exports')) {
      const j = op === 'module' ? i + 3 : i + 1;
      if (t[j] === '.' && t[j + 2] === '=') names.push(t[j + 1]);
      if (op === 'module' && t[j] === '=') names.push('default');
    }
    if (!['require', 'import', 'export'].includes(op)) continue;
    let j = i + 1;
    if (t[j] === '(') {
      if ([')', ','].includes(t[j + 2])) add(literal(t[j + 1]));
      continue;
    }
    if (op === 'require' || t[j] === '.') continue;
    if (op === 'import' && literal(t[j])) { add(literal(t[j])); continue; }
    const exporting = op === 'export';
    if (exporting) {
      while (['async', 'declare', 'abstract'].includes(t[j])) j++;
      if (t[j] === 'default') { names.push('default'); continue; }
      if (['const', 'let', 'var'].includes(t[j])) {
        let depth = 0;
        for (let k = j + 1; k < t.length; k++) {
          if (!depth && [';', 'export', 'import'].includes(t[k])) break;
          if (!depth && (k === j + 1 || t[k - 1] === ',') && /^[\p{ID_Start}_$]/u.test(t[k])) names.push(t[k]);
          if (['(', '[', '{'].includes(t[k])) depth++;
          if ([')', ']', '}'].includes(t[k]) && --depth < 0) break;
        }
        continue;
      }
      if (['function', 'class', 'interface', 'enum', 'namespace'].includes(t[j])
          || (t[j] === 'type' && !['{', '*'].includes(t[j + 1]))) {
        names.push(t[j + (t[j + 1] === '*' ? 2 : 1)]);
        continue;
      }
    }
    if (t[j] === 'type') j++;
    if (!exporting && !['{', '*'].includes(t[j])) {
      j++;
      if (t[j] === ',') j++;
    }
    if (t[j] === '*') {
      j++;
      if (t[j] === 'as') {
        if (exporting) names.push(t[j + 1]);
        j += 2;
      } else if (exporting) names.push('*');
    } else if (t[j] === '{') {
      while (++j < t.length && t[j] !== '}') {
        if (exporting && [',', '}'].includes(t[j + 1]) && t[j] !== ',') {
          names.push(literal(t[j]) ?? t[j]);
        }
      }
      j++;
    }
    if (t[j] === 'from') add(literal(t[j + 1]));
  }
}

function foreign(t, file, ext, files, imports, goModule) {
  const dir = path.posix.dirname(file);
  function first(...choices) {
    const hit = choices.find(choice => files.has(choice));
    if (hit) imports.push(hit);
  }
  for (let i = 0; i < t.length; i++) {
    let j = i + 1;
    if (ext === '.py' && ['import', 'from'].includes(t[i])) {
      const from = t[i] === 'from';
      do {
        const start = j;
        while (t[j] === '.') j++;
        const up = j - start;
        const parts = [];
        if (t[j] !== 'import') {
          parts.push(t[j++]);
          while (t[j] === '.') { j++; parts.push(t[j++]); }
        }
        const base = path.posix.join(up ? dir : '.', '../'.repeat(Math.max(0, up - 1)), parts.join('/'));
        first(base + '.py', path.posix.join(base, '__init__.py'), path.posix.join(dir, base + '.py'));
        if (from && t[j] === 'import') {
          i = j++;
          if (t[j] === '(') j++;
          do {
            first(path.posix.join(base, t[j++] + '.py'));
            if (t[j] === 'as') j += 2;
          } while (t[j++] === ',');
          break;
        }
        if (t[j] === 'as') j += 2;
      } while (t[j++] === ',');
    }
    if (ext === '.go' && t[i] === 'import') {
      const group = t[j] === '(';
      if (group) j++;
      while (j < t.length && t[j] !== ')') {
        const spec = literal(t[j++]);
        if (!spec) continue;
        const pkg = goModule && spec.startsWith(goModule + '/') ? spec.slice(goModule.length + 1) : spec;
        for (const f of files) {
          if (path.posix.dirname(f) === pkg && f.endsWith('.go') && !f.endsWith('_test.go')) imports.push(f);
        }
        if (!group) break;
      }
    }
    if (ext === '.rs' && ['mod', 'use'].includes(t[i])) {
      const root = file.split('/').includes('src') ? file.slice(0, file.lastIndexOf('src/') + 3) : dir;
      let base = t[j] === 'crate' ? root : dir;
      if (['crate', 'self', 'super'].includes(t[j])) {
        if (t[j] === 'super') base = path.posix.dirname(dir);
        j += 3;
      }
      while (j < t.length && /^\w+$/.test(t[j])) {
        base = path.posix.join(base, t[j++]);
        first(base + '.rs', base + '/mod.rs');
        if (t[j] !== ':' || t[j + 1] !== ':') break;
        j += 2;
      }
    }
  }
}

function isSelfLoopKernelTree(available) {
  let kernelCount = 0;
  for (const f of available) {
    if (/^src\/[^/]+\.mjs$/.test(f)) {
      if (!SELF_LOOP_MODULE_TO_LAYER.has(f)) return false;
      kernelCount++;
    } else if (f.startsWith('src/')) {
      return false;
    }
  }
  return kernelCount > 0;
}

function resolveJsSpecifier(file, spec, available) {
  if (!spec?.startsWith('.')) return null;
  const base = path.posix.join(path.posix.dirname(file), spec.split(/[?#]/)[0]);
  const candidates = [base];
  if (/\.[cm]?js$/.test(base)) candidates.push(base.replace(/js$/, 'ts'), base.replace(/js$/, 'tsx'));
  for (const prefix of [base, base + '/index']) {
    for (const suffix of [...jsExtensions, '.json']) candidates.push(prefix + suffix);
  }
  return candidates.find(candidate => available.has(candidate)) ?? null;
}

function buildGraphFromReader({ available, selected, readSource, blobShaOf = null, blobCache = null }) {
  const nodes = new Map();
  const reverse = new Map();
  const goModule = available.has('go.mod') && readSource('go.mod').match(/^module\s+(\S+)/m)?.[1];
  const useSelfLoopKernelLayers = isSelfLoopKernelTree(available);

  for (const file of sorted(selected)) {
    const ext = path.posix.extname(file);
    if (!available.has(file) || !extensions.has(ext)) continue;
    const blobSha = blobShaOf ? blobShaOf(file) : null;
    const cached = blobSha && blobCache ? blobCache.get(`${ext}:${blobSha}`) : null;
    const imports = [];
    let names = [];
    if (jsExtensions.includes(ext)) {
      let specs;
      if (cached) {
        ({ specs, names } = cached);
      } else {
        specs = [];
        names = [];
        const tokens = lex(readSource(file), ext);
        javascript(tokens, (spec) => { if (spec) specs.push(spec); }, names);
        if (blobSha && blobCache) blobCache.set(`${ext}:${blobSha}`, { specs, names });
      }
      for (const spec of specs) {
        const hit = resolveJsSpecifier(file, spec, available);
        if (hit) imports.push(hit);
      }
    } else {
      const tokens = cached?.tokens ?? lex(readSource(file), ext);
      if (!cached && blobSha && blobCache) blobCache.set(`${ext}:${blobSha}`, { tokens });
      foreign(tokens, file, ext, available, imports, goModule);
    }
    const kernelLayer = useSelfLoopKernelLayers ? (SELF_LOOP_MODULE_TO_LAYER.get(file) ?? -1) : -1;
    const inferred = file.match(/(?:^|\/)(?:layer[-_]?|l)(\d+)(?:[/_.-]|$)/i);
    nodes.set(file, {
      imports: sorted(imports),
      exports: sorted(names.filter(Boolean)),
      layer: inferred ? +inferred[1] : kernelLayer,
    });
    if (!reverse.has(file)) reverse.set(file, []);
    for (const target of nodes.get(file).imports) {
      if (!reverse.has(target)) reverse.set(target, []);
      reverse.get(target).push(file);
    }
  }
  return { nodes, reverse };
}

export function scanModuleGraph(repoDir, files) {
  const available = new Set(walk(repoDir, '.', undefined, true));
  const selected = files ? files.flatMap(f => [...walk(repoDir, relative(repoDir, f))]) : [...available];
  return buildGraphFromReader({
    available,
    selected,
    readSource: (file) => fs.readFileSync(path.join(repoDir, file), 'utf8'),
  });
}

const defaultBlobParseCache = new Map();

export function scanCommitGraph(repoDir, commitSha, { files = null, blobCache = defaultBlobParseCache } = {}) {
  const env = cleanGitEnv();
  const rawTree = execFileSync('git', ['ls-tree', '-r', '-z', commitSha], {
    cwd: repoDir, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  const blobByFile = new Map();
  for (const entry of rawTree.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, sha] = entry.slice(0, tab).trim().split(/\s+/);
    const file = entry.slice(tab + 1);
    if (type !== 'blob' || mode === '120000') continue;
    if (file.startsWith('.warp/') || file.startsWith('node_modules/') || file.includes('/node_modules/')) continue;
    blobByFile.set(file, sha);
  }
  const available = new Set(blobByFile.keys());
  const selected = files
    ? [...available].filter(file => files.some(pattern => scopeCovers(pattern, file)))
    : [...available];

  const neededShas = new Set();
  for (const file of selected) {
    const ext = path.posix.extname(file);
    if (file !== 'go.mod' && !extensions.has(ext)) continue;
    const sha = blobByFile.get(file);
    if (file === 'go.mod' || !blobCache?.has(`${ext}:${sha}`)) neededShas.add(sha);
  }
  const contentsBySha = new Map();
  if (neededShas.size > 0) {
    const req = [...neededShas].join('\n') + '\n';
    const proc = spawnSync('git', ['cat-file', '--batch'], {
      cwd: repoDir, env, input: req, maxBuffer: 128 * 1024 * 1024,
    });
    if (proc.status !== 0) throw new Error(`git cat-file --batch failed on ${commitSha}`);
    const buf = proc.stdout;
    let offset = 0;
    while (offset < buf.length) {
      const nl = buf.indexOf(10, offset);
      if (nl < 0) break;
      const header = buf.subarray(offset, nl).toString('utf8');
      offset = nl + 1;
      const [sha, type, sizeStr] = header.split(' ');
      if (type === 'missing') continue;
      const size = Number(sizeStr);
      contentsBySha.set(sha, buf.subarray(offset, offset + size).toString('utf8'));
      offset += size + 1; // trailing LF
    }
  }
  return buildGraphFromReader({
    available,
    selected,
    blobShaOf: (file) => blobByFile.get(file),
    blobCache,
    readSource: (file) => contentsBySha.get(blobByFile.get(file)) ?? '',
  });
}

function reachable(seeds, neighbors) {
  const visited = new Set(seeds);
  for (const file of visited) for (const next of neighbors(file) ?? []) visited.add(next);
  for (const seed of seeds) visited.delete(seed);
  return [...visited].sort();
}

export function dependencyCone(graph, seedFiles) {
  const forward = reachable(seedFiles, file => graph.nodes.get(file)?.imports);
  const reverse = reachable(seedFiles, file => graph.reverse.get(file));
  return { forward, reverse, all: sorted([...seedFiles, ...forward, ...reverse]) };
}

export function extractContractSurface(repoDir, files) {
  const { nodes } = scanModuleGraph(repoDir, files);
  const exports = Object.fromEntries([...nodes].map(([file, node]) => [file, node.exports]));
  return { exports, hash: sha256(exports) };
}

export function extractCommitContractSurface(repoDir, commitSha, files = null) {
  // scanCommitGraph visits files in order and sorts and deduplicates each node's exports.
  const { nodes } = scanCommitGraph(repoDir, commitSha, { files });
  const exports = Object.fromEntries([...nodes].map(([file, node]) => [file, node.exports]));
  const flatExports = sorted(Object.entries(exports).flatMap(([file, names]) => names.map(name => `${file}:${name}`)));
  return { exports, flatExports, hash: sha256(exports) };
}

export function analyzeWorkGraphWidth(claims, contracts = []) {
  const active = claims.filter(c => ['OPEN', 'ARMED', 'RACING', 'REPAIR', 'PROVEN'].includes(c.state));
  const wave = active.length ? active : claims;
  const totalClaims = wave.length;
  const completed = new Set(claims.filter(c => ['LANDED', 'MOOT'].includes(c.state)).map(c => c.id));
  const dependents = new Map(wave.map(c => [c.id, []]));
  const remaining = new Map();
  const blocked = new Set();
  for (const claim of wave) {
    let count = 0;
    for (const prerequisite of new Set(claim.after ?? [])) {
      if (dependents.has(prerequisite)) {
        dependents.get(prerequisite).push(claim.id);
        count++;
      } else if (!completed.has(prerequisite)) {
        blocked.add(claim.id);
      }
    }
    remaining.set(claim.id, count);
  }

  // Drain even the missing-prerequisite branches, passing their block downstream.
  // Only a cycle can leave edges undrained, and blocked nodes never contribute width.
  const levels = [];
  let frontier = [...remaining.keys()].filter(id => remaining.get(id) === 0);
  while (frontier.length) {
    const level = frontier.filter(id => !blocked.has(id)).sort();
    if (level.length) levels.push(level);
    const next = [];
    for (const id of frontier) {
      remaining.delete(id);
      for (const child of dependents.get(id)) {
        if (blocked.has(id)) blocked.add(child);
        const count = remaining.get(child) - 1;
        remaining.set(child, count);
        if (!count) next.push(child);
      }
    }
    frontier = next;
  }
  const blockedIds = sorted([...blocked, ...remaining.keys()]);
  const scheduledCount = totalClaims - blockedIds.length;
  const criticalPathDepth = levels.length;
  const frozen = contracts.filter(c => c.frozen !== false);
  let covered = 0;
  const serialBottlenecks = [];
  for (const claim of wave) {
    const scope = claim.scope ?? [];
    const owned = frozen.some(c => scopesIntersect(c.owns, scope));
    if (owned || frozen.some(c => claim.contracts?.includes(c.id))) covered++;
    const dependentsCount = dependents.get(claim.id).length;
    if (dependentsCount >= 2 && !owned) {
      serialBottlenecks.push({ claimId: claim.id, dependentsCount, suggestedContractScope: scope });
    }
  }
  return {
    hasCycle: remaining.size > 0, blockedIds, levels, totalClaims,
    maxParallelWidth: levels.reduce((m, level) => Math.max(m, level.length), 0),
    criticalPathDepth,
    parallelismRatio: criticalPathDepth > 0 ? Number((scheduledCount / criticalPathDepth).toFixed(4)) : 1,
    readyNowIds: levels[0] ?? [],
    contractCoverageRatio: totalClaims ? Number((covered / totalClaims).toFixed(4)) : 0,
    serialBottlenecks,
  };
}

export function computeInputClosureHash(repoDir, reads, graph) {
  const inputs = new Set();
  for (const read of reads) {
    const file = relative(repoDir, read);
    inputs.add(file);
    for (const child of walk(repoDir, file)) inputs.add(child);
  }
  if (graph) {
    for (const file of inputs) for (const dep of graph.nodes.get(file)?.imports ?? []) inputs.add(dep);
  }
  return sha256(sorted(inputs).map(file => {
    const absolute = path.join(repoDir, file);
    const stat = file === '..' || file.startsWith('../') ? null : fs.lstatSync(absolute, { throwIfNoEntry: false });
    if (stat?.isFile()) return [file, sha256(fs.readFileSync(absolute))];
    if (stat?.isSymbolicLink()) return [file, 'link', fs.readlinkSync(absolute)];
    return [file, stat?.isDirectory() ? 'directory' : 'missing'];
  }));
}

// Optional rules map file names or directory prefixes to layer numbers.
// Unclassified modules have layer -1 and impose no constraint.
export function checkLayerViolations(graph, layerRules = {}) {
  const rules = layerRules instanceof Map ? [...layerRules] : Object.entries(layerRules);
  rules.sort(([a], [b]) => b.length - a.length);
  function layer(file) {
    return rules.find(([prefix]) => file === prefix || file.startsWith(prefix.replace(/\/$/, '') + '/'))?.[1]
      ?? graph.nodes.get(file)?.layer ?? -1;
  }
  const violations = [];
  let totalEdges = 0;
  let coveredEdges = 0;
  for (const [from, node] of graph.nodes) {
    const fromLayer = layer(from);
    for (const to of node.imports) {
      totalEdges++;
      const toLayer = layer(to);
      if (fromLayer >= 0 && toLayer >= 0) coveredEdges++;
      if (fromLayer >= 0 && toLayer > 0 && toLayer >= fromLayer) {
        violations.push({ from, to, fromLayer, toLayer,
          fixHint: 'Remove the import of ' + to + ' from ' + from + ' and inject the dependency from a higher layer.' });
      }
    }
  }
  return { ok: violations.length === 0, violations, coveredEdges, totalEdges };
}

/**
 * Iterative 2-pass Kosaraju Strongly Connected Components.
 * Zero JS recursion: O(V + E) time and stack-safe at 20,000+ nodes.
 */
export function findStronglyConnectedComponents(graph) {
  const allNodes = sorted([...graph.nodes.keys()]);
  const visited = new Set();
  const order = [];
  for (const start of allNodes) {
    if (visited.has(start)) continue;
    visited.add(start);
    const stack = [[start, 0]];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const neighbors = graph.nodes.get(frame[0])?.imports ?? [];
      if (frame[1] < neighbors.length) {
        const next = neighbors[frame[1]++];
        if (graph.nodes.has(next) && !visited.has(next)) {
          visited.add(next);
          stack.push([next, 0]);
        }
      } else {
        order.push(frame[0]);
        stack.pop();
      }
    }
  }

  const assigned = new Set();
  const components = [];
  const cycleComponents = [];
  const sccSizeByNode = new Map();
  const compIdByNode = new Map();
  for (let i = order.length - 1; i >= 0; i--) {
    const root = order[i];
    if (assigned.has(root)) continue;
    const comp = [];
    const queue = [root];
    assigned.add(root);
    while (queue.length > 0) {
      const curr = queue.pop();
      comp.push(curr);
      for (const prev of graph.reverse.get(curr) ?? []) {
        if (graph.nodes.has(prev) && !assigned.has(prev)) {
          assigned.add(prev);
          queue.push(prev);
        }
      }
    }
    comp.sort();
    const cid = components.length;
    components.push(comp);
    const isCyclic = comp.length > 1 || Boolean(graph.nodes.get(comp[0])?.imports.includes(comp[0]));
    if (isCyclic) cycleComponents.push(comp);
    for (const node of comp) {
      compIdByNode.set(node, isCyclic ? cid : -1);
      sccSizeByNode.set(node, isCyclic ? comp.length : 0);
    }
  }

  const intraCycleEdges = [];
  for (const [from, node] of graph.nodes) {
    const cid = compIdByNode.get(from);
    if (cid === undefined || cid < 0) continue;
    for (const to of node.imports) {
      if (compIdByNode.get(to) === cid) intraCycleEdges.push({ from, to });
    }
  }
  return { components, cycleComponents, sccSizeByNode, intraCycleEdges };
}

export function detectGitRenames(repoDir, baseSha, headSha) {
  const renames = new Map();
  if (!repoDir || !baseSha || !headSha || baseSha === headSha) return renames;
  try {
    const out = execFileSync('git', ['diff', '--find-renames', '-M', '--diff-filter=R', '--name-status', '-z', baseSha, headSha], {
      cwd: repoDir, env: cleanGitEnv(), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    });
    const parts = out.split('\0').filter(Boolean);
    for (let i = 0; i + 2 < parts.length; i += 3) {
      if (parts[i].startsWith('R')) renames.set(parts[i + 2], parts[i + 1]);
    }
  } catch {
    // Non-git or unresolvable refs; treat as empty rename map
  }
  return renames;
}

export function diffArchitectureRatchet(baseGraph, headGraph, { renames = new Map(), layerRules = {}, strict = false } = {}) {
  const baseScc = findStronglyConnectedComponents(baseGraph);
  const headScc = findStronglyConnectedComponents(headGraph);
  const layerCheck = checkLayerViolations(headGraph, layerRules);
  const mapToBase = (headFile) => renames.get(headFile) ?? headFile;

  const grownCycleModules = [];
  for (const [file, headSize] of headScc.sccSizeByNode) {
    if (headSize === 0) continue;
    const baseFile = mapToBase(file);
    const baseSize = baseScc.sccSizeByNode.get(baseFile) ?? 0;
    if (headSize > baseSize) {
      grownCycleModules.push({ file, baseFile, baseCycleSize: baseSize, headCycleSize: headSize });
    }
  }

  const baseCycleEdgeSet = new Set(baseScc.intraCycleEdges.map((e) => `${e.from}\0${e.to}`));
  const newCycleEdges = headScc.intraCycleEdges.filter(
    (e) => !baseCycleEdgeSet.has(`${mapToBase(e.from)}\0${mapToBase(e.to)}`),
  );

  const removedExports = [];
  for (const [headFile, headNode] of headGraph.nodes) {
    const baseFile = mapToBase(headFile);
    const baseNode = baseGraph.nodes.get(baseFile);
    if (!baseNode) continue;
    const headSet = new Set(headNode.exports);
    const missing = baseNode.exports.filter((name) => !headSet.has(name));
    if (missing.length > 0) removedExports.push({ file: headFile, baseFile, missing });
  }

  const ok = layerCheck.ok && (!strict || grownCycleModules.length === 0);
  return {
    ok,
    coveredEdges: layerCheck.coveredEdges,
    totalEdges: layerCheck.totalEdges,
    violations: layerCheck.violations,
    baseCycles: baseScc.cycleComponents.length,
    headCycles: headScc.cycleComponents.length,
    grownCycleModules,
    newCycleEdges,
    removedExports,
  };
}
