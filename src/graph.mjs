import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { classifyPath, cleanGitEnv, isCodeFilePath, isTestFilePath, LEX_KINDS, lexCode, listCommitTree, readBlobs, scopeCovers, scopesIntersect, sha256 } from './schema.mjs';

const jsExtensions = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.mts', '.cts'];
const extensions = new Set([...jsExtensions, '.py', '.go', '.rs', '.lean']);
const JS_CONFIGS = ['tsconfig.json', 'jsconfig.json'], isJsConfig = (f) => JS_CONFIGS.includes(path.posix.basename(f));
const SELF_LOOP_LAYERS = [['schema', 'store'], ['graph', 'intent', 'pack', 'debt'], ['probe', 'cluster', 'audit'], ['train', 'runners'], ['scheduler'], ['cli']];
const SELF_LOOP_MODULE_TO_LAYER = new Map(SELF_LOOP_LAYERS.flatMap((group, idx) => group.map((name) => [`src/${name}.mjs`, idx])));
const IDENTIFIER = /^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u;
const KEYWORDS = new Set('break case catch class const continue debugger default delete do else export extends false finally for function if import in instanceof let new null return super switch this throw true try typeof var void while with yield'.split(' '));
const BUILTINS = new Set('Array ArrayBuffer BigInt Boolean Buffer Date Error Function JSON Map Math Number Object Promise Proxy Reflect RegExp Set String Symbol TypeError URL WeakMap WeakSet console globalThis process require module exports undefined constructor prototype toString valueOf hasOwnProperty'.split(' '));
const RUST_KINDS = new Set(['fn', 'trait', 'struct', 'enum', 'type', 'const', 'static', 'mod']);
const RUST_CFG_ITEMS = new Set(['mod', 'use', 'fn', 'impl', 'extern', 'const', 'static', 'struct', 'enum', 'trait', 'type']);
const HOMONYM_SKIP = new Set(['index', 'mod', 'main', 'lib', 'cli', 'types']);
const FIXTURE_RE = /(?:^|\/)(?:fixtures|__fixtures__|testdata)\//i, GATE_SCANNER_RE = /(?:^|\/)(?:gates?|scanners?|linters?)(?:\/|[._-])/i;
const MOCK_WORDS = new Set(['mockall', 'mockito', 'wiremock', 'nock', 'sinon', 'MagicMock']);
const MOCK_SPECS = new Set(['mockall', 'mockito', 'wiremock', 'nock', 'sinon', 'unittest.mock']);

const sorted = (values) => [...new Set(values)].sort();
const pushMap = (map, key, value) => (map.get(key) ?? map.set(key, []).get(key)).push(value);
const asList = (value) => (Array.isArray(value) ? value : value ? [value] : []).map(String).filter(Boolean);
const literal = (token) => { const m = /^(?:r(#*)"([\s\S]*)"\1|(['"`])([\s\S]*)\3)$/.exec(token ?? ''); return m ? (m[2] ?? m[4]) : null; };
const relative = (root, file) => path.relative(root, path.resolve(root, file)).split(path.sep).join('/') || '.';
const gitOut = (repoDir, args, maxBuffer = 16 * 1024 * 1024) => execFileSync('git', args, { cwd: repoDir, env: cleanGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer });

function* walk(root, file, entry, regularOnly = false) {
  if (file === '..' || file.startsWith('../')) return;
  const absolute = path.join(root, file), stat = entry ?? fs.lstatSync(absolute, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) { if (!regularOnly || stat?.isFile()) yield file; return; }
  for (const child of fs.readdirSync(absolute, { withFileTypes: true })) {
    if (child.name !== '.git' && child.name !== 'node_modules' && child.name !== '.warp') yield* walk(root, path.posix.join(file, child.name), child, regularOnly);
  }
}

export function lex(source, ext) {
  const { toks, starts } = lexCode(String(source), ext || '.js', { splitOps: true, expandTemplates: true });
  return { tokens: toks, offsets: starts };
}
function skipBack(tokens, closeIdx, open, close) {
  let depth = 1, k = closeIdx - 1;
  while (k >= 0 && depth > 0) { depth += tokens[k] === close ? 1 : tokens[k] === open ? -1 : 0; k--; }
  return k;
}
function findClose(tokens, openIdx, open, close, end = tokens.length - 1) {
  for (let depth = 1, k = openIdx + 1; k <= end; k++) if (!(depth += tokens[k] === open ? 1 : tokens[k] === close ? -1 : 0)) return k;
  return end;
}
function splitQuoted(text, sep) {
  const out = [];
  for (let quote = null, depth = 0, start = 0, i = 0; i <= text.length; i++) {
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
  for (let quote = null, i = 0; i < line.length; i++) {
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
    else if (literal(tokens[s - 1]) !== null && tokens[s - 2] === 'extern') s -= 2;
    else break;
  }
  if (tokens[s - 1] === ')') { const p = skipBack(tokens, s - 1, '(', ')'); return { start: p >= 0 && tokens[p] === 'pub' ? p : s, exported: false }; }
  return tokens[s - 1] === 'pub' ? { start: s - 1, exported: true } : { start: s, exported: false };
}
function walkRustAttrs(tokens, start, onAttr) {
  let first = start;
  for (let k = start - 1; k >= 0 && tokens[k] === ']';) {
    const j = skipBack(tokens, k, '[', ']');
    if (j < 0 || tokens[j] !== '#') break;
    first = j; const res = onAttr?.(j, k); if (res !== undefined) return res; k = j - 1;
  }
  return onAttr ? null : first;
}
const isCfgTestAttr = (tokens, start) => Boolean(walkRustAttrs(tokens, start, (j, k) => {
  if (tokens[j + 2] !== 'cfg' || tokens[j + 3] !== '(') return undefined;
  const end = findClose(tokens, j + 3, '(', ')', k - 1);
  for (let m = j + 4; m < end; m++) if (tokens[m] === 'not' && tokens[m + 1] === '(') m = findClose(tokens, m + 1, '(', ')', end); else if (tokens[m] === 'test' && tokens[m - 1] !== '=') return true;
}));
const isRustTestAttr = (tokens, start) => Boolean(walkRustAttrs(tokens, start, (j, k) => {
  const end = tokens[k - 1] === ')' ? skipBack(tokens, k - 1, '(', ')') : k - 1;
  if (end < j + 2 || tokens[end] !== 'test') return undefined;
  for (let p = j + (tokens[j + 2] === ':' && tokens[j + 3] === ':' ? 4 : 2); p < end; p += 3) if (!IDENTIFIER.test(tokens[p]) || tokens[p + 1] !== ':' || tokens[p + 2] !== ':') return undefined;
  return true;
}));
const rustPathAttr = (tokens, start) => walkRustAttrs(tokens, start, (j) => (tokens[j + 2] === 'path' && tokens[j + 3] === '=' ? literal(tokens[j + 4]) : undefined));
function rustTestDropRanges(tokens, { includeTestFns = false } = {}) {
  const drop = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok !== '{' && (!RUST_CFG_ITEMS.has(tok) || ['.', ':', '#'].includes(tokens[i - 1]))) continue;
    if ((tok === 'const' && ['fn', 'unsafe', 'async', 'extern'].includes(tokens[i + 1])) || (tok === 'extern' && tokens[i + 1] !== 'crate' && tokens[i + 1] !== '{' && !(literal(tokens[i + 1]) !== null && tokens[i + 2] === '{'))) continue;
    const { start } = tok === '{' ? { start: i } : rustVisibilityStart(tokens, i);
    if (!isCfgTestAttr(tokens, start) && !(includeTestFns && isRustTestAttr(tokens, start))) continue;
    const attrStart = walkRustAttrs(tokens, start), semiOnly = tok === 'use' || tok === 'type' || tok === 'static' || tok === 'const' || (tok === 'extern' && tokens[i + 1] === 'crate');
    let end = tok === '{' ? findClose(tokens, i, '{', '}') : i;
    for (let pDepth = 0, bDepth = 0; tok !== '{' && end < tokens.length; end++) {
      const c = tokens[end];
      if (c === '(' || c === '[') pDepth++;
      else if ((c === ')' || c === ']') && pDepth > 0) pDepth--;
      else if (semiOnly) { if (c === '{') bDepth++; else if (c === '}' && bDepth > 0) bDepth--; else if (!pDepth && !bDepth && c === ';') break; }
      else if (!pDepth) { if (c === ';') break; if (c === '{') { const open = end, close = findClose(tokens, open, '{', '}'); end = close; if (tokens[open - 1] !== '<' && tokens[close + 1] !== '>') break; } }
    }
    drop.push([attrStart, Math.min(end, tokens.length - 1)]); i = end;
  }
  return drop;
}
function stripRustCfgTest(tokens) {
  const drop = rustTestDropRanges(tokens); if (!drop.length) return tokens;
  const out = []; let cur = 0;
  for (const [a, b] of drop) { if (cur < a) out.push(...tokens.slice(cur, a)); cur = b + 1; }
  if (cur < tokens.length) out.push(...tokens.slice(cur));
  return out;
}
function rustDeclEnd(tokens, start, kind) {
  const withBody = kind === 'trait' || kind === 'struct' || kind === 'enum';
  for (let i = start, depth = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!depth && tok === ';') return i;
    if (!depth && tok === '{') return withBody ? findClose(tokens, i, '{', '}') : Math.max(start, i - 1);
    if (['(', '[', '<'].includes(tok)) depth++; else if ([')', ']', '>'].includes(tok) && depth > 0) depth--;
  }
  return Math.min(start, tokens.length - 1);
}
const rustReadIdent = (tokens, idx) => tokens[idx] === 'r' && tokens[idx + 1] === '#' && IDENTIFIER.test(tokens[idx + 2] ?? '') ? { name: `r#${tokens[idx + 2]}`, next: idx + 3 } : IDENTIFIER.test(tokens[idx] ?? '') ? { name: tokens[idx], next: idx + 1 } : null;
function extractRustUseExportNames(tokens, i, end, prefix = []) {
  const out = [];
  for (let j = i; j <= end && tokens[j] !== ';';) {
    const segs = [...prefix];
    while (j <= end) {
      if (tokens[j] === '{') {
        const close = findClose(tokens, j, '{', '}', end);
        for (let k = j + 1, depth = 1, itemStart = j + 1; k <= close; k++) {
          depth += tokens[k] === '{' ? 1 : tokens[k] === '}' ? -1 : 0;
          if (!depth || (tokens[k] === ',' && depth === 1)) { if (itemStart < k) out.push(...extractRustUseExportNames(tokens, itemStart, k - 1, segs)); itemStart = k + 1; }
        }
        j = close + 1; break;
      }
      if (tokens[j] === '*') { out.push([...segs, '*'].join('::')); j++; break; }
      if (tokens[j] !== 'as') { const id = rustReadIdent(tokens, j); if (!id) break; segs.push(id.name); j = id.next; if (tokens[j] === ':' && tokens[j + 1] === ':') { j += 2; continue; } }
      if (tokens[j] === 'as') { const alias = rustReadIdent(tokens, j + 1); if (alias) { out.push(alias.name); j = alias.next; } else j++; }
      else { const leaf = segs.at(-1) === 'self' ? segs.at(-2) : segs.at(-1); if (leaf) out.push(leaf); }
      break;
    }
    if (tokens[j] === ',') j++; else break;
  }
  return out;
}
function parseRustImplTarget(tokens, i) {
  let j = tokens[i + 1] === '<' ? findClose(tokens, i + 1, '<', '>') + 1 : i + 1, target = null, depth = 0;
  const start = j, joinTarget = (end) => tokens.slice(start, end).filter((t) => t && t !== ':').join('::').replace(/(::)+/g, '::');
  for (; j < tokens.length; j++) {
    const tok = tokens[j];
    if (!depth && tok === 'for') return null;
    if (!depth && (tok === 'where' || tok === '{')) break;
    if (!depth && tok === '<' && target === null) target = joinTarget(j);
    if (['<', '(', '['].includes(tok)) depth++; else if (['>', ')', ']'].includes(tok) && depth > 0) depth--;
  }
  target ??= joinTarget(j);
  return target && /^[\w:]+$/.test(target) ? target.split('::').at(-1) : null;
}

function parseRustExports(tokens, lineAt, exposed, declarations, bindings) {
  for (let depth = 0, implTarget = null, implDepth = -1, i = 0; i < tokens.length; i++) {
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
      for (const name of extractRustUseExportNames(tokens, i + 1, end)) { exposed.set(name, { at: i, local: name }); declarations.push({ name, kind: 'export', line: lineAt[vis.start], signature, exported: true }); }
      i = end; continue;
    }
    const atImpl = implTarget && depth === implDepth && ['fn', 'const', 'type'].includes(tok);
    if ((!depth || atImpl) && RUST_KINDS.has(tok) && !(tok === 'const' && tokens[i + 1] === 'fn')) {
      const ident = rustReadIdent(tokens, i + 1);
      if (!ident) continue;
      const vis = rustVisibilityStart(tokens, i), exported = vis.exported && !isCfgTestAttr(tokens, vis.start);
      const kind = tok === 'fn' ? 'function' : tok === 'static' ? 'const' : tok, name = atImpl ? `${implTarget}::${ident.name}` : ident.name;
      const signature = tokens.slice(vis.start, Math.max(vis.start, rustDeclEnd(tokens, vis.start, kind)) + 1).join(' ');
      if (exported) exposed.set(name, { at: i + 1, local: name });
      declarations.push({ name, kind, line: lineAt[vis.start], signature, exported }); bindings.add(i + 1);
    }
  }
}

