import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { classifyPath, cleanGitEnv, isCodeFilePath, isTestFilePath, lexCode, listCommitTree, readBlobs, scopeCovers, scopesIntersect, sha256 } from './schema.mjs';

const jsExtensions = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.mts', '.cts'];
const extensions = new Set([...jsExtensions, '.py', '.go', '.rs']);
const JS_CONFIGS = ['tsconfig.json', 'jsconfig.json'];
const SELF_LOOP_LAYERS = [
  ['schema', 'store'],
  ['graph', 'intent', 'pack', 'debt'],
  ['probe', 'cluster', 'audit'],
  ['train', 'runners'],
  ['scheduler'],
  ['cli'],
];
const SELF_LOOP_MODULE_TO_LAYER = new Map(SELF_LOOP_LAYERS.flatMap((group, idx) => group.map((name) => [`src/${name}.mjs`, idx])));
const IDENTIFIER = /^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u;
const KEYWORDS = new Set(('break case catch class const continue debugger default delete do else export extends false finally '
  + 'for function if import in instanceof let new null return super switch this throw true try typeof var void while with yield').split(' '));
const BUILTINS = new Set(('Array ArrayBuffer BigInt Boolean Buffer Date Error Function JSON Map Math Number Object Promise '
  + 'Proxy Reflect RegExp Set String Symbol TypeError URL WeakMap WeakSet console globalThis process require module exports '
  + 'undefined constructor prototype toString valueOf hasOwnProperty').split(' '));
const RUST_KINDS = new Set(['fn', 'trait', 'struct', 'enum', 'type', 'const', 'static', 'mod']);
const HOMONYM_SKIP = new Set(['index', 'mod', 'main', 'lib', 'cli', 'types']);

const sorted = (values) => [...new Set(values)].sort();
const pushMap = (map, key, value) => (map.get(key) ?? map.set(key, []).get(key)).push(value);
const asList = (value) => (Array.isArray(value) ? value : value ? [value] : []).map(String).filter(Boolean);
const literal = (token) => (/^['"`]/.test(token ?? '') ? token.slice(1, -1) : null);
const relative = (root, file) => path.relative(root, path.resolve(root, file)).split(path.sep).join('/') || '.';
const gitOut = (repoDir, args, maxBuffer = 16 * 1024 * 1024) => execFileSync('git', args, {
  cwd: repoDir, env: cleanGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer,
});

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

export function lex(source, ext) {
  const { toks, starts } = lexCode(String(source), ext || '.js', { splitOps: true, expandTemplates: true });
  return { tokens: toks, offsets: starts };
}

// Balanced delimiter helpers shared across Rust syntax scanners.
function skipBack(tokens, closeIdx, open, close) {
  let depth = 1, k = closeIdx - 1;
  while (k >= 0 && depth > 0) { depth += tokens[k] === close ? 1 : tokens[k] === open ? -1 : 0; k--; }
  return k;
}

function findClose(tokens, openIdx, open, close, end = tokens.length - 1) {
  let depth = 1;
  for (let k = openIdx + 1; k <= end; k++) {
    depth += tokens[k] === open ? 1 : tokens[k] === close ? -1 : 0;
    if (!depth) return k;
  }
  return end;
}

// Quote-aware helpers shared by JSONC and TOML parsing.
function splitQuoted(text, sep) {
  const out = [];
  let quote = null, depth = 0, start = 0;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (quote) { if (c === '\\' && quote === '"') i++; else if (c === quote) quote = null; }
    else if (c === '"' || c === "'") quote = c;
    else if (c === '[' || c === '{') depth++;
    else if ((c === ']' || c === '}') && depth > 0) depth--;
    else if ((c === sep && !depth) || i === text.length) { out.push(text.slice(start, i)); start = i + 1; }
  }
  return out;
}

function stripQuotedLineComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) { if (c === '\\' && quote === '"') i++; else if (c === quote) quote = null; }
    else if (c === '"' || c === "'") quote = c;
    else if (c === '#') return line.slice(0, i);
  }
  return line;
}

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
    if (t[j] === '(') { if ([')', ','].includes(t[j + 2])) add(literal(t[j + 1])); continue; }
    if (op === 'require' || t[j] === '.') continue;
    if (op === 'import' && literal(t[j])) { add(literal(t[j])); continue; }
    const exporting = op === 'export';
    if (exporting) {
      while (['async', 'declare', 'abstract'].includes(t[j])) j++;
      if (t[j] === 'default') { let k = j + 1; while (['async', 'function', '*', 'class'].includes(t[k])) k++; expose(j, 'default', t[k]); continue; }
      if (['const', 'let', 'var'].includes(t[j])) {
        for (let k = j + 1, depth = 0; k < t.length; k++) {
          if (!depth && [';', 'export', 'import'].includes(t[k])) break;
          if (!depth && (k === j + 1 || t[k - 1] === ',') && /^[\p{ID_Start}_$]/u.test(t[k])) expose(k);
          depth += ['(', '[', '{'].includes(t[k]) ? 1 : [')', ']', '}'].includes(t[k]) ? -1 : 0;
          if (depth < 0) break;
        }
        continue;
      }
      if (['function', 'class', 'interface', 'enum', 'namespace'].includes(t[j]) || (t[j] === 'type' && !['{', '*'].includes(t[j + 1]))) { expose(j + (t[j + 1] === '*' ? 2 : 1)); continue; }
    }
    const aliases = [];
    if (t[j] === 'type') j++;
    if (!exporting && !['{', '*'].includes(t[j])) { aliases.push({ name: 'default', local: t[j++] }); if (t[j] === ',') j++; }
    if (t[j] === '*') { j++; if (t[j] === 'as') { if (exporting) expose(j + 1); j += 2; } else if (exporting) expose(j - 1); }
    else if (t[j] === '{') {
      while (++j < t.length && t[j] !== '}') {
        if (!exporting && t[j + 1] === 'as') aliases.push({ name: t[j], local: t[j + 2] });
        if (exporting && [',', '}'].includes(t[j + 1]) && t[j] !== ',') expose(j, literal(t[j]) ?? t[j], t[j - 1] === 'as' ? t[j - 2] : t[j]);
      }
      j++;
    }
    if (t[j] === 'from') add(literal(t[j + 1]), aliases);
  }
}

