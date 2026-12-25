// Layer 1 · Lifecycle debt: entropy sensor, subtraction gates, fixture discovery & context hygiene.
import hosts from '../bin/hosts.json' with { type: 'json' };
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { LEX_KINDS, classifyPath, cleanGitEnv, inferPackageRoot, isTestFilePath, langOfExt, lexCode, listCommitTree, readBlobs, scopeCovers } from './schema.mjs';

const IGNORED_DIRS = new Set(['.git', '.warp', 'node_modules', 'dist', 'build', '.next', 'coverage']);
const SKIP_PATH = /(?:^|\/)(?:\.git|\.warp|node_modules)\/|(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|go\.sum|poetry\.lock|Package\.resolved|composer\.lock|Gemfile\.lock)$|\.(?:min\.[cm]?js|map|png|jpe?g|gif|webp|ico|icns|bmp|pdf|zip|gz|tgz|bz2|xz|7z|jar|war|woff2?|ttf|otf|eot|mp[34]|mov|wav|ogg|wasm|so|dylib|dll|exe|bin|sqlite|db|psd|ai|sketch|drawio|excalidraw|svg|lockb)$/i;
const MAX_LEXED_BYTES = 2 * 1024 * 1024, MAX_ZOMBIE_CANDIDATES = 200, BODY_GRAM = 12, { W, N, D, S } = LEX_KINDS, EMPTY = new Uint32Array(0);
const PROSE = /[぀-ヿ㐀-鿿]|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]+/gu;
const KEYWORDS = new Set(('break case catch class const continue debugger default delete do else export extends finally for function if import in instanceof new return super switch this throw try typeof var void while with yield let static async await of as interface type enum implements private protected public readonly declare namespace module abstract true false null undefined def elif lambda pass raise from not and or is None True False fn pub impl struct mut use match func go defer chan map package range select fun val when object except assert self nil').split(' '));
const DECLARATORS = new Set(['function', 'class', 'const', 'let', 'var', 'interface', 'type', 'enum', 'namespace', 'fn', 'struct', 'trait', 'func', 'def', 'mod', 'static', 'protocol', 'actor', 'typealias', 'record', 'object', 'fun', 'val', 'union']);
const SUPPORT_NAME = /^(?:create|make|build|setup|mock|fake|stub|with|scripted|spawn|start|open)[A-Z_$]/;
const ESCAPE_RE = /@ts-(?:ignore|expect-error|nocheck)|eslint-disable|# type: ignore|# noqa|#\[allow\(|\/\/\s?nolint/g;
const FOREIGN_EXPORT = {
  '.swift': /^\s*(?:public|open)\s+(?:(?:static|final|override|class(?=\s+func))\s+)*(?:func|class|struct|enum|protocol|var|let|typealias|actor)\s+([A-Za-z_]\w*)/gm,
  '.java': /^\s*public\s+(?:(?:static|final|abstract|sealed)\s+)*(?:class|interface|enum|record)\s+([A-Za-z_]\w*)/gm,
  '.kt': /^(?:public\s+|internal\s+)?(?:(?:data|sealed|abstract|open|inline|suspend)\s+)*(?:fun|class|object|interface|val|var)\s+([A-Za-z_]\w*)/gm,
};
const RUST_EXPORT_KINDS = new Set(['fn', 'struct', 'enum', 'trait', 'type', 'const', 'static', 'mod', 'union']);
const CONTROL_KW = new Set(['if', 'while', 'for', 'switch', 'with', 'catch', 'return', 'new', 'throw', 'match']);
const EXT_PROBES = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.jsx', '.py', '/index.ts', '/index.tsx', '/index.mts', '/index.js', '/index.mjs', '/index.cjs', '/__init__.py'];
const CLASSES = ['src', 'test', 'data', 'doc', 'style', 'migration', 'generated', 'other'], NON_TEST = ['src', 'data', 'doc', 'generated'];
const DEP_SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const HELPER_NAME = /(?:helper|fixture|harness|smoke|support|mock|host|setup|builder|util|factory|fake|stub|scripted|driver|world)/i;
const HELPER_DIR = /(?:^|\/)(?:test-support|test-utils|testing|helpers|fixtures|harness|smoke|drivers|support|__mocks__)\//i;
const MANIFEST_RE = /(?:^|\/)(?:package\.json|package-lock\.json|Cargo\.toml|pyproject\.toml|go\.mod)$/i;
const NON_LIVE_DATA_RE = /(?:^|\/)(?:domains\.json|(?:ts|js)config(?:\.[^/]+)?\.json)$|\.schema\.(?:json|ya?ml)$|(?:^|\/)(?:fixtures|__fixtures__|test-fixtures|testdata|__mocks__|test-support|test-utils|testing)\//i;
const SCHEMA_STRUCTURAL_KEYS = ['properties', '$defs', 'definitions', 'oneOf', 'anyOf', 'allOf', 'patternProperties'];
function isDeclarativeSchemaDoc(file, body) {
  if (extOf(file) !== '.json' || !body.includes('"$schema"')) return false;
  try {
    const doc = JSON.parse(body);
    return Boolean(doc && typeof doc === 'object' && !Array.isArray(doc) && typeof doc.$schema === 'string' && (doc.$schema.toLowerCase().includes('json-schema.org') || SCHEMA_STRUCTURAL_KEYS.some((k) => k in doc)));
  } catch { return false; }
}

