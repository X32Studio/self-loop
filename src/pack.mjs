// Layer 1 · Prompt-cache-optimized context pack compiler.
// `stablePrefix` is shared across claims/roles in a scope (rules, decision cards, contract surfaces).
// Everything specific to a claim, role or commit lives in `dynamicTask`.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { CODE_FILE_RE, sha256, cleanGitEnv, isHoldoutClearedRole, isTestFilePath, normalizeScopePath, readBlobs, resolveReviewBase, scopeCovers, scopesIntersect } from './schema.mjs';

const SKIP_DIRS = new Set(['.git', 'node_modules']);
const MAX_CONE_FILES = 200, MAX_FILE_BYTES = 1024 * 1024, MAX_LINE_CHARS = 320, BLOCK_LINES = 12, MAX_PINNED_CONTRACTS = 8;
const ROLE_RULES = [
  '# SELF-LOOP CONTEXT',
  'Receipts define green; fail closed; contest stale probes. Four Pillars + Occam (k=1): no k>1 planes or logic in route/UI, deep/upward imports, split homes, rename/alias/UFCS gate evasion, dup schemas, overfit or sham/mock (2 strikes -> keep worktree + Host).',
  'Object-agnostic: entity/role/connector names & prefixes come from config, never src/.lean literals; IDs stay opaque.',
  '',
].join('\n');
const REVIEWER_PROTOCOL = [
  '## Four-Pillars Blind White-Box Diff Review Protocol',
  'You are an impartial cross-vendor auditor with full visibility into NORTH_STAR directives, probe commands, receipts, and diff.',
  'Block ONLY on substantive wrong-design violations in these 5 categories (style, naming, formatting, comment, or line-count nitpicks are forbidden; any Four-Pillars or sham conviction records a formal Strike: 2 strikes -> worktree preserved + Host-Agent escalation):',
  '- `sham-verification`: fake/mocked verification masquerading as real behavior, feeding canned passphrases, vacuous/hollow probes, rigid hardcoded shortcuts replacing genuine logic, or leaving an active Owner NORTH_STAR directive unverified/betrayed. Anchor `--evidence` to `<file>:<line>`, `probe:<probeId>`, or `decision:<decisionId>`.',
  '- `case-overfit`: hardcoded test samples, literal special-casing, keyword/enum patch tables, or ad-hoc heuristics for a specific case (`<file>:<line>`).',
  '- `boundary-coupling`: host/platform/framework coupling, piercing non-entry domain internals, lower->upper layer imports, splitting one capability across dirs/crates, prefix/suffix-renaming files to dodge homonym gates, or alias/UFCS gate evasion (`<file>:<line>`).',
  '- `dual-truth`: duplicate schemas/tables, shadow regexes/classifiers, or divergent state projections (`<file>:<line>`).',
  '- `dual-control-plane`: `k>1` parallel routers/gates/pipelines performing the same authority or execution duty, or embedding domain/crypto/orchestration logic inside thin route/UI files instead of calling the single owning module (`<file>:<line>`).',
  'Object-agnosticism checklist (file each finding under the pillar named; these are not extra categories):',
  '- Object-agnosticism: generic runtime code and formal specs name no concrete entity, actor, tenant or connector (literal, enum variant, key prefix); such names live in config/seed data -> `case-overfit`, or `boundary-coupling` when a layer is welded to one deployment.',
  '- Config-bound capability predicates: who may do what is a predicate over configured data (roles, grants, policy), never an inline allow/deny list of names or IDs -> `dual-truth`.',
  '- Opaque UUID identifiers: IDs are opaque values loaded from data; no hardcoded UUID/connector-ID literal and no branching on an ID\'s spelling -> `case-overfit`.',
  '`check --strict` and admission already block growth of names declared in `.warp/config.json` `agnosticPolicy`; hunt the disguised ones it cannot see (split strings, computed keys, aliases).',
  'Structural findings require a changed `<file>:<line>` in the diff; `sham-verification` may cite `<file>:<line>`, `probe:<probeId>`, or `decision:<decisionId>`.',
  'For implicit cross-boundary breakage static exports miss (wire/JSON/DB schema, async order), pass an executable repro via `--cmd` instead of prose.',
].join('\n');
const HOLDOUT_WITNESS_NOTICE = 'A hidden holdout probe of this behavior is red while the visible probes are green. Its output is withheld: implement the behavior, not the visible cases.';
const HOLDOUT_VERDICT = /^\s*(?:OVERFIT_DETECTED\b|Holdout failed\b)/i;
const LOCATION = /([\w./@+~-]+\.[A-Za-z]\w*):(\d+)|File "([^"]+)", line (\d+)/g;
const DECLARATION = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\b|class\b|interface\b|enum\b|namespace\b|type\s+\w|(?:const|let|var|static)\s+[\w$]|def\s|fn\s|func\s|struct\s|trait\s|impl\b|mod\s|module\.exports\b|exports\.\w)/;
const MEMBER = /^(?: {2,4}|\t)(?:(?:static|async|public|private|protected|readonly|get|set|pub)\s+)*(?:(?:def|fn|func)\s+\w+|#?[\w$]+\s*\([^)]*\)\s*(?::[^={]+)?\{)/;
const CONTROL = /^\s*(?:if|for|while|switch|catch|return|else|do|try|with|function)\b/;
const STOP_WORDS = new Set('the and for with that this from not are was has have will should must can its but out all any when then than into true false null undefined none return const let var function class export import default async await new def self error failed expected actual assert test probe exit node file line'.split(' '));
const HOMONYM_SKIP = new Set(['index', 'mod', 'main', 'lib', 'cli', 'types']), FIXTURE_RE = /(?:^|\/)(?:fixtures|__fixtures__|testdata)\//i;
export const SELFCHECK_MANIFEST_FILENAME = '.warp-selfcheck.json';
export const estimateTokens = (text) => Math.ceil(String(text).length / 4);
const blobCache = new Map(), treeCache = new Map();
const remember = (cache, key, value, max) => (cache.size >= max && cache.delete(cache.keys().next().value), cache.set(key, value), value);
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0), oneLine = (text) => String(text).replace(/\s+/g, ' ').trim();
const clip = (text, max) => (text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`);
const asList = (v) => (Array.isArray(v) ? v : v ? [v] : []).map(String), retireOf = (claim) => asList(claim.retire ?? claim.retires ?? claim.retireTargets);
const minTokensOf = (claim) => (Number.isFinite(Number(claim.minTokens)) && Number(claim.minTokens) > 0 ? Math.floor(Number(claim.minTokens)) : 1);
const gitExec = (repoDir, args, maxBuffer = 2 ** 26) => execFileSync('git', args, { cwd: repoDir, env: cleanGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer });
const resolveCommit = (repoDir, ref) => { if (!ref || String(ref).startsWith('-')) return null; try { return gitExec(repoDir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim() || null; } catch { return null; } };

function snapshotSource(repoDir, ref) {
  const sha = resolveCommit(repoDir, ref);
  if (!sha) return null;
  const repoKey = path.resolve(repoDir), key = `${repoKey}\0${sha}`;
  const tree = treeCache.get(key) ?? remember(treeCache, key, new Map(
    gitExec(repoDir, ['ls-tree', '-r', '-z', '-l', sha], 2 ** 28).split('\0')
      .map((e) => /^100\d{3} blob ([0-9a-f]+) +(\d+)\t([\s\S]+)$/.exec(e)).filter(Boolean).map((m) => [m[3], { blob: m[1], size: Number(m[2]) }]),
  ), 8);
  return {
    sha, has: (f) => tree.has(f),
    list: (base) => [...tree.keys()].filter((f) => (f === base || f.startsWith(`${base}/`)) && !f.split('/').some((p) => SKIP_DIRS.has(p))),
    prefetch(files) {
      const blobs = [...new Set(files.map((f) => tree.get(f)).filter((e) => e && e.size <= MAX_FILE_BYTES).map((e) => e.blob))].filter((b) => !blobCache.has(`${repoKey}\0${b}`));
      if (!blobs.length) return;
      const loaded = readBlobs(repoDir, blobs);
      for (const b of blobs) remember(blobCache, `${repoKey}\0${b}`, loaded.get(b) ?? '\0', 4096);
    },
    read: (f) => blobCache.get(`${repoKey}\0${tree.get(f)?.blob}`) ?? null,
  };
}

function worktreeSource(repoDir) {
  const root = path.resolve(repoDir), statOf = (abs) => { try { return abs ? fs.statSync(abs) : null; } catch { return null; } };
  const resolve = (f) => { const abs = path.resolve(root, f), rel = path.relative(root, abs); return !rel || rel.startsWith('..') || path.isAbsolute(rel) ? null : abs; };
  return {
    sha: null, has: (f) => statOf(resolve(f))?.isFile() === true, prefetch() {},
    list(base) {
      const files = [], visit = (abs) => {
        if (files.length >= MAX_CONE_FILES) return;
        const stat = statOf(abs);
        if (stat?.isFile()) files.push(path.relative(root, abs).split(path.sep).join('/'));
        else if (stat?.isDirectory() && !SKIP_DIRS.has(path.basename(abs))) for (const name of fs.readdirSync(abs).sort(byCodeUnit)) visit(path.join(abs, name));
      };
      return visit(resolve(base)), files;
    },
    read: (f) => { const abs = resolve(f); try { return statOf(abs)?.size <= MAX_FILE_BYTES ? fs.readFileSync(abs, 'utf8') : null; } catch { return null; } },
  };
}
function resolveConeFiles(source, entries) {
  const files = new Set();
  for (const entry of entries) {
    const parts = normalizeScopePath(entry).split('/'), glob = parts.findIndex((p) => p.includes('*')), base = (glob < 0 ? parts : parts.slice(0, glob)).join('/');
    if (base) for (const file of source.list(base)) { if (files.size >= MAX_CONE_FILES) break; if (scopeCovers(entry, file)) files.add(file); }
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
    loaded.push({ file, content, lines, overhead: file.length + 48, gutter: String(lines.length).length + 3 });
  }
  return loaded;
}

function domainLines(source, claimScope) {
  if (!source.has('domains.json')) return [];
  source.prefetch(['domains.json']);
  let doc;
  try { doc = JSON.parse(source.read('domains.json') ?? 'null'); } catch { return []; }
  if (!doc?.domains || typeof doc.domains !== 'object') return [];
  const touched = Object.entries(doc.domains).filter(([, d]) => claimScope.length === 0 || scopesIntersect([d?.home, ...asList(d?.owns)].filter(Boolean), claimScope));
  if (!touched.length) return [];
  const bases = [...new Set(['src', ...Object.values(doc.domains).flatMap((d) => [d?.home, ...asList(d?.owns)]), ...asList(doc.adapters)]
    .filter(Boolean).map((entry) => { const parts = normalizeScopePath(entry).split('/'), g = parts.findIndex((p) => p.includes('*')); return (g < 0 ? parts : parts.slice(0, g)).join('/'); }).filter(Boolean))];
  const dirs = new Map(), seenFiles = new Set();
  for (const base of bases) {
    for (const file of source.list(base)) {
      if (seenFiles.has(file)) continue;
      seenFiles.add(file);
      const name = path.posix.basename(file).replace(/\.[^.]+$/, '');
      if (!HOMONYM_SKIP.has(name) && !isTestFilePath(file) && !FIXTURE_RE.test(file) && CODE_FILE_RE.test(file)) dirs.set(name, new Set([...(dirs.get(name) ?? []), path.posix.dirname(file)]));
    }
  }
  const homonyms = [...dirs].filter(([, d]) => d.size > 1).map(([name]) => name).sort(byCodeUnit);
  const lines = touched.slice(0, 8).map(([name, d]) =>
    clip(`- ${name}: home ${d.home}${asList(d.entry).length ? ` · entry ${asList(d.entry).join(', ')}` : ''} (import other domains only through their entry)`, MAX_LINE_CHARS));
  if (asList(doc.adapters).length) lines.push(clip(`adapters: ${asList(doc.adapters).join(', ')}`, MAX_LINE_CHARS));
  if (homonyms.length) lines.push(clip(`homonyms (same name, several dirs; consolidate into one module home, do not add more): ${homonyms.join(', ')}`, MAX_LINE_CHARS));
  return ['', '## @DOMAINS', ...lines];
}

function diagnosisLines(source, claimScope, claimId) {
  if (!source.has('domains.json')) return [];
  source.prefetch(['domains.json']);
  let doc;
  try { doc = JSON.parse(source.read('domains.json') ?? 'null'); } catch { return []; }
  if ((!doc?.strict && !doc?.diagnose) || !doc?.domains || typeof doc.domains !== 'object') return [];
  const all = Object.entries(doc.domains).filter(([, d]) => typeof d?.home === 'string');
  const touched = all.filter(([, d]) => !claimScope.length || scopesIntersect([d.home, ...asList(d.owns)], claimScope));
  if (!touched.length) return [];
  const adapters = asList(doc.adapters), effCeiling = Number.isInteger(doc.ceilingLines) ? doc.ceilingLines : 850, effMicro = Number.isInteger(doc.microShardLines) ? doc.microShardLines : 80;
  const spec = (pat, f) => { const p = normalizeScopePath(pat); if (!scopeCovers(p, f)) return -1; let s = p; while (s.endsWith('/**') || s.endsWith('/*') || s.endsWith('/')) s = s.slice(0, Math.max(0, s.lastIndexOf('/'))); return p === f ? 1e6 + p.length : s.length; };
  const ownerOf = (f) => all.reduce((best, [n, d]) => { const sc = Math.max(-1, ...[d.home, ...asList(d.owns)].map((a) => spec(a, f))); return sc > best.sc ? { name: n, sc } : best; }, { name: null, sc: -1 }).name;
  const bases = [...new Set(touched.slice(0, 6).flatMap(([, d]) => [d.home, ...asList(d.owns)]).map((e) => { const ps = normalizeScopePath(e).split('/'), g = ps.findIndex((p) => p.includes('*')); return (g < 0 ? ps : ps.slice(0, g)).join('/'); }).filter(Boolean))];
  const candidateFiles = [...new Set(bases.flatMap((b) => source.list(b)))].filter((f) => !isTestFilePath(f) && !FIXTURE_RE.test(f) && CODE_FILE_RE.test(f));
  source.prefetch(candidateFiles);
  const byDom = new Map(touched.slice(0, 6).map(([n]) => [n, []]));
  for (const f of candidateFiles) { const own = ownerOf(f); if (byDom.has(own)) byDom.get(own).push(f); }
  const rows = touched.slice(0, 6).map(([name, d]) => {
    const entriesRaw = asList(d.entry), entryCount = new Set(entriesRaw).size, entries = entriesRaw.flatMap((e) => [e, path.posix.join(d.home, e)]);
    const tier = typeof d.tier === 'number' ? d.tier : null, allow = asList(d.allowDeps), ce = allow.length;
    const ca = all.filter(([on, od]) => on !== name && asList(od.allowDeps).includes(name)).length;
    const maxFanOut = Number.isInteger(d.maxFanOut) ? d.maxFanOut : (Number.isInteger(doc.maxFanOut) ? doc.maxFanOut : null);
    const maxFileLines = d.maxFileLines === null ? null : (Number.isInteger(d.maxFileLines) ? d.maxFileLines : (Number.isInteger(doc.maxFileLines) ? doc.maxFileLines : null));
    const lateral = allow.filter((dep) => tier !== null && doc.domains[dep]?.tier === tier);
    const ceiling = [], shards = [], pureIo = [];
    let timeouts = 0, unwraps = 0;
    for (const f of byDom.get(name) ?? []) {
      const body = source.read(f) ?? '';
      if (body.includes('\0')) continue;
      const lines = body.replace(/\n$/, '').split('\n').length;
      if (lines >= effCeiling) ceiling.push(`${path.posix.basename(f)}:${lines}L`);
      if (lines < effMicro && !adapters.some((a) => scopeCovers(a, f)) && !entries.some((e) => scopeCovers(e, f))) shards.push(path.posix.basename(f));
      if (d.pure === true && /\bstd::(?:\{[^{}]*\b)?(?:fs|net|process|env)\b|\bnode:(?:fs|net|child_process|http|https)\b/.test(body)) pureIo.push(path.posix.basename(f));
      if (!/(?:config|limits|seed|constants)\./i.test(f) && /\bDuration::from_(?:secs|millis)\s*\(\s*\d+|\bset(?:Timeout|Interval)\s*\([^,]+,\s*\d+/.test(body)) timeouts++;
      if (/\.(?:unwrap|expect)\s*\(/.test(body)) unwraps++;
    }
    const meta = [tier !== null && `tier ${tier}`, `${(byDom.get(name) ?? []).length} files`, maxFanOut !== null && `maxFanOut ${maxFanOut}`, maxFileLines !== null && `maxFileLines ${maxFileLines}L`, d.pure === true && 'pure'].filter(Boolean).join(', ');
    const notes = [
      `entry ${entriesRaw.join(', ') || '(none)'}`,
      entryCount > 3 && `wide-entry (${entryCount}>3; narrow facade)`,
      ca >= 3 && ce >= 5 && ca * ce >= 20 && `hub-knot (Ca=${ca}, Ce=${ce}, knot=${ca * ce}; split narrow core vs leaf loop)`,
      lateral.length && `lateral-peer (${lateral.map((p) => `${name}->${p}@T${tier}`).join(', ')})`,
      ceiling.length && `ceiling >=${effCeiling}L (${ceiling.slice(0, 3).join(', ')}; split instead of appending)`,
      shards.length && `micro-shards <${effMicro}L (${shards.slice(0, 3).join(', ')}; fold if touched)`,
      pureIo.length && `pure-domain-io (${pureIo.join(', ')})`,
      unwraps > 0 && `prodUnwraps=${unwraps}`,
      timeouts > 0 && `hardcodedTimeouts=${timeouts}`,
    ].filter(Boolean).join(' · ');
    return clip(`- ${name} (${meta}): ${notes}`, 2 * MAX_LINE_CHARS);
  });
  return ['', '## @DIAGNOSIS', ...rows, `Verify forward rules: \`self-loop check --repo . --strict --diagnose\` && \`self-loop selfcheck --claim ${claimId}\``];
}

