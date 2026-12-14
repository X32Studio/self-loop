import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from './schema.mjs';

const jsExtensions = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.mts', '.cts'];
const extensions = new Set([...jsExtensions, '.py', '.go', '.rs']);
const layers = [
  ['schema', 'store'],
  ['graph', 'intent', 'pack', 'risk', 'debt'],
  ['probe', 'twin', 'strength', 'cluster'],
  ['train', 'runners'],
  ['scheduler'],
  ['cli'],
];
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
    if (child.name === '.git' || child.name === 'node_modules') continue;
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

export function scanModuleGraph(repoDir, files) {
  const available = new Set(walk(repoDir, '.', undefined, true));
  const selected = files ? files.flatMap(f => [...walk(repoDir, relative(repoDir, f))]) : [...available];
  const nodes = new Map();
  const reverse = new Map();
  const goModule = available.has('go.mod') && fs.readFileSync(path.join(repoDir, 'go.mod'), 'utf8').match(/^module\s+(\S+)/m)?.[1];
  for (const file of sorted(selected)) {
    const ext = path.posix.extname(file);
    if (!available.has(file) || !extensions.has(ext)) continue;
    const tokens = lex(fs.readFileSync(path.join(repoDir, file), 'utf8'), ext);
    const imports = [];
    const names = [];
    if (jsExtensions.includes(ext)) {
      javascript(tokens, spec => {
        if (!spec?.startsWith('.')) return;
        const base = path.posix.join(path.posix.dirname(file), spec.split(/[?#]/)[0]);
        const candidates = [base];
        if (/\.[cm]?js$/.test(base)) candidates.push(base.replace(/js$/, 'ts'), base.replace(/js$/, 'tsx'));
        for (const prefix of [base, base + '/index']) {
          for (const suffix of [...jsExtensions, '.json']) candidates.push(prefix + suffix);
        }
        const hit = candidates.find(candidate => available.has(candidate));
        if (hit) imports.push(hit);
      }, names);
    } else foreign(tokens, file, ext, available, imports, goModule);
    const layer = layers.findIndex(group => group.includes(path.posix.basename(file, ext)));
    const inferred = file.match(/(?:^|\/)(?:layer[-_]?|l)(\d+)(?:[/_.-]|$)/i);
    nodes.set(file, { imports: sorted(imports), exports: sorted(names.filter(Boolean)), layer: inferred ? +inferred[1] : layer });
    if (!reverse.has(file)) reverse.set(file, []);
    for (const target of nodes.get(file).imports) {
      if (!reverse.has(target)) reverse.set(target, []);
      reverse.get(target).push(file);
    }
  }
  return { nodes, reverse };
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
  for (const [from, node] of graph.nodes) {
    const fromLayer = layer(from);
    for (const to of node.imports) {
      const toLayer = layer(to);
      if (fromLayer >= 0 && toLayer > 0 && toLayer >= fromLayer) {
        violations.push({ from, to, fromLayer, toLayer,
          fixHint: 'Remove the import of ' + to + ' from ' + from + ' and inject the dependency from a higher layer.' });
      }
    }
  }
  return { ok: violations.length === 0, violations };
}
