// Layer 1 · Lifecycle debt: the entropy sensor and the cleanliness readout, in any language.
// Mass is counted in tokens with comments, whitespace and delimiters weighing nothing, so joining lines,
// reformatting or dropping semicolons moves nothing; the words and punctuation runs inside a string, a
// data file or a document count, so code moved there weighs at least what it weighed. Every measurement
// is a pure function of a blob, cached by blob SHA: a commit costs its diff. Clones are runs of lexemes
// a change adds that another file already holds; the subtraction contract is checked on the same scans.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  classifyPath, cleanGitEnv, inferPackageRoot, isCodeFilePath, isTestFilePath, readBlobs, scopeCovers, sha256,
} from './schema.mjs';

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

// ---------------------------------------------------------------------------------------------
// The meter: one state-machine lexer per language family.

const JS_EXT = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts']);
const TS_EXT = new Set(['.ts', '.tsx', '.mts', '.cts']);
const SLASH_EXT = new Set([...JS_EXT, '.go', '.rs', '.swift', '.java', '.kt', '.kts', '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.scala',
  '.php', '.dart', '.m', '.mm', '.proto', '.scss', '.less', '.groovy', '.gradle']);
const HASH_EXT = new Set(['.py', '.rb', '.sh', '.bash', '.zsh', '.pl', '.r', '.ex', '.exs']);
// Never measured: lockfiles, binaries, minified bundles and the kernel's own state.
const SKIP_PATH = /(?:^|\/)(?:\.git|\.warp|node_modules)\/|(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|go\.sum|poetry\.lock|Package\.resolved|composer\.lock|Gemfile\.lock)$|\.(?:min\.[cm]?js|map|png|jpe?g|gif|webp|ico|icns|bmp|pdf|zip|gz|tgz|bz2|xz|7z|jar|war|woff2?|ttf|otf|eot|mp[34]|mov|wav|ogg|wasm|so|dylib|dll|exe|bin|sqlite|db|psd|ai|sketch|drawio|excalidraw|svg|lockb)$/i;
const MAX_LEXED_BYTES = 2 * 1024 * 1024; // larger text is weighed by size: one token per 4 bytes
const K = 32; // lexemes in one fingerprint: a shorter shared run is an idiom, not a copy
const SAMPLE_MASK = 7; // a fingerprint is kept when its low 3 bits are 0: one in 8
const CLONE_RUN = 400; // an added exact run this long that another file holds is refused
const CLONE_ALARM = 128; // ... and said from here up
const BODY_GRAM = 8;
const MAX_TARGETS = 25;

const W = 1; // word
const N = 2; // number
const O = 3; // operator
const D = 4; // delimiter: { } ( ) [ ] ; , .
const S = 5; // string or template literal
const R = 6; // regex literal

const OPS = new Set(['>>>=', '...', '===', '!==', '**=', '<<=', '>>=', '>>>', '&&=', '||=', '??=', '<=>', '=>', '==', '!=', '<=', '>=',
  '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '**', '<<', '>>', '::', '->', ':=']);
const REGEX_WORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
const KEYWORDS = new Set(('break case catch class const continue debugger default delete do else export extends finally for function if import in '
  + 'instanceof new return super switch this throw try typeof var void while with yield let static async await of as interface type enum '
  + 'implements private protected public readonly declare namespace module abstract true false null undefined def elif lambda pass raise '
  + 'from not and or is None True False fn pub impl struct mut use match func go defer chan map package range select fun val when object '
  + 'except finally assert self nil').split(' '));
const DECLARATORS = new Set(['function', 'class', 'const', 'let', 'var', 'interface', 'type', 'enum', 'namespace', 'fn', 'struct', 'trait',
  'func', 'def', 'mod', 'static', 'protocol', 'actor', 'typealias', 'record', 'object', 'fun', 'val', 'union']);
// What a guard is, per language: the statements that refuse bad input or handle a failure.
const GUARD_WORDS = { brace: new Set(['throw', 'catch']), go: new Set(['panic']), rust: new Set(['panic']), py: new Set(['raise', 'except', 'assert']), rb: new Set(['raise', 'rescue']), sh: new Set() };
const SUPPORT_NAME = /^(?:create|make|build|setup|mock|fake|stub|with|scripted|spawn|start|open)[A-Z_$]/;
const ESCAPE_RE = /@ts-(?:ignore|expect-error|nocheck)|eslint-disable|# type: ignore|# noqa|#\[allow\(|\/\/\s?nolint/g;
const FOREIGN_EXPORT = {
  '.rs': /^\s*pub(?:\([^)]*\))?\s+(?:(?:async|unsafe|const|extern\s+"[^"]*")\s+)*(?:fn|struct|enum|trait|type|const|static|mod)\s+([A-Za-z_]\w*)/gm,
  '.swift': /^\s*(?:public|open)\s+(?:(?:static|final|override|class(?=\s+func))\s+)*(?:func|class|struct|enum|protocol|var|let|typealias|actor)\s+([A-Za-z_]\w*)/gm,
  '.java': /^\s*public\s+(?:(?:static|final|abstract|sealed)\s+)*(?:class|interface|enum|record)\s+([A-Za-z_]\w*)/gm,
  '.kt': /^(?:public\s+|internal\s+)?(?:(?:data|sealed|abstract|open|inline|suspend)\s+)*(?:fun|class|object|interface|val|var)\s+([A-Za-z_]\w*)/gm,
};

const slashed = (file) => String(file ?? '').replaceAll('\\', '/').replace(/^\.\//, '');
const extOf = (file) => path.posix.extname(file).toLowerCase();
const isWordCode = (c) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36 || c > 127;
const fnv = (s) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
};
const fmix = (h) => {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
};
const signed = (n) => (n > 0 ? '+' : '') + n;
const list = (items, n = 4) => items.slice(0, n).join(', ') + (items.length > n ? ` +${items.length - n}` : '');

function langOf(ext, text) {
  if (JS_EXT.has(ext)) return { code: true, slash: true, js: true, ts: TS_EXT.has(ext), ext, guards: GUARD_WORDS.brace };
  if (ext === '.go') return { code: true, slash: true, go: true, ext, guards: GUARD_WORDS.go };
  if (ext === '.rs') return { code: true, slash: true, rust: true, ext, guards: GUARD_WORDS.rust };
  if (SLASH_EXT.has(ext)) return { code: true, slash: true, ext, guards: GUARD_WORDS.brace };
  if (ext === '.py') return { code: true, hash: true, py: true, ext, guards: GUARD_WORDS.py };
  if (HASH_EXT.has(ext)) return { code: true, hash: true, ext, guards: ext === '.rb' ? GUARD_WORDS.rb : GUARD_WORDS.sh };
  if (ext === '.css') return { code: true, block: true, ext, guards: GUARD_WORDS.sh };
  if (ext === '.sql') return { code: true, block: true, dash: true, ext, guards: GUARD_WORDS.sh };
  if (!ext) { // an extensionless script: JavaScript unless its shebang says otherwise
    const nl = text.indexOf('\n');
    const first = text.slice(0, nl < 0 ? 200 : Math.min(nl, 200));
    if (first.startsWith('#!') && !/\b(?:node|deno|bun)\b/.test(first)) return { code: true, hash: true, ext, guards: GUARD_WORDS.sh };
    return { code: true, slash: true, js: true, ext, guards: GUARD_WORDS.brace };
  }
  return { code: false, ext };
}

// Words and punctuation runs inside a literal: code pasted into a string keeps its weight.
function innerRuns(text, from, to) {
  let runs = 0;
  for (let j = from, run = 0; j < to; j++) { // run: 0 space, 1 word, 2 punctuation
    const s = text.charCodeAt(j);
    if (s === 92) { j++; run = 0; continue; }
    const kind = s <= 32 ? 0 : isWordCode(s) ? 1 : 2;
    if (kind && kind !== run) runs++;
    run = kind;
  }
  return runs;
}

function lexCode(text, lang) {
  const toks = [];
  const kinds = [];
  const wts = [];
  const lines = [];
  const n = text.length;
  let line = 1;
  let regexes = 0;
  const push = (t, k, w) => { toks.push(t); kinds.push(k); wts.push(w); lines.push(line); };
  const eol = (from) => { const at = text.indexOf('\n', from); return at < 0 ? n : at; };
  const advance = (from, to) => { for (let k = from; k < to; k++) if (text.charCodeAt(k) === 10) line++; return to; };
  const simpleString = (i, q) => {
    let j = i + 1;
    while (j < n) {
      const s = text.charCodeAt(j);
      if (s === 92) { j += 2; continue; }
      if (s === q) return j + 1;
      if (s === 10) return j;
      j++;
    }
    return n;
  };
  const template = (i) => {
    let j = i + 1;
    while (j < n) {
      const s = text.charCodeAt(j);
      if (s === 92) { j += 2; continue; }
      if (s === 96) return j + 1;
      if (s === 36 && text.charCodeAt(j + 1) === 123) { j = expression(j + 2); continue; }
      j++;
    }
    return n;
  };
  const expression = (j) => {
    for (let depth = 1; j < n;) {
      const s = text.charCodeAt(j);
      if (s === 34 || s === 39) { j = simpleString(j, s); continue; }
      if (s === 96) { j = template(j); continue; }
      if (s === 47 && text.charCodeAt(j + 1) === 47) { j = eol(j); continue; }
      if (s === 47 && text.charCodeAt(j + 1) === 42) { const end = text.indexOf('*/', j + 2); j = end < 0 ? n : end + 2; continue; }
      if (s === 123) depth++;
      else if (s === 125 && --depth === 0) return j + 1;
      j++;
    }
    return n;
  };
  const regexMayStart = () => {
    if (!toks.length) return true;
    const k = kinds.at(-1);
    const t = toks.at(-1);
    if (k === O) return t !== '++' && t !== '--';
    if (k === D) return '([{,;}'.includes(t);
    return k === W && REGEX_WORDS.has(t);
  };
  let i = 0;
  if (text.startsWith('#!')) i = eol(0);
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 10) { line++; i++; continue; }
    if (c <= 32) { i++; continue; }
    const d = text.charCodeAt(i + 1);
    if ((lang.slash || lang.block) && c === 47 && d === 42) {
      const end = text.indexOf('*/', i + 2);
      i = advance(i, end < 0 ? n : end + 2);
      continue;
    }
    if (lang.slash && c === 47 && d === 47) { i = eol(i); continue; }
    if (lang.hash && c === 35 && (lang.py || i === 0 || text.charCodeAt(i - 1) <= 32)) { i = eol(i); continue; }
    if (lang.dash && c === 45 && d === 45) { i = eol(i); continue; }
    if (lang.js && c === 47 && regexMayStart()) {
      let j = i + 1;
      for (let cls = false; j < n && text.charCodeAt(j) !== 10; j++) {
        const r = text.charCodeAt(j);
        if (r === 92) j++;
        else if (r === 91) cls = true;
        else if (r === 93) cls = false;
        else if (r === 47 && !cls) break;
      }
      if (j < n && text.charCodeAt(j) === 47 && j > i + 1) {
        let end = j + 1;
        while (end < n && /[a-z]/i.test(text[end])) end++;
        push(text.slice(i, end), R, 1 + innerRuns(text, i + 1, j));
        regexes++;
        i = end;
        continue;
      }
    }
    if (c === 34 || c === 39 || c === 96) {
      if (lang.rust && c === 39 && isWordCode(d) && text.charCodeAt(i + 2) !== 39) { i++; continue; } // a lifetime, not a char
      let end;
      let open = 1;
      if (lang.py && d === c && text.charCodeAt(i + 2) === c) {
        const close = text.indexOf(text.slice(i, i + 3), i + 3);
        end = close < 0 ? n : close + 3;
        open = 3;
      } else if (c === 96 && lang.js) end = template(i);
      else if (c === 96) { const close = text.indexOf('`', i + 1); end = close < 0 ? n : close + 1; } else end = simpleString(i, c);
      const closed = end <= n && end - open > i && text.charCodeAt(end - 1) === c;
      push(text.slice(i, end), S, 1 + innerRuns(text, i + open, closed ? end - open : end));
      i = advance(i, end);
      continue;
    }
    if (c >= 48 && c <= 57) {
      let j = i + 1;
      while (j < n) {
        const s = text.charCodeAt(j);
        if (isWordCode(s) || (s === 46 && text.charCodeAt(j + 1) >= 48 && text.charCodeAt(j + 1) <= 57)) j++;
        else break;
      }
      push(text.slice(i, j), N, 1);
      i = j;
      continue;
    }
    if (isWordCode(c)) {
      let j = i + 1;
      while (j < n && isWordCode(text.charCodeAt(j))) j++;
      push(text.slice(i, j), W, 1);
      i = j;
      continue;
    }
    if (c === 46 && d === 46 && text.charCodeAt(i + 2) === 46) { push('...', O, 1); i += 3; continue; }
    if (c === 123 || c === 125 || c === 40 || c === 41 || c === 91 || c === 93 || c === 59 || c === 44 || c === 46) {
      push(text[i], D, 0);
      i++;
      continue;
    }
    let tok = text[i];
    for (const len of [4, 3, 2]) {
      const cand = text.slice(i, i + len);
      if (OPS.has(cand) || (lang.py && cand === '//')) { tok = cand; break; }
    }
    push(tok, O, 1);
    i += tok.length;
  }
  return { toks, kinds, wts, lines, regexes };
}

const PROSE = /[぀-ヿ㐀-鿿]|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]+/gu;

/**
 * Lexemes for clone runs, in the unit the 400-lexeme gate was calibrated in (the round-2 court): a name or
 * a literal is one lexeme, each operator character is one (`===` is three), and `;` / `,` are dropped so
 * they never decide whether two runs match.
 */
function cloneLexemes({ toks, kinds }, alpha = false) {
  const out = [];
  for (let i = 0; i < toks.length; i++) {
    const k = kinds[i];
    const t = toks[i];
    if (k === D && (t === ';' || t === ',')) continue;
    if (k === O && t.length > 1) for (const ch of t) out.push(ch);
    else if (!alpha) out.push(t);
    else out.push(k === W ? (KEYWORDS.has(t) ? t : 'I') : k === N ? 'N' : k === S ? 'S' : k === R ? 'R' : t);
  }
  return out;
}

/** The same lexemes with every name, string, number and regex replaced by its class: a copy that only renames. */
const alphaLexemes = (lexed) => cloneLexemes(lexed, true);