const slashed = (file) => String(file ?? '').replaceAll('\\', '/').replace(/^\.\//, '');
const extOf = (file) => path.posix.extname(file).toLowerCase();
const shaOf = (key) => key.replace(/\.[^./]+$/, '');
const signed = (n) => (n > 0 ? '+' : '') + n;
const list = (items, n = 4) => items.slice(0, n).join(', ') + (items.length > n ? ` +${items.length - n}` : '');
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const underPath = (file, target) => file === target || file.startsWith(`${target}/`);
const isUser = (file, cls, rec) => rec.code && (cls === 'src' || cls === 'test' || cls === 'migration' || (cls === 'other' && /(?:^|\/)bin\/[^/]+$/.test(file)));
const countLines = (text) => (text ? text.split('\n').length - Number(text.endsWith('\n')) : 0);
const declares = (rec, symbol) => rec.e.includes(symbol) || rec.d.includes(symbol);
const gitText = (repoDir, args) => execFileSync('git', args, { cwd: repoDir, env: cleanGitEnv({ GIT_OPTIONAL_LOCKS: '0' }), encoding: 'utf8', maxBuffer: 2 ** 30, stdio: ['ignore', 'pipe', 'ignore'] });
const resolveCommit = (repoDir, ref) => {
  const sha = String(ref ?? '').trim();
  if (!sha || sha.startsWith('-')) throw new RangeError(`Not a commit: ${ref}`);
  return gitText(repoDir, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${sha}^{commit}`]).trim();
};
const fnv = (s) => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193); return h >>> 0; };
function unquote(s) {
  let a = 0, b = s.length;
  if (b >= 6 && (s.startsWith('"""') || s.startsWith("'''")) && s.endsWith(s.slice(0, 3))) return s.slice(3, b - 3);
  if ((s[a] === 'b' || s[a] === 'c') && 'r"\''.includes(s[a + 1])) a++;
  if (s[a] === 'r') {
    let h = 0;
    while (s[a + 1 + h] === '#') h++;
    if (s[a + 1 + h] === '"') {
      const open = a + 2 + h, closed = b - open >= 1 + h && s[b - 1 - h] === '"' && s.slice(b - h) === '#'.repeat(h);
      return s.slice(open, closed ? b - 1 - h : b);
    }
  }
  if ("'\"`".includes(s[a])) { const q = s[a++]; if (b > a && s[b - 1] === q) b--; }
  return s.slice(a, b);
}
function walkFiles(root, ignored = new Set(['.git', '.warp', 'node_modules']), maxDepth = Infinity, rel = '', depth = 0, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(rel ? path.join(root, rel) : root, { withFileTypes: true }); } catch { return out; }
  for (const ent of entries) {
    if (ignored.has(ent.name)) continue;
    const file = rel ? `${rel}/${ent.name}` : ent.name;
    if (ent.isDirectory() && depth < maxDepth) walkFiles(root, ignored, maxDepth, file, depth + 1, out);
    else if (ent.isFile()) out.push(file);
  }
  return rel ? out : out.sort();
}

function extractSurface(lexed, lang, text) {
  const exports = new Set(), decls = new Set(), imports = [], support = new Set(), specs = new Set();
  const addExp = (name, decl) => { if (name && /^[\w$]+$/.test(name)) { exports.add(name); if (decl === 'class' || SUPPORT_NAME.test(name)) support.add(name); } };
  if (lang.hash) {
    for (const line of text.split('\n')) {
      const d = (lang.py ? /^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)|^([A-Za-z_]\w*)\s*(?::[^=]*)?=(?!=)/ : /^(?:def|function)\s+([A-Za-z_][\w?!]*)|^([A-Za-z_]\w*)\s*\(\)\s*\{/).exec(line);
      if (d) decls.add(d[1] ?? d[2]);
      const m = lang.py && (/^\s*from\s+(\.+)?([\w.]*)\s+import\b/.exec(line) ?? /^\s*import\s+([\w.]+)/.exec(line));
      if (m) imports.push(m.length === 3 && m[1] ? (m[1].length === 1 ? './' : '../'.repeat(m[1].length - 1)) + m[2].replaceAll('.', '/') : (m[2] ?? m[1]).replaceAll('.', '/'));
    }
    for (const name of decls) if (!name.startsWith('_')) { addExp(name); if (/^[A-Z]/.test(name)) support.add(name); }
    return { e: [...exports], d: [...decls], i: imports, s: [...support], wrapper: false, w: null };
  }
  const { toks, kinds, wts } = lexed;
  let reexports = 0, glue = 0, depth = 0;
  const takeSpec = (from, end, isRe) => {
    const spec = unquote(toks[end]);
    imports.push(spec); specs.add(spec);
    if (isRe) reexports++;
    for (let k = from; k <= end; k++) glue += wts[k];
  };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (kinds[i] === D) { if (t === '{') depth++; else if (t === '}') depth = Math.max(0, depth - 1); continue; }
    if (kinds[i] !== W || toks[i - 1] === '.' || toks[i - 1] === '?.') continue;
    if ((t === 'require' || t === 'import') && toks[i + 1] === '(' && kinds[i + 2] === S) imports.push(unquote(toks[i + 2]));
    if (depth !== 0) continue;
    if (lang.js && t === 'import' && toks[i + 1] !== '(' && toks[i + 1] !== '.') {
      let j = i + 1;
      while (j < toks.length && j < i + 400 && kinds[j] !== S && toks[j] !== ';') j++;
      if (kinds[j] === S) takeSpec(i, j, false);
    } else if (lang.go && t === 'import') {
      for (let j = i + 1; j < toks.length && j < i + 400; j++) {
        if (kinds[j] === S) imports.push(unquote(toks[j]));
        else if (toks[j] === ')' || (toks[i + 1] !== '(' && j > i + 2)) break;
      }
    } else if (lang.js && t === 'export') {
      let j = i + 1 + (toks[i + 1] === 'type' && (toks[i + 2] === '{' || toks[i + 2] === '*') ? 1 : 0);
      if (toks[j] === '*' || toks[j] === '{') {
        let m = j + 1;
        if (toks[j] === '*') { const as = toks[m] === 'as' ? m + 1 : -1; addExp(as > 0 ? toks[as] : '*'); m = as > 0 ? as + 1 : m; }
        else { for (; m < toks.length && toks[m] !== '}'; m++) if (toks[m + 1] === ',' || toks[m + 1] === '}') addExp(toks[m]); m++; }
        if (toks[m] === 'from' && kinds[m + 1] === S) takeSpec(i, m + 1, true);
      } else if (toks[j] === 'default' || toks[j] === '=') addExp('default');
      else {
        while (['async', 'declare', 'abstract'].includes(toks[j])) j++;
        if (toks[j] === 'const' && toks[j + 1] === 'enum') j++;
        const at = toks[j + 1] === '*' ? j + 2 : j + 1;
        if (DECLARATORS.has(toks[j]) && kinds[at] === W) addExp(toks[at], toks[j]);
      }
    } else if (lang.rust && t === 'pub') {
      let j = i + 1;
      if (toks[j] === '(') { let p = 1; while (++j < toks.length && p) p += (toks[j] === '(') - (toks[j] === ')'); }
      while (j < toks.length) {
        if (toks[j] === 'async' || toks[j] === 'unsafe' || toks[j] === 'default' || (toks[j] === 'const' && ['fn', 'unsafe', 'extern'].includes(toks[j + 1]))) j++;
        else if (toks[j] === 'extern') j += 1 + Number(kinds[j + 1] === S);
        else break;
      }
      if (RUST_EXPORT_KINDS.has(toks[j]) && kinds[j + 1] === W && !toks[j + 1].startsWith('_')) addExp(toks[j + 1], toks[j]);
    }
    const at = toks[i + 1] === '*' ? i + 2 : i + 1;
    if (DECLARATORS.has(t) && !(t === 'type' && kinds[i + 1] !== W) && toks[i + 1] !== '=' && kinds[at] === W && !KEYWORDS.has(toks[at])) decls.add(toks[at]);
  }
  if (!lang.js && FOREIGN_EXPORT[lang.ext]) for (const m of text.matchAll(FOREIGN_EXPORT[lang.ext])) if (!m[1].startsWith('_')) addExp(m[1]);
  else if (lang.go) for (const name of decls) if (/^[A-Z]/.test(name)) addExp(name);
  const wrapper = reexports > 0 && glue === wts.reduce((a, b) => a + b, 0);
  return { e: [...exports], d: [...decls], i: imports, s: [...support], wrapper, w: wrapper && specs.size === 1 ? [...specs][0] : null };
}

export function measureBlob(source, filePath = '') {
  const text = String(source ?? ''), file = slashed(filePath), lang = langOfExt(extOf(file), text), lines = countLines(text), byteLen = Buffer.byteLength(text);
  const make = (mass, extra = {}) => ({ file, code: lang.code, mass, tokens: mass, lines, lexemes: [], exports: [], decls: [], imports: [], testImports: [], importsTestPath: false, isReExportWrapper: false, singleTargetWrapper: null, supportExports: [], escapes: 0, regexLiterals: 0, identifiers: EMPTY, oversize: false, ...extra });
  if (byteLen > MAX_LEXED_BYTES) return make(Math.ceil(byteLen / 4), { oversize: true });
  if (!lang.code) { const lexemes = text.match(PROSE) ?? []; return make(lexemes.length, { lexemes }); }
  const lexed = lexCode(text, lang), s = extractSurface(lexed, lang, text), ids = new Set();
  let escapes = text.match(ESCAPE_RE)?.length ?? 0, regexLiterals = lexed.regexes;
  for (let i = 0; i < lexed.toks.length; i++) {
    if (lexed.kinds[i] !== W) continue;
    ids.add(fnv(lexed.toks[i]));
    if (lang.ts && lexed.toks[i] === 'any' && [':', 'as', '<', '|'].includes(lexed.toks[i - 1])) escapes++;
    if (lexed.toks[i] === 'RegExp' && lexed.toks[i + 1] === '(') regexLiterals++;
  }
  const testImports = s.i.filter((sp) => sp.startsWith('.')).map((sp) => path.posix.normalize(path.posix.join(path.posix.dirname(file), sp))).filter((t) => !t.startsWith('..') && isTestFilePath(t));
  return make(lexed.wts.reduce((a, b) => a + b, 0), { lexemes: lexed.toks, exports: s.e, decls: s.d, imports: s.i, testImports, importsTestPath: testImports.length > 0, isReExportWrapper: s.wrapper, singleTargetWrapper: s.w, supportExports: s.s, escapes, regexLiterals, identifiers: Uint32Array.from(ids) });
}

const toRecord = (m) => ({ mass: m.mass, lines: m.lines, code: m.code, wrapper: m.isReExportWrapper, regexes: m.regexLiterals, escapes: m.escapes, ids: m.identifiers, e: m.exports, i: m.imports, d: m.decls, w: m.singleTargetWrapper, s: m.supportExports });

function scanInternal(repoDir, commitSha, memo = new Map()) {
  const files = new Map(), missing = new Map(), put = (file, key, rec) => { if (rec) files.set(file, { cls: classifyPath(file), blob: key, rec }); };
  if (commitSha) {
    for (const { mode, sha, file } of listCommitTree(repoDir, commitSha)) {
      if (!mode.startsWith('100') || SKIP_PATH.test(file)) continue;
      const key = sha + extOf(file);
      memo.has(key) ? put(file, key, memo.get(key)) : missing.set(key, [...(missing.get(key) ?? []), file]);
    }
    if (missing.size) {
      const texts = readBlobs(repoDir, [...missing.keys()].map(shaOf));
      for (const [key, paths] of missing) {
        const sha = shaOf(key), rec = texts.has(sha) ? toRecord(measureBlob(texts.get(sha), paths[0])) : null;
        memo.set(key, rec);
        for (const file of paths) put(file, key, rec);
      }
    }
  } else {
    let listed;
    try { listed = gitText(repoDir, ['ls-files', '-co', '--exclude-standard', '-z']).split('\0').filter(Boolean); } catch { listed = walkFiles(repoDir); }
    for (const file of new Set(listed.filter((f) => !SKIP_PATH.test(f)))) {
      try {
        const abs = path.join(repoDir, file);
        if (!fs.lstatSync(abs).isFile()) continue;
        const buf = fs.readFileSync(abs), key = `${crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex')}${extOf(file)}`;
        if (!memo.has(key)) memo.set(key, buf.includes(0) ? null : toRecord(measureBlob(buf.toString('utf8'), file)));
        put(file, key, memo.get(key));
      } catch { /* skip unreadable files */ }
    }
  }
  return Object.defineProperty(new Map([...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))), 'commitSha', { value: commitSha ?? null, enumerable: false });
}
export const scanTree = (repoDir, { commitSha = null, stateDir = null } = {}) => (void stateDir, scanInternal(repoDir, commitSha ? resolveCommit(repoDir, commitSha) : null));