function scanRustDeps(rawTokens, file, files, imports, ownerCrate) {
  const t = isTestFilePath(file) ? rawTokens : stripRustCfgTest(rawTokens);
  const dir = path.posix.dirname(file), stem = path.posix.basename(file, '.rs');
  const isModRoot = ['lib', 'main', 'mod'].includes(stem), modDir = isModRoot ? dir : path.posix.join(dir, stem);
  const root = ownerCrate?.srcDir ?? (file.split('/').includes('src') ? file.slice(0, file.lastIndexOf('src/') + 3) : dir);
  const selfBase = isModRoot || [...files].some((f) => f.startsWith(modDir + '/')) ? modDir : dir;
  const first = (...choices) => { const hit = choices.find((c) => c && c !== file && files.has(c)); if (hit) imports.push(hit); return hit ?? null; };
  const pushMod = (cur, allowLib = false) => first(cur + '.rs', cur + '/mod.rs', allowLib ? cur + '/lib.rs' : null);
  const isModCtx = (ctx) => Boolean(ctx && !ctx.unresolved && (ctx.isCrateRoot || ctx.hit || [...files].some((f) => f.startsWith(ctx.dir + '/'))));
  const aliasMap = new Map(), useSpans = [], unraw = (s) => (s.startsWith('r#') ? s.slice(2) : s);
  const resolveRoot = (rawName, leading = false) => {
    if (!leading) {
      if (rawName === 'crate') return { dir: root, isCrateRoot: true, hit: null };
      if (rawName === 'self') return { dir: selfBase, isCrateRoot: selfBase === root && isModRoot, hit: null };
      if (rawName === 'super') return { dir: path.posix.dirname(modDir), isCrateRoot: false, hit: null };
      if (aliasMap.has(rawName)) return aliasMap.get(rawName);
    }
    const clean = unraw(rawName), target = ownerCrate ? (clean === ownerCrate.rustName ? ownerCrate : ownerCrate.depAliases.get(clean)) : null;
    return target ? { dir: target.srcDir, isCrateRoot: true, hit: target === ownerCrate ? null : target.entry } : null;
  };
  const stepSeg = (ctx, rawSeg) => {
    if (ctx.unresolved) return ctx;
    if (rawSeg === 'self') { const h = pushMod(ctx.dir, ctx.isCrateRoot); return { ...ctx, hit: h ?? ctx.hit }; }
    if (rawSeg === 'super') return { dir: path.posix.dirname(ctx.dir), isCrateRoot: false, hit: null };
    const nextDir = path.posix.join(ctx.dir, unraw(rawSeg));
    return { dir: nextDir, isCrateRoot: false, hit: pushMod(nextDir, false) };
  };
  const parseUse = (j, ctx) => {
    while (j < t.length) {
      let leading = false;
      if (!ctx && t[j] === ':' && t[j + 1] === ':') { leading = true; j += 2; }
      if (t[j] === '{') {
        const close = findClose(t, j, '{', '}');
        for (let k = j + 1; k < close;) { k = parseUse(k, ctx); if (t[k] === ',') k++; else if (k < close && t[k] !== '}') k++; }
        return close + 1;
      }
      if (t[j] === '*') { if (ctx && !ctx.unresolved) pushMod(ctx.dir, ctx.isCrateRoot); return j + 1; }
      const id = rustReadIdent(t, j);
      if (!id) return j;
      j = id.next;
      if (!ctx) { ctx = resolveRoot(id.name, leading) ?? { unresolved: true }; if (ctx.hit) first(ctx.hit); } else ctx = stepSeg(ctx, id.name);
      if (t[j] === ':' && t[j + 1] === ':') { j += 2; continue; }
      let local = id.name === 'self' ? null : id.name;
      if (t[j] === 'as') { const al = rustReadIdent(t, j + 1); local = al && al.name !== '_' ? al.name : null; j = al ? al.next : j + 2; }
      if (local && isModCtx(ctx)) aliasMap.set(local, ctx);
      return j;
    }
    return j;
  };
  for (let i = 0; i < t.length; i++) {
    const tok = t[i], j = i + 1;
    if (tok === 'include' && t[j] === '!' && ['(', '[', '{'].includes(t[j + 1])) { const inc = literal(t[j + 2]); if (inc) first(path.posix.join(dir, inc)); }
    else if (tok === 'extern' && t[j] === 'crate') {
      const cid = rustReadIdent(t, j + 1);
      if (!cid) continue;
      const orig = cid.name === 'self' ? ownerCrate : ownerCrate?.depAliases.get(unraw(cid.name));
      if (orig?.entry && orig !== ownerCrate) first(orig.entry);
      const al = t[cid.next] === 'as' ? rustReadIdent(t, cid.next + 1) : null;
      if (al && al.name !== '_' && orig) aliasMap.set(al.name, { dir: orig.srcDir, isCrateRoot: true, hit: orig === ownerCrate ? null : orig.entry });
    } else if (tok === 'mod') {
      const mid = rustReadIdent(t, j);
      if (!mid || t[mid.next] !== ';') continue;
      const custom = rustPathAttr(t, rustVisibilityStart(t, i).start), name = unraw(mid.name);
      if (custom) first(path.posix.join(modDir, custom), path.posix.join(dir, custom));
      else first(path.posix.join(modDir, name + '.rs'), path.posix.join(modDir, name, 'mod.rs'), path.posix.join(dir, name + '.rs'), path.posix.join(dir, name, 'mod.rs'));
    } else if (tok === 'use' && !['.', ':'].includes(t[i - 1])) {
      let end = j;
      while (end < t.length && t[end] !== ';') end++;
      parseUse(j, null); useSpans.push([i, end]); i = end;
    }
  }
  for (let k = 0, s = 0; k < t.length; k++) {
    while (s < useSpans.length && k > useSpans[s][1]) s++;
    if (s < useSpans.length && k >= useSpans[s][0]) { k = useSpans[s][1]; continue; }
    const leading = t[k] === ':' && t[k + 1] === ':' && t[k - 1] !== '>' && t[k - 1] !== ':' && Boolean(rustReadIdent(t, k + 2));
    let p = leading ? k + 2 : k;
    const firstId = rustReadIdent(t, p), secondId = firstId && t[firstId.next] === ':' && t[firstId.next + 1] === ':' ? rustReadIdent(t, firstId.next + 2) : null;
    if (!secondId) continue;
    const segs = [secondId.name];
    for (p = secondId.next; t[p] === ':' && t[p + 1] === ':';) { const nxt = rustReadIdent(t, p + 2); if (!nxt) break; segs.push(nxt.name); p = nxt.next; }
    let ctx = resolveRoot(firstId.name, leading);
    if (ctx) { if (ctx.hit) first(ctx.hit); for (const seg of segs) ctx = stepSeg(ctx, seg); }
    k = p - 1;
  }
}