/** Every `k`-gram of a lexeme stream as a 32-bit hash, in order. */
function grams(lexemes, k = K) {
  const count = lexemes.length - k + 1;
  if (count <= 0) return new Uint32Array(0);
  const hashes = new Uint32Array(lexemes.length);
  for (let i = 0; i < lexemes.length; i++) hashes[i] = fnv(lexemes[i]);
  const out = new Uint32Array(count);
  let top = 1;
  for (let i = 1; i < k; i++) top = Math.imul(top, 0x01000193);
  let h = 0;
  for (let i = 0; i < k; i++) h = (Math.imul(h, 0x01000193) + hashes[i]) | 0;
  out[0] = fmix(h);
  for (let i = k; i < hashes.length; i++) {
    h = (Math.imul(h - Math.imul(hashes[i - k], top), 0x01000193) + hashes[i]) | 0;
    out[i - k + 1] = fmix(h);
  }
  return out;
}

const sampled = (all) => {
  const keep = new Set();
  for (const g of all) if ((g & SAMPLE_MASK) === 0) keep.add(g);
  return Uint32Array.from(keep);
};

const unquote = (literal) => literal.replace(/^[`'"]|[`'"]$/g, '');

/** The condition a guard enforces, with names alpha-normalised: renaming a variable keeps the guard. */
function normalizePredicate(toks, kinds, from, to) {
  const out = [];
  for (let k = from; k < to && out.length < 48; k++) {
    if (kinds[k] === D && (toks[k] === ';' || toks[k] === ',')) continue;
    out.push(kinds[k] === W ? (KEYWORDS.has(toks[k]) ? toks[k] : 'I') : kinds[k] === S ? 'S' : kinds[k] === R ? 'R' : toks[k]);
  }
  while (out[0] === '(' && out.at(-1) === ')') { out.shift(); out.pop(); }
  return out.join(' ');
}

function guardPredicate(lexed, i) {
  const { toks, kinds, lines } = lexed;
  const word = toks[i];
  if (word === 'catch' || word === 'except' || word === 'rescue') {
    let end = i + 1;
    let depth = 0;
    for (; end < toks.length && end < i + 24; end++) {
      if (toks[end] === '{') depth++;
      if (depth && toks[end] === '}' && --depth === 0) break;
      if (depth > 0 && end > i + 12) break;
    }
    return `${word} ${normalizePredicate(toks, kinds, i + 1, end)}`;
  }
  let j = i - 1;
  if (toks[j] === '{') j--;
  if (toks[j] === ')') {
    let k = j;
    for (let depth = 0; k >= 0; k--) {
      if (toks[k] === ')') depth++;
      else if (toks[k] === '(' && --depth === 0) break;
    }
    if (k > 0 && ['if', 'elif', 'while', 'unless'].includes(toks[k - 1])) return `if ${normalizePredicate(toks, kinds, k + 1, j)}`;
  }
  // `if cond:` (Python), `if err != nil {` (Go), `if !ok {` (Rust, Swift): the condition sits on the line of the `if`.
  const stop = toks[j] === ':' ? j : j + 1;
  for (let k = j; k >= 0 && k > i - 40 && lines[k] >= lines[Math.max(0, j)] - 2; k--) {
    if (['if', 'elif', 'unless', 'guard'].includes(toks[k]) && kinds[k] === W) return `if ${normalizePredicate(toks, kinds, k + 1, stop)}`;
    if (toks[k] === ';' || toks[k] === '}' || (toks[k] === '{' && k !== j + 1 && k < j)) break;
  }
  let end = i + 1;
  for (let depth = 0; end < toks.length && end < i + 40; end++) {
    const t = toks[end];
    if (t === '(' || t === '[' || t === '{') depth++;
    else if (t === ')' || t === ']' || t === '}') { if (--depth < 0) break; } else if (!depth && (t === ';' || lines[end] !== lines[end - 1])) break;
  }
  return `${word} ${normalizePredicate(toks, kinds, i + 1, end)}`;
}

/** Top-level structure of a brace language: declarations, exports, imports, guards and re-export glue. */
function braceSurface(lexed, lang, text) {
  const { toks, kinds, wts } = lexed;
  const exports = new Set();
  const decls = new Set();
  const imports = [];
  const guards = [];
  const support = new Set();
  const reexportSpecs = new Set();
  let reexports = 0;
  let glue = 0;
  let depth = 0;
  let current = '';
  const weigh = (from, to) => { for (let k = from; k <= to && k < toks.length; k++) glue += wts[k]; };
  const fromAt = (k) => (toks[k] === 'from' && kinds[k + 1] === S ? k + 1 : -1);
  const addExport = (name, declarator) => {
    if (!name || !/^[\w$]+$/.test(name)) return;
    exports.add(name);
    if (declarator === 'class' || SUPPORT_NAME.test(name)) support.add(name);
  };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const k = kinds[i];
    if (k === D) {
      if (t === '{') depth++;
      else if (t === '}') depth = Math.max(0, depth - 1);
      continue;
    }
    if (k !== W) continue;
    const prev = toks[i - 1];
    if (prev === '.' || prev === '?.') continue;
    if ((t === 'require' || t === 'import') && toks[i + 1] === '(' && kinds[i + 2] === S) imports.push(unquote(toks[i + 2]));
    if (lang.guards.has(t) || (t === 'guard' && lang.ext === '.swift')) guards.push([depth ? current : '', guardPredicate(lexed, i).slice(0, 200)]);
    if (depth !== 0) continue;
    if (lang.js && t === 'import' && toks[i + 1] !== '(' && toks[i + 1] !== '.') {
      let end = -1;
      for (let j = i + 1; j < toks.length && j < i + 400; j++) {
        if (kinds[j] === S) { end = j; break; }
        if (toks[j] === ';' || (kinds[j] === W && j > i + 1 && (toks[j] === 'import' || toks[j] === 'export') && toks[j - 1] !== '{')) break;
      }
      if (end >= 0) {
        imports.push(unquote(toks[end]));
        reexportSpecs.add(unquote(toks[end]));
        weigh(i, end);
      }
      continue;
    }
    if (lang.go && t === 'import') {
      for (let j = i + 1; j < toks.length && j < i + 400; j++) {
        if (kinds[j] === S) imports.push(unquote(toks[j]));
        else if (toks[j] === ')' || (toks[i + 1] !== '(' && j > i + 2)) break;
      }
      continue;
    }
    if (lang.js && t === 'export') {
      let j = i + 1;
      if (toks[j] === 'type' && (toks[j + 1] === '{' || toks[j + 1] === '*')) j++;
      if (toks[j] === '*') {
        const named = toks[j + 1] === 'as' ? j + 2 : -1;
        addExport(named > 0 ? toks[named] : '*');
        const end = fromAt(named > 0 ? named + 1 : j + 1);
        if (end >= 0) {
          reexports++;
          imports.push(unquote(toks[end]));
          reexportSpecs.add(unquote(toks[end]));
          weigh(i, end);
        }
      } else if (toks[j] === '{') {
        let m = j + 1;
        for (; m < toks.length && toks[m] !== '}'; m++) if (toks[m + 1] === ',' || toks[m + 1] === '}') addExport(toks[m]);
        const end = fromAt(m + 1);
        if (end >= 0) {
          reexports++;
          imports.push(unquote(toks[end]));
          reexportSpecs.add(unquote(toks[end]));
          weigh(i, end);
        }
      } else if (toks[j] === 'default' || toks[j] === '=') {
        addExport('default');
      } else {
        while (['async', 'declare', 'abstract'].includes(toks[j])) j++;
        if (toks[j] === 'const' && toks[j + 1] === 'enum') j++;
        if (DECLARATORS.has(toks[j])) {
          const at = toks[j + 1] === '*' ? j + 2 : j + 1;
          if (kinds[at] === W) addExport(toks[at], toks[j]);
          if (['const', 'let', 'var'].includes(toks[j])) {
            for (let m = at + 1, nest = 0; m < toks.length && m < at + 2000; m++) {
              const tm = toks[m];
              if (tm === '(' || tm === '[' || tm === '{') nest++;
              else if (tm === ')' || tm === ']' || tm === '}') nest--;
              else if (!nest && tm === ';') break;
              else if (!nest && tm === ',' && kinds[m + 1] === W && (toks[m + 2] === '=' || toks[m + 2] === ':')) addExport(toks[m + 1]);
              if (nest < 0 || (!nest && kinds[m] === W && DECLARATORS.has(tm) && lexed.lines[m] !== lexed.lines[m - 1])) break;
            }
          }
        }
      }
    }
    if (DECLARATORS.has(t) && !(t === 'type' && kinds[i + 1] !== W) && toks[i + 1] !== '=') {
      const at = toks[i + 1] === '*' ? i + 2 : i + 1;
      if (kinds[at] === W && !KEYWORDS.has(toks[at])) { decls.add(toks[at]); current = toks[at]; }
    }
  }
  if (!lang.js && FOREIGN_EXPORT[lang.ext]) {
    for (const m of text.matchAll(FOREIGN_EXPORT[lang.ext])) if (!m[1].startsWith('_')) addExport(m[1]);
  } else if (lang.go) {
    for (const name of decls) if (/^[A-Z]/.test(name)) addExport(name);
  }
  const mass = wts.reduce((a, b) => a + b, 0);
  const wrapper = reexports > 0 && glue === mass;
  return {
    exports: [...exports], decls: [...decls], imports, guards, support: [...support],
    wrapper, singleTarget: wrapper && reexportSpecs.size === 1 ? [...reexportSpecs][0] : null,
  };
}

/** Python, Ruby and shell: declarations and imports by line, guards from the tokens. */
function hashSurface(lexed, lang, text) {
  const decls = [];
  const declLines = [];
  const imports = [];
  if (lang.py) {
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = /^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/.exec(lines[i]) ?? /^([A-Za-z_]\w*)\s*(?::[^=]*)?=(?!=)/.exec(lines[i]);
      if (m) { decls.push(m[1]); declLines.push(i + 1); }
      const from = /^\s*from\s+(\.+)?([\w.]*)\s+import\b/.exec(lines[i]);
      const plain = /^\s*import\s+([\w.]+)/.exec(lines[i]);
      if (from) imports.push(from[1] ? (from[1].length === 1 ? './' : '../'.repeat(from[1].length - 1)) + from[2].replaceAll('.', '/') : from[2].replaceAll('.', '/'));
      else if (plain) imports.push(plain[1].replaceAll('.', '/'));
    }
  } else {
    for (const m of text.matchAll(/^(?:def|function)\s+([A-Za-z_][\w?!]*)|^([A-Za-z_]\w*)\s*\(\)\s*\{/gm)) decls.push(m[1] ?? m[2]);
  }
  const guards = [];
  const { toks, kinds, lines } = lexed;
  for (let i = 0; i < toks.length; i++) {
    if (kinds[i] !== W || !lang.guards.has(toks[i]) || toks[i - 1] === '.') continue;
    let decl = '';
    for (let d = declLines.length - 1; d >= 0; d--) if (declLines[d] < lines[i]) { decl = decls[d]; break; }
    guards.push([decl, guardPredicate(lexed, i).slice(0, 200)]);
  }
  const exports = decls.filter((name) => !name.startsWith('_'));
  return { exports, decls: [...new Set(decls)], imports, guards, support: exports.filter((name) => SUPPORT_NAME.test(name) || /^[A-Z]/.test(name)), wrapper: false, singleTarget: null };
}

/** v3.5 structural lines: what a 6-line duplicate window is made of (comments, braces and imports left out). */
function structuralLines(text, lang) {
  const hashes = [];
  const numbers = [];
  const rows = text.split('\n');
  let inComment = false;
  let inImport = false;
  for (let i = 0; i < rows.length; i++) {
    let line = rows[i].trim();
    if (lang.hash) {
      if (!line || line.startsWith('#')) continue;
      if (lang.py && /^(?:import\s|from\s+\S+\s+import\b)/.test(line)) continue;
    } else {
      if (inComment || line.startsWith('/*')) {
        const end = line.indexOf('*/');
        inComment = end === -1;
        if (inComment) continue;
        line = line.slice(end + 2).trim();
      }
      if (!line || /^(?:\/\/|[{}];?$)/.test(line)) continue;
      if (lang.js && (inImport || /^import\b(?!\s*\()/.test(line))) {
        inImport = !/['";]/.test(line);
        continue;
      }
    }
    hashes.push(fnv(line.replace(/\s+/g, ' ')));
    numbers.push(i + 1);
  }
  return { lh: Uint32Array.from(hashes), ln: Uint32Array.from(numbers) };
}

function countLines(text) {
  let lines = 0;
  for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) lines++;
  return lines + (text.length && !text.endsWith('\n') ? 1 : 0);
}

const EMPTY = new Uint32Array(0);

/** Resolves a relative import (or a workspace package) to a file `has` knows; null when it leaves the tree. */
function resolveSpecifier(fromFile, spec, has, workspaces = null) {
  let target;
  if (spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../')) {
    target = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  } else if (workspaces?.size && !spec.startsWith('/') && !spec.startsWith('node:')) {
    const parts = spec.split('/');
    const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
    const ws = workspaces.get(name);
    if (!ws) return null;
    const rest = spec.slice(name.length).replace(/^\//, '');
    const stems = rest ? [path.posix.join(ws.dir, rest)] : [...(ws.main ? [path.posix.normalize(path.posix.join(ws.dir, ws.main))] : []), `${ws.dir}/src/index`, `${ws.dir}/index`];
    for (const stem of stems) {
      const hit = probeFile(stem, has);
      if (hit) return hit;
    }
    return null;
  } else return null;
  if (target === '..' || target.startsWith('../')) return null;
  return probeFile(target, has);
}

const RESOLVE_SUFFIX = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.jsx', '.py', '/index.ts', '/index.tsx', '/index.mts', '/index.js', '/index.mjs', '/index.cjs', '/__init__.py'];
function probeFile(target, has) {
  const stems = [target];
  const bare = target.replace(/\.(?:[cm]?js|jsx)$/, '');
  if (bare !== target) stems.push(bare);
  for (const stem of stems) for (const suffix of RESOLVE_SUFFIX) if (stem + suffix && has(stem + suffix)) return stem + suffix;
  return null;
}

/**
 * One blob. Its weight (`mass`) does not move under reformatting; `lexemes` is the plain code stream the
 * clone runs are found in; `fingerprints` and `type2Fingerprints` are one in eight of its 32-lexeme hashes,
 * exact and alpha-normalised; `guards` are `[declaration, predicate]` pairs.
 */
export function measureBlob(source, filePath = '') {
  const text = String(source ?? '');
  const file = slashed(filePath);
  const ext = extOf(file);
  const lang = langOf(ext, text);
  const out = {
    file, code: lang.code, mass: 0, lines: countLines(text), lexemes: [], exports: [], decls: [], imports: [], testImports: [], importsTestPath: false,
    isReExportWrapper: false, singleTargetWrapper: null, guards: [], supportExports: [], escapes: 0, regexLiterals: 0,
    fingerprints: EMPTY, type2Fingerprints: EMPTY, identifiers: EMPTY, oversize: false,
  };
  if (Buffer.byteLength(text) > MAX_LEXED_BYTES) {
    out.mass = out.tokens = Math.ceil(Buffer.byteLength(text) / 4);
    out.oversize = true;
    return out;
  }
  if (lang.code) {
    const lexed = lexCode(text, lang);
    out.mass = lexed.wts.reduce((a, b) => a + b, 0);
    out.regexLiterals = lexed.regexes;
    out.lexemes = cloneLexemes(lexed);
    const surface = lang.hash ? hashSurface(lexed, lang, text) : braceSurface(lexed, lang, text);
    Object.assign(out, {
      exports: surface.exports, decls: surface.decls, imports: surface.imports, guards: surface.guards, supportExports: surface.support,
      isReExportWrapper: surface.wrapper, singleTargetWrapper: surface.singleTarget,
    });
    let escapes = text.match(ESCAPE_RE)?.length ?? 0;
    const ids = new Set();
    for (let i = 0; i < lexed.toks.length; i++) {
      if (lexed.kinds[i] !== W) continue;
      ids.add(fnv(lexed.toks[i]));
      if (lang.ts && lexed.toks[i] === 'any' && [':', 'as', '<', '|'].includes(lexed.toks[i - 1])) escapes++;
      if (lexed.toks[i] === 'RegExp' && lexed.toks[i + 1] === '(') out.regexLiterals++;
    }
    out.escapes = escapes;
    out.identifiers = Uint32Array.from(ids);
    out.fingerprints = sampled(grams(out.lexemes));
    out.type2Fingerprints = sampled(grams(alphaLexemes(lexed)));
    out.testImports = out.imports.filter((spec) => spec.startsWith('.'))
      .map((spec) => path.posix.normalize(path.posix.join(path.posix.dirname(file), spec)))
      .filter((target) => !target.startsWith('..') && isTestFilePath(target));
    out.importsTestPath = out.testImports.length > 0;
    Object.assign(out, structuralLines(text, lang));
  } else {
    out.lexemes = text.match(PROSE) ?? [];
    out.mass = out.lexemes.length;
    out.fingerprints = sampled(grams(out.lexemes));
  }
  out.tokens = out.mass;
  return out;
}

// ---------------------------------------------------------------------------------------------
// The blob cache: one binary file per state directory (JSON header + Uint32 data), or memory only.

const CACHE_VERSION = 4;
const MEMORY_MAX = 50_000;
const MEMORY = new Map(); // key -> rec, for repositories without a state directory
const DISK = new Map(); // cache file -> { stamp, blobs, store }
const BINARY = Object.freeze({ binary: true, mass: 0, lines: 0, code: false, wrapper: false, regexes: 0, escapes: 0, fp: EMPTY, t2: EMPTY, ids: EMPTY, lh: EMPTY, ln: EMPTY, _m: { e: [], i: [], d: [], g: [], w: null, s: [] } });
const COLS = 11; // mass, lines, flags, regexes, escapes, nfp, nt2, nids, nlh, metaStart, metaLength

const metaOf = (rec) => (typeof rec._m === 'string' ? (rec._m = JSON.parse(rec._m)) : rec._m);
const emptyMeta = (m) => !m.e.length && !m.i.length && !m.d.length && !m.g.length && m.w == null && !m.s.length;

function toRecord(m) {
  return {
    mass: m.mass, lines: m.lines, code: m.code, wrapper: m.isReExportWrapper, regexes: m.regexLiterals, escapes: m.escapes,
    fp: m.fingerprints, t2: m.type2Fingerprints, ids: m.identifiers, lh: m.lh ?? EMPTY, ln: m.ln ?? EMPTY,
    _m: { e: m.exports, i: m.imports, d: m.decls, g: m.guards, w: m.singleTargetWrapper, s: m.supportExports },
  };
}

/**
 * A record read from the cache file: scalars at once, its five Uint32 views and its metadata on first use,
 * so a warm scan of a million-line tree builds no array it does not read.
 */
class StoredRecord {
  constructor(store, row) {
    const t = store.table;
    const at = row * COLS;
    this.mass = t[at];
    this.lines = t[at + 1];
    this.code = (t[at + 2] & 1) !== 0;
    this.wrapper = (t[at + 2] & 2) !== 0;
    this.regexes = t[at + 3];
    this.escapes = t[at + 4];
    this.store = store;
    this.row = row;
  }

  views() {
    const { table, data, offsets } = this.store;
    const at = this.row * COLS;
    let o = offsets[this.row];
    const take = (n) => data.subarray(o, (o += n));
    const v = { fp: take(table[at + 5]), t2: take(table[at + 6]), ids: take(table[at + 7]), lh: take(table[at + 8]), ln: take(table[at + 8]) };
    for (const [name, value] of Object.entries(v)) Object.defineProperty(this, name, { value, writable: true, enumerable: true });
    return v;
  }

  get fp() { return this.views().fp; }
  get t2() { return this.views().t2; }
  get ids() { return this.views().ids; }
  get lh() { return this.views().lh; }
  get ln() { return this.views().ln; }

  get _m() {
    const { table, buf, metaStart } = this.store;
    const at = this.row * COLS;
    const value = table[at + 10] ? buf.toString('utf8', metaStart + table[at + 9], metaStart + table[at + 9] + table[at + 10]) : { e: [], i: [], d: [], g: [], w: null, s: [] };
    Object.defineProperty(this, '_m', { value, writable: true, enumerable: true });
    return value;
  }

  set _m(value) { Object.defineProperty(this, '_m', { value, writable: true, enumerable: true }); }
}

function cacheFileFor(repoDir, stateDir) {
  const dir = stateDir ? path.resolve(stateDir) : path.join(path.resolve(repoDir), '.warp');
  // A read never creates the state directory: a bare checkout stays clean, and the cache lives in memory.
  return fs.existsSync(dir) ? path.join(dir, 'cache', 'entropy.bin') : null;
}

const align4 = (n) => n + ((4 - (n % 4)) % 4);

// Layout: u32 header length | JSON { v, n, keyBytes, metaBytes } | keys (NUL-joined UTF-8) | metadata (UTF-8)
// | Uint32 table (n x COLS) | Uint32 data; every section starts on a 4-byte boundary.
function loadCacheFile(file) {
  const blobs = new Map();
  try {
    const buf = fs.readFileSync(file);
    const headerLength = buf.readUInt32LE(0);
    const header = JSON.parse(buf.toString('utf8', 4, 4 + headerLength));
    if (header.v !== CACHE_VERSION) return { blobs, store: null };
    const keyStart = align4(4 + headerLength);
    const metaStart = align4(keyStart + header.keyBytes);
    const tableStart = align4(metaStart + header.metaBytes);
    const words = (buf.length - tableStart) >> 2;
    const all = (buf.byteOffset + tableStart) % 4 === 0
      ? new Uint32Array(buf.buffer, buf.byteOffset + tableStart, words)
      : new Uint32Array(buf.buffer.slice(buf.byteOffset + tableStart, buf.byteOffset + tableStart + words * 4));
    const table = all.subarray(0, header.n * COLS);
    const data = all.subarray(header.n * COLS);
    const offsets = new Uint32Array(header.n);
    const keys = header.n ? buf.toString('utf8', keyStart, keyStart + header.keyBytes).split('\0') : [];
    if (keys.length !== header.n) return { blobs, store: null };
    let o = 0;
    for (let row = 0; row < header.n; row++) {
      const at = row * COLS;
      offsets[row] = o;
      o += table[at + 5] + table[at + 6] + table[at + 7] + 2 * table[at + 8];
      blobs.set(keys[row], table[at + 2] & 8 ? BINARY : row);
    }
    if (o > data.length) return { blobs: new Map(), store: null };
    return { blobs, store: { buf, table, data, offsets, metaStart } };
  } catch {
    return { blobs: new Map(), store: null }; // no cache yet, or one written by another version: measure again
  }
}

function stampOf(file) {
  try {
    const st = fs.statSync(file);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return null;
  }
}

function openCache(file) {
  let blobs = MEMORY;
  let store = null;
  if (file) {
    const stamp = stampOf(file);
    const memo = DISK.get(file);
    if (memo && memo.stamp === stamp) ({ blobs, store } = memo);
    else {
      ({ blobs, store } = stamp ? loadCacheFile(file) : { blobs: new Map(), store: null });
      DISK.set(file, { stamp, blobs, store });
    }
  }
  const resolve = (key) => {
    let rec = blobs.get(key);
    if (typeof rec === 'number') blobs.set(key, (rec = new StoredRecord(store, rec)));
    return rec;
  };
  const used = new Set();
  let dirty = false;
  return {
    get(key) {
      let rec = resolve(key);
      if (!rec && file && (rec = MEMORY.get(key))) { blobs.set(key, rec); dirty = true; }
      if (rec) used.add(key);
      return rec;
    },
    set(key, rec) {
      blobs.set(key, rec);
      used.add(key);
      dirty = true;
      if (blobs === MEMORY && MEMORY.size > MEMORY_MAX) {
        for (const old of MEMORY.keys()) {
          if (MEMORY.size <= MEMORY_MAX * 0.8) break;
          if (!used.has(old)) MEMORY.delete(old);
        }
      }
    },
    /** Keeps what this operation read, plus older entries up to as many again: O(tree) on disk, whatever the round count. */
    save() {
      if (!file) return;
      const budget = 2 * used.size + 1024;
      if (!dirty && blobs.size <= budget) return;
      const keep = [...used];
      for (const key of blobs.keys()) {
        if (keep.length >= budget) break;
        if (!used.has(key)) keep.push(key);
      }
      const recs = keep.map(resolve);
      const present = keep.filter((_, k) => recs[k]);
      const kept = recs.filter(Boolean);
      const table = new Uint32Array(kept.length * COLS);
      const metas = [];
      let metaBytes = 0;
      let words = 0;
      kept.forEach((rec, row) => {
        const at = row * COLS;
        if (rec === BINARY) { table[at + 2] = 8; return; }
        const m = rec._m;
        const meta = typeof m === 'string' ? m : emptyMeta(m) ? '' : JSON.stringify(m);
        const bytes = meta ? Buffer.from(meta, 'utf8') : null;
        table.set([rec.mass, rec.lines, (rec.code ? 1 : 0) | (rec.wrapper ? 2 : 0), rec.regexes, rec.escapes,
          rec.fp.length, rec.t2.length, rec.ids.length, rec.lh.length, metaBytes, bytes ? bytes.length : 0], at);
        if (bytes) { metas.push(bytes); metaBytes += bytes.length; }
        words += rec.fp.length + rec.t2.length + rec.ids.length + 2 * rec.lh.length;
      });
      const keyBlock = Buffer.from(present.join('\0'), 'utf8');
      const head = Buffer.from(JSON.stringify({ v: CACHE_VERSION, n: kept.length, keyBytes: keyBlock.length, metaBytes }), 'utf8');
      const keyStart = align4(4 + head.length);
      const metaStart = align4(keyStart + keyBlock.length);
      const tableStart = align4(metaStart + metaBytes);
      const out = Buffer.alloc(tableStart + table.byteLength + words * 4);
      out.writeUInt32LE(head.length, 0);
      head.copy(out, 4);
      keyBlock.copy(out, keyStart);
      let at = metaStart;
      for (const bytes of metas) at += bytes.copy(out, at);
      Buffer.from(table.buffer, table.byteOffset, table.byteLength).copy(out, tableStart);
      at = tableStart + table.byteLength;
      for (const rec of kept) {
        if (rec === BINARY) continue;
        for (const part of [rec.fp, rec.t2, rec.ids, rec.lh, rec.ln]) at += Buffer.from(part.buffer, part.byteOffset, part.byteLength).copy(out, at);
      }
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmp, out);
        fs.renameSync(tmp, file);
        DISK.set(file, { stamp: stampOf(file), blobs: new Map(present.map((key, k) => [key, kept[k]])), store });
      } catch { /* a read-only state directory: the measurement still stands */ }
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Trees: a commit by plumbing, or the working tree (tracked, modified and untracked, never ignored files).

const gitText = (repoDir, args, input) => execFileSync('git', args, {
  cwd: repoDir, env: cleanGitEnv({ GIT_OPTIONAL_LOCKS: '0' }), input, encoding: 'utf8', maxBuffer: 2 ** 30, stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'ignore'],
});

function resolveCommit(repoDir, ref) {
  const sha = String(ref ?? '').trim();
  if (!sha || sha.startsWith('-')) throw new RangeError(`Not a commit: ${ref}`);
  return gitText(repoDir, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${sha}^{commit}`]).trim();
}

function walkFiles(root) {
  const out = [];
  const visit = (rel) => {
    let entries;
    try { entries = fs.readdirSync(rel ? path.join(root, rel) : root, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (ent.name === '.git' || ent.name === '.warp' || ent.name === 'node_modules') continue;
      const file = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) visit(file);
      else if (ent.isFile()) out.push(file);
    }
  };
  visit('');
  return out.sort();
}

const worktreeKey = (buf, ext) => `w${crypto.createHash('sha1').update(buf).digest('hex')}${ext}`;

/** `path -> { cls, blob, rec }`; `blob` is the cache key (an object name, or `w<sha1>` for working-tree content). */
function scanWith(repoDir, commitSha, cache) {
  const files = new Map();
  const missing = new Map(); // key -> [paths]
  const want = (file, key) => {
    const rec = cache.get(key);
    if (rec) {
      if (rec !== BINARY) files.set(file, { cls: classifyPath(file), blob: key, rec });
      return;
    }
    if (!missing.has(key)) missing.set(key, []);
    missing.get(key).push(file);
  };
  const fresh = (file, key, buf) => {
    if (buf.includes(0)) { cache.set(key, BINARY); return; }
    const rec = toRecord(measureBlob(buf.toString('utf8'), file));
    cache.set(key, rec);
    files.set(file, { cls: classifyPath(file), blob: key, rec });
  };
  if (commitSha) {
    for (const entry of gitText(repoDir, ['ls-tree', '-r', '-z', '--full-tree', commitSha]).split('\0')) {
      const tab = entry.indexOf('\t');
      if (tab < 0 || !entry.startsWith('100')) continue;
      const file = entry.slice(tab + 1);
      if (SKIP_PATH.test(file)) continue;
      want(file, entry.slice(12, tab) + extOf(file));
    }
  } else {
    let tracked = null;
    try { tracked = gitText(repoDir, ['ls-files', '-s', '-z']); } catch { tracked = null; }
    const disk = [];
    if (tracked !== null) {
      const dirty = new Set(gitText(repoDir, ['diff-files', '--name-only', '-z']).split('\0').filter(Boolean));
      for (const entry of tracked.split('\0')) {
        const tab = entry.indexOf('\t');
        if (tab < 0 || !entry.startsWith('100')) continue;
        const file = entry.slice(tab + 1);
        if (SKIP_PATH.test(file)) continue;
        const [, sha, stage] = entry.slice(0, tab).split(' ');
        if (dirty.has(file) || stage !== '0') disk.push(file);
        else want(file, sha + extOf(file));
      }
      disk.push(...gitText(repoDir, ['ls-files', '-o', '--exclude-standard', '-z']).split('\0').filter((file) => file && !SKIP_PATH.test(file)));
    } else {
      disk.push(...walkFiles(repoDir).filter((file) => !SKIP_PATH.test(file)));
    }
    for (const file of new Set(disk)) {
      const abs = path.join(repoDir, file);
      let buf;
      try {
        if (!fs.lstatSync(abs).isFile()) continue;
        buf = fs.readFileSync(abs);
      } catch { continue; }
      const key = worktreeKey(buf, extOf(file));
      const rec = cache.get(key);
      if (rec) { if (rec !== BINARY) files.set(file, { cls: classifyPath(file), blob: key, rec }); } else fresh(file, key, buf);
    }
  }
  if (missing.size) {
    const shas = [...missing.keys()].map((key) => key.slice(0, key.length - extOf(missing.get(key)[0]).length));
    const texts = readBlobs(repoDir, shas);
    for (const [key, paths] of missing) {
      const sha = key.slice(0, key.length - extOf(paths[0]).length);
      const text = texts.get(sha);
      if (text == null) { cache.set(key, BINARY); continue; }
      const rec = toRecord(measureBlob(text, paths[0]));
      cache.set(key, rec);
      for (const file of paths) files.set(file, { cls: classifyPath(file), blob: key, rec });
    }
  }
  // Git lists a tree almost in byte order (a directory sorts as `name/`); sort only when it is not.
  let ordered = !missing.size;
  let prev = '';
  if (ordered) for (const file of files.keys()) { if (file < prev) { ordered = false; break; } prev = file; }
  const sorted = ordered ? files : new Map([...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  Object.defineProperty(sorted, 'commitSha', { value: commitSha ?? null, enumerable: false });
  return sorted;
}

/**
 * Every measured file of a commit (or, without one, of the working tree): `path -> { cls, blob, rec }`.
 * Only blobs the cache has never seen are read. The cache persists under `<stateDir>/cache/` when that
 * directory exists (default `<repo>/.warp`), and in memory otherwise.
 */
export function scanTree(repoDir, { commitSha = null, stateDir = null } = {}) {
  const cache = openCache(cacheFileFor(repoDir, stateDir));
  try {
    return scanWith(repoDir, commitSha ? resolveCommit(repoDir, commitSha) : null, cache);
  } finally {
    cache.save();
  }
}

/** Text of scanned files, by cache key: object names through one `cat-file`, working-tree keys from disk. */
function textReader(repoDir) {
  const memo = new Map();
  return (entries) => {
    const want = entries.filter(([, e]) => e && !memo.has(e.blob));
    const objects = want.filter(([, e]) => !e.blob.startsWith('w'));
    if (objects.length) {
      const shas = objects.map(([file, e]) => e.blob.slice(0, e.blob.length - extOf(file).length));
      const texts = readBlobs(repoDir, shas);
      objects.forEach(([, e], k) => memo.set(e.blob, texts.get(shas[k]) ?? ''));
    }
    for (const [file, e] of want) {
      if (!e.blob.startsWith('w') || memo.has(e.blob)) continue;
      try { memo.set(e.blob, fs.readFileSync(path.join(repoDir, file), 'utf8')); } catch { memo.set(e.blob, ''); }
    }
    return (e) => (e ? memo.get(e.blob) ?? '' : '');
  };
}

function workspacesOf(tree, read) {
  const manifests = [...tree].filter(([file]) => file === 'package.json' || file.endsWith('/package.json'));
  const out = new Map();
  if (!manifests.length) return out;
  const text = read(manifests);
  for (const [file, e] of manifests) {
    try {
      const pkg = JSON.parse(text(e));
      if (typeof pkg.name !== 'string' || !pkg.name) continue;
      const main = typeof pkg.exports === 'string' ? pkg.exports : typeof pkg.exports?.['.'] === 'string' ? pkg.exports['.']
        : typeof pkg.exports?.['.']?.import === 'string' ? pkg.exports['.'].import : typeof pkg.main === 'string' ? pkg.main : null;
      out.set(pkg.name, { dir: path.posix.dirname(file) === '.' ? '' : path.posix.dirname(file), main });
    } catch { /* not JSON: not a workspace */ }
  }
  for (const ws of out.values()) if (!ws.dir) ws.dir = '.';
  return out;
}

function resolvedImports(tree, file, rec, workspaces) {
  const has = (f) => tree.has(f);
  const out = [];
  for (const spec of metaOf(rec).i ?? []) {
    const hit = resolveSpecifier(file, spec, has, workspaces);
    if (hit) out.push(hit);
  }
  return out;
}

/**
 * The product files a set of seed sources reaches through relative and workspace imports at `commitSha`
 * (test helpers are walked through, never returned). A seed may come from another revision: the
 * suite a consolidation deleted still says which package it exercised.
 */
export function traceImports(repoDir, { commitSha = null, seeds = [], maxFiles = 200, stateDir = null } = {}) {
  const tree = scanTree(repoDir, { commitSha, stateDir });
  const workspaces = workspacesOf(tree, textReader(repoDir));
  const has = (f) => tree.has(f);
  const queue = [];
  for (const { file, text } of seeds) {
    for (const spec of measureBlob(text ?? '', file).imports) {
      const hit = resolveSpecifier(slashed(file), spec, has, workspaces);
      if (hit) queue.push(hit);
    }
  }
  const seen = new Set();
  const out = [];
  while (queue.length && out.length < maxFiles) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    const e = tree.get(file);
    if (!e) continue;
    if (e.cls !== 'test') out.push(file);
    for (const next of resolvedImports(tree, file, e.rec, workspaces)) if (!seen.has(next)) queue.push(next);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Delta: what `base -> head` does, by class, file, export, wrapper, regex and guard.

const CLASSES = ['src', 'test', 'data', 'doc', 'style', 'migration', 'generated', 'other'];
const NON_TEST = ['src', 'data', 'doc', 'generated'];
const bucket = () => ({ mass: 0, lines: 0, files: 0 });

function stockOf(tree) {
  const stock = Object.fromEntries(CLASSES.map((cls) => [cls, 0]));
  for (const { cls, rec } of tree.values()) stock[cls] += rec.mass;
  return stock;
}

function openContext(repoDir, { baseSha, headSha = null, stateDir = null }) {
  if (!baseSha) throw new TypeError('baseSha is required');
  const cache = openCache(cacheFileFor(repoDir, stateDir));
  let base;
  let head;
  try {
    base = scanWith(repoDir, resolveCommit(repoDir, baseSha), cache);
    head = scanWith(repoDir, headSha ? resolveCommit(repoDir, headSha) : null, cache);
  } finally {
    cache.save();
  }
  const touched = [];
  for (const [file, after] of head) {
    const before = base.get(file);
    if (before?.blob !== after.blob) touched.push({ file, before: before ?? null, after, status: before ? 'M' : 'A' });
  }
  for (const [file, before] of base) if (!head.has(file)) touched.push({ file, before, after: null, status: 'D' });
  touched.sort((a, b) => (a.file < b.file ? -1 : 1));
  const read = textReader(repoDir);
  let workspaces = null;
  let imports = null;
  const ctx = {
    repoDir, base, head, touched, read, baseSha: base.commitSha, headSha: head.commitSha,
    workspaces: () => (workspaces ??= workspacesOf(head, read)),
    /** Resolved imports of every product code file at the head, computed once. */
    imports: () => {
      if (imports) return imports;
      imports = new Map();
      for (const [file, e] of head) if (e.cls !== 'test' && e.rec.code) imports.set(file, resolvedImports(head, file, e.rec, ctx.workspaces()));
      return imports;
    },
  };
  return ctx;
}

function computeDelta(ctx) {
  const { base, head, touched } = ctx;
  const delta = {
    baseSha: ctx.baseSha, headSha: ctx.headSha,
    ...Object.fromEntries(CLASSES.map((cls) => [cls, bucket()])),
    total: 0, nonTest: 0, lines: 0, regexes: 0, escapes: 0, guards: 0, wrappers: 0,
    files: [], newWrappers: [], removedExports: [], addedExports: [], orphaned: [], testImports: [], hotspots: [],
    stock: { base: stockOf(base), head: stockOf(head) },
  };
  for (const { file, before, after, status } of touched) {
    const cls = (after ?? before).cls;
    const mass = (after?.rec.mass ?? 0) - (before?.rec.mass ?? 0);
    const lines = (after?.rec.lines ?? 0) - (before?.rec.lines ?? 0);
    const regexes = (after?.rec.regexes ?? 0) - (before?.rec.regexes ?? 0);
    delta[cls].mass += mass;
    delta[cls].lines += lines;
    delta[cls].files += Number(Boolean(after)) - Number(Boolean(before));
    delta.total += mass;
    delta.lines += lines;
    delta.regexes += regexes;
    delta.wrappers += Number(Boolean(after?.rec.wrapper)) - Number(Boolean(before?.rec.wrapper));
    if (after?.rec.wrapper && !before?.rec.wrapper) delta.newWrappers.push(file);
    if (cls !== 'test') {
      delta.escapes += (after?.rec.escapes ?? 0) - (before?.rec.escapes ?? 0);
      delta.guards += (after ? metaOf(after.rec).g.length : 0) - (before ? metaOf(before.rec).g.length : 0);
      const was = new Set(before ? metaOf(before.rec).e : []);
      const now = new Set(after ? metaOf(after.rec).e : []);
      for (const symbol of was) if (!now.has(symbol)) delta.removedExports.push(`${file}:${symbol}`);
      for (const symbol of now) if (!was.has(symbol)) delta.addedExports.push(`${file}:${symbol}`);
      if (after && after.rec.code && cls !== 'generated') {
        const testPaths = (ctx.imports().get(file) ?? []).filter((target) => head.get(target)?.cls === 'test');
        if (testPaths.length) delta.testImports.push({ file, imports: testPaths });
      }
    }
    delta.files.push({ file, cls, status, mass, lines, regexes });
  }
  delta.nonTest = NON_TEST.reduce((sum, cls) => sum + delta[cls].mass, 0);
  delta.hotspots = delta.files.filter((f) => f.cls !== 'test' && f.mass > 0).sort((a, b) => b.mass - a.mass).slice(0, 5).map(({ file, mass }) => ({ file, mass }));
  delta.files.sort((a, b) => Math.abs(b.mass) - Math.abs(a.mass) || (a.file < b.file ? -1 : 1));
  // Orphans: an export some product file used at the base, that nothing outside tests uses at the head, and that is still there.
  const lost = new Set();
  for (const { before, after, status } of touched) {
    if (status === 'A' || before.cls === 'test' || !before.rec.code) continue;
    const now = new Set(after?.rec.ids ?? []);
    for (const h of before.rec.ids) if (!now.has(h)) lost.add(h);
  }
  if (lost.size) {
    const names = new Set();
    for (const { cls, rec } of head.values()) if (cls === 'src') for (const symbol of metaOf(rec).e) if (lost.has(fnv(symbol))) names.add(symbol);
    if (names.size) {
      const before = referenceCensus(base, names);
      const after = referenceCensus(head, names);
      for (const [key, use] of after) {
        const was = before.get(key);
        if (!was || !was.src || use.src) continue;
        delta.orphaned.push({ file: key.slice(0, key.lastIndexOf(':')), symbol: key.slice(key.lastIndexOf(':') + 1), testOnly: use.test > 0 });
      }
    }
  }
  return delta;
}

// Who can use an export: product, test and snapshot code, and launcher scripts under bin/ (never a document, data or a LICENSE).
const isBinPath = (file) => /(?:^|\/)bin\/[^/]+$/.test(file);
const isUser = (file, cls, rec) => rec.code && (cls === 'src' || cls === 'test' || cls === 'migration' || (cls === 'other' && isBinPath(file)));

/** For each `file:symbol` export among `names` (default: all), how many other src and test files name it. */
function referenceCensus(tree, names = null, { definers = (cls) => cls === 'src', protect = null } = {}) {
  const wanted = new Map();
  for (const [file, { cls, rec }] of tree) {
    if (!definers(cls, file) || !rec.code) continue;
    for (const symbol of metaOf(rec).e) {
      if (symbol === '*' || symbol === 'default' || (names && !names.has(symbol)) || protect?.(file, symbol)) continue;
      const h = fnv(symbol);
      if (!wanted.has(h)) wanted.set(h, []);
      wanted.get(h).push({ key: `${file}:${symbol}`, file, src: 0, test: 0 });
    }
  }
  if (wanted.size) {
    for (const [file, { cls, rec }] of tree) {
      if (!isUser(file, cls, rec)) continue;
      for (let i = 0; i < rec.ids.length; i++) {
        const defs = wanted.get(rec.ids[i]);
        if (defs) for (const def of defs) if (def.file !== file) def[cls === 'test' ? 'test' : 'src']++;
      }
    }
  }
  return new Map([...wanted.values()].flat().map((d) => [d.key, d]));
}

/** What `baseSha -> headSha` (or the working tree) adds and removes: mass and lines by class, per file, exports, orphans, wrappers, regexes, hotspots. */
export function measureDelta(repoDir, { baseSha, headSha = null, stateDir = null } = {}) {
  return computeDelta(openContext(repoDir, { baseSha, headSha, stateDir }));
}

// ---------------------------------------------------------------------------------------------
// Clones: the longest run each added or modified file adds that another head file already holds.

function lexemesOf(text, file) {
  const lang = langOf(extOf(file), text);
  if (!lang.code) return { exact: text.match(PROSE) ?? [], alpha: null };
  const lexed = lexCode(text, lang);
  return { exact: cloneLexemes(lexed), alpha: alphaLexemes(lexed) };
}

/** Longest run of consecutive positions in `mine` that are new to the file and held by `other`. */
function longestRun(mine, fresh, other) {
  let best = 0;
  let total = 0;
  let run = 0;
  let start = 0;
  let bestStart = 0;
  for (let i = 0; i <= mine.length; i++) {
    if (i < mine.length && fresh[i] && other.has(mine[i])) {
      if (!run) start = i;
      run++;
      continue;
    }
    if (run) {
      total += run;
      if (run > best) { best = run; bestStart = start; }
    }
    run = 0;
  }
  return { run: best ? best + K - 1 : 0, start: bestStart, cloned: total };
}

function findClones(ctx) {
  const { head, touched } = ctx;
  const changed = touched.filter((t) => t.after && t.after.rec.mass > 0);
  if (!changed.length) return [];
  const text = ctx.read([...changed.map((t) => [t.file, t.after]), ...changed.filter((t) => t.before).map((t) => [t.file, t.before])]);
  const probes = { exact: new Map(), alpha: new Map() };
  const measured = [];
  for (const t of changed) {
    const mine = lexemesOf(text(t.after), t.file);
    const was = t.before ? lexemesOf(text(t.before), t.file) : null;
    const entry = { t, exact: grams(mine.exact), alpha: mine.alpha ? grams(mine.alpha) : EMPTY };
    const before = { exact: new Set(was ? grams(was.exact) : []), alpha: new Set(was?.alpha ? grams(was.alpha) : []) };
    entry.fresh = { exact: entry.exact.map((g) => Number(!before.exact.has(g))), alpha: entry.alpha.map((g) => Number(!before.alpha.has(g))) };
    for (const kind of ['exact', 'alpha']) {
      entry[kind].forEach((g, i) => {
        if ((g & SAMPLE_MASK) !== 0 || !entry.fresh[kind][i]) return;
        if (!probes[kind].has(g)) probes[kind].set(g, new Set());
        probes[kind].get(g).add(entry);
      });
    }
    entry.hits = { exact: new Map(), alpha: new Map() };
    measured.push(entry);
  }
  for (const [other, { rec }] of head) {
    for (const [kind, fp] of [['exact', rec.fp], ['alpha', rec.t2]]) {
      const index = probes[kind];
      if (!index.size) continue;
      for (let i = 0; i < fp.length; i++) {
        const owners = index.get(fp[i]);
        if (!owners) continue;
        for (const entry of owners) if (entry.t.file !== other) entry.hits[kind].set(other, (entry.hits[kind].get(other) ?? 0) + 1);
      }
    }
  }
  const others = new Map();
  for (const entry of measured) for (const kind of ['exact', 'alpha']) for (const other of entry.hits[kind].keys()) others.set(other, head.get(other));
  const otherText = ctx.read([...others]);
  const otherGrams = new Map();
  const gramsOf = (file) => {
    if (!otherGrams.has(file)) {
      const lex = lexemesOf(otherText(head.get(file)), file);
      otherGrams.set(file, { exact: new Set(grams(lex.exact)), alpha: new Set(lex.alpha ? grams(lex.alpha) : []) });
    }
    return otherGrams.get(file);
  };
  const clones = [];
  for (const entry of measured) {
    const row = { file: entry.t.file, cls: entry.t.after.cls, status: entry.t.status, run: 0, of: null, ofCls: null, cloned: 0, type2Run: 0, type2Of: null };
    for (const kind of ['exact', 'alpha']) {
      const ranked = [...entry.hits[kind]].sort((a, b) => b[1] - a[1]).slice(0, 8);
      for (const [other] of ranked) {
        const found = longestRun(entry[kind], entry.fresh[kind], gramsOf(other)[kind]);
        if (kind === 'exact' && found.run > row.run) Object.assign(row, { run: found.run, of: other, ofCls: head.get(other).cls, cloned: found.cloned });
        if (kind === 'alpha' && found.run > row.type2Run) Object.assign(row, { type2Run: found.run, type2Of: other });
      }
    }
    if (row.run || row.type2Run) clones.push(row);
  }
  return clones.sort((a, b) => b.run - a.run || b.type2Run - a.type2Run);
}

// ---------------------------------------------------------------------------------------------
// Shared test support: what a new test should import instead of copying.

const HELPER_NAME = /(?:helper|fixture|harness|support|mock|host|setup|builder|util|factory|fake|stub|scripted|driver|world)/i;
const HELPER_DIR = /(?:^|\/)(?:test-support|test-utils|testing|helpers|fixtures|support|__mocks__)\//i;

function fixtureRows(tree, read, scope = []) {
  const workspaces = workspacesOf(tree, read);
  const importers = new Map();
  for (const [file, { cls, rec }] of tree) {
    if (cls !== 'test' || !rec.code) continue;
    for (const target of resolvedImports(tree, file, rec, workspaces)) {
      if (tree.get(target)?.cls === 'test') importers.set(target, (importers.get(target) ?? 0) + 1);
    }
  }
  const rows = [];
  for (const [file, { cls, rec }] of tree) {
    if (cls !== 'test' || !rec.code) continue;
    const meta = metaOf(rec);
    const named = !/\.(?:test|spec|probe)\.[^/]+$/.test(file) && (HELPER_NAME.test(path.posix.basename(file)) || HELPER_DIR.test(file));
    const exportsList = named ? meta.e.filter((s) => s !== '*' && s !== 'default') : meta.s;
    if (!exportsList.length) continue;
    rows.push({ file, exports: exportsList, lines: rec.lines, importers: importers.get(file) ?? 0, named, pkg: inferPackageRoot(file) });
  }
  const pkgs = new Set(scope.map((s) => inferPackageRoot(slashed(s))));
  const inScope = (row) => !scope.length || pkgs.has(row.pkg) || row.pkg === '.' || scope.some((s) => scopeCovers(s, row.file));
  const scoped = rows.filter(inScope);
  return (scoped.length ? scoped : rows).sort((a, b) => Number(b.named) - Number(a.named) || b.importers - a.importers || b.lines - a.lines || (a.file < b.file ? -1 : 1));
}

const fixtureLine = (row) => `- ${row.file} · exports ${list(row.exports, 6)} (${row.lines} lines${row.importers ? `, imported by ${row.importers} test file(s)` : ''}): import it instead of copying`;

/**
 * Shared test harnesses for `@FIXTURES`: helper-named test files and the classes and factories other test
 * files export (`export class ScriptedHost`, `export function createHost`). Pinned to `commitSha` when given:
 * nothing untracked or uncommitted is ever named.
 */
export function discoverTestFixtures(repoDir, scope = [], { commitSha = null, maxFixtures = 10, stateDir = null } = {}) {
  try {
    const tree = scanTree(repoDir, { commitSha, stateDir });
    const rows = fixtureRows(tree, textReader(repoDir), Array.isArray(scope) ? scope : [scope]).slice(0, Math.max(0, maxFixtures));
    const lines = rows.map(fixtureLine);
    Object.defineProperty(lines, 'fixtures', { value: rows, enumerable: false });
    return lines;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------------------------
// The gate.

const DEPENDENCY_SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
function packageDependencies(text) {
  try {
    const pkg = JSON.parse(text);
    return new Set(DEPENDENCY_SECTIONS.flatMap((section) => (pkg?.[section] && typeof pkg[section] === 'object' ? Object.keys(pkg[section]) : [])));
  } catch {
    return null;
  }
}

function parseTarget(raw) {
  const target = String(raw).trim();
  const hash = target.lastIndexOf('#');
  if (hash > 0) return { raw: target, file: slashed(target.slice(0, hash)), symbol: target.slice(hash + 1) };
  const colon = target.lastIndexOf(':');
  if (colon > 0 && /[/.]/.test(target.slice(0, colon))) return { raw: target, file: slashed(target.slice(0, colon)), symbol: target.slice(colon + 1) };
  if (/[/]/.test(target) || /\.[A-Za-z0-9]+$/.test(target)) return { raw: target, file: slashed(target).replace(/\/$/, ''), symbol: null };
  return { raw: target, file: null, symbol: target };
}

const underPath = (file, target) => file === target || file.startsWith(`${target}/`);
const declares = (rec, symbol) => metaOf(rec).e.includes(symbol) || metaOf(rec).d.includes(symbol);

function declarationTokens(text, file, symbol) {
  const lang = langOf(extOf(file), text);
  if (!lang.code) return null;
  if (lang.py) {
    const rows = text.split('\n');
    const at = rows.findIndex((row) => new RegExp(`^(?:async\\s+)?(?:def|class)\\s+${symbol}\\b`).test(row));
    if (at < 0) return null;
    let end = at + 1;
    while (end < rows.length && (!rows[end].trim() || /^\s/.test(rows[end]))) end++;
    return alphaLexemes(lexCode(rows.slice(at, end).join('\n'), lang));
  }
  const lexed = lexCode(text, lang);
  const { toks } = lexed;
  for (let i = 1, depth = 0; i < toks.length; i++) {
    if (toks[i - 1] === '{') depth++;
    else if (toks[i - 1] === '}') depth--;
    const declarator = toks[i - 1] === '*' ? toks[i - 2] : toks[i - 1];
    if (depth || toks[i] !== symbol || !DECLARATORS.has(declarator)) continue;
    let end = i + 1;
    for (let d = 0, opened = false; end < toks.length; end++) {
      if (toks[end] === '{') { d++; opened = true; } else if (toks[end] === '}') { if (--d <= 0 && opened) break; } else if (d === 0 && (toks[end] === ';' || (!opened && lexed.lines[end] !== lexed.lines[end - 1] && ['export', 'function', 'const', 'let', 'var', 'class', 'import'].includes(toks[end])))) break;
    }
    const start = toks[i - 1] === '*' ? i - 2 : i - 1;
    return alphaLexemes({ toks: toks.slice(start, end + 1), kinds: lexed.kinds.slice(start, end + 1) });
  }
  return null;
}

const gramSet = (lexemes, k) => new Set(lexemes ? grams(lexemes, k) : []);

function checkSubtraction(ctx, delta, claim) {
  const { base, head, touched } = ctx;
  const violations = [];
  const say = (rule, detail, extra = {}) => violations.push({ reason: 'subtraction-violated', rule, code: rule, detail: `${rule}: ${detail}`, ...extra });
  const targets = (claim.retire ?? claim.retires ?? claim.retireTargets ?? []).map(parseTarget).filter((t) => t.raw);
  const need = Math.max(1, Math.floor(Number(claim.minTokens) || 1));

  // 1. Mass. Outside tests it must not grow and must shrink by `need`; a change the non-test meter cannot see is judged in total.
  const sees = touched.some((t) => NON_TEST.includes((t.after ?? t.before).cls));
  const removed = sees ? -delta.nonTest : -delta.total;
  if ((sees && delta.nonTest > 0) || removed < need) {
    say('subtraction-not-negative', `a subtraction must add nothing outside tests and remove at least ${need} token(s) (outside tests, or in total when only tests change); non-test mass ${signed(delta.nonTest)} (src ${signed(delta.src.mass)}, data ${signed(delta.data.mass)}, doc ${signed(delta.doc.mass)}, generated ${signed(delta.generated.mass)}), total ${signed(delta.total)}`, { nonTest: delta.nonTest, total: delta.total });
  }

  // 2. Every target names something that exists at the base.
  const productBase = [...base].filter(([, e]) => e.cls !== 'test' && e.rec.code);
  const productHead = [...head].filter(([, e]) => e.cls !== 'test' && e.rec.code);
  const unknown = targets.filter(({ file, symbol }) => {
    if (file && !symbol) return ![...base.keys()].some((f) => underPath(f, file));
    if (file) {
      const e = base.get(file);
      return !e || !(declares(e.rec, symbol) || e.rec.ids.includes(fnv(symbol)));
    }
    return !productBase.some(([, e]) => declares(e.rec, symbol));
  });
  if (unknown.length) say('unknown-target', `retire target(s) that do not exist at the base: ${unknown.map((t) => t.raw).join(', ')}`, { targets: unknown.map((t) => t.raw) });
  const known = targets.filter((t) => !unknown.includes(t));

  // 3. Retired things are gone, and nothing outside tests still names them. A qualified target is looked
  // for in its own file, the files importing it and the re-export wrappers in between: a homonym elsewhere is not it.
  const graph = ctx.imports();
  const importersOf = (files) => {
    const reach = new Set(files);
    for (let grew = true, rounds = 0; grew && rounds < 6; rounds++) {
      grew = false;
      for (const [file, targets] of graph) {
        if (!reach.has(file) && head.get(file).rec.wrapper && targets.some((t) => reach.has(t))) { reach.add(file); grew = true; }
      }
    }
    return [...graph].filter(([file, targets]) => reach.has(file) || targets.some((t) => reach.has(t))).map(([file]) => file);
  };
  const alive = [];
  const referenced = [];
  for (const t of known) {
    if (t.file && !t.symbol) {
      const left = [...head.keys()].filter((f) => underPath(f, t.file));
      if (left.length) alive.push(`${t.raw} (${list(left, 3)})`);
      const users = [...graph].filter(([file, targets]) => !underPath(file, t.file) && targets.some((target) => underPath(target, t.file))).map(([file]) => file);
      if (users.length) referenced.push(`${t.raw} imported by ${list(users, 3)}`);
      continue;
    }
    const h = fnv(t.symbol);
    if (t.file) {
      const e = head.get(t.file);
      if (e && declares(e.rec, t.symbol)) alive.push(`${t.raw} (still declared or exported in ${t.file})`);
      const users = importersOf([t.file]).filter((file) => head.get(file)?.rec.ids.includes(h));
      if (users.length) referenced.push(`${t.raw} named by ${list(users, 3)}`);
    } else {
      const left = productHead.filter(([, e]) => declares(e.rec, t.symbol)).map(([file]) => file);
      if (left.length) alive.push(`${t.raw} (still declared in ${list(left, 3)})`);
      const users = productHead.filter(([, e]) => e.rec.ids.includes(h)).map(([file]) => file).filter((file) => !left.includes(file));
      if (users.length) referenced.push(`${t.raw} named by ${list(users, 3)}`);
    }
  }
  if (alive.length) say('retired-not-dead', `still present at the head: ${alive.join('; ')} (delete the declaration, not only its export)`, { targets: alive });
  if (referenced.length) say('retired-reference', `product code still references retired target(s): ${referenced.join('; ')}`, { targets: referenced });

  // 4. A retired declaration's body may not come back under another name, path or class.
  const symbolTargets = known.filter((t) => t.symbol);
  if (symbolTargets.length) {
    const baseText = ctx.read([...base].filter(([file, e]) => e.rec.code && symbolTargets.some((t) => (t.file ? t.file === file : declares(e.rec, t.symbol)))));
    const changed = touched.filter((t) => t.after && t.after.rec.code);
    const text = ctx.read([...changed.map((t) => [t.file, t.after]), ...changed.filter((t) => t.before).map((t) => [t.file, t.before])]);
    const added = new Set();
    for (const t of changed) {
      const now = lexemesOf(text(t.after), t.file).alpha;
      const was = t.before ? gramSet(lexemesOf(text(t.before), t.file).alpha, BODY_GRAM) : new Set();
      if (now) for (const g of grams(now, BODY_GRAM)) if (!was.has(g)) added.add(g);
    }
    const returned = [];
    for (const t of symbolTargets) {
      const homes = t.file ? [t.file] : productBase.filter(([, e]) => declares(e.rec, t.symbol)).map(([file]) => file);
      for (const file of homes) {
        const body = gramSet(declarationTokens(baseText(base.get(file)), file, t.symbol), BODY_GRAM);
        if (!body.size) continue;
        const back = [...body].filter((g) => added.has(g)).length;
        if (back / body.size >= 0.5) returned.push(`${t.raw} (${Math.round((100 * back) / body.size)}% of its body)`);
      }
    }
    if (returned.length) say('retired-body-return', `code this change adds repeats a retired declaration: ${returned.join('; ')}`, { targets: returned });
  }

  // 5. Generated output may not grow inside a subtraction.
  if (delta.generated.mass > 0) {
    say('generated-write', `adds ${delta.generated.mass} token(s) under generated paths (${list(delta.files.filter((f) => f.cls === 'generated' && f.mass > 0).map((f) => f.file), 3)}): code moved into dist/, build/ or vendor/ is not removed`);
  }

  // 6. No export disappears that was not listed (unless it moved to another module).
  if (known.length) {
    const listed = (file, symbol) => known.some((t) => (t.file && !t.symbol && underPath(file, t.file)) || (t.symbol === symbol && (!t.file || t.file === file)));
    const movedTo = new Set(delta.addedExports.map((entry) => entry.slice(entry.lastIndexOf(':') + 1)));
    const unlisted = delta.removedExports.filter((entry) => {
      const file = entry.slice(0, entry.lastIndexOf(':'));
      const symbol = entry.slice(entry.lastIndexOf(':') + 1);
      const e = head.get(file);
      return e && e.cls === 'src' && !listed(file, symbol) && !movedTo.has(symbol);
    });
    if (unlisted.length) say('unlisted-removal', `removes export(s) the claim does not retire: ${list(unlisted, 6)}`, { exports: unlisted });
  }

  // 7. Product code does not import test paths.
  if (delta.testImports.length) {
    say('test-path-laundering', `product code imports test-classified file(s): ${delta.testImports.map((t) => `${t.file} -> ${t.imports.join(', ')}`).join('; ')} (code a product file imports is product code wherever it lives)`, { testImports: delta.testImports });
  }

  // 8. No dependency is added: package.json by its parsed dependency names (any layout), other manifests by their diff lines.
  const manifests = touched.filter((t) => /(?:^|\/)(?:package\.json|pyproject\.toml|Cargo\.toml|go\.mod)$/.test(t.file));
  if (manifests.length) {
    const npm = manifests.filter((t) => /(?:^|\/)package\.json$/.test(t.file));
    const others = manifests.filter((t) => !npm.includes(t));
    const text = ctx.read(npm.flatMap((t) => [t.before, t.after].filter(Boolean).map((e) => [t.file, e])));
    const added = [];
    for (const t of npm) {
      const was = (t.before && packageDependencies(text(t.before))) || new Set();
      for (const name of (t.after && packageDependencies(text(t.after))) || []) if (!was.has(name)) added.push(name);
    }
    let lines = 0;
    if (others.length) {
      const args = ['diff', '--no-renames', '--no-color', '--no-ext-diff', ctx.baseSha, ...(ctx.headSha ? [ctx.headSha] : []), '--', ...others.map((t) => t.file)];
      try { lines = Math.max(0, countManifestDependencyDelta(gitText(ctx.repoDir, args))); } catch { lines = 0; }
    }
    const count = added.length + lines;
    if (count > 0) say('dependency-added', `adds ${count} manifest dependenc${count > 1 ? 'ies' : 'y'}${added.length ? ` (${list(added, 5)})` : ''}: code moved into a dependency is not removed`, { dependencies: added });
  }

  // 9. No type or lint check is switched off.
  const escapes = touched.filter((t) => (t.after ?? t.before).cls !== 'test').reduce((sum, t) => sum + (t.after?.rec.escapes ?? 0) - (t.before?.rec.escapes ?? 0), 0);
  if (escapes > 0) say('check-suppressed', `adds ${escapes} type or lint escape(s) (@ts-ignore, @ts-expect-error, eslint-disable, : any, as any, ...) to code that stays`);

  // 10. A guard in code that stays stays (an equivalent guard predicate in the same module is enough).
  const retiredDecl = (file, decl) => known.some((t) => (t.file && !t.symbol && underPath(file, t.file)) || (t.symbol && t.symbol === decl && (!t.file || t.file === file)));
  const addedPredicates = new Set();
  for (const t of touched) if (t.after && t.after.cls !== 'test') for (const [, pred] of metaOf(t.after.rec).g) addedPredicates.add(pred);
  const dropped = [];
  for (const t of touched) {
    if (!t.before || t.before.cls === 'test' || !t.before.rec.code) continue;
    const kept = new Set(t.after ? metaOf(t.after.rec).g.map(([, pred]) => pred) : []);
    for (const [decl, pred] of metaOf(t.before.rec).g) {
      if (retiredDecl(t.file, decl) || kept.has(pred) || (!t.after && addedPredicates.has(pred))) continue;
      dropped.push(`${t.file}${decl ? `#${decl}` : ''} \`${pred}\``);
    }
  }
  if (dropped.length) say('guard-removed', `drops guard(s) from code that stays: ${list([...new Set(dropped)], 4)} (only what the claim retires may take its guards with it)`, { guards: [...new Set(dropped)] });
  return violations;
}

// ---------------------------------------------------------------------------------------------
// Lifecycle ratchets: file length, domain placement, zombie declarations, the test budget.

function readConfigMaxLines(stateDir) {
  try { return Number(JSON.parse(fs.readFileSync(path.join(stateDir, 'config.json'), 'utf8')).entropy?.maxFileLines) || null; } catch { return null; }
}

function domainsAt(ctx, tree) {
  const e = tree.get('domains.json');
  if (!e) return null;
  try {
    const doc = JSON.parse(ctx.read([['domains.json', e]])(e));
    const asList = (v) => (Array.isArray(v) ? v : v ? [v] : []).map(String).filter(Boolean);
    const domains = Object.entries(doc?.domains ?? {}).filter(([, d]) => typeof d?.home === 'string')
      .map(([name, d]) => ({ name, home: d.home, areas: [d.home, ...asList(d.owns)] }));
    return { domains, adapters: asList(doc?.adapters) };
  } catch { return null; }
}

const ZOMBIE_IDENT = /^[A-Za-z_]\w{3,}$/;
const MAX_ZOMBIE_CANDIDATES = 200;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function checkLifecycle(ctx, delta, claim, cap) {
  const { base, head, touched } = ctx;
  const violations = [];
  const say = (rule, detail, extra = {}) => violations.push({ reason: rule, rule, code: rule, detail: `${rule}: ${detail}`, ...extra });
  const srcCode = (e) => e && e.cls === 'src' && e.rec.code;

  // (a) Length ratchet: no touched src file crosses the cap, and one already past it does not grow.
  if (cap > 0) {
    const over = touched.filter((t) => srcCode(t.after) && t.after.rec.lines > cap
      && (!t.before || t.before.rec.lines <= cap || t.after.rec.lines > t.before.rec.lines));
    if (over.length) say('line-ratchet-exceeded', `${list(over.map((t) => `${t.file} ${t.before ? `${t.before.rec.lines} -> ` : ''}${t.after.rec.lines} lines`), 4)} (cap ${cap}): split by responsibility, or shrink a file already past the cap before adding to it`, { files: over.map((t) => t.file), cap });
  }

  // (b) Placement: a new src file outside every declared domain home and adapter.
  const baseDomains = domainsAt(ctx, base);
  if (baseDomains) {
    const headDomains = domainsAt(ctx, head) ?? baseDomains;
    const domains = [...baseDomains.domains, ...headDomains.domains];
    const adapters = [...baseDomains.adapters, ...headDomains.adapters];
    const domainOf = (file) => domains.find((d) => d.areas.some((area) => scopeCovers(area, file))) ?? null;
    const graph = ctx.imports();
    for (const t of touched) {
      if (t.before || !srcCode(t.after) || domainOf(t.file) || adapters.some((a) => scopeCovers(a, t.file))) continue;
      const votes = new Map();
      const neighbors = [...(graph.get(t.file) ?? []), ...[...graph].filter(([, targets]) => targets.includes(t.file)).map(([file]) => file)];
      for (const file of neighbors) {
        const d = domainOf(file);
        if (d) votes.set(d, (votes.get(d) ?? 0) + 1);
      }
      const dominant = [...votes].sort((a, b) => b[1] - a[1])[0]?.[0];
      const pkg = inferPackageRoot(t.file);
      const grown = delta.files.filter((f) => f.cls === 'src' && inferPackageRoot(f.file) === pkg).reduce((n, f) => n + f.mass, 0) > 0;
      if (dominant) say('misplaced-file', `${t.file} is new outside every domain home, and its imports tie it to domain ${dominant.name}: move it under ${dominant.home}`, { file: t.file, domain: dominant.name, home: dominant.home });
      else if (grown && !(claim?.contracts ?? []).length) say('split-tax', `${t.file} adds src mass to ${pkg} outside every domain home in domains.json: declare its domain home (or cite a contract) instead of growing an unowned area`, { file: t.file });
    }
  }

  // (c) Zombie declarations: the last src read of a name goes while a key still declares it.
  const changedText = ctx.read(touched.flatMap((t) => [t.before, t.after].filter((e) => e?.rec.code).map((e) => [t.file, e])));
  const removedFrom = (t) => {
    const now = new Set(t.after?.rec.ids ?? []);
    const was = new Set(t.before.rec.ids);
    const out = new Set();
    for (const word of changedText(t.before).match(/[A-Za-z_]\w{3,}/g) ?? []) {
      if (ZOMBIE_IDENT.test(word) && !KEYWORDS.has(word) && was.has(fnv(word)) && !now.has(fnv(word))) out.add(word);
    }
    return out;
  };
  const candidates = new Set();
  const testRemoved = new Set();
  for (const t of touched) {
    if (!t.before?.rec.code) continue;
    if (t.before.cls === 'src') for (const w of removedFrom(t)) candidates.add(w);
    else if (t.before.cls === 'test') for (const w of removedFrom(t)) testRemoved.add(w);
  }
  if (candidates.size) {
    const names = [...candidates].sort().slice(0, MAX_ZOMBIE_CANDIDATES);
    const hashes = new Set(names.map(fnv));
    const pick = (tree, withData) => [...tree].filter(([, e]) => (e.cls === 'src' && e.rec.code && e.rec.ids.some((h) => hashes.has(h)))
      || (withData && e.cls === 'data' && e.rec.lines < 5000));
    const baseFiles = pick(base, false);
    const headFiles = pick(head, true);
    const text = ctx.read([...baseFiles, ...headFiles]);
    const retired = new Set((claim?.retire ?? claim?.retires ?? []).map((r) => parseTarget(r).symbol).filter(Boolean));
    const zombies = [];
    for (const name of names) {
      const word = new RegExp(`\\b${escapeRe(name)}\\b`, 'g');
      const key = new RegExp(`(?:^|[{,(;])[ \\t]*(?:readonly[ \\t]+)?["']?${escapeRe(name)}["']?[ \\t]*\\??[ \\t]*:(?!:)`, 'gm');
      const tally = (files) => {
        let reads = 0;
        let keys = 0;
        for (const [, e] of files) {
          const body = text(e);
          const k = body.match(key)?.length ?? 0;
          keys += k;
          if (e.cls === 'src') reads += Math.max(0, (body.match(word)?.length ?? 0) - k);
        }
        return { reads, keys };
      };
      const was = tally(baseFiles.filter(([, e]) => e.rec.ids.includes(fnv(name))));
      if (was.reads < 1) continue;
      const now = tally(headFiles.filter(([, e]) => e.cls === 'data' || e.rec.ids.includes(fnv(name))));
      if (now.reads === 0 && now.keys > 0) zombies.push(name);
    }
    if (zombies.length) {
      say('zombie-declaration', `${list(zombies, 5)} lost its last src read but is still declared as a property, type member or data key: delete the declaration too, or keep a reader`, { symbols: zombies });
      const codeleted = zombies.filter((name) => testRemoved.has(name) && !retired.has(name));
      if (codeleted.length) say('witness-codeleted', `the test that witnessed ${list(codeleted, 5)} was deleted together with its reader while the declaration stays: name it in claim.retire, or keep the witness`, { symbols: codeleted });
    }
  }

  // (d) Test budget and test retirement.
  if (Number.isFinite(claim?.testBudget) && delta.test.lines > claim.testBudget) {
    say('test-budget-exceeded', `adds ${delta.test.lines} test line(s), budget ${claim.testBudget}: extend an existing suite or import a shared fixture`, { lines: delta.test.lines, budget: claim.testBudget });
  }
  if (claim?.retireTests) {
    const listed = (claim.retire ?? []).map((r) => parseTarget(r).file).filter(Boolean);
    const added = touched.filter((t) => t.status === 'A' && t.after.cls === 'test').map((t) => t.file);
    const removed = touched.filter((t) => t.status === 'D' && t.before.cls === 'test' && !listed.some((f) => underPath(t.file, f) || scopeCovers(f, t.file))).map((t) => t.file);
    if (added.length) say('test-added-in-retire', `a test retirement adds test file(s): ${list(added, 4)}`, { files: added });
    if (delta.test.mass >= 0) say('subtraction-not-negative', `a test retirement must shrink test mass; test mass ${signed(delta.test.mass)}`, { test: delta.test.mass });
    if (removed.length) say('unlisted-test-removal', `deletes test file(s) the claim does not retire: ${list(removed, 4)}`, { files: removed });
  }
  return violations;
}

function describeAlarms(ctx, delta, clones) {
  const alarms = [];
  const say = (kind, detail, extra = {}) => alarms.push({ kind, detail: `ENTROPY ${kind}: ${detail}`, summary: `ENTROPY ${kind}: ${detail}`, ...extra });
  if (delta.newWrappers.length) say('wrapper-added', `adds ${delta.newWrappers.length} re-export-only file(s) (${list(delta.newWrappers, 3)}): one more path to the same code and no behavior`, { files: delta.newWrappers });
  if (delta.orphaned.length) {
    const names = delta.orphaned.map((o) => `${o.file}:${o.symbol}`);
    say('orphaned-export', `${names.length} export(s) lost their last product user and stay behind (${list(names, 3)}): delete them here or retire them in a subtraction claim`, { targets: delta.orphaned });
  }
  const regexFiles = delta.files.filter((f) => f.cls === 'src' && f.regexes > 0);
  if (regexFiles.length) {
    say('regex-added', `adds ${regexFiles.reduce((n, f) => n + f.regexes, 0)} regex literal(s) to product code (${list(regexFiles.map((f) => `${f.file} +${f.regexes}`), 3)}): a pattern that repairs output after the fact is a symptom; find where the information was lost`, { files: regexFiles.map((f) => f.file) });
  }
  const rigid = (c) => (c.cls === 'src' || c.cls === 'test') && (c.ofCls === 'src' || c.ofCls === 'test');
  const soft = clones.filter((c) => c.run >= CLONE_RUN && !rigid(c));
  if (soft.length) say('style-or-migration-clone', `${list(soft.map((c) => `${c.file} repeats ${c.run} lexemes of ${c.of}`), 3)} (style sheets, snapshots, generated and data files are said, never refused)`, { targets: soft.map(({ file, run, of }) => ({ file, run, of })) });
  const near = clones.filter((c) => rigid(c) && c.run >= CLONE_ALARM && c.run < CLONE_RUN);
  if (near.length) say('clone-run', `${list(near.map((c) => `${c.file} repeats ${c.run} lexemes of ${c.of}`), 3)} (refused from ${CLONE_RUN} up)`, { targets: near.map(({ file, run, of }) => ({ file, run, of })) });
  const type2 = clones.filter((c) => c.type2Run >= CLONE_RUN && c.run < CLONE_RUN && c.cls !== 'generated');
  if (type2.length) say('type2-clone', `${list(type2.map((c) => `${c.file} repeats ${c.type2Run} lexemes of ${c.type2Of} with names changed`), 3)}: extract the shared shape, or say why the copy must diverge`, { targets: type2.map(({ file, type2Run, type2Of }) => ({ file, run: type2Run, of: type2Of })) });
  return alarms;
}

/**
 * The entropy gate on `baseSha -> headSha` (or the working tree). Rigid, refused:
 * `clone-added` (an added run of at least 400 lexemes in a src or test file that another src or test file
 * at the head holds; `claim.allowClone` and `claim.consolidate` are exempt) and, for a claim with
 * `subtract` or `retire`, `subtraction-violated` (mass, targets, references, body return, generated
 * writes, unlisted removals, test-path laundering, dependencies, suppressed checks, dropped guards).
 * Lifecycle ratchets: `line-ratchet-exceeded` (cap from `maxFileLines`, the claim or `<stateDir>/config.json`
 * entropy.maxFileLines), `misplaced-file` / `split-tax` (base has domains.json), `zombie-declaration` /
 * `witness-codeleted`, `test-budget-exceeded` and, for `retireTests`, `test-added-in-retire`,
 * `subtraction-not-negative`, `unlisted-test-removal`. Flexible, said: `alarms`.
 */
export function evaluateEntropyGate(repoDir, { baseSha, headSha = null, claim = null, stateDir = null, maxFileLines = null } = {}) {
  const ctx = openContext(repoDir, { baseSha, headSha, stateDir });
  const delta = computeDelta(ctx);
  const clones = findClones(ctx);
  const violations = [];
  const rigid = clones.filter((c) => c.run >= CLONE_RUN && (c.cls === 'src' || c.cls === 'test') && (c.ofCls === 'src' || c.ofCls === 'test'));
  const best = rigid[0] ?? null;
  if (best && !claim?.allowClone && !claim?.consolidate) {
    const rows = fixtureRows(ctx.head, ctx.read, [best.file, best.of]).slice(0, 3);
    const fixtures = rows.map(fixtureLine);
    const hint = best.cls === 'test' && rows.length ? ` Shared test support: ${rows.map((r) => `${r.file} (${list(r.exports, 3)})`).join('; ')}.` : '';
    violations.push({
      reason: 'clone-added', rule: 'clone-added', code: 'clone-added', file: best.file, of: best.of, run: best.run, cloned: best.cloned, fixtures,
      detail: `clone-added: ${best.file} adds a run of ${best.run} lexemes that ${best.of} already holds. Import it from ${best.of}, or move the shared part into one module both import; copies are refused from ${CLONE_RUN} lexemes up.${hint}`,
    });
  }
  const active = Boolean(claim?.subtract) || (claim?.retire ?? claim?.retires ?? claim?.retireTargets ?? []).length > 0;
  const subtractionViolations = active ? checkSubtraction(ctx, delta, claim) : [];
  violations.push(...subtractionViolations);
  const cap = Number(maxFileLines ?? claim?.maxFileLines ?? readConfigMaxLines(stateDir ?? path.join(repoDir, '.warp'))) || 0;
  violations.push(...checkLifecycle(ctx, delta, claim, cap));
  const reason = violations[0]?.reason ?? null;
  return {
    ok: violations.length === 0,
    reason,
    detail: violations.map((v) => v.detail).join('\n'),
    violations,
    alarms: describeAlarms(ctx, delta, clones),
    delta,
    clone: { best, refused: Boolean(best && !claim?.allowClone && !claim?.consolidate), runs: clones.slice(0, MAX_TARGETS) },
    subtraction: { active, ok: subtractionViolations.length === 0, rules: subtractionViolations.map((v) => v.rule), violations: subtractionViolations },
  };
}

// ---------------------------------------------------------------------------------------------
// Census: the debt one tree carries, in any language.

/** Groups of files sharing sampled fingerprints worth at least `minLexemes` (an estimate, for a plan). */
// Sampled hits only nominate pairs (a 1-in-8 sample is noisy near the line); each nominated pair is then
// measured exactly on its full k-gram streams, as the gate measures a copy, and grouped by union-find.
const MAX_CENSUS_PAIRS = 256;
function treeClones(tree, field, read, minLexemes = CLONE_RUN, accept = (cls) => cls === 'src' || cls === 'test') {
  const names = [];
  const owners = new Map();
  for (const [file, { cls, rec }] of tree) {
    const fp = rec[field];
    if (!accept(cls) || !fp?.length) continue;
    const idx = names.push(file) - 1;
    for (let i = 0; i < fp.length; i++) {
      const list = owners.get(fp[i]);
      if (!list) owners.set(fp[i], [idx]);
      else if (list.at(-1) !== idx) list.push(idx);
    }
  }
  const pairs = new Map();
  for (const holders of owners.values()) {
    for (let b = 1; b < holders.length && b < 64; b++) {
      const key = holders[0] * 1048576 + holders[b];
      pairs.set(key, (pairs.get(key) ?? 0) + 1);
    }
  }
  const nominated = [...pairs].filter(([, hits]) => hits * (SAMPLE_MASK + 1) + K - 1 >= minLexemes / 2)
    .sort((x, y) => y[1] - x[1] || x[0] - y[0]).slice(0, MAX_CENSUS_PAIRS);
  if (!nominated.length) return [];
  const involved = [...new Set(nominated.flatMap(([key]) => [Math.floor(key / 1048576), key % 1048576]))];
  const text = read(involved.map((i) => [names[i], tree.get(names[i])]));
  const streams = new Map();
  const stream = (i) => {
    if (!streams.has(i)) {
      const lexed = lexemesOf(text(tree.get(names[i])), names[i]);
      const list = grams((field === 't2' ? lexed.alpha : lexed.exact) ?? [], K);
      streams.set(i, { list, set: new Set(list), fresh: new Uint8Array(list.length).fill(1) });
    }
    return streams.get(i);
  };
  const parent = names.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; };
  const shared = new Map();
  for (const [key] of nominated) {
    const a = Math.floor(key / 1048576);
    const b = key % 1048576;
    const mine = stream(a);
    const lexemes = longestRun(mine.list, mine.fresh, stream(b).set).run;
    if (lexemes < minLexemes) continue;
    parent[find(a)] = find(b);
    for (const i of [a, b]) shared.set(i, Math.max(shared.get(i) ?? 0, lexemes));
  }
  const groups = new Map();
  for (const i of shared.keys()) {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(i);
  }
  return [...groups.values()].map((group) => ({
    files: group.map((i) => names[i]).sort(),
    sharedLexemes: Math.max(...group.map((i) => shared.get(i))),
    copies: group.length - 1,
  })).sort((a, b) => b.sharedLexemes * b.copies - a.sharedLexemes * a.copies || (a.files[0] < b.files[0] ? -1 : 1));
}