function textReader(repoDir) {
  const memo = new Map();
  return (entries) => {
    const want = entries.filter(([, e]) => e && !memo.has(e.blob)), shas = want.map(([, e]) => shaOf(e.blob));
    if (shas.length) {
      const texts = readBlobs(repoDir, shas);
      want.forEach(([file, e], i) => memo.set(e.blob, texts.has(shas[i]) ? texts.get(shas[i]) : (() => { try { return fs.readFileSync(path.join(repoDir, file), 'utf8'); } catch { return ''; } })()));
    }
    return (e) => (e ? memo.get(e.blob) ?? '' : '');
  };
}

function openContext(repoDir, { baseSha, headSha = null, stateDir = null }) {
  if (!baseSha) throw new TypeError('baseSha is required');
  void stateDir;
  const memo = new Map(), base = scanInternal(repoDir, resolveCommit(repoDir, baseSha), memo), head = scanInternal(repoDir, headSha ? resolveCommit(repoDir, headSha) : null, memo), touched = [];
  for (const [file, after] of head) if (base.get(file)?.blob !== after.blob) touched.push({ file, before: base.get(file) ?? null, after, status: base.has(file) ? 'M' : 'A' });
  for (const [file, before] of base) if (!head.has(file)) touched.push({ file, before, after: null, status: 'D' });
  touched.sort((a, b) => (a.file < b.file ? -1 : 1));
  let imports;
  const rel = (fromFile, spec) => {
    if (!(spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../'))) return null;
    const stem = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
    if (stem === '..' || stem.startsWith('../')) return null;
    const bare = stem.replace(/\.(?:[cm]?js|jsx)$/, '');
    for (const b of bare !== stem ? [stem, bare] : [stem]) for (const suf of EXT_PROBES) if (b + suf && head.has(b + suf)) return b + suf;
    return null;
  };
  return {
    repoDir, base, head, touched, read: textReader(repoDir), baseSha: base.commitSha, headSha: head.commitSha,
    imports: () => (imports ??= new Map([...head].filter(([, e]) => e.cls !== 'test' && e.rec.code).map(([f, e]) => [f, e.rec.i.map((sp) => rel(f, sp)).filter(Boolean)]))),
  };
}

function computeDelta(ctx) {
  const { base, head, touched } = ctx, lost = new Set();
  const stockOf = (tree) => { const s = Object.fromEntries(CLASSES.map((c) => [c, 0])); for (const { cls, rec } of tree.values()) s[cls] += rec.mass; return s; };
  const delta = {
    baseSha: ctx.baseSha, headSha: ctx.headSha, ...Object.fromEntries(CLASSES.map((c) => [c, { mass: 0, lines: 0, files: 0 }])),
    total: 0, nonTest: 0, lines: 0, regexes: 0, escapes: 0, wrappers: 0,
    files: [], newWrappers: [], removedExports: [], addedExports: [], orphaned: [], testImports: [], hotspots: [],
    stock: { base: stockOf(base), head: stockOf(head) },
  };
  for (const { file, before, after, status } of touched) {
    const cls = (after ?? before).cls, mass = (after?.rec.mass ?? 0) - (before?.rec.mass ?? 0), lines = (after?.rec.lines ?? 0) - (before?.rec.lines ?? 0), regexes = (after?.rec.regexes ?? 0) - (before?.rec.regexes ?? 0);
    delta[cls].mass += mass; delta[cls].lines += lines; delta[cls].files += Number(Boolean(after)) - Number(Boolean(before));
    delta.total += mass; delta.lines += lines; delta.regexes += regexes; delta.wrappers += Number(Boolean(after?.rec.wrapper)) - Number(Boolean(before?.rec.wrapper));
    if (after?.rec.wrapper && !before?.rec.wrapper) delta.newWrappers.push(file);
    if (cls !== 'test') {
      delta.escapes += (after?.rec.escapes ?? 0) - (before?.rec.escapes ?? 0);
      const was = new Set(before?.rec.e ?? []), now = new Set(after?.rec.e ?? []);
      for (const s of was) if (!now.has(s)) delta.removedExports.push(`${file}:${s}`);
      for (const s of now) if (!was.has(s)) delta.addedExports.push(`${file}:${s}`);
      const testPaths = after?.rec.code && cls !== 'generated' ? (ctx.imports().get(file) ?? []).filter((t) => head.get(t)?.cls === 'test') : [];
      if (testPaths.length) delta.testImports.push({ file, imports: testPaths });
      if (status !== 'A' && before.rec.code) { const cur = new Set(after?.rec.ids ?? []); for (const h of before.rec.ids) if (!cur.has(h)) lost.add(h); }
    }
    delta.files.push({ file, cls, status, mass, lines, regexes });
  }
  delta.nonTest = NON_TEST.reduce((sum, c) => sum + delta[c].mass, 0);
  delta.hotspots = delta.files.filter((f) => f.cls !== 'test' && f.mass > 0).sort((a, b) => b.mass - a.mass).slice(0, 5).map(({ file, mass }) => ({ file, mass }));
  delta.files.sort((a, b) => Math.abs(b.mass) - Math.abs(a.mass) || (a.file < b.file ? -1 : 1));
  if (lost.size) {
    const used = (tree, file, h) => { let src = 0, test = 0; for (const [f, e] of tree) if (f !== file && isUser(f, e.cls, e.rec) && e.rec.ids.includes(h)) e.cls === 'test' ? test++ : src++; return { src, test }; };
    for (const [file, e] of head) if (e.cls === 'src' && e.rec.code) for (const sym of e.rec.e) {
      const h = fnv(sym);
      if (sym !== '*' && sym !== 'default' && lost.has(h) && used(base, file, h).src) { const now = used(head, file, h); if (!now.src) delta.orphaned.push({ file, symbol: sym, testOnly: now.test > 0 }); }
    }
  }
  return delta;
}
export const measureDelta = (repoDir, opts = {}) => computeDelta(openContext(repoDir, opts));

export function discoverTestFixtures(repoDir, scope = [], { commitSha = null, maxFixtures = 10, stateDir = null } = {}) {
  try {
    const rows = [];
    for (const [file, { cls, rec }] of scanTree(repoDir, { commitSha, stateDir })) {
      if (cls !== 'test') continue;
      const harness = file.toLowerCase().split('/').some((p) => p === 'harness' || p === 'smoke') && (rec.code || ['', '.sh', '.bash'].includes(extOf(file)));
      if (!rec.code && !harness) continue;
      const named = !/\.(?:test|spec|probe)\.[^/]+$/.test(file) && (HELPER_NAME.test(path.posix.basename(file)) || HELPER_DIR.test(file));
      const exports = named ? rec.e.filter((s) => s !== '*' && s !== 'default') : rec.s;
      if (exports.length || (named && harness)) rows.push({ file, exports, lines: rec.lines, importers: 0, named, pkg: inferPackageRoot(file) });
    }
    const scopes = Array.isArray(scope) ? scope : [scope], pkgs = new Set(scopes.map((s) => inferPackageRoot(slashed(s))));
    const scoped = rows.filter((r) => !scopes.length || pkgs.has(r.pkg) || r.pkg === '.' || scopes.some((s) => scopeCovers(s, r.file)));
    const picked = (scoped.length ? scoped : rows).sort((a, b) => Number(b.named) - Number(a.named) || b.lines - a.lines || (a.file < b.file ? -1 : 1)).slice(0, Math.max(0, maxFixtures));
    return Object.defineProperty(picked.map((r) => r.exports.length ? `- ${r.file} · exports ${list(r.exports, 6)} (${r.lines} lines): import it instead of copying` : `- ${r.file} · executable verification harness (${r.lines} lines): invoke in probes instead of writing mocks`), 'fixtures', { value: picked, enumerable: false });
  } catch { return []; }
}

function parseTarget(raw) {
  const target = String(raw).trim(), hash = target.lastIndexOf('#'), colon = target.lastIndexOf(':');
  if (hash > 0) return { raw: target, file: slashed(target.slice(0, hash)), symbol: target.slice(hash + 1) };
  if (colon > 0 && /[/.]/.test(target.slice(0, colon))) return { raw: target, file: slashed(target.slice(0, colon)), symbol: target.slice(colon + 1) };
  return /[/]|\.[A-Za-z0-9]+$/.test(target) ? { raw: target, file: slashed(target).replace(/\/$/, ''), symbol: null } : { raw: target, file: null, symbol: target };
}

const normTokens = (toks, kinds) => {
  const out = [];
  for (let i = 0; i < toks.length; i++) if (toks[i] !== ';') out.push(kinds[i] === W && !KEYWORDS.has(toks[i]) ? '_' : toks[i]);
  return out;
};
const gramSet = (tokens) => {
  const out = new Set();
  for (let i = 0; i + BODY_GRAM <= tokens.length; i++) out.add(fnv(tokens.slice(i, i + BODY_GRAM).join('\0')));
  return out;
};
function declBodyTokens(text, file, symbol) {
  const lang = langOfExt(extOf(file), text);
  if (lang.py) {
    const lines = text.split('\n'), start = lines.findIndex((l) => new RegExp(`^\\s*(?:async\\s+)?(?:def|class)\\s+${escapeRe(symbol)}\\b`).test(l));
    if (start < 0) return [];
    const indent = lines[start].match(/^\s*/)[0].length;
    let end = start + 1;
    while (end < lines.length && (!lines[end].trim() || lines[end].match(/^\s*/)[0].length > indent)) end++;
    const { toks, kinds } = lexCode(lines.slice(start + 1, end).join('\n'), lang);
    return normTokens(toks, kinds);
  }
  const { toks, kinds } = lexCode(text, lang);
  let at = -1;
  for (let i = 0; i < toks.length; i++) {
    const prev = toks[i - 1] === '*' ? toks[i - 2] : toks[i - 1];
    if (toks[i] === symbol && kinds[i] === W && DECLARATORS.has(prev)) { at = i; break; }
  }
  if (at < 0) return [];
  let paren = 0, brace = 0, bodyStart = -1, end = toks.length;
  for (let i = at + 1; i < toks.length; i++) {
    const t = toks[i];
    if (t === '(') paren++; else if (t === ')') paren = Math.max(0, paren - 1);
    else if (t === '{' && paren === 0 && (brace > 0 || toks[i - 1] !== ':')) { if (bodyStart < 0) bodyStart = i; brace++; }
    else if (t === '}' && paren === 0 && brace > 0) { if (--brace === 0) { end = i + 1; break; } }
    else if (brace === 0 && paren === 0 && (t === '=>' || t === '=')) bodyStart = i + 1;
    else if (bodyStart >= 0 && brace === 0 && paren === 0 && t === ';') { end = i; break; }
  }
  return bodyStart < 0 ? [] : normTokens(toks.slice(bodyStart, end), kinds.slice(bodyStart, end));
}

function targetModuleName(targetFile) {
  const f = targetFile && slashed(targetFile), b = f && path.posix.basename(f, extOf(f)), d = f && path.posix.basename(path.posix.dirname(f));
  return !f ? null : ['mod', 'lib', 'index'].includes(b) ? (!d || d === '.' || d === 'src' ? null : d) : (b || null);
}

function hasLiveSymbolRef(text, file, symbol, targetFile, reach = null) {
  const lang = langOfExt(extOf(file), text), { toks, kinds, lines } = lexCode(text, lang), tf = targetFile && slashed(targetFile), targetMod = lang.go && tf ? path.posix.basename(path.posix.dirname(tf)) : targetModuleName(tf);
  const scopes = [new Set()], exprScopes = [], sites = new Set(), skipBars = new Set(), pendingStmt = [], pendingBlock = [], modAliases = new Set(), otherAliases = new Set();
  let paren = 0, bracket = 0;
  const isUpper = (s) => s.charCodeAt(0) >= 65 && s.charCodeAt(0) <= 90;
  const isLocal = (k) => kinds[k] === W && !KEYWORDS.has(toks[k]) && toks[k] !== '_' && !isUpper(toks[k]);
  const matchesTarget = (spec) => {
    if (!tf) return true;
    if (spec.startsWith('.')) { const st = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec)), e = extOf(st), b0 = ['.js', '.mjs', '.cjs', '.jsx'].includes(e) ? st.slice(0, -e.length) : st; return [st, b0].some((b) => EXT_PROBES.some((s) => (reach ? reach.has(b + s) : b + s === tf))); }
    const norm = spec.replaceAll('.', '/'), dir = path.posix.dirname(tf), tfStem = tf.slice(0, tf.length - extOf(tf).length);
    return lang.go ? (dir === '.' ? path.posix.basename(norm) === targetMod : norm.endsWith(dir) || dir.endsWith(norm)) : path.posix.basename(norm) === targetMod && (!norm.includes('/') || tf.endsWith(norm) || tfStem.endsWith(norm));
  };
  const rhsSpec = (k) => (toks[k] === 'require' && toks[k + 1] === '(' && kinds[k + 2] === S ? unquote(toks[k + 2]) : toks[k] === 'await' && toks[k + 1] === 'import' && toks[k + 2] === '(' && kinds[k + 3] === S ? unquote(toks[k + 3]) : null);
  const drain = (arr, ok, use) => { for (let m = arr.length - 1; m >= 0; m--) if (ok(arr[m])) { use?.(arr[m]); arr.splice(m, 1); } };
  const closeOf = (open, o = '(', c = ')') => {
    for (let k = open + 1, n = 1; k < toks.length; k++) if (toks[k] === o) n++; else if (toks[k] === c && !--n) return k;
    return -1;
  };
  const step = (tk, d, angle) => {
    const slot = tk === '(' || tk === ')' || (angle && (tk === '<' || tk === '>')) ? 0 : tk === '[' || tk === ']' ? 1 : tk === '{' || tk === '}' ? 2 : -1;
    if (slot < 0) return false;
    const inc = tk === '(' || tk === '[' || tk === '{' || (angle && tk === '<') ? 1 : -1;
    if (inc < 0 && !d[slot]) return angle && tk === '>' ? true : 'stop';
    d[slot] += inc; return true;
  };
  const skip = (k, end, stop, angle = false) => {
    for (const d = [0, 0, 0]; k < end; k++) { const r = step(toks[k], d, angle); if (r === 'stop' || (!r && !d[0] && !d[1] && !d[2] && stop(toks[k]))) return k; }
    return end;
  };
  const collect = (from, end, stopAtEq = false) => {
    const names = [], d = [0, 0, 0];
    for (let k = from; k < end; k++) {
      const tk = toks[k], r = step(tk, d, false);
      if (r === 'stop') return names;
      if (r) continue;
      if (stopAtEq && !d[0] && !d[1] && !d[2] && (tk === '=' || tk === ';' || tk === 'in' || tk === 'of')) return names;
      if (tk === ':' && kinds[k] !== S) { if (!d[2]) k = skip(k + 1, end, (s) => s === ',' || s === '=' || s === ';' || s === 'in' || s === 'of', true) - 1; continue; }
      if (tk === '=') { k = skip(k + 1, end, (s) => s === ','); continue; }
      if (!isLocal(k) || (d[2] && toks[k + 1] === ':' && (toks[k - 1] === '{' || toks[k - 1] === ',')) || toks[k + 1] === '::' || toks[k - 1] === '::') continue;
      names.push(tk); sites.add(k);
    }
    return names;
  };
  const bindAt = (names, after, exprAfter = -1) => {
    if (!names.length) return;
    if (exprAfter >= 0 && toks[after] !== '{' && !(lang.rust && toks[after] === '->')) return void exprScopes.push({ depth: scopes.length - 1, paren, bracket, after: exprAfter, names: new Set(names) });
    let k = after;
    if (toks[k] === '->' || toks[k] === 'where' || (lang.js && toks[k] === ':')) while (++k < toks.length && toks[k] !== '{' && toks[k] !== ';' && toks[k] !== '=>');
    if (toks[k] === '{') pendingBlock.push({ depth: scopes.length - 1, paren, names });
  };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i], prev = toks[i - 1], next = toks[i + 1], depth = scopes.length - 1;
    if (t === '(') {
      const close = lang.js ? closeOf(i) : -1;
      if (close > i && toks[close + 1] === '=>') bindAt(collect(i + 1, close), close + 2, close + 1);
      else if (close > i && depth >= 1 && prev && kinds[i - 1] === W && !CONTROL_KW.has(prev) && (toks[close + 1] === '{' || toks[close + 1] === ':')) bindAt(collect(i + 1, close), close + 1);
      paren++; continue;
    }
    if (t === ')') { paren = Math.max(0, paren - 1); drain(exprScopes, (s) => s.depth === depth && s.paren > paren); continue; }
    if (t === '[' || t === ']') { bracket = Math.max(0, bracket + (t === '[' ? 1 : -1)); if (t === ']') drain(exprScopes, (s) => s.depth === depth && s.bracket > bracket); continue; }
    if (t === '{') { const ns = new Set(); drain(pendingBlock, (b) => b.depth === depth && b.paren === paren, (b) => b.names.forEach((n) => ns.add(n))); scopes.push(ns); continue; }
    if (t === '}') { drain(exprScopes, (s) => s.depth >= depth); drain(pendingStmt, (s) => s.depth >= depth); if (scopes.length > 1) scopes.pop(); continue; }
    if (t === ';' || t === ',') {
      if (t === ';') { drain(pendingStmt, (s) => s.depth === depth, (s) => s.names.forEach((n) => scopes[depth].add(n))); drain(pendingBlock, (b) => b.depth === depth && b.paren === paren); }
      drain(exprScopes, (s) => s.depth === depth && s.paren === paren && s.bracket === bracket); continue;
    }
    if (lang.rust && t === '|') {
      if (skipBars.has(i) || kinds[i - 1] === N || kinds[i - 1] === S || prev === ')' || prev === ']' || (kinds[i - 1] === W && !KEYWORDS.has(prev))) continue;
      let close = -1;
      for (let j = i + 1; j < toks.length && j < i + 200; j++) if (toks[j] === '|') { close = j; break; } else if (toks[j] === ';') break;
      if (close > i) { skipBars.add(close); bindAt(collect(i + 1, close), close + 1, close); }
      continue;
    }
    if ((lang.rust && t === 'fn') || (lang.js && t === 'function')) {
      let j = i + 1 + Number(toks[i + 1] === '*');
      if (kinds[j] === W) j++;
      if (toks[j] === '<') { const g = closeOf(j, '<', '>'); if (g > j) j = g + 1; }
      if (toks[j] === '(') { const close = closeOf(j); if (close > j) bindAt(collect(j + 1, close), close + 1); }
      continue;
    }
    if (lang.js && next === '=>' && isLocal(i)) { sites.add(i); bindAt([t], i + 2, i + 1); continue; }
    if (t === 'catch' && next === '(') { const close = closeOf(i + 1), names = close > i + 1 ? collect(i + 2, close) : []; if (names.length) pendingBlock.push({ depth, paren, names }); continue; }
    if (t === 'for' && depth >= 1) {
      const names = next === '(' && ['let', 'const', 'var'].includes(toks[i + 2]) ? collect(i + 3, closeOf(i + 1), true) : lang.rust ? collect(i + 1, toks.length, true) : [];
      if (names.length) pendingBlock.push({ depth, paren, names });
      continue;
    }
    if (lang.js && t === 'import' && prev !== '.' && prev !== '?.' && next !== '(') {
      let j = next === '*' && toks[i + 2] === 'as' && kinds[i + 3] === W ? i + 4 : kinds[i + 1] === W && !(next === 'type' && toks[i + 2] !== 'from' && toks[i + 2] !== ',') && (toks[i + 2] === 'from' || toks[i + 2] === ',') ? i + 2 : -1;
      while (j > 0 && j < toks.length && toks[j] !== ';' && !(toks[j] === 'from' && kinds[j + 1] === S)) j++;
      if (j > 0 && toks[j] === 'from') (matchesTarget(unquote(toks[j + 1])) ? modAliases : otherAliases).add(next === '*' ? toks[i + 3] : next);
      else if (next === '{') {
        const cl = closeOf(i + 1, '{', '}');
        if (cl > i + 1 && toks[cl + 1] === 'from' && kinds[cl + 2] === S) {
          const tgt = matchesTarget(unquote(toks[cl + 2])) ? modAliases : otherAliases;
          for (let k = i + 2; k < cl; k++) if (toks[k] === 'default' && toks[k + 1] === 'as' && kinds[k + 2] === W) tgt.add(toks[k + 2]);
        }
      }
    } else if (lang.go && t === 'import') { for (let j = i + 1; j < toks.length && j < i + 400; j++) if (kinds[j] === S) { const sp = unquote(toks[j]), al = kinds[j - 1] === W ? toks[j - 1] : path.posix.basename(sp); if (al !== '_' && al !== '.') (matchesTarget(sp) ? modAliases : otherAliases).add(al); } else if (toks[j] === ')' || (next !== '(' && j >= i + 1 + Number(kinds[i + 1] === W))) break; }
    else if (lang.py && (t === 'from' || (t === 'import' && (!i || lines[i] !== lines[i - 1] || prev === ';')))) {
      let j = i + 1, pfx = '', dots = 0; const ln = lines[i]; if (t === 'from') { while (j < toks.length && lines[j] === ln && toks[j] !== 'import') pfx += toks[j++]; if (toks[j++] !== 'import') continue; while (pfx[dots] === '.') dots++; }
      const base = t === 'from' ? (dots ? (dots === 1 ? './' : '../'.repeat(dots - 1)) : '') + pfx.slice(dots).replaceAll('.', '/') : '', open = toks[j] === '(';
      for (j += Number(open); j < toks.length && (open ? toks[j] !== ')' : lines[j] === ln && toks[j] !== ';'); ) { if (toks[j] === ',') { j++; continue; } let nm = ''; while (j < toks.length && (open || lines[j] === ln) && toks[j] !== 'as' && (kinds[j] === W || toks[j] === '.')) nm += toks[j++]; if (t === 'from' && nm === symbol && (!tf || matchesTarget(base))) return true; const al = toks[j] === 'as' && kinds[j + 1] === W ? (j += 2, toks[j - 1]) : nm.split('.').at(-1), sp = t === 'from' ? (base ? `${base}${base.endsWith('/') ? '' : '/'}${nm}` : nm) : nm.replaceAll('.', '/'); if (al && al !== '*') (matchesTarget(sp) ? modAliases : otherAliases).add(al); if (!nm) j++; }
      i = j - Number(!open); continue;
    }
    if (t === 'let' || t === 'const' || t === 'var') {
      if (lang.js) {
        const sp = kinds[i + 1] === W && toks[i + 2] === '=' ? rhsSpec(i + 3) : null, cl = next === '{' ? closeOf(i + 1, '{', '}') : -1;
        const dsp = cl > i + 1 && toks[cl + 1] === '=' ? rhsSpec(cl + 2) : null, rhsId = cl > i + 1 && toks[cl + 1] === '=' && kinds[cl + 2] === W ? toks[cl + 2] : null;
        if (sp) (matchesTarget(sp) ? modAliases : otherAliases).add(next);
        else if ((dsp && matchesTarget(dsp)) || (rhsId && modAliases.has(rhsId))) for (let k = i + 2; k < cl; k++) if (kinds[k] === W && toks[k] === symbol && (toks[k - 1] === '{' || toks[k - 1] === ',')) return true;
      }
      if (depth >= 1 && !(prev === '(' && toks[i - 2] === 'for')) { const names = collect(i + 1, toks.length, true); if (names.length) (prev === 'if' || prev === 'while' ? pendingBlock : pendingStmt).push({ depth, paren, names }); }
      continue;
    }
    if (kinds[i] !== W || t !== symbol || sites.has(i)) continue;
    if (prev === '.' || prev === '?.') {
      if (lang.rust) continue;
      const o = toks[i - 2];
      if (kinds[i - 2] === W && (o === 'this' || o === 'super' || o === 'self' || o === 'cls' || otherAliases.has(o) || (tf && file === tf && !modAliases.has(o)))) continue;
      return true;
    }
    if (prev === '::') {
      const owner = toks[i - 2], ownerKind = kinds[i - 2];
      if (owner === '>' || (ownerKind === W && isUpper(owner)) || (targetMod && ownerKind === W && !['self', 'super', 'crate', targetMod].includes(owner))) continue;
      return true;
    }
    if (next === ':' && (prev === '{' || prev === ',' || prev === ';' || prev === 'pub' || prev === 'readonly' || (lang.rust && prev === ')'))) continue;
    if (scopes.slice(1).some((s) => s.has(symbol)) || exprScopes.some((s) => i > s.after && s.names.has(symbol))) continue;
    return true;
  }
  return false;
}

