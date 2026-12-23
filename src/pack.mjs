// Layer 1 · Prompt-cache-optimized context pack compiler.
// `stablePrefix` is what every claim and role in a scope shares: the invariant role rules, then the
// decision cards in (createdAt, id) order, then the contract surfaces. A new card is appended, so
// the bytes before it keep their prompt-cache entry, and the cards are capped at a fixed share of
// the budget, so the prefix stops changing at all once that page is full. Everything specific to a
// claim, a role or a commit lives in `dynamicTask`.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { sha256, cleanGitEnv, isHoldoutClearedRole, isTestFilePath, normalizeScopePath, resolveReviewBase, scopeCovers, scopesIntersect } from './schema.mjs';

const SKIP_DIRS = new Set(['.git', 'node_modules']);
const MAX_CONE_FILES = 200;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_LINE_CHARS = 320; // one card, probe or signature never crowds out the rest
const POLICY_SHARE = 0.3; // the stable prefix (rules, decisions, contracts) takes at most this much of the budget
const CONTRACT_SHARE = 1 / 3; // ... and contracts at most this much of that
const WITNESS_SHARE = 0.25;
const WITNESS_MAX_CHARS = 2400;
const DOC_SHARE = 0.1; // in mixed cones, implementation gets at least 90% of the excerpt budget
const OUTLINE_SHARE = 0.3; // of the code budget left for the files that do not fit whole
const FRAME_SHARE = 0.4;
const FRAME_RADIUS = 7;
const MAX_FRAMES = 8;
const BLOCK_LINES = 12;
const MAX_PINNED_CONTRACTS = 8; // CONTRACT lines in a task head
const RANGE_OVERHEAD = 14; // one more range in a file's header, and its separator
const ROLE_RULES = [
  '# SELF-LOOP CONTEXT',
  "Kernel receipts define green. First principles, modularity, single truth, single control plane. Occam's Razor — subtract and unify. Fail closed. Sham/mock tests get 2 reprimands then Host takeover. Use contest for stale probes.",
  '',
].join('\n');
const REVIEWER_PROTOCOL = [
  '## Four-Pillars Blind White-Box Diff Review Protocol',
  'You are an impartial cross-vendor auditor with full visibility into NORTH_STAR directives, probe commands, receipts, and diff.',
  'Block ONLY on substantive violations in these 5 categories (style, naming, formatting, comment, or line-count nitpicks are forbidden):',
  '- `sham-verification`: fake/mocked verification masquerading as real behavior, feeding canned passphrases, vacuous/hollow probes, rigid hardcoded shortcuts replacing genuine logic, or leaving an active Owner NORTH_STAR directive unverified/betrayed. Anchor `--evidence` to `<file>:<line>`, `probe:<probeId>`, or `decision:<decisionId>`.',
  '- `case-overfit`: hardcoded test samples, literal special-casing, or ad-hoc heuristics for a specific case (`<file>:<line>`).',
  '- `boundary-coupling`: host/platform/framework coupling or cross-layer leakage violating module/`@DOMAINS` boundaries (`<file>:<line>`).',
  '- `dual-truth`: duplicate schemas, shadow regexes/classifiers, or divergent state projections (`<file>:<line>`).',
  '- `dual-control-plane`: multiple entrypoints/channels performing the same authority or escalation duty (`<file>:<line>`).',
  'Structural findings require a changed `<file>:<line>` in the diff; `sham-verification` may cite `<file>:<line>`, `probe:<probeId>`, or `decision:<decisionId>`.',
  'For implicit cross-boundary breakage static exports miss (wire/JSON/DB schema, async order), pass an executable repro via `--cmd` instead of prose.',
].join('\n');
const HOLDOUT_WITNESS_NOTICE = 'A hidden holdout probe of this behavior is red while the visible probes are green. '
  + 'Its output is withheld: implement the behavior, not the visible cases.';

