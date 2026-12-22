import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { classifyPath, cleanGitEnv, isHoldoutClearedRole, isTestFilePath, scopeCovers, scopesIntersect, sha256 } from './schema.mjs';

const jsExtensions = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.mts', '.cts'];
const extensions = new Set([...jsExtensions, '.py', '.go', '.rs']);
const SELF_LOOP_LAYERS = [
  ['schema', 'store', 'negotiator'],
  ['graph', 'intent', 'pack', 'risk', 'debt'],
  ['probe', 'twin', 'strength', 'cluster', 'audit'],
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
export function lex(source, ext) {
  const python = ext === '.py';
  const js = jsExtensions.includes(ext);
  const tokens = [];
  const offsets = [];
  function emit(token, offset) {
    tokens.push(token);
    offsets.push(offset);
  }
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
        if (regex) { i += regex[0].length; emit('/regex/', start); continue; }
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
            emit('{', i - 1);
            scan(true);
            emit('}', i - 1);
          } else if (source[i] === '\\' && !(ext === '.go' && c === '`')) i += 2;
          else i++;
        }
        i += quote.length;
        emit(dynamic ? '<template>' : source.slice(start, i), dynamic ? i - 1 : start);
        continue;
      }
      word.lastIndex = i;
      const match = word.exec(source);
      if (match) { emit(match[0], start); i = word.lastIndex; continue; }
      i++;
      if (c === '{') depth++;
      if (c === '}' && --depth < 0 && interpolation) return;
      emit(c, start);
    }
  }
  scan();
  return { tokens, offsets };
}

