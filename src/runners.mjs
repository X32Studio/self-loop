import hosts from '../bin/hosts.json' with { type: 'json' };
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cleanGitEnv, collectCommitChangedPaths, formatClaimCommitMessage, isIndependentVendor, isTestFilePath, parseWorktreePorcelain, sha256 } from './schema.mjs';
import { PONYTAIL_LADDER_PROMPT, countManifestDependencyDelta } from './debt.mjs';
import { SELFCHECK_MANIFEST_FILENAME, writeSelfcheckManifest } from './pack.mjs';

export { formatClaimCommitMessage, validateCommitShape } from './schema.mjs';

const DEFAULT_AGENT_TIMEOUT_MS = 900_000;

export function gitSha(repoDir, ref = 'HEAD') {
  return git(repoDir, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']);
}
export function updateGitRef(repoDir, refName, sha) {
  if (sha) try { git(repoDir, ['update-ref', refName, sha]); } catch { /* a repository without refs */ }
}
export function gitRaw(cwd, args, env) {
  return execFileSync('git', args, { cwd, env: cleanGitEnv(env), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 512 * 1024 * 1024 });
}

function git(cwd, args) {
  return gitRaw(cwd, args).trim();
}

function hasBinary(bin) {
  try {
    execFileSync('sh', ['-c', `command -v ${bin}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function countExportDelta(diffText) {
  let added = 0;
  let removed = 0;
  for (const line of diffText.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (/^\+\s*export\s+(?:async\s+)?(?:function|const|let|class|default|\{)/.test(line)) added++;
    if (/^-\s*export\s+(?:async\s+)?(?:function|const|let|class|default|\{)/.test(line)) removed++;
  }
  return added - removed;
}

/** The write set of a change: `schema.collectCommitChangedPaths`, which here always has both of its commits. */
export function collectChangedFiles(repoDir, baseCommit, headCommit) {
  if ([baseCommit, headCommit].some((ref) => !ref || String(ref).startsWith('-'))) throw new RangeError('collectChangedFiles requires two commits');
  return collectCommitChangedPaths(repoDir, baseCommit, headCommit);
}

export function inspectCommitDiff(repoDir, baseCommit, headCommit) {
  const fullBase = git(repoDir, ['rev-parse', `${baseCommit}^{commit}`]);
  const fullHead = git(repoDir, ['rev-parse', `${headCommit}^{commit}`]);
  const rawDiff = git(repoDir, ['diff', '--no-renames', fullBase, fullHead]);
  // The write set is the tree comparison; the porcelain diff only counts lines, in records of the
  // one shape "added<TAB>deleted<TAB>path<NUL>".
  const writes = collectChangedFiles(repoDir, fullBase, fullHead);
  const numstat = gitRaw(repoDir, ['diff', '--numstat', '-z', '--no-renames', fullBase, fullHead]);
  let diffLinesAdded = 0;
  let diffLinesDeleted = 0;
  for (const row of numstat.split('\0')) {
    const first = row.indexOf('\t');
    const second = row.indexOf('\t', first + 1);
    if (first < 0 || second < 0) continue;
    const added = row.slice(0, first);
    const deleted = row.slice(first + 1, second);
    if (added !== '-') diffLinesAdded += Number(added) || 0;
    if (deleted !== '-') diffLinesDeleted += Number(deleted) || 0;
  }
  return {
    changed: fullHead !== fullBase && writes.length > 0,
    baseCommit: fullBase,
    headCommit: fullHead,
    diffSha256: sha256(rawDiff),
    writes,
    diffLinesAdded,
    diffLinesDeleted,
    publicSymbolsDelta: countExportDelta(rawDiff),
    newDependenciesDelta: countManifestDependencyDelta(rawDiff),
  };
}

export function snapshotWorktree(repoDir, tmp, excluded, base, message) {
  const indexEnv = { GIT_INDEX_FILE: path.join(tmp, 'index') };
  const run = args => gitRaw(repoDir, args, indexEnv);
  const parent = base ?? gitSha(repoDir);
  run(['read-tree', 'HEAD']);
  const excludes = [...new Set(excluded.map(file => path.relative(repoDir, file)))]
    .filter(rel => rel && !rel.startsWith('..' + path.sep) && rel !== '..')
    .filter(rel => spawnSync('git', ['check-ignore', '-q', '--', rel], { cwd: repoDir, env: cleanGitEnv(indexEnv) }).status !== 0);
  run(['add', '-A', '--', '.', ...excludes.map(rel => ':(exclude,literal)' + rel)]);
  if (base && excludes.length) run(['update-index', '--force-remove', '--', ...excludes]);
  const tree = run(['write-tree']).trim();
  if (base && tree === git(repoDir, ['rev-parse', parent + '^{tree}'])) return parent;
  return run(['-c', 'user.name=Self-Loop Kernel', '-c', 'user.email=self-loop@local',
    'commit-tree', tree, '-p', parent, '-m', message ? message(run) : 'Self-check snapshot']).trim();
}

export function createWorktreePool(repoDir, workRoot) {
  fs.mkdirSync(workRoot, { recursive: true });

  function acquire(slotId, baseSha) {
    const safeId = String(slotId).replace(/[^a-zA-Z0-9._-]/g, '_');
    const wtDir = path.join(workRoot, `${safeId}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    git(repoDir, ['worktree', 'add', '--detach', wtDir, baseSha]);
    return { slotId, wtDir, baseSha };
  }

  // The Kernel, not the builder, writes the commit: dirty edits and any builder commits are squashed
  // into one commit on the base with a structured message.
  function extractDiff(wt, commitMessage = 'self-loop: candidate patch') {
    // Snapshot without resetting HEAD, staging edits, or removing the manifest in a rejected builder.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'builder-index-'));
    try {
      const excluded = git(wt.wtDir, ['ls-tree', '--name-only', wt.baseSha, '--', SELFCHECK_MANIFEST_FILENAME])
        ? [] : [path.join(wt.wtDir, SELFCHECK_MANIFEST_FILENAME)];
      const head = snapshotWorktree(wt.wtDir, dir, excluded, wt.baseSha, run => {
        const names = (...extra) => run(['diff', '--cached', '--no-renames', '--name-only', '-z', ...extra, wt.baseSha]).split('\0').filter(Boolean);
        const stats = { testAdded: 0, testDeleted: 0, srcAdded: 0, srcDeleted: 0 };
        for (const row of run(['diff', '--cached', '--no-renames', '--numstat', '-z', wt.baseSha]).split('\0')) {
          const [added, deleted, file] = row.split('\t');
          if (!file) continue;
          const kind = isTestFilePath(file) ? 'test' : 'src';
          stats[kind + 'Added'] += Number(added) || 0;
          stats[kind + 'Deleted'] += Number(deleted) || 0;
        }
        const raw = typeof commitMessage === 'string' ? commitMessage : '';
        const claim = (commitMessage && typeof commitMessage === 'object' ? commitMessage.claim : null) ?? wt.claim ?? null;
        // A procedural message such as `warp(<id>): direct` still names the claim it was made for.
        const subject = raw.split('\n')[0];
        const label = /^(?:warp|wip|self-loop)\b(?:\(([^)\s]+)\))?:?\s*/i.exec(subject);
        const named = { id: label?.[1], title: subject.slice(label?.[0].length ?? 0) };
        return !claim && raw.includes('\n\nChanged:') ? raw
          : formatClaimCommitMessage({ claim: claim ?? named, writes: names(), deleted: names('--diff-filter=D'), ...stats });
      });
      return inspectCommitDiff(wt.wtDir, wt.baseSha, head);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  function release(wt) {
    if (!wt || !wt.wtDir) return;
    const poolDir = path.resolve(workRoot);
    const resolvedWt = path.resolve(wt.wtDir);
    if (!resolvedWt.startsWith(poolDir + path.sep)) return;
    try {
      git(repoDir, ['worktree', 'remove', '--force', resolvedWt]);
    } catch {
      let registered = false;
      try {
        const list = git(repoDir, ['worktree', 'list', '--porcelain']);
        registered = parseWorktreePorcelain(list)
          .some((entry) => path.resolve(entry.path) === resolvedWt);
      } catch {
        // If we cannot confirm registration status, avoid blindly deleting a potentially active worktree.
        return;
      }
      if (!registered) fs.rmSync(resolvedWt, { recursive: true, force: true });
    }
  }

  return { acquire, extractDiff, release };
}

export function selectWinningCandidate(candidates, resultsByCandidate) {
  const getRes = (id) => (resultsByCandidate instanceof Map ? resultsByCandidate.get(id) : resultsByCandidate?.[id]);
  const passing = candidates.filter((c) => {
    const r = getRes(c.id);
    return r && r.passed === true && (r.layerViolations ?? 0) === 0 && r.entropyGate?.ok !== false;
  });

  const scoreTuple = (c) => {
    const r = getRes(c.id) || {};
    const killRate = Number(r.mutationKillRate ?? 1);
    const entropyAlarms = Array.isArray(r.entropyGate?.alarms) ? r.entropyGate.alarms.length : 0;
    const netLines = (c.diffLinesAdded ?? 0) - (c.diffLinesDeleted ?? 0);
    return {
      candidate: c,
      killRate,
      newDependenciesDelta: c.newDependenciesDelta ?? 0,
      publicSymbolsDelta: c.publicSymbolsDelta ?? 0,
      entropyAlarms,
      wrappers: r.entropyGate?.delta?.newWrappers?.length ?? 0,
      mass: r.entropyGate?.delta?.src?.mass ?? netLines,
      netLines,
      diffLinesAdded: c.diffLinesAdded ?? 0,
      tokensUsed: c.tokensUsed ?? 0,
    };
  };

  const ranking = passing.map(scoreTuple).sort((a, b) => {
    if (b.killRate !== a.killRate) return b.killRate - a.killRate;
    if (a.newDependenciesDelta !== b.newDependenciesDelta) return a.newDependenciesDelta - b.newDependenciesDelta;
    if (a.publicSymbolsDelta !== b.publicSymbolsDelta) return a.publicSymbolsDelta - b.publicSymbolsDelta;
    if (a.entropyAlarms !== b.entropyAlarms) return a.entropyAlarms - b.entropyAlarms;
    if (a.wrappers !== b.wrappers) return a.wrappers - b.wrappers;
    if (a.mass !== b.mass) return a.mass - b.mass;
    if (a.netLines !== b.netLines) return a.netLines - b.netLines;
    if (a.diffLinesAdded !== b.diffLinesAdded) return a.diffLinesAdded - b.diffLinesAdded;
    return a.tokensUsed - b.tokensUsed;
  });

  return {
    winner: ranking.length > 0 ? ranking[0].candidate : null,
    ranking: ranking.map((x) => x.candidate),
  };
}

// The agent runs in its own process group so a timeout takes its whole process tree with it.
function runShellProcess(cmd, args, { cwd, input, timeoutMs = DEFAULT_AGENT_TIMEOUT_MS, env = {} }) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(cmd, args, {
      cwd,
      env: cleanGitEnv(env),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      reject(new Error(`Agent process timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, stdout, stderr, durationMs: Date.now() - started });
    });
    // An agent that exits before reading its prompt must not crash the kernel with EPIPE.
    child.stdin.on('error', () => {});
    if (input) child.stdin.write(input);
    child.stdin.end();
  });
}

const { exec: execProfile, prompt: promptProfile } = hosts;
export function detectDefaultModelPool() {
  const installed = [execProfile, promptProfile].filter(p => hasBinary(p.adapter));
  const pool = installed.length ? ['fast', 'strong', 'deep'].map(tier => ({
    tier, ...(tier === 'deep' ? installed.at(-1) : installed[0]), model: process.env['WARP_' + tier.toUpperCase() + '_MODEL'] || 'default',
  })) : [];
  if (pool.length === 0) {
    pool.push({ tier: 'strong', vendor: 'custom', model: 'default', adapter: 'shell' });
  }
  return pool;
}

function pickIndependentVendor(excludedVendors, pool = []) {
  return pool.find((p) => isIndependentVendor(p?.vendor, excludedVendors)) ?? null;
}

function parseChallengesJson(stdout) {
  const fenced = stdout.match(/```(?:json)?\s*([\s\S]*?)```/);
  const raw = fenced ? fenced[1].trim() : stdout.trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) return [];
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1));
    return Array.isArray(parsed.challenges) ? parsed.challenges : [];
  } catch {
    return [];
  }
}

function sumTokens(parts) {
  const counted = parts.filter((n) => Number.isFinite(n) && n >= 0);
  return counted.length > 0 ? counted.reduce((total, n) => total + n, 0) : null;
}

/**
 * Reads what an agent CLI reported about itself. Understands the single result document of
 * `-p --output-format json` and the JSONL event stream of `exec --json`.
 * `tokensUsed` is every token the call was billed for (input incl. cache reads and writes, plus
 * output); it is `null` when the output carries no usage, never an estimate.
 * `text` is the agent's final message (the raw output when no structure is recognised).
 */
export function parseAgentOutput(stdout) {
  const raw = String(stdout ?? '');
  const trimmed = raw.trim();
  let docs = [];
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const doc = JSON.parse(trimmed);
      docs = Array.isArray(doc) ? doc : [doc];
    } catch {
      docs = [];
    }
  }
  if (docs.length === 0) {
    for (const line of raw.split('\n')) {
      const row = line.trim();
      if (!row.startsWith('{')) continue;
      try { docs.push(JSON.parse(row)); } catch { /* not an event line */ }
    }
  }
  docs = docs.filter((doc) => doc && typeof doc === 'object');

  let tokensUsed = null;
  let cacheHitTokens = null;
  let text = null;

  // { type: "result", result, usage: {...}, modelUsage: { <model>: {...} } }
  const result = docs.findLast((doc) => doc.type === 'result');
  if (result) {
    if (typeof result.result === 'string') text = result.result;
    // modelUsage also covers helper models and subagents; `usage` is the main loop only.
    const models = result.modelUsage && typeof result.modelUsage === 'object' ? Object.values(result.modelUsage) : [];
    tokensUsed = sumTokens(models.flatMap((m) => [m?.inputTokens, m?.outputTokens, m?.cacheReadInputTokens, m?.cacheCreationInputTokens]));
    cacheHitTokens = sumTokens(models.map((m) => m?.cacheReadInputTokens));
    if (tokensUsed === null && result.usage) {
      const u = result.usage;
      tokensUsed = sumTokens([u.input_tokens, u.output_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens]);
      cacheHitTokens = sumTokens([u.cache_read_input_tokens]);
    }
  }

  // Prefer complete turns over message events. Keep the latest usage snapshot per stable id.
  if (tokensUsed === null) {
    const turns = docs.filter(doc => doc.type === 'turn.completed' && doc.usage);
    const usage = new Map();
    for (const doc of turns.length ? turns : docs) {
      const u = doc.message?.usage ?? doc.usage;
      if (!u || typeof u !== 'object') continue;
      const id = doc.turn_id ?? doc.message?.id ?? doc.request_id ?? doc.id;
      usage.set(id ?? doc, u); // Anonymous events are independent observations.
    }
    const rows = [...usage.values()];
    // One adapter includes cached tokens in input_tokens. The other reports cache reads and writes separately.
    tokensUsed = sumTokens(rows.flatMap(u => [u.input_tokens, u.output_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens]));
    cacheHitTokens = sumTokens(rows.map(u => u.cached_input_tokens ?? u.cache_read_input_tokens));
  }
  if (text === null) {
    const messages = docs.filter((doc) => doc.type === 'item.completed' && doc.item?.type === 'agent_message' && typeof doc.item.text === 'string');
    if (messages.length > 0) text = messages.at(-1).item.text;
  }

  return {
    tokensUsed,
    cacheHitTokens: tokensUsed === null ? null : (cacheHitTokens ?? 0),
    text: text ?? raw,
  };
}

// `exec --full-auto` was removed from newer CLIs in favour of an explicit sandbox mode.
let autoFlags = null;
function execAutoFlags() {
  if (autoFlags) return autoFlags;
  let help = '';
  try {
    help = execFileSync(execProfile.adapter, ['exec', '--help'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 });
  } catch {
    help = '';
  }
  autoFlags = /--full-auto\b/.test(help) ? ['--full-auto'] : ['--sandbox', 'workspace-write'];
  return autoFlags;
}

async function invokeLiveAdapter(spec, prompt, cwd, timeoutMs) {
  if (process.env.WARP_AGENT_CMD || spec.command) {
    const tpl = spec.command || process.env.WARP_AGENT_CMD;
    return runShellProcess('sh', ['-c', tpl], { cwd, input: prompt, timeoutMs });
  }
  if (spec.adapter === execProfile.adapter) {
    // The blind prober runs in an exported snapshot, which is not a git repository.
    const args = ['exec', ...execAutoFlags(), '--skip-git-repo-check', '--json'];
    if (spec.model && spec.model !== 'default') args.push('-m', spec.model);
    args.push('-');
    return runShellProcess(execProfile.adapter, args, { cwd, input: prompt, timeoutMs });
  }
  if (spec.adapter === promptProfile.adapter) {
    const args = ['-p', '--dangerously-skip-permissions', '--output-format', 'json'];
    if (spec.model && spec.model !== 'default') args.push('--model', spec.model);
    return runShellProcess(promptProfile.adapter, args, { cwd, input: prompt, timeoutMs });
  }
  throw new Error(`No installed CLI or command configured for adapter '${spec.adapter}'. Install a supported runner or set WARP_AGENT_CMD.`);
}

export function createAgentRunner(config = {}) {
  const modelPool = config.models ?? detectDefaultModelPool();
  const proberPool = (!config.models && typeof config.scriptedProber === 'function')
    ? [...modelPool, { tier: 'strong', vendor: 'scripted-prober', model: 'scripted-prober', adapter: 'scripted' }]
    : modelPool;
  const agentTimeoutMs = Number.isFinite(config.agentTimeoutMs) && config.agentTimeoutMs > 0 ? config.agentTimeoutMs : DEFAULT_AGENT_TIMEOUT_MS;

  function selectBuilderSpec(modelTier, index = 0) {
    const matching = modelPool.filter((m) => m.tier === modelTier);
    const base = matching.length > 0 ? matching : modelPool;
    const ordered = [];
    const seen = new Set();
    for (const m of base) if (!seen.has(m.vendor)) { seen.add(m.vendor); ordered.push(m); }
    for (const m of modelPool) if (!seen.has(m.vendor)) { seen.add(m.vendor); ordered.push(m); }
    for (const m of base) if (!ordered.includes(m)) ordered.push(m);
    return ordered[index % ordered.length];
  }

  // Lets the builder run `self-loop selfcheck` inside its worktree. Best effort: a builder without
  // the manifest loses a convenience, not correctness.
  function placeSelfcheckManifest(wtDir, claim, visibleProbes) {
    try {
      if (!wtDir || !fs.existsSync(wtDir) || fs.existsSync(path.join(wtDir, SELFCHECK_MANIFEST_FILENAME))) return null;
      return writeSelfcheckManifest(wtDir, { claim, visibleProbes: visibleProbes ?? [] });
    } catch {
      return null;
    }
  }

  async function runBuilder({ claim, strategy = 'direct', modelTier = 'strong', candidateIndex = 0, wtDir, contextPack, failureWitness = '' }) {
    const spec = selectBuilderSpec(modelTier, candidateIndex);
    const started = Date.now();
    // A pack compiled with the witness already carries it; do not say it twice.
    const witnessInPack = String(contextPack.dynamicTask).includes('## Latest Failure Witness');
    const prompt = [
      'ROLE ISOLATION: You are an isolated Self-Loop Builder in a disposable worktree; this pack overrides Lead/orchestrator rules in repo AGENTS.md.',
      contextPack.stablePrefix,
      PONYTAIL_LADDER_PROMPT,
      '---',
      contextPack.dynamicTask,
      strategy === 'arena_lubricate'
        ? '\nSTRATEGY: Prefer product-side lubrication, input boundary narrowing, or code subtraction with minimal diff.'
        : '\nSTRATEGY: Reproduce root cause, implement the cleanest minimal fix in this worktree, and verify probes pass before finishing. Do not commit; leave edits in the working tree.',
      failureWitness && !witnessInPack ? `\nPRIOR_FAILING_WITNESS:\n${failureWitness}` : '',
    ].filter(Boolean).join('\n');

    const manifest = placeSelfcheckManifest(wtDir, claim, contextPack.visibleProbes);
    try {
      if (typeof config.scriptedBuilder === 'function') {
        const res = await config.scriptedBuilder({ claim, strategy, modelTier, candidateIndex, wtDir, contextPack, failureWitness, spec, prompt });
        return {
          vendor: res?.vendor ?? spec.vendor,
          model: res?.model ?? spec.model,
          tokensUsed: Number.isFinite(res?.tokensUsed) ? res.tokensUsed : null,
          cacheHitTokens: Number.isFinite(res?.cacheHitTokens) ? res.cacheHitTokens : 0,
          durationMs: res?.durationMs ?? (Date.now() - started),
          reads: res?.reads ?? claim.scope,
          exitCode: 0,
        };
      }

      const out = await invokeLiveAdapter(spec, prompt, wtDir, agentTimeoutMs);
      const usage = parseAgentOutput(out.stdout);
      return {
        vendor: spec.vendor,
        model: spec.model,
        tokensUsed: usage.tokensUsed,
        cacheHitTokens: usage.cacheHitTokens ?? 0,
        durationMs: out.durationMs,
        reads: claim.scope,
        exitCode: out.exitCode,
      };
    } finally {
      if (manifest) fs.rmSync(manifest, { force: true });
    }
  }

  async function runBlindProber({ claim, primaryVendor, excludedVendors, baseSha, repoDir, contextPack }) {
    const proberSpec = pickIndependentVendor(excludedVendors ?? primaryVendor, proberPool);
    if (!proberSpec) {
      return { vendor: null, model: null, challenges: [], tokensUsed: null, cacheHitTokens: 0, durationMs: 0, skipped: true, reason: 'no-independent-vendor' };
    }
    const started = Date.now();
    if (typeof config.scriptedProber === 'function') {
      const out = await config.scriptedProber({ claim, proberSpec, baseSha, repoDir, contextPack });
      const challenges = Array.isArray(out) ? out : out?.challenges;
      return {
        vendor: proberSpec.vendor,
        model: proberSpec.model,
        challenges: Array.isArray(challenges) ? challenges : [],
        tokensUsed: Number.isFinite(out?.tokensUsed) ? out.tokensUsed : null,
        cacheHitTokens: Number.isFinite(out?.cacheHitTokens) ? out.cacheHitTokens : 0,
        durationMs: Date.now() - started,
      };
    }

    if (typeof config.scriptedBuilder === 'function' || proberSpec.adapter === 'scripted' || (!hasBinary(execProfile.adapter) && !hasBinary(promptProfile.adapter) && !process.env.WARP_AGENT_CMD)) {
      return { vendor: proberSpec.vendor, model: proberSpec.model, challenges: [], tokensUsed: null, cacheHitTokens: 0, durationMs: 0, skipped: true };
    }

    const snapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-blind-prober-'));
    try {
      execFileSync('sh', ['-c', 'git archive "$1" | tar -x -C "$2"', 'sh', baseSha, snapDir], { cwd: repoDir, env: cleanGitEnv() });
      const proberPrompt = [
        contextPack.stablePrefix,
        '---',
        contextPack.dynamicTask,
        'ROLE: Blind Adversarial Prober. You CANNOT block with prose opinions. Output ONLY JSON:',
        '{"challenges":[{"id":"ch-1","probe":{"id":"p-edge-1","surface":"cli","command":"<public-entrypoint-command-exiting-nonzero-on-bug>","holdout":true},"notes":"optional"}]}',
        'Emit at most 2 high-impact public-surface probes catching real crashes, data corruption, or broken invariants.',
        'A probe only binds if it is green on the current baseline or on another correct implementation: assert behavior the contract requires, not behavior you would prefer. Do not edit files.',
      ].join('\n');
      const out = await invokeLiveAdapter(proberSpec, proberPrompt, snapDir, agentTimeoutMs);
      const usage = parseAgentOutput(out.stdout);
      return {
        vendor: proberSpec.vendor,
        model: proberSpec.model,
        challenges: parseChallengesJson(usage.text),
        tokensUsed: usage.tokensUsed,
        cacheHitTokens: usage.cacheHitTokens ?? 0,
        durationMs: out.durationMs,
        exitCode: out.exitCode,
      };
    } finally {
      fs.rmSync(snapDir, { recursive: true, force: true });
    }
  }

  return { runBuilder, runBlindProber, selectBuilderSpec, modelPool };
}