function checkSubtraction(ctx, delta, claim) {
  const { base, head, touched } = ctx, violations = [], say = (rule, detail, extra = {}) => violations.push({ reason: 'subtraction-violated', rule, code: rule, detail: `${rule}: ${detail}`, ...extra });
  const targets = (claim.retire ?? claim.retires ?? claim.retireTargets ?? []).map(parseTarget).filter((t) => t.raw);
  const need = Math.max(1, Math.floor(Number(claim.minTokens) || 1)), sees = touched.some((t) => NON_TEST.includes((t.after ?? t.before).cls));
  if ((sees && delta.nonTest > 0) || (sees ? -delta.nonTest : -delta.total) < need) say('subtraction-not-negative', `must add nothing outside tests and remove >= ${need} token(s); non-test ${signed(delta.nonTest)}, total ${signed(delta.total)}`, { nonTest: delta.nonTest, total: delta.total });
  const pBase = [...base].filter(([, e]) => e.cls !== 'test' && e.rec.code), pHead = [...head].filter(([, e]) => e.cls !== 'test' && e.rec.code);
  const unknown = targets.filter(({ file, symbol }) => file ? (!symbol ? ![...base.keys()].some((f) => underPath(f, file)) : !(base.get(file) && (declares(base.get(file).rec, symbol) || base.get(file).rec.ids.includes(fnv(symbol))))) : !pBase.some(([, e]) => declares(e.rec, symbol)));
  if (unknown.length) say('unknown-target', `retire target(s) not at base: ${unknown.map((t) => t.raw).join(', ')}`, { targets: unknown.map((t) => t.raw) });
  const known = targets.filter((t) => !unknown.includes(t)), graph = ctx.imports(), alive = [], referenced = [];
  for (const t of known) {
    if (t.file && !t.symbol) {
      const left = [...head.keys()].filter((f) => underPath(f, t.file)), users = [...graph].filter(([f, ts]) => !underPath(f, t.file) && ts.some((x) => underPath(x, t.file))).map(([f]) => f);
      if (left.length) alive.push(`${t.raw} (${list(left, 3)})`);
      if (users.length) referenced.push(`${t.raw} imported by ${list(users, 3)}`);
      continue;
    }
    const h = fnv(t.symbol), reach = t.file ? new Set([t.file]) : null;
    if (reach) for (let grew = true, r = 0; grew && r < 6; r++) { grew = false; for (const [f, ts] of graph) if (!reach.has(f) && head.get(f)?.rec.wrapper && ts.some((x) => reach.has(x))) { reach.add(f); grew = true; } }
    const left = t.file ? (head.get(t.file) && declares(head.get(t.file).rec, t.symbol) ? [t.file] : []) : pHead.filter(([, e]) => declares(e.rec, t.symbol)).map(([f]) => f);
    const candUsers = reach ? [...graph].filter(([f, ts]) => (reach.has(f) || ts.some((x) => reach.has(x)) || (['.py', '.go'].includes(extOf(t.file)) && f !== t.file && extOf(f) === extOf(t.file))) && head.get(f)?.rec.ids.includes(h)).map(([f]) => f) : pHead.filter(([f, e]) => e.rec.ids.includes(h) && !left.includes(f)).map(([f]) => f);
    const headText = candUsers.length ? ctx.read(candUsers.map((f) => [f, head.get(f)])) : () => '';
    const users = candUsers.filter((f) => hasLiveSymbolRef(headText(head.get(f)), f, t.symbol, t.file, reach));
    if (left.length) alive.push(`${t.raw} (still declared in ${list(left, 3)})`);
    if (users.length) referenced.push(`${t.raw} named by ${list(users, 3)}`);
  }
  if (alive.length) say('retired-not-dead', `still present at head: ${alive.join('; ')}`, { targets: alive });
  if (referenced.length) say('retired-reference', `product code still references retired target(s): ${referenced.join('; ')}`, { targets: referenced });
  const symbolTargets = known.filter((t) => t.symbol);
  if (symbolTargets.length) {
    const baseEntries = [...base].filter(([file, e]) => e.rec.code && symbolTargets.some((t) => (t.file ? t.file === file : declares(e.rec, t.symbol))));
    const changed = touched.filter((t) => t.after?.rec.code);
    const text = ctx.read([...baseEntries, ...changed.flatMap((t) => [t.after, t.before].filter((e) => e?.rec.code).map((e) => [t.file, e]))]);
    const added = new Set();
    for (const t of changed) {
      const now = lexCode(text(t.after), langOfExt(extOf(t.file), text(t.after)));
      const prev = t.before?.rec.code ? lexCode(text(t.before), langOfExt(extOf(t.file), text(t.before))) : null;
      const was = prev ? gramSet(normTokens(prev.toks, prev.kinds)) : new Set();
      for (const g of gramSet(normTokens(now.toks, now.kinds))) if (!was.has(g)) added.add(g);
    }
    const returned = [];
    for (const t of symbolTargets) {
      for (const file of t.file ? [t.file] : pBase.filter(([, e]) => declares(e.rec, t.symbol)).map(([f]) => f)) {
        const body = base.get(file)?.rec.code ? gramSet(declBodyTokens(text(base.get(file)), file, t.symbol)) : new Set();
        if (!body.size) continue;
        const back = [...body].filter((g) => added.has(g)).length;
        if (back / body.size >= 0.5) returned.push(`${t.raw} (${Math.round((100 * back) / body.size)}% of its body)`);
      }
    }
    if (returned.length) say('retired-body-return', `code this change adds repeats a retired declaration: ${returned.join('; ')}`, { targets: returned });
  }
  if (delta.generated.mass > 0) say('generated-write', `adds ${delta.generated.mass} token(s) under generated paths`);
  if (known.length) {
    const moved = new Set(delta.addedExports.map((e) => e.slice(e.lastIndexOf(':') + 1)));
    const unlisted = delta.removedExports.filter((e) => { const f = e.slice(0, e.lastIndexOf(':')), s = e.slice(e.lastIndexOf(':') + 1); return head.get(f)?.cls === 'src' && !moved.has(s) && !known.some((t) => (t.file && !t.symbol && underPath(f, t.file)) || (t.symbol === s && (!t.file || t.file === f))); });
    if (unlisted.length) say('unlisted-removal', `removes export(s) the claim does not retire: ${list(unlisted, 6)}`, { exports: unlisted });
  }
  if (delta.testImports.length) say('test-path-laundering', `product code imports test-classified file(s): ${delta.testImports.map((t) => `${t.file} -> ${t.imports.join(', ')}`).join('; ')}`, { testImports: delta.testImports });
  const manifests = touched.filter((t) => MANIFEST_RE.test(t.file));
  if (manifests.length) {
    const npm = manifests.filter((t) => /(?:^|\/)package\.json$/.test(t.file)), others = manifests.filter((t) => !npm.includes(t));
    const text = ctx.read(npm.flatMap((t) => [t.before, t.after].filter(Boolean).map((e) => [t.file, e])));
    const depsOf = (e) => { try { const p = JSON.parse(text(e)); return new Set(DEP_SECTIONS.flatMap((s) => (p?.[s] && typeof p[s] === 'object' ? Object.keys(p[s]) : []))); } catch { return new Set(); } };
    const added = npm.flatMap((t) => { const was = t.before ? depsOf(t.before) : new Set(); return [...(t.after ? depsOf(t.after) : [])].filter((n) => !was.has(n)); });
    let extra = 0;
    if (others.length) try {
      for (const line of gitText(ctx.repoDir, ['diff', '--no-renames', '--no-color', '--no-ext-diff', ctx.baseSha, ...(ctx.headSha ? [ctx.headSha] : []), '--', ...others.map((t) => t.file)]).split('\n')) {
        if (!line.startsWith('+++') && !line.startsWith('---') && /"[^"]+"\s*:\s*"[\^~>=<0-9*]/.test(line) && !/"(?:name|version|type|main|node)"/.test(line)) extra += line.startsWith('+') ? 1 : line.startsWith('-') ? -1 : 0;
      }
      extra = Math.max(0, extra);
    } catch { extra = 0; }
    if (added.length + extra > 0) say('dependency-added', `adds ${added.length + extra} manifest dependenc${added.length + extra > 1 ? 'ies' : 'y'}${added.length ? ` (${list(added, 5)})` : ''}`, { dependencies: added });
  }
  const escapes = touched.filter((t) => (t.after ?? t.before).cls !== 'test').reduce((sum, t) => sum + (t.after?.rec.escapes ?? 0) - (t.before?.rec.escapes ?? 0), 0);
  if (escapes > 0) say('check-suppressed', `adds ${escapes} type or lint escape(s) to code that stays`);
  return violations;
}