/** The full read-only debt census of one tree: stock, clone groups, wrappers, unused and test-only exports, regex stock. */
export function scanEntropyDebt(repoDir, { commitSha = null, stateDir = null } = {}) {
  const tree = scanTree(repoDir, { commitSha, stateDir });
  const totals = Object.fromEntries([...CLASSES, 'total'].map((cls) => [cls, bucket()]));
  const byBlob = new Map();
  for (const [file, { cls, blob, rec }] of tree) {
    for (const key of [cls, 'total']) {
      totals[key].mass += rec.mass;
      totals[key].lines += rec.lines;
      totals[key].files++;
    }
    if (rec.lines >= 20) byBlob.set(blob, [...(byBlob.get(blob) ?? []), file]);
  }
  const census = referenceCensus(tree, null, { definers: (cls, file) => cls === 'src' && !/(?:^|\/)bin\//.test(file) });
  const read = textReader(repoDir);
  const exact = treeClones(tree, 'fp', read);
  const exactGroup = new Map(exact.flatMap((g, idx) => g.files.map((file) => [file, idx])));
  const wrappers = [...tree].filter(([, e]) => e.cls !== 'test' && e.rec.wrapper).map(([file, e]) => ({ file, target: metaOf(e.rec).w }));
  return {
    commitSha: tree.commitSha,
    totals,
    cloneGroups: exact,
    type2Alarms: treeClones(tree, 't2', read).filter((g) => new Set(g.files.map((file) => exactGroup.get(file) ?? file)).size > 1),
    duplicateBlobs: [...byBlob.values()].filter((files) => files.length > 1).map((files) => ({ files, copies: files.length - 1, lines: tree.get(files[0]).rec.lines })),
    wrappers: wrappers.map((w) => w.file),
    singleTargetWrappers: wrappers.filter((w) => w.target),
    unusedExports: [...census.values()].filter((d) => !d.src && !d.test).map(({ file, key }) => ({ file, symbol: key.slice(file.length + 1) })),
    testOnlyExports: [...census.values()].filter((d) => !d.src && d.test).map(({ file, key }) => ({ file, symbol: key.slice(file.length + 1) })),
    regexFiles: [...tree].filter(([, e]) => e.cls === 'src' && e.rec.regexes > 0).map(([file, e]) => ({ file, regexes: e.rec.regexes })).sort((a, b) => b.regexes - a.regexes),
  };
}

// ---------------------------------------------------------------------------------------------
// Cleanliness: the fourth quantity, read from the working tree (every package, every language) and the store.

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

const windowKey = (lh, at, size) => {
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let k = at; k < at + size; k++) {
    a = Math.imul(a ^ lh[k], 0x01000193);
    b = Math.imul((b ^ lh[k]) + 0x7f4a7c15, 0x85ebca6b) ^ (b >>> 15);
  }
  return (a >>> 0) * 2097152 + ((b >>> 0) & 0x1fffff);
};

/**
 * Windows of `size` structural lines that two or more files share, coalesced: consecutive windows across
 * the same files become one maximal span, so a copied 40-line block is one entry, not 35.
 */
function sharedWindows(entries, size) {
  const first = new Map(); // key -> [fileIdx, at], for a window seen once
  const repeated = new Map(); // key -> every [fileIdx, at], once a window is seen twice
  entries.forEach(({ rec }, f) => {
    for (let at = 0; at + size <= rec.lh.length; at++) {
      const key = windowKey(rec.lh, at, size);
      const hits = repeated.get(key);
      if (hits) { hits.push([f, at]); continue; }
      const seen = first.get(key);
      if (!seen) first.set(key, [f, at]);
      else repeated.set(key, [seen, [f, at]]);
    }
  });
  const spans = new Map(); // file-set signature -> windows ordered by first location
  for (const [key, hits] of repeated) {
    if (!hits.some(([f]) => f !== hits[0][0])) continue;
    const perFile = new Map();
    for (const [f, at] of hits) if (!perFile.has(f)) perFile.set(f, at);
    const ordered = [...perFile].sort((a, b) => a[0] - b[0]);
    const sig = ordered.map(([f]) => f).join(',');
    if (!spans.has(sig)) spans.set(sig, []);
    spans.get(sig).push({ key, ordered, hits });
  }
  const blocks = [];
  for (const windows of spans.values()) {
    windows.sort((a, b) => a.ordered[0][1] - b.ordered[0][1]);
    let cur = null;
    const close = () => {
      if (!cur) return;
      const locations = (cur.count === 1 ? cur.hits : cur.ordered).map(([f, at]) => ({ file: entries[f].file, startLine: entries[f].rec.ln[at] }))
        .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.startLine - b.startLine));
      blocks.push({ hash: sha256(`${size}:${cur.keys.join(',')}`), lineCount: size + cur.count - 1, locations });
    };
    for (const w of windows) {
      if (cur && w.ordered.every(([, at], idx) => at === cur.last[idx] + 1)) {
        cur.count++;
        cur.last = w.ordered.map(([, at]) => at);
        cur.keys.push(w.key);
      } else {
        close();
        cur = { count: 1, ordered: w.ordered, hits: w.hits, last: w.ordered.map(([, at]) => at), keys: [w.key] };
      }
    }
    close();
  }
  return blocks.sort((a, b) => (a.locations[0].file < b.locations[0].file ? -1 : a.locations[0].file > b.locations[0].file ? 1 : a.locations[0].startLine - b.locations[0].startLine));
}