function deriveLeanRoots(available) {
  const upper = new Set(['']), dirs = new Set();
  for (const f of available) {
    if (!f.endsWith('.lean')) continue;
    const parts = path.posix.dirname(f).split('/').filter((p) => p && p !== '.'), upIdx = parts.findIndex((p) => p[0] >= 'A' && p[0] <= 'Z');
    if (upIdx > 0) upper.add(parts.slice(0, upIdx).join('/'));
    for (let i = 1; i <= parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  return [...upper, ...[...dirs].filter((d) => !upper.has(d)).sort((a, b) => a.length - b.length || a.localeCompare(b))];
}

function foreign(t, file, ext, files, imports, goModule, cargoWorkspace = null, leanRoots = ['']) {
  if (ext === '.rs') { scanRustDeps(t, file, files, imports, cargoWorkspace ? cargoWorkspace.crateOfFile(file) : null); return; }
  const dir = path.posix.dirname(file), unLean = (s) => (s?.startsWith('«') && s.endsWith('»') ? s.slice(1, -1) : s);
  const isLeanSeg = (s) => Boolean(s) && IDENTIFIER.test(unLean(s));
  const first = (...choices) => { const hit = choices.find((c) => c && c !== file && files.has(c)); if (hit) imports.push(hit); };
  for (let i = 0; i < t.length; i++) {
    let j = i + 1;
    if (ext === '.py' && ['import', 'from'].includes(t[i])) {
      const from = t[i] === 'from';
      const pyHit = (b, up) => first(b + '.py', path.posix.join(b, '__init__.py'), ...(!up ? [path.posix.join('src', b + '.py'), path.posix.join('src', b, '__init__.py'), path.posix.join(dir, b + '.py'), path.posix.join(dir, b, '__init__.py')] : []));
      do {
        const start = j;
        while (t[j] === '.') j++;
        const up = j - start, parts = [];
        if (t[j] !== 'import') { parts.push(t[j++]); while (t[j] === '.') { j++; parts.push(t[j++]); } }
        const base = path.posix.join(up ? dir : '.', '../'.repeat(Math.max(0, up - 1)), parts.join('/'));
        pyHit(base, up);
        if (from && t[j] === 'import') {
          i = j++; if (t[j] === '(') j++;
          while (j < t.length && t[j] !== ')' && t[j] !== '*') {
            const sym = t[j++];
            if (!IDENTIFIER.test(sym ?? '')) break;
            pyHit(path.posix.join(base, sym), up);
            if (t[j] === 'as') j += 2;
            if (t[j] === ',') j++; else break;
          }
          break;
        }
        if (t[j] === 'as') j += 2;
      } while (t[j++] === ',');
    } else if (ext === '.go' && t[i] === 'import') {
      const group = t[j] === '('; if (group) j++;
      for (; j < t.length && t[j] !== ')';) {
        const s = literal(t[j++]);
        if (!s) continue;
        const pkg = goModule && s.startsWith(goModule + '/') ? s.slice(goModule.length + 1) : s;
        for (const f of files) if (f !== file && path.posix.dirname(f) === pkg && f.endsWith('.go') && !f.endsWith('_test.go')) imports.push(f);
        if (!group) break;
      }
    } else if (ext === '.lean' && t[i] === 'import' && t[i - 1] !== '.') {
      if (['public', 'all', 'meta'].includes(t[j]) && t[j + 1] !== '.') j++;
      if (isLeanSeg(t[j])) {
        const parts = [unLean(t[j++])];
        while (t[j] === '.' && isLeanSeg(t[j + 1])) { j++; parts.push(unLean(t[j++])); }
        const rel = parts.join('/') + '.lean';
        first(...leanRoots.map((r) => (r ? `${r}/${rel}` : rel))); i = j - 1;
      }
    }
  }
}

function declarationSignature(source, tokens, offsets, start, nameAt, kind) {
  let depth = 0, end = nameAt;
  for (let i = nameAt + 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (!depth) {
      if (token === ';' || token === ',' || token === '}' || (token === ':' && ['def', 'class'].includes(tokens[nameAt - 1]))) break;
      if ((token === '{' && (kind !== 'const' || tokens[i - 1] === '>')) || (kind === 'function' && tokens[i - 1] === ')' && token !== ':')) break;
      if (kind === 'const' && source.slice(offsets[i - 1] + tokens[i - 1].length, offsets[i]).includes('\n') && !['=', '>', '.'].includes(tokens[i - 1])) break;
    }
    if (['(', '[', '{'].includes(token)) depth++; else if ([')', ']', '}'].includes(token)) depth--;
    end = i;
  }
  return source.slice(offsets[start], offsets[end] + tokens[end].length).replace(/\s+/g, ' ').trim();
}

function computeFileMetrics(source, tokens, offsets, kinds, isRust = false) {
  const drop = isRust ? rustTestDropRanges(tokens, { includeTestFns: true }) : [], strip = (pred) => {
    let out = '', cur = 0;
    for (let i = 0, d = 0; i < tokens.length; i++) {
      if (d < drop.length && i === drop[d][0]) { const [, b] = drop[d++]; out += source.slice(cur, offsets[i]) + ' '; cur = offsets[b] + tokens[b].length; i = b; }
      else if (pred(kinds[i])) { out += source.slice(cur, offsets[i]) + ' '; cur = offsets[i] + tokens[i].length; }
    }
    return out + source.slice(cur);
  };
  const noRx = strip((k) => k === LEX_KINDS.R), noLit = strip((k) => k === LEX_KINDS.R || k === LEX_KINDS.S);
  let mock = false, vendorLeak = false;
  for (let i = 0, d = 0; i < tokens.length; i++) {
    while (d < drop.length && i > drop[d][1]) d++;
    const inTest = d < drop.length && i >= drop[d][0], tok = tokens[i], k = kinds[i];
    if (k === LEX_KINDS.W) {
      if (MOCK_WORDS.has(tok) || ((tok === 'jest' || tok === 'vi') && tokens[i + 1] === '.' && tokens[i + 2] === 'mock' && tokens[i + 3] === '(')
        || (tok === 'unittest' && tokens[i + 1] === '.' && tokens[i + 2] === 'mock')) mock = true;
    } else if (k === LEX_KINDS.S) {
      const val = literal(tok) ?? '';
      if (!inTest && /^(?:claude|codex|cursor|openai|anthropic|opencode)$/i.test(val)) vendorLeak = true;
      if (MOCK_SPECS.has(val) && (['from', 'import'].includes(tokens[i - 1]) || (tokens[i - 1] === '(' && ['import', 'require'].includes(tokens[i - 2])))) mock = true;
    }
  }
  return {
    lines: source.replace(/\n$/, '').split('\n').length, vendorLeak, mock,
    lintEscapes: (noLit.match(/#!\s*\[allow\(|#\[allow\(|@ts-ignore|@ts-expect-error|eslint-disable/g) ?? []).length,
    dynRegex: /\bnew\s+RegExp\s*\(|\bRegex::new\s*\(/.test(noLit), emptyCatch: /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(noRx),
    ambientIo: /\bstd::(?:\{[^{}]*\b)?(?:fs|net|process|env)\b|\bnode:(?:fs|net|child_process|http|https)\b/.test(noRx),
    globalMutable: /\bstatic\s+mut\b|\b(?:OnceLock|LazyLock)\s*<\s*(?:std::sync::|parking_lot::|tokio::sync::)?(?:Mutex|RwLock)\b|\blazy_static!\s*\{/.test(noLit),
    hardcodedTimeout: /\bDuration::from_(?:secs|millis)\s*\(\s*\d+|\bset(?:Timeout|Interval)\s*\([^,]+,\s*\d+/.test(noRx),
    silentTruncation: /\.truncate\s*\(\s*\d+\s*\)/.test(noLit), pollingLoop: /\b(?:while|loop)\b[\s\S]{0,120}\bsleep\s*\(|\bsetInterval\s*\(/.test(noRx),
    purePanic: /\.(?:unwrap|expect)\s*\(|\b(?:todo|unimplemented)!\s*\(/.test(noLit), prodUnwrap: /\.(?:unwrap|expect)\s*\(/.test(noLit),
  };
}
function parseModule(source, ext) {
  const { toks: tokens, starts: offsets, kinds } = lexCode(String(source), ext || '.js', { splitOps: true, expandTemplates: true });
  const specs = jsExtensions.includes(ext) ? [] : null, exposed = new Map();
  if (specs) javascript(tokens, (spec, aliases = []) => { if (spec) specs.push({ spec, aliases }); }, (at, name = tokens[at], local = name) => { if (name) exposed.set(name, { at, local }); });
  const lines = source.split(/\r?\n/), isRust = ext === '.rs', metrics = computeFileMetrics(String(source), tokens, offsets, kinds, isRust);
  const declaration = specs ? /^(?:function|class|const|let|var)$/ : /^(?:class|const|let|var|def|fn|func)$/;
  const declarations = [], referenceSites = new Map(), bindings = new Set(), lineAt = new Uint32Array(tokens.length);
  for (let line = 1, newline = source.indexOf('\n'), depth = 0, i = 0; i < tokens.length; i++) {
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
    if (!locals.has(name)) declarations.push({ name, kind: 'export', line: lineAt[at], signature: locals.has(local) ? `${locals.get(local).signature} as ${name}` : lines[lineAt[at] - 1].trim(), exported: true });
  }
  return { specs, tokens: specs ? null : tokens, exports: sorted(exposed.keys()), declarations, defaultName: exposed.get('default')?.local, references: sorted(referenceSites.keys()), referenceSites, metrics };
}
function isSelfLoopKernelTree(available) {
  let kernelCount = 0;
  for (const f of available) {
    if (/^src\/[^/]+\.mjs$/.test(f)) { if (!SELF_LOOP_MODULE_TO_LAYER.has(f)) return false; kernelCount++; }
    else if (f.startsWith('src/')) return false;
  }
  return kernelCount > 0;
}
const parseJsonc = (text) => JSON.parse(String(text).replace(/"(?:[^"\\]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\/|,(\s*[}\]])/g, (m, close) => close ?? (m[0] === '"' ? m : m.startsWith('//') ? '' : ' ')));

function loadJsAliases(available, readSource) {
  const raw = new Map();
  for (const f of available) if (isJsConfig(f)) try { raw.set(f, parseJsonc(readSource(f) || '{}')); } catch { /* ignore */ }
  if (!raw.size) return null;
  const atDir = (d, rel) => path.posix.normalize(d === '.' ? rel : path.posix.join(d, rel)) || '.';
  const resolveCfg = (file, seen = new Set()) => {
    if (!raw.has(file) || seen.has(file)) return null;
    seen.add(file);
    const doc = raw.get(file), dir = path.posix.dirname(file), opts = doc?.compilerOptions ?? {};
    const ext = typeof doc?.extends === 'string' && doc.extends.startsWith('.') ? atDir(dir, doc.extends) : null;
    const hit = ext ? [ext, ext + '.json', path.posix.join(ext, 'tsconfig.json')].find((c) => raw.has(c)) : null, parent = hit ? resolveCfg(hit, seen) : null;
    const baseUrl = typeof opts.baseUrl === 'string' ? atDir(dir, opts.baseUrl) : (parent?.baseUrl ?? null);
    const pathsBase = typeof opts.baseUrl === 'string' ? baseUrl : opts.paths ? (baseUrl ?? dir) : (parent?.pathsBase ?? baseUrl ?? dir);
    const ownPaths = Object.entries(opts.paths ?? {}).filter(([, targets]) => Array.isArray(targets));
    return { baseUrl, pathsBase, paths: ownPaths.length ? ownPaths : (parent?.paths ?? []) };
  };
  const byDir = new Map();
  for (const name of [...JS_CONFIGS].reverse()) for (const f of raw.keys()) if (path.posix.basename(f) === name) byDir.set(path.posix.dirname(f), resolveCfg(f));
  return (file) => { for (let d = path.posix.dirname(file); ; d = path.posix.dirname(d)) { if (byDir.has(d)) return byDir.get(d); if (d === '.' || d === '/') return null; } };
}
function aliasTargets(spec, aliases) {
  const root = aliases?.pathsBase ?? aliases?.baseUrl ?? '.', out = [];
  for (const [pattern, targets] of aliases?.paths ?? []) {
    const star = pattern.indexOf('*');
    const middle = star < 0 ? (spec === pattern ? '' : null) : spec.length >= pattern.length - 1 && spec.startsWith(pattern.slice(0, star)) && spec.endsWith(pattern.slice(star + 1)) ? spec.slice(star, spec.length - (pattern.length - star - 1)) : null;
    if (middle !== null) out.push(...targets.map((t) => path.posix.join(root, String(t).replace('*', middle))));
  }
  return out;
}
function resolveJsSpecifier(file, spec, available, aliases = null) {
  const clean = spec?.split(/[?#]/)[0];
  if (!clean) return null;
  const bases = clean.startsWith('.') ? [path.posix.join(path.posix.dirname(file), clean)] : [...aliasTargets(clean, aliases), ...(aliases?.baseUrl ? [path.posix.join(aliases.baseUrl, clean)] : [])];
  for (const base of bases) {
    const candidates = [base];
    if (/\.[cm]js$/.test(base)) candidates.push(base.slice(0, -2) + 'ts');
    else if (base.endsWith('.jsx')) candidates.push(base.slice(0, -3) + 'tsx');
    else if (base.endsWith('.js')) candidates.push(base.slice(0, -2) + 'ts', base.slice(0, -2) + 'tsx');
    for (const prefix of [base, base + '/index']) for (const suffix of [...jsExtensions, '.json']) candidates.push(prefix + suffix);
    const hit = candidates.find((c) => available.has(c)); if (hit) return hit;
  }
  return null;
}
function parseTomlValue(raw) {
  const s = raw.trim();
  if (!s) return null;
  if (/^(['"])[\s\S]*\1$/.test(s)) return s.slice(1, -1);
  if (s === 'true' || s === 'false') return s === 'true';
  if (s[0] === '[' && s.at(-1) === ']') return splitQuoted(s.slice(1, -1), ',').map(parseTomlValue).filter((v) => v !== null);
  if (s[0] === '{' && s.at(-1) === '}') return Object.fromEntries(splitQuoted(s.slice(1, -1), ',').map((p) => { const eq = p.indexOf('='); return eq > 0 ? [p.slice(0, eq).trim().replace(/^['"]|['"]$/g, ''), parseTomlValue(p.slice(eq + 1))] : null; }).filter(Boolean));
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
    const parts = splitQuoted(line.slice(0, eq).trim(), '.').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
    if (!parts.length) continue;
    let valStr = line.slice(eq + 1).trim();
    const balanced = (s) => (s.match(/\[/g)?.length ?? 0) <= (s.match(/\]/g)?.length ?? 0) && (s.match(/\{/g)?.length ?? 0) <= (s.match(/\}/g)?.length ?? 0);
    while (!balanced(valStr) && i + 1 < rawLines.length) valStr += ' ' + stripQuotedLineComment(rawLines[++i]).trim();
    const tbl = (sections[section] ??= {}), val = parseTomlValue(valStr);
    if (parts.length > 1) { const prev = tbl[parts[0]]; (tbl[parts[0]] = typeof prev === 'object' && prev && !Array.isArray(prev) ? prev : {})[parts.slice(1).join('.')] = val; } else tbl[parts[0]] = val;
  }
  return sections;
}
function collectManifestDeps(sections) {
  const out = [];
  for (const [section, table] of Object.entries(sections)) {
    const m = /^(?:target\..+?\.)?(dev-|build-)?dependencies(?:\.(.+))?$/.exec(section);
    if (!m) continue;
    const kind = m[1] === 'dev-' ? 'dev' : m[1] === 'build-' ? 'build' : 'normal';
    if (m[2]) out.push({ alias: m[2].trim().replace(/^['"]|['"]$/g, ''), spec: table, kind });
    else for (const [alias, spec] of Object.entries(table)) { if (spec && typeof spec === 'object') out.push({ alias, spec, kind }); else if (typeof spec === 'string') out.push({ alias, spec: { version: spec }, kind }); }
  }
  return out;
}

function loadCargoWorkspace(available, readSource) {
  const manifests = [...available].filter((f) => f === 'Cargo.toml' || f.endsWith('/Cargo.toml')).sort();
  if (!manifests.length) return null;
  const parsed = new Map();
  for (const m of manifests) try { parsed.set(m, parseCargoToml(readSource(m))); } catch { /* ignore */ }
  const root = parsed.get('Cargo.toml'), ws = root?.workspace, wsDeps = ws ? { ...ws.dependencies, ...root['workspace.dependencies'] } : {};
  const members = Array.isArray(ws?.members) ? ws.members.map(String) : null, excludes = Array.isArray(ws?.exclude) ? ws.exclude.map(String) : [];
  const matches = (p, d) => new RegExp('^' + p.replace(/^\.\//, '').replace(/\/$/, '').replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*') + '$').test(d);
  const atDir = (dir, rel) => path.posix.normalize(dir === '.' ? rel : path.posix.join(dir, rel)) || '.';
  const crates = new Map(), byDir = new Map(), rawDepsByCrate = new Map();
  for (const [manifest, sections] of parsed) {
    const pkg = sections.package;
    if (!pkg || typeof pkg.name !== 'string') continue;
    const dir = manifest === 'Cargo.toml' ? '.' : path.posix.dirname(manifest);
    if (members && dir !== '.' && (!members.some((p) => matches(p, dir)) || excludes.some((p) => matches(p, dir)))) continue;
    const lib = sections.lib ?? {}, libPath = atDir(dir, typeof lib.path === 'string' ? lib.path : 'src/lib.rs'), entry = available.has(libPath) ? libPath : null;
    const info = { name: pkg.name, rustName: (typeof lib.name === 'string' ? lib.name : pkg.name).replaceAll('-', '_'), dir, manifest, entry, srcDir: entry ? path.posix.dirname(entry) : atDir(dir, 'src'), depAliases: new Map() };
    crates.set(pkg.name, info); byDir.set(dir, info); rawDepsByCrate.set(info, collectManifestDeps(sections));
  }
  if (!crates.size) return null;
  const manifestEdges = [], seen = new Set();
  for (const [crate, rawDeps] of rawDepsByCrate) {
    for (const { alias, spec, kind } of rawDeps) {
      const wsSpec = spec?.workspace === true ? wsDeps[typeof spec.package === 'string' ? spec.package : alias] : null;
      const eff = wsSpec && typeof wsSpec === 'object' ? { ...wsSpec, ...spec } : spec, baseDir = wsSpec && typeof wsSpec === 'object' ? '.' : crate.dir;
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
  const cargoWorkspace = loadCargoWorkspace(available, readSource), useSelfLoopKernelLayers = isSelfLoopKernelTree(available);
  const jsAliasesFor = loadJsAliases(available, readSource), leanRoots = deriveLeanRoots(available);
  for (const file of sorted(selected)) {
    const ext = path.posix.extname(file);
    if (!available.has(file) || !extensions.has(ext)) continue;
    const blobSha = blobShaOf ? blobShaOf(file) : null, cached = blobSha && blobCache ? blobCache.get(`${ext}:${blobSha}`) : null;
    const parsed = cached ?? parseModule(readSource(file), ext);
    if (!cached && blobSha && blobCache) blobCache.set(`${ext}:${blobSha}`, parsed);
    const imports = [];
    if (parsed.specs) {
      const jsAliases = jsAliasesFor ? jsAliasesFor(file) : null;
      for (const { spec, aliases } of parsed.specs) {
        const hit = resolveJsSpecifier(file, spec, available, jsAliases);
        if (!hit) { if (spec?.startsWith('./') || spec?.startsWith('../') || aliasTargets(spec, jsAliases).length) unresolvedSpecifiers.push({ file, spec }); continue; }
        imports.push(hit);
        for (const { name, local } of aliases) importedAliases.push({ file, hit, name, local });
      }
    } else foreign(parsed.tokens, file, ext, available, imports, goModule, cargoWorkspace, leanRoots);
    const kernelLayer = useSelfLoopKernelLayers ? (SELF_LOOP_MODULE_TO_LAYER.get(file) ?? -1) : -1, inferred = file.match(/(?:^|\/)(?:layer[-_]?|l)(\d+)(?:[/_.-]|$)/i);
    const node = { imports: sorted(imports), exports: parsed.exports, declarations: parsed.declarations, references: parsed.references, referenceSites: new Map(parsed.referenceSites), defaultName: parsed.defaultName, blobSha, layer: inferred ? +inferred[1] : kernelLayer, metrics: parsed.metrics };
    nodes.set(file, node); if (!reverse.has(file)) reverse.set(file, []);
    for (const target of node.imports) pushMap(reverse, target, file);
  }
  for (const { file, hit, name, local } of importedAliases) {
    const original = name === 'default' ? nodes.get(hit)?.defaultName : name, sites = nodes.get(file).referenceSites;
    if (original && IDENTIFIER.test(original) && original !== local && sites.has(local)) sites.set(original, [...(sites.get(original) ?? []), ...sites.get(local)]);
  }
  return { nodes, reverse, unresolvedSpecifiers, ...(cargoWorkspace ? { cargoWorkspace } : {}) };
}

export function scanModuleGraph(repoDir, files) {
  const available = new Set(walk(repoDir, '.', undefined, true)), selected = files ? files.flatMap((f) => [...walk(repoDir, relative(repoDir, f))]) : [...available];
  return buildGraphFromReader({ available, selected, readSource: (file) => fs.readFileSync(path.join(repoDir, file), 'utf8') });
}
const defaultBlobParseCache = new Map();
export function scanCommitGraph(repoDir, commitSha, { files = null, blobCache = defaultBlobParseCache } = {}) {
  const blobByFile = new Map();
  for (const { mode, type, sha, file } of listCommitTree(repoDir, commitSha)) if (type === 'blob' && mode !== '120000' && !file.startsWith('.warp/') && !file.startsWith('node_modules/') && !file.includes('/node_modules/')) blobByFile.set(file, sha);
  const available = new Set(blobByFile.keys()), neededShas = new Set(), selected = files ? [...available].filter((file) => files.some((p) => scopeCovers(p, file))) : [...available];
  for (const f of available) if (f === 'Cargo.toml' || f.endsWith('/Cargo.toml') || isJsConfig(f)) neededShas.add(blobByFile.get(f));
  for (const file of selected) { const ext = path.posix.extname(file), sha = blobByFile.get(file); if ((file === 'go.mod' || extensions.has(ext)) && (file === 'go.mod' || !blobCache?.has(`${ext}:${sha}`))) neededShas.add(sha); }
  const contentsBySha = readBlobs(repoDir, neededShas);
  return buildGraphFromReader({ available, selected, blobShaOf: (f) => blobByFile.get(f), blobCache, readSource: (f) => contentsBySha.get(blobByFile.get(f)) ?? '' });
}
function seamLine({ symbol, direction, defFile, defLine, signature, sites }) {
  const consumers = sites.slice(0, 3).join(', ') + (sites.length > 3 ? ` +${sites.length - 3}` : ''), def = `${defFile}:L${defLine} ${symbol}`;
  const params = signature.match(/\([^\n]{0,70}\)/)?.[0] ?? (signature.includes('(') ? '(...)' : ''), line = direction === 'inbound' ? `IN  ${def} <- ${consumers}` : `OUT ${consumers} -> ${def}${params}`;
  return line.split(/\s+/).length < 40 ? line : line.split(/\s+/).slice(0, 38).join(' ') + '…';
}
export function compileSeamMap(graph, focalFiles = [], { maxSeams = 12 } = {}) {
  if (graph?.graph && !graph.nodes) ({ graph, focalFiles = [], maxSeams = 12 } = graph);
  const prefixes = focalFiles.filter(Boolean).map((f) => path.posix.normalize(f.replaceAll('\\', '/')));
  const focal = new Set([...graph.nodes.keys()].filter((f) => prefixes.some((p) => f.startsWith(p) || scopeCovers(p, f))));
  if (!focal.size || maxSeams <= 0) return { seams: [], lines: [] };
  const providers = new Map(), ranked = new Map();
  for (const [defFile, node] of graph.nodes) for (const { name: symbol, line: defLine, signature, exported } of node.declarations) if (exported && symbol.length >= 3 && !BUILTINS.has(symbol) && !KEYWORDS.has(symbol)) pushMap(providers, symbol, { symbol, defFile, defLine, signature });
  for (const [file, node] of graph.nodes) {
    const direction = focal.has(file) ? 'outbound' : 'inbound';
    for (const symbol of node.referenceSites?.keys() ?? node.references) {
      const matches = providers.get(symbol); if (!matches) continue;
      const direct = matches.filter((d) => node.imports.includes(d.defFile));
      for (const def of direct.length ? direct : matches) {
        if (def.defFile === file || (direction === 'inbound' && !focal.has(def.defFile))) continue;
        const uses = node.referenceSites?.get(symbol)?.filter((s) => !s.text?.startsWith('import ')) ?? [];
        const score = Number(uses.some((s) => s.call)) * 3 + Number(direct.length > 0) * 2 + Number(uses.length > 1), key = `${direction}:${def.defFile}:${symbol}`;
        const entry = ranked.get(key) ?? ranked.set(key, { score, seam: { ...def, direction, sites: [] } }).get(key);
        entry.score = Math.max(entry.score, score); entry.seam.sites.push(file);
      }
    }
  }
  const seams = [...ranked.values()].sort((a, b) => b.score - a.score || b.seam.sites.length - a.seam.sites.length || a.seam.symbol.localeCompare(b.seam.symbol)).slice(0, Math.max(0, maxSeams)).map((e) => e.seam);
  return { seams, lines: seams.map(seamLine) };
}
const exportedSignatures = (node) => new Map((node?.declarations ?? []).filter((d) => d.exported).map((d) => [d.name, d.signature]));
export function detectCrossChangeSeams(repoDir, baseSha, changeASha, changeBSha) {
  if (typeof repoDir === 'object' && repoDir !== null) ({ repoDir, baseSha, changeASha, changeBSha } = repoDir);
  const [base, a, b] = [baseSha, changeASha, changeBSha].map((sha) => scanCommitGraph(repoDir, sha).nodes), seams = [];
  const compare = (provider, consumer, direction) => {
    const changed = [...consumer].filter(([f, n]) => base.get(f)?.blobSha !== n.blobSha);
    for (const providerFile of sorted([...base.keys(), ...provider.keys()])) {
      const before = base.get(providerFile), after = provider.get(providerFile); if (before?.blobSha === after?.blobSha) continue;
      const oldEx = exportedSignatures(before), newEx = exportedSignatures(after);
      for (const symbol of sorted([...oldEx.keys(), ...newEx.keys()])) if (oldEx.get(symbol) !== newEx.get(symbol)) {
        for (const [consumerFile, node] of changed) if (consumerFile !== providerFile && (node.referenceSites.has(symbol) || (symbol === 'default' && node.imports.includes(providerFile)))) seams.push({ symbol, providerFile, consumerFile, direction });
      }
    }
  };
  compare(a, b, 'A->B'); compare(b, a, 'B->A');
  return { hasCrossSeam: seams.length > 0, seams };
}
export function diffSurfaceSignatures(beforeSigs, afterSigs) {
  return sorted([...Object.keys(beforeSigs ?? {}), ...Object.keys(afterSigs ?? {})]).flatMap((file) => {
    const b = beforeSigs?.[file] ?? {}, a = afterSigs?.[file] ?? {};
    return sorted([...Object.keys(b), ...Object.keys(a)]).filter((n) => n in b && n in a && b[n] !== a[n]).map((n) => ({ symbol: `${file}:${n}`, before: b[n], after: a[n] }));
  });
}
export function extractCommitContractSurface(repoDir, commitSha, files = null, { includeSignatures = false } = {}) {
  const { nodes } = scanCommitGraph(repoDir, commitSha, { files }), exports = Object.fromEntries([...nodes].map(([file, node]) => [file, node.exports]));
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
    for (const pre of new Set(claim.after ?? [])) { if (dependents.has(pre)) { dependents.get(pre).push(claim.id); count++; } else if (!completed.has(pre)) blocked.add(claim.id); }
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
        remaining.set(child, count); if (!count) next.push(child);
      }
    }
    frontier = next;
  }
  const blockedIds = sorted([...blocked, ...remaining.keys()]), criticalPathDepth = levels.length;
  const frozen = contracts.filter((c) => c.frozen !== false), serialBottlenecks = [];
  let covered = 0;
  for (const claim of wave) {
    const scope = claim.scope ?? [], owned = frozen.some((c) => scopesIntersect(c.owns, scope));
    if (owned || frozen.some((c) => claim.contracts?.includes(c.id))) covered++;
    if (dependents.get(claim.id).length >= 2 && !owned) serialBottlenecks.push({ claimId: claim.id, dependentsCount: dependents.get(claim.id).length, suggestedContractScope: scope });
  }
  return {
    hasCycle: remaining.size > 0, blockedIds, levels, totalClaims, maxParallelWidth: levels.reduce((m, l) => Math.max(m, l.length), 0), criticalPathDepth,
    parallelismRatio: criticalPathDepth > 0 ? Number(((totalClaims - blockedIds.length) / criticalPathDepth).toFixed(4)) : 1,
    readyNowIds: levels[0] ?? [], contractCoverageRatio: totalClaims ? Number((covered / totalClaims).toFixed(4)) : 0, serialBottlenecks,
  };
}
export function checkLayerViolations(graph, layerRules = {}) {
  const rules = layerRules instanceof Map ? [...layerRules] : Object.entries(layerRules ?? {});
  const classify = (file) => {
    let best = null, bestScore = -1;
    for (const entry of rules) { const score = areaSpecificity(entry[0], file); if (score > bestScore) { best = entry; bestScore = score; } }
    if (!best) return { layer: graph.nodes.get(file)?.layer ?? -1, dir: false };
    return typeof best[1] === 'object' && best[1] !== null ? { layer: best[1].layer, dir: Boolean(best[1].dir) } : { layer: best[1], dir: best[0] !== file };
  };
  const violations = []; let totalEdges = 0, coveredEdges = 0;
  const checkEdge = (from, to, extra = {}, fixHint = `Remove the import of ${to} from ${from} and inject the dependency from a higher layer.`) => {
    totalEdges++; const f = classify(from), t = classify(to);
    if (f.layer >= 0 && t.layer >= 0) { coveredEdges++; if (f.dir && t.dir ? t.layer > f.layer : t.layer > 0 && t.layer >= f.layer) violations.push({ from, to, fromLayer: f.layer, toLayer: t.layer, ...extra, fixHint }); }
  };
  for (const [from, node] of graph.nodes) for (const to of node.imports) checkEdge(from, to);
  for (const e of graph.cargoWorkspace?.manifestEdges ?? []) if (e.kind === 'normal') checkEdge(e.from, e.to, { kind: 'manifest-layer-violation' }, `Remove workspace dependency ${e.toCrate} from ${e.from} and invert via a lower-layer trait/SPI crate.`);
  const vacuous = rules.length === 0 && ![...graph.nodes.values()].some((n) => n.layer >= 0);
  const unlayeredFiles = rules.length ? [...graph.nodes.keys()].filter((f) => classifyPath(f) === 'src' && classify(f).layer < 0).sort() : [];
  return Object.defineProperty({ ok: violations.length === 0, violations, coveredEdges, totalEdges, vacuous }, 'unlayeredFiles', { value: unlayeredFiles });
}

function readDomainsDoc(repoDir, commitSha) { try { return JSON.parse(commitSha ? gitOut(repoDir, ['show', `${commitSha}:domains.json`]) : fs.readFileSync(path.join(repoDir, 'domains.json'), 'utf8')); } catch { return null; } }
function stripScopeTail(raw) {
  let p = String(raw ?? '').replaceAll('\\', '/'); if (p.startsWith('./')) p = p.slice(2);
  while (p.endsWith('/**') || p.endsWith('/*') || p.endsWith('/')) p = p.slice(0, Math.max(0, p.lastIndexOf('/')));
  return p;
}
const areaSpecificity = (pattern, file) => { const p = String(pattern ?? '').replaceAll('\\', '/'), norm = p.startsWith('./') ? p.slice(2) : p; return !scopeCovers(norm, file) ? -1 : norm === file ? 1e6 + norm.length : stripScopeTail(norm).length; };
function mostSpecificDomain(domains, file) {
  let best = null, bestScore = -1;
  for (const d of domains) { const score = Math.max(-1, ...d.areas.map((a) => areaSpecificity(a, file))); if (score > bestScore) { best = d; bestScore = score; } }
  return best;
}
function findManifestCycles(edges) {
  const nodes = new Map(), reverse = new Map();
  for (const e of edges) { (nodes.get(e.fromCrate) ?? nodes.set(e.fromCrate, { imports: [] }).get(e.fromCrate)).imports.push(e.toCrate); if (!nodes.has(e.toCrate)) nodes.set(e.toCrate, { imports: [] }); pushMap(reverse, e.toCrate, e.fromCrate); }
  return findStronglyConnectedComponents({ nodes, reverse }).cycleComponents;
}
const retirePath = (target) => { const raw = String(target ?? ''), at = Math.max(raw.lastIndexOf(':'), raw.lastIndexOf('#')), file = at > 0 ? raw.slice(0, at) : raw; return /[/.]/.test(file) ? file : null; };
function prodSubgraph(g) {
  const nodes = new Map(), reverse = new Map();
  for (const [f, n] of g.nodes) if (!isTestFilePath(f)) { const imports = n.imports.filter((to) => !isTestFilePath(to)); nodes.set(f, { imports }); if (!reverse.has(f)) reverse.set(f, []); for (const to of imports) pushMap(reverse, to, f); }
  return { nodes, reverse };
}
const mergeLayerRules = (layerRules, tierRules) => { const out = new Map(tierRules ?? []); for (const [k, v] of layerRules instanceof Map ? layerRules : Object.entries(layerRules ?? {})) out.set(k, v); return out; };

export function claimDomains(repoDir, claim) {
  const paths = asList(claim.writeScope?.length ? claim.writeScope : claim.scope); if (!paths.length) return [];
  const doc = readDomainsDoc(repoDir), adapters = asList(doc?.adapters);
  const product = (f) => !isTestFilePath(f) && !isTestFilePath(f + '/') && !/\.md$/i.test(f) && !adapters.some((a) => scopeCovers(a, f));
  const scope = paths.filter(product); if (!scope.length) return [];
  const declared = Object.entries(doc?.domains ?? {});
  if (declared.length >= 2) {
    const domains = declared.map(([name, d]) => ({ name, areas: [...asList(d?.home), ...asList(d?.owns)].filter(product) })).filter((d) => d.areas.length), hit = new Set();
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
  const doc = domainsConfig ?? readDomainsDoc(repoDir, commitSha), strictDoc = doc?.strict === true;
  const g = graph ?? (commitSha ? scanCommitGraph(repoDir, commitSha) : scanModuleGraph(repoDir));
  const metricsOf = (f) => {
    if (g.nodes.get(f)?.metrics) return g.nodes.get(f).metrics;
    let src = ''; try { src = commitSha ? gitOut(repoDir, ['show', `${commitSha}:${f}`]) : fs.readFileSync(path.join(repoDir, f), 'utf8'); } catch {}
    const ext = path.posix.extname(f) || '.js', { toks, starts, kinds } = lexCode(src, ext, { splitOps: true, expandTemplates: true });
    return computeFileMetrics(src, toks, starts, kinds, ext === '.rs');
  };
  const policy = {
    strict: strictDoc, strictEntries: typeof doc?.strictEntries === 'boolean' ? doc.strictEntries : strictDoc,
    noCycles: typeof doc?.noCycles === 'boolean' ? doc.noCycles : strictDoc,
    maxHomonyms: Number.isInteger(doc?.maxHomonyms) ? doc.maxHomonyms : null, maxFanOut: Number.isInteger(doc?.maxFanOut) ? doc.maxFanOut : null,
    maxFileLines: Number.isInteger(doc?.maxFileLines) ? doc.maxFileLines : null, allowUnusedDeps: doc?.allowUnusedDeps === true, zeroMock: doc?.zeroMock === true,
  };
  const domains = Object.entries(doc?.domains ?? {}).filter(([, d]) => typeof d?.home === 'string').map(([name, d]) => ({
    name, home: d.home, areas: [d.home, ...asList(d.owns)], entries: asList(d.entry).flatMap((e) => [e, path.posix.join(d.home, e)]),
    entryCount: new Set(asList(d.entry)).size, pure: d.pure === true, harnessAdapter: d.harnessAdapter === true,
    allowDeps: Array.isArray(d.allowDeps) ? new Set(d.allowDeps.map(String)) : strictDoc ? new Set() : null,
    maxFanOut: Number.isInteger(d.maxFanOut) ? d.maxFanOut : policy.maxFanOut,
    maxFileLines: d.maxFileLines === null ? null : Number.isInteger(d.maxFileLines) ? d.maxFileLines : policy.maxFileLines,
    tier: typeof d.tier === 'number' && Number.isFinite(d.tier) ? d.tier : null, deps: new Set(), firstEdge: new Map(),
  }));
  const adapters = asList(doc?.adapters), domainOf = (f) => mostSpecificDomain(domains, f);
  const tierRules = new Map(), tiers = domains.filter((d) => d.tier !== null).map((d) => d.tier);
  for (const d of domains) if (d.tier !== null) for (const a of d.areas) tierRules.set(a, { layer: d.tier, dir: true });
  if (tiers.length) { const top = Math.max(...tiers) + 1; for (const a of adapters) if (!tierRules.has(a)) tierRules.set(a, { layer: top, dir: true }); }
  const deepImportEdges = [], forbiddenDepEdges = [];
  const checkEdge = (from, to, kind) => {
    const own = domainOf(from), target = domainOf(to);
    if (!target || target === own) return;
    if (own) { own.deps.add(target.name); if (!own.firstEdge.has(target.name)) own.firstEdge.set(target.name, { from, to }); }
    if (kind === 'import' && !target.entries.some((e) => scopeCovers(e, to))) deepImportEdges.push({ from, to, domain: target.name });
    if (own?.allowDeps && !own.allowDeps.has(target.name)) forbiddenDepEdges.push({ from, to, fromDomain: own.name, toDomain: target.name, kind });
  };
  for (const [from, node] of g.nodes) if (!isTestFilePath(from)) for (const to of node.imports) checkEdge(from, to, 'import');
  const normalEdges = (g.cargoWorkspace?.manifestEdges ?? []).filter((e) => e.kind === 'normal');
  for (const e of normalEdges) checkEdge(e.from, e.to, 'manifest');
  const inDir = (f, dir) => (dir === '.' ? !g.cargoWorkspace || g.cargoWorkspace.crateOfFile(f)?.dir === '.' : f.startsWith(dir + '/'));
  const unusedManifestDeps = normalEdges.flatMap((e) => {
    const fromDir = path.posix.dirname(e.from), toDir = path.posix.dirname(e.to);
    const used = [...g.nodes].some(([f, n]) => !isTestFilePath(f) && inDir(f, fromDir) && n.imports.some((to) => !isTestFilePath(to) && inDir(to, toDir)));
    return used ? [] : [{ from: e.from, to: e.to, fromCrate: e.fromCrate, toCrate: e.toCrate }];
  });
  const manifestCycles = normalEdges.length ? findManifestCycles(normalEdges) : [];
  const srcFiles = [...g.nodes.keys()].filter((f) => classifyPath(f) === 'src').sort(), filesByName = new Map();
  const oversizedFiles = [], ambientIoInPureDomains = [];
  for (const f of srcFiles) {
    if (!FIXTURE_RE.test(f)) { const n = path.posix.basename(f).replace(/\.[^.]+$/, ''); if (!HOMONYM_SKIP.has(n)) pushMap(filesByName, n, f); }
    const dom = domainOf(f), m = metricsOf(f);
    if (dom?.maxFileLines && m.lines > dom.maxFileLines) oversizedFiles.push({ file: f, domain: dom.name, lines: m.lines, maxFileLines: dom.maxFileLines });
    if (dom?.pure && m.ambientIo) ambientIoInPureDomains.push(f);
  }
  const mockArtifacts = [...g.nodes.keys()].sort().filter((f) => {
    const cls = classifyPath(f);
    return (cls === 'src' || (policy.zeroMock && cls === 'test')) && !GATE_SCANNER_RE.test(f) && metricsOf(f).mock;
  });
  const homonymGroups = [...filesByName.entries()].map(([name, files]) => ({ name, dirs: sorted(files.map((f) => path.posix.dirname(f))), files }))
    .filter((h) => h.dirs.length > 1).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const unownedFilePaths = doc ? srcFiles.filter((f) => !domainOf(f) && !adapters.some((a) => scopeCovers(a, f))) : [];
  return Object.defineProperties({
    configured: Boolean(doc), deepImports: deepImportEdges.length, deepImportEdges, unownedFiles: unownedFilePaths.length,
    homonyms: homonymGroups.length, unresolvedSpecifiers: (g.unresolvedSpecifiers ?? []).length,
    ...(domains.some((d) => d.allowDeps) || forbiddenDepEdges.length ? { forbiddenDeps: forbiddenDepEdges.length, forbiddenDepEdges } : {}),
    ...(manifestCycles.length ? { manifestCycles } : {}),
    ...(unusedManifestDeps.length ? { unusedDeps: unusedManifestDeps.length, unusedManifestDeps } : {}),
    ...(oversizedFiles.length ? { oversizedFiles } : {}),
  }, {
    homonymGroups: { value: homonymGroups }, unownedFilePaths: { value: unownedFilePaths }, policy: { value: policy },
    tierRules: { value: tierRules }, domainDetails: { value: domains }, fanOutByDomain: { value: new Map(domains.map((d) => [d.name, d.deps.size])) },
    unusedManifestDepEdges: { value: unusedManifestDeps }, ambientIoInPureDomains: { value: ambientIoInPureDomains },
    mockArtifacts: { value: mockArtifacts }, metricsOf: { value: metricsOf }, adapters: { value: adapters }, rawDoc: { value: doc },
    ...(!unusedManifestDeps.length ? { unusedDeps: { value: 0 }, unusedManifestDeps: { value: unusedManifestDeps } } : {}),
    ...(!oversizedFiles.length ? { oversizedFiles: { value: oversizedFiles } } : {}),
  });
}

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
      collisions.push({ claimA: claims[a].id, claimB: claims[b].id, sharedPaths }); clash[a].add(b); clash[b].add(a);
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
    components.push(comp); if (isCyclic) cycleComponents.push(comp);
    for (const node of comp) { compIdByNode.set(node, isCyclic ? cid : -1); sccSizeByNode.set(node, isCyclic ? comp.length : 0); }
  }
  const intraCycleEdges = [];
  for (const [from, node] of graph.nodes) { const cid = compIdByNode.get(from); if (cid >= 0) for (const to of node.imports) if (compIdByNode.get(to) === cid) intraCycleEdges.push({ from, to }); }
  return { components, cycleComponents, sccSizeByNode, intraCycleEdges, compIdByNode };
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
  const baseEdgeCounts = new Map(), headEdgesByComp = new Map(), shrunkComps = new Set();
  for (const e of baseScc.intraCycleEdges) baseEdgeCounts.set(baseScc.compIdByNode.get(e.from), (baseEdgeCounts.get(baseScc.compIdByNode.get(e.from)) ?? 0) + 1);
  for (const e of headScc.intraCycleEdges) pushMap(headEdgesByComp, headScc.compIdByNode.get(e.from), e);
  for (const [cid, edges] of headEdgesByComp) {
    const comp = headScc.components[cid], baseCids = new Set(comp.map((u) => baseScc.compIdByNode.get(mapToBase(u)))), [bCid] = baseCids;
    if (baseCids.size === 1 && bCid >= 0 && comp.length < baseScc.components[bCid].length && edges.length < (baseEdgeCounts.get(bCid) ?? 0)) shrunkComps.add(cid);
  }
  const baseCycleEdgeSet = new Set(baseScc.intraCycleEdges.map((e) => `${e.from}\0${e.to}`));
  const newCycleEdges = headScc.intraCycleEdges.filter((e) => !baseCycleEdgeSet.has(`${mapToBase(e.from)}\0${mapToBase(e.to)}`));
  const blockingCycleEdges = newCycleEdges.filter((e) => !shrunkComps.has(headScc.compIdByNode.get(e.from)));
  const removedExports = [...headGraph.nodes].flatMap(([file, headNode]) => {
    const baseFile = mapToBase(file), baseNode = baseGraph.nodes.get(baseFile), headSet = new Set(headNode.exports);
    const missing = baseNode ? baseNode.exports.filter((name) => !headSet.has(name)) : [];
    return missing.length ? [{ file, baseFile, missing }] : [];
  });
  return Object.defineProperty({
    ok: layerCheck.ok && (!strict || (!grownCycleModules.length && !blockingCycleEdges.length)),
    coveredEdges: layerCheck.coveredEdges, totalEdges: layerCheck.totalEdges, violations: layerCheck.violations,
    baseCycles: baseScc.cycleComponents.length, headCycles: headScc.cycleComponents.length, grownCycleModules, newCycleEdges, removedExports,
  }, 'blockingCycleEdges', { value: blockingCycleEdges });
}

export function evaluateArchitectureCohesion(repoDir, {
  baseSha = null, headSha = null, headGraph = null, baseGraph = null, layerRules = {}, strict = true, deltaOnly = false, writes = null,
} = {}) {
  if (Array.isArray(writes) && !writes.some((f) => isCodeFilePath(f) || f === 'domains.json' || f === 'Cargo.toml' || f.endsWith('/Cargo.toml') || isJsConfig(f))) {
    return { ok: true, findings: [], lv: null, domains: null, ratchet: null };
  }
  const hg = headGraph ?? (headSha ? scanCommitGraph(repoDir, headSha) : scanModuleGraph(repoDir));
  const domains = analyzeDomainArchitecture(repoDir, { graph: hg, commitSha: headSha });
  const effLayers = mergeLayerRules(layerRules, domains.tierRules), hasLayers = effLayers.size > 0;
  let bg = baseGraph, ratchet = null, baseDomains = null, baseLv = null;
  const renames = baseSha ? detectGitRenames(repoDir, baseSha, headSha ?? (() => { try { return gitOut(repoDir, ['rev-parse', 'HEAD']).trim(); } catch { return null; } })()) : new Map();
  const mapToBase = (f) => renames.get(f) ?? f;
  if (bg || baseSha) {
    try {
      bg = bg ?? scanCommitGraph(repoDir, baseSha);
      baseDomains = analyzeDomainArchitecture(repoDir, { graph: bg, commitSha: baseSha });
      ratchet = diffArchitectureRatchet(bg, hg, { renames, layerRules: effLayers, strict });
      baseLv = checkLayerViolations(bg, mergeLayerRules(layerRules, baseDomains.tierRules));
    } catch { bg = null; }
  }
  const lv = checkLayerViolations(hg, effLayers), vacuous = Boolean(lv.vacuous || (hasLayers && lv.coveredEdges === 0 && lv.totalEdges > 0));
  const baseViolSet = deltaOnly && baseLv ? new Set(baseLv.violations.map((v) => `${v.from}\0${v.to}\0${v.kind ?? ''}`)) : null;
  const baseUnlayered = deltaOnly && baseLv ? new Set(baseLv.unlayeredFiles) : null;
  const baseForbidden = deltaOnly && baseDomains ? new Set((baseDomains.forbiddenDepEdges ?? []).map((e) => `${e.from}\0${e.to}\0${e.kind}`)) : null;
  const baseUnowned = deltaOnly && baseDomains?.configured ? new Set(baseDomains.unownedFilePaths) : null;
  const baseHomonymDirs = baseDomains ? new Map(baseDomains.homonymGroups.map((h) => [h.name, h.dirs])) : null;
  const baseCycles = deltaOnly && baseDomains ? new Set((baseDomains.manifestCycles ?? []).map((c) => c.join('\0'))) : null;
  let deepFindings = [];
  if (strict && domains.configured) {
    if (!deltaOnly && domains.policy.strictEntries) deepFindings = domains.deepImportEdges.map((e) => ({ from: e.from, to: e.to, kind: 'domain-deep-import', fixHint: `Domain ${e.domain} deep import ${e.from} -> ${e.to} bypasses declared entry.` }));
    else if (baseDomains?.configured) {
      const baseDeep = new Set(baseDomains.deepImportEdges.map((e) => `${e.from}\0${e.to}`));
      const added = domains.deepImportEdges.filter((e) => !baseDeep.has(`${mapToBase(e.from)}\0${mapToBase(e.to)}`));
      if (added.length) deepFindings = added.map((e) => ({ from: e.from, to: e.to, kind: 'domain-deep-import-growth', fixHint: `New deep import into domain ${e.domain} (${e.from} -> ${e.to}); import via domain entry.` }));
    }
  }
  const isGrownHomonym = (h) => { const b = new Set(baseHomonymDirs?.get(h.name) ?? []); return h.dirs.length > b.size || h.dirs.some((d) => !b.has(d)); };
  const homonymHits = !strict ? []
    : !deltaOnly && domains.policy.maxHomonyms !== null && domains.homonyms > domains.policy.maxHomonyms
      ? [...domains.homonymGroups].sort((a, b) => Number(isGrownHomonym(b)) - Number(isGrownHomonym(a))).slice(0, domains.homonyms - domains.policy.maxHomonyms)
      : baseHomonymDirs ? domains.homonymGroups.filter(isGrownHomonym) : [];
  const fanOutHits = !strict || !domains.configured ? [] : domains.domainDetails.filter((d) =>
    Number.isInteger(d.maxFanOut) && d.deps.size > (deltaOnly ? Math.max(d.maxFanOut, baseDomains?.fanOutByDomain?.get(d.name) ?? 0) : d.maxFanOut));
  const baseUnused = deltaOnly && baseDomains?.configured ? new Set(baseDomains.unusedManifestDepEdges.map((u) => `${u.from}|${u.to}`)) : null;
  const baseOversized = deltaOnly && baseDomains?.configured ? new Map(baseDomains.oversizedFiles.map((o) => [o.file, o.lines])) : null;
  const basePureIo = deltaOnly && baseDomains?.configured ? new Set(baseDomains.ambientIoInPureDomains) : null;
  const baseMocks = deltaOnly && baseDomains?.policy?.zeroMock ? new Set(baseDomains.mockArtifacts) : null;
  const unusedHits = !strict || !domains.configured || domains.policy.allowUnusedDeps ? [] : !deltaOnly ? domains.unusedManifestDepEdges : baseUnused ? domains.unusedManifestDepEdges.filter((u) => !baseUnused.has(`${mapToBase(u.from)}|${mapToBase(u.to)}`)) : [];
  const oversizedHits = !strict || !domains.configured ? [] : !deltaOnly ? domains.oversizedFiles : baseOversized ? domains.oversizedFiles.filter((o) => { const b = baseOversized.get(mapToBase(o.file)); return b === undefined || o.lines > b; }) : [];
  const pureIoHits = !strict || !domains.configured ? [] : !deltaOnly ? domains.ambientIoInPureDomains : basePureIo ? domains.ambientIoInPureDomains.filter((f) => !basePureIo.has(mapToBase(f))) : [];
  const mockHits = !strict || !domains.policy.zeroMock ? [] : !deltaOnly ? domains.mockArtifacts : baseMocks ? domains.mockArtifacts.filter((f) => !baseMocks.has(mapToBase(f))) : [];
  const prodCycles = strict && !deltaOnly && domains.policy.noCycles ? findStronglyConnectedComponents(prodSubgraph(hg)).cycleComponents : [];
  const grownNodeSet = new Set((ratchet?.grownCycleModules ?? []).map((g) => g.file));
  const extraCycleEdges = (ratchet?.blockingCycleEdges ?? []).filter((e) => !grownNodeSet.has(e.from) || !grownNodeSet.has(e.to));
  const findings = [
    ...(baseViolSet ? lv.violations.filter((v) => !baseViolSet.has(`${mapToBase(v.from)}\0${mapToBase(v.to)}\0${v.kind ?? ''}`)) : lv.violations),
    ...(strict && !deltaOnly && vacuous && hasLayers ? [{ from: '.', to: '.', kind: 'vacuous-layer-check', fixHint: 'Layer rules matched zero edges; check layer rules in .warp/config.json or domains.json.' }] : []),
    ...(strict && hasLayers && !vacuous ? lv.unlayeredFiles.filter((f) => !baseUnlayered || !baseUnlayered.has(mapToBase(f))).map((f) => ({ from: f, to: '.', kind: 'unlayered-source', fixHint: `Source file ${f} matches no rule in layerRules or domains.json tiers.` })) : []),
    ...deepFindings,
    ...(domains.forbiddenDepEdges ?? []).filter((e) => !baseForbidden || !baseForbidden.has(`${mapToBase(e.from)}\0${mapToBase(e.to)}\0${e.kind}`)).map((e) => ({ from: e.from, to: e.to, kind: 'domain-dep-violation', fixHint: `Domain ${e.fromDomain} may not depend on ${e.toDomain} (${e.kind} edge); update domains.json allowDeps or invert the dependency.` })),
    ...fanOutHits.map((d) => ({ from: [...d.firstEdge.values()][0]?.from ?? d.home, to: [...d.deps].sort().join(', '), kind: 'domain-fanout-exceeded', fixHint: `Domain ${d.name} imports ${d.deps.size} external domains (${[...d.deps].sort().join(', ')}), exceeding maxFanOut ${d.maxFanOut}.` })),
    ...(strict && domains.configured ? domains.unownedFilePaths.filter((f) => !baseUnowned || !baseUnowned.has(mapToBase(f))).map((f) => ({ from: f, to: 'domains.json', kind: 'domain-unowned-file', fixHint: `Source file ${f} belongs to no domain or adapter in domains.json; place it inside its cohesive owning module home or declare its domain.` })) : []),
    ...homonymHits.map((h) => ({ from: h.files.find((f) => !bg?.nodes.has(mapToBase(f))) ?? h.files[0], to: h.dirs.join(', '), kind: 'homonym-growth', fixHint: `Scattered homonym module "${h.name}" spans ${h.dirs.length} directories (${h.dirs.join(', ')}); consolidate related functionality into one cohesive module home.` })),
    ...unusedHits.map((u) => ({ from: u.from, to: u.to, kind: 'unused-manifest-dep', fixHint: `Cargo manifest ${u.from} declares normal dependency ${u.toCrate} with 0 production imports; remove unused dependency.` })),
    ...oversizedHits.map((o) => ({ from: o.file, to: 'domains.json', kind: 'domain-file-too-large', fixHint: `Production file ${o.file} (${o.lines}L) exceeds domain ${o.domain} maxFileLines (${o.maxFileLines}L); split into cohesive submodules.` })),
    ...pureIoHits.map((f) => ({ from: f, to: 'domains.json', kind: 'pure-domain-io', fixHint: `Pure domain file ${f} imports ambient OS/network I/O.` })),
    ...mockHits.map((f) => ({ from: f, to: 'domains.json', kind: 'mock-artifact', fixHint: `Zero-mock policy forbids mock library usage in ${f}.` })),
    ...(domains.manifestCycles ?? []).filter((cycle) => !baseCycles || !baseCycles.has(cycle.join('\0'))).map((cycle) => ({ from: cycle[0], to: cycle.at(-1), kind: 'manifest-cycle', fixHint: `Workspace crate cycle detected in Cargo.toml: ${cycle.join(' -> ')} -> ${cycle[0]}.` })),
    ...prodCycles.map((cycle) => ({ from: cycle[0], to: cycle.at(-1), kind: 'module-cycle', fixHint: `Production module cycle detected: ${cycle.join(' -> ')} -> ${cycle[0]}.` })),
    ...(strict && ratchet ? [
      ...ratchet.grownCycleModules.map((g) => ({ from: g.file, to: g.file, kind: 'cycle-growth', fixHint: `Cycle size for ${g.file} grew (${g.baseCycleSize} -> ${g.headCycleSize}); break the new cycle edge.` })),
      ...extraCycleEdges.map((e) => ({ from: e.from, to: e.to, kind: 'cycle-growth', fixHint: `New intra-cycle back-edge ${e.from} -> ${e.to} added inside an existing cycle; break the cycle edge.` })),
    ] : []),
  ];
  return { ok: findings.length === 0, findings, lv, domains, ratchet };
}

export function diagnoseArchitecture(repoDir, opts = {}) {
  const { graph = null, commitSha = null, baseSha = null, layerRules = {}, strict = true, agnostic = null, docsInSync = null, contextOk = null, probeStats = null, ceilingLines = 850, microShardLines = 80 } = opts;
  const hg = graph ?? (commitSha ? scanCommitGraph(repoDir, commitSha) : scanModuleGraph(repoDir));
  const arch = evaluateArchitectureCohesion(repoDir, { baseSha, headSha: commitSha, headGraph: hg, layerRules, strict, deltaOnly: false });
  const { domains, lv } = arch, doc = domains.rawDoc, details = domains.domainDetails, adapters = domains.adapters, metricsOf = domains.metricsOf;
  const effCeiling = Number.isInteger(doc?.ceilingLines) ? doc.ceilingLines : ceilingLines, effMicro = Number.isInteger(doc?.microShardLines) ? doc.microShardLines : microShardLines;
  const domainOf = (f) => mostSpecificDomain(details, f), isAdapter = (f) => adapters.some((a) => scopeCovers(a, f));
  const srcFiles = [...hg.nodes.keys()].filter((f) => classifyPath(f) === 'src').sort();
  let lintEscapes = 0, regexFiles = 0, globalMutableStatics = 0, hardcodedTimeouts = 0, silentTruncations = 0, vendorBranchLeaks = 0, pollingLoops = 0, pureDomainPanics = 0, prodUnwraps = 0, emptyCatches = 0;
  const ceilingFiles = [], microShards = [], fatAdapters = [], filesByDom = new Map(details.map((d) => [d.name, []]));
  for (const f of srcFiles) {
    const dom = domainOf(f), m = metricsOf(f), adap = isAdapter(f);
    lintEscapes += m.lintEscapes; if (m.dynRegex) regexFiles++; if (m.globalMutable) globalMutableStatics++;
    if (!/(?:config|limits|seed|constants)\./i.test(f) && m.hardcodedTimeout) hardcodedTimeouts++;
    if (m.silentTruncation) silentTruncations++; if (!adap && !dom?.harnessAdapter && m.vendorLeak) vendorBranchLeaks++;
    if (m.pollingLoop) pollingLoops++; if (dom?.pure && m.purePanic) pureDomainPanics++;
    if (m.prodUnwrap) prodUnwraps++; if (m.emptyCatch) emptyCatches++;
    if ((adap || /(?:^|\/)(?:pages|routes|controllers|cli)\//.test(f)) && m.lines > 300) fatAdapters.push({ file: f, lines: m.lines });
    if (FIXTURE_RE.test(f)) continue;
    if (dom) filesByDom.get(dom.name).push({ file: f, lines: m.lines });
    if (m.lines >= effCeiling) ceilingFiles.push({ file: f, domain: dom?.name ?? null, lines: m.lines });
    if (m.lines < effMicro && !adap && !dom?.entries.some((e) => scopeCovers(e, f))) microShards.push({ file: f, domain: dom?.name ?? null, lines: m.lines });
  }
  const domNodes = new Map(), domRev = new Map(details.map((d) => [d.name, []])), byName = new Map(details.map((d) => [d.name, d]));
  for (const d of details) {
    const imports = [...d.deps].filter((t) => t !== d.name && byName.has(t)).sort();
    domNodes.set(d.name, { imports }); for (const t of imports) domRev.get(t).push(d.name);
  }
  const revReach = (start) => {
    const seen = new Set();
    for (const q = [...(domRev.get(start) ?? [])]; q.length;) { const c = q.pop(); if (c !== start && !seen.has(c)) { seen.add(c); q.push(...(domRev.get(c) ?? [])); } }
    return seen.size;
  };
  const modules = details.map((d) => {
    const list = filesByDom.get(d.name), files = list.length, lines = list.reduce((n, x) => n + x.lines, 0), top = list.reduce((b, x) => (!b || x.lines > b.lines ? x : b), null);
    const ca = domRev.get(d.name).length, ce = d.deps.size, knotScore = ca * ce, blastRadius = Number((revReach(d.name) / Math.max(1, details.length - 1)).toFixed(2));
    return {
      name: d.name, tier: d.tier, files, lines, avgLines: files ? Math.round(lines / files) : 0, maxLines: top?.lines ?? 0, maxFile: top?.file ?? null,
      ceilingCount: ceilingFiles.filter((c) => c.domain === d.name).length, microShardCount: microShards.filter((s) => s.domain === d.name).length,
      ca, ce, maxFanOut: d.maxFanOut, instability: ca + ce === 0 ? 0 : Number((ce / (ca + ce)).toFixed(2)), blastRadius, knotScore, entryCount: d.entryCount,
    };
  });
  const modByName = new Map(modules.map((m) => [m.name, m])), sdpInversions = [], lateralPeerDeps = [];
  for (const d of details) {
    const mA = modByName.get(d.name);
    for (const dep of [...d.deps].sort()) {
      const mB = modByName.get(dep);
      if (!mB || dep === d.name) continue;
      if (mA.ca + mA.ce >= 3 && mB.ca + mB.ce >= 3 && Math.round((mB.instability - mA.instability) * 100) > 20) sdpInversions.push({ from: mA.name, to: mB.name, fromInstability: mA.instability, toInstability: mB.instability });
      if (d.tier !== null && d.tier === byName.get(dep)?.tier) lateralPeerDeps.push({ fromDomain: d.name, toDomain: dep, tier: d.tier });
    }
  }
  const hubKnots = modules.filter((m) => m.ca >= 3 && m.ce >= 5 && m.knotScore >= 20).map((m) => ({ domain: m.name, ca: m.ca, ce: m.ce, knotScore: m.knotScore, blastRadius: m.blastRadius }));
  const wideEntries = modules.filter((m) => m.entryCount > 3).map((m) => ({ domain: m.name, entryCount: m.entryCount }));
  const flatGiantDomains = modules.filter((m) => m.files > 25).map((m) => ({ domain: m.name, name: m.name, files: m.files, lines: m.lines }));
  const fanOutViolations = details.filter((d) => Number.isInteger(d.maxFanOut) && d.deps.size > d.maxFanOut).map((d) => ({ domain: d.name, fanOut: d.deps.size, maxFanOut: d.maxFanOut, deps: [...d.deps].sort() }));
  const intraLangHomonyms = [], crossLangHomonyms = [];
  for (const h of domains.homonymGroups) (new Set(h.files.map((f) => path.posix.extname(f).toLowerCase())).size < h.files.length ? intraLangHomonyms : crossLangHomonyms).push(h);
  const domainCycles = findStronglyConnectedComponents({ nodes: domNodes, reverse: domRev }).cycleComponents, prodScc = findStronglyConnectedComponents(prodSubgraph(hg));
  const agnosticRegressions = Array.isArray(agnostic?.regressions) ? agnostic.regressions.length : (agnostic?.regressions ?? 0);
  const agnosticHits = Array.isArray(agnostic?.hits) ? agnostic.hits.length : (agnostic?.hits ?? 0);
  const unusedManifestDeps = domains.unusedManifestDepEdges, wrapperShards = microShards.filter((m) => m.lines <= 30);
  const maxHomonyms = domains.policy.maxHomonyms, ambientIoInPureDomains = domains.ambientIoInPureDomains, mockArtifacts = domains.mockArtifacts;
  const axes = {
    firstPrinciples: { ok: agnosticRegressions === 0, agnosticState: agnostic?.state ?? 'unconfigured', agnosticHits, agnosticRegressions, lintEscapes, regexFiles },
    cohesionCoupling: { ok: domains.oversizedFiles.length === 0, oversizedFiles: domains.oversizedFiles, ceilingFiles, microShards, flatGiantDomains, sdpInversions, hubKnots, lateralPeerDeps },
    singleControlPlane: { ok: fanOutViolations.length === 0, fanOutViolations, fatAdapters },
    singleTruth: { ok: (maxHomonyms === null || domains.homonyms <= maxHomonyms) && docsInSync !== false && contextOk !== false, homonyms: domains.homonyms, maxHomonyms, intraLangHomonyms, crossLangHomonyms, docsInSync, contextOk },
    modularity: { ok: domains.unownedFiles === 0 && domains.deepImports === 0 && (domains.forbiddenDeps ?? 0) === 0 && lv.violations.length === 0, configured: domains.configured, domainCount: modules.length, coveredEdges: lv.coveredEdges, totalEdges: lv.totalEdges, unownedFiles: domains.unownedFiles, deepImports: domains.deepImports, forbiddenDeps: domains.forbiddenDeps ?? 0, unresolvedSpecifiers: domains.unresolvedSpecifiers, wideEntries },
    occam: { ok: domains.policy.allowUnusedDeps === true || unusedManifestDeps.length === 0, unusedManifestDeps, wrapperShards },
    acyclicity: { ok: (domains.manifestCycles ?? []).length === 0 && domainCycles.length === 0 && prodScc.cycleComponents.length === 0, manifestCycles: (domains.manifestCycles ?? []).length, domainCycles: domainCycles.length, prodFileCycles: prodScc.cycleComponents.length, intraCycleEdges: prodScc.intraCycleEdges.length },
    privilegeIsolation: { ok: ambientIoInPureDomains.length === 0, ambientIoInPureDomains, globalMutableStatics },
    externalizedPolicy: { ok: true, hardcodedTimeouts, silentTruncations },
    harnessNeutralityReactivity: { ok: true, vendorBranchLeaks, pollingLoops },
    failClosedHygiene: { ok: true, pureDomainPanics, prodUnwraps, emptyCatches },
    verificationAuthenticity: { ok: doc?.zeroMock !== true || mockArtifacts.length === 0, zeroMock: doc?.zeroMock === true, mockArtifacts, uncachedActiveProbes: probeStats?.uncachedActiveProbes ?? [], staleDemotedProbes: probeStats?.staleDemotedProbes ?? [] },
  };
  const prescriptions = [
    ...arch.findings.map((f) => `[HARD] ${f.kind}: ${f.fixHint}`),
    ...(agnosticRegressions > 0 ? [`[HARD] object-coupling: ${agnosticRegressions} agnosticPolicy regression(s); move entity/connector literals to config.`] : []),
    ...(domainCycles.length ? [`[HARD] domain-cycle: ${domainCycles.map((c) => c.join(' -> ')).join('; ')}; break cyclic domain dependency.`] : []),
    ...(docsInSync === false ? ["[HARD] doc-drift: run 'self-loop check --sync-docs'."] : []),
    ...(contextOk === false ? ["[HARD] context-hygiene: fix context issues via 'self-loop check --context'."] : []),
    ...hubKnots.map((k) => `hub-knot ${k.domain} (Ca=${k.ca}, Ce=${k.ce}, knot=${k.knotScore}, blast=${k.blastRadius}): split into narrow core (Ce->0) + autonomous leaf loops.`),
    ...modules.filter((m) => m.maxFanOut !== null && m.ce === m.maxFanOut).map((m) => `AT CAP ${m.name} (${m.ce}/${m.maxFanOut} deps): do not add new domain dependencies.`),
    ...(lateralPeerDeps.length ? [`lateral-peer-deps (${lateralPeerDeps.map((e) => `${e.fromDomain}->${e.toDomain}@T${e.tier}`).join(', ')}): extract shared primitive to lower tier to decouple sibling loops.`] : []),
    ...(wideEntries.length ? [`wide-entries (${wideEntries.map((w) => `${w.domain}:${w.entryCount}`).join(', ')}): narrow domain facade to <=3 entry files.`] : []),
    ...(sdpInversions.length ? [`sdp-inversion (${sdpInversions.map((s) => `${s.from}(I=${s.fromInstability})->${s.to}(I=${s.toInstability})`).join(', ')}): stable domain depends on unstable domain; invert via SPI/trait.`] : []),
    ...(ceilingFiles.length ? [`ceiling-files (${ceilingFiles.length} >= ${effCeiling}L: ${ceilingFiles.slice(0, 4).map((c) => `${c.file}:${c.lines}L`).join(', ')}): split cohesive submodules instead of appending.`] : []),
    ...(microShards.length ? [`micro-shards (${microShards.length} < ${effMicro}L, ${wrapperShards.length} <=30L): fold non-entry shards into owning module when touched.`] : []),
    ...(flatGiantDomains.length ? [`flat-giant-domains (${flatGiantDomains.map((d) => `${d.domain}:${d.files}f`).join(', ')}): partition >25-file domain into cohesive subdomains.`] : []),
    ...(intraLangHomonyms.length ? [`intra-lang-homonyms (${intraLangHomonyms.map((h) => h.name).join(', ')}): consolidate same-language homonyms into single home.`] : []),
    ...(fatAdapters.length ? [`fat-adapters (${fatAdapters.map((a) => `${a.file}:${a.lines}L`).join(', ')}): keep adapters/routes thin (<300L).`] : []),
    ...(pureDomainPanics || prodUnwraps ? [`fail-closed-hygiene (purePanics=${pureDomainPanics}, prodUnwraps=${prodUnwraps}, emptyCatches=${emptyCatches}): return typed Result/errors instead of unwrap/expect/panic.`] : []),
    ...(hardcodedTimeouts || silentTruncations ? [`externalized-policy (timeouts=${hardcodedTimeouts}, truncations=${silentTruncations}): move timeouts/limits to config and avoid silent .truncate().`] : []),
    ...(vendorBranchLeaks || pollingLoops ? [`harness-neutrality (vendorLeaks=${vendorBranchLeaks}, pollingLoops=${pollingLoops}): isolate vendor strings in harnessAdapter and prefer reactive wakeup.`] : []),
  ];
  return { ok: arch.ok && Object.values(axes).every((a) => a.ok), axes, modules, prescriptions, findings: arch.findings };
}
