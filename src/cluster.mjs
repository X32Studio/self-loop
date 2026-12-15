import fs from 'node:fs';
import path from 'node:path';
import { mapLimit, scopesIntersect, sha256 } from './schema.mjs';

// What a package manager or script runner prints around a failure. Never the failure itself.
const NOISE = /^(?:(?:added|removed|changed|audited) \d+ packages?\b|up to date\b|found \d+ vulnerabilit|\d+ packages? are looking for funding|run `npm fund`|npm (?:warn|notice|info|http|error|ERR!)|> \S|\$ \S|yarn (?:run|install)\b|Done in \d|Progress: |Lockfile is up to date|\[kernel\] |\[setup std(?:out|err)\]|node:internal\/\S+:\d+$|\^+$|Node\.js v\d|triggerUncaughtException\()/i;
// A line that states a failure, strongest reading first: an error class or compiler code, then any mention.
const DIAGNOSTICS = [
  /^(?:Uncaught )?(?:\w+\.)*\w*(?:Error|Exception)\b(?: \[\w+\])?:|\berror TS\d+|: error\b|^(?:FAIL|not ok|panic)\b|^thread '.*' panicked/,
  /\b\w*(?:Error|Exception)\b|\berror\b|\bFAIL(?:ED|URE)?\b|\bnot ok\b|\bpanic(?:ked)?\b|\bassert/i,
];
const FRAME = /^at\s|^File "/;

function normalize(text) {
  return text
    .replace(/(?:file:\/\/)?\/[^\s()'"]*?\/warp-probe-[^/\s]+(?:\/tree)?/g, '<checkout>')
    .replace(/(?:file:\/\/)?\/[^\s()'"]*?\/run-[^/\s]+\//g, '<tmp>/')
    .replace(/(?:file:\/\/)?\/(?:private\/)?tmp\/[^/ \n]+\//g, '<tmp>/')
    .replace(/:\d+(?::\d+)?\b/g, ':#')
    .replace(/\(\d+,\d+\)/g, '(#)')
    .replace(/\b(?:0x[\da-f]+|\d+(?:\.\d+)?m?s)\b/gi, '#')
    .replace(/\s+/g, ' ');
}

/**
 * The diagnostic a failure ends in, from both streams of its full witness (the 500-character
 * preview only when there is none): the first line that reads as a diagnostic, else the last line
 * that is not runner noise. `readWitness` is how the caller reads a kernel witness file.
 */
function errorSignature(receipt, readWitness = () => null) {
  const witness = receipt.witnessPath ? readWitness(receipt.witnessPath) : null;
  const streams = witness
    ? [witness.split('\n[stderr]\n')[1] ?? '', (witness.split('\n[stderr]\n')[0] ?? '').replace(/^\[stdout\]\n/, '')]
    : [receipt.stderrPreview ?? '', receipt.stdoutPreview ?? ''];
  const lines = streams.flatMap(stream => stream.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).map(line => line.trim()))
    .filter(line => line && !NOISE.test(line));
  const said = lines.filter(line => !FRAME.test(line));
  const error = DIAGNOSTICS.map(pattern => said.find(line => pattern.test(line))).find(Boolean) ?? said.at(-1);
  const frame = lines.find(line => FRAME.test(line));
  return normalize([error, frame].filter(Boolean).join(' ')) || receipt.stdoutDigest || 'exit ' + receipt.exitCode;
}

// Two failing claims are one root cause only on positive evidence: the same diagnostic at the same
// place inside the checkout (`<checkout>/path`, `path.ext:line`, `path.ext(line,col)`). Any other
// signature, however alike it reads, keeps its probe's identity and merges nothing.
function anchored(signature) {
  return /<checkout>\/[\w./@+-]+|(?:^|[\s('"])(?:[\w@+-]+\/)*[\w@+-]+\.[A-Za-z]\w{0,4}(?::#|\(#\))/.test(signature);
}

// Schedule cells across the entire matrix with one concurrency limit. Shared
// pure probes point to the same cell even when claims run concurrently.
async function evaluateRows({ store, repoDir, commitSha, claims, evaluateProbeFn, jobs = 1 }) {
  // A witness is read only from inside the kernel state directory.
  const readWitness = file => {
    const root = store.rootDir ? path.resolve(store.rootDir, 'witness') : null;
    if (!root || path.dirname(path.resolve(file)) !== root) return null;
    try { return fs.readFileSync(path.resolve(file), 'utf8'); } catch { return null; }
  };
  const cache = new Map();
  const work = [];
  const rows = new Map();
  for (const claim of claims) {
    const row = new Map();
    for (const id of [...claim.requiredProbeIds].sort()) {
      const probe = store.getProbe(id);
      if (!probe) throw new Error('Unknown required probe: ' + id);
      const allowOracleUpdate = Boolean(claim.allowOracleUpdate);
      const key = JSON.stringify([id, allowOracleUpdate]);
      let cell = cache.get(key);
      if (!cell) {
        cell = { passed: false, signature: '' };
        if (probe.pure) cache.set(key, cell);
        work.push({ probe, cell, allowOracleUpdate });
      }
      row.set(id, cell);
    }
    rows.set(claim.id, row);
  }
  await mapLimit(work, jobs, async ({ probe, cell, allowOracleUpdate }) => {
    const { receipt, flakyQuarantined } = await evaluateProbeFn({ store, repoDir, commitSha, probe, allowOracleUpdate });
    cell.passed = receipt.passed === true && !probe.flaky && !flakyQuarantined;
    // A timeout or a probe that could not start says nothing about the code: it is never a symptom.
    cell.unknown = receipt.verdict === 'UNKNOWN' || receipt.timedOut === true;
    if (!cell.passed) {
      cell.signature = cell.unknown ? 'unknown' : errorSignature(receipt, readWitness);
      if (!probe.holdout) {
        cell.lastFailureSummary = receipt.stderrPreview || receipt.stdoutPreview || null;
        cell.lastWitnessPath = receipt.witnessPath ?? null;
      }
    }
  });
  return rows;
}

export async function checkClaimSatisfied({ store, repoDir, candidateSha, claim, evaluateProbeFn, jobs = 1 }) {
  if (!claim.requiredProbeIds?.length || claim.requiredProbeIds.some(id => !store.getProbe(id))) return false;
  const rows = await evaluateRows({ store, repoDir, commitSha: candidateSha, claims: [claim], evaluateProbeFn, jobs });
  return [...rows.get(claim.id).values()].every(cell => cell.passed);
}

export async function buildFailureMatrix({ store, repoDir, baseSha, commitSha = baseSha, claims, evaluateProbeFn, jobs = 1 }) {
  const groups = new Map();
  const unknownClaimIds = [];
  const rows = new Map();
  const snapshots = new Map();
  const alreadySatisfiedClaimIds = [];
  for (const { id } of claims) {
    const claim = store.getClaim(id);
    if (!claim) throw new Error('Unknown claim: ' + id);
    snapshots.set(id, claim);
  }
  const evaluated = await evaluateRows({ store, repoDir, commitSha, claims: snapshots.values(), evaluateProbeFn, jobs });
  for (const claim of snapshots.values()) {
    const row = evaluated.get(claim.id);
    rows.set(claim.id, Object.fromEntries(row));
    // An unarmed claim has no evidence of satisfaction.
    if (!row.size) continue;
    const failures = [...row].filter(([, cell]) => !cell.passed);
    if (!failures.length) {
      alreadySatisfiedClaimIds.push(claim.id);
      continue;
    }
    if (failures.some(([, cell]) => cell.unknown)) {
      unknownClaimIds.push(claim.id);
      continue;
    }
    const normalizedFailures = failures.map(([pid, cell]) =>
      (anchored(cell.signature) ? { signature: cell.signature } : { probeId: pid, signature: cell.signature }));
    const uniqueFailures = [...new Map(normalizedFailures.map(f => [JSON.stringify(f), f])).values()]
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const signature = sha256({ failures: uniqueFailures });
    if (!groups.has(signature)) {
      groups.set(signature, { clusterId: 'rc-' + signature, signature, claimIds: [], anchored: uniqueFailures.every(f => !f.probeId) });
    }
    groups.get(signature).claimIds.push(claim.id);
  }
  const clusters = [...groups.values()];
  store.tx(() => {
    // No transaction spans a probe await. Check all inputs before any state changes.
    for (const [id, before] of snapshots) {
      const current = store.getClaim(id);
      if (current.state !== before.state || current.allowOracleUpdate !== before.allowOracleUpdate
          || sha256(current.scope) !== sha256(before.scope)
          || sha256(current.requiredProbeIds) !== sha256(before.requiredProbeIds)) {
        throw new Error('Claim changed during failure matrix evaluation: ' + id);
      }
    }
    const { candidateHead, verifiedHead } = store.getFrontier();
    const provisionalAt = candidateHead && verifiedHead && candidateHead !== verifiedHead ? commitSha : null;
    for (const id of alreadySatisfiedClaimIds) store.transitionClaim(id, 'MOOT', { rootCauseCluster: null, provisionalAt });
    for (const cluster of clusters) {
      cluster.representativeClaimId = cluster.claimIds.sort()[0];
      for (const id of cluster.claimIds) {
        const failure = Object.values(rows.get(id)).find(cell => !cell.passed && 'lastWitnessPath' in cell);
        store.putClaim({
          ...store.getClaim(id), rootCauseCluster: cluster.clusterId,
          lastFailureSummary: failure ? failure.lastFailureSummary : 'Holdout failed',
          lastWitnessPath: failure?.lastWitnessPath ?? null,
        });
      }
    }
  });
  return { matrix: Object.fromEntries(rows), clusters, alreadySatisfiedClaimIds, unknownClaimIds };
}

export { buildFailureMatrix as runFailureMatrix };

export async function sweepCollateralFixes({
  store, repoDir, candidateSha, primaryClaimId, changeId, evaluateProbeFn, estimatedTokensPerClaim = 15000,
  jobs = 1, sameClusterOnly = false,
}) {
  const primary = store.getClaim(primaryClaimId);
  const eligible = claim => claim && claim.id !== primaryClaimId && ['OPEN', 'ARMED'].includes(claim.state);
  function priority(claim) {
    if (primary?.rootCauseCluster && primary.rootCauseCluster === claim.rootCauseCluster) return 0;
    return scopesIntersect(primary?.scope, claim.scope) ? 1 : 2;
  }
  const siblings = store.listClaims(sameClusterOnly ? { cluster: primary?.rootCauseCluster } : {})
    .filter(c => eligible(c) && (!sameClusterOnly || priority(c) === 0))
    .sort((a, b) => priority(a) - priority(b));
  const rows = await evaluateRows({ store, repoDir, commitSha: candidateSha, claims: siblings, evaluateProbeFn, jobs });
  const satisfiedClaimIds = [];
  for (const sibling of siblings) {
    const row = rows.get(sibling.id);
    if (!row.size || [...row.values()].some(cell => !cell.passed)) continue;
    store.tx(() => {
      const current = store.getClaim(sibling.id);
      if (!eligible(current) || current.allowOracleUpdate !== sibling.allowOracleUpdate
          || !current.requiredProbeIds.length || !current.requiredProbeIds.every(id => row.has(id))) return;
      store.transitionClaim(current.id, 'PROVEN', { provisionalAt: candidateSha });
      store.recordDuplicateSaved(current.id, changeId, estimatedTokensPerClaim);
      satisfiedClaimIds.push(current.id);
    });
  }
  const canceledCount = satisfiedClaimIds.length;
  return { satisfiedClaimIds, canceledCount, estimatedTokensSaved: canceledCount * estimatedTokensPerClaim };
}
