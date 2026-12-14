import { sha256 } from './schema.mjs';
import { dependencyCone, scanModuleGraph } from './graph.mjs';

function errorSignature(receipt) {
  const lines = (receipt.stderrPreview ?? '').replace(/\x1b\[[0-9;]*m/g, '')
    .split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const error = lines.find(line => /\b\w*(?:Error|Exception)\b/.test(line)) ?? lines[0];
  const frame = lines.find(line => /^at\s|^File "/.test(line));
  return [error, frame].filter(Boolean).join(' ')
    .replace(/(?:file:\/\/)?\/[^\s()'"]*?\/warp-probe-[^/\s]+(?:\/tree)?/g, '<checkout>')
    .replace(/(?:file:\/\/)?\/[^\s()'"]*?\/run-[^/\s]+\//g, '<tmp>/')
    .replace(/(?:file:\/\/)?\/(?:private\/)?tmp\/[^/ \n]+\//g, '<tmp>/')
    .replace(/:\d+(?::\d+)?\b/g, ':#')
    .replace(/\b(?:0x[\da-f]+|\d+(?:\.\d+)?ms)\b/gi, '#')
    .replace(/\s+/g, ' ') || receipt.stdoutDigest || 'exit ' + receipt.exitCode;
}

// Generic diagnostics keep their probe/reads and scope identity. A concrete
// error shared by different callers can explain failures across scope cones.
function specific(signature) {
  const message = signature.split(/ at | File "/)[0].replace(/^\w*(?:Error|Exception):?\s*/i, '');
  return !/^(?:|[a-f\d]{64}|exit \d+|broken|fail(?:ed|ure)?|assertion failed|false|unknown|boom)$/i.test(message);
}

// Schedule cells across the entire matrix with one concurrency limit. Shared
// pure probes point to the same cell even when claims run concurrently.
async function evaluateRows({ store, repoDir, commitSha, claims, evaluateProbeFn, jobs = 1 }) {
  const cache = new Map();
  const work = [];
  const rows = new Map();
  for (const claim of claims) {
    const row = new Map();
    for (const id of [...claim.requiredProbeIds].sort()) {
      const probe = store.getProbe(id);
      if (!probe) throw new Error('Unknown required probe: ' + id);
      let cell = cache.get(id);
      if (!cell) {
        cell = { passed: false, signature: '' };
        if (probe.pure) cache.set(id, cell);
        work.push({ probe, cell });
      }
      row.set(id, cell);
    }
    rows.set(claim.id, row);
  }
  let next = 0;
  async function worker() {
    while (next < work.length) {
      const { probe, cell } = work[next++];
      const { receipt, flakyQuarantined } = await evaluateProbeFn({ store, repoDir, commitSha, probe });
      cell.passed = receipt.passed === true && !probe.flaky && !flakyQuarantined;
      if (!cell.passed) cell.signature = errorSignature(receipt);
    }
  }
  const count = Math.min(work.length, Math.max(1, Math.floor(jobs) || 1));
  const workers = await Promise.allSettled(Array.from({ length: count }, worker));
  const error = workers.find(w => w.status === 'rejected');
  if (error) throw error.reason;
  return rows;
}

export async function checkClaimSatisfied({ store, repoDir, candidateSha, claim, evaluateProbeFn, jobs = 1 }) {
  if (!claim.requiredProbeIds?.length || claim.requiredProbeIds.some(id => !store.getProbe(id))) return false;
  const rows = await evaluateRows({ store, repoDir, commitSha: candidateSha, claims: [claim], evaluateProbeFn, jobs });
  return [...rows.get(claim.id).values()].every(cell => cell.passed);
}

function scopeCone(graph, scope) {
  const seeds = new Set(scope);
  for (const file of graph.nodes.keys()) {
    if (scope.some(s => s === '*' || file.startsWith(s.replace(/\/$/, '') + '/'))) seeds.add(file);
  }
  return dependencyCone(graph, [...seeds]).all;
}

export async function buildFailureMatrix({ store, repoDir, baseSha, claims, evaluateProbeFn, jobs = 1 }) {
  let graph;
  const groups = new Map();
  const rows = new Map();
  const snapshots = new Map();
  const alreadySatisfiedClaimIds = [];
  for (const { id } of claims) {
    const claim = store.getClaim(id);
    if (!claim) throw new Error('Unknown claim: ' + id);
    snapshots.set(id, claim);
  }
  const evaluated = await evaluateRows({ store, repoDir, commitSha: baseSha, claims: snapshots.values(), evaluateProbeFn, jobs });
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
    const normalizedFailures = failures.map(([pid, cell]) => {
      if (specific(cell.signature)) return { signature: cell.signature };
      const p = store.getProbe(pid);
      return p?.reads?.length
        ? { reads: [...p.reads].sort(), signature: cell.signature }
        : { probeId: pid, signature: cell.signature };
    });
    const uniqueFailures = [...new Map(normalizedFailures.map(f => [JSON.stringify(f), f])).values()]
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const scope = uniqueFailures.some(f => f.reads || f.probeId)
      ? scopeCone(graph ??= scanModuleGraph(repoDir), claim.scope) : undefined;
    const signature = sha256({ failures: uniqueFailures, scope });
    if (!groups.has(signature)) {
      groups.set(signature, { clusterId: 'rc-' + signature, signature, claimIds: [] });
    }
    groups.get(signature).claimIds.push(claim.id);
  }
  const clusters = [...groups.values()];
  store.tx(() => {
    // No transaction spans a probe await. Check all inputs before any state changes.
    for (const [id, before] of snapshots) {
      const current = store.getClaim(id);
      if (current.state !== before.state || sha256(current.scope) !== sha256(before.scope)
          || sha256(current.requiredProbeIds) !== sha256(before.requiredProbeIds)) {
        throw new Error('Claim changed during failure matrix evaluation: ' + id);
      }
    }
    for (const id of alreadySatisfiedClaimIds) store.transitionClaim(id, 'MOOT', { rootCauseCluster: null });
    for (const cluster of clusters) {
      cluster.representativeClaimId = cluster.claimIds.sort()[0];
      for (const id of cluster.claimIds) {
        store.putClaim({ ...store.getClaim(id), rootCauseCluster: cluster.clusterId });
      }
    }
  });
  return { matrix: Object.fromEntries(rows), clusters, alreadySatisfiedClaimIds };
}

export async function sweepCollateralFixes({
  store, repoDir, candidateSha, primaryClaimId, changeId, evaluateProbeFn, estimatedTokensPerClaim = 15000,
  jobs = 1, sameClusterOnly = false,
}) {
  const primary = store.getClaim(primaryClaimId);
  const eligible = claim => claim && claim.id !== primaryClaimId && ['OPEN', 'ARMED'].includes(claim.state);
  function priority(claim) {
    if (primary?.rootCauseCluster && primary.rootCauseCluster === claim.rootCauseCluster) return 0;
    const overlaps = primary?.scope.some(a => claim.scope.some(b =>
      a === '*' || b === '*' || a === b || a.startsWith(b + '/') || b.startsWith(a + '/')));
    return overlaps ? 1 : 2;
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
      if (!eligible(current) || !current.requiredProbeIds.length || !current.requiredProbeIds.every(id => row.has(id))) return;
      store.transitionClaim(current.id, 'PROVEN');
      store.recordDuplicateSaved(current.id, changeId, estimatedTokensPerClaim);
      satisfiedClaimIds.push(current.id);
    });
  }
  const canceledCount = satisfiedClaimIds.length;
  return { satisfiedClaimIds, canceledCount, estimatedTokensSaved: canceledCount * estimatedTokensPerClaim };
}