function protectedExportsOf(store) {
  const out = new Set();
  for (const c of store?.listContracts?.() ?? []) {
    for (const entry of c.exports ?? []) {
      const at = String(entry).lastIndexOf(':');
      out.add(at > 0 ? String(entry) : `*:${entry}`);
    }
    for (const [file, symbols] of Object.entries(c.surfaceExports ?? {})) for (const symbol of symbols ?? []) out.add(`${file}:${symbol}`);
  }
  return out;
}

const ENTRY_FILE = /(?:^|\/)(?:cli|index|main|mod|lib|__init__)\.[^/]+$/;

/**
 * The structural half of cleanliness over every package and language: duplicate 6-line blocks across
 * product files, dead exports (none for a frozen contract surface), wave-named tests, monoliths, dead
 * documented commands. Non-enumerable: cloned test harnesses (12-line windows), re-export wrappers,
 * test lines and a per-package breakdown.
 */
export function scanStructuralCleanliness(repoDir, { graph = null, knownCommands = null, protectedExports = null, commitSha = null, stateDir = null } = {}) {
  const tree = scanTree(repoDir, { commitSha, stateDir });
  const isBin = isBinPath;
  const product = [];
  const tests = [];
  const waveNamedTestFiles = [];
  const monoliths = [];
  const packages = new Map();
  let totalSrcLines = 0;
  let totalTestLines = 0;
  const pkgOf = (file) => {
    const pkg = inferPackageRoot(file);
    if (!packages.has(pkg)) packages.set(pkg, { pkg, srcFiles: 0, srcLines: 0, testFiles: 0, testLines: 0 });
    return packages.get(pkg);
  };
  for (const [file, e] of tree) {
    if (e.cls === 'test') {
      if (/^(v\d+|track\d*|r\d+|wave\d*|s\d+-t\d+)[-_]/i.test(path.posix.basename(file))) waveNamedTestFiles.push(file);
      if (!isCodeFilePath(file)) continue;
      tests.push({ file, rec: e.rec });
      totalTestLines += e.rec.lines;
      pkgOf(file).testFiles++;
      pkgOf(file).testLines += e.rec.lines;
    } else if (e.cls === 'src' && !isBin(file)) {
      product.push({ file, rec: e.rec });
      monoliths.push({ file, lines: e.rec.lines });
      totalSrcLines += e.rec.lines;
      pkgOf(file).srcFiles++;
      pkgOf(file).srcLines += e.rec.lines;
    }
  }
  const guarded = protectedExports ?? new Set();
  const protect = (file, symbol) => guarded.has(`${file}:${symbol}`) || guarded.has(`*:${symbol}`);
  const definitions = [];
  for (const { file, rec } of product) {
    if (!/(?:^|\/)(?:src|lib)\//.test(file) || ENTRY_FILE.test(file)) continue;
    const names = graph?.nodes?.get(file)?.exports ?? metaOf(rec).e;
    for (const symbol of names) if (symbol !== 'default' && symbol !== '*' && !protect(file, symbol)) definitions.push({ file, symbol });
  }
  const used = new Map(definitions.map(({ symbol }) => [fnv(symbol), new Set()]));
  for (const [file, e] of tree) {
    if (!isUser(file, e.cls, e.rec)) continue;
    for (let i = 0; i < e.rec.ids.length; i++) {
      const files = used.get(e.rec.ids[i]);
      if (files && files.size < 2) files.add(file);
    }
  }
  const deadExports = definitions.filter(({ file, symbol }) => ![...used.get(fnv(symbol))].some((f) => f !== file));
  monoliths.sort((a, b) => b.lines - a.lines);
  const top3 = monoliths.slice(0, 3).reduce((total, m) => total + m.lines, 0);
  const testToSrcLineRatio = totalSrcLines ? Number((totalTestLines / totalSrcLines).toFixed(4)) : 0;
  const result = {
    duplicateBlocks: sharedWindows(product, 6),
    deadExports,
    waveNamedTestFiles,
    monoliths,
    totalSrcLines,
    top3MonolithShare: totalSrcLines ? Number((top3 / totalSrcLines).toFixed(4)) : 0,
    deadDocCommands: findDeadCommands(repoDir, knownCommands),
  };
  const testFixtureClones = sharedWindows(tests, 12).map((c) => {
    const copies = new Set(c.locations.map((l) => l.file)).size;
    return { ...c, copies, redundantLines: c.lineCount * Math.max(0, copies - 1) };
  }).sort((a, b) => b.redundantLines - a.redundantLines);
  Object.defineProperties(result, {
    testFixtureClones: { value: testFixtureClones, enumerable: false },
    reExportWrappers: { value: product.filter(({ rec }) => rec.wrapper).map(({ file, rec }) => ({ file, lines: rec.lines, target: metaOf(rec).w })), enumerable: false },
    totalTestLines: { value: totalTestLines, enumerable: false },
    testToSrcRatio: { value: testToSrcLineRatio, enumerable: false },
    testToSrcLineRatio: { value: testToSrcLineRatio, enumerable: false },
    packageStats: { value: [...packages.values()].map((p) => ({ ...p, testToSrcRatio: p.srcLines ? Number((p.testLines / p.srcLines).toFixed(4)) : 0 })).sort((a, b) => b.testLines - a.testLines || (a.pkg < b.pkg ? -1 : 1)), enumerable: false },
  });
  return result;
}

function cleanlinessSnapshot({ store, repoDir, graph, knownCommands, minGreenPromotes = 5 }) {
  const scan = scanStructuralCleanliness(repoDir, { graph, knownCommands, protectedExports: protectedExportsOf(store), stateDir: store?.rootDir ?? null });
  const claims = (store?.listClaims?.() ?? []).filter(c => c.state !== 'RETIRED');
  const unanchored = claims.filter(c => !c.goalDecisionIds?.length && !c.contracts?.length);
  const anchoredClaims = claims.length - unanchored.length;
  const anchoredObligationRatio = claims.length ? anchoredClaims / claims.length : 1;
  const decisions = store?.listDecisions?.({ statuses: ['live'] }) ?? [];
  const unscoped = decisions.filter(d => !d.scope?.length && !d.denyWrites?.length && !d.probeIds?.length);
  const scopedDecisionRatio = decisions.length ? (decisions.length - unscoped.length) / decisions.length : 1;
  const probes = store?.listProbes?.() ?? [];
  const candidates = store?.demoteZeroRentProbes?.({ minGreenPromotes, dryRun: true })?.candidates ?? [];
  const duplicateBlockCount = scan.duplicateBlocks.length + scan.testFixtureClones.length;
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
    if (!targets.length) return;
    // A plan names the first targets and counts the rest: at a million lines it still fits a pipe.
    proposals.push({ kind, severity, summary, targets: targets.slice(0, MAX_TARGETS), ...(targets.length > MAX_TARGETS ? { total: targets.length } : {}) });
  };
  propose('unanchored-claims', 'high', 'Link claims to a goal or contract', unanchored.map(c => c.id));
  propose('unscoped-decisions', 'high', 'Specify scope, write fences or probes for live decisions', unscoped.map(d => d.id));
  propose('test-fixture-clones', 'high', 'Extract the shared test harness (@FIXTURES) instead of copying it between test files', scan.testFixtureClones);
  propose('zero-rent-probes', 'medium', 'Review probes eligible for demotion', candidates);
  propose('duplicate-blocks', 'medium', 'Review identical code across modules', scan.duplicateBlocks);
  propose('dead-exports', 'medium', 'Check external consumers before removing unused exports', scan.deadExports);
  propose('re-export-wrappers', 'medium', 'Collapse pass-through re-export files into the module they forward to', scan.reExportWrappers);
  propose('dead-doc-commands', 'medium', 'Update obsolete command examples', scan.deadDocCommands);
  propose('wave-named-tests', 'low', 'Group tests by behavior', scan.waveNamedTestFiles);
  propose('shortcuts', 'low', 'Review recorded shortcuts', harvestShortcuts(repoDir));
  return { needed: proposals.length > 0, cleanliness, proposals };
}