function rustVisibilityStart(tokens, i) {
  let s = i;
  while (s > 0) {
    if (['async', 'unsafe', 'const', 'default', 'extern'].includes(tokens[s - 1])) s--;
    else if (/^['"]/.test(tokens[s - 1]) && tokens[s - 2] === 'extern') s -= 2;
    else break;
  }
  if (tokens[s - 1] === ')') return { start: s, exported: false };
  return tokens[s - 1] === 'pub' ? { start: s - 1, exported: true } : { start: s, exported: false };
}

function isCfgTestAttr(tokens, start) {
  for (let k = start - 1; k >= 0 && tokens[k] === ']';) {
    const j = skipBack(tokens, k, '[', ']');
    if (j < 0 || tokens[j] !== '#') break;
    const inner = tokens.slice(j + 2, k);
    if (inner.some((tok, m) => tok === 'cfg' && inner[m + 1] === '(' && inner[m + 2] === 'test' && inner[m + 3] === ')')) return true;
    k = j - 1;
  }
  return false;
}

function rustDeclEnd(tokens, start, kind) {
  const withBody = kind === 'trait' || kind === 'struct' || kind === 'enum';
  for (let i = start, depth = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!depth && tok === ';') return i;
    if (!depth && tok === '{') return withBody ? findClose(tokens, i, '{', '}') : Math.max(start, i - 1);
    if (['(', '[', '<'].includes(tok)) depth++;
    else if ([')', ']', '>'].includes(tok) && depth > 0) depth--;
  }
  return Math.min(start, tokens.length - 1);
}

const rustReadIdent = (tokens, idx) =>
  tokens[idx] === 'r' && tokens[idx + 1] === '#' && IDENTIFIER.test(tokens[idx + 2] ?? '')
    ? { name: `r#${tokens[idx + 2]}`, next: idx + 3 }
    : IDENTIFIER.test(tokens[idx] ?? '') ? { name: tokens[idx], next: idx + 1 } : null;

function extractRustUseExportNames(tokens, i, end, prefix = []) {
  const out = [];
  for (let j = i; j <= end && tokens[j] !== ';';) {
    const segs = [...prefix];
    while (j <= end) {
      if (tokens[j] === '{') {
        const close = findClose(tokens, j, '{', '}', end);
        for (let k = j + 1, depth = 1, itemStart = j + 1; k <= close; k++) {
          depth += tokens[k] === '{' ? 1 : tokens[k] === '}' ? -1 : 0;
          if (!depth || (tokens[k] === ',' && depth === 1)) {
            if (itemStart < k) out.push(...extractRustUseExportNames(tokens, itemStart, k - 1, segs));
            itemStart = k + 1;
          }
        }
        j = close + 1;
        break;
      }
      if (tokens[j] === '*') { out.push([...segs, '*'].join('::')); j++; break; }
      if (tokens[j] !== 'as') {
        const id = rustReadIdent(tokens, j);
        if (!id) break;
        segs.push(id.name);
        j = id.next;
        if (tokens[j] === ':' && tokens[j + 1] === ':') { j += 2; continue; }
      }
      if (tokens[j] === 'as') {
        const alias = rustReadIdent(tokens, j + 1);
        if (alias) { out.push(alias.name); j = alias.next; } else j++;
      } else {
        const leaf = segs.at(-1) === 'self' ? segs.at(-2) : segs.at(-1);
        if (leaf) out.push(leaf);
      }
      break;
    }
    if (tokens[j] === ',') j++; else break;
  }
  return out;
}

function parseRustImplTarget(tokens, i) {
  let j = tokens[i + 1] === '<' ? findClose(tokens, i + 1, '<', '>') + 1 : i + 1;
  let target = null, depth = 0;
  const start = j;
  const joinTarget = (end) => tokens.slice(start, end).filter((t) => t && t !== ':').join('::').replace(/(::)+/g, '::');
  for (; j < tokens.length; j++) {
    const tok = tokens[j];
    if (!depth && tok === 'for') return null;
    if (!depth && (tok === 'where' || tok === '{')) break;
    if (!depth && tok === '<' && target === null) target = joinTarget(j);
    if (['<', '(', '['].includes(tok)) depth++;
    else if (['>', ')', ']'].includes(tok) && depth > 0) depth--;
  }
  target ??= joinTarget(j);
  return target && /^[\w:]+$/.test(target) ? target.split('::').at(-1) : null;
}

function parseRustExports(tokens, lineAt, exposed, declarations, bindings) {
  let depth = 0, implTarget = null, implDepth = -1;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!depth && tok === 'impl') { implTarget = parseRustImplTarget(tokens, i); implDepth = implTarget ? 1 : -1; }
    if (tok === '{') { depth++; continue; }
    if (tok === '}') { if (--depth < implDepth && implTarget) { implTarget = null; implDepth = -1; } continue; }
    if (!depth && tok === 'use') {
      const vis = rustVisibilityStart(tokens, i);
      if (!vis.exported || isCfgTestAttr(tokens, vis.start)) continue;
      let end = i;
      while (end < tokens.length && tokens[end] !== ';') end++;
      const signature = tokens.slice(vis.start, Math.min(end + 1, tokens.length)).join(' ');
      for (const name of extractRustUseExportNames(tokens, i + 1, end)) {
        exposed.set(name, { at: i, local: name });
        declarations.push({ name, kind: 'export', line: lineAt[vis.start], signature, exported: true });
      }
      i = end;
      continue;
    }
    const atImpl = implTarget && depth === implDepth && ['fn', 'const', 'type'].includes(tok);
    if ((!depth || atImpl) && RUST_KINDS.has(tok) && !(tok === 'const' && tokens[i + 1] === 'fn')) {
      const ident = rustReadIdent(tokens, i + 1);
      if (!ident) continue;
      const vis = rustVisibilityStart(tokens, i), exported = vis.exported && !isCfgTestAttr(tokens, vis.start);
      const kind = tok === 'fn' ? 'function' : tok === 'static' ? 'const' : tok;
      const name = atImpl ? `${implTarget}::${ident.name}` : ident.name;
      const signature = tokens.slice(vis.start, Math.max(vis.start, rustDeclEnd(tokens, vis.start, kind)) + 1).join(' ');
      if (exported) exposed.set(name, { at: i + 1, local: name });
      declarations.push({ name, kind, line: lineAt[vis.start], signature, exported });
      bindings.add(i + 1);
    }
  }
}

function resolveRustUseTree(t, start, base, files, imports, isCrateRoot = false) {
  const pushMod = (cur, allowLib) => {
    const hit = [cur + '.rs', cur + '/mod.rs', allowLib ? cur + '/lib.rs' : null].find((c) => c && files.has(c));
    if (hit) imports.push(hit);
  };
  let j = start, cur = base;
  while (j < t.length) {
    if (t[j] === '{') {
      for (j++; j < t.length && t[j] !== '}'; t[j] === ',' && j++) {
        if (t[j] === 'self') { pushMod(cur, isCrateRoot); j += t[j + 1] === 'as' ? 3 : 1; }
        else j = resolveRustUseTree(t, j, cur, files, imports, isCrateRoot);
      }
      return t[j] === '}' ? j + 1 : j;
    }
    if (t[j] === '*') { pushMod(cur, isCrateRoot); return j + 1; }
    if (!/^\w+$/.test(t[j] ?? '')) return j;
    const seg = t[j++];
    if (seg === 'self') pushMod(cur, isCrateRoot);
    else { cur = seg === 'super' ? path.posix.dirname(cur) : path.posix.join(cur, seg); pushMod(cur, false); }
    if (t[j] === ':' && t[j + 1] === ':') { j += 2; continue; }
    return t[j] === 'as' ? j + 2 : j;
  }
  return j;
}