const renderDecision = (d) => `- [${d.id}] (${[d.kind, d.tier, ...(d.status === 'assumed' ? ['ASSUMED'] : [])].join(' · ')}) ${clip(oneLine(d.text), MAX_LINE_CHARS)} [${d.sourceWordId ?? 'no-source-word'}]`;
const renderContract = (c) => [`### ${c.id} @${String(c.hash).slice(0, 12)}`, `owns: ${c.owns.join(', ') || '-'}`, `exports: ${c.exports.join(', ') || '-'}`, `depends: ${c.depends.join(', ') || '-'}`, ...c.clauses.map((cl) => `- [${cl.id}] (${cl.severity}) ${oneLine(cl.text)}`)].join('\n');
const formatContractSummary = (c, tag = '', prefix = 'CONTRACT ') => clip(`${prefix}[${c.id}] (${String(c.hash).slice(0, 10)}${tag}): owns ${(c.owns ?? []).join(', ')}${(c.exports ?? []).length ? ` · exports ${c.exports.slice(0, 12).join(', ')}` : ''}`, MAX_LINE_CHARS);

function renderStablePrefix(decisions, contracts, prefixChars, page) {
  const frame = [ROLE_RULES, '## Decisions in scope', '', '## Contract surfaces in scope', ''], none = '- _none_';
  const maxBody = Math.max(0, prefixChars - frame.join('\n').length), contractCap = Math.floor(maxBody * 0.4);
  let room = contractCap, start = 0, end = 0;
  const surfaces = contracts.map(renderContract).filter((b) => b.length + 1 <= room && ((room -= b.length + 1), true));
  const cardRoom = Math.max(0, maxBody - (surfaces.length ? contractCap - room : none.length + 1));
  for (let p = 0; p <= page && end < decisions.length; p++) {
    start = end;
    for (let used = 0; end < decisions.length; end++) { used += renderDecision(decisions[end]).length + 1; if (used > cardRoom && end > start) break; }
    if (p < page && end === decisions.length) start = end;
  }
  const shown = decisions.slice(start, end);
  frame.splice(4, 0, ...(surfaces.length ? surfaces : [none]));
  frame.splice(2, 0, ...(shown.length ? shown.map(renderDecision) : [none]));
  return { text: frame.join('\n'), shownIds: new Set(shown.map((d) => d.id)), moreDecisions: decisions.length - end, moreContracts: contracts.length - surfaces.length };
}