function checkAgnosticism(ctx, policy) {
  // Deleted sides count as base too, so a pure move or rename never reads as growth.
  const files = policy.state === 'configured' ? ctx.touched.filter((t) => agnosticScanned(t.file, policy)) : [];
  if (!files.some((t) => t.after?.rec.code)) return [];
  const text = ctx.read(files.flatMap((t) => [t.before, t.after].filter((e) => e?.rec.code).map((e) => [t.file, e])));
  const hits = (side) => files.flatMap((t) => (t[side]?.rec.code ? agnosticHits(t.file, text(t[side]), policy) : []));
  return agnosticRegressions(hits('before'), hits('after')).map((r) => ({ reason: 'object-coupling', rule: 'object-coupling', code: 'object-coupling', detail: `object-coupling: ${r.kind} "${r.term}" grows ${r.base} -> ${r.head} at ${list(r.sites, 4)}; move it to config (agnosticPolicy.allowPaths) or read it from data`, ...r }));
}

function checkLifecycle(ctx, delta, claim) {
  const { base, head, touched } = ctx, violations = [], say = (rule, detail, extra = {}) => violations.push({ reason: rule, rule, code: rule, detail: `${rule}: ${detail}`, ...extra });
  const domainsAt = (tree) => {
    const e = tree.get('domains.json');
    if (!e) return null;
    try {
      const doc = JSON.parse(ctx.read([['domains.json', e]])(e)), arr = (v) => (Array.isArray(v) ? v : v ? [v] : []).map(String).filter(Boolean);
      return { domains: Object.entries(doc?.domains ?? {}).filter(([, d]) => typeof d?.home === 'string').map(([name, d]) => ({ name, home: d.home, areas: [d.home, ...arr(d.owns)] })), adapters: arr(doc?.adapters) };
    } catch { return null; }
  };
  const baseDom = domainsAt(base);
  if (baseDom) {
    const headDom = domainsAt(head) ?? baseDom, domains = [...baseDom.domains, ...headDom.domains], adapters = [...baseDom.adapters, ...headDom.adapters];
    const domainOf = (f) => domains.find((d) => d.areas.some((a) => scopeCovers(a, f))) ?? null, graph = ctx.imports();
    for (const t of touched) {
      if (t.before || !(t.after?.cls === 'src' && t.after.rec.code) || domainOf(t.file) || adapters.some((a) => scopeCovers(a, t.file))) continue;
      const votes = new Map();
      for (const f of [...(graph.get(t.file) ?? []), ...[...graph].filter(([, ts]) => ts.includes(t.file)).map(([f]) => f)]) { const d = domainOf(f); if (d) votes.set(d, (votes.get(d) ?? 0) + 1); }
      const dom = [...votes].sort((a, b) => b[1] - a[1])[0]?.[0], pkg = inferPackageRoot(t.file);
      const grown = delta.files.filter((f) => f.cls === 'src' && inferPackageRoot(f.file) === pkg).reduce((n, f) => n + f.mass, 0) > 0;
      if (dom) say('misplaced-file', `${t.file} is new outside every domain home, and its imports tie it to domain ${dom.name}: move it under ${dom.home}`, { file: t.file, domain: dom.name, home: dom.home });
      else if (grown && !(claim?.contracts ?? []).length) say('split-tax', `${t.file} adds src mass to ${pkg} outside every domain home in domains.json`, { file: t.file });
    }
  }
  const changedText = ctx.read(touched.flatMap((t) => [t.before, t.after].filter((e) => e?.rec.code).map((e) => [t.file, e])));
  const candidates = new Set(), testRemoved = new Set();
  for (const t of touched) {
    if (!t.before?.rec.code || (t.before.cls !== 'src' && t.before.cls !== 'test')) continue;
    const now = new Set(t.after?.rec.ids ?? []), was = new Set(t.before.rec.ids), dst = t.before.cls === 'src' ? candidates : testRemoved;
    for (const w of changedText(t.before).match(/[A-Za-z_]\w{3,}/g) ?? []) if (!KEYWORDS.has(w) && was.has(fnv(w)) && !now.has(fnv(w))) dst.add(w);
  }
  if (candidates.size) {
    const names = [...candidates].sort().slice(0, MAX_ZOMBIE_CANDIDATES), hashes = new Set(names.map(fnv));
    const pick = (tree, withData) => [...tree].filter(([f, e]) => (e.cls === 'src' && e.rec.code && e.rec.ids.some((h) => hashes.has(h))) || (withData && e.cls === 'data' && e.rec.lines < 5000 && !MANIFEST_RE.test(f) && !NON_LIVE_DATA_RE.test(f)));
    const baseFiles = pick(base, false), rawHeadFiles = pick(head, true), text = ctx.read([...baseFiles, ...rawHeadFiles]);
    const headFiles = rawHeadFiles.filter(([f, e]) => e.cls !== 'data' || !isDeclarativeSchemaDoc(f, text(e)));
    const retired = new Set((claim?.retire ?? claim?.retires ?? []).map((r) => parseTarget(r).symbol).filter(Boolean));
    let srcEntries, srcText;
    const hasStringRead = (sym) => {
      srcEntries ??= [...head].filter(([, e]) => e.cls === 'src' && e.rec.code); srcText ??= ctx.read(srcEntries);
      return srcEntries.some(([f, e]) => { const body = srcText(e); if (!body.includes(sym)) return false; const { toks, kinds } = lexCode(body, langOfExt(extOf(f), body)); return toks.some((tok, i) => kinds[i] === S && toks[i + 1] !== ':' && unquote(tok) === sym); });
    };
    const tally = (files, word, key) => files.reduce((acc, [, e]) => { const body = text(e), k = body.match(key)?.length ?? 0; return { keys: acc.keys + k, reads: acc.reads + (e.cls === 'src' ? Math.max(0, (body.match(word)?.length ?? 0) - k) : 0) }; }, { reads: 0, keys: 0 });
    const zombies = names.filter((name) => {
      const word = new RegExp(`\\b${escapeRe(name)}\\b`, 'g'), key = new RegExp(`(?:^|[{,(;])[ \\t]*(?:readonly[ \\t]+)?["']?${escapeRe(name)}["']?[ \\t]*\\??[ \\t]*:(?!:)`, 'gm');
      if (tally(baseFiles.filter(([, e]) => e.rec.ids.includes(fnv(name))), word, key).reads < 1) return false;
      const now = tally(headFiles.filter(([, e]) => e.cls === 'data' || e.rec.ids.includes(fnv(name))), word, key);
      return now.reads === 0 && now.keys > 0 && !hasStringRead(name);
    });
    if (zombies.length) {
      say('zombie-declaration', `${list(zombies, 5)} lost its last src read but is still declared as a property, type member or data key`, { symbols: zombies });
      const codeleted = zombies.filter((n) => testRemoved.has(n) && !retired.has(n));
      if (codeleted.length) say('witness-codeleted', `test witnessing ${list(codeleted, 5)} was deleted with its reader while declaration stays`, { symbols: codeleted });
    }
  }
  if (Number.isFinite(claim?.testBudget) && delta.test.lines > claim.testBudget) say('test-budget-exceeded', `adds ${delta.test.lines} test line(s), budget ${claim.testBudget}`, { lines: delta.test.lines, budget: claim.testBudget });
  if (claim?.retireTests) {
    const listed = (claim.retire ?? []).map((r) => parseTarget(r).file).filter(Boolean);
    const added = touched.filter((t) => t.status === 'A' && t.after.cls === 'test').map((t) => t.file);
    const lost = touched.filter((t) => t.status === 'D' && t.before.cls === 'test' && !listed.some((f) => underPath(t.file, f) || scopeCovers(f, t.file))).map((t) => t.file);
    if (added.length) say('test-added-in-retire', `adds test file(s): ${list(added, 4)}`, { files: added });
    if (delta.test.mass >= 0) say('subtraction-not-negative', `test retirement must shrink test mass; got ${signed(delta.test.mass)}`, { test: delta.test.mass });
    if (lost.length) say('unlisted-test-removal', `deletes unlisted test file(s): ${list(lost, 4)}`, { files: lost });
  }
  return violations;
}