function foreign(t, file, ext, files, imports, goModule, cargoWorkspace = null) {
  const dir = path.posix.dirname(file);
  const ownerCrate = ext === '.rs' && cargoWorkspace ? cargoWorkspace.crateOfFile(file) : null;
  const first = (...choices) => { const hit = choices.find((c) => c && files.has(c)); if (hit) imports.push(hit); };
  for (let i = 0; i < t.length; i++) {
    let j = i + 1;
    if (ext === '.py' && ['import', 'from'].includes(t[i])) {
      const from = t[i] === 'from';
      do {
        const start = j;
        while (t[j] === '.') j++;
        const up = j - start, parts = [];
        if (t[j] !== 'import') { parts.push(t[j++]); while (t[j] === '.') { j++; parts.push(t[j++]); } }
        const base = path.posix.join(up ? dir : '.', '../'.repeat(Math.max(0, up - 1)), parts.join('/'));
        first(base + '.py', path.posix.join(base, '__init__.py'), path.posix.join(dir, base + '.py'));
        if (from && t[j] === 'import') {
          i = j++;
          if (t[j] === '(') j++;
          do { first(path.posix.join(base, t[j++] + '.py')); if (t[j] === 'as') j += 2; } while (t[j++] === ',');
          break;
        }
        if (t[j] === 'as') j += 2;
      } while (t[j++] === ',');
    } else if (ext === '.go' && t[i] === 'import') {
      const group = t[j] === '(';
      if (group) j++;
      for (; j < t.length && t[j] !== ')';) {
        const s = literal(t[j++]);
        if (!s) continue;
        const pkg = goModule && s.startsWith(goModule + '/') ? s.slice(goModule.length + 1) : s;
        for (const f of files) if (path.posix.dirname(f) === pkg && f.endsWith('.go') && !f.endsWith('_test.go')) imports.push(f);
        if (!group) break;
      }
    } else if (ext === '.rs' && t[i] === 'extern' && t[j] === 'crate' && ownerCrate && ownerCrate.depAliases.get(t[j + 1])?.entry) {
      imports.push(ownerCrate.depAliases.get(t[j + 1]).entry);
    } else if (ext === '.rs' && t[i] === 'mod' && /^\w+$/.test(t[j] ?? '') && t[j + 1] === ';') {
      const name = t[j], stem = path.posix.basename(file, '.rs'), base = path.posix.join(dir, name);
      first(base + '.rs', base + '/mod.rs', !['lib', 'main', 'mod'].includes(stem) ? path.posix.join(dir, stem, name + '.rs') : null);
    } else if (ext === '.rs' && t[i] === 'use') {
      const root = ownerCrate?.srcDir ?? (file.split('/').includes('src') ? file.slice(0, file.lastIndexOf('src/') + 3) : dir);
      const firstSeg = t[j], skipSep = () => { if (t[j] === ':' && t[j + 1] === ':') j += 2; };
      if (firstSeg === 'crate' || firstSeg === 'self') { j++; skipSep(); resolveRustUseTree(t, j, firstSeg === 'crate' ? root : dir, files, imports, firstSeg === 'crate'); }
      else if (firstSeg === 'super') {
        let base = path.posix.dirname(dir);
        for (j++; t[j] === ':' && t[j + 1] === ':' && t[j + 2] === 'super'; j += 3) base = path.posix.dirname(base);
        skipSep(); resolveRustUseTree(t, j, base, files, imports, false);
      } else if (ownerCrate && /^\w+$/.test(firstSeg ?? '')) {
        const target = firstSeg === ownerCrate.rustName ? ownerCrate : ownerCrate.depAliases.get(firstSeg);
        if (target?.entry) imports.push(target.entry);
        if (target && t[j + 1] === ':' && t[j + 2] === ':') resolveRustUseTree(t, j + 3, target.srcDir, files, imports, true);
      }
    }
  }
}

function declarationSignature(source, tokens, offsets, start, nameAt, kind) {
  let depth = 0, end = nameAt;
  for (let i = nameAt + 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (!depth) {
      if (token === ';' || token === ',' || token === '}') break;
      if (token === ':' && ['def', 'class'].includes(tokens[nameAt - 1])) break;
      if (token === '{' && (kind !== 'const' || tokens[i - 1] === '>')) break;
      if (kind === 'function' && tokens[i - 1] === ')' && token !== ':') break;
      if (kind === 'const' && source.slice(offsets[i - 1] + tokens[i - 1].length, offsets[i]).includes('\n') && !['=', '>', '.'].includes(tokens[i - 1])) break;
    }
    if (['(', '[', '{'].includes(token)) depth++;
    if ([')', ']', '}'].includes(token)) depth--;
    end = i;
  }
  return source.slice(offsets[start], offsets[end] + tokens[end].length).replace(/\s+/g, ' ').trim();
}

function parseModule(source, ext) {
  const { tokens, offsets } = lex(source, ext);
  const specs = jsExtensions.includes(ext) ? [] : null;
  const exposed = new Map();
  if (specs) javascript(tokens, (spec, aliases = []) => { if (spec) specs.push({ spec, aliases }); }, (at, name = tokens[at], local = name) => { if (name) exposed.set(name, { at, local }); });
  const lines = source.split(/\r?\n/), isRust = ext === '.rs';
  const declaration = specs ? /^(?:function|class|const|let|var)$/ : /^(?:class|const|let|var|def|fn|func)$/;
  const declarations = [], referenceSites = new Map(), bindings = new Set();
  const lineAt = new Uint32Array(tokens.length);
  let line = 1, newline = source.indexOf('\n'), depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    while (newline !== -1 && newline < offsets[i]) { line++; newline = source.indexOf('\n', newline + 1); }
    lineAt[i] = line;
    const token = tokens[i];
    if (token === '{') depth++; else if (token === '}') depth--;
    if (!IDENTIFIER.test(token)) continue;
    if (!isRust && !depth && tokens[i - 1] !== '.' && declaration.test(token)) {
      const at = i + (tokens[i + 1] === '*' ? 2 : 1), name = tokens[at];
      if (IDENTIFIER.test(name ?? '')) {
        const kind = /^(const|let|var)$/.test(token) ? 'const' : token === 'class' ? 'class' : 'function';
        let start = i;
        while (['export', 'default', 'async', 'abstract', 'declare', 'pub'].includes(tokens[start - 1])) start--;
        declarations.push({ name, kind, line: lineAt[start], signature: declarationSignature(source, tokens, offsets, start, at, kind), exported: exposed.has(name) || tokens[start] === 'export' });
        bindings.add(at);
      }
    }
    if (bindings.has(i) || (specs && KEYWORDS.has(token))) continue;
    const call = tokens[i + 1] === '(' || (tokens[i + 1] === '?' && tokens[i + 2] === '.' && tokens[i + 3] === '(');
    if (!referenceSites.has(token)) referenceSites.set(token, []);
    const sites = referenceSites.get(token);
    if (call) sites.at(-1) && sites.at(-1).line === line ? (sites.at(-1).call = true) : sites.push({ line, text: lines[line - 1].trim(), call });
    else if (sites.at(-1)?.line !== line) sites.push({ line, text: lines[line - 1].trim(), call });
  }
  if (isRust) parseRustExports(tokens, lineAt, exposed, declarations, bindings);
  const locals = new Map(declarations.map((d) => [d.name, d]));
  for (const [name, { at, local }] of exposed) {
    if (locals.has(name)) continue;
    const l = lineAt[at], target = locals.get(local);
    declarations.push({ name, kind: 'export', line: l, signature: target ? `${target.signature} as ${name}` : lines[l - 1].trim(), exported: true });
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
    } else if (f.startsWith('src/')) return false;
  }
  return kernelCount > 0;
}

function parseJsonc(text) {
  return JSON.parse(String(text).replace(/"(?:[^"\\]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\/|,(\s*[}\]])/g,
    (m, close) => close ?? (m[0] === '"' ? m : m.startsWith('//') ? '' : ' ')));
}

function loadJsAliases(available, readSource) {
  const file = JS_CONFIGS.find((f) => available.has(f));
  if (!file) return null;
  let opts;
  try { opts = parseJsonc(readSource(file) || '{}').compilerOptions ?? {}; } catch { return null; }
  const baseUrl = typeof opts.baseUrl === 'string' ? path.posix.normalize(opts.baseUrl) : null;
  const paths = Object.entries(opts.paths ?? {}).filter(([, targets]) => Array.isArray(targets));
  return baseUrl || paths.length ? { baseUrl, paths } : null;
}

function aliasTargets(spec, aliases) {
  const root = aliases?.baseUrl ?? '.', out = [];
  for (const [pattern, targets] of aliases?.paths ?? []) {
    const star = pattern.indexOf('*');
    const middle = star < 0 ? (spec === pattern ? '' : null)
      : spec.length >= pattern.length - 1 && spec.startsWith(pattern.slice(0, star)) && spec.endsWith(pattern.slice(star + 1))
        ? spec.slice(star, spec.length - (pattern.length - star - 1)) : null;
    if (middle !== null) out.push(...targets.map((t) => path.posix.join(root, String(t).replace('*', middle))));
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
    for (const prefix of [base, base + '/index']) for (const suffix of [...jsExtensions, '.json']) candidates.push(prefix + suffix);
    const hit = candidates.find((c) => available.has(c));
    if (hit) return hit;
  }
  return null;
}

