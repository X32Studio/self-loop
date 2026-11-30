// D-0016, D-0023, D-0064, D-0067, R-0006-judge, design/comment-admission.md#module-map-and-data-flow
import { createRequire, Module } from "node:module";

const at = (re, s, i) => { re.lastIndex = i; return re.exec(s); };
const lineEnd = (s, i) => { const n = s.indexOf("\n", i); return n < 0 ? s.length : n; };
const skipUntil = (s, i, mark) => { const n = s.indexOf(mark, i); return n < 0 ? s.length : n + mark.length; };
const escEnd = (s, i) => s.charCodeAt(i + 1) === 13 && s.charCodeAt(i + 2) === 10 ? i + 3 : i + 2;
const spanner = (spans, language, base = 0) =>
  (start, end, open, close, kind) => spans.push({ start: start + base, end: end + base, open, close, kind, language });

const IDC = "A-Za-z0-9_$\\u0080-\\uffff", wb = (p, f = "y") => new RegExp(`(?<![${IDC}])${p}`, f);
const RE_SPACE = /[ \t\r\n\v\f\xa0\ufeff\u2028\u2029]+/y;
const RE_ID = new RegExp(`[A-Za-z_$\\u0080-\\uffff\\\\][${IDC}\\\\]*`, "y");
const RE_ID_PLAIN = new RegExp(`[A-Za-z_$\\u0080-\\uffff][${IDC}]*`, "y");
const RE_NUM = new RegExp(`(?:\\d|\\.\\d)[${IDC}.\\\\]*`, "y");
const RE_DQ = /"(?:\\(?:\r\n|[\s\S])|[^"\\\n])*"?/y, RE_SQ = /'(?:\\(?:\r\n|[\s\S])|[^'\\\n])*'?/y;
const RE_REGEX = new RegExp(`\\/(?:\\\\[^\\r\\n\\u2028\\u2029]|\\[(?:\\\\[^\\r\\n\\u2028\\u2029]|[^\\]\\\\\\r\\n\\u2028\\u2029])*\\]|[^/\\\\\\[\\r\\n\\u2028\\u2029])+\\/[${IDC}\\\\]*`, "y");