const literal = token => /^['"`]/.test(token ?? '') ? token.slice(1, -1) : null;

function javascript(t, add, expose) {
  for (let i = 0; i < t.length; i++) {
    const op = t[i];
    if (t[i - 1] === '.') continue;
    if (op === 'exports' || (op === 'module' && t[i + 1] === '.' && t[i + 2] === 'exports')) {
      const j = op === 'module' ? i + 3 : i + 1;
      if (t[j] === '.' && t[j + 2] === '=') expose(j + 1);
      if (op === 'module' && t[j] === '=') expose(j - 1, 'default');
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
      if (t[j] === 'default') {
        let k = j + 1;
        while (['async', 'function', '*', 'class'].includes(t[k])) k++;
        expose(j, 'default', t[k]);
        continue;
      }
      if (['const', 'let', 'var'].includes(t[j])) {
        let depth = 0;
        for (let k = j + 1; k < t.length; k++) {
          if (!depth && [';', 'export', 'import'].includes(t[k])) break;
          if (!depth && (k === j + 1 || t[k - 1] === ',') && /^[\p{ID_Start}_$]/u.test(t[k])) expose(k);
          if (['(', '[', '{'].includes(t[k])) depth++;
          if ([')', ']', '}'].includes(t[k]) && --depth < 0) break;
        }
        continue;
      }
      if (['function', 'class', 'interface', 'enum', 'namespace'].includes(t[j])
          || (t[j] === 'type' && !['{', '*'].includes(t[j + 1]))) {
        expose(j + (t[j + 1] === '*' ? 2 : 1));
        continue;
      }
    }
    const aliases = [];
    if (t[j] === 'type') j++;
    if (!exporting && !['{', '*'].includes(t[j])) {
      aliases.push({ name: 'default', local: t[j] });
      j++;
      if (t[j] === ',') j++;
    }
    if (t[j] === '*') {
      j++;
      if (t[j] === 'as') {
        if (exporting) expose(j + 1);
        j += 2;
      } else if (exporting) expose(j - 1);
    } else if (t[j] === '{') {
      while (++j < t.length && t[j] !== '}') {
        if (!exporting && t[j + 1] === 'as') aliases.push({ name: t[j], local: t[j + 2] });
        if (exporting && [',', '}'].includes(t[j + 1]) && t[j] !== ',') {
          expose(j, literal(t[j]) ?? t[j], t[j - 1] === 'as' ? t[j - 2] : t[j]);
        }
      }
      j++;
    }
    if (t[j] === 'from') add(literal(t[j + 1]), aliases);
  }
}

function rustVisibilityStart(tokens, i) {
  let s = i;
  while (s > 0) {
    const prev = tokens[s - 1];
    if (['async', 'unsafe', 'const', 'default'].includes(prev)) { s--; continue; }
    if (prev === 'extern') { s--; continue; }
    if (/^['"]/.test(prev) && tokens[s - 2] === 'extern') { s -= 2; continue; }
    break;
  }
  if (tokens[s - 1] === ')') {
    let depth = 1;
    let k = s - 2;
    while (k >= 0 && depth > 0) {
      if (tokens[k] === ')') depth++;
      else if (tokens[k] === '(') depth--;
      k--;
    }
    if (tokens[k] === 'pub') return { start: s, exported: false }; // pub(crate), pub(super), pub(in ...)
  }
  if (tokens[s - 1] === 'pub') return { start: s - 1, exported: true };
  return { start: s, exported: false };
}

function isCfgTestAttr(tokens, start) {
  let k = start - 1;
  while (k >= 0 && tokens[k] === ']') {
    let depth = 1;
    let j = k - 1;
    while (j >= 0 && depth > 0) {
      if (tokens[j] === ']') depth++;
      else if (tokens[j] === '[') depth--;
      j--;
    }
    if (j >= 0 && tokens[j] === '#') {
      const inner = tokens.slice(j + 2, k);
      for (let m = 0; m + 3 < inner.length; m++) {
        if (inner[m] === 'cfg' && inner[m + 1] === '(' && inner[m + 2] === 'test' && inner[m + 3] === ')') return true;
      }
      k = j - 1;
      continue;
    }
    break;
  }
  return false;
}

function rustDeclEnd(tokens, start, kind) {
  const withBody = kind === 'trait' || kind === 'struct' || kind === 'enum';
  let depth = 0;
  for (let i = start; i < tokens.length; i++) {
    const tok = tokens[i];
    if (depth === 0) {
      if (tok === ';') return i;
      if (tok === '{') {
        if (!withBody) return i > start ? i - 1 : i;
        let b = 1;
        for (let j = i + 1; j < tokens.length; j++) {
          if (tokens[j] === '{') b++;
          else if (tokens[j] === '}' && --b === 0) return j;
        }
        return tokens.length - 1;
      }
    }
    if (['(', '[', '<'].includes(tok)) depth++;
    else if ([')', ']', '>'].includes(tok) && depth > 0) depth--;
  }
  return Math.min(start, tokens.length - 1);
}

function rustReadIdent(tokens, idx) {
  if (tokens[idx] === 'r' && tokens[idx + 1] === '#' && IDENTIFIER.test(tokens[idx + 2] ?? '')) {
    return { name: `r#${tokens[idx + 2]}`, next: idx + 3 };
  }
  if (IDENTIFIER.test(tokens[idx] ?? '')) return { name: tokens[idx], next: idx + 1 };
  return null;
}

function extractRustUseExportNames(tokens, i, end, prefix = []) {
  const out = [];
  let j = i;
  while (j <= end) {
    if (tokens[j] === ';') break;
    const segs = [...prefix];
    while (j <= end) {
      if (tokens[j] === '{') {
        let depth = 1;
        let k = j + 1;
        let itemStart = k;
        while (k <= end && depth > 0) {
          if (tokens[k] === '{') depth++;
          else if (tokens[k] === '}') {
            depth--;
            if (depth === 0) {
              if (itemStart < k) out.push(...extractRustUseExportNames(tokens, itemStart, k - 1, segs));
              break;
            }
          } else if (tokens[k] === ',' && depth === 1) {
            if (itemStart < k) out.push(...extractRustUseExportNames(tokens, itemStart, k - 1, segs));
            itemStart = k + 1;
          }
          k++;
        }
        j = k + 1;
        break;
      }
      if (tokens[j] === '*') {
        out.push([...segs, '*'].join('::'));
        j++;
        break;
      }
      if (tokens[j] === 'as') {
        const alias = rustReadIdent(tokens, j + 1);
        if (alias) { out.push(alias.name); j = alias.next; } else j++;
        break;
      }
      const id = rustReadIdent(tokens, j);
      if (!id) break;
      segs.push(id.name);
      j = id.next;
      if (tokens[j] === ':' && tokens[j + 1] === ':') { j += 2; continue; }
      if (tokens[j] === 'as') {
        const alias = rustReadIdent(tokens, j + 1);
        if (alias) { out.push(alias.name); j = alias.next; } else j++;
        break;
      }
      const leaf = segs.at(-1);
      if (leaf === 'self') {
        const parent = segs.at(-2);
        if (parent) out.push(parent);
      } else if (leaf) {
        out.push(leaf);
      }
      break;
    }
    if (tokens[j] === ',') { j++; continue; }
    break;
  }
  return out;
}

function parseRustImplTarget(tokens, i) {
  let j = i + 1;
  if (tokens[j] === '<') {
    let d = 1;
    j++;
    while (j < tokens.length && d > 0) {
      if (tokens[j] === '<') d++;
      else if (tokens[j] === '>') d--;
      j++;
    }
  }
  let target = null;
  let depth = 0;
  let start = j;
  while (j < tokens.length) {
    const tok = tokens[j];
    if (depth === 0) {
      if (tok === 'for') return null; // trait impl; inherent impls never have `for`
      if (tok === 'where' || tok === '{') break;
      if (tok === '<' && target === null) {
        target = tokens.slice(start, j).filter(t => t !== ':' && t !== '').join('::').replace(/(::)+/g, '::');
      }
    }
    if (tok === '<' || tok === '(' || tok === '[') depth++;
    else if ((tok === '>' || tok === ')' || tok === ']') && depth > 0) depth--;
    j++;
  }
  if (target === null) {
    target = tokens.slice(start, j).filter(t => t !== ':' && t !== '').join('::').replace(/(::)+/g, '::');
  }
  return target && /^[\w:]+$/.test(target) ? target.split('::').at(-1) : null;
}

function parseRustExports(tokens, lineAt, exposed, declarations, bindings) {
  const RUST_KINDS = new Set(['fn', 'trait', 'struct', 'enum', 'type', 'const', 'static', 'mod']);
  let depth = 0;
  let implTarget = null;
  let implDepth = -1;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (depth === 0 && tok === 'impl') {
      implTarget = parseRustImplTarget(tokens, i);
      implDepth = implTarget ? 1 : -1;
    }
    if (tok === '{') { depth++; continue; }
    if (tok === '}') {
      depth--;
      if (implTarget && depth < implDepth) { implTarget = null; implDepth = -1; }
      continue;
    }
    if (depth === 0 && tok === 'use') {
      const vis = rustVisibilityStart(tokens, i);
      if (vis.exported && !isCfgTestAttr(tokens, vis.start)) {
        let end = i;
        while (end < tokens.length && tokens[end] !== ';') end++;
        const sig = tokens.slice(vis.start, Math.min(end + 1, tokens.length)).join(' ');
        for (const name of extractRustUseExportNames(tokens, i + 1, end)) {
          exposed.set(name, { at: i, local: name });
          declarations.push({ name, kind: 'export', line: lineAt[vis.start], signature: sig, exported: true });
        }
        i = end;
      }
      continue;
    }
    const atTop = depth === 0;
    const atImpl = implTarget && depth === implDepth && ['fn', 'const', 'type'].includes(tok);
    if (!atTop && !atImpl) continue;
    if (!RUST_KINDS.has(tok)) continue;
    if (tok === 'const' && tokens[i + 1] === 'fn') continue;
    const ident = rustReadIdent(tokens, i + 1);
    if (!ident) continue;
    const vis = rustVisibilityStart(tokens, i);
    const exported = vis.exported && !isCfgTestAttr(tokens, vis.start);
    const kind = tok === 'fn' ? 'function' : tok === 'static' ? 'const' : tok;
    const name = atImpl ? `${implTarget}::${ident.name}` : ident.name;
    const endIdx = rustDeclEnd(tokens, vis.start, kind);
    const signature = tokens.slice(vis.start, Math.max(vis.start, endIdx) + 1).join(' ');
    if (exported) exposed.set(name, { at: i + 1, local: name });
    declarations.push({ name, kind, line: lineAt[vis.start], signature, exported });
    bindings.add(i + 1);
  }
}

function resolveRustUseTree(t, start, base, files, imports, isCrateRoot = false) {
  let j = start;
  const first = (...choices) => {
    const hit = choices.find(choice => files.has(choice));
    if (hit) imports.push(hit);
  };
  let cur = base;
  while (j < t.length) {
    if (t[j] === '{') {
      j++;
      while (j < t.length && t[j] !== '}') {
        if (t[j] === 'self') {
          first(cur + '.rs', cur + '/mod.rs', isCrateRoot ? cur + '/lib.rs' : null);
          j++;
          if (t[j] === 'as') j += 2;
        } else {
          j = resolveRustUseTree(t, j, cur, files, imports, isCrateRoot);
        }
        if (t[j] === ',') j++;
      }
      if (t[j] === '}') j++;
      return j;
    }
    if (t[j] === '*') {
      first(cur + '.rs', cur + '/mod.rs', isCrateRoot ? cur + '/lib.rs' : null);
      return j + 1;
    }
    if (!/^\w+$/.test(t[j] ?? '')) return j;
    const seg = t[j++];
    if (seg === 'self') {
      first(cur + '.rs', cur + '/mod.rs', isCrateRoot ? cur + '/lib.rs' : null);
    } else if (seg === 'super') {
      cur = path.posix.dirname(cur);
      first(cur + '.rs', cur + '/mod.rs');
    } else {
      cur = path.posix.join(cur, seg);
      first(cur + '.rs', cur + '/mod.rs');
    }
    if (t[j] === ':' && t[j + 1] === ':') { j += 2; continue; }
    if (t[j] === 'as') j += 2;
    return j;
  }
  return j;
}

function foreign(t, file, ext, files, imports, goModule, cargoWorkspace = null) {
  const dir = path.posix.dirname(file);
  const ownerCrate = ext === '.rs' && cargoWorkspace ? cargoWorkspace.crateOfFile(file) : null;
  function first(...choices) {
    const hit = choices.find(choice => choice && files.has(choice));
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
    if (ext === '.rs' && t[i] === 'extern' && t[j] === 'crate' && /^\w+$/.test(t[j + 1] ?? '') && ownerCrate) {
      const target = ownerCrate.depAliases.get(t[j + 1]);
      if (target?.entry) imports.push(target.entry);
      continue;
    }
    if (ext === '.rs' && t[i] === 'mod' && /^\w+$/.test(t[j] ?? '') && t[j + 1] === ';') {
      const name = t[j];
      const stem = path.posix.basename(file, '.rs');
      const base = path.posix.join(dir, name);
      first(base + '.rs', base + '/mod.rs', stem !== 'lib' && stem !== 'main' && stem !== 'mod' ? path.posix.join(dir, stem, name + '.rs') : null);
      continue;
    }
    if (ext === '.rs' && t[i] === 'use') {
      const root = ownerCrate?.srcDir ?? (file.split('/').includes('src') ? file.slice(0, file.lastIndexOf('src/') + 3) : dir);
      const firstSeg = t[j];
      if (firstSeg === 'crate') {
        j++;
        if (t[j] === ':' && t[j + 1] === ':') j += 2;
        resolveRustUseTree(t, j, root, files, imports, true);
      } else if (firstSeg === 'self') {
        j++;
        if (t[j] === ':' && t[j + 1] === ':') j += 2;
        resolveRustUseTree(t, j, dir, files, imports, false);
      } else if (firstSeg === 'super') {
        let base = path.posix.dirname(dir);
        j++;
        while (t[j] === ':' && t[j + 1] === ':' && t[j + 2] === 'super') { base = path.posix.dirname(base); j += 3; }
        if (t[j] === ':' && t[j + 1] === ':') j += 2;
        resolveRustUseTree(t, j, base, files, imports, false);
      } else if (ownerCrate && /^\w+$/.test(firstSeg ?? '')) {
        const target = firstSeg === ownerCrate.rustName ? ownerCrate : ownerCrate.depAliases.get(firstSeg);
        if (target) {
          if (target.entry) imports.push(target.entry);
          if (t[j + 1] === ':' && t[j + 2] === ':') {
            resolveRustUseTree(t, j + 3, target.srcDir, files, imports, true);
          }
        }
      }
    }
  }
}

const IDENTIFIER = /^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u;
const KEYWORDS = new Set(('break case catch class const continue debugger default delete do else export extends false finally '
  + 'for function if import in instanceof let new null return super switch this throw true try typeof var void while with yield').split(' '));

// Stop at the body, not at a destructured argument or a default value in the parameter list.
function declarationSignature(source, tokens, offsets, start, nameAt, kind) {
  let depth = 0;
  let end = nameAt;
  for (let i = nameAt + 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (!depth) {
      if (token === ';' || token === ',' || token === '}') break;
      if (token === ':' && ['def', 'class'].includes(tokens[nameAt - 1])) break;
      if (token === '{' && (kind !== 'const' || tokens[i - 1] === '>')) break;
      if (kind === 'function' && tokens[i - 1] === ')' && token !== ':') break;
      if (kind === 'const' && source.slice(offsets[i - 1] + tokens[i - 1].length, offsets[i]).includes('\n')
          && !['=', '>', '.'].includes(tokens[i - 1])) break;
    }
    if (['(', '[', '{'].includes(token)) depth++;
    if ([')', ']', '}'].includes(token)) depth--;
    end = i;
  }
  return source.slice(offsets[start], offsets[end] + tokens[end].length).replace(/\s+/g, ' ').trim();
}

// Both readers use this index. Only the specifiers, never their path resolutions, are cached by blob.
function parseModule(source, ext) {
  const { tokens, offsets } = lex(source, ext);
  const specs = jsExtensions.includes(ext) ? [] : null;
  const exposed = new Map();
  if (specs) javascript(tokens, (spec, aliases = []) => { if (spec) specs.push({ spec, aliases }); },
    (at, name = tokens[at], local = name) => { if (name) exposed.set(name, { at, local }); });

  const lines = source.split(/\r?\n/);
  const isRust = ext === '.rs';
  const declaration = specs ? /^(?:function|class|const|let|var)$/ : /^(?:class|const|let|var|def|fn|func)$/;
  const declarations = [];
  const referenceSites = new Map();
  const bindings = new Set();
  const lineAt = new Uint32Array(tokens.length);
  let line = 1;
  let newline = source.indexOf('\n');
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    while (newline !== -1 && newline < offsets[i]) {
      line++;
      newline = source.indexOf('\n', newline + 1);
    }
    lineAt[i] = line;
    const token = tokens[i];
    if (token === '{') depth++;
    if (token === '}') depth--;
    if (!IDENTIFIER.test(token)) continue;
    if (!isRust && !depth && tokens[i - 1] !== '.' && declaration.test(token)) {
      const at = i + (tokens[i + 1] === '*' ? 2 : 1);
      const name = tokens[at];
      if (IDENTIFIER.test(name ?? '')) {
        const kind = /^(const|let|var)$/.test(token) ? 'const' : token === 'class' ? 'class' : 'function';
        let start = i;
        while (['export', 'default', 'async', 'abstract', 'declare', 'pub'].includes(tokens[start - 1])) start--;
        const signature = declarationSignature(source, tokens, offsets, start, at, kind);
        declarations.push({ name, kind, line: lineAt[start], signature, exported: exposed.has(name) || tokens[start] === 'export' });
        bindings.add(at);
      }
    }
    if (bindings.has(i) || (specs && KEYWORDS.has(token))) continue;
    const call = tokens[i + 1] === '(' || (tokens[i + 1] === '?' && tokens[i + 2] === '.' && tokens[i + 3] === '(');
    if (!referenceSites.has(token)) referenceSites.set(token, []);
    const sites = referenceSites.get(token);
    if (sites.at(-1)?.line === line) sites.at(-1).call ||= call;
    else sites.push({ line, text: lines[line - 1].trim(), call });
  }
  if (isRust) parseRustExports(tokens, lineAt, exposed, declarations, bindings);

  // Explicit export lists, aliases, re-exports, TS types and CommonJS assignments.
  const locals = new Map(declarations.map(d => [d.name, d]));
  for (const [name, { at, local }] of exposed) {
    if (locals.has(name)) continue;
    const line = lineAt[at];
    const target = locals.get(local);
    const signature = target ? target.signature + ' as ' + name : lines[line - 1].trim();
    declarations.push({ name, kind: 'export', line, signature, exported: true });
  }
  return { specs, tokens: specs ? null : tokens, exports: sorted(exposed.keys()), declarations,
    defaultName: exposed.get('default')?.local, references: sorted(referenceSites.keys()), referenceSites };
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

const JS_CONFIGS = ['tsconfig.json', 'jsconfig.json'];

/** JSON with comments and trailing commas (tsconfig.json), comments stripped outside strings only. */
function parseJsonc(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      const m = /^"(?:[^"\\]|\\.)*"/.exec(text.slice(i));
      out += m ? m[0] : c;
      i += m ? m[0].length - 1 : 0;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

/** compilerOptions.baseUrl and compilerOptions.paths of the root tsconfig.json / jsconfig.json, or null. */
function loadJsAliases(available, readSource) {
  const file = JS_CONFIGS.find(f => available.has(f));
  if (!file) return null;
  let opts;
  try { opts = parseJsonc(readSource(file) || '{}').compilerOptions ?? {}; } catch { return null; }
  const baseUrl = typeof opts.baseUrl === 'string' ? path.posix.normalize(opts.baseUrl) : null;
  const paths = Object.entries(opts.paths ?? {}).filter(([, targets]) => Array.isArray(targets));
  return baseUrl || paths.length ? { baseUrl, paths } : null;
}

function aliasTargets(spec, aliases) {
  const root = aliases?.baseUrl ?? '.';
  const out = [];
  for (const [pattern, targets] of aliases?.paths ?? []) {
    const star = pattern.indexOf('*');
    const middle = star < 0 ? (spec === pattern ? '' : null)
      : spec.length >= pattern.length - 1 && spec.startsWith(pattern.slice(0, star)) && spec.endsWith(pattern.slice(star + 1))
        ? spec.slice(star, spec.length - (pattern.length - star - 1)) : null;
    if (middle !== null) out.push(...targets.map(t => path.posix.join(root, String(t).replace('*', middle))));
  }
  return out;
}

function resolveJsSpecifier(file, spec, available, aliases = null) {
  const clean = spec?.split(/[?#]/)[0];
  if (!clean) return null;
  const bases = clean.startsWith('.') ? [path.posix.join(path.posix.dirname(file), clean)]
    : [...aliasTargets(clean, aliases), ...(aliases?.baseUrl ? [path.posix.join(aliases.baseUrl, clean)] : [])];
  for (const base of bases) {
    const candidates = [base];
    if (/\.[cm]?js$/.test(base)) candidates.push(base.replace(/js$/, 'ts'), base.replace(/js$/, 'tsx'));
    for (const prefix of [base, base + '/index']) {
      for (const suffix of [...jsExtensions, '.json']) candidates.push(prefix + suffix);
    }
    const hit = candidates.find(candidate => available.has(candidate));
    if (hit) return hit;
  }
  return null;
}

function stripTomlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === '\\' && quote === '"') { i++; continue; }
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlValue(raw) {
  const s = raw.trim();
  if (!s) return null;
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s.startsWith('[') && s.endsWith(']')) {
    const items = [];
    const inner = s.slice(1, -1);
    let quote = null;
    let start = 0;
    for (let i = 0; i <= inner.length; i++) {
      const c = inner[i];
      if (quote) {
        if (c === '\\' && quote === '"') { i++; continue; }
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === ',' || i === inner.length) {
        const val = parseTomlValue(inner.slice(start, i));
        if (val !== null) items.push(val);
        start = i + 1;
      }
    }
    return items;
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const obj = {};
    const inner = s.slice(1, -1);
    let quote = null;
    let depth = 0;
    let start = 0;
    for (let i = 0; i <= inner.length; i++) {
      const c = inner[i];
      if (quote) {
        if (c === '\\' && quote === '"') { i++; continue; }
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === '[' || c === '{') {
        depth++;
      } else if (c === ']' || c === '}') {
        if (depth > 0) depth--;
      } else if ((c === ',' && depth === 0) || i === inner.length) {
        const part = inner.slice(start, i).trim();
        const eq = part.indexOf('=');
        if (eq > 0) {
          const k = part.slice(0, eq).trim().replace(/^['"]|['"]$/g, '');
          obj[k] = parseTomlValue(part.slice(eq + 1));
        }
        start = i + 1;
      }
    }
    return obj;
  }
  return s;
}

function parseCargoToml(text) {
  const sections = {};
  let section = '';
  const rawLines = String(text ?? '').split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i++) {
    let line = stripTomlComment(rawLines[i]).trim();
    if (!line) continue;
    const hdr = /^\[([^\]]+)\]$/.exec(line);
    if (hdr) {
      section = hdr[1].trim();
      if (!sections[section]) sections[section] = {};
      continue;
    }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^['"]|['"]$/g, '');
    let valStr = line.slice(eq + 1).trim();
    // Join multi-line arrays and inline tables.
    while (i + 1 < rawLines.length) {
      const opens = (valStr.match(/\[/g)?.length ?? 0) - (valStr.match(/\]/g)?.length ?? 0);
      const braces = (valStr.match(/\{/g)?.length ?? 0) - (valStr.match(/\}/g)?.length ?? 0);
      if (opens <= 0 && braces <= 0) break;
      valStr += ' ' + stripTomlComment(rawLines[++i]).trim();
    }
    if (!sections[section]) sections[section] = {};
    sections[section][key] = parseTomlValue(valStr);
  }
  return sections;
}

function depKindOfSection(section) {
  if (section === 'dependencies' || /^dependencies\./.test(section) || /^target\..*\.dependencies(?:\.|$)/.test(section)) return 'normal';
  if (section === 'dev-dependencies' || /^dev-dependencies\./.test(section) || /^target\..*\.dev-dependencies(?:\.|$)/.test(section)) return 'dev';
  if (section === 'build-dependencies' || /^build-dependencies\./.test(section) || /^target\..*\.build-dependencies(?:\.|$)/.test(section)) return 'build';
  return null;
}

function collectManifestDeps(sections) {
  const out = [];
  for (const [section, table] of Object.entries(sections)) {
    const kind = depKindOfSection(section);
    if (!kind) continue;
    const subMatch = /(?:^|\.)(?:dependencies|dev-dependencies|build-dependencies)\.([^.]+)$/.exec(section);
    if (subMatch) {
      out.push({ alias: subMatch[1].replace(/^['"]|['"]$/g, ''), spec: table, kind });
      continue;
    }
    for (const [alias, spec] of Object.entries(table)) {
      if (spec && typeof spec === 'object') out.push({ alias, spec, kind });
    }
  }
  return out;
}

function loadCargoWorkspace(available, readSource) {
  const manifests = [...available].filter(f => f === 'Cargo.toml' || f.endsWith('/Cargo.toml')).sort();
  if (!manifests.length) return null;
  const parsed = new Map();
  for (const m of manifests) {
    try { parsed.set(m, parseCargoToml(readSource(m))); } catch { /* ignore unreadable manifest */ }
  }
  const rootManifest = parsed.get('Cargo.toml');
  const wsSection = rootManifest?.workspace;
  const wsDeps = wsSection ? (rootManifest['workspace.dependencies'] ?? {}) : {};
  const memberPatterns = Array.isArray(wsSection?.members) ? wsSection.members.map(String) : null;
  const excludePatterns = Array.isArray(wsSection?.exclude) ? wsSection.exclude.map(String) : [];

  const matchesCargoGlob = (pattern, dir) => {
    const norm = pattern.replace(/^\.\//, '').replace(/\/$/, '');
    const re = new RegExp('^' + norm.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*') + '$');
    return re.test(dir);
  };

  const crates = new Map();
  const crateByDirMap = new Map();
  for (const [manifest, sections] of parsed) {
    const pkg = sections.package;
    if (!pkg || typeof pkg.name !== 'string') continue;
    const dir = manifest === 'Cargo.toml' ? '.' : path.posix.dirname(manifest);
    if (memberPatterns && dir !== '.') {
      const included = memberPatterns.some(p => matchesCargoGlob(p, dir));
      const excluded = excludePatterns.some(p => matchesCargoGlob(p, dir));
      if (!included || excluded) continue;
    }
    const lib = sections.lib ?? {};
    const libPath = typeof lib.path === 'string'
      ? path.posix.normalize(dir === '.' ? lib.path : path.posix.join(dir, lib.path))
      : path.posix.join(dir === '.' ? '' : dir, 'src/lib.rs');
    const entry = available.has(libPath) ? libPath : null;
    const srcDir = entry ? path.posix.dirname(entry) : path.posix.join(dir === '.' ? '' : dir, 'src');
    const rustName = (typeof lib.name === 'string' ? lib.name : pkg.name).replaceAll('-', '_');
    const info = { name: pkg.name, rustName, dir, manifest, entry, srcDir, depAliases: new Map(), rawDeps: collectManifestDeps(sections) };
    crates.set(pkg.name, info);
    crateByDirMap.set(dir, info);
  }
  if (!crates.size) return null;

  const manifestEdges = [];
  const edgeSeen = new Set();
  for (const crate of crates.values()) {
    for (const { alias, spec, kind } of crate.rawDeps) {
      let effective = spec;
      let baseDir = crate.dir;
      if (spec?.workspace === true) {
        const wsName = typeof spec.package === 'string' ? spec.package : alias;
        const wsSpec = wsDeps[wsName];
        if (wsSpec && typeof wsSpec === 'object') {
          effective = { ...wsSpec, ...spec };
          baseDir = '.';
        }
      }
      let target = null;
      if (typeof effective?.path === 'string') {
        const resolvedDir = path.posix.normalize(baseDir === '.' ? effective.path : path.posix.join(baseDir, effective.path)) || '.';
        target = crateByDirMap.get(resolvedDir) ?? null;
      }
      if (!target) {
        const pkgName = typeof effective?.package === 'string' ? effective.package : alias;
        target = crates.get(pkgName) ?? null;
      }
      if (!target || target === crate) continue;
      crate.depAliases.set(alias.replaceAll('-', '_'), target);
      const key = `${crate.manifest}\0${target.manifest}\0${kind}`;
      if (!edgeSeen.has(key)) {
        edgeSeen.add(key);
        manifestEdges.push({ from: crate.manifest, to: target.manifest, fromCrate: crate.name, toCrate: target.name, kind });
      }
    }
    delete crate.rawDeps;
  }

  const crateByDir = [...crateByDirMap.values()].sort((a, b) => (b.dir === '.' ? -1 : b.dir.length) - (a.dir === '.' ? -1 : a.dir.length));
  const crateOfFile = (file) => crateByDir.find(c => c.dir === '.' || file === c.dir || file.startsWith(c.dir + '/')) ?? null;
  return { crates, crateOfFile, manifestEdges };
}

function buildGraphFromReader({ available, selected, readSource, blobShaOf = null, blobCache = null }) {
  const nodes = new Map();
  const reverse = new Map();
  const importedAliases = [];
  const goModule = available.has('go.mod') && readSource('go.mod').match(/^module\s+(\S+)/m)?.[1];
  const cargoWorkspace = loadCargoWorkspace(available, readSource);
  const useSelfLoopKernelLayers = isSelfLoopKernelTree(available);
  const jsAliases = loadJsAliases(available, readSource);
  const unresolvedSpecifiers = [];

  for (const file of sorted(selected)) {
    const ext = path.posix.extname(file);
    if (!available.has(file) || !extensions.has(ext)) continue;
    const blobSha = blobShaOf ? blobShaOf(file) : null;
    const cached = blobSha && blobCache ? blobCache.get(`${ext}:${blobSha}`) : null;
    const imports = [];
    const parsed = cached ?? parseModule(readSource(file), ext);
    if (!cached && blobSha && blobCache) blobCache.set(`${ext}:${blobSha}`, parsed);
    if (parsed.specs) {
      for (const { spec, aliases } of parsed.specs) {
        const hit = resolveJsSpecifier(file, spec, available, jsAliases);
        if (!hit) {
          if (spec?.startsWith('./') || spec?.startsWith('../') || aliasTargets(spec, jsAliases).length) unresolvedSpecifiers.push({ file, spec });
          continue;
        }
        imports.push(hit);
        for (const { name, local } of aliases) importedAliases.push({ file, hit, name, local });
      }
    } else {
      foreign(parsed.tokens, file, ext, available, imports, goModule, cargoWorkspace);
    }
    const kernelLayer = useSelfLoopKernelLayers ? (SELF_LOOP_MODULE_TO_LAYER.get(file) ?? -1) : -1;
    const inferred = file.match(/(?:^|\/)(?:layer[-_]?|l)(\d+)(?:[/_.-]|$)/i);
    nodes.set(file, {
      imports: sorted(imports),
      exports: parsed.exports,
      declarations: parsed.declarations,
      references: parsed.references,
      referenceSites: new Map(parsed.referenceSites),
      defaultName: parsed.defaultName,
      blobSha,
      layer: inferred ? +inferred[1] : kernelLayer,
    });
    if (!reverse.has(file)) reverse.set(file, []);
    for (const target of nodes.get(file).imports) {
      if (!reverse.has(target)) reverse.set(target, []);
      reverse.get(target).push(file);
    }
  }
  // Link alias uses after all providers are known. Keep blob entries independent of this tree.
  for (const { file, hit, name, local } of importedAliases) {
    const original = name === 'default' ? nodes.get(hit)?.defaultName : name;
    const sites = nodes.get(file).referenceSites;
    if (!original || !IDENTIFIER.test(original) || original === local || !sites.has(local)) continue;
    sites.set(original, [...(sites.get(original) ?? []), ...sites.get(local)]);
  }
  return { nodes, reverse, unresolvedSpecifiers, ...(cargoWorkspace ? { cargoWorkspace } : {}) };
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

export function readCommitBlobs(repoDir, neededShas) {
  const contentsBySha = new Map();
  if (neededShas.size > 0) {
    const req = [...neededShas].join('\n') + '\n';
    const proc = spawnSync('git', ['cat-file', '--batch'], {
      cwd: repoDir, env: cleanGitEnv(), input: req, maxBuffer: 128 * 1024 * 1024,
    });
    if (proc.status !== 0) throw new Error(`git cat-file --batch failed`);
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
  return contentsBySha;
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

  const neededShas = new Set(JS_CONFIGS.filter(f => blobByFile.has(f)).map(f => blobByFile.get(f)));
  for (const f of available) {
    if (f === 'Cargo.toml' || f.endsWith('/Cargo.toml')) neededShas.add(blobByFile.get(f));
  }
  for (const file of selected) {
    const ext = path.posix.extname(file);
    if (file !== 'go.mod' && !extensions.has(ext)) continue;
    const sha = blobByFile.get(file);
    if (file === 'go.mod' || !blobCache?.has(`${ext}:${sha}`)) neededShas.add(sha);
  }
  const contentsBySha = readCommitBlobs(repoDir, neededShas);
  return buildGraphFromReader({
    available,
    selected,
    blobShaOf: (file) => blobByFile.get(file),
    blobCache,
    readSource: (file) => contentsBySha.get(blobByFile.get(file)) ?? '',
  });
}

const BUILTINS = new Set(('Array ArrayBuffer BigInt Boolean Buffer Date Error Function JSON Map Math Number Object Promise '
  + 'Proxy Reflect RegExp Set String Symbol TypeError URL WeakMap WeakSet console globalThis process require module exports '
  + 'undefined constructor prototype toString valueOf hasOwnProperty').split(' '));

function seamLine({ symbol, direction, defFile, defLine, signature, sites }) {
  const consumers = sites.slice(0, 3).join(', ') + (sites.length > 3 ? ` +${sites.length - 3}` : '');
  const definition = `${defFile}:L${defLine} ${symbol}`;
  const params = signature.match(/\([^\n]{0,70}\)/)?.[0] ?? (signature.includes('(') ? '(...)' : '');
  const line = direction === 'inbound' ? `IN  ${definition} <- ${consumers}`
    : `OUT ${consumers} -> ${definition}${params}`;
  return line.split(/\s+/).length < 40 ? line : line.split(/\s+/).slice(0, 38).join(' ') + '…';
}

/** Join module exports to named imports, calls and injected references without adding DAG edges. */
export function compileSeamMap(graph, focalFiles = [], { maxSeams = 12 } = {}) {
  if (graph?.graph && !graph.nodes) ({ graph, focalFiles = [], maxSeams = 12 } = graph);
  const prefixes = focalFiles.filter(Boolean).map(file => path.posix.normalize(file.replaceAll('\\', '/')));
  const focal = new Set([...graph.nodes.keys()].filter(file =>
    prefixes.some(prefix => file.startsWith(prefix) || scopeCovers(prefix, file))));
  if (!focal.size || maxSeams <= 0) return { seams: [], lines: [] };
  const providers = new Map();
  for (const [defFile, node] of graph.nodes) {
    for (const { name: symbol, line: defLine, signature, exported } of node.declarations) {
      if (!exported || symbol.length < 3 || BUILTINS.has(symbol) || KEYWORDS.has(symbol)) continue;
      if (!providers.has(symbol)) providers.set(symbol, []);
      providers.get(symbol).push({ symbol, defFile, defLine, signature });
    }
  }
  const ranked = new Map();
  for (const [file, node] of graph.nodes) {
    const direction = focal.has(file) ? 'outbound' : 'inbound';
    for (const symbol of node.referenceSites?.keys() ?? node.references) {
      const matches = providers.get(symbol);
      if (!matches) continue;
      const direct = matches.filter(d => node.imports.includes(d.defFile));
      for (const def of direct.length ? direct : matches) {
        if (def.defFile === file || (direction === 'inbound' && !focal.has(def.defFile))) continue;
        const uses = node.referenceSites?.get(symbol)?.filter(site => !site.text?.startsWith('import ')) ?? [];
        const score = Number(uses.some(site => site.call)) * 3 + Number(direct.length > 0) * 2 + Number(uses.length > 1);
        const key = direction + ':' + def.defFile + ':' + symbol;
        if (!ranked.has(key)) ranked.set(key, { score, seam: { ...def, direction, sites: [] } });
        const entry = ranked.get(key);
        entry.score = Math.max(entry.score, score);
        entry.seam.sites.push(file);
      }
    }
  }
  const seams = [...ranked.values()].sort((a, b) => b.score - a.score || b.seam.sites.length - a.seam.sites.length || a.seam.symbol.localeCompare(b.seam.symbol))
    .slice(0, Math.max(0, maxSeams)).map(entry => entry.seam);
  return { seams, lines: seams.map(seamLine) };
}

/** Resolve IDs before code names. Only public probe metadata leaves the store. */
export function lookupSymbolWhere(repoDir, query, { commitSha = null, store = null, role = 'builder' } = {}) {
  const claim = store?.getClaim?.(query);
  const probe = claim ? null : store?.getProbe?.(query);
  const kind = claim ? 'claim' : probe ? 'probe' : 'symbol';
  const result = { found: Boolean(claim || probe), kind, query, definitions: [], callers: [],
    contracts: [], claims: [], probes: [], decisions: [] };
  const builder = !isHoldoutClearedRole(role, { allowLead: true });
  if (builder && probe?.holdout) {
    return { ...result, redactedHoldout: true, probes: [{ id: probe.id, holdout: true, redacted: true }] };
  }

  const { nodes } = commitSha ? scanCommitGraph(repoDir, commitSha) : scanModuleGraph(repoDir);
  const scope = claim ? [...(claim.scope ?? []), ...(claim.writeScope ?? [])] : probe?.reads ?? [];
  const needle = String(query).trim().toLowerCase();
  const matches = [];
  for (const [file, node] of nodes) {
    for (const d of node.declarations) {
      if (kind === 'symbol' ? needle && d.name.toLowerCase().includes(needle) : d.exported && scopesIntersect(scope, [file])) {
        matches.push({ file, ...d });
      }
    }
  }
  const exact = matches.filter(d => d.name === query);
  const selected = kind === 'symbol' && exact.length ? exact : matches.sort((a, b) => Number(b.exported) - Number(a.exported));
  if (!result.found && !selected.length) return result;
  result.found = true;
  const symbols = new Set();
  for (const { file, name, line, signature, exported } of selected) {
    result.definitions.push({ file, line, signature, exported });
    symbols.add(name);
  }
  for (const [file, node] of nodes) {
    const hits = new Map();
    for (const name of symbols) {
      for (const { line, text } of node.referenceSites.get(name) ?? []) hits.set(line, { file, line, text });
    }
    result.callers.push(...[...hits.values()].sort((a, b) => a.line - b.line));
  }

  const paths = sorted([...scope, ...selected.map(d => d.file)]);
  const related = patterns => scopesIntersect(patterns ?? [], paths);
  const contracts = (store?.listContracts?.() ?? []).filter(c => related(c.owns)
    || c.exports?.some(item => symbols.has(item.split(':').at(-1))));
  const claims = claim ? [claim] : (store?.listClaims?.() ?? []).filter(c => probe
    ? c.requiredProbeIds?.includes(probe.id) : related(c.scope) || related(c.writeScope));
  result.claims = sorted(claims.map(c => c.id));
  result.contracts = sorted([...contracts.map(c => c.id), ...claims.flatMap(c => c.contracts ?? [])]);

  const probes = new Map();
  function include(p) {
    if (p && !(builder && p.holdout)) probes.set(p.id, p);
  }
  if (probe) include(probe);
  else {
    for (const id of claims.flatMap(c => c.requiredProbeIds ?? [])) include(store?.getProbe?.(id));
    for (const p of store?.listProbes?.({ includeHoldout: !builder }) ?? []) {
      if (related(p.reads)) include(p);
    }
  }
  result.probes = sorted(probes.keys()).map(id => {
    const { surface, holdout } = probes.get(id);
    return { id, surface, ...(holdout ? { holdout: true } : {}) };
  });
  const decisions = (store?.listDecisions?.({ statuses: ['live', 'assumed'] }) ?? [])
    .filter(d => related(d.scope) || d.probeIds?.some(id => probes.has(id)));
  result.decisions = sorted([...claims.flatMap(c => c.goalDecisionIds ?? []), ...decisions.map(d => d.id),
    ...[...probes.values()].map(p => p.decisionId).filter(Boolean)]);
  return result;
}

function exportedSignatures(node) {
  return new Map((node?.declarations ?? []).filter(d => d.exported).map(d => [d.name, d.signature]));
}

/** Compare independent edits to the same base. An unchanged consumer on the other branch doesn't count. */
export function detectCrossChangeSeams(repoDir, baseSha, changeASha, changeBSha) {
  if (typeof repoDir === 'object' && repoDir !== null) ({ repoDir, baseSha, changeASha, changeBSha } = repoDir);
  const base = scanCommitGraph(repoDir, baseSha).nodes;
  const a = scanCommitGraph(repoDir, changeASha).nodes;
  const b = scanCommitGraph(repoDir, changeBSha).nodes;
  const seams = [];
  function compare(provider, consumer, direction) {
    const changed = [...consumer].filter(([file, node]) => base.get(file)?.blobSha !== node.blobSha);
    for (const providerFile of sorted([...base.keys(), ...provider.keys()])) {
      const before = base.get(providerFile);
      const after = provider.get(providerFile);
      if (before?.blobSha === after?.blobSha) continue;
      const oldExports = exportedSignatures(before);
      const newExports = exportedSignatures(after);
      for (const symbol of sorted([...oldExports.keys(), ...newExports.keys()])) {
        if (oldExports.get(symbol) === newExports.get(symbol)) continue;
        for (const [consumerFile, node] of changed) {
          if (consumerFile === providerFile) continue;
          if (node.referenceSites.has(symbol) || (symbol === 'default' && node.imports.includes(providerFile))) {
            seams.push({ symbol, providerFile, consumerFile, direction });
          }
        }
      }
    }
  }
  compare(a, b, 'A->B');
  compare(b, a, 'B->A');
  return { hasCrossSeam: seams.length > 0, seams };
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

function collectSurface(nodes, includeSignatures = false) {
  const exports = Object.fromEntries([...nodes].map(([file, node]) => [file, node.exports]));
  const flatExports = sorted(Object.entries(exports).flatMap(([file, names]) => names.map(name => `${file}:${name}`)));
  if (!includeSignatures) return { exports, flatExports, hash: sha256(exports) };
  const signatures = {};
  for (const [file, node] of nodes) {
    const sigMap = {};
    for (const name of node.exports) {
      const decl = (node.declarations ?? []).find(d => d.exported && d.name === name);
      if (decl?.signature) sigMap[name] = decl.signature;
    }
    if (Object.keys(sigMap).length) {
      signatures[file] = Object.fromEntries(Object.keys(sigMap).sort().map(k => [k, sigMap[k]]));
    }
  }
  return { exports, flatExports, signatures, hash: sha256({ exports, signatures }) };
}

export function diffSurfaceSignatures(beforeSigs, afterSigs) {
  const changed = [];
  const files = sorted([...Object.keys(beforeSigs ?? {}), ...Object.keys(afterSigs ?? {})]);
  for (const file of files) {
    const before = beforeSigs?.[file] ?? {};
    const after = afterSigs?.[file] ?? {};
    for (const name of sorted([...Object.keys(before), ...Object.keys(after)])) {
      if (name in before && name in after && before[name] !== after[name]) {
        changed.push({ symbol: `${file}:${name}`, before: before[name], after: after[name] });
      }
    }
  }
  return changed;
}

export function extractContractSurface(repoDir, files, { includeSignatures = false } = {}) {
  const { nodes } = scanModuleGraph(repoDir, files);
  const surf = collectSurface(nodes, includeSignatures);
  return includeSignatures ? surf : { exports: surf.exports, hash: surf.hash };
}

export function extractCommitContractSurface(repoDir, commitSha, files = null, { includeSignatures = false } = {}) {
  // scanCommitGraph visits files in order and sorts and deduplicates each node's exports.
  const { nodes } = scanCommitGraph(repoDir, commitSha, { files });
  return collectSurface(nodes, includeSignatures);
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
// Unclassified modules have layer -1 and impose no constraint. Modules a directory rule places in the
// same layer may import each other; an exact-file rule (and the kernel's own layers) stays strict.
export function checkLayerViolations(graph, layerRules = {}) {
  const rules = layerRules instanceof Map ? [...layerRules] : Object.entries(layerRules);
  rules.sort(([a], [b]) => b.length - a.length);
  function classify(file) {
    const rule = rules.find(([prefix]) => file === prefix || file.startsWith(prefix.replace(/\/$/, '') + '/'));
    if (rule) return { layer: rule[1], dir: rule[0] !== file };
    return { layer: graph.nodes.get(file)?.layer ?? -1, dir: false };
  }
  const violations = [];
  let totalEdges = 0;
  let coveredEdges = 0;
  for (const [from, node] of graph.nodes) {
    const { layer: fromLayer, dir: fromDir } = classify(from);
    for (const to of node.imports) {
      totalEdges++;
      const { layer: toLayer, dir: toDir } = classify(to);
      if (fromLayer >= 0 && toLayer >= 0) coveredEdges++;
      const upward = fromDir && toDir ? toLayer > fromLayer : toLayer > 0 && toLayer >= fromLayer;
      if (fromLayer >= 0 && toLayer >= 0 && upward) {
        violations.push({ from, to, fromLayer, toLayer,
          fixHint: 'Remove the import of ' + to + ' from ' + from + ' and inject the dependency from a higher layer.' });
      }
    }
  }
  for (const edge of graph.cargoWorkspace?.manifestEdges ?? []) {
    if (edge.kind !== 'normal') continue;
    totalEdges++;
    const { layer: fromLayer, dir: fromDir } = classify(edge.from);
    const { layer: toLayer, dir: toDir } = classify(edge.to);
    if (fromLayer >= 0 && toLayer >= 0) coveredEdges++;
    const upward = fromDir && toDir ? toLayer > fromLayer : toLayer > 0 && toLayer >= fromLayer;
    if (fromLayer >= 0 && toLayer >= 0 && upward) {
      violations.push({
        from: edge.from, to: edge.to, fromLayer, toLayer, kind: 'manifest-layer-violation',
        fixHint: `Remove workspace dependency ${edge.toCrate} from ${edge.from} and invert via a lower-layer trait/SPI crate.`,
      });
    }
  }
  const vacuous = rules.length === 0 && ![...graph.nodes.values()].some(n => n.layer >= 0);
  return { ok: violations.length === 0, violations, coveredEdges, totalEdges, vacuous };
}

const HOMONYM_SKIP = new Set(['index', 'mod', 'main', 'cli', 'types']);
const asList = value => (Array.isArray(value) ? value : value ? [value] : []).map(String).filter(Boolean);

function readDomainsDoc(repoDir, commitSha) {
  try {
    const text = commitSha
      ? execFileSync('git', ['show', `${commitSha}:domains.json`], { cwd: repoDir, env: cleanGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      : fs.readFileSync(path.join(repoDir, 'domains.json'), 'utf8');
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Registration sees the explicit scope, before the store normalizes an omitted one to '*'.
export function claimDomains(repoDir, claim) {
  const paths = asList(claim.writeScope?.length ? claim.writeScope : claim.scope);
  if (!paths.length) return [];
  const doc = readDomainsDoc(repoDir);
  const adapters = asList(doc?.adapters);
  const product = file => !isTestFilePath(file) && !isTestFilePath(file + '/') && !/\.md$/i.test(file) && !adapters.some(a => scopeCovers(a, file));
  const scope = paths.filter(product);
  if (!scope.length) return [];
  const declared = Object.entries(doc?.domains ?? {});
  if (declared.length >= 2) {
    return declared.filter(([, d]) => scopesIntersect(scope, [...asList(d?.home), ...asList(d?.owns)].filter(product)))
      .map(([name]) => name).sort();
  }
  // Descend only through paths intersecting the request. Never follow links into other checkouts.
  const manifests = new Set(['package.json', 'Cargo.toml', 'pyproject.toml', 'go.mod']);
  const packages = [];
  function visit(dir) {
    for (const entry of fs.readdirSync(path.join(repoDir, dir), { withFileTypes: true })) {
      if (entry.isFile() && dir && manifests.has(entry.name)) packages.push(dir);
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const child = path.posix.join(dir, entry.name);
      if (product(child) && scopesIntersect(scope, [child])) visit(child);
    }
  }
  visit('');
  return sorted(packages);
}

/**
 * Domain architecture of a tree against `domains.json` ({ domains: { name: { home, owns?, entry? } }, adapters? }):
 * imports that reach past a domain's entry from outside it, src files no domain or adapter owns, src
 * basenames living in several directories, and relative or aliased specifiers that resolve to nothing.
 */
export function analyzeDomainArchitecture(repoDir, { graph = null, commitSha = null, domainsConfig = null } = {}) {
  const doc = domainsConfig ?? readDomainsDoc(repoDir, commitSha);
  const g = graph ?? (commitSha ? scanCommitGraph(repoDir, commitSha) : scanModuleGraph(repoDir));
  const domains = Object.entries(doc?.domains ?? {}).filter(([, d]) => d && typeof d.home === 'string')
    .map(([name, d]) => ({ name, areas: [d.home, ...asList(d.owns)],
      entries: asList(d.entry).flatMap(e => [e, path.posix.join(d.home, e)]),
      allowDeps: Array.isArray(d.allowDeps) ? new Set(d.allowDeps.map(String)) : null }));
  const hasAllowDeps = domains.some(d => d.allowDeps !== null);
  const adapters = asList(doc?.adapters);
  const domainOf = file => domains.find(d => d.areas.some(area => scopeCovers(area, file))) ?? null;
  const deepImportEdges = [];
  const forbiddenDepEdges = [];
  for (const [from, node] of g.nodes) {
    if (isTestFilePath(from)) continue;
    const own = domainOf(from);
    for (const to of node.imports) {
      const target = domainOf(to);
      if (target && target !== own) {
        if (!target.entries.some(e => scopeCovers(e, to))) deepImportEdges.push({ from, to, domain: target.name });
        if (own?.allowDeps !== null && own && !own.allowDeps.has(target.name)) {
          forbiddenDepEdges.push({ from, to, fromDomain: own.name, toDomain: target.name, kind: 'import' });
        }
      }
    }
  }
  const normalManifestEdges = (g.cargoWorkspace?.manifestEdges ?? []).filter(e => e.kind === 'normal');
  for (const edge of normalManifestEdges) {
    const own = domainOf(edge.from);
    const target = domainOf(edge.to);
    if (own && target && target !== own && own.allowDeps !== null && !own.allowDeps.has(target.name)) {
      forbiddenDepEdges.push({ from: edge.from, to: edge.to, fromDomain: own.name, toDomain: target.name, kind: 'manifest' });
    }
  }
  const manifestCycles = normalManifestEdges.length ? findManifestCycles(normalManifestEdges) : [];
  const srcFiles = [...g.nodes.keys()].filter(file => classifyPath(file) === 'src');
  const unownedFiles = doc ? srcFiles.filter(file => !domainOf(file) && !adapters.some(a => scopeCovers(a, file))).length : 0;
  const dirsByName = new Map();
  for (const file of srcFiles) {
    const name = path.posix.basename(file).replace(/\.[^.]+$/, '');
    if (HOMONYM_SKIP.has(name)) continue;
    if (!dirsByName.has(name)) dirsByName.set(name, new Set());
    dirsByName.get(name).add(path.posix.dirname(file));
  }
  return {
    configured: Boolean(doc),
    deepImports: deepImportEdges.length,
    deepImportEdges,
    unownedFiles,
    homonyms: [...dirsByName.values()].filter(dirs => dirs.size > 1).length,
    unresolvedSpecifiers: (g.unresolvedSpecifiers ?? []).length,
    ...(hasAllowDeps || forbiddenDepEdges.length ? { forbiddenDeps: forbiddenDepEdges.length, forbiddenDepEdges } : {}),
    ...(manifestCycles.length ? { manifestCycles } : {}),
  };
}

function findManifestCycles(edges) {
  const nodes = new Map();
  const reverse = new Map();
  for (const e of edges) {
    if (!nodes.has(e.fromCrate)) nodes.set(e.fromCrate, { imports: [] });
    if (!nodes.has(e.toCrate)) nodes.set(e.toCrate, { imports: [] });
    nodes.get(e.fromCrate).imports.push(e.toCrate);
    if (!reverse.has(e.toCrate)) reverse.set(e.toCrate, []);
    reverse.get(e.toCrate).push(e.fromCrate);
  }
  return findStronglyConnectedComponents({ nodes, reverse }).cycleComponents;
}

// The file of a retire target `path`, `path#sym` or `path:sym`.
const retirePath = target => {
  const raw = String(target ?? ''), at = Math.max(raw.lastIndexOf(':'), raw.lastIndexOf('#'));
  const file = at > 0 ? raw.slice(0, at) : raw;
  return /[/.]/.test(file) ? file : null;
};

/** Write collisions in a dispatch wave (reverse callers included for subtract/retire/allowContractUpdate). */
export function detectDispatchCollisions(claims, { graph = null, ignoreDefaultWildcard = false } = {}) {
  const files = graph ? [...graph.nodes.keys()] : [];
  const touch = claims.map(claim => {
    const ws = asList(claim.writeScope), retire = asList(claim.retire).map(retirePath).filter(Boolean);
    const sc = ignoreDefaultWildcard ? asList(claim.scope).filter(s => s !== '*') : asList(claim.scope);
    const set = new Set(ws.length ? ws : sc.length ? sc : retire);
    if (graph && (claim.subtract || asList(claim.retire).length || claim.allowContractUpdate)) {
      const seeds = [...sc, ...ws, ...retire];
      for (const file of files) {
        if (seeds.some(seed => scopeCovers(seed, file))) for (const caller of graph.reverse?.get(file) ?? []) set.add(caller);
      }
    }
    return [...set].sort();
  });
  const collisions = [];
  const clash = claims.map(() => new Set());
  for (let a = 0; a < claims.length; a++) {
    for (let b = a + 1; b < claims.length; b++) {
      const wild = touch[a].includes('*') || touch[b].includes('*');
      const sharedPaths = wild ? ['*'] : sorted(touch[a].flatMap(x => touch[b]
        .filter(y => scopesIntersect([x], [y])).map(y => (scopeCovers(y, x) ? x : y))));
      if (!sharedPaths.length) continue;
      collisions.push({ claimA: claims[a].id, claimB: claims[b].id, sharedPaths });
      clash[a].add(b);
      clash[b].add(a);
    }
  }
  // The widest set of claims that can run together: exact up to 20 claims, greedy beyond.
  let best = 0;
  const grow = (i, picked) => {
    if (picked.length + claims.length - i <= best) return;
    if (i === claims.length) { best = picked.length; return; }
    if (!picked.some(p => clash[i].has(p))) grow(i + 1, [...picked, i]);
    grow(i + 1, picked);
  };
  if (claims.length <= 20) grow(0, []);
  else {
    const picked = [];
    for (const i of claims.map((_, i) => i).sort((x, y) => clash[x].size - clash[y].size)) {
      if (!picked.some(p => clash[i].has(p))) picked.push(i);
    }
    best = picked.length;
  }
  return { collisions, conflictFreeMaxWidth: best };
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
