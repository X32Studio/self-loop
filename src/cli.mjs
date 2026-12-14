#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { openStore } from './store.mjs';
import { createWorktreePool, createAgentRunner, detectDefaultModelPool, inspectCommitDiff } from './runners.mjs';
import { runUntilIdle } from './scheduler.mjs';
import { harvestShortcuts } from './debt.mjs';
import * as probeMod from './probe.mjs';
import * as clusterMod from './cluster.mjs';
import * as trainMod from './train.mjs';
import * as packMod from './pack.mjs';
import * as intentMod from './intent.mjs';
import * as graphMod from './graph.mjs';

const hooks = {
  ...probeMod,
  ...clusterMod,
  ...trainMod,
  ...packMod,
  ...intentMod,
  ...graphMod,
};

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function ensureGitExclude(repoDir) {
  try {
    const gitCommon = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const excludeFile = path.resolve(repoDir, gitCommon, 'info', 'exclude');
    fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
    const cur = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
    if (!cur.split('\n').some((l) => l.trim() === '.warp' || l.trim() === '.warp/')) {
      fs.appendFileSync(excludeFile, (cur.endsWith('\n') || !cur ? '' : '\n') + '.warp/\n', 'utf8');
    }
  } catch {
    // Non-git directory; ignore
  }
}

function gitSha(repoDir, ref = 'HEAD') {
  return execFileSync('git', ['rev-parse', `${ref}^{commit}`], { cwd: repoDir, encoding: 'utf8' }).trim();
}

function updateGitRef(repoDir, refName, sha) {
  if (!sha) return;
  try {
    execFileSync('git', ['update-ref', refName, sha], { cwd: repoDir, stdio: 'ignore' });
  } catch {
    // Ignore if repo has no git refs
  }
}

function promoteBranchToSha(repoDir, targetBranch, sha) {
  const currentBranch = execFileSync('git', ['branch', '--show-current'], { cwd: repoDir, encoding: 'utf8' }).trim();
  if (currentBranch === targetBranch) {
    const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' }).trim();
    if (dirty) throw new Error(`Cannot update checked-out branch '${targetBranch}' with uncommitted working tree changes`);
    execFileSync('git', ['reset', '--hard', sha], { cwd: repoDir, stdio: 'ignore' });
  } else {
    execFileSync('git', ['branch', '-f', targetBranch, sha], { cwd: repoDir, stdio: 'ignore' });
  }
}

function loadConfig(stateDir) {
  const cfgPath = path.join(stateDir, 'config.json');
  if (fs.existsSync(cfgPath)) {
    try {
      return JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    } catch {
      return {};
    }
  }
  return {};
}

