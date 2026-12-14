import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { sha256 } from './schema.mjs';
import { PONYTAIL_LADDER_PROMPT, countManifestDependencyDelta } from './debt.mjs';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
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

export function inspectCommitDiff(repoDir, baseCommit, headCommit) {
  const fullBase = git(repoDir, ['rev-parse', `${baseCommit}^{commit}`]);
  const fullHead = git(repoDir, ['rev-parse', `${headCommit}^{commit}`]);
  const rawDiff = git(repoDir, ['diff', fullBase, fullHead]);
  const numstat = git(repoDir, ['diff', '--numstat', fullBase, fullHead]);
  const writes = [];
  let diffLinesAdded = 0;
  let diffLinesDeleted = 0;
  for (const row of numstat.split('\n').filter(Boolean)) {
    const [a, d, file] = row.split('\t');
    if (file) writes.push(file.trim());
    if (a !== '-') diffLinesAdded += Number(a) || 0;
    if (d !== '-') diffLinesDeleted += Number(d) || 0;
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

export function createWorktreePool(repoDir, workRoot) {
  fs.mkdirSync(workRoot, { recursive: true });

  function acquire(slotId, baseSha) {
    const safeId = String(slotId).replace(/[^a-zA-Z0-9._-]/g, '_');
    const wtDir = path.join(workRoot, `${safeId}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    git(repoDir, ['worktree', 'add', '--detach', wtDir, baseSha]);
    return { slotId, wtDir, baseSha };
  }

  function extractDiff(wt, commitMessage = 'warp: candidate patch') {
    const status = git(wt.wtDir, ['status', '--porcelain']);
    if (status) {
      git(wt.wtDir, ['add', '-A']);
      execFileSync(
        'git',
        ['-c', 'user.name=Warp Kernel', '-c', 'user.email=warp@local', 'commit', '-m', commitMessage],
        { cwd: wt.wtDir, stdio: ['ignore', 'pipe', 'pipe'] }
      );
    }
    const headCommit = git(wt.wtDir, ['rev-parse', 'HEAD']);
    if (headCommit === wt.baseSha) {
      return {
        changed: false,
        baseCommit: wt.baseSha,
        headCommit: wt.baseSha,
        diffSha256: sha256('empty'),
        writes: [],
        diffLinesAdded: 0,
        diffLinesDeleted: 0,
        publicSymbolsDelta: 0,
        newDependenciesDelta: 0,
      };
    }
    return inspectCommitDiff(wt.wtDir, wt.baseSha, headCommit);
  }

  function release(wt) {
    if (!wt || !wt.wtDir) return;
    try {
      git(repoDir, ['worktree', 'remove', '--force', wt.wtDir]);
    } catch {
      fs.rmSync(wt.wtDir, { recursive: true, force: true });
    }
  }

  return { acquire, extractDiff, release };
}

export function selectWinningCandidate(candidates, resultsByCandidate) {
  const getRes = (id) => (resultsByCandidate instanceof Map ? resultsByCandidate.get(id) : resultsByCandidate?.[id]);
  const passing = candidates.filter((c) => {
    const r = getRes(c.id);
    return r && r.passed === true && (r.layerViolations ?? 0) === 0;
  });

  const scoreTuple = (c) => {
    const r = getRes(c.id) || {};
    const killRate = Number(r.mutationKillRate ?? 1);
    const netLines = (c.diffLinesAdded ?? 0) - (c.diffLinesDeleted ?? 0);
    return {
      candidate: c,
      killRate,
      newDependenciesDelta: c.newDependenciesDelta ?? 0,
      publicSymbolsDelta: c.publicSymbolsDelta ?? 0,
      netLines,
      diffLinesAdded: c.diffLinesAdded ?? 0,
      tokensUsed: c.tokensUsed ?? 0,
    };
  };

  const ranking = passing.map(scoreTuple).sort((a, b) => {
    if (b.killRate !== a.killRate) return b.killRate - a.killRate;
    if (a.newDependenciesDelta !== b.newDependenciesDelta) return a.newDependenciesDelta - b.newDependenciesDelta;
    if (a.publicSymbolsDelta !== b.publicSymbolsDelta) return a.publicSymbolsDelta - b.publicSymbolsDelta;
    if (a.netLines !== b.netLines) return a.netLines - b.netLines;
    if (a.diffLinesAdded !== b.diffLinesAdded) return a.diffLinesAdded - b.diffLinesAdded;
    return a.tokensUsed - b.tokensUsed;
  });

  return {
    winner: ranking.length > 0 ? ranking[0].candidate : null,
    ranking: ranking.map((x) => x.candidate),
  };
}

function runShellProcess(cmd, args, { cwd, input, timeoutMs = 900_000, env = {} }) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Agent process timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, stdout, stderr, durationMs: Date.now() - started });
    });
    if (input) child.stdin.write(input);
    child.stdin.end();
  });
}

export function detectDefaultModelPool() {
  const hasCodex = hasBinary('codex');
  const hasClaude = hasBinary('claude');
  const pool = [];
  if (hasCodex) {
    pool.push({ tier: 'fast', vendor: 'openai', model: process.env.WARP_FAST_MODEL || 'default', adapter: 'codex' });
    pool.push({ tier: 'strong', vendor: 'openai', model: process.env.WARP_STRONG_MODEL || 'default', adapter: 'codex' });
  }
  if (hasClaude) {
    if (!hasCodex) {
      pool.push({ tier: 'fast', vendor: 'anthropic', model: process.env.WARP_FAST_MODEL || 'default', adapter: 'claude' });
      pool.push({ tier: 'strong', vendor: 'anthropic', model: process.env.WARP_STRONG_MODEL || 'default', adapter: 'claude' });
    }
    pool.push({ tier: 'deep', vendor: 'anthropic', model: process.env.WARP_DEEP_MODEL || 'default', adapter: 'claude' });
  } else if (hasCodex) {
    pool.push({ tier: 'deep', vendor: 'openai', model: process.env.WARP_DEEP_MODEL || 'default', adapter: 'codex' });
  }
  if (pool.length === 0) {
    pool.push({ tier: 'strong', vendor: 'custom', model: 'default', adapter: 'shell' });
  }
  return pool;
}

export function pickIndependentVendor(primaryVendor, pool = []) {
  const alt = pool.find((p) => p.vendor !== primaryVendor);
  return alt ?? pool[0] ?? { vendor: 'independent', model: 'default', adapter: 'scripted' };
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

async function invokeLiveAdapter(spec, prompt, cwd) {
  if (process.env.WARP_AGENT_CMD || spec.command) {
    const tpl = spec.command || process.env.WARP_AGENT_CMD;
    return runShellProcess('sh', ['-c', tpl], { cwd, input: prompt });
  }
  if (spec.adapter === 'codex') {
    const args = ['exec', '--full-auto'];
    if (spec.model && spec.model !== 'default') args.push('-m', spec.model);
    args.push('-');
    return runShellProcess('codex', args, { cwd, input: prompt });
  }
  if (spec.adapter === 'claude') {
    const args = ['-p', '--dangerously-skip-permissions'];
    if (spec.model && spec.model !== 'default') args.push('--model', spec.model);
    return runShellProcess('claude', args, { cwd, input: prompt });
  }
  throw new Error(`No installed CLI or command configured for adapter '${spec.adapter}'. Install codex/claude or set WARP_AGENT_CMD.`);
}

export function createAgentRunner(config = {}) {
  const modelPool = config.models ?? detectDefaultModelPool();

  function selectBuilderSpec(modelTier, index = 0) {
    const matching = modelPool.filter((m) => m.tier === modelTier);
    const list = matching.length > 0 ? matching : modelPool;
    return list[index % list.length];
  }

  async function runBuilder({ claim, strategy = 'direct', modelTier = 'strong', candidateIndex = 0, wtDir, contextPack, failureWitness = '' }) {
    const spec = selectBuilderSpec(modelTier, candidateIndex);
    const started = Date.now();
    const prompt = [
      contextPack.stablePrefix,
      PONYTAIL_LADDER_PROMPT,
      '---',
      contextPack.dynamicTask,
      strategy === 'arena_lubricate'
        ? '\nSTRATEGY: Prefer product-side lubrication, input boundary narrowing, or code subtraction with minimal diff.'
        : '\nSTRATEGY: Reproduce root cause, implement the cleanest minimal fix in this worktree, and verify probes pass before finishing. Do not commit; leave edits in the working tree.',
      failureWitness ? `\nPRIOR_FAILING_WITNESS:\n${failureWitness}` : '',
    ].filter(Boolean).join('\n');

    if (typeof config.scriptedBuilder === 'function') {
      const res = await config.scriptedBuilder({ claim, strategy, modelTier, candidateIndex, wtDir, contextPack, failureWitness, spec });
      return {
        vendor: res?.vendor ?? spec.vendor,
        model: res?.model ?? spec.model,
        tokensUsed: res?.tokensUsed ?? contextPack.totalEstimatedTokens + 350,
        cacheHitTokens: res?.cacheHitTokens ?? Math.floor(contextPack.stablePrefix.length / 4),
        durationMs: res?.durationMs ?? (Date.now() - started),
        reads: res?.reads ?? claim.scope,
      };
    }

    const out = await invokeLiveAdapter(spec, prompt, wtDir);
    return {
      vendor: spec.vendor,
      model: spec.model,
      tokensUsed: contextPack.totalEstimatedTokens + Math.ceil(out.stdout.length / 4),
      cacheHitTokens: Math.floor(contextPack.stablePrefix.length / 4),
      durationMs: out.durationMs,
      reads: claim.scope,
    };
  }

  async function runBlindProber({ claim, primaryVendor, baseSha, repoDir, contextPack }) {
    const proberSpec = pickIndependentVendor(primaryVendor, modelPool);
    const started = Date.now();
    if (typeof config.scriptedProber === 'function') {
      const challenges = await config.scriptedProber({ claim, proberSpec, baseSha, repoDir, contextPack });
      return {
        vendor: proberSpec.vendor,
        model: proberSpec.model,
        challenges: Array.isArray(challenges) ? challenges : [],
        tokensUsed: Math.floor(contextPack.totalEstimatedTokens * 0.6) + 200,
        cacheHitTokens: Math.floor(contextPack.stablePrefix.length / 4),
        durationMs: Date.now() - started,
      };
    }

    if (typeof config.scriptedBuilder === 'function' || proberSpec.adapter === 'scripted' || (!hasBinary('codex') && !hasBinary('claude') && !process.env.WARP_AGENT_CMD)) {
      return { vendor: proberSpec.vendor, model: proberSpec.model, challenges: [], tokensUsed: 0, cacheHitTokens: 0, durationMs: 0 };
    }

    const snapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-blind-prober-'));
    try {
      execFileSync('sh', ['-c', `git archive ${baseSha} | tar -x -C "${snapDir}"`], { cwd: repoDir });
      const proberPrompt = [
        contextPack.stablePrefix,
        '---',
        contextPack.dynamicTask,
        'ROLE: Blind Adversarial Prober. You CANNOT block with prose opinions. Output ONLY JSON:',
        '{"challenges":[{"id":"ch-1","probe":{"id":"p-edge-1","surface":"cli","command":"<public-entrypoint-command-exiting-nonzero-on-bug>","holdout":true},"notes":"optional"}]}',
        'Emit at most 2 high-impact public-surface probes catching real crashes, data corruption, or broken invariants. Do not edit files.',
      ].join('\n');
      const out = await invokeLiveAdapter(proberSpec, proberPrompt, snapDir);
      return {
        vendor: proberSpec.vendor,
        model: proberSpec.model,
        challenges: parseChallengesJson(out.stdout),
        tokensUsed: contextPack.totalEstimatedTokens + Math.ceil(out.stdout.length / 4),
        cacheHitTokens: Math.floor(contextPack.stablePrefix.length / 4),
        durationMs: out.durationMs,
      };
    } finally {
      fs.rmSync(snapDir, { recursive: true, force: true });
    }
  }

  return { runBuilder, runBlindProber, selectBuilderSpec, modelPool };
}