function parseTomlValue(raw) {
  const s = raw.trim();
  if (!s) return null;
  if (/^(['"])[\s\S]*\1$/.test(s)) return s.slice(1, -1);
  if (s === 'true' || s === 'false') return s === 'true';
  if (s[0] === '[' && s.at(-1) === ']') return splitQuoted(s.slice(1, -1), ',').map(parseTomlValue).filter((v) => v !== null);
  if (s[0] === '{' && s.at(-1) === '}') {
    return Object.fromEntries(splitQuoted(s.slice(1, -1), ',').map((p) => {
      const eq = p.indexOf('=');
      return eq > 0 ? [p.slice(0, eq).trim().replace(/^['"]|['"]$/g, ''), parseTomlValue(p.slice(eq + 1))] : null;
    }).filter(Boolean));
  }
  return s;
}

function parseCargoToml(text) {
  const sections = {}, rawLines = String(text ?? '').split(/\r?\n/);
  for (let i = 0, section = ''; i < rawLines.length; i++) {
    const line = stripQuotedLineComment(rawLines[i]).trim();
    if (!line) continue;
    const hdr = /^\[([^\]]+)\]$/.exec(line);
    if (hdr) { sections[section = hdr[1].trim()] ??= {}; continue; }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^['"]|['"]$/g, '');
    let valStr = line.slice(eq + 1).trim();
    const balanced = (s) => (s.match(/\[/g)?.length ?? 0) <= (s.match(/\]/g)?.length ?? 0) && (s.match(/\{/g)?.length ?? 0) <= (s.match(/\}/g)?.length ?? 0);
    while (!balanced(valStr) && i + 1 < rawLines.length) valStr += ' ' + stripQuotedLineComment(rawLines[++i]).trim();
    (sections[section] ??= {})[key] = parseTomlValue(valStr);
  }
  return sections;
}

function collectManifestDeps(sections) {
  const out = [];
  for (const [section, table] of Object.entries(sections)) {
    const m = /^(?:target\..*\.)?(dev-|build-)?dependencies(?:\.([^.]+))?$/.exec(section);
    if (!m) continue;
    const kind = m[1] === 'dev-' ? 'dev' : m[1] === 'build-' ? 'build' : 'normal';
    if (m[2]) out.push({ alias: m[2].replace(/^['"]|['"]$/g, ''), spec: table, kind });
    else for (const [alias, spec] of Object.entries(table)) if (spec && typeof spec === 'object') out.push({ alias, spec, kind });
  }
  return out;
}

function loadCargoWorkspace(available, readSource) {
  const manifests = [...available].filter((f) => f === 'Cargo.toml' || f.endsWith('/Cargo.toml')).sort();
  if (!manifests.length) return null;
  const parsed = new Map();
  for (const m of manifests) try { parsed.set(m, parseCargoToml(readSource(m))); } catch { /* ignore */ }
  const root = parsed.get('Cargo.toml'), ws = root?.workspace, wsDeps = ws ? (root['workspace.dependencies'] ?? {}) : {};
  const members = Array.isArray(ws?.members) ? ws.members.map(String) : null;
  const excludes = Array.isArray(ws?.exclude) ? ws.exclude.map(String) : [];
  const matches = (p, d) => new RegExp('^' + p.replace(/^\.\//, '').replace(/\/$/, '').replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*') + '$').test(d);
  const atDir = (dir, rel) => path.posix.normalize(dir === '.' ? rel : path.posix.join(dir, rel)) || '.';
  const crates = new Map(), byDir = new Map(), rawDepsByCrate = new Map();
  for (const [manifest, sections] of parsed) {
    const pkg = sections.package;
    if (!pkg || typeof pkg.name !== 'string') continue;
    const dir = manifest === 'Cargo.toml' ? '.' : path.posix.dirname(manifest);
    if (members && dir !== '.' && (!members.some((p) => matches(p, dir)) || excludes.some((p) => matches(p, dir)))) continue;
    const lib = sections.lib ?? {}, libPath = atDir(dir, typeof lib.path === 'string' ? lib.path : 'src/lib.rs');
    const entry = available.has(libPath) ? libPath : null;
    const info = {
      name: pkg.name, rustName: (typeof lib.name === 'string' ? lib.name : pkg.name).replaceAll('-', '_'),
      dir, manifest, entry, srcDir: entry ? path.posix.dirname(entry) : atDir(dir, 'src'), depAliases: new Map(),
    };
    crates.set(pkg.name, info);
    byDir.set(dir, info);
    rawDepsByCrate.set(info, collectManifestDeps(sections));
  }
  if (!crates.size) return null;
  const manifestEdges = [], seen = new Set();
  for (const [crate, rawDeps] of rawDepsByCrate) {
    for (const { alias, spec, kind } of rawDeps) {
      const isWs = spec?.workspace === true, wsSpec = isWs ? wsDeps[typeof spec.package === 'string' ? spec.package : alias] : null;
      const eff = wsSpec && typeof wsSpec === 'object' ? { ...wsSpec, ...spec } : spec;
      const baseDir = wsSpec && typeof wsSpec === 'object' ? '.' : crate.dir;
      const target = (typeof eff?.path === 'string' && byDir.get(atDir(baseDir, eff.path))) || crates.get(typeof eff?.package === 'string' ? eff.package : alias) || null;
      if (!target || target === crate) continue;
      crate.depAliases.set(alias.replaceAll('-', '_'), target);
      const key = `${crate.manifest}\0${target.manifest}\0${kind}`;
      if (!seen.has(key)) { seen.add(key); manifestEdges.push({ from: crate.manifest, to: target.manifest, fromCrate: crate.name, toCrate: target.name, kind }); }
    }
  }
  const crateList = [...byDir.values()].sort((a, b) => (b.dir === '.' ? -1 : b.dir.length) - (a.dir === '.' ? -1 : a.dir.length));
  return { crates, crateOfFile: (f) => crateList.find((c) => c.dir === '.' || f === c.dir || f.startsWith(c.dir + '/')) ?? null, manifestEdges };
}

function buildGraphFromReader({ available, selected, readSource, blobShaOf = null, blobCache = null }) {
  const nodes = new Map(), reverse = new Map(), importedAliases = [], unresolvedSpecifiers = [];
  const goModule = available.has('go.mod') && readSource('go.mod').match(/^module\s+(\S+)/m)?.[1];
  const cargoWorkspace = loadCargoWorkspace(available, readSource);
  const useSelfLoopKernelLayers = isSelfLoopKernelTree(available);
  const jsAliases = loadJsAliases(available, readSource);
  for (const file of sorted(selected)) {
    const ext = path.posix.extname(file);
    if (!available.has(file) || !extensions.has(ext)) continue;
    const blobSha = blobShaOf ? blobShaOf(file) : null;
    const cached = blobSha && blobCache ? blobCache.get(`${ext}:${blobSha}`) : null;
    const parsed = cached ?? parseModule(readSource(file), ext);
    if (!cached && blobSha && blobCache) blobCache.set(`${ext}:${blobSha}`, parsed);
    const imports = [];
    if (parsed.specs) {
      for (const { spec, aliases } of parsed.specs) {
        const hit = resolveJsSpecifier(file, spec, available, jsAliases);
        if (!hit) { if (spec?.startsWith('./') || spec?.startsWith('../') || aliasTargets(spec, jsAliases).length) unresolvedSpecifiers.push({ file, spec }); continue; }
        imports.push(hit);
        for (const { name, local } of aliases) importedAliases.push({ file, hit, name, local });
      }
    } else foreign(parsed.tokens, file, ext, available, imports, goModule, cargoWorkspace);
    const kernelLayer = useSelfLoopKernelLayers ? (SELF_LOOP_MODULE_TO_LAYER.get(file) ?? -1) : -1;
    const inferred = file.match(/(?:^|\/)(?:layer[-_]?|l)(\d+)(?:[/_.-]|$)/i);
    const node = {
      imports: sorted(imports), exports: parsed.exports, declarations: parsed.declarations,
      references: parsed.references, referenceSites: new Map(parsed.referenceSites), defaultName: parsed.defaultName,
      blobSha, layer: inferred ? +inferred[1] : kernelLayer,
    };
    nodes.set(file, node);
    if (!reverse.has(file)) reverse.set(file, []);
    for (const target of node.imports) pushMap(reverse, target, file);
  }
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
  const selected = files ? files.flatMap((f) => [...walk(repoDir, relative(repoDir, f))]) : [...available];
  return buildGraphFromReader({ available, selected, readSource: (file) => fs.readFileSync(path.join(repoDir, file), 'utf8') });
}

const defaultBlobParseCache = new Map();

export function scanCommitGraph(repoDir, commitSha, { files = null, blobCache = defaultBlobParseCache } = {}) {
  const blobByFile = new Map();
  for (const { mode, type, sha, file } of listCommitTree(repoDir, commitSha)) {
    if (type !== 'blob' || mode === '120000' || file.startsWith('.warp/') || file.startsWith('node_modules/') || file.includes('/node_modules/')) continue;
    blobByFile.set(file, sha);
  }
  const available = new Set(blobByFile.keys());
  const selected = files ? [...available].filter((file) => files.some((p) => scopeCovers(p, file))) : [...available];
  const neededShas = new Set(JS_CONFIGS.filter((f) => blobByFile.has(f)).map((f) => blobByFile.get(f)));
  for (const f of available) if (f === 'Cargo.toml' || f.endsWith('/Cargo.toml')) neededShas.add(blobByFile.get(f));
  for (const file of selected) {
    const ext = path.posix.extname(file), sha = blobByFile.get(file);
    if ((file === 'go.mod' || extensions.has(ext)) && (file === 'go.mod' || !blobCache?.has(`${ext}:${sha}`))) neededShas.add(sha);
  }
  const contentsBySha = readBlobs(repoDir, neededShas);
  return buildGraphFromReader({ available, selected, blobShaOf: (f) => blobByFile.get(f), blobCache, readSource: (f) => contentsBySha.get(blobByFile.get(f)) ?? '' });
}

function seamLine({ symbol, direction, defFile, defLine, signature, sites }) {
  const consumers = sites.slice(0, 3).join(', ') + (sites.length > 3 ? ` +${sites.length - 3}` : '');
  const def = `${defFile}:L${defLine} ${symbol}`;
  const params = signature.match(/\([^\n]{0,70}\)/)?.[0] ?? (signature.includes('(') ? '(...)' : '');
  const line = direction === 'inbound' ? `IN  ${def} <- ${consumers}` : `OUT ${consumers} -> ${def}${params}`;
  return line.split(/\s+/).length < 40 ? line : line.split(/\s+/).slice(0, 38).join(' ') + '…';
}

export function compileSeamMap(graph, focalFiles = [], { maxSeams = 12 } = {}) {
  if (graph?.graph && !graph.nodes) ({ graph, focalFiles = [], maxSeams = 12 } = graph);
  const prefixes = focalFiles.filter(Boolean).map((f) => path.posix.normalize(f.replaceAll('\\', '/')));
  const focal = new Set([...graph.nodes.keys()].filter((f) => prefixes.some((p) => f.startsWith(p) || scopeCovers(p, f))));
  if (!focal.size || maxSeams <= 0) return { seams: [], lines: [] };
  const providers = new Map();
  for (const [defFile, node] of graph.nodes) {
    for (const { name: symbol, line: defLine, signature, exported } of node.declarations) {
      if (!exported || symbol.length < 3 || BUILTINS.has(symbol) || KEYWORDS.has(symbol)) continue;
      pushMap(providers, symbol, { symbol, defFile, defLine, signature });
    }
  }
  const ranked = new Map();
  for (const [file, node] of graph.nodes) {
    const direction = focal.has(file) ? 'outbound' : 'inbound';
    for (const symbol of node.referenceSites?.keys() ?? node.references) {
      const matches = providers.get(symbol);
      if (!matches) continue;
      const direct = matches.filter((d) => node.imports.includes(d.defFile));
      for (const def of direct.length ? direct : matches) {
        if (def.defFile === file || (direction === 'inbound' && !focal.has(def.defFile))) continue;
        const uses = node.referenceSites?.get(symbol)?.filter((s) => !s.text?.startsWith('import ')) ?? [];
        const score = Number(uses.some((s) => s.call)) * 3 + Number(direct.length > 0) * 2 + Number(uses.length > 1);
        const key = `${direction}:${def.defFile}:${symbol}`;
        const entry = ranked.get(key) ?? ranked.set(key, { score, seam: { ...def, direction, sites: [] } }).get(key);
        entry.score = Math.max(entry.score, score);
        entry.seam.sites.push(file);
      }
    }
  }
  const seams = [...ranked.values()].sort((a, b) => b.score - a.score || b.seam.sites.length - a.seam.sites.length || a.seam.symbol.localeCompare(b.seam.symbol))
    .slice(0, Math.max(0, maxSeams)).map((e) => e.seam);
  return { seams, lines: seams.map(seamLine) };
}

const exportedSignatures = (node) => new Map((node?.declarations ?? []).filter((d) => d.exported).map((d) => [d.name, d.signature]));

export function detectCrossChangeSeams(repoDir, baseSha, changeASha, changeBSha) {
  if (typeof repoDir === 'object' && repoDir !== null) ({ repoDir, baseSha, changeASha, changeBSha } = repoDir);
  const [base, a, b] = [baseSha, changeASha, changeBSha].map((sha) => scanCommitGraph(repoDir, sha).nodes);
  const seams = [];
  const compare = (provider, consumer, direction) => {
    const changed = [...consumer].filter(([f, n]) => base.get(f)?.blobSha !== n.blobSha);
    for (const providerFile of sorted([...base.keys(), ...provider.keys()])) {
      const before = base.get(providerFile), after = provider.get(providerFile);
      if (before?.blobSha === after?.blobSha) continue;
      const oldEx = exportedSignatures(before), newEx = exportedSignatures(after);
      for (const symbol of sorted([...oldEx.keys(), ...newEx.keys()])) {
        if (oldEx.get(symbol) === newEx.get(symbol)) continue;
        for (const [consumerFile, node] of changed) {
          if (consumerFile !== providerFile && (node.referenceSites.has(symbol) || (symbol === 'default' && node.imports.includes(providerFile)))) {
            seams.push({ symbol, providerFile, consumerFile, direction });
          }
        }
      }
    }
  };
  compare(a, b, 'A->B');
  compare(b, a, 'B->A');
  return { hasCrossSeam: seams.length > 0, seams };
}

export function diffSurfaceSignatures(beforeSigs, afterSigs) {
  return sorted([...Object.keys(beforeSigs ?? {}), ...Object.keys(afterSigs ?? {})]).flatMap((file) => {
    const b = beforeSigs?.[file] ?? {}, a = afterSigs?.[file] ?? {};
    return sorted([...Object.keys(b), ...Object.keys(a)]).filter((n) => n in b && n in a && b[n] !== a[n]).map((n) => ({ symbol: `${file}:${n}`, before: b[n], after: a[n] }));
  });
}

export function extractCommitContractSurface(repoDir, commitSha, files = null, { includeSignatures = false } = {}) {
  const { nodes } = scanCommitGraph(repoDir, commitSha, { files });
  const exports = Object.fromEntries([...nodes].map(([file, node]) => [file, node.exports]));
  const flatExports = sorted(Object.entries(exports).flatMap(([file, names]) => names.map((name) => `${file}:${name}`)));
  if (!includeSignatures) return { exports, flatExports, hash: sha256(exports) };
  const signatures = {};
  for (const [file, node] of nodes) {
    const entries = node.exports.map((name) => [name, node.declarations?.find((d) => d.exported && d.name === name)?.signature]).filter(([, s]) => s);
    if (entries.length) signatures[file] = Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)));
  }
  return { exports, flatExports, signatures, hash: sha256({ exports, signatures }) };
}

export function analyzeWorkGraphWidth(claims, contracts = []) {
  const active = claims.filter((c) => ['OPEN', 'ARMED', 'RACING', 'REPAIR', 'PROVEN'].includes(c.state));
  const wave = active.length ? active : claims, totalClaims = wave.length;
  const completed = new Set(claims.filter((c) => ['LANDED', 'MOOT'].includes(c.state)).map((c) => c.id));
  const dependents = new Map(wave.map((c) => [c.id, []])), remaining = new Map(), blocked = new Set();
  for (const claim of wave) {
    let count = 0;
    for (const pre of new Set(claim.after ?? [])) {
      if (dependents.has(pre)) { dependents.get(pre).push(claim.id); count++; }
      else if (!completed.has(pre)) blocked.add(claim.id);
    }
    remaining.set(claim.id, count);
  }
  const levels = [];
  for (let frontier = [...remaining.keys()].filter((id) => !remaining.get(id)); frontier.length;) {
    const level = frontier.filter((id) => !blocked.has(id)).sort();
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
  const criticalPathDepth = levels.length, frozen = contracts.filter((c) => c.frozen !== false);
  let covered = 0;
  const serialBottlenecks = [];
  for (const claim of wave) {
    const scope = claim.scope ?? [], owned = frozen.some((c) => scopesIntersect(c.owns, scope));
    if (owned || frozen.some((c) => claim.contracts?.includes(c.id))) covered++;
    if (dependents.get(claim.id).length >= 2 && !owned) serialBottlenecks.push({ claimId: claim.id, dependentsCount: dependents.get(claim.id).length, suggestedContractScope: scope });
  }
  return {
    hasCycle: remaining.size > 0, blockedIds, levels, totalClaims,
    maxParallelWidth: levels.reduce((m, l) => Math.max(m, l.length), 0), criticalPathDepth,
    parallelismRatio: criticalPathDepth > 0 ? Number(((totalClaims - blockedIds.length) / criticalPathDepth).toFixed(4)) : 1,
    readyNowIds: levels[0] ?? [], contractCoverageRatio: totalClaims ? Number((covered / totalClaims).toFixed(4)) : 0, serialBottlenecks,
  };
}

export function checkLayerViolations(graph, layerRules = {}) {
  const rules = (layerRules instanceof Map ? [...layerRules] : Object.entries(layerRules)).sort(([a], [b]) => b.length - a.length);
  const classify = (file) => {
    const rule = rules.find(([prefix]) => file === prefix || file.startsWith(prefix.replace(/\/$/, '') + '/'));
    return rule ? { layer: rule[1], dir: rule[0] !== file } : { layer: graph.nodes.get(file)?.layer ?? -1, dir: false };
  };
  const violations = [];
  let totalEdges = 0, coveredEdges = 0;
  const checkEdge = (from, to, extra = {}, fixHint = `Remove the import of ${to} from ${from} and inject the dependency from a higher layer.`) => {
    totalEdges++;
    const f = classify(from), t = classify(to);
    if (f.layer >= 0 && t.layer >= 0) {
      coveredEdges++;
      if (f.dir && t.dir ? t.layer > f.layer : t.layer > 0 && t.layer >= f.layer) {
        violations.push({ from, to, fromLayer: f.layer, toLayer: t.layer, ...extra, fixHint });
      }
    }
  };
  for (const [from, node] of graph.nodes) for (const to of node.imports) checkEdge(from, to);
  for (const e of graph.cargoWorkspace?.manifestEdges ?? []) {
    if (e.kind === 'normal') checkEdge(e.from, e.to, { kind: 'manifest-layer-violation' },
      `Remove workspace dependency ${e.toCrate} from ${e.from} and invert via a lower-layer trait/SPI crate.`);
  }
  const vacuous = rules.length === 0 && ![...graph.nodes.values()].some((n) => n.layer >= 0);
  const unlayeredFiles = rules.length ? [...graph.nodes.keys()].filter((f) => classifyPath(f) === 'src' && classify(f).layer < 0).sort() : [];
  return Object.defineProperty({ ok: violations.length === 0, violations, coveredEdges, totalEdges, vacuous }, 'unlayeredFiles', { value: unlayeredFiles });
}

function readDomainsDoc(repoDir, commitSha) {
  try {
    return JSON.parse(commitSha ? gitOut(repoDir, ['show', `${commitSha}:domains.json`]) : fs.readFileSync(path.join(repoDir, 'domains.json'), 'utf8'));
  } catch { return null; }
}

function stripScopeTail(raw) {
  let p = String(raw ?? '').replaceAll('\\', '/');
  if (p.startsWith('./')) p = p.slice(2);
  while (p.endsWith('/**') || p.endsWith('/*') || p.endsWith('/')) p = p.slice(0, Math.max(0, p.lastIndexOf('/')));
  return p;
}

const areaSpecificity = (pattern, file) => {
  const p = String(pattern ?? '').replaceAll('\\', '/');
  const norm = p.startsWith('./') ? p.slice(2) : p;
  return !scopeCovers(norm, file) ? -1 : norm === file ? 1e6 + norm.length : stripScopeTail(norm).length;
};

function mostSpecificDomain(domains, file) {
  let best = null, bestScore = -1;
  for (const d of domains) {
    const score = Math.max(-1, ...d.areas.map((a) => areaSpecificity(a, file)));
    if (score > bestScore) { best = d; bestScore = score; }
  }
  return best;
}

export function claimDomains(repoDir, claim) {
  const paths = asList(claim.writeScope?.length ? claim.writeScope : claim.scope);
  if (!paths.length) return [];
  const doc = readDomainsDoc(repoDir), adapters = asList(doc?.adapters);
  const product = (f) => !isTestFilePath(f) && !isTestFilePath(f + '/') && !/\.md$/i.test(f) && !adapters.some((a) => scopeCovers(a, f));
  const scope = paths.filter(product);
  if (!scope.length) return [];
  const declared = Object.entries(doc?.domains ?? {});
  if (declared.length >= 2) {
    const domains = declared.map(([name, d]) => ({ name, areas: [...asList(d?.home), ...asList(d?.owns)].filter(product) })).filter((d) => d.areas.length);
    const hit = new Set();
    for (const s of scope) {
      const clean = stripScopeTail(s);
      for (const d of domains) for (const a of d.areas) { const ca = stripScopeTail(a); if (ca && (scopeCovers(s, ca) || scopeCovers(s, `${ca}/_`))) hit.add(d.name); }
      const specific = mostSpecificDomain(domains, clean) ?? (clean ? mostSpecificDomain(domains, `${clean}/_`) : null);
      if (specific) hit.add(specific.name);
    }
    return [...hit].sort();
  }
  const manifests = new Set(['package.json', 'Cargo.toml', 'pyproject.toml', 'go.mod']), packages = [];
  const visit = (dir) => {
    for (const e of fs.readdirSync(path.join(repoDir, dir), { withFileTypes: true })) {
      if (e.isFile() && dir && manifests.has(e.name)) packages.push(dir);
      const child = path.posix.join(dir, e.name);
      if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules' && product(child) && scopesIntersect(scope, [child])) visit(child);
    }
  };
  return visit(''), sorted(packages);
}

export function analyzeDomainArchitecture(repoDir, { graph = null, commitSha = null, domainsConfig = null } = {}) {
  const doc = domainsConfig ?? readDomainsDoc(repoDir, commitSha);
  const g = graph ?? (commitSha ? scanCommitGraph(repoDir, commitSha) : scanModuleGraph(repoDir));
  const domains = Object.entries(doc?.domains ?? {}).filter(([, d]) => typeof d?.home === 'string').map(([name, d]) => ({
    name, areas: [d.home, ...asList(d.owns)], entries: asList(d.entry).flatMap((e) => [e, path.posix.join(d.home, e)]),
    allowDeps: Array.isArray(d.allowDeps) ? new Set(d.allowDeps.map(String)) : null,
  }));
  const adapters = asList(doc?.adapters), domainOf = (f) => mostSpecificDomain(domains, f);
  const deepImportEdges = [], forbiddenDepEdges = [];
  const checkEdge = (from, to, kind) => {
    const own = domainOf(from), target = domainOf(to);
    if (!target || target === own) return;
    if (kind === 'import' && !target.entries.some((e) => scopeCovers(e, to))) deepImportEdges.push({ from, to, domain: target.name });
    if (own?.allowDeps && !own.allowDeps.has(target.name)) forbiddenDepEdges.push({ from, to, fromDomain: own.name, toDomain: target.name, kind });
  };
  for (const [from, node] of g.nodes) if (!isTestFilePath(from)) for (const to of node.imports) checkEdge(from, to, 'import');
  const normalEdges = (g.cargoWorkspace?.manifestEdges ?? []).filter((e) => e.kind === 'normal');
  for (const e of normalEdges) checkEdge(e.from, e.to, 'manifest');
  const manifestCycles = normalEdges.length ? findManifestCycles(normalEdges) : [];
  const srcFiles = [...g.nodes.keys()].filter((f) => classifyPath(f) === 'src').sort(), filesByName = new Map();
  for (const f of srcFiles) { const n = path.posix.basename(f).replace(/\.[^.]+$/, ''); if (!HOMONYM_SKIP.has(n)) pushMap(filesByName, n, f); }
  const homonymGroups = [...filesByName.entries()].map(([name, files]) => ({ name, dirs: sorted(files.map((f) => path.posix.dirname(f))), files }))
    .filter((h) => h.dirs.length > 1).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const unownedFilePaths = doc ? srcFiles.filter((f) => !domainOf(f) && !adapters.some((a) => scopeCovers(a, f))) : [];
  return Object.defineProperties({
    configured: Boolean(doc), deepImports: deepImportEdges.length, deepImportEdges, unownedFiles: unownedFilePaths.length,
    homonyms: homonymGroups.length, unresolvedSpecifiers: (g.unresolvedSpecifiers ?? []).length,
    ...(domains.some((d) => d.allowDeps) || forbiddenDepEdges.length ? { forbiddenDeps: forbiddenDepEdges.length, forbiddenDepEdges } : {}),
    ...(manifestCycles.length ? { manifestCycles } : {}),
  }, { homonymGroups: { value: homonymGroups }, unownedFilePaths: { value: unownedFilePaths } });
}

function findManifestCycles(edges) {
  const nodes = new Map(), reverse = new Map();
  for (const e of edges) {
    (nodes.get(e.fromCrate) ?? nodes.set(e.fromCrate, { imports: [] }).get(e.fromCrate)).imports.push(e.toCrate);
    if (!nodes.has(e.toCrate)) nodes.set(e.toCrate, { imports: [] });
    pushMap(reverse, e.toCrate, e.fromCrate);
  }
  return findStronglyConnectedComponents({ nodes, reverse }).cycleComponents;
}

const retirePath = (target) => {
  const raw = String(target ?? ''), at = Math.max(raw.lastIndexOf(':'), raw.lastIndexOf('#'));
  const file = at > 0 ? raw.slice(0, at) : raw;
  return /[/.]/.test(file) ? file : null;
};

export function detectDispatchCollisions(claims, { graph = null, ignoreDefaultWildcard = false } = {}) {
  const files = graph ? [...graph.nodes.keys()] : [];
  const touch = claims.map((claim) => {
    const ws = asList(claim.writeScope), retire = asList(claim.retire).map(retirePath).filter(Boolean);
    const sc = ignoreDefaultWildcard ? asList(claim.scope).filter((s) => s !== '*') : asList(claim.scope);
    const set = new Set(ws.length ? ws : sc.length ? sc : retire);
    if (graph && (claim.subtract || asList(claim.retire).length || claim.allowContractUpdate)) {
      const seeds = [...sc, ...ws, ...retire];
      for (const file of files) if (seeds.some((seed) => scopeCovers(seed, file))) for (const caller of graph.reverse?.get(file) ?? []) set.add(caller);
    }
    return [...set].sort();
  });
  const collisions = [], clash = claims.map(() => new Set());
  for (let a = 0; a < claims.length; a++) {
    for (let b = a + 1; b < claims.length; b++) {
      const sharedPaths = touch[a].includes('*') || touch[b].includes('*') ? ['*']
        : sorted(touch[a].flatMap((x) => touch[b].filter((y) => scopesIntersect([x], [y])).map((y) => (scopeCovers(y, x) ? x : y))));
      if (!sharedPaths.length) continue;
      collisions.push({ claimA: claims[a].id, claimB: claims[b].id, sharedPaths });
      clash[a].add(b);
      clash[b].add(a);
    }
  }
  let best = 0;
  const grow = (i, picked) => {
    if (picked.length + claims.length - i <= best) return;
    if (i === claims.length) { best = picked.length; return; }
    if (!picked.some((p) => clash[i].has(p))) grow(i + 1, [...picked, i]);
    grow(i + 1, picked);
  };
  if (claims.length <= 20) grow(0, []);
  else best = claims.map((_, i) => i).sort((x, y) => clash[x].size - clash[y].size).reduce((p, i) => (p.some((q) => clash[i].has(q)) ? p : [...p, i]), []).length;
  return { collisions, conflictFreeMaxWidth: best };
}

/** Iterative 2-pass Kosaraju SCC (stack-safe at 20,000+ nodes). */
export function findStronglyConnectedComponents(graph) {
  const visited = new Set(), order = [];
  for (const start of sorted([...graph.nodes.keys()])) {
    if (visited.has(start)) continue;
    visited.add(start);
    for (const stack = [[start, 0]]; stack.length;) {
      const frame = stack.at(-1), neighbors = graph.nodes.get(frame[0])?.imports ?? [];
      if (frame[1] < neighbors.length) {
        const next = neighbors[frame[1]++];
        if (graph.nodes.has(next) && !visited.has(next)) { visited.add(next); stack.push([next, 0]); }
      } else { order.push(frame[0]); stack.pop(); }
    }
  }
  const assigned = new Set(), components = [], cycleComponents = [], sccSizeByNode = new Map(), compIdByNode = new Map();
  for (let i = order.length - 1; i >= 0; i--) {
    const root = order[i];
    if (assigned.has(root)) continue;
    const comp = [];
    assigned.add(root);
    for (const queue = [root]; queue.length;) {
      const curr = queue.pop();
      comp.push(curr);
      for (const prev of graph.reverse.get(curr) ?? []) if (graph.nodes.has(prev) && !assigned.has(prev)) { assigned.add(prev); queue.push(prev); }
    }
    comp.sort();
    const cid = components.length, isCyclic = comp.length > 1 || Boolean(graph.nodes.get(comp[0])?.imports.includes(comp[0]));
    components.push(comp);
    if (isCyclic) cycleComponents.push(comp);
    for (const node of comp) { compIdByNode.set(node, isCyclic ? cid : -1); sccSizeByNode.set(node, isCyclic ? comp.length : 0); }
  }
  const intraCycleEdges = [];
  for (const [from, node] of graph.nodes) {
    const cid = compIdByNode.get(from);
    if (cid >= 0) for (const to of node.imports) if (compIdByNode.get(to) === cid) intraCycleEdges.push({ from, to });
  }
  return { components, cycleComponents, sccSizeByNode, intraCycleEdges };
}

export function detectGitRenames(repoDir, baseSha, headSha) {
  const renames = new Map();
  if (!repoDir || !baseSha || !headSha || baseSha === headSha) return renames;
  try {
    const parts = gitOut(repoDir, ['diff', '--find-renames', '-M', '--diff-filter=R', '--name-status', '-z', baseSha, headSha]).split('\0').filter(Boolean);
    for (let i = 0; i + 2 < parts.length; i += 3) if (parts[i].startsWith('R')) renames.set(parts[i + 2], parts[i + 1]);
  } catch { /* non-git or unresolvable refs */ }
  return renames;
}

export function diffArchitectureRatchet(baseGraph, headGraph, { renames = new Map(), layerRules = {}, strict = false } = {}) {
  const baseScc = findStronglyConnectedComponents(baseGraph), headScc = findStronglyConnectedComponents(headGraph);
  const layerCheck = checkLayerViolations(headGraph, layerRules), mapToBase = (f) => renames.get(f) ?? f;
  const grownCycleModules = [...headScc.sccSizeByNode].flatMap(([file, headSize]) => {
    const baseFile = mapToBase(file), baseSize = baseScc.sccSizeByNode.get(baseFile) ?? 0;
    return headSize > 0 && headSize > baseSize ? [{ file, baseFile, baseCycleSize: baseSize, headCycleSize: headSize }] : [];
  });
  const baseCycleEdgeSet = new Set(baseScc.intraCycleEdges.map((e) => `${e.from}\0${e.to}`));
  const newCycleEdges = headScc.intraCycleEdges.filter((e) => !baseCycleEdgeSet.has(`${mapToBase(e.from)}\0${mapToBase(e.to)}`));
  const removedExports = [...headGraph.nodes].flatMap(([file, headNode]) => {
    const baseFile = mapToBase(file), baseNode = baseGraph.nodes.get(baseFile), headSet = new Set(headNode.exports);
    const missing = baseNode ? baseNode.exports.filter((name) => !headSet.has(name)) : [];
    return missing.length ? [{ file, baseFile, missing }] : [];
  });
  return {
    ok: layerCheck.ok && (!strict || !grownCycleModules.length),
    coveredEdges: layerCheck.coveredEdges, totalEdges: layerCheck.totalEdges, violations: layerCheck.violations,
    baseCycles: baseScc.cycleComponents.length, headCycles: headScc.cycleComponents.length,
    grownCycleModules, newCycleEdges, removedExports,
  };
}

export function evaluateArchitectureCohesion(repoDir, {
  baseSha = null, headSha = null, headGraph = null, baseGraph = null, layerRules = {}, strict = true, deltaOnly = false, writes = null,
} = {}) {
  if (Array.isArray(writes) && !writes.some((f) => isCodeFilePath(f) || f === 'domains.json' || f === 'Cargo.toml' || f.endsWith('/Cargo.toml') || JS_CONFIGS.includes(f))) {
    return { ok: true, findings: [], lv: null, domains: null, ratchet: null };
  }
  const hg = headGraph ?? (headSha ? scanCommitGraph(repoDir, headSha) : scanModuleGraph(repoDir)), hasLayers = Object.keys(layerRules ?? {}).length > 0;
  let bg = baseGraph, ratchet = null, baseDomains = null, baseLv = null;
  const renames = baseSha ? detectGitRenames(repoDir, baseSha, headSha ?? (() => { try { return gitOut(repoDir, ['rev-parse', 'HEAD']).trim(); } catch { return null; } })()) : new Map();
  const mapToBase = (f) => renames.get(f) ?? f;
  if (bg || baseSha) {
    try {
      bg = bg ?? scanCommitGraph(repoDir, baseSha);
      ratchet = diffArchitectureRatchet(bg, hg, { renames, layerRules, strict });
      baseLv = checkLayerViolations(bg, layerRules);
      baseDomains = analyzeDomainArchitecture(repoDir, { graph: bg, commitSha: baseSha });
    } catch { bg = null; }
  }
  const lv = checkLayerViolations(hg, layerRules), domains = analyzeDomainArchitecture(repoDir, { graph: hg, commitSha: headSha });
  const vacuous = Boolean(lv.vacuous || (hasLayers && lv.coveredEdges === 0 && lv.totalEdges > 0));
  const baseViolSet = deltaOnly && baseLv ? new Set(baseLv.violations.map((v) => `${v.from}\0${v.to}\0${v.kind ?? ''}`)) : null;
  const baseUnlayered = deltaOnly && baseLv ? new Set(baseLv.unlayeredFiles) : null;
  const baseForbidden = deltaOnly && baseDomains ? new Set((baseDomains.forbiddenDepEdges ?? []).map((e) => `${e.from}\0${e.to}\0${e.kind}`)) : null;
  const baseUnowned = deltaOnly && baseDomains?.configured ? new Set(baseDomains.unownedFilePaths) : null;
  const baseHomonymDirs = baseDomains ? new Map(baseDomains.homonymGroups.map((h) => [h.name, h.dirs])) : null;
  const baseCycles = deltaOnly && baseDomains ? new Set((baseDomains.manifestCycles ?? []).map((c) => c.join('\0'))) : null;
  let deepFindings = [];
  if (strict && domains.configured && baseDomains?.configured && domains.deepImports > baseDomains.deepImports) {
    const baseDeep = new Set(baseDomains.deepImportEdges.map((e) => `${e.from}\0${e.to}`));
    const added = domains.deepImportEdges.filter((e) => !baseDeep.has(`${mapToBase(e.from)}\0${mapToBase(e.to)}`));
    deepFindings = (added.length ? added : domains.deepImportEdges).map((e) => ({ from: e.from, to: e.to, kind: 'domain-deep-import-growth', fixHint: `Domain ${e.domain} deep imports grew (${baseDomains.deepImports} -> ${domains.deepImports}); import via domain entry.` }));
  }
  const findings = [
    ...(baseViolSet ? lv.violations.filter((v) => !baseViolSet.has(`${mapToBase(v.from)}\0${mapToBase(v.to)}\0${v.kind ?? ''}`)) : lv.violations),
    ...(strict && !deltaOnly && vacuous && hasLayers ? [{ from: '.', to: '.', kind: 'vacuous-layer-check', fixHint: 'Layer rules matched zero edges; check layer rules in .warp/config.json.' }] : []),
    ...(strict && hasLayers && !vacuous ? lv.unlayeredFiles.filter((f) => !baseUnlayered || !baseUnlayered.has(mapToBase(f))).map((f) => ({ from: f, to: '.', kind: 'unlayered-source', fixHint: `Source file ${f} matches no rule in layerRules; assign its module layer in .warp/config.json.` })) : []),
    ...deepFindings,
    ...(domains.forbiddenDepEdges ?? []).filter((e) => !baseForbidden || !baseForbidden.has(`${mapToBase(e.from)}\0${mapToBase(e.to)}\0${e.kind}`)).map((e) => ({ from: e.from, to: e.to, kind: 'domain-dep-violation', fixHint: `Domain ${e.fromDomain} may not depend on ${e.toDomain} (${e.kind} edge); update domains.json allowDeps or invert the dependency.` })),
    ...(strict && domains.configured ? domains.unownedFilePaths.filter((f) => !baseUnowned || !baseUnowned.has(mapToBase(f))).map((f) => ({ from: f, to: 'domains.json', kind: 'domain-unowned-file', fixHint: `Source file ${f} belongs to no domain or adapter in domains.json; place it inside its cohesive owning module home or declare its domain.` })) : []),
    ...(strict && baseHomonymDirs ? domains.homonymGroups.filter((h) => h.dirs.length > (baseHomonymDirs.get(h.name)?.length ?? 1)).map((h) => ({ from: h.files.find((f) => !bg?.nodes.has(mapToBase(f))) ?? h.files[0], to: h.dirs.join(', '), kind: 'homonym-growth', fixHint: `Scattered homonym module "${h.name}" spans ${h.dirs.length} directories (${h.dirs.join(', ')}); consolidate related functionality into one cohesive module home instead of scattering across directories.` })) : []),
    ...(domains.manifestCycles ?? []).filter((cycle) => !baseCycles || !baseCycles.has(cycle.join('\0'))).map((cycle) => ({ from: cycle[0], to: cycle.at(-1), kind: 'manifest-cycle', fixHint: `Workspace crate cycle detected in Cargo.toml: ${cycle.join(' -> ')} -> ${cycle[0]}.` })),
    ...(strict && ratchet ? ratchet.grownCycleModules.map((g) => ({ from: g.file, to: g.file, kind: 'cycle-growth', fixHint: `Cycle size for ${g.file} grew (${g.baseCycleSize} -> ${g.headCycleSize}); break the new cycle edge.` })) : []),
  ];
  return { ok: findings.length === 0, findings, lv, domains, ratchet };
}