// ---- Object agnosticism: forbidden literals, key prefixes and role enums declared by the target repo itself.
// Policy lives only in `<stateDir>/config.json` `agnosticPolicy`, in one of three states: `configured` (any term),
// `exempt` (`"exempt": true`, for domain-free libraries) or `unconfigured`, which every surface reports. Comments never count;
// identifiers and string literals do, matched on case-folded camel/snake/kebab segments so `ALICE`, `aliceId` and
// `"alice-bot"` all hit `alice`. A literal matches anywhere in a token, a key prefix at its start, a role enum whole.
const AGNOSTIC_ALLOW = ['**/config/**', '**/configs/**', '**/seed/**', '**/seeds/**', '**/fixtures/**'];
const AGNOSTIC_KINDS = [['literal', 'forbiddenLiterals'], ['key-prefix', 'forbiddenKeyPrefixes'], ['role-enum', 'forbiddenRoleEnums']];
const segmentsOf = (s) => String(s).replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
export function readAgnosticPolicy(stateDir) {
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(path.join(stateDir, 'config.json'), 'utf8'))?.agnosticPolicy ?? null; } catch { /* unconfigured */ }
  const strings = (v) => [...new Set((Array.isArray(v) ? v : []).map((t) => String(t).trim()).filter(Boolean))];
  const terms = AGNOSTIC_KINDS.flatMap(([kind, key]) => strings(raw?.[key]).map((term) => ({ kind, term, segs: segmentsOf(term) })).filter((t) => t.segs.length));
  const state = terms.length ? 'configured' : raw?.exempt === true ? 'exempt' : 'unconfigured';
  const notice = state === 'unconfigured' ? 'unconfigured: populate .warp/config.json agnosticPolicy terms or set "exempt": true for domain-free libraries' : null;
  return { state, notice, terms, allowPaths: Array.isArray(raw?.allowPaths) ? strings(raw.allowPaths) : AGNOSTIC_ALLOW };
}
const agnosticScanned = (file, policy) => classifyPath(file) === 'src' && !policy.allowPaths.some((p) => scopeCovers(p, file));
function agnosticHits(file, text, policy) {
  const lang = langOfExt(extOf(file), text);
  if (!lang.code || !agnosticScanned(file, policy)) return [];
  const { toks, kinds, lines } = lexCode(text, lang), hits = [];
  for (let i = 0; i < toks.length; i++) {
    if (kinds[i] !== W && kinds[i] !== S) continue;
    const segs = segmentsOf(kinds[i] === S ? unquote(toks[i]) : toks[i]), flat = ` ${segs.join(' ')} `;
    for (const { kind, term, segs: t } of policy.terms) {
      const want = ` ${t.join(' ')} `;
      if (kind === 'literal' ? flat.includes(want) : kind === 'key-prefix' ? flat.startsWith(want) : flat === want) hits.push({ file, line: lines[i], kind, term });
    }
  }
  return hits;
}
/** Per-(kind, term) count ratchet: every hit of a key whose count grew from `before` to `after` is a regression site. */
function agnosticRegressions(before, after) {
  const count = (hits) => hits.reduce((m, h) => m.set(`${h.kind}\0${h.term}`, (m.get(`${h.kind}\0${h.term}`) ?? 0) + 1), new Map()), was = count(before), now = count(after);
  return [...now].filter(([k, n]) => n > (was.get(k) ?? 0)).map(([k, n]) => {
    const [kind, term] = k.split('\0');
    return { kind, term, base: was.get(k) ?? 0, head: n, sites: after.filter((h) => h.kind === kind && h.term === term).map((h) => `${h.file}:${h.line}`) };
  });
}
function agnosticTreeHits(repoDir, commitSha, policy) {
  const wanted = (file) => !SKIP_PATH.test(file) && agnosticScanned(file, policy);
  if (commitSha) {
    const entries = listCommitTree(repoDir, commitSha).filter((e) => e.mode.startsWith('100') && wanted(e.file)), texts = readBlobs(repoDir, [...new Set(entries.map((e) => e.sha))]);
    return entries.flatMap((e) => (texts.has(e.sha) ? agnosticHits(e.file, texts.get(e.sha), policy) : []));
  }
  let listed;
  try { listed = gitText(repoDir, ['ls-files', '-co', '--exclude-standard', '-z']).split('\0').filter(Boolean); } catch { listed = walkFiles(repoDir); }
  return [...new Set(listed)].filter(wanted).flatMap((file) => {
    try { const buf = fs.readFileSync(path.join(repoDir, file)); return buf.includes(0) ? [] : agnosticHits(file, buf.toString('utf8'), policy); } catch { return []; }
  });
}
/** Whole-tree scan (`commitSha` or the worktree) ratcheted against `baseSha`; without a base every hit is a regression. */
export function scanObjectAgnosticism(repoDir, { stateDir = path.join(repoDir, '.warp'), policy = readAgnosticPolicy(stateDir), commitSha = null, baseSha = null } = {}) {
  const status = { state: policy.state, configured: policy.state === 'configured', exempt: policy.state === 'exempt', notice: policy.notice };
  if (!status.configured) return { ...status, hits: [], baseHits: 0, regressions: [] };
  const hits = agnosticTreeHits(repoDir, commitSha ? resolveCommit(repoDir, commitSha) : null, policy), base = baseSha ? agnosticTreeHits(repoDir, resolveCommit(repoDir, baseSha), policy) : [];
  return { ...status, hits, baseHits: base.length, regressions: agnosticRegressions(base, hits) };
}