function clipWitness(text, cap) {
  const body = String(text).replace(/\r\n/g, '\n').trim(), head = Math.floor(cap / 3);
  return body.length <= cap ? body : `${body.slice(0, head)}\n... [${body.length - cap} characters omitted] ...\n${body.slice(-(cap - head))}`;
}
function readWitnessFile(store, repoDir, witnessPath) {
  const root = store?.rootDir ? path.resolve(store.rootDir) : null;
  if (!root || !witnessPath) return '';
  const candidates = path.isAbsolute(witnessPath) ? [witnessPath] : [root, path.resolve(root, '..'), path.resolve(repoDir ?? '.')].map((b) => path.resolve(b, witnessPath));
  const hit = candidates.find((f) => { const r = path.relative(root, f); return r && !r.startsWith('..') && !path.isAbsolute(r) && fs.statSync(f, { throwIfNoEntry: false })?.isFile(); });
  try { return hit ? fs.readFileSync(hit, 'utf8') : ''; } catch { return ''; }
}
function resolveFailureWitness({ store, repoDir, claim, failureWitness, holdoutCleared }) {
  const explicit = failureWitness && typeof failureWitness === 'object' ? [failureWitness.witnessText, failureWitness.stdoutPreview && `[stdout]\n${failureWitness.stdoutPreview}`, failureWitness.stderrPreview && `[stderr]\n${failureWitness.stderrPreview}`].filter(Boolean).join('\n') : failureWitness;
  const texts = (typeof explicit === 'string' && explicit.trim() ? [explicit] : [claim.lastFailureSummary, readWitnessFile(store, repoDir, claim.lastWitnessPath)]).filter((p) => typeof p === 'string' && p.trim());
  if (!texts.length || holdoutCleared) return texts.join('\n');
  const holdouts = (claim.requiredProbeIds ?? []).map((id) => store.getProbe(id)).filter((p) => p?.holdout);
  const shown = texts.filter((t) => !HOLDOUT_VERDICT.test(t) && !holdouts.some((p) => t.includes(p.command) || new RegExp(`(?<![\\w.-])${p.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.-])`).test(t)));
  if (shown.length < texts.length) shown.unshift(HOLDOUT_WITNESS_NOTICE);
  return shown.join('\n');
}
function witnessFrames(source, witness, cone) {
  const frames = new Map();
  for (const m of witness.matchAll(LOCATION)) {
    const parts = (m[1] ?? m[3]).split('/').filter((p) => p && p !== '.'), file = parts.map((_, i) => parts.slice(i).join('/')).find((c) => source.has(c)), line = Number(m[2] ?? m[4]);
    if (file && line > 0) frames.set(`${file}:${line}`, { file, line });
  }
  return [...frames.values()].sort((a, b) => Number(!cone.has(a.file)) - Number(!cone.has(b.file))).slice(0, 8);
}
const termsOf = (text) => (String(text).match(/[A-Za-z_$][\w$]*/g) ?? []).flatMap((w) => [...new Set([w, ...w.split(/[_$]+|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Za-z])(?=\d)/)].map((f) => f.toLowerCase()))].filter((t) => t.length >= 3 && !STOP_WORDS.has(t)));
function declarationsOf(lines) {
  return lines.flatMap((line, i) => {
    if (!DECLARATION.test(line) && !(MEMBER.test(line) && !CONTROL.test(line))) return [];
    const rank = /^(?:export\s+)?(?:declare\s+)?(?:const|let|var|static)\b/.test(line) ? 3 : /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(?:function|class|def|fn|func)\b/.test(line) ? Number(!line.startsWith('export ')) : 2;
    return [{ i, rank, text: clip(line.trim().replace(/\s*[{:]\s*$/, ''), 100) }];
  }).sort((a, b) => a.rank - b.rank);
}
function renderOutline(entry) {
  const header = `### ${entry.file} (${entry.lines.length} lines)`, rows = [], seen = new Set();
  let room = entry.outlineBudget - header.length - 24, omitted = 0;
  for (const { i, rank, text } of entry.declarations) {
    if ((rank === 3 && entry.shown[i]) || seen.has(text)) continue;
    seen.add(text); const row = `L${i + 1}: ${text}`;
    if (row.length + 1 > room) { omitted++; continue; }
    rows.push(row); room -= row.length + 1;
  }
  return rows.length ? [header, ...rows, ...(omitted ? [`… +${omitted} more declarations`] : [])].join('\n') : '';
}
function take(entry, from, to, room) {
  let spent = entry.opened ? 14 : entry.overhead, added = 0;
  for (let i = Math.max(0, from); i < Math.min(entry.lines.length, to); i++) {
    if (entry.shown[i]) continue;
    const cost = entry.lines[i].length + entry.gutter; if (spent + cost > room) break;
    entry.shown[i] = 1; spent += cost; added++;
  }
  return added ? ((entry.opened = true), spent) : 0;
}
function renderFile(entry) {
  const total = entry.lines.length, ranges = [];
  for (let i = 0; i < total; i++) if (entry.whole || entry.shown[i]) { if (ranges.length && ranges.at(-1)[1] === i) ranges.at(-1)[1] = i + 1; else ranges.push([i + 1, i + 1]); }
  if (!ranges.length) return null;
  const included = ranges.reduce((s, [a, b]) => s + b - a + 1, 0), fence = (note, body) => `### ${entry.file}${note}\n\`\`\`\n${body}\n\`\`\``;
  if (ranges.length === 1 && ranges[0][0] === 1) return { text: fence(included < total ? ` (first ${included} of ${total} lines)` : '', entry.lines.slice(0, included).join('\n')), included, ranges };
  const width = String(ranges.at(-1)[1]).length, spans = ranges.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(', ');
  const body = ranges.map(([a, b]) => entry.lines.slice(a - 1, b).map((l, k) => `${String(a + k).padStart(width)}| ${l}`).join('\n')).join(`\n${' '.repeat(width)}⋮\n`);
  return { text: fence(` (lines ${spans} of ${total})`, body), included, ranges };
}

function renderCode({ source, cone, charBudget, queryText, witness }) {
  const all = loadFiles(source, cone), isDoc = (e) => /\.(?:md|markdown)$/i.test(e.file);
  const code = all.filter((e) => !isDoc(e)), docs = code.length ? all.filter(isDoc) : [], loaded = code.length ? code : all;
  for (const e of all) e.shown = new Uint8Array(e.lines.length);
  let docRoom = Math.min(Math.floor(charBudget * 0.1), docs.reduce((n, e) => n + e.content.length + e.overhead, 0)), pool = charBudget - docRoom;
  const partial = [], bySize = [...loaded].sort((a, b) => a.content.length - b.content.length || byCodeUnit(a.file, b.file));
  bySize.forEach((e, idx) => {
    e.whole = !partial.length && e.content.length <= Math.floor(pool / (bySize.length - idx)) - e.overhead;
    if (e.whole) pool -= e.content.length + e.overhead; else partial.push(e);
  });
  partial.sort((a, b) => byCodeUnit(a.file, b.file));
  let outlineRoom = Math.floor(pool * 0.3);
  partial.forEach((e, idx) => {
    e.declarations = declarationsOf(e.lines); e.outlineBudget = Math.floor(outlineRoom / (partial.length - idx));
    const reserved = (renderOutline(e)?.length || -1) + 1;
    outlineRoom -= reserved; pool -= reserved;
  });
  const byPath = new Map(all.map((e) => [e.file, e]));
  let frameRoom = Math.floor(pool * 0.4);
  for (const { file, line } of witnessFrames(source, witness, byPath)) {
    if (!byPath.has(file)) { const [out] = loadFiles(source, [file]); if (!out) continue; byPath.set(file, Object.assign(out, { shown: new Uint8Array(out.lines.length), outside: true })); }
    const e = byPath.get(file);
    if (e.whole || line > e.lines.length) continue;
    if (docs.length && isDoc(e)) docRoom -= take(e, line - 8, line + 7, docRoom);
    else { const spent = take(e, line - 8, line + 7, frameRoom); frameRoom -= spent; pool -= spent; }
  }
  const query = new Set(termsOf(queryText)), blocks = [], df = new Map();
  partial.forEach((entry, order) => {
    for (let start = 0; start < entry.lines.length; start += BLOCK_LINES) {
      const tf = new Map();
      for (const term of termsOf(entry.lines.slice(start, start + BLOCK_LINES).join('\n'))) if (query.has(term)) tf.set(term, (tf.get(term) ?? 0) + 1);
      for (const term of tf.keys()) df.set(term, (df.get(term) ?? 0) + 1);
      blocks.push({ entry, order, start, tf });
    }
  });
  for (const b of blocks) b.score = [...b.tf].reduce((s, [t, n]) => s + (1 + Math.log(n)) * Math.log(1 + (blocks.length - df.get(t) + 0.5) / (df.get(t) + 0.5)), 0);
  blocks.sort((a, b) => b.score - a.score || a.start - b.start || a.order - b.order);
  if (docs.length) {
    const pending = new Set(partial.filter((e) => !e.opened));
    for (const { entry, start } of blocks) {
      if (!pending.size) break;
      if (pending.has(entry)) { pool -= take(entry, start, start + BLOCK_LINES, Math.floor(pool / pending.size)); if (entry.opened) pending.delete(entry); }
    }
  }
  for (const { entry, start } of blocks) { const end = Math.min(entry.lines.length, start + BLOCK_LINES); pool -= take(entry, start, end, pool); if (!entry.shown[end - 1]) break; }
  for (const doc of docs) { const cost = doc.content.length + doc.overhead; if (!doc.opened && cost <= docRoom) { doc.whole = true; docRoom -= cost; } else docRoom -= take(doc, 0, doc.lines.length, docRoom); }
  const outline = partial.map(renderOutline).filter(Boolean), sections = [], included = [], omitted = [];
  for (const e of [...loaded, ...docs, ...[...byPath.values()].filter((x) => x.outside)].sort((a, b) => Number(isDoc(a)) - Number(isDoc(b)))) {
    const rendered = renderFile(e);
    if (!rendered) { if (!e.outside) omitted.push(e.file); continue; }
    sections.push(rendered.text);
    included.push({ path: e.file, lines: e.lines.length, includedLines: rendered.included, ...(e.whole ? {} : { ranges: rendered.ranges }) });
  }
  return { outline, sections, included, omitted };
}

export function writeSelfcheckManifest(wtDir, { claim, visibleProbes = [], filename = SELFCHECK_MANIFEST_FILENAME, stateDir = undefined, repoDir = undefined } = {}) {
  if (!claim || typeof claim.id !== 'string') throw new TypeError('writeSelfcheckManifest requires a claim');
  const probes = visibleProbes.filter((p) => p && p.holdout !== true && p.flaky !== true), file = path.resolve(wtDir, filename);
  const manifest = { v: 1, kind: 'warp-selfcheck', claimId: claim.id, claim: { id: claim.id, title: claim.title ?? claim.id, requiredProbeIds: probes.map((p) => p.id), subtract: Boolean(claim.subtract), retire: retireOf(claim), bad: claim.bad ?? null, minTokens: minTokensOf(claim), ...(claim.consolidate ? { consolidate: true, mutate: claim.mutate } : {}) }, visibleProbes: probes, stateDir, ...(repoDir ? { repoDir } : {}) };
  return fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8'), file;
}
function finalizePack({ roleName, claim, prefixHash, stablePrefix, dynamicTask, tokenBudget, visibleProbes = [], included = [], omitted = [], failureWitness = '', snapshotSha = null, page = 0, moreDecisions = 0, extra = {} }) {
  const maxTaskChars = Math.max(0, 4 * (Math.floor(tokenBudget) - estimateTokens(stablePrefix)));
  const task = estimateTokens(stablePrefix) + estimateTokens(dynamicTask) > tokenBudget ? dynamicTask.slice(0, maxTaskChars) : dynamicTask, totalEstimatedTokens = estimateTokens(stablePrefix) + estimateTokens(task);
  return { role: roleName, claimId: claim.id, prefixHash, stablePrefix, dynamicTask: task, fullPrompt: stablePrefix + task, visibleProbes, totalEstimatedTokens, estimatedTokens: totalEstimatedTokens, coneFiles: included, omittedFiles: omitted, filesIncluded: included.map((f) => f.path), filesOmitted: omitted, failureWitness, snapshotSha, decisionPage: page, decisionsOmitted: moreDecisions, ...extra };
}
function buildReviewerTask({ store, repoDir, claim, active, allContracts, visibleProbes, source, stablePrefix, budgetChars, options, baseSha, snapshotSha }) {
  const commitSha = resolveCommit(repoDir, options.commitSha ?? baseSha ?? snapshotSha ?? 'HEAD');
  const matched = commitSha && store.listChangesForClaim?.(claim.id).findLast((ch) => ch.headCommit === commitSha);
  const diffBase = resolveReviewBase(repoDir, commitSha, { explicitBase: options.diffBase ?? (options.commitSha && baseSha ? baseSha : null), changeBase: matched?.baseCommit ?? null, verifiedHead: store.getFrontier?.()?.verifiedHead ?? null });
  let rawDiff = '';
  if (commitSha) try { rawDiff = gitExec(repoDir, diffBase ? ['diff', '--no-renames', `${diffBase}..${commitSha}`] : ['show', '--format=', '--no-renames', commitSha]); } catch { rawDiff = ''; }
  const pinnedContracts = allContracts.filter((c) => c && c.frozen !== false).sort((a, b) => byCodeUnit(String(a.id), String(b.id))).slice(0, MAX_PINNED_CONTRACTS);
  const liveDirectives = active.filter((d) => d.status === 'live').map((d) => {
    const boundProbes = (d.probeIds ?? []).filter((id) => Boolean(store.getProbe(id))), boundFences = d.denyWrites ?? [];
    return { d, boundProbes, boundFences, unchecked: !boundProbes.length && !boundFences.length, hard: d.kind === 'invariant' || d.kind === 'non-goal' };
  }).sort((a, b) => Number(b.unchecked) - Number(a.unchecked) || Number(b.hard) - Number(a.hard) || byCodeUnit(String(a.d.id), String(b.d.id)));
  const shown = liveDirectives.slice(0, Math.max(16, liveDirectives.filter((x) => x.unchecked).length));
  const directiveLines = shown.map(({ d, boundProbes, boundFences, unchecked }) => clip(
    `- [${d.id}] (${d.kind} · ${d.tier} · ${unchecked ? 'UNCHECKED (0 probes, 0 fences)' : `probes=[${boundProbes.join(',')}] fences=[${boundFences.join(',')}]`}): ${oneLine(d.text)}`, 2 * MAX_LINE_CHARS));
  if (liveDirectives.length > shown.length) directiveLines.push(`- [+${liveDirectives.length - shown.length} more checked directive(s); see NORTH_STAR.md]`);
  const latestByProbe = new Map((commitSha ? store.listReceiptsForCommit?.(commitSha) ?? [] : []).map((r) => [r.probeId, r]));
  const reviewProbeLines = visibleProbes.map((p) => {
    const r = latestByProbe.get(p.id), preview = r ? oneLine(r.diagnostic || r.stderrPreview || r.stdoutPreview || '') : '';
    const note = r ? ` -> receipt=${r.verdict} (exit ${r.exitCode}${preview ? `, out="${clip(preview, 120)}"` : ''})` : ' -> receipt=(none recorded on candidate)';
    return clip(`- [${p.id}] (${p.surface}${p.pure === false ? ' · non-pure' : ''}) cwd=${p.cwd || '.'} $ ${p.command}${note}`, 2 * MAX_LINE_CHARS);
  });
  const cmdBase = `self-loop challenge --claim ${claim.id} --commit ${commitSha ?? '<sha>'}${diffBase ? ` --base ${diffBase}` : ''} --vendor <vendor> [--model <model>]`;
  const head = [
    `# TASK ${claim.id} · BLIND FOUR-PILLARS REVIEW`,
    `Role: reviewer (impartial cross-vendor white-box & verification integrity audit)`,
    `Claim: ${clip(oneLine(claim.title ?? claim.id), MAX_LINE_CHARS)}`,
    `Commit: ${commitSha ?? 'unknown'} | Base: ${diffBase ?? '(root)'}`,
    '', REVIEWER_PROTOCOL,
    ...(options.agnosticNotice ? [`AGNOSTIC POLICY: ${options.agnosticNotice}; no names are gated, so check the diff for hardcoded entities by hand.`] : []),
    ...(directiveLines.length ? ['', '## Owner Directives & Intent Coverage (NORTH_STAR)', ...directiveLines] : []),
    '', '## Claim Probes & Observed Receipts',
    ...(reviewProbeLines.length ? reviewProbeLines : ['- _no visible probes bound to this claim_']),
    ...domainLines(snapshotSource(repoDir, commitSha) ?? source, []),
    ...(pinnedContracts.length ? ['', '## Frozen Contract Surfaces', ...pinnedContracts.map((c) => formatContractSummary(c, '', '- '))] : []),
    '', '## Verdict Commands (Single Control Plane)',
    `Clean: \`${cmdBase} --notes "FOUR-PILLARS-CLEAN"\``,
    `Block: \`${cmdBase} --pillar <sham-verification|case-overfit|boundary-coupling|dual-truth|dual-control-plane> --evidence "<file>:<line>|probe:<id>|decision:<id> <why>"\``,
    `Probe: \`${cmdBase} --cmd "<executable-downstream-repro>"\``,
    '', `## Pure Diff (${diffBase ? `${diffBase.slice(0, 10)}..` : ''}${commitSha ? commitSha.slice(0, 10) : 'HEAD'})`,
  ];
  const diffCap = Math.max(0, budgetChars - (stablePrefix.length + head.join('\n').length + 32));
  const shownDiff = rawDiff.length <= diffCap ? rawDiff : `${rawDiff.slice(0, Math.max(0, diffCap - 48))}\n... [diff truncated to token budget] ...`;
  return { dynamicTask: [...head, '```diff', shownDiff.replace(/\n$/, ''), '```', ''].join('\n'), snapshotSha: commitSha, extra: { baseSha: diffBase, commitSha } };
}

export function compileContextPack({
  store, repoDir, claim, role = 'builder', tokenBudget = 3000, coneFiles = null, failureWitness = null, baseSha = null, snapshotSha = null, options = {},
}) {
  if (!claim || typeof claim.id !== 'string') throw new TypeError('compileContextPack requires a claim');
  const budgetChars = Math.max(0, Math.floor(tokenBudget)) * 4, page = Math.max(0, Math.floor(Number(options.decisionPage) || 0));
  const claimScope = [...new Set((claim.scope ?? []).map(String))], unscoped = !claimScope.length;
  const active = store.listDecisions({ statuses: ['live', 'assumed'] }).filter((d) => d.status === 'live' || d.status === 'assumed');
  const decisions = active.filter((d) => unscoped || !d.scope.length || scopesIntersect(d.scope, claimScope))
    .sort((a, b) => byCodeUnit(String(a.createdAt), String(b.createdAt)) || byCodeUnit(a.id, b.id));
  const allContracts = store.listContracts?.() ?? [];
  const contracts = allContracts.filter((c) => unscoped || claimScope.includes(c.id) || scopesIntersect(c.owns, claimScope)).sort((a, b) => byCodeUnit(a.id, b.id));
  const policy = renderStablePrefix(decisions, contracts, Math.min(2400, Math.floor(budgetChars * 0.3)), page);
  const stablePrefix = policy.text.slice(0, budgetChars), prefixHash = sha256(stablePrefix);
  const roleName = String(role).trim().toLowerCase(), holdoutCleared = isHoldoutClearedRole(roleName);
  const roleProbes = (claim.requiredProbeIds ?? []).map((id) => store.getProbe(id)).filter((p) => p && (holdoutCleared || !p.holdout));
  const visibleProbes = roleProbes.filter((p) => p.flaky !== true);
  const source = (options.preferWorktree === true ? null : snapshotSource(repoDir, baseSha ?? snapshotSha)) ?? worktreeSource(repoDir);
  if (roleName === 'reviewer') {
    const rev = buildReviewerTask({ store, repoDir, claim, active, allContracts, visibleProbes, source, stablePrefix, budgetChars, options, baseSha, snapshotSha });
    return finalizePack({ roleName, claim, prefixHash, stablePrefix, dynamicTask: rev.dynamicTask, tokenBudget, snapshotSha: rev.snapshotSha, page, moreDecisions: policy.moreDecisions, extra: rev.extra });
  }
  const head = [
    `# TASK ${claim.id}`,
    `Role: ${roleName} (for the agent this pack is handed to; the lead that registered the claim does not carry it out)`,
    ...(roleName === 'builder' ? ['Builder worktree rule: follow this pack over Lead-only sections in repo AGENTS.md.'] : []),
    `Claim: ${clip(oneLine(claim.title ?? claim.id), MAX_LINE_CHARS)}`,
    `State: ${claim.state ?? 'OPEN'} · repair budget remaining: ${claim.repairBudgetRemaining ?? 1}`,
    `Scope: ${clip(claimScope.join(', '), MAX_LINE_CHARS) || '(unscoped)'}`,
    ...(source.sha ? [`Snapshot: ${source.sha}`] : []),
  ];
  const add = (line, mult = 1) => head.push(clip(line, mult * MAX_LINE_CHARS)), goalIds = claim.goalDecisionIds ?? [];
  if (goalIds.length) add(`Serves decisions: ${goalIds.join(', ')}`);
  for (const d of active.filter((d) => d.status === 'live' && (d.denyWrites ?? []).length).slice(0, 8)) add(`FENCE [${d.id}]: do not write ${d.denyWrites.join(', ')} (a change that does is refused, green or not)`);
  if ((claim.writeScope ?? []).length) add(`WRITE-SCOPE: write only ${claim.writeScope.join(', ')}`);
  const retire = retireOf(claim);
  if (claim.subtract || retire.length) {
    add(`SUBTRACT-CONTRACT: non-test token mass (src, data, docs, generated) must not grow and must shrink by >= ${minTokensOf(claim)} token(s)`
      + (retire.length ? `; retire ${retire.join(', ')}: gone at the head, named by no product code, its body not re-added anywhere` : '')
      + '; no new dependency, generated write, test-path import or type/lint escape in code that stays', 2);
  }
  const cited = new Set((claim.contracts ?? []).map(String));
  const pinned = allContracts.filter((c) => c && (cited.has(String(c.id)) || scopesIntersect(c.owns ?? [], claimScope)))
    .sort((a, b) => Number(cited.has(String(b.id))) - Number(cited.has(String(a.id))) || byCodeUnit(String(a.id), String(b.id)));
  for (const c of pinned.slice(0, MAX_PINNED_CONTRACTS)) head.push(formatContractSummary(c, c.frozen === false ? '' : ', frozen'));
  if (pinned.length > MAX_PINNED_CONTRACTS) head.push(`[+${pinned.length - MAX_PINNED_CONTRACTS} more pinned contracts not shown]`);
  if (policy.moreDecisions > 0) head.push(`[+${policy.moreDecisions} more decisions; use --page ${page + 1}]`);
  if (policy.moreContracts > 0) head.push(`[+${policy.moreContracts} more contract surfaces not shown]`);
  const offPage = goalIds.map((id) => active.find((d) => d.id === id)).filter((d) => d && !policy.shownIds.has(d.id)).slice(0, 8);
  if (offPage.length) head.push('', '## Decisions this claim serves', ...offPage.map(renderDecision));
  head.push('', '## Probes that must be green');
  if (!visibleProbes.length) head.push('- _none visible_');
  for (const p of visibleProbes) add(`- [${p.id}] (${p.surface}${p.holdout ? ' · holdout' : ''}) cwd=${p.cwd || '.'} $ ${p.command}`, 2);
  if (!holdoutCleared) {
    head.push('The Kernel may also run hidden holdout probes of the same behavior: implement the behavior, not these literal cases.');
    if (roleProbes.length > visibleProbes.length) head.push(`Self-check skips quarantined probes. \`self-loop check --claim ${claim.id}\` is invalid.`);
  }
  const fullWitness = resolveFailureWitness({ store, repoDir, claim, failureWitness, holdoutCleared });
  const witness = clipWitness(fullWitness, Math.min(2400, Math.floor(budgetChars * 0.25)));
  if (witness) head.push('', '## Latest Failure Witness', 'The last attempt at this claim was rejected with:', '```', witness, '```');
  head.push(...domainLines(source, claimScope), ...diagnosisLines(source, claimScope, claim.id));
  if (options.seamLines?.length) head.push('', '## Architecture Seams (@SEAMS)', ...options.seamLines);
  if (options.fixtureLines?.length) head.push('', '## Shared Test Harnesses (@FIXTURES)', 'Import these in a new test instead of copying them:', ...options.fixtureLines.map((line) => clip(oneLine(line), MAX_LINE_CHARS)));
  const foot = ['', '## Self-check', `Run \`self-loop selfcheck --claim ${claim.id}\` before reporting done (clean-checkout Kernel receipts only; cross-vendor audit checks NORTH_STAR, probes, receipts & Four-Pillars wrong-design rules — worktree preserved: 2 Four-Pillars or 2 sham reprimands -> Host-Agent escalation).`, ''];
  const cone = resolveConeFiles(source, coneFiles ?? [...claimScope, ...visibleProbes.flatMap((p) => p.reads ?? [])]);
  let { outline, sections, included, omitted } = renderCode({
    source, cone, charBudget: Math.max(0, budgetChars - (stablePrefix.length + head.join('\n').length + foot.join('\n').length + 160)),
    queryText: `${claim.title ?? ''}\n${fullWitness}`, witness: fullWitness,
  });
  const assemble = () => [
    ...head, ...(outline.length ? ['', '## Outline (L<n> is the line a declaration starts on)', ...outline] : []),
    ...(sections.length ? ['', '## Cone files', ...sections] : []),
    ...(omitted.length ? ['', clip(`Cone files not shown (read them yourself if needed): ${omitted.join(', ')}`, 2 * MAX_LINE_CHARS)] : []), ...foot,
  ].join('\n');
  let dynamicTask = assemble();
  while (estimateTokens(stablePrefix) + estimateTokens(dynamicTask) > tokenBudget && (sections.length || outline.length)) {
    if (sections.length) {
      sections = sections.slice(0, -1);
      if (cone.includes(included.at(-1).path)) omitted = [...omitted, included.at(-1).path].sort(byCodeUnit);
      included = included.slice(0, -1);
    } else outline = outline.slice(0, -1);
    dynamicTask = assemble();
  }
  return finalizePack({ roleName, claim, prefixHash, stablePrefix, dynamicTask, tokenBudget, visibleProbes, included, omitted, failureWitness: witness, snapshotSha: source.sha, page, moreDecisions: policy.moreDecisions });
}