// How the kernel itself words a holdout verdict (scheduler and CLI); such a summary is never shown as is.
const HOLDOUT_VERDICT = /^\s*(?:OVERFIT_DETECTED\b|Holdout failed\b)/i;
// `path:line` in either stream of a failure, and Python's `File "path", line N`.
const LOCATION = /([\w./@+~-]+\.[A-Za-z]\w*):(\d+)|File "([^"]+)", line (\d+)/g;
const DECLARATION = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\b|class\b|interface\b|enum\b|namespace\b|type\s+\w|(?:const|let|var|static)\s+[\w$]|def\s|fn\s|func\s|struct\s|trait\s|impl\b|mod\s|module\.exports\b|exports\.\w)/;
const MEMBER = /^(?: {2,4}|\t)(?:(?:static|async|public|private|protected|readonly|get|set|pub)\s+)*(?:(?:def|fn|func)\s+\w+|#?[\w$]+\s*\([^)]*\)\s*(?::[^={]+)?\{)/;
const CONTROL = /^\s*(?:if|for|while|switch|catch|return|else|do|try|with|function)\b/;
const STOP_WORDS = new Set(('the and for with that this from not are was has have will should must can its but out all any when then than into '
  + 'true false null undefined none return const let var function class export import default async await new def self '
  + 'error failed expected actual assert test probe exit node file line').split(' '));

export const SELFCHECK_MANIFEST_FILENAME = '.warp-selfcheck.json';

export function estimateTokens(text) {
  return Math.ceil(String(text).length / 4);
}

const blobCache = new Map(); // `${repo}\0${blobSha}` -> text; a blob SHA names its content, so this never goes stale
const treeCache = new Map(); // `${repo}\0${commitSha}` -> Map(path -> { blob, size })

function remember(cache, key, value, max) {
  if (cache.size >= max) cache.delete(cache.keys().next().value);
  cache.set(key, value);
  return value;
}

function byCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function oneLine(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function clip(text, max) {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

// ---- Where the code is read from: a commit's tree, or (without one) the working directory. ----

/** The tree of `ref`, or null when `repoDir` is not a git repository or `ref` is not a commit in it. */
function snapshotSource(repoDir, ref) {
  if (!ref || String(ref).startsWith('-')) return null;
  const git = (args, input) => execFileSync('git', args, { cwd: repoDir, env: cleanGitEnv(), input, stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: 2 ** 28 });
  let sha;
  try {
    sha = git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).toString().trim();
  } catch {
    return null;
  }
  if (!sha) return null;
  const repoKey = path.resolve(repoDir);
  const tree = treeCache.get(`${repoKey}\0${sha}`) ?? remember(treeCache, `${repoKey}\0${sha}`, new Map(
    git(['ls-tree', '-r', '-z', '-l', sha]).toString('utf8').split('\0')
      .map((entry) => /^100\d{3} blob ([0-9a-f]+) +(\d+)\t([\s\S]+)$/.exec(entry))
      .filter(Boolean).map((m) => [m[3], { blob: m[1], size: Number(m[2]) }]),
  ), 8);
  return {
    sha,
    has: (file) => tree.has(file),
    list: (base) => [...tree.keys()].filter((file) => (file === base || file.startsWith(`${base}/`)) && !file.split('/').some((part) => SKIP_DIRS.has(part))),
    // One `cat-file --batch` fetches every blob that was not read before.
    prefetch(files) {
      const blobs = [...new Set(files.map((file) => tree.get(file)).filter((entry) => entry && entry.size <= MAX_FILE_BYTES).map((entry) => entry.blob))]
        .filter((blob) => !blobCache.has(`${repoKey}\0${blob}`));
      if (blobs.length === 0) return;
      const out = git(['cat-file', '--batch'], `${blobs.join('\n')}\n`);
      let at = 0;
      for (const blob of blobs) {
        const eol = out.indexOf(10, at);
        const size = Number(out.subarray(at, eol).toString().split(' ')[2]);
        if (eol < 0 || !Number.isInteger(size)) break;
        const body = out.subarray(eol + 1, eol + 1 + size);
        remember(blobCache, `${repoKey}\0${blob}`, body.includes(0) ? '\0' : body.toString('utf8'), 4096);
        at = eol + size + 2;
      }
    },
    read: (file) => blobCache.get(`${repoKey}\0${tree.get(file)?.blob}`) ?? null,
  };
}

function worktreeSource(repoDir) {
  const root = path.resolve(repoDir);
  const resolve = (file) => {
    const abs = path.resolve(root, file);
    const rel = path.relative(root, abs);
    return rel === '' || rel.startsWith('..') || path.isAbsolute(rel) ? null : abs;
  };
  const statOf = (abs) => {
    try {
      return abs ? fs.statSync(abs) : null;
    } catch {
      return null;
    }
  };
  return {
    sha: null,
    has: (file) => statOf(resolve(file))?.isFile() === true,
    list(base) {
      const files = [];
      const visit = (abs) => {
        if (files.length >= MAX_CONE_FILES) return;
        const stat = statOf(abs);
        if (stat?.isFile()) files.push(path.relative(root, abs).split(path.sep).join('/'));
        else if (stat?.isDirectory() && !SKIP_DIRS.has(path.basename(abs))) {
          for (const name of fs.readdirSync(abs).sort(byCodeUnit)) visit(path.join(abs, name));
        }
      };
      visit(resolve(base));
      return files;
    },
    prefetch() {},
    read(file) {
      const abs = resolve(file);
      try {
        return statOf(abs)?.size <= MAX_FILE_BYTES ? fs.readFileSync(abs, 'utf8') : null;
      } catch {
        return null;
      }
    },
  };
}

function resolveConeFiles(source, entries) {
  const files = new Set();
  for (const entry of entries) {
    // The directory an entry names before any glob; an unscoped or whole-repo entry names no cone.
    const parts = normalizeScopePath(entry).split('/');
    const glob = parts.findIndex((part) => part.includes('*'));
    const base = (glob < 0 ? parts : parts.slice(0, glob)).join('/');
    if (base === '') continue;
    for (const file of source.list(base)) {
      if (files.size >= MAX_CONE_FILES) break;
      if (scopeCovers(entry, file)) files.add(file);
    }
  }
  return [...files].sort(byCodeUnit);
}

function loadFiles(source, files) {
  source.prefetch(files);
  const loaded = [];
  for (const file of files) {
    const content = source.read(file);
    if (content === null || content.includes('\0')) continue;
    const lines = content.replace(/\n$/, '').split('\n');
    // `gutter`: what a numbered line costs besides its text (`123| ` and the newline).
    loaded.push({ file, content, lines, overhead: file.length + 48, gutter: String(lines.length).length + 3 });
  }
  return loaded;
}

const HOMONYM_SKIP = new Set(['index', 'mod', 'main', 'cli', 'types']);

/** A compact map of the `domains.json` domains the claim's scope touches: home, entry, adapters, homonyms. */
function domainLines(source, claimScope) {
  let doc;
  if (!source.has('domains.json')) return [];
  source.prefetch(['domains.json']);
  try { doc = JSON.parse(source.read('domains.json') ?? 'null'); } catch { return []; }
  if (!doc?.domains || typeof doc.domains !== 'object') return [];
  const asList = (v) => (Array.isArray(v) ? v : v ? [v] : []).map(String);
  const touched = Object.entries(doc.domains)
    .filter(([, d]) => claimScope.length === 0 || scopesIntersect([d?.home, ...asList(d?.owns)].filter(Boolean), claimScope));
  if (touched.length === 0) return [];
  const dirs = new Map();
  for (const file of source.list('src')) {
    const name = path.posix.basename(file).replace(/\.[^.]+$/, '');
    if (HOMONYM_SKIP.has(name) || isTestFilePath(file) || !/\.(?:[cm]?[jt]sx?|py|go|rs)$/.test(file)) continue;
    dirs.set(name, new Set([...(dirs.get(name) ?? []), path.posix.dirname(file)]));
  }
  const homonyms = [...dirs].filter(([, d]) => d.size > 1).map(([name]) => name).sort(byCodeUnit);
  const lines = touched.slice(0, 8).map(([name, d]) => clip(`- ${name}: home ${d.home}${asList(d.entry).length ? ` · entry ${asList(d.entry).join(', ')}` : ''} (import other domains only through their entry)`, MAX_LINE_CHARS));
  if (asList(doc.adapters).length) lines.push(clip(`adapters: ${asList(doc.adapters).join(', ')}`, MAX_LINE_CHARS));
  if (homonyms.length) lines.push(clip(`homonyms (same name, several dirs; do not add more): ${homonyms.join(', ')}`, MAX_LINE_CHARS));
  return ['', '## @DOMAINS', ...lines];
}

// ---- Stable prefix ----

function renderDecision(d) {
  const tags = [d.kind, d.tier];
  if (d.status === 'assumed') tags.push('ASSUMED');
  return `- [${d.id}] (${tags.join(' · ')}) ${clip(oneLine(d.text), MAX_LINE_CHARS)} [${d.sourceWordId ?? 'no-source-word'}]`;
}

function renderContract(c) {
  return [
    `### ${c.id} @${String(c.hash).slice(0, 12)}`,
    `owns: ${c.owns.join(', ') || '-'}`,
    `exports: ${c.exports.join(', ') || '-'}`,
    `depends: ${c.depends.join(', ') || '-'}`,
    ...c.clauses.map((clause) => `- [${clause.id}] (${clause.severity}) ${oneLine(clause.text)}`),
  ].join('\n');
}

/** Page `page` of the cards plus the contracts that fit, all within `prefixChars`; the rest is counted, not rendered. */
function renderStablePrefix(decisions, contracts, prefixChars, page) {
  const frame = [ROLE_RULES, '## Decisions in scope', '', '## Contract surfaces in scope', ''];
  const none = '- _none_';
  const capChars = Math.max(0, prefixChars - frame.join('\n').length - 2 * (none.length + 1));
  let room = Math.floor(capChars * CONTRACT_SHARE);
  const surfaces = contracts.map(renderContract).filter((block) => {
    if (block.length + 1 > room) return false;
    room -= block.length + 1;
    return true;
  });
  const cardRoom = capChars - (Math.floor(capChars * CONTRACT_SHARE) - room);
  let start = 0;
  let end = 0;
  for (let p = 0; p <= page && end < decisions.length; p++) {
    start = end;
    for (let used = 0; end < decisions.length; end++) {
      used += renderDecision(decisions[end]).length + 1;
      if (used > cardRoom && end > start) break; // a page always moves on by at least one card
    }
    if (p < page && end === decisions.length) start = end; // the cursor is past the last page
  }
  const shown = decisions.slice(start, end);
  frame.splice(4, 0, ...(surfaces.length > 0 ? surfaces : [none]));
  frame.splice(2, 0, ...(shown.length > 0 ? shown.map(renderDecision) : [none]));
  return {
    text: frame.join('\n'),
    shownIds: new Set(shown.map((d) => d.id)),
    moreDecisions: decisions.length - end,
    moreContracts: contracts.length - surfaces.length,
  };
}

// ---- Failure witness ----

function clipWitness(text, cap) {
  const body = String(text).replace(/\r\n/g, '\n').trim();
  if (body.length <= cap) return body;
  const head = Math.floor(cap / 3);
  const tail = cap - head;
  return `${body.slice(0, head)}\n... [${body.length - cap} characters omitted] ...\n${body.slice(-tail)}`;
}

// A witness file is read only from inside the kernel state directory, never from a path a claim invents.
function readWitnessFile(store, repoDir, witnessPath) {
  const root = store?.rootDir ? path.resolve(store.rootDir) : null;
  if (!root || !witnessPath) return '';
  const candidates = path.isAbsolute(witnessPath)
    ? [witnessPath]
    : [path.resolve(root, witnessPath), path.resolve(root, '..', witnessPath), path.resolve(repoDir ?? '.', witnessPath)];
  for (const file of candidates) {
    const rel = path.relative(root, file);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      // try the next base directory
    }
  }
  return '';
}

/**
 * The newest failure a builder should repair against, both streams of it. An explicit
 * `failureWitness` wins (a string, or `{ witnessText, stdoutPreview, stderrPreview }` as on a
 * receipt); otherwise the claim's own record (`lastFailureSummary`, `lastWitnessPath`) is used. A
 * role that may not see holdouts never gets a text that names a holdout probe (by id or command) or
 * reports a holdout verdict: the whole text is replaced by a fixed notice, because its output
 * describes the hidden case. Returned unclipped, so the frames it points at are found before it is cut.
 */
function resolveFailureWitness({ store, repoDir, claim, failureWitness, holdoutCleared }) {
  const explicit = failureWitness && typeof failureWitness === 'object'
    ? [failureWitness.witnessText, failureWitness.stdoutPreview && `[stdout]\n${failureWitness.stdoutPreview}`,
      failureWitness.stderrPreview && `[stderr]\n${failureWitness.stderrPreview}`].filter(Boolean).join('\n')
    : failureWitness;
  const parts = typeof explicit === 'string' && explicit.trim() !== ''
    ? [explicit]
    : [claim.lastFailureSummary, readWitnessFile(store, repoDir, claim.lastWitnessPath)];
  const texts = parts.filter((part) => typeof part === 'string' && part.trim() !== '');
  if (texts.length === 0 || holdoutCleared) return texts.join('\n');

  const holdouts = (claim.requiredProbeIds ?? []).map((id) => store.getProbe(id)).filter((probe) => probe?.holdout);
  const namesHoldout = (text) => HOLDOUT_VERDICT.test(text) || holdouts.some((probe) =>
    text.includes(probe.command)
    || new RegExp(`(?<![\\w.-])${probe.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.-])`).test(text));
  const shown = texts.filter((text) => !namesHoldout(text));
  if (shown.length < texts.length) shown.unshift(HOLDOUT_WITNESS_NOTICE);
  return shown.join('\n');
}

/** `file:line` places the witness names that exist in the code being shown, cone files first. */
function witnessFrames(source, witness, cone) {
  const frames = new Map();
  for (const m of witness.matchAll(LOCATION)) {
    const parts = (m[1] ?? m[3]).split('/').filter((part) => part && part !== '.');
    // A trace names an absolute checkout path; the longest suffix that is a file here is the file meant.
    const file = parts.map((_, i) => parts.slice(i).join('/')).find((candidate) => source.has(candidate));
    const line = Number(m[2] ?? m[4]);
    if (file && line > 0) frames.set(`${file}:${line}`, { file, line });
  }
  return [...frames.values()].sort((a, b) => Number(!cone.has(a.file)) - Number(!cone.has(b.file))).slice(0, MAX_FRAMES);
}

// ---- Code: whole files while they fit, then a line map, the witness frames and the best-matching blocks ----

function termsOf(text) {
  const terms = [];
  for (const word of String(text).match(/[A-Za-z_$][\w$]*/g) ?? []) {
    const forms = new Set([word, ...word.split(/[_$]+|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Za-z])(?=\d)/)].map((form) => form.toLowerCase()));
    for (const term of forms) if (term.length >= 3 && !STOP_WORDS.has(term)) terms.push(term);
  }
  return terms;
}