function scanHashbang(s, push, rust = false) {
  if (!(rust ? /^#!(?![ \t]*\[)/.test(s) : s.startsWith("#!"))) return 0;
  const end = lineEnd(s, 0); push(0, end, "#!", "", "hashbang"); return end;
}
function scanBlock(s, i, push, nested = false) {
  if (!nested) { const n = s.indexOf("*/", i + 2), end = n < 0 ? s.length : n + 2; push(i, end, "/*", n < 0 ? "" : "*/", "block"); return end; }
  let d = 1, j = i + 2;
  while (j < s.length && d > 0) { if (s.startsWith("/*", j)) { d++; j += 2; } else if (s.startsWith("*/", j)) { d--; j += 2; } else j++; }
  push(i, j, "/*", d === 0 ? "*/" : "", "block"); return j;
}

let jsParser;
export function establishedJs(src) {
  try {
    if (!jsParser) {
      const source = process.binding("natives")["internal/deps/acorn/acorn/dist/acorn"];
      if (!source) return null;
      const mod = new Module("self-loop-acorn");
      mod.require = createRequire(import.meta.url); mod._compile(source, "self-loop-acorn.cjs"); jsParser = mod.exports;
    }
    for (const sourceType of ["module", "script"]) {
      const spans = [];
      try {
        jsParser.parse(src, { ecmaVersion: "latest", sourceType, allowHashBang: true, onComment(block, _v, start, end) {
          const hb = start === 0 && src.startsWith("#!");
          spans.push({ start, end, language: "js", kind: hb ? "hashbang" : block ? "block" : "line", open: hb ? "#!" : block ? "/*" : "//", close: block ? "*/" : "" });
        } });
        return spans;
      } catch {}
    }
  } catch {}
  return null;
}

const sameSpans = (a, b) => a.length === b.length && a.every((s, i) =>
  s.start === b[i].start && s.end === b[i].end && s.kind === b[i].kind && s.open === b[i].open && s.close === b[i].close);
export const SQL_READINGS = [{ escapes: false, nested: true }, { escapes: false, nested: false }, { escapes: true, nested: false }];

export function lexicalCoverage(src, language, { path = "" } = {}) {
  const unk = { confidence: "unknown", scope: "source", spans: null }, ok = spans => ({ confidence: "established", scope: "source", spans });
  if (typeof src !== "string" || src.includes("\0")) return unk;
  if (language === "js") return ok((!/\.(?:[mc]?ts|tsx|jsx)$/i.test(path) ? establishedJs(src) : null) ?? lexJs(src, 0, src.length, { jsx: !/\.[mc]?ts$/i.test(path) }));
  if (language === "sql") { const r = SQL_READINGS.map(c => sqlReading(src, c)); return r.every(x => sameSpans(r[0], x)) ? ok(r[0]) : unk; }
  return LEXERS[language] ? ok(LEXERS[language](src)) : unk;
}

const JS_REGEX_AFTER = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await", "extends", "default"]);
const JS_CONTROL = new Set(["if", "while", "for", "with"]);
const RE_JSX_OPEN = /<[ \t]*(?:>|[A-Za-z_$\u0080-\uffff])/y, RE_JSX_TAG = new RegExp(`[${IDC}.:\\-\\\\]*`, "y");
const RE_EXTENDS = new RegExp(`(?<![${IDC}\\\\])extends(?![${IDC}\\\\])`, "y");

export function lexJs(src, from = 0, to = src.length, { jsx = true, language = "js" } = {}) {
  const s = from === 0 && to === src.length ? src : src.slice(from, to), spans = [], push = spanner(spans, language, from);
  const line = i => { const end = lineEnd(s, i); push(i, end, "//", "", "line"); return end; };
  const scanStr = (c, i) => { const r = c === '"' ? RE_DQ : RE_SQ; at(r, s, i); return r.lastIndex; };
  const trivia = i => {
    while (i < s.length) { if (at(RE_SPACE, s, i)) i = RE_SPACE.lastIndex; else if (s.startsWith("//", i)) i = line(i); else if (s.startsWith("/*", i)) i = scanBlock(s, i, push); else break; }
    return i;
  };
  const container = i => Math.min(code(i, true) + 1, s.length);
  const template = i => { while (i < s.length) { if (s[i] === "`") return i + 1; i = s[i] === "\\" ? i + 2 : s[i] === "$" && s[i + 1] === "{" ? container(i + 2) : i + 1; } return s.length; };
  const genericTail = (i, angles = 1) => {
    while (i < s.length) {
      i = trivia(i); const c = s[i];
      if (c === "=" && s[i + 1] === ">") i += 2;
      else if (c === "<" || c === ">") { if (c === ">" && --angles === 0) return i + 1; if (c === "<") angles++; i++; }
      else if (c === "{") i = container(i + 1); else if (c === '"' || c === "'") i = scanStr(c, i); else if (c === "`") i = template(i + 1); else i++;
    }
    return s.length;
  };
  const element = i => {
    i = trivia(i + 1); if (s[i] === ">") return children(i + 1);
    const tm = at(RE_JSX_TAG, s, i); i = trivia(tm.index + tm[0].length);
    if (tm[0] === "const" && at(RE_ID_PLAIN, s, i)) { i = trivia(RE_ID_PLAIN.lastIndex); if (s[i] === ">") return i + 1; }
    if (s[i] === "=" || s[i] === ",") return genericTail(i + 1);
    if (s[i] === "<") i = genericTail(i + 1);
    while (i < s.length) {
      i = trivia(i); const c = s[i];
      if (c === "/" && s[i + 1] === ">") return i + 2;
      if (c === ">") return children(i + 1);
      if (c === ",") return genericTail(i + 1);
      if (c === "=") { const n = trivia(i + 1); if (!`"'<{`.includes(s[n] ?? "")) return genericTail(n); i = n; }
      else if (at(RE_EXTENDS, s, i)) { const n = trivia(i + 7); if (!">=/".includes(s[n] ?? "")) return genericTail(n); i = n; }
      else if (c === "{") i = container(i + 1); else if (c === '"' || c === "'") i = skipUntil(s, i + 1, c); else if (c === "<") i = element(i); else i++;
    }
    return s.length;
  };
  const children = i => {
    while (i < s.length) { if (s[i] === "{") i = container(i + 1); else if (s[i] === "<") { const n = trivia(i + 1); if (s[n] === "/") return skipUntil(s, n, ">"); i = element(i); } else i++; }
    return s.length;
  };
  function code(i, inBraces) {
    const parens = []; let regex = true, word = null, member = false, depth = 0;
    const set = (r, w = null, m = false) => { regex = r; word = w; member = m; };
    while (i < s.length) {
      if (at(RE_SPACE, s, i)) { i = RE_SPACE.lastIndex; continue; }
      const c = s[i];
      if (c === "/") {
        if (s[i + 1] === "/") i = line(i); else if (s[i + 1] === "*") i = scanBlock(s, i, push);
        else if (regex && at(RE_REGEX, s, i)) { i = RE_REGEX.lastIndex; set(false); } else { i += s[i + 1] === "=" ? 2 : 1; set(true); }
      } else if (c === '"' || c === "'") { i = scanStr(c, i); set(false); }
      else if (c === "`") { i = template(i + 1); set(false); }
      else if (c === "<" && s[i + 1] === "<") { i += s[i + 2] === "=" ? 3 : 2; set(true); }
      else if (c === "<" && jsx && regex && at(RE_JSX_OPEN, s, i)) { i = element(i); set(false); }
      else if (c === "#" || at(RE_ID, s, i)) {
        const j = c === "#" ? (at(RE_ID, s, i + 1) ? RE_ID.lastIndex : i + 1) : RE_ID.lastIndex, name = s.slice(i, j), kw = !member && c !== "#";
        set(kw && JS_REGEX_AFTER.has(name), kw ? (name === "await" && word === "for" ? word : name) : null); i = j;
      } else if (at(RE_NUM, s, i)) { i = RE_NUM.lastIndex; set(false); }
      else if (c === "{" || c === "}") { if (c === "}" && inBraces && depth === 0) return i; depth += c === "{" ? 1 : -1; i++; set(true); }
      else if (c === "(") { parens.push(word !== null && JS_CONTROL.has(word)); i++; set(true); }
      else if (c === ")" || c === "]") { i++; set(c === ")" && Boolean(parens.pop())); }
      else if (c === ".") { if (s.startsWith("...", i)) { i += 3; set(true); } else { i++; set(false, null, true); } }
      else if ((c === "+" || c === "-") && s[i + 1] === c) { i += 2; set(regex); }
      else if (c === "!" && !regex && s[i + 1] !== "=") i++;
      else { i++; set(true); }
    }
    return s.length;
  }
  code(from === 0 ? scanHashbang(s, push) : 0, false); return spans;
}

const SWIFT_REGEX_AFTER = new Set(["return", "case", "in", "where", "if", "guard", "while", "throw", "try", "await", "else", "repeat", "is", "as"]);
const rLine = open => [new RegExp(open.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "[^\\n]*", "y"),
  (_s, i, m, ctx) => { ctx.push(i, i + m[0].length, open, "", "line"); return i + m[0].length; }];
const rBlk = nested => [/\/\*/y, (s, i, _m, ctx) => scanBlock(s, i, ctx.push, nested)];
const rSkip = (re, rx = false) => [re, (_s, i, m, ctx) => { if (rx !== null) ctx.regex = rx; return i + m[0].length; }];
const R_SL = rLine("//"), R_HASH = rLine("#"), R_DASH = rLine("--"), R_BLOCK = rBlk(false), R_NBLOCK = rBlk(true);
const R_DQ = rSkip(RE_DQ), R_SQ = rSkip(RE_SQ), R_BT_MULTI = rSkip(/`[^`]*`?/y);
const R_TDQ = rSkip(/"""(?:\\(?:\r\n|[\s\S])|[^"\\]|"(?!"")|""(?!"))*(?:"""("{0,2})|$)/y);
const R_TSQ = rSkip(/'''(?:[^']|'(?!'')|''(?!'))*(?:'''('{0,2})|$)/y);
const R_SQL_DOLLAR = [wb("\\$(?:[A-Za-z_\\u0080-\\uffff][\\w\\u0080-\\uffff]*)?\\$"), (s, i, m) => skipUntil(s, i + m[0].length, m[0])];
const sqlQ = esc => [...(esc ? [] : [rSkip(/(?<![\w$])[eE]'(?:\\[\s\S]|''|[^'\\])*'?/y)]),
  rSkip(esc ? /'(?:\\[\s\S]|''|[^'\\])*'?/y : /'(?:''|[^'])*'?/y), rSkip(esc ? /"(?:\\[\s\S]|""|[^"\\])*"?/y : /"(?:""|[^"])*"?/y), rSkip(/`(?:``|[^`])*`?/y)];
const C_SPEC = { skip: /[^/"'RuUL0-9]+/y, rules: [R_SL, R_BLOCK, [wb('(?:R|u8R|uR|UR|LR)"([^()\\\\\\s]{0,16})\\('), (s, i, m) => skipUntil(s, i + m[0].length, ")" + m[1] + '"')],
  R_DQ, R_SQ, rSkip(wb(`\\d(?:[${IDC}]|'(?=[${IDC}]))*`))] };
const TABLES = {
  go: { rules: [R_SL, R_BLOCK, R_DQ, R_SQ, R_BT_MULTI], skip: /[^/"'`]+/y },
  rust: { skip: /[^/"'rbc]+/y, shebang: "rust", rules: [R_SL, R_NBLOCK, [wb('(?:r|br|cr)(#*)"'), (s, i, m) => skipUntil(s, i + m[0].length, '"' + m[1])],
    rSkip(/"(?:\\[\s\S]|[^"\\])*"?/y), rSkip(/'(?:\\[^\r\n][^'\r\n]*|[\uD800-\uDBFF][\uDC00-\uDFFF]|[^'\\\r\n])'/y)] },
  c: C_SPEC, cpp: C_SPEC, java: { rules: [R_SL, R_BLOCK, R_TDQ, R_DQ, R_SQ], skip: /[^/"']+/y },
  kotlin: { skip: /[^/"'`{}]+/y, shebang: 1, rules: [R_SL, R_NBLOCK, [/"""|"/y, (_s, i, m, ctx) => ctx.interp(i, { q: '"', multi: m[0].length === 3, kind: "kotlin" })], R_SQ, rSkip(/`[^`\n]*`?/y)] },
  swift: { shebang: 1, swift: 1, rules: [
    rSkip(RE_SPACE, null), R_SL, R_NBLOCK,
    [/(#+)("""|"|\/)/y, (s, i, m, ctx) => { ctx.regex = false; return m[2] === "/" ? skipUntil(s, i + m[0].length, "/" + m[1])
      : ctx.interp(i + m[1].length, { q: '"', multi: m[2].length === 3, hashes: m[1].length, kind: "swift" }); }],
    [/"""|"/y, (_s, i, m, ctx) => { ctx.regex = false; return ctx.interp(i, { q: '"', multi: m[0].length === 3, kind: "swift" }); }],
    [/\//y, (s, i, _m, ctx) => { if (ctx.regex && !at(RE_SPACE, s, i + 1) && at(RE_REGEX, s, i)) { ctx.regex = false; return RE_REGEX.lastIndex; } ctx.regex = true; return i + 1; }],
    R_BT_MULTI, [RE_ID_PLAIN, (_s, i, m, ctx) => { ctx.regex = SWIFT_REGEX_AFTER.has(m[0]); return i + m[0].length; }], rSkip(new RegExp(`\\d[${IDC}.]*`, "y")),
  ] },
  toml: { rules: [R_HASH, R_TDQ, R_DQ, R_TSQ, rSkip(/'[^'\n]*'?/y)], skip: /[^#"']+/y },
  css: { rules: [R_BLOCK, R_DQ, R_SQ, rSkip(/(?<![\w-])url\(\s*(?!["'])(?:\\[\s\S]|[^)\\])*\)?/iy)], skip: /[^/"'uU]+/y },
  python: { skip: /[^#"'rRuUbBfFtT()[\]{}:!]+/y, shebang: 1, rules: [R_HASH, [wb('([rRuUbBfFtT]|[rR][bBfFtT]|[bBfFtT][rR])?("""|\'\'\'|"|\')'),
    (_s, i, m, ctx) => ctx.interp(i + (m[1]?.length ?? 0), { q: m[2][0], multi: m[2].length === 3, fmt: /[fFtT]/.test(m[1] ?? ""), raw: /[rR]/.test(m[1] ?? ""), kind: "py" })]] },
};

function lexTable(src, language, spec, from = 0, to = src.length) {
  const s = from === 0 && to === src.length ? src : src.slice(from, to), spans = [], push = spanner(spans, language, from), ctx = { push, regex: true, interp };
  function interp(i, { q, multi, hashes = 0, fmt = false, raw = false, kind }) {
    const h = "#".repeat(hashes), close = (multi ? q.repeat(3) : q) + h;
    for (i += multi ? 3 : 1; i < s.length;) {
      if (s[i] === "\\") {
        if (kind === "swift") i = s.startsWith(h, i + 1) ? (s[i + 1 + hashes] === "(" ? Math.min(scan(i + 2 + hashes, "paren") + 1, s.length) : i + 2 + hashes) : i + 1;
        else if (kind === "py") i = fmt && !raw && s.startsWith("N{", i + 1) ? skipUntil(s, i + 3, "}") : fmt && (s[i + 1] === "{" || s[i + 1] === "}") ? i + 1 : escEnd(s, i);
        else i = multi ? i + 1 : escEnd(s, i);
        continue;
      }
      if (s.startsWith(close, i)) { if (kind === "kotlin" && multi) { let r = 3; while (s[i + r] === '"') r++; return i + Math.min(r, 5); } return i + close.length; }
      if (!multi && s[i] === "\n") return kind === "swift" ? i + 1 : i;
      if (kind === "kotlin" && s[i] === "$" && s[i + 1] === "{") { i = Math.min(scan(i + 2, "brace") + 1, s.length); continue; }
      if (kind === "py" && fmt && s[i] === "{") { i = s[i + 1] === "{" ? i + 2 : pyField(i + 1); continue; }
      i++;
    }
    return s.length;
  }
  const pyField = k => {
    k = scan(k, "py"); if (s[k] === "!") k += 2;
    if (s[k] === ":") for (k++; k < s.length && s[k] !== "}";) k = s[k] === "{" ? pyField(k + 1) : k + (s[k] === "\\" ? 2 : 1);
    return s[k] === "}" ? k + 1 : k;
  };
  function scan(i, mode) {
    let depth = 0; ctx.regex = true;
    while (i < s.length) {
      if (spec.skip && at(spec.skip, s, i)) { i = spec.skip.lastIndex; continue; }
      let hit = false;
      for (const [re, fn] of spec.rules) { const m = at(re, s, i); if (m) { i = fn(s, i, m, ctx); hit = true; break; } }
      if (hit) continue;
      const c = s[i];
      if ((mode === "brace" && (c === "{" || c === "}")) || (mode === "paren" && (c === "(" || c === ")"))) {
        const open = c === "{" || c === "("; if (open) depth++; else if (depth-- === 0) return i;
        if (mode === "paren") ctx.regex = open;
      } else if (mode === "py") {
        if ("([{".includes(c)) depth++; else if (")]".includes(c)) depth--; else if (c === "}") { if (depth === 0) return i; depth--; }
        else if (depth === 0 && (c === ":" || (c === "!" && s[i + 1] !== "="))) return i;
      } else if (spec.swift) ctx.regex = !")]}" .includes(c);
      i++;
    }
    return s.length;
  }
  scan(from === 0 && spec.shebang ? scanHashbang(s, push, spec.shebang === "rust") : 0, null); return spans;
}

const sqlReading = (src, { escapes, nested }) =>
  lexTable(src, "sql", { rules: [R_DASH, nested ? R_NBLOCK : R_BLOCK, R_SQL_DOLLAR, ...sqlQ(escapes)], skip: /[^-/"'`$eE]+/y });

function lexSql(src) {
  const rs = SQL_READINGS.map(r => sqlReading(src, r)), all = rs.flat();
  const ranges = rs.slice(1).reduce((cur, r) => {
    const out = [];
    for (let a = 0, b = 0; a < cur.length && b < r.length;) {
      const st = Math.max(cur[a][0], r[b].start), en = Math.min(cur[a][1], r[b].end);
      if (st < en) out.push([st, en]);
      if (cur[a][1] < r[b].end) a++; else b++;
    }
    return out;
  }, rs[0].map(s => [s.start, s.end]));
  return ranges.map(([start, end]) => {
    const op = all.find(s => s.start === start), cl = all.find(s => s.end === end);
    return { start, end, open: op?.open ?? "", close: cl?.close ?? "", kind: op?.kind ?? all.find(s => s.start <= start && end <= s.end).kind, language: "sql" };
  });
}
function heredocWord(s, i, to) {
  let j = i, delimiter = ""; const sub = s.slice(0, to);
  while (j < to && !/[\s;&|<>()]/.test(sub[j])) {
    const m = at(/\$'((?:\\[\s\S]|[^'\\])*)'|'([^']*)'|\$?"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S]?)|([^\s;&|<>()'"\\$]+|\$(?!['"]))/y, sub, j);
    if (!m) return null;
    delimiter += m[3] !== undefined ? m[3].replace(/\\([$"`\\\n])/g, "$1") : m[4] !== undefined ? (m[4] === "\n" ? "" : m[4]) : (m[1] ?? m[2] ?? m[5]);
    j += m[0].length;
  }
  return j > i ? { delimiter, end: j } : null;
}
function lexShell(s) {
  const spans = [], push = spanner(spans, "shell"), pending = [];
  function scan(i, mode) {
    let start = true, parens = 0; const isCode = mode === "code" || mode === "sub";
    while (i < s.length) {
      const c = s[i];
      if (c === "\\") { i += 2; start = false; continue; }
      if (!isCode && ((mode === "dquote" && c === '"') || (mode === "brace" && c === "}"))) return i + 1;
      if (mode === "arith" && (c === "(" || c === ")")) { if (c === "(") parens++; else if (parens === 0 && s[i + 1] === ")") return i + 2; else parens--; i++; continue; }
      const dm = c === "$" && at(/\$(\(\(|\(|\{)/y, s, i);
      if (dm) { i = scan(i + dm[0].length, dm[1] === "((" ? "arith" : dm[1] === "(" ? "sub" : "brace"); start = isCode && dm[1] === "("; continue; }
      if (c === "`" || (mode !== "dquote" && c === "'")) { i = skipUntil(s, i + 1, c); start = false; continue; }
      if (mode !== "dquote" && c === '"') { i = scan(i + 1, "dquote"); start = false; continue; }
      if (!isCode) { i++; continue; }
      if (c === "\n") {
        i++; start = true;
        for (const { delimiter, strip } of pending.splice(0))
          while (i < s.length) { const end = lineEnd(s, i), ln = s.slice(i, end).replace(/\r$/, ""); i = Math.min(end + 1, s.length); if ((strip ? ln.replace(/^\t+/, "") : ln) === delimiter) break; }
      } else if (c === " " || c === "\t" || c === "\r") { i++; start = true; }
      else if (c === "#" && start) { const end = lineEnd(s, i); push(i, end, "#", "", "line"); i = end; }
      else if (c === "$" && s[i + 1] === "'") { at(RE_SQ, s, i + 1); i = RE_SQ.lastIndex; start = false; }
      else if (c === "(" && s[i + 1] === "(" && start) { i = scan(i + 2, "arith"); start = false; }
      else if (c === "(" || c === ")") { if (c === ")" && mode === "sub" && parens === 0) return i + 1; parens += c === "(" ? 1 : -1; i++; start = true; }
      else if (s.startsWith("<<", i) && s[i + 2] !== "<") {
        const strip = s[i + 2] === "-"; let j = i + (strip ? 3 : 2); while (s[j] === " " || s[j] === "\t") j++;
        const w = heredocWord(s, j, lineEnd(s, j));
        if (w) { pending.push({ strip, delimiter: w.delimiter }); i = w.end; start = false; } else { start = true; i++; }
      } else { start = ";&|<>".includes(c); i++; }
    }
    return s.length;
  }
  scan(scanHashbang(s, push), "code"); return spans;
}
const YAML_MARKER = /^(?:---|\.\.\.)(?:\s|$)/, YAML_HDR = /^[|>]([1-9])?[+-]?([1-9])?(?=\s|$)/;
function lexYaml(src) {
  const spans = [];
  let offset = 0, quote = null, block = null, plain = null, flow = 0, level = "stream", shape = null, docs = 0, pending = [];
  const settle = head => { for (const s of pending) s.head = head; pending = []; };
  const begin = () => { if (level === "stream") { settle(true); docs++; } };
  const content = kind => { begin(); if (level === "complete") settle(false); level = "doc"; if (shape === null || (kind === "block" && !flow)) shape = kind; };
  const push = (start, end, own) => { const s = { start, end, open: "#", close: "", kind: "line", language: "yaml", head: level === "start" }; spans.push(s); if (own && (level === "stream" || level === "complete")) pending.push(s); };
  const tailHash = (str, base, end, own) => { const h = str.search(/(?:^|\s)#/); if (h >= 0) push(base + h + (str[h] === "#" ? 0 : 1), end, own); return h >= 0; };
  for (const raw of src.split("\n")) {
    const line = raw.replace(/\r$/, ""), at0 = offset; offset += raw.length + 1;
    const indent = /^ */.exec(line)[0].length, blank = !line.trim(), marker = !quote && YAML_MARKER.test(line);
    if (block) { if (blank) continue; if (!marker) { if (block.content === null && indent > block.parent) block.content = indent; if (block.content !== null && indent >= block.content) continue; } block = null; }
    if (plain) { if (blank) continue; if (!marker && indent > plain.parent && line[indent] !== "#") { if (tailHash(line, at0, at0 + line.length, false)) plain = null; continue; } plain = null; }
    if (level === "doc" && shape === "scalar" && !quote && !flow) level = "complete";
    let j = quote ? 0 : indent, expect = !quote, parent = indent - 1, scalarParent = null, entry = indent, closed = -1, seen = false;
    const skipWord = () => { while (j < line.length && !/\s/.test(line[j]) && !(flow && /[,\]}]/.test(line[j]))) j++; };
    while (j < line.length) {
      if (quote) { seen = true; const m = at(quote === '"' ? /(?:\\[\s\S]|[^"\\])*"/y : /(?:''|[^'])*'/y, line, j); if (!m) break; j += m[0].length; quote = null; expect = false; closed = j - 1; continue; }
      const c = line[j];
      if (c === " " || c === "\t" || (c === "\ufeff" && at0 + j === 0)) { j++; continue; }
      if (c === "#" && (j === 0 || /\s/.test(line[j - 1]))) { push(at0 + j, at0 + line.length, !seen); scalarParent = null; break; }
      if (level === "stream" && c === "%" && j === 0 && !flow) { tailHash(line, at0, at0 + line.length, true); break; }
      seen = true; const spaced = j + 1 >= line.length || /\s/.test(line[j + 1]);
      if (flow && (c === "," || c === "]" || c === "}")) { if (c === ",") expect = true; else { flow--; expect = false; scalarParent = null; } j++; }
      else if (expect) {
        if (j === 0 && YAML_MARKER.test(line)) { const st = line[0] === "-"; settle(st); if (st) docs++; level = st ? "start" : "stream"; shape = null; j += 3; parent = -1; }
        else if ((c === "-" || c === "?") && spaced) { content("block"); parent = j; entry = j + 1; while (line[entry] === " ") entry++; j++; }
        else if (c === ":" && spaced) { content("block"); parent = entry; j++; }
        else if (c === "&" || c === "!") { if (level === "stream" || level === "start") { begin(); level = "start"; } skipWord(); }
        else if (c === "*") { content("scalar"); skipWord(); expect = false; }
        else if (c === '"' || c === "'") { content("scalar"); quote = c; j++; }
        else if ((c === "|" || c === ">") && !flow && YAML_HDR.test(line.slice(j))) {
          const hdr = YAML_HDR.exec(line.slice(j)), d = Number(hdr[1] ?? hdr[2] ?? 0);
          content("scalar"); block = { parent, content: d ? Math.max(parent, 0) + d : null };
          tailHash(line.slice(j + hdr[0].length), at0 + j + hdr[0].length, at0 + line.length, false); break;
        } else if (c === "[" || c === "{") { content("scalar"); flow++; j++; }
        else { content("scalar"); expect = false; scalarParent = flow ? null : parent; j++; }
      } else if (c === ":" && (spaced || closed === j - 1 || (flow && /[,\]}]/.test(line[j + 1] ?? "")))) { content("block"); expect = true; parent = entry; scalarParent = null; j++; }
      else j++;
    }
    if (!quote && !block && !flow && scalarParent !== null && !expect) plain = { parent: scalarParent };
  }
  settle(docs === 0); return spans;
}
const SCRIPT_TYPES = /^(?:module|(?:text|application)\/(?:x-)?(?:java|ecma)script(?:1\.\d)?|text\/(?:jsx|babel))$/i;
const RAW_TEXT = new Set(["title", "textarea", "xmp", "iframe", "noembed", "noframes", "noscript"]);
function lexHtml(s) {
  const spans = [], push = spanner(spans, "html");
  for (let i = 0; i < s.length;) {
    const cm = at(/<!--(?:-?>|[\s\S]*?--!?>|[\s\S]*$)/y, s, i);
    if (cm) { const m = cm[0]; push(i, i + m.length, "<!--", /^<!---?>/.test(m) ? ">" : /--!?>/.exec(m.slice(4))?.[0] ?? "", "block"); i += m.length; continue; }
    if (s[i] !== "<") { i++; continue; }
    const sp = at(/<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<[!?][^>]*>?/y, s, i);
    if (sp) { i += sp[0].length; continue; }
    const tm = at(/<\/?[A-Za-z](?:=\s*(?:"[^"]*"|'[^']*')|[^>])*>/y, s, i);
    if (!tm) { i++; continue; }
    const tag = tm[0], name = /^<([A-Za-z][\w-]*)/.exec(tag)?.[1]?.toLowerCase(); i += tag.length;
    if (!name || /\/>$/.test(tag) || (name !== "script" && name !== "style" && name !== "plaintext" && !RAW_TEXT.has(name))) continue;
    if (name === "plaintext") break;
    const hit = s.slice(i).search(new RegExp(`</${name}(?=[\\s/>])`, "i")), end = hit < 0 ? s.length : i + hit;
    const type = /\stype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag), decl = type ? (type[1] ?? type[2] ?? type[3]).trim() : "";
    if (name === "style" && (!decl || /^text\/css$/i.test(decl))) spans.push(...lexTable(s, "css", TABLES.css, i, end));
    else if (name === "script" && (!decl || SCRIPT_TYPES.test(decl))) spans.push(...lexJs(s, i, end, { jsx: /jsx|babel/i.test(decl) }));
    i = end;
  }
  return spans;
}
export const LEXERS = Object.freeze({
  js: lexJs, shell: lexShell, yaml: lexYaml, sql: lexSql, html: lexHtml,
  ...Object.fromEntries(Object.entries(TABLES).map(([lang, spec]) => [lang, src => lexTable(src, lang, spec)])),
});