// ---------------------------------------------------------------------------------------------
// Context hygiene: the prompt files every agent reads, checked for rot.

const CONTEXT_FILES = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.cursorrules', 'SKILL.md', '.warp/NORTH_STAR.md', '.self-loop/NORTH_STAR.md'];
const LEGACY_SCRIPT = /\bself-loop-release\b|\b(?:call|lead-guard|gated-push|owner-words)\.mjs\b|\.warp-loop\b|\.t3\/projects\b/g;
const BRIEF_FILE = /brief[^/]*\.md$/i;
const NO_CAP = /\bno\s*<\s*500\s*L\b|\bno\s+500[- ]line\b/i;
const CAP = /<\s*500(?!\s*L\b)|不超过\s*500\s*行|(?:under|at most|max(?:imum)?)\s+500\s+lines/i;
const DO_NOT_COMMIT = /\b(?:do not|don't|never)\s+(?:git\s+)?commit\b|不要提交/i;
const MUST_COMMIT = /\b(?:must|always|then|required)\b[^.\n]*\bgit commit\b|\bgit commit\b[^.\n]*\b(?:must|required|mandatory)\b/i;
const BUILDER_OVERRIDE = /\bbuilder[^.\n]*\b(?:commit|override|over lead|follow this pack)\b/i;

/**
 * Deterministic rot check of the context files agents load (AGENTS.md, CLAUDE.md, SKILL.md, north stars,
 * briefs, `extraFiles`): dead local paths and legacy scripts, dangling [[wikilinks]] and @file.md imports,
 * rules that contradict across files, and ad-hoc brief files shadowing `.warp/dispatch/*.builder.md`.
 */
export function scanContextHygiene(repoDir, { extraFiles = [] } = {}) {
  const root = path.resolve(repoDir);
  const exists = (rel) => fs.existsSync(path.resolve(root, rel));
  const listDir = (dir) => { try { return fs.readdirSync(path.join(root, dir), { withFileTypes: true }); } catch { return []; } };
  const skills = [];
  const walkSkills = (dir, depth) => {
    for (const ent of listDir(dir)) {
      const rel = `${dir}/${ent.name}`;
      if (ent.isDirectory() && depth < 6 && !IGNORED_DIRS.has(ent.name)) walkSkills(rel, depth + 1);
      else if (ent.isFile() && ent.name === 'SKILL.md') skills.push(rel);
    }
  };
  walkSkills('skills', 0);
  const briefs = ['', '.warp'].flatMap((dir) => listDir(dir).filter((e) => e.isFile() && BRIEF_FILE.test(e.name)).map((e) => (dir ? `${dir}/${e.name}` : e.name)));
  const scannedFiles = [...new Set([...CONTEXT_FILES, ...skills, ...briefs, ...extraFiles.map((f) => slashed(path.relative(root, path.resolve(root, f))))])]
    .filter((f) => fs.statSync(path.join(root, f), { throwIfNoEntry: false })?.isFile()).sort();
  const issues = [];
  const add = (kind, file, line, detail) => issues.push({ kind, file, line, detail });
  const texts = new Map(scannedFiles.map((f) => [f, fs.readFileSync(path.join(root, f), 'utf8')]));
  const firstLine = (text, re) => text.split('\n').findIndex((l) => re.test(l)) + 1;
  for (const [file, text] of texts) {
    const dir = path.posix.dirname(file);
    text.split('\n').forEach((line, i) => {
      for (const m of line.matchAll(/\/home\/[^\s`'"()<>\[\],;*]+/g)) {
        const p = m[0].replace(/[.:]+$/, '');
        if (!fs.existsSync(p)) add('dead-path', file, i + 1, `${p} does not exist on this machine`);
      }
      for (const m of line.matchAll(LEGACY_SCRIPT)) add('legacy-script', file, i + 1, `${m[0]} is a retired script; use self-loop`);
      for (const m of line.matchAll(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g)) {
        const name = m[1].trim();
        if (![name, `${name}.md`].some((n) => exists(path.posix.join(dir, n)) || exists(n))) add('dangling-link', file, i + 1, `[[${name}]] resolves to no file`);
      }
      for (const m of line.matchAll(/(?:^|\s)@((?:~\/|\/|\.{1,2}\/)?[\w.\/-]+\.md)\b/g)) {
        const ref = m[1].startsWith('~/') ? path.join(os.homedir(), m[1].slice(2)) : m[1];
        if (!(path.isAbsolute(ref) ? fs.existsSync(ref) : exists(path.posix.join(dir, ref)) || exists(ref))) add('dangling-import', file, i + 1, `@${m[1]} resolves to no file`);
      }
    });
    if (briefs.includes(file)) add('shadow-brief', file, 1, `${file} shadows the dispatch pack; builders read .warp/dispatch/<claim>.builder.md only`);
  }
  const having = (re) => [...texts].filter(([, t]) => t.split('\n').some((l) => re.test(l))).map(([f]) => f);
  const noCap = having(NO_CAP);
  const cap = [...texts].filter(([, t]) => t.split('\n').some((l) => CAP.test(l.replace(NO_CAP, '')))).map(([f]) => f);
  const against = noCap.find((x) => cap.some((y) => y !== x));
  if (against) {
    add('conflicting-rules', against, firstLine(texts.get(against), NO_CAP), `"No <500L file-size gates" in ${against} contradicts a 500-line cap in ${cap.filter((f) => f !== against).join(', ')}`);
  }
  const doNot = [...texts].filter(([, t]) => t.split('\n').some((l) => DO_NOT_COMMIT.test(l) && !BUILDER_OVERRIDE.test(l))).map(([f]) => f);
  const must = having(MUST_COMMIT);
  if (doNot.length && must.length && !having(BUILDER_OVERRIDE).length) {
    add('conflicting-rules', doNot[0], firstLine(texts.get(doNot[0]), DO_NOT_COMMIT), `"do not commit" in ${doNot.join(', ')} contradicts a mandatory git commit in ${must.join(', ')} and no builder override says which wins`);
  }
  issues.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  return { ok: issues.length === 0, issues, scannedFiles };
}