export async function runCli(argv = process.argv.slice(2)) {
  const { positional, flags } = parseArgs(argv);
  const cmd = positional[0] ?? 'status';
  const sub = positional[1];

  if (cmd === 'help' || flags.help) {
    console.log([
      'Self-Loop v3 (Warp Kernel) — Deterministic Oracle & Incremental Behavioral Claim Engine',
      'Commands (`self-loop` or `warp`):',
      '  self-loop init [--repo <dir>]                                          Initialize .warp store & auto-detect agent CLIs',
      '  self-loop fix --id <id> --title "<t>" --probe "<cmd>" [--scope <f,..>] Register bug/feature claim + probe in one step',
      '  self-loop matrix [--base <sha>] [--json]                               Run Failure Matrix: moot fixed bugs & cluster root causes',
      '  self-loop pack --claim <id> [--role builder|prober] [--json]           Compile prompt-cacheable context pack (hides holdouts)',
      '  self-loop verify --claim <id> [--commit <sha>] [--json]                Clean-checkout Kernel observation + holdout check',
      '  self-loop challenge --claim <id> --commit <sha> [--cmd "<cmd>"]        Zero-veto adversarial challenge adjudication',
      '  self-loop admit --claim <id> --commit <sha> [--base <sha>] [--json]    Admit candidate via OCC + sweep collateral sibling fixes',
      '  self-loop promote [--verify-cmd "<cmd>"] [--target <branch>] [--json]  Advance Verified Head (with ddmin isolation) & update branch',
      '  self-loop run [--max-ticks <n>] [--concurrency <k>] [--target <br>]    Autonomous incremental execution loop',
      '  self-loop intent [add|show] / check / debt / status',
    ].join('\n'));
    return 0;
  }

  const repoDir = path.resolve(flags.repo ?? process.cwd());
  const stateDir = path.resolve(flags.state ?? path.join(repoDir, '.warp'));
  ensureGitExclude(repoDir);
  const store = openStore(stateDir);
  const cfg = loadConfig(stateDir);

  try {
    if (cmd === 'init') {
      const cfgPath = path.join(stateDir, 'config.json');
      const models = cfg.models ?? detectDefaultModelPool();
      const written = { models, maxConcurrency: Number(flags.concurrency ?? cfg.maxConcurrency ?? 6) };
      fs.writeFileSync(cfgPath, JSON.stringify(written, null, 2) + '\n', 'utf8');
      try {
        const head = gitSha(repoDir, 'HEAD');
        const front = store.getFrontier();
        if (!front.verifiedHead) store.setVerifiedHead(head, null);
        if (!front.candidateHead) store.setCandidateHead(head, null);
      } catch {}
      const snap = store.statusSnapshot();
      const out = { ok: true, repoDir, stateDir, models: written.models, frontier: snap.frontier };
      console.log(flags.json ? JSON.stringify(out, null, 2) : `Initialized Warp v3 at ${stateDir} (models: ${models.map((m) => `${m.tier}=${m.adapter}:${m.model}`).join(', ')})`);
      return 0;
    }

    if (cmd === 'intent') {
      if (sub === 'add') {
        const d = intentMod.ingestOwnerDirective(store, {
          id: flags.id ?? `D-${Date.now()}`,
          wordId: flags.word ?? 'W-owner',
          rawText: flags.text,
          kind: flags.kind ?? 'goal',
          scope: flags.scope ? String(flags.scope).split(',') : ['*'],
        });
        const nsPath = path.join(stateDir, 'NORTH_STAR.md');
        fs.writeFileSync(nsPath, intentMod.renderNorthStar(store.listDecisions({ status: 'live' })), 'utf8');
        console.log(flags.json ? JSON.stringify(d, null, 2) : `Recorded Decision ${d.id}`);
        return 0;
      }
      console.log(intentMod.renderNorthStar(store.listDecisions()));
      return 0;
    }

    if (cmd === 'probe' && sub === 'add') {
      const p = store.putProbe({
        id: flags.id,
        surface: flags.surface ?? 'cli',
        command: flags.cmd,
        reads: flags.reads ? String(flags.reads).split(',') : [],
        holdout: Boolean(flags.holdout),
      });
      console.log(flags.json ? JSON.stringify(p, null, 2) : `Registered Probe ${p.id}`);
      return 0;
    }

    if (cmd === 'claim' && sub === 'add') {
      const c = store.putClaim({
        id: flags.id,
        title: flags.title ?? flags.id,
        requiredProbeIds: flags.probes ? String(flags.probes).split(',') : [],
        scope: flags.scope ? String(flags.scope).split(',') : [],
        risk: flags.risk ? Number(flags.risk) : 0.2,
      });
      console.log(flags.json ? JSON.stringify(c, null, 2) : `Registered Claim ${c.id}`);
      return 0;
    }

    if (cmd === 'fix') {
      const claimId = String(flags.id);
      const scope = flags.scope ? String(flags.scope).split(',') : [];
      const reads = flags.reads ? String(flags.reads).split(',') : scope;
      const probeId = flags['probe-id'] ?? `P-${claimId}`;
      const requiredProbeIds = [probeId];
      store.putProbe({
        id: probeId,
        surface: flags.surface ?? 'cli',
        command: flags.probe,
        reads,
        holdout: false,
      });
      if (flags['holdout-probe']) {
        const hId = `${probeId}-holdout`;
        store.putProbe({
          id: hId,
          surface: flags.surface ?? 'cli',
          command: flags['holdout-probe'],
          reads,
          holdout: true,
        });
        requiredProbeIds.push(hId);
      }
      const c = store.putClaim({
        id: claimId,
        title: flags.title ?? claimId,
        requiredProbeIds,
        scope,
        risk: flags.risk ? Number(flags.risk) : 0.2,
      });
      console.log(flags.json ? JSON.stringify({ claim: c, requiredProbeIds }, null, 2) : `Registered Claim ${c.id} with probe(s) ${requiredProbeIds.join(', ')}`);
      return 0;
    }

    if (cmd === 'matrix') {
      const baseSha = flags.base ? gitSha(repoDir, flags.base) : (store.getFrontier().candidateHead ?? gitSha(repoDir, 'HEAD'));
      const open = store.listClaims().filter((c) => ['OPEN', 'ARMED'].includes(c.state));
      const res = await clusterMod.buildFailureMatrix({
        store,
        repoDir,
        baseSha,
        claims: open,
        evaluateProbeFn: probeMod.evaluateProbe,
      });
      for (const c of open) {
        const cur = store.getClaim(c.id);
        if (cur && cur.state === 'OPEN') store.transitionClaim(c.id, 'ARMED');
      }
      console.log(
        flags.json
          ? JSON.stringify(res, null, 2)
          : `Failure Matrix @ ${baseSha.slice(0, 10)}: ${res.alreadySatisfiedClaimIds.length} MOOT (already green), ${res.clusters.length} root-cause cluster(s) from ${open.length} ticket(s)`
      );
      return 0;
    }

    if (cmd === 'pack') {
      const claim = store.getClaim(flags.claim);
      if (!claim) throw new Error(`Unknown claim: ${flags.claim}`);
      const pack = packMod.compileContextPack({
        store,
        repoDir,
        claim,
        role: flags.role ?? 'builder',
        tokenBudget: flags.budget ? Number(flags.budget) : 3000,
      });
      console.log(flags.json ? JSON.stringify(pack, null, 2) : `${pack.stablePrefix}\n---\n${pack.dynamicTask}`);
      return 0;
    }

    if (cmd === 'verify') {
      const claim = store.getClaim(flags.claim);
      if (!claim) throw new Error(`Unknown claim: ${flags.claim}`);
      const commitSha = gitSha(repoDir, flags.commit ?? 'HEAD');
      const res = await probeMod.evaluateClaimProbes({
        store,
        repoDir,
        commitSha,
        claim,
        includeHoldout: flags['no-holdout'] ? false : true,
      });
      console.log(flags.json ? JSON.stringify(res, null, 2) : `VERIFY ${claim.id} @ ${commitSha.slice(0, 10)}: ${res.passed ? 'GREEN' : res.overfitDetected ? 'REJECTED (OVERFIT ON HOLDOUT)' : 'RED'}`);
      return res.passed ? 0 : 1;
    }

    if (cmd === 'challenge') {
      const candidateSha = gitSha(repoDir, flags.commit ?? 'HEAD');
      const baseSha = flags.base ? gitSha(repoDir, flags.base) : (store.getFrontier().verifiedHead ?? candidateSha);
      const challenge = {
        id: flags.id ?? `chal-${Date.now()}`,
        claimId: flags.claim,
        proberVendor: flags.vendor ?? 'independent',
        proberModel: flags.model ?? 'prober',
        notes: flags.notes ?? '',
        probe: flags.cmd
          ? {
              id: flags['probe-id'] ?? `P-chal-${Date.now()}`,
              surface: flags.surface ?? 'cli',
              command: flags.cmd,
              holdout: Boolean(flags.holdout),
            }
          : null,
      };
      const adj = await probeMod.adjudicateChallenge({ store, repoDir, candidateSha, baseSha, challenge });
      console.log(flags.json ? JSON.stringify(adj, null, 2) : `CHALLENGE DISPOSITION: ${adj.disposition} (${adj.reason})`);
      return 0;
    }

    if (cmd === 'admit') {
      let claim = store.getClaim(flags.claim);
      if (!claim) throw new Error(`Unknown claim: ${flags.claim}`);
      const front = store.getFrontier();
      const headSha = gitSha(repoDir, flags.commit);
      const baseSha = flags.base ? gitSha(repoDir, flags.base) : gitSha(repoDir, `${headSha}^1`);
      if (!front.verifiedHead) store.setVerifiedHead(baseSha, null);
      if (!front.candidateHead) store.setCandidateHead(baseSha, null);

      if (claim.state === 'OPEN') claim = store.transitionClaim(claim.id, 'ARMED');
      if (claim.state === 'ARMED') claim = store.transitionClaim(claim.id, 'RACING');

      const ev = await probeMod.evaluateClaimProbes({ store, repoDir, commitSha: headSha, claim, includeHoldout: true });
      if (!ev.passed) {
        const nextState = claim.repairBudgetRemaining > 0 ? 'REPAIR' : 'QUARANTINE';
        const updated = store.transitionClaim(claim.id, nextState);
        const out = { admitted: false, state: updated.state, overfitDetected: ev.overfitDetected, repairBudgetRemaining: updated.repairBudgetRemaining };
        console.log(flags.json ? JSON.stringify(out, null, 2) : `ADMIT REFUSED (${updated.state}): probes failed on ${headSha.slice(0, 10)}`);
        return 1;
      }

      const diff = inspectCommitDiff(repoDir, baseSha, headSha);
      const change = store.putChange({
        id: flags['change-id'] ?? `chg-${claim.id}-${Date.now()}`,
        claimId: claim.id,
        strategy: flags.strategy ?? 'direct',
        baseCommit: diff.baseCommit,
        headCommit: diff.headCommit,
        diffSha256: diff.diffSha256,
        diffLinesAdded: diff.diffLinesAdded,
        diffLinesDeleted: diff.diffLinesDeleted,
        publicSymbolsDelta: diff.publicSymbolsDelta,
        reads: flags.reads ? String(flags.reads).split(',') : (claim.scope.length ? claim.scope : diff.writes),
        writes: diff.writes,
        vendor: flags.vendor ?? 'subagent',
        model: flags.model ?? 'default',
        tokensUsed: flags.tokens ? Number(flags.tokens) : 0,
      });
      if (flags.tokens) {
        store.recordTokenUsage({
          claimId: claim.id,
          role: 'builder',
          vendor: change.vendor,
          model: change.model,
          tokens: Number(flags.tokens),
          cacheHitTokens: flags['cache-tokens'] ? Number(flags['cache-tokens']) : 0,
        });
      }

      const provenChanges = store
        .listClaims()
        .filter((c) => c.id !== claim.id && (c.state === 'PROVEN' || c.state === 'LANDED'))
        .flatMap((c) => store.listChangesForClaim(c.id).slice(-1));

      const adm = await trainMod.admitToCandidateTrain({
        store,
        repoDir,
        change,
        trunkChanges: provenChanges,
        verifyRebasedFn: async ({ commitSha }) => {
          const re = await probeMod.evaluateClaimProbes({ store, repoDir, commitSha, claim, includeHoldout: true });
          return re.passed;
        },
      });
      if (!adm.admitted) {
        const nextState = claim.repairBudgetRemaining > 0 ? 'REPAIR' : 'QUARANTINE';
        const updated = store.transitionClaim(claim.id, nextState);
        console.log(flags.json ? JSON.stringify({ ...adm, state: updated.state }, null, 2) : `ADMIT CONFLICT (${adm.reason}) -> ${updated.state}`);
        return 1;
      }

      updateGitRef(repoDir, 'refs/warp/candidate', adm.newCandidateHead);
      store.transitionClaim(claim.id, 'PROVEN');
      const sweep = await clusterMod.sweepCollateralFixes({
        store,
        repoDir,
        candidateSha: adm.newCandidateHead,
        primaryClaimId: claim.id,
        changeId: change.id,
        evaluateProbeFn: probeMod.evaluateProbe,
      });
      const out = { admitted: true, changeId: change.id, newCandidateHead: adm.newCandidateHead, zeroRetest: adm.zeroRetest, collateralSaved: sweep.satisfiedClaimIds };
      console.log(flags.json ? JSON.stringify(out, null, 2) : `ADMITTED ${claim.id} -> Candidate ${adm.newCandidateHead.slice(0, 10)} (zeroRetest=${adm.zeroRetest}, collateralSaved=${sweep.canceledCount})`);
      return 0;
    }

    if (cmd === 'promote') {
      const pendingClaims = store.listClaims({ state: 'PROVEN' });
      const pendingChanges = pendingClaims.flatMap((c) => store.listChangesForClaim(c.id).slice(-1));
      if (pendingChanges.length === 0) {
        const vHead = store.getFrontier().verifiedHead;
        if (flags.target && vHead) promoteBranchToSha(repoDir, String(flags.target), vHead);
        console.log(flags.json ? JSON.stringify({ advancedTo: vHead, promotedIds: [], quarantinedIds: [], conflicts: [] }, null, 2) : 'Nothing pending promotion');
        return 0;
      }

      const adv = await trainMod.advanceVerifiedTrain({
        store,
        repoDir,
        pendingChanges,
        batchVerifierFn: async (batch, combinedSha) => {
          for (const ch of batch) {
            const cl = store.getClaim(ch.claimId);
            const ev = await probeMod.evaluateClaimProbes({ store, repoDir, commitSha: combinedSha, claim: cl, includeHoldout: true });
            if (!ev.passed) return false;
          }
          if (flags['verify-cmd']) {
            const verifyProbe = store.putProbe({
              id: 'P-GLOBAL-VERIFY-CMD',
              surface: 'cli',
              command: String(flags['verify-cmd']),
              pure: false,
            });
            const r = await probeMod.evaluateProbe({ store, repoDir, commitSha: combinedSha, probe: verifyProbe });
            if (!r.receipt.passed) return false;
          }
          return true;
        },
      });

      if (adv.advancedTo) {
        updateGitRef(repoDir, 'refs/warp/verified', adv.advancedTo);
        for (const pc of store.listClaims({ state: 'PROVEN' })) {
          const ev = await probeMod.evaluateClaimProbes({ store, repoDir, commitSha: adv.advancedTo, claim: pc, includeHoldout: true });
          if (ev.passed) store.transitionClaim(pc.id, 'LANDED');
        }
        if (flags.target) promoteBranchToSha(repoDir, String(flags.target), adv.advancedTo);
      }
      console.log(flags.json ? JSON.stringify(adv, null, 2) : `PROMOTED: verifiedHead=${adv.advancedTo?.slice(0, 10) ?? 'unchanged'} | promoted=${adv.promotedIds.length} | quarantined=${adv.quarantinedIds.length}`);
      return adv.quarantinedIds.length > 0 && !adv.advancedTo ? 1 : 0;
    }

    if (cmd === 'debt') {
      const items = harvestShortcuts(repoDir);
      console.log(flags.json ? JSON.stringify({ count: items.length, items }, null, 2) : items.length === 0 ? 'SHORTCUT LEDGER: 0 deliberate shortcuts' : items.map((x) => `${x.file}:${x.line} [${x.kind}] ${x.note}`).join('\n'));
      return 0;
    }

    if (cmd === 'check') {
      const g = graphMod.scanModuleGraph(repoDir);
      const lv = graphMod.checkLayerViolations(g);
      const ok = lv.ok;
      console.log(flags.json ? JSON.stringify({ ok, findings: lv.violations }, null, 2) : ok ? 'WARP CHECK: CLEAN' : `WARP CHECK FAILED:\n${lv.violations.map((f) => `  ${f.from} -> ${f.to}: ${f.fixHint}`).join('\n')}`);
      return ok ? 0 : 1;
    }

    if (cmd === 'run') {
      const workPool = createWorktreePool(repoDir, path.join(stateDir, 'worktrees'));
      const runner = createAgentRunner(cfg);
      const report = await runUntilIdle({
        store,
        repoDir,
        runner,
        workPool,
        hooks,
        config: {
          maxConcurrency: flags.concurrency ? Number(flags.concurrency) : (cfg.maxConcurrency ?? 6),
        },
        maxTicks: flags['max-ticks'] ? Number(flags['max-ticks']) : 20,
      });
      const front = report.snapshot.frontier;
      updateGitRef(repoDir, 'refs/warp/candidate', front.candidateHead);
      updateGitRef(repoDir, 'refs/warp/verified', front.verifiedHead);
      if (flags.target && front.verifiedHead) promoteBranchToSha(repoDir, String(flags.target), front.verifiedHead);
      console.log(JSON.stringify(report.snapshot, null, 2));
      return 0;
    }

    const snap = store.statusSnapshot();
    if (flags.json) {
      console.log(JSON.stringify(snap, null, 2));
    } else {
      console.log([
        `=== Self-Loop v3 (Warp Kernel) ===`,
        `Verified Head   : ${snap.frontier.verifiedHead ?? '-'}`,
        `Candidate Head  : ${snap.frontier.candidateHead ?? '-'}`,
        `Claims          : ${snap.totalClaims} total | ${snap.verifiedCount} verified | ${snap.mootCount} moot | ${snap.quarantinedCount} quarantined`,
        `Efficiency      : ${snap.tokensPerVerifiedClaim} tokens/claim | ${snap.avgHandoffsPerVerifiedClaim} handoffs/claim | cache ${(snap.promptCacheHitRate * 100).toFixed(1)}%`,
        `Work Eliminated : ${snap.duplicateWorkSavedCount} redundant tasks canceled (~${snap.estimatedTokensSaved} tokens saved)`,
        `Anti-Nitpick    : ${snap.nitpickNotesIgnored} unbacked prose notes ignored | ${snap.blockingChallengesProven} live repro blocks`,
      ].join('\n'));
    }
    return 0;
  } finally {
    store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().then((code) => process.exit(code));
}