/** `L<n>: <signature>` for every top-level declaration and class member. */
function declarationsOf(lines) {
  const found = [];
  lines.forEach((line, i) => {
    if (!DECLARATION.test(line) && !(MEMBER.test(line) && !CONTROL.test(line))) return;
    const variable = /^(?:export\s+)?(?:declare\s+)?(?:const|let|var|static)\b/.test(line);
    const callable = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(?:function|class|def|fn|func)\b/.test(line);
    const rank = variable ? 3 : callable ? Number(!line.startsWith('export ')) : 2;
    const text = clip(line.trim().replace(/\s*[{:]\s*$/, ''), 100);
    found.push({ i, rank, text });
  });
  return found.sort((a, b) => a.rank - b.rank);
}

// Reserve room before selecting excerpts. Fill it again afterwards, skipping constants shown in full.
function renderOutline(entry) {
  const header = `### ${entry.file} (${entry.lines.length} lines)`;
  let room = entry.outlineBudget - header.length - 24;
  const rows = [];
  const seen = new Set();
  let omitted = 0;
  for (const { i, rank, text } of entry.declarations) {
    if ((rank === 3 && entry.shown[i]) || seen.has(text)) continue;
    seen.add(text);
    const row = `L${i + 1}: ${text}`;
    if (row.length + 1 > room) { omitted++; continue; }
    rows.push(row);
    room -= row.length + 1;
  }
  if (!rows.length) return '';
  if (omitted) rows.push(`… +${omitted} more declarations`);
  return [header, ...rows].join('\n');
}

/** Marks lines [from, to) of a file as shown while they fit in `room`; returns the characters that took. */
function take(entry, from, to, room) {
  let spent = entry.opened ? RANGE_OVERHEAD : entry.overhead;
  let added = 0;
  for (let i = Math.max(0, from); i < Math.min(entry.lines.length, to); i++) {
    if (entry.shown[i]) continue;
    const cost = entry.lines[i].length + entry.gutter;
    if (spent + cost > room) break;
    entry.shown[i] = 1;
    spent += cost;
    added++;
  }
  if (added === 0) return 0;
  entry.opened = true;
  return spent;
}

function renderFile(entry) {
  const total = entry.lines.length;
  const ranges = [];
  for (let i = 0; i < total; i++) {
    if (!entry.whole && !entry.shown[i]) continue;
    if (ranges.length > 0 && ranges.at(-1)[1] === i) ranges.at(-1)[1] = i + 1;
    else ranges.push([i + 1, i + 1]);
  }
  if (ranges.length === 0) return null;
  const included = ranges.reduce((sum, [first, last]) => sum + last - first + 1, 0);
  const fence = (note, body) => `### ${entry.file}${note}\n\`\`\`\n${body}\n\`\`\``;
  // A leading run needs no gutter: line n is the n-th line.
  if (ranges.length === 1 && ranges[0][0] === 1) {
    const note = included < total ? ` (first ${included} of ${total} lines)` : '';
    return { text: fence(note, entry.lines.slice(0, included).join('\n')), included, ranges };
  }
  const width = String(ranges.at(-1)[1]).length;
  const body = ranges.map(([first, last]) => entry.lines.slice(first - 1, last)
    .map((line, k) => `${String(first + k).padStart(width)}| ${line}`).join('\n')).join(`\n${' '.repeat(width)}⋮\n`);
  const spans = ranges.map(([first, last]) => (first === last ? `${first}` : `${first}-${last}`)).join(', ');
  return { text: fence(` (lines ${spans} of ${total})`, body), included, ranges };
}

function renderCode({ source, cone, charBudget, queryText, witness }) {
  const all = loadFiles(source, cone);
  const isDoc = entry => /\.(?:md|markdown)$/i.test(entry.file);
  const code = all.filter(entry => !isDoc(entry));
  const docs = code.length ? all.filter(isDoc) : [];
  const loaded = code.length ? code : all;
  // Docs cannot win relevance scoring or a whole-file allocation against implementation.
  let docRoom = Math.min(Math.floor(charBudget * DOC_SHARE),
    docs.reduce((n, entry) => n + entry.content.length + entry.overhead, 0));
  // Water-fill smallest first, so small files stay whole. The first file that exceeds its share ends
  // that: it and every larger one split what is left by relevance, not by which happens to be last.
  let pool = charBudget - docRoom;
  const partial = [];
  const bySize = [...loaded].sort((a, b) => a.content.length - b.content.length || byCodeUnit(a.file, b.file));
  bySize.forEach((entry, idx) => {
    entry.whole = partial.length === 0 && entry.content.length <= Math.floor(pool / (bySize.length - idx)) - entry.overhead;
    if (entry.whole) pool -= entry.content.length + entry.overhead;
    else partial.push(Object.assign(entry, { shown: new Uint8Array(entry.lines.length) }));
  });
  partial.sort((a, b) => byCodeUnit(a.file, b.file));

  // 1. A line map of every file that is not shown whole, so each edit site has an exact address.
  let outlineRoom = Math.floor(pool * OUTLINE_SHARE);
  partial.forEach((entry, idx) => {
    entry.declarations = declarationsOf(entry.lines);
    entry.outlineBudget = Math.floor(outlineRoom / (partial.length - idx));
    const outline = renderOutline(entry);
    const reserved = outline ? outline.length + 1 : 0;
    outlineRoom -= reserved;
    pool -= reserved;
  });

  // 2. The lines around every place the failure witness points at.
  for (const doc of docs) doc.shown = new Uint8Array(doc.lines.length);
  const byPath = new Map(all.map((entry) => [entry.file, entry]));
  let frameRoom = Math.floor(pool * FRAME_SHARE);
  for (const { file, line } of witnessFrames(source, witness, byPath)) {
    if (!byPath.has(file)) {
      const [outside] = loadFiles(source, [file]);
      if (!outside) continue;
      byPath.set(file, Object.assign(outside, { shown: new Uint8Array(outside.lines.length), outside: true }));
    }
    const entry = byPath.get(file);
    if (entry.whole || line > entry.lines.length) continue;
    if (docs.length && isDoc(entry)) {
      docRoom -= take(entry, line - 1 - FRAME_RADIUS, line + FRAME_RADIUS, docRoom);
      continue;
    }
    const spent = take(entry, line - 1 - FRAME_RADIUS, line + FRAME_RADIUS, frameRoom);
    frameRoom -= spent;
    pool -= spent;
  }

  // 3. What is left goes to the blocks that share the most distinctive terms with the claim and the
  // witness. Ties (and a query that matches nothing) fall back to the top of each file, in turn.
  const query = new Set(termsOf(queryText));
  const blocks = [];
  partial.forEach((entry, order) => {
    for (let start = 0; start < entry.lines.length; start += BLOCK_LINES) {
      const tf = new Map();
      for (const term of termsOf(entry.lines.slice(start, start + BLOCK_LINES).join('\n'))) if (query.has(term)) tf.set(term, (tf.get(term) ?? 0) + 1);
      blocks.push({ entry, order, start, tf });
    }
  });
  const df = new Map();
  for (const block of blocks) for (const term of block.tf.keys()) df.set(term, (df.get(term) ?? 0) + 1);
  for (const block of blocks) {
    block.score = [...block.tf].reduce((sum, [term, n]) => sum + (1 + Math.log(n)) * Math.log(1 + (blocks.length - df.get(term) + 0.5) / (df.get(term) + 0.5)), 0);
  }
  blocks.sort((a, b) => b.score - a.score || a.start - b.start || a.order - b.order);
  // In a mixed cone give each implementation file a first block before any gets a second.
  if (docs.length) {
    const pending = new Set(partial.filter(entry => !entry.opened));
    for (const { entry, start } of blocks) {
      if (!pending.size) break;
      if (!pending.has(entry)) continue;
      pool -= take(entry, start, start + BLOCK_LINES, Math.floor(pool / pending.size));
      if (entry.opened) pending.delete(entry);
    }
  }
  for (const { entry, start } of blocks) {
    const end = Math.min(entry.lines.length, start + BLOCK_LINES);
    pool -= take(entry, start, end, pool);
    if (!entry.shown[end - 1]) break; // the budget ran out inside this block
  }

  for (const doc of docs) {
    const cost = doc.content.length + doc.overhead;
    if (!doc.opened && cost <= docRoom) {
      doc.whole = true;
      docRoom -= cost;
    } else {
      docRoom -= take(doc, 0, doc.lines.length, docRoom);
    }
  }
  const outline = partial.map(renderOutline).filter(Boolean);
  const sections = [];
  const included = [];
  const omitted = [];
  const entries = [...loaded, ...docs, ...[...byPath.values()].filter(entry => entry.outside)];
  for (const entry of entries.sort((a, b) => Number(isDoc(a)) - Number(isDoc(b)))) {
    const rendered = renderFile(entry);
    if (!rendered) {
      if (!entry.outside) omitted.push(entry.file);
      continue;
    }
    sections.push(rendered.text);
    included.push({ path: entry.file, lines: entry.lines.length, includedLines: rendered.included, ...(entry.whole ? {} : { ranges: rendered.ranges }) });
  }
  return { outline, sections, included, omitted };
}

/**
 * Writes the probes a builder may run itself into its worktree, so `self-loop selfcheck` works
 * there without the kernel store. Holdout and flaky probes are dropped here as well as by callers.
 */
export function writeSelfcheckManifest(wtDir, { claim, visibleProbes = [], filename = SELFCHECK_MANIFEST_FILENAME, stateDir = undefined, repoDir = undefined } = {}) {
  if (!claim || typeof claim.id !== 'string') throw new TypeError('writeSelfcheckManifest requires a claim');
  const probes = visibleProbes.filter((p) => p && p.holdout !== true && p.flaky !== true);
  const manifest = {
    v: 1,
    kind: 'warp-selfcheck',
    claimId: claim.id,
    claim: {
      id: claim.id, title: claim.title ?? claim.id, requiredProbeIds: probes.map((p) => p.id),
      // The subtraction contract travels with the probes, so `selfcheck` can preview the gate in the worktree.
      subtract: Boolean(claim.subtract), retire: [...(claim.retire ?? claim.retires ?? claim.retireTargets ?? [])].map(String),
      bad: claim.bad ?? null, minTokens: Number.isFinite(Number(claim.minTokens)) && Number(claim.minTokens) > 0 ? Math.floor(Number(claim.minTokens)) : 1,
      allowClone: Boolean(claim.allowClone),
      ...(claim.consolidate ? { consolidate: true, mutate: claim.mutate } : {}),
    },
    visibleProbes: probes,
    stateDir,
    ...(repoDir ? { repoDir } : {}),
  };
  const file = path.resolve(wtDir, filename);
  fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return file;
}

/**
 * `baseSha` (or `snapshotSha`) pins every file and listing to that commit's tree, so a dirty working
 * directory never reaches a prompt; without one, or outside a git repository, `repoDir` is read as
 * it is. `options.decisionPage` selects which page of decision cards the prefix carries, and
 * `options.preferWorktree` reads the working directory even when a commit is given.
 * `options.seamLines` adds a caller-supplied architecture map to the dynamic task only.
 */
export function compileContextPack({
  store, repoDir, claim, role = 'builder', tokenBudget = 3000, coneFiles = null, failureWitness = null,
  baseSha = null, snapshotSha = null, options = {},
}) {
  if (!claim || typeof claim.id !== 'string') throw new TypeError('compileContextPack requires a claim');
  const budgetChars = Math.max(0, Math.floor(tokenBudget)) * 4;
  const page = Math.max(0, Math.floor(Number(options.decisionPage) || 0));
  const claimScope = [...new Set((claim.scope ?? []).map(String))];
  const unscoped = claimScope.length === 0;

  const active = store.listDecisions({ statuses: ['live', 'assumed'] }).filter((d) => d.status === 'live' || d.status === 'assumed');
  const decisions = active
    .filter((d) => unscoped || d.scope.length === 0 || scopesIntersect(d.scope, claimScope))
    .sort((a, b) => byCodeUnit(String(a.createdAt), String(b.createdAt)) || byCodeUnit(a.id, b.id));
  const allContracts = store.listContracts?.() ?? [];
  const contracts = allContracts
    .filter((c) => unscoped || claimScope.includes(c.id) || scopesIntersect(c.owns, claimScope))
    .sort((a, b) => byCodeUnit(a.id, b.id));
  const policy = renderStablePrefix(decisions, contracts, Math.min(2400, Math.floor(budgetChars * POLICY_SHARE)), page);
  const stablePrefix = policy.text.slice(0, budgetChars);
  const prefixHash = sha256(stablePrefix);

  const roleName = String(role).trim().toLowerCase();
  const holdoutCleared = isHoldoutClearedRole(roleName);
  const roleProbes = (claim.requiredProbeIds ?? [])
    .map((id) => store.getProbe(id))
    .filter((p) => p && (holdoutCleared || !p.holdout));
  const visibleProbes = roleProbes.filter(p => p.flaky !== true);
  const source = (options.preferWorktree === true ? null : snapshotSource(repoDir, baseSha ?? snapshotSha)) ?? worktreeSource(repoDir);

  if (roleName === 'reviewer') {
    const gitRead = (args) => execFileSync('git', args, {
      cwd: repoDir, env: cleanGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024,
    });
    const resolveRef = (ref) => {
      if (!ref || String(ref).startsWith('-')) return null;
      try { return gitRead(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim() || null; } catch { return null; }
    };
    const commitSha = resolveRef(options.commitSha ?? baseSha ?? snapshotSha ?? 'HEAD');
    const matchedChange = commitSha && typeof store.listChangesForClaim === 'function'
      ? store.listChangesForClaim(claim.id).findLast((ch) => ch.headCommit === commitSha) ?? null
      : null;
    const explicitBase = options.diffBase ?? (options.commitSha && baseSha ? baseSha : null);
    const verifiedHead = typeof store.getFrontier === 'function' ? store.getFrontier()?.verifiedHead ?? null : null;
    const diffBase = resolveReviewBase(repoDir, commitSha, {
      explicitBase,
      changeBase: matchedChange?.baseCommit ?? null,
      verifiedHead,
    });
    const baseArg = diffBase ? ` --base ${diffBase}` : '';
    const reviewSource = snapshotSource(repoDir, commitSha) ?? source;
    let rawDiff = '';
    if (commitSha && diffBase) {
      try { rawDiff = gitRead(['diff', '--no-renames', `${diffBase}..${commitSha}`]); } catch { rawDiff = ''; }
    } else if (commitSha) {
      try { rawDiff = gitRead(['show', '--format=', '--no-renames', commitSha]); } catch { rawDiff = ''; }
    }
    const pinnedContracts = allContracts
      .filter((c) => c && c.frozen !== false)
      .sort((a, b) => byCodeUnit(String(a.id), String(b.id)))
      .slice(0, MAX_PINNED_CONTRACTS);
    const liveDirectives = active
      .filter((d) => d.status === 'live')
      .map((d) => {
        const boundProbes = (d.probeIds ?? []).filter((id) => Boolean(store.getProbe(id)));
        const boundFences = d.denyWrites ?? [];
        const unchecked = boundProbes.length === 0 && boundFences.length === 0;
        const hard = d.kind === 'invariant' || d.kind === 'non-goal';
        return { d, boundProbes, boundFences, unchecked, hard };
      })
      .sort((a, b) => Number(b.unchecked) - Number(a.unchecked)
        || Number(b.hard) - Number(a.hard)
        || byCodeUnit(String(a.d.id), String(b.d.id)));
    const uncheckedCount = liveDirectives.filter((x) => x.unchecked).length;
    const shownDirectives = liveDirectives.slice(0, Math.max(16, uncheckedCount));
    const directiveLines = shownDirectives.map(({ d, boundProbes, boundFences, unchecked }) => {
      const coverage = unchecked
        ? 'UNCHECKED (0 probes, 0 fences)'
        : `probes=[${boundProbes.join(',')}] fences=[${boundFences.join(',')}]`;
      return clip(`- [${d.id}] (${d.kind} · ${d.tier} · ${coverage}): ${oneLine(d.text)}`, 2 * MAX_LINE_CHARS);
    });
    if (liveDirectives.length > shownDirectives.length) {
      directiveLines.push(`- [+${liveDirectives.length - shownDirectives.length} more checked directive(s); see NORTH_STAR.md]`);
    }
    const commitReceipts = commitSha && typeof store.listReceiptsForCommit === 'function'
      ? store.listReceiptsForCommit(commitSha)
      : [];
    const latestReceiptByProbe = new Map();
    for (const r of commitReceipts) latestReceiptByProbe.set(r.probeId, r);
    const reviewProbeLines = visibleProbes.map((p) => {
      const rcpt = latestReceiptByProbe.get(p.id);
      const preview = rcpt ? oneLine(rcpt.diagnostic || rcpt.stderrPreview || rcpt.stdoutPreview || '') : '';
      const receiptNote = rcpt
        ? ` -> receipt=${rcpt.verdict} (exit ${rcpt.exitCode}${preview ? `, out="${clip(preview, 120)}"` : ''})`
        : ' -> receipt=(none recorded on candidate)';
      return clip(`- [${p.id}] (${p.surface}${p.pure === false ? ' · non-pure' : ''}) cwd=${p.cwd || '.'} $ ${p.command}${receiptNote}`, 2 * MAX_LINE_CHARS);
    });
    const reviewHead = [
      `# TASK ${claim.id} · BLIND FOUR-PILLARS REVIEW`,
      `Role: reviewer (impartial cross-vendor white-box & verification integrity audit)`,
      `Claim: ${clip(oneLine(claim.title ?? claim.id), MAX_LINE_CHARS)}`,
      `Commit: ${commitSha ?? 'unknown'} | Base: ${diffBase ?? '(root)'}`,
      '',
      REVIEWER_PROTOCOL,
      ...(directiveLines.length ? ['', '## Owner Directives & Intent Coverage (NORTH_STAR)', ...directiveLines] : []),
      '',
      '## Claim Probes & Observed Receipts',
      ...(reviewProbeLines.length ? reviewProbeLines : ['- _no visible probes bound to this claim_']),
      ...domainLines(reviewSource, []),
      ...(pinnedContracts.length ? ['', '## Frozen Contract Surfaces', ...pinnedContracts.map((c) => clip(`- [${c.id}] (${String(c.hash).slice(0, 10)}): owns ${(c.owns ?? []).join(', ')}${(c.exports ?? []).length ? ` · exports ${c.exports.slice(0, 12).join(', ')}` : ''}`, MAX_LINE_CHARS))] : []),
      '',
      '## Verdict Commands (Single Control Plane)',
      `Clean: \`self-loop challenge --claim ${claim.id} --commit ${commitSha ?? '<sha>'}${baseArg} --vendor <vendor> [--model <model>] --notes "FOUR-PILLARS-CLEAN"\``,
      `Block: \`self-loop challenge --claim ${claim.id} --commit ${commitSha ?? '<sha>'}${baseArg} --vendor <vendor> [--model <model>] --pillar <sham-verification|case-overfit|boundary-coupling|dual-truth|dual-control-plane> --evidence "<file>:<line>|probe:<id>|decision:<id> <why>"\``,
      `Probe: \`self-loop challenge --claim ${claim.id} --commit ${commitSha ?? '<sha>'}${baseArg} --vendor <vendor> [--model <model>] --cmd "<executable-downstream-repro>"\``,
      '',
      `## Pure Diff (${diffBase ? `${diffBase.slice(0, 10)}..` : ''}${commitSha ? commitSha.slice(0, 10) : 'HEAD'})`,
    ];
    const fixedReviewChars = stablePrefix.length + reviewHead.join('\n').length + 32;
    const diffCap = Math.max(0, budgetChars - fixedReviewChars);
    const shownDiff = rawDiff.length <= diffCap ? rawDiff : `${rawDiff.slice(0, Math.max(0, diffCap - 48))}\n... [diff truncated to token budget] ...`;
    let dynamicTask = [...reviewHead, '```diff', shownDiff.replace(/\n$/, ''), '```', ''].join('\n');
    const tokens = (task) => estimateTokens(stablePrefix) + estimateTokens(task);
    if (tokens(dynamicTask) > tokenBudget) {
      dynamicTask = dynamicTask.slice(0, Math.max(0, 4 * (Math.floor(tokenBudget) - estimateTokens(stablePrefix))));
    }
    const totalEstimatedTokens = tokens(dynamicTask);
    return {
      role: roleName,
      claimId: claim.id,
      prefixHash,
      stablePrefix,
      dynamicTask,
      fullPrompt: stablePrefix + dynamicTask,
      visibleProbes: [],
      totalEstimatedTokens,
      estimatedTokens: totalEstimatedTokens,
      coneFiles: [],
      omittedFiles: [],
      filesIncluded: [],
      filesOmitted: [],
      failureWitness: '',
      snapshotSha: commitSha,
      baseSha: diffBase,
      commitSha,
      decisionPage: page,
      decisionsOmitted: policy.moreDecisions,
    };
  }

  const head = [
    `# TASK ${claim.id}`,
    `Role: ${roleName} (for the agent this pack is handed to; the lead that registered the claim does not carry it out)`,
    ...(roleName === 'builder' ? ['Builder worktree rule: follow this pack over Lead-only sections in repo AGENTS.md.'] : []),
    `Claim: ${clip(oneLine(claim.title ?? claim.id), MAX_LINE_CHARS)}`,
    `State: ${claim.state ?? 'OPEN'} · repair budget remaining: ${claim.repairBudgetRemaining ?? 1}`,
    `Scope: ${clip(claimScope.join(', '), MAX_LINE_CHARS) || '(unscoped)'}`,
  ];
  // Volatile, so never in the prefix: the commit every line number below refers to.
  if (source.sha) head.push(`Snapshot: ${source.sha}`);
  const goalIds = claim.goalDecisionIds ?? [];
  if (goalIds.length > 0) head.push(`Serves decisions: ${clip(goalIds.join(', '), MAX_LINE_CHARS)}`);
  // Fences are enforced at admission whatever the probes say; a builder is told before it writes.
  const fences = active.filter((d) => d.status === 'live' && (d.denyWrites ?? []).length > 0);
  for (const d of fences.slice(0, 8)) head.push(clip(`FENCE [${d.id}]: do not write ${d.denyWrites.join(', ')} (a change that does is refused, green or not)`, MAX_LINE_CHARS));
  if ((claim.writeScope ?? []).length > 0) head.push(clip(`WRITE-SCOPE: write only ${claim.writeScope.join(', ')}`, MAX_LINE_CHARS));
  // A subtraction is judged by the entropy gate at admission; the builder reads the contract before it writes.
  const retire = [...(claim.retire ?? claim.retires ?? claim.retireTargets ?? [])].map(String);
  if (claim.subtract || retire.length > 0) {
    const minTokens = Number.isFinite(Number(claim.minTokens)) && Number(claim.minTokens) > 0 ? Math.floor(Number(claim.minTokens)) : 1;
    head.push(clip(`SUBTRACT-CONTRACT: non-test token mass (src, data, docs, generated) must not grow and must shrink by >= ${minTokens} token(s)`
      + (retire.length ? `; retire ${retire.join(', ')}: gone at the head, named by no product code, its body not re-added anywhere` : '')
      + '; no clone, new dependency, generated write, test-path import, type/lint escape or dropped guard in code that stays', 2 * MAX_LINE_CHARS));
  }
  // The contracts this claim builds against, pinned by hash in the task itself: the prefix can cap a
  // surface out, and every parallel builder has to see the same boundary. Cited ones come first.
  const cited = new Set((claim.contracts ?? []).map(String));
  const pinned = allContracts
    .filter((c) => c && (cited.has(String(c.id)) || scopesIntersect(c.owns ?? [], claimScope)))
    .sort((a, b) => Number(cited.has(String(b.id))) - Number(cited.has(String(a.id))) || byCodeUnit(String(a.id), String(b.id)));
  for (const c of pinned.slice(0, MAX_PINNED_CONTRACTS)) {
    const frozen = c.frozen === false ? '' : ', frozen';
    const exported = (c.exports ?? []).length ? ` · exports ${c.exports.slice(0, 12).join(', ')}` : '';
    head.push(clip(`CONTRACT [${c.id}] (${String(c.hash).slice(0, 10)}${frozen}): owns ${(c.owns ?? []).join(', ')}${exported}`, MAX_LINE_CHARS));
  }
  if (pinned.length > MAX_PINNED_CONTRACTS) head.push(`[+${pinned.length - MAX_PINNED_CONTRACTS} more pinned contracts not shown]`);
  // The count changes with every new card; in the prefix it would end the cache hit one line early.
  if (policy.moreDecisions > 0) head.push(`[+${policy.moreDecisions} more decisions; use --page ${page + 1}]`);
  if (policy.moreContracts > 0) head.push(`[+${policy.moreContracts} more contract surfaces not shown]`);
  // The cards a claim serves are shown whatever page the shared prefix is on.
  const offPage = goalIds.map((id) => active.find((d) => d.id === id)).filter((d) => d && !policy.shownIds.has(d.id)).slice(0, 8);
  if (offPage.length > 0) head.push('', '## Decisions this claim serves', ...offPage.map(renderDecision));
  head.push('', '## Probes that must be green');
  if (visibleProbes.length === 0) head.push('- _none visible_');
  for (const p of visibleProbes) {
    head.push(clip(`- [${p.id}] (${p.surface}${p.holdout ? ' · holdout' : ''}) cwd=${p.cwd || '.'} $ ${p.command}`, 2 * MAX_LINE_CHARS));
  }
  if (!holdoutCleared) {
    head.push('The Kernel may also run hidden holdout probes of the same behavior: implement the behavior, not these literal cases.');
    if (roleProbes.length > visibleProbes.length) {
      head.push(`Self-check skips quarantined probes. \`warp check --claim ${claim.id}\` is invalid.`);
    }
  }
  const fullWitness = resolveFailureWitness({ store, repoDir, claim, failureWitness, holdoutCleared });
  const witness = clipWitness(fullWitness, Math.min(WITNESS_MAX_CHARS, Math.floor(budgetChars * WITNESS_SHARE)));
  if (witness) {
    head.push('', '## Latest Failure Witness', 'The last attempt at this claim was rejected with:', '```', witness, '```');
  }
  head.push(...domainLines(source, claimScope));
  if (Array.isArray(options.seamLines) && options.seamLines.length > 0) {
    head.push('', '## Architecture Seams (@SEAMS)', ...options.seamLines);
  }
  if (Array.isArray(options.fixtureLines) && options.fixtureLines.length > 0) {
    head.push('', '## Shared Test Harnesses (@FIXTURES)', 'Import these in a new test instead of copying them (a copied run of 400+ lexemes is refused):',
      ...options.fixtureLines.map((line) => clip(oneLine(line), MAX_LINE_CHARS)));
  }
  const foot = [
    '',
    '## Self-check',
    `Run \`self-loop selfcheck --claim ${claim.id}\` before reporting done (clean-checkout Kernel receipts only; cross-vendor audit checks NORTH_STAR, probes & receipts: 2 sham reprimands -> Host-Agent escalation).`,
    '',
  ];

  const cone = resolveConeFiles(source, coneFiles ?? [...claimScope, ...visibleProbes.flatMap((p) => p.reads ?? [])]);
  const fixedChars = stablePrefix.length + head.join('\n').length + foot.join('\n').length + 160;
  const code = renderCode({
    source, cone, charBudget: Math.max(0, budgetChars - fixedChars), queryText: `${claim.title ?? ''}\n${fullWitness}`, witness: fullWitness,
  });
  let { outline, sections, included, omitted } = code;

  const assemble = () => {
    const parts = [...head];
    if (outline.length > 0) parts.push('', '## Outline (L<n> is the line a declaration starts on)', ...outline);
    if (sections.length > 0) parts.push('', '## Cone files', ...sections);
    if (omitted.length > 0) parts.push('', clip(`Cone files not shown (read them yourself if needed): ${omitted.join(', ')}`, 2 * MAX_LINE_CHARS));
    return [...parts, ...foot].join('\n');
  };
  const tokens = (task) => estimateTokens(stablePrefix) + estimateTokens(task);
  let dynamicTask = assemble();
  // Strict ceiling. The estimate above is close, so this rarely runs: shed whole snippets, then the
  // line map, and only then (a budget too small for the task itself) the tail of the task.
  while (tokens(dynamicTask) > tokenBudget && (sections.length > 0 || outline.length > 0)) {
    if (sections.length > 0) {
      sections = sections.slice(0, -1);
      if (cone.includes(included.at(-1).path)) omitted = [...omitted, included.at(-1).path].sort(byCodeUnit);
      included = included.slice(0, -1);
    } else {
      outline = outline.slice(0, -1);
    }
    dynamicTask = assemble();
  }
  if (tokens(dynamicTask) > tokenBudget) dynamicTask = dynamicTask.slice(0, Math.max(0, 4 * (Math.floor(tokenBudget) - estimateTokens(stablePrefix))));

  const totalEstimatedTokens = tokens(dynamicTask);
  return {
    role: roleName,
    claimId: claim.id,
    prefixHash,
    stablePrefix,
    dynamicTask,
    fullPrompt: stablePrefix + dynamicTask,
    visibleProbes,
    totalEstimatedTokens,
    estimatedTokens: totalEstimatedTokens,
    coneFiles: included,
    omittedFiles: omitted,
    filesIncluded: included.map((file) => file.path),
    filesOmitted: omitted,
    failureWitness: witness,
    snapshotSha: source.sha,
    decisionPage: page,
    decisionsOmitted: policy.moreDecisions,
  };
}
