// Layer 1 · Prompt-cache-optimized context pack compiler.
// `stablePrefix` is a pure function of the decision cards and contract surfaces in scope, so every
// parallel claim (and every role) in that scope sends byte-identical leading tokens and shares one
// prompt-cache entry. Everything claim- or role-specific lives in `dynamicTask`.
import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from './schema.mjs';

// Fail-closed: holdout probes are disclosed only to roles that never write the implementation.
const HOLDOUT_CLEARED_ROLES = new Set(['prober', 'blind-prober', 'blind_prober', 'kernel', 'verifier', 'judge']);
const KIND_RANK = { invariant: 0, goal: 1, 'non-goal': 2, journey: 3, preference: 4, threat: 5 };
const TIER_RANK = { owner_directive: 0, approved_principle: 1, derived_policy: 2, hypothesis: 3 };
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const MAX_CONE_FILES = 200;
const MIN_SNIPPET_CHARS = 120;
const WITNESS_HEAD_CHARS = 800;
const WITNESS_TAIL_CHARS = 1600;
const HOLDOUT_WITNESS_NOTICE = 'A hidden holdout probe of this behavior is red while the visible probes are green. '
  + 'Its output is withheld: implement the behavior, not the visible cases.';

// How the kernel itself words a holdout verdict (scheduler and CLI); such a summary is never shown as is.
const HOLDOUT_VERDICT = /^\s*(?:OVERFIT_DETECTED\b|Holdout failed\b)/i;

export const SELFCHECK_MANIFEST_FILENAME = '.warp-selfcheck.json';

export function estimateTokens(text) {
  return Math.ceil(String(text).length / 4);
}

function byCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function oneLine(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function scopeBase(scope) {
  return String(scope).trim().replace(/\/?\*+$/, '').replace(/\/+$/, '');
}

function scopeTouches(a, b) {
  const x = scopeBase(a);
  const y = scopeBase(b);
  return x === '' || y === '' || x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

function touchesAny(itemScopes, claimScopes) {
  return itemScopes.some((s) => claimScopes.some((c) => scopeTouches(s, c)));
}

function renderStablePrefix(decisions, contracts) {
  const lines = ['# WARP CONTEXT', '', '## Decisions in scope'];
  if (decisions.length === 0) lines.push('- _none_');
  for (const d of decisions) {
    const tags = [d.kind, d.tier];
    if (d.status === 'assumed') tags.push('ASSUMED');
    lines.push(`- [${d.id}] (${tags.join(' · ')}) ${oneLine(d.text)} [${d.sourceWordId ?? 'no-source-word'}]`);
  }
  lines.push('', '## Contract surfaces in scope');
  if (contracts.length === 0) lines.push('- _none_');
  for (const c of contracts) {
    lines.push(`### ${c.id} @${String(c.hash).slice(0, 12)}`);
    lines.push(`owns: ${c.owns.join(', ') || '-'}`);
    lines.push(`exports: ${c.exports.join(', ') || '-'}`);
    lines.push(`depends: ${c.depends.join(', ') || '-'}`);
    for (const clause of c.clauses) lines.push(`- [${clause.id}] (${clause.severity}) ${oneLine(clause.text)}`);
  }
  return `${lines.join('\n')}\n`;
}

function resolveConeFiles(repoDir, entries) {
  const root = path.resolve(repoDir);
  const files = new Set();
  const visit = (abs) => {
    if (files.size >= MAX_CONE_FILES) return;
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      return;
    }
    if (stat.isFile()) files.add(path.relative(root, abs).split(path.sep).join('/'));
    else if (stat.isDirectory() && !SKIP_DIRS.has(path.basename(abs))) {
      for (const name of fs.readdirSync(abs).sort(byCodeUnit)) visit(path.join(abs, name));
    }
  };
  for (const entry of entries) {
    const base = scopeBase(entry);
    if (base === '') continue;
    const abs = path.resolve(root, base);
    const rel = path.relative(root, abs);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    visit(abs);
  }
  return [...files].sort(byCodeUnit);
}

function trimToLines(content, maxChars) {
  const lines = content.replace(/\n$/, '').split('\n');
  if (content.length <= maxChars) return { text: lines.join('\n'), kept: lines.length, total: lines.length };
  const kept = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > maxChars) break;
    kept.push(line);
    used += line.length + 1;
  }
  return { text: kept.join('\n'), kept: kept.length, total: lines.length };
}