export function evaluateEntropyGate(repoDir, { baseSha, headSha = null, claim = null, stateDir = null } = {}) {
  const ctx = openContext(repoDir, { baseSha, headSha, stateDir }), delta = computeDelta(ctx);
  const active = Boolean(claim?.subtract) || (claim?.retire ?? claim?.retires ?? claim?.retireTargets ?? []).length > 0;
  const sub = active ? checkSubtraction(ctx, delta, claim) : [], violations = [...sub, ...checkLifecycle(ctx, delta, claim), ...checkAgnosticism(ctx, readAgnosticPolicy(stateDir ?? path.join(repoDir, '.warp')))], alarms = [];
  const alarm = (kind, detail, extra = {}) => alarms.push({ kind, detail: `ENTROPY ${kind}: ${detail}`, summary: `ENTROPY ${kind}: ${detail}`, ...extra });
  if (delta.newWrappers.length) alarm('wrapper-added', `adds ${delta.newWrappers.length} re-export-only file(s) (${list(delta.newWrappers, 3)})`, { files: delta.newWrappers });
  if (delta.orphaned.length) alarm('orphaned-export', `${delta.orphaned.length} export(s) lost their last product user (${list(delta.orphaned.map((o) => `${o.file}:${o.symbol}`), 3)})`, { targets: delta.orphaned });
  const regexFiles = delta.files.filter((f) => f.cls === 'src' && f.regexes > 0);
  if (regexFiles.length) alarm('regex-added', `adds ${regexFiles.reduce((n, f) => n + f.regexes, 0)} regex literal(s) (${list(regexFiles.map((f) => `${f.file} +${f.regexes}`), 3)})`, { files: regexFiles.map((f) => f.file) });
  return { ok: violations.length === 0, reason: violations[0]?.reason ?? null, detail: violations.map((v) => v.detail).join('\n'), violations, alarms, delta, subtraction: { active, ok: sub.length === 0, rules: sub.map((v) => v.rule), violations: sub } };
}