function renderSnippets(repoDir, files, charBudget) {
  const loaded = [];
  for (const file of files) {
    let content;
    try {
      content = fs.readFileSync(path.join(repoDir, file), 'utf8');
    } catch {
      continue;
    }
    if (content.includes('\0')) continue;
    loaded.push({ file, content });
  }
  // Water-fill smallest first so small files stay whole and only the large ones are trimmed.
  const allowance = new Map();
  let remaining = charBudget;
  const bySize = [...loaded].sort((a, b) => a.content.length - b.content.length || byCodeUnit(a.file, b.file));
  bySize.forEach((entry, idx) => {
    const overhead = entry.file.length + 48;
    const share = Math.floor(remaining / (bySize.length - idx)) - overhead;
    const grant = Math.max(0, Math.min(entry.content.length, share));
    const usable = grant >= Math.min(entry.content.length, MIN_SNIPPET_CHARS) ? grant : 0;
    allowance.set(entry.file, usable);
    if (usable > 0) remaining -= usable + overhead;
  });

  const blocks = [];
  const coneFiles = [];
  const omittedFiles = [];
  for (const { file, content } of loaded) {
    const snippet = trimToLines(content, allowance.get(file));
    if (snippet.kept === 0) {
      omittedFiles.push(file);
      continue;
    }
    const note = snippet.kept < snippet.total ? ` (first ${snippet.kept} of ${snippet.total} lines)` : '';
    blocks.push(`### ${file}${note}\n\`\`\`\n${snippet.text}\n\`\`\``);
    coneFiles.push({ path: file, lines: snippet.total, includedLines: snippet.kept });
  }
  return { blocks, coneFiles, omittedFiles };
}

function clipWitness(text) {
  const body = String(text).replace(/\r\n/g, '\n').trim();
  if (body.length <= WITNESS_HEAD_CHARS + WITNESS_TAIL_CHARS) return body;
  const omitted = body.length - WITNESS_HEAD_CHARS - WITNESS_TAIL_CHARS;
  return `${body.slice(0, WITNESS_HEAD_CHARS)}\n... [${omitted} characters omitted] ...\n${body.slice(-WITNESS_TAIL_CHARS)}`;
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
 * The newest failure a builder should repair against. An explicit `failureWitness` wins; otherwise
 * the claim's own record (`lastFailureSummary`, `lastWitnessPath`) is used. A role that may not see
 * holdouts never gets a text that names a holdout probe (by id or command) or reports a holdout
 * verdict: the whole text is replaced by a fixed notice, because its output describes the hidden case.
 */
function resolveFailureWitness({ store, repoDir, claim, failureWitness, holdoutCleared }) {
  const parts = typeof failureWitness === 'string' && failureWitness.trim() !== ''
    ? [failureWitness]
    : [claim.lastFailureSummary, readWitnessFile(store, repoDir, claim.lastWitnessPath)];
  const texts = parts.filter((part) => typeof part === 'string' && part.trim() !== '');
  if (texts.length === 0) return '';
  if (holdoutCleared) return clipWitness(texts.join('\n'));

  const holdouts = (claim.requiredProbeIds ?? []).map((id) => store.getProbe(id)).filter((probe) => probe?.holdout);
  const namesHoldout = (text) => HOLDOUT_VERDICT.test(text) || holdouts.some((probe) =>
    text.includes(probe.command)
    || new RegExp(`(?<![\\w.-])${probe.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.-])`).test(text));
  const shown = texts.filter((text) => !namesHoldout(text));
  if (shown.length < texts.length) shown.unshift(HOLDOUT_WITNESS_NOTICE);
  return clipWitness(shown.join('\n'));
}

/**
 * Writes the probes a builder may run itself into its worktree, so `self-loop selfcheck` works
 * there without the kernel store. Holdout and flaky probes are dropped here as well as by callers.
 */
export function writeSelfcheckManifest(wtDir, { claim, visibleProbes = [] } = {}) {
  if (!claim || typeof claim.id !== 'string') throw new TypeError('writeSelfcheckManifest requires a claim');
  const probes = visibleProbes.filter((p) => p && p.holdout !== true && p.flaky !== true);
  const manifest = {
    v: 1,
    kind: 'warp-selfcheck',
    claimId: claim.id,
    claim: { id: claim.id, title: claim.title ?? claim.id, requiredProbeIds: probes.map((p) => p.id) },
    visibleProbes: probes,
  };
  const file = path.join(wtDir, SELFCHECK_MANIFEST_FILENAME);
  fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return file;
}

export function compileContextPack({ store, repoDir, claim, role = 'builder', tokenBudget = 3000, coneFiles = null, failureWitness = null }) {
  if (!claim || typeof claim.id !== 'string') throw new TypeError('compileContextPack requires a claim');
  const claimScope = [...new Set((claim.scope ?? []).map(String))];
  const unscoped = claimScope.length === 0;

  const decisions = store
    .listDecisions()
    .filter((d) => d.status === 'live' || d.status === 'assumed')
    .filter((d) => unscoped || d.scope.length === 0 || touchesAny(d.scope, claimScope))
    .sort((a, b) => (KIND_RANK[a.kind] ?? 9) - (KIND_RANK[b.kind] ?? 9) || (TIER_RANK[a.tier] ?? 9) - (TIER_RANK[b.tier] ?? 9) || byCodeUnit(a.id, b.id));
  const contracts = store
    .listContracts()
    .filter((c) => unscoped || claimScope.includes(c.id) || touchesAny(c.owns, claimScope))
    .sort((a, b) => byCodeUnit(a.id, b.id));
  const stablePrefix = renderStablePrefix(decisions, contracts);
  const prefixHash = sha256(stablePrefix);

  const roleName = String(role).trim().toLowerCase();
  const holdoutCleared = HOLDOUT_CLEARED_ROLES.has(roleName);
  const visibleProbes = (claim.requiredProbeIds ?? [])
    .map((id) => store.getProbe(id))
    .filter((p) => p && p.flaky !== true && (holdoutCleared || !p.holdout));

  const head = [
    `# TASK ${claim.id}`,
    `Role: ${roleName}`,
    `Claim: ${oneLine(claim.title ?? claim.id)}`,
    `State: ${claim.state ?? 'OPEN'} · repair budget remaining: ${claim.repairBudgetRemaining ?? 1}`,
    `Scope: ${claimScope.join(', ') || '(unscoped)'}`,
  ];
  if ((claim.goalDecisionIds ?? []).length > 0) head.push(`Serves decisions: ${claim.goalDecisionIds.join(', ')}`);
  head.push('', '## Probes that must be green');
  if (visibleProbes.length === 0) head.push('- _none visible_');
  for (const p of visibleProbes) {
    head.push(`- [${p.id}] (${p.surface}${p.holdout ? ' · holdout' : ''}) cwd=${p.cwd || '.'} $ ${p.command}`);
  }
  if (!holdoutCleared) {
    head.push('The Kernel may also run hidden holdout probes of the same behavior: implement the behavior, not these literal cases.');
  }
  const witness = resolveFailureWitness({ store, repoDir, claim, failureWitness, holdoutCleared });
  if (witness) {
    head.push('', '## Latest Failure Witness', 'The last attempt at this claim was rejected with:', '```', witness, '```');
  }
  const foot = [
    '',
    '## Self-check',
    `Run \`self-loop selfcheck --claim ${claim.id}\` before you report done: it runs the probes listed above on your working tree. Only Kernel receipts from a clean checkout of your commit count as green.`,
    `(This replaces the v3.0 instruction \`warp check --claim ${claim.id}\`, which only checked import layers and never ran a probe.)`,
    '',
  ];

  const cone = resolveConeFiles(repoDir, coneFiles ?? [...claimScope, ...visibleProbes.flatMap((p) => p.reads ?? [])]);
  const fixedChars = stablePrefix.length + head.join('\n').length + foot.join('\n').length + 64;
  let { blocks, coneFiles: included, omittedFiles } = renderSnippets(repoDir, cone, Math.max(0, tokenBudget * 4 - fixedChars));

  const assemble = () => {
    const parts = [...head];
    if (blocks.length > 0) parts.push('', '## Cone files', ...blocks);
    if (omittedFiles.length > 0) parts.push('', `Cone files not shown (read them yourself if needed): ${omittedFiles.join(', ')}`);
    return [...parts, ...foot].join('\n');
  };
  let dynamicTask = assemble();
  // Safety net for the estimate above: shed whole snippets, never the claim, probes or self-check.
  while (blocks.length > 0 && estimateTokens(stablePrefix) + estimateTokens(dynamicTask) > tokenBudget) {
    blocks = blocks.slice(0, -1);
    omittedFiles = [...omittedFiles, included.at(-1).path].sort(byCodeUnit);
    included = included.slice(0, -1);
    dynamicTask = assemble();
  }

  return {
    prefixHash,
    stablePrefix,
    dynamicTask,
    visibleProbes,
    totalEstimatedTokens: estimateTokens(stablePrefix) + estimateTokens(dynamicTask),
    role: roleName,
    coneFiles: included,
    omittedFiles,
    failureWitness: witness,
  };
}