const CONTEXT_FILES = ['AGENTS.md', ...hosts.context, 'SKILL.md', '.warp/NORTH_STAR.md', '.self-loop/NORTH_STAR.md'];
const LEGACY_SCRIPT = /\bself-loop-release\b|\b(?:call|lead-guard|gated-push|owner-words)\.mjs\b|\.warp-loop\b|\.t3\/projects\b/g;
const NO_CAP = /\b(?:no|zero)\s+`?<\s*500`?(?:\s*L|-line)?\b|\b(?:no|zero)\s+500[- ]line\b/i;
const CAP = /<\s*500(?:\s*L\b|\s*lines?\b|\s*-line\b|(?=\s|$|[.,;)]))|不超过\s*500\s*行|(?:under|at most|max(?:imum)?)\s+500\s+lines/i;
const DO_NOT_COMMIT = /\b(?:do not|don't|never)\s+(?:git\s+)?commit\b|不要提交/i;
const MUST_COMMIT = /\b(?:must|always|then|required)\b[^.\n]*\bgit commit\b|\bgit commit\b[^.\n]*\b(?:must|required|mandatory)\b/i;
const BUILDER_OVERRIDE = /\bbuilder[^.\n]*\b(?:commit|override|over lead|follow this pack)\b/i;

export function scanContextHygiene(repoDir, { extraFiles = [] } = {}) {
  const root = path.resolve(repoDir), exists = (rel) => fs.existsSync(path.resolve(root, rel));
  const skills = walkFiles(path.join(root, 'skills'), IGNORED_DIRS, 6).filter((f) => path.posix.basename(f) === 'SKILL.md').map((f) => `skills/${f}`);
  const briefs = ['', '.warp'].flatMap((d) => { try { return fs.readdirSync(path.join(root, d), { withFileTypes: true }); } catch { return []; } }).filter((e) => e.isFile() && /brief[^/]*\.md$/i.test(e.name)).map((e) => (e.parentPath === root ? e.name : `.warp/${e.name}`));
  const scannedFiles = [...new Set([...CONTEXT_FILES, ...skills, ...briefs, ...extraFiles.map((f) => slashed(path.relative(root, path.resolve(root, f))))])].filter((f) => fs.statSync(path.join(root, f), { throwIfNoEntry: false })?.isFile()).sort();
  const issues = [], add = (kind, file, line, detail) => issues.push({ kind, file, line, detail });
  const rows = new Map(scannedFiles.map((f) => [f, fs.readFileSync(path.join(root, f), 'utf8').split('\n')]));
  const first = (file, fn) => rows.get(file).findIndex(fn) + 1, having = (fn) => [...rows].filter(([, ls]) => ls.some(fn)).map(([f]) => f);
  for (const [file, ls] of rows) {
    const dir = path.posix.dirname(file);
    ls.forEach((line, i) => {
      for (const m of line.matchAll(/\/home\/[^\s`'"()<>\[\],;*]+/g)) if (!fs.existsSync(m[0].replace(/[.:]+$/, ''))) add('dead-path', file, i + 1, `${m[0].replace(/[.:]+$/, '')} does not exist on this machine`);
      for (const m of line.matchAll(LEGACY_SCRIPT)) add('legacy-script', file, i + 1, `${m[0]} is a retired script; use self-loop`);
      for (const m of line.matchAll(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g)) if (![m[1].trim(), `${m[1].trim()}.md`].some((n) => exists(path.posix.join(dir, n)) || exists(n))) add('dangling-link', file, i + 1, `[[${m[1].trim()}]] resolves to no file`);
      for (const m of line.matchAll(/(?:^|\s)@((?:~\/|\/|\.{1,2}\/)?[\w.\/-]+\.md)\b/g)) {
        const ref = m[1].startsWith('~/') ? path.join(os.homedir(), m[1].slice(2)) : m[1];
        if (!(path.isAbsolute(ref) ? fs.existsSync(ref) : exists(path.posix.join(dir, ref)) || exists(ref))) add('dangling-import', file, i + 1, `@${m[1]} resolves to no file`);
      }
    });
    if (briefs.includes(file)) add('shadow-brief', file, 1, `${file} shadows the dispatch pack; builders read .warp/dispatch/<claim>.builder.md only`);
  }
  const hasCap = (l) => !NO_CAP.test(l) && CAP.test(l), noCap = having((l) => NO_CAP.test(l)), cap = having(hasCap), against = noCap.find((x) => cap.some((y) => y !== x));
  if (against) add('conflicting-rules', against, first(against, (l) => NO_CAP.test(l)), `"No <500L file-size gates" in ${against} contradicts a 500-line cap in ${cap.filter((f) => f !== against).join(', ')}`);
  else for (const f of cap) add('conflicting-rules', f, first(f, hasCap), `500-line file cap in ${f} conflicts with self-loop token-mass & completeness design (D-NO-500L)`);
  const doNot = having((l) => DO_NOT_COMMIT.test(l) && !BUILDER_OVERRIDE.test(l)), must = having((l) => MUST_COMMIT.test(l));
  if (doNot.length && must.length && !having((l) => BUILDER_OVERRIDE.test(l)).length) add('conflicting-rules', doNot[0], first(doNot[0], (l) => DO_NOT_COMMIT.test(l)), `"do not commit" in ${doNot.join(', ')} contradicts a mandatory git commit in ${must.join(', ')} and no builder override says which wins`);
  return { ok: issues.length === 0, issues: issues.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line)), scannedFiles };
}
