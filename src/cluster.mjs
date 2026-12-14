import { sha256 } from './schema.mjs';
import { dependencyCone, scanModuleGraph } from './graph.mjs';

function errorSignature(receipt) {
  const lines = (receipt.stderrPreview ?? '').replace(/\x1b\[[0-9;]*m/g, '')
    .split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const error = lines.find(line => /\b\w*(?:Error|Exception)\b/.test(line)) ?? lines[0];
  const frame = lines.find(line => /^at\s|^File "/.test(line));
  return [error, frame].filter(Boolean).join(' ')
    .replace(/(?:file:\/\/)?\/(?:private\/)?tmp\/[^/ \n]+\//g, '<tmp>/')
    .replace(/:\d+(?::\d+)?\b/g, ':#')
    .replace(/\b(?:0x[\da-f]+|\d+(?:\.\d+)?ms)\b/gi, '#')
    .replace(/\s+/g, ' ') || receipt.stdoutDigest || 'exit ' + receipt.exitCode;
}

// Pure probes shared by many claims only need one evaluation per sweep.
function evaluator(store, repoDir, commitSha, evaluateProbeFn) {
  const cache = new Map();
  return async claim => {
    const row = new Map();
    for (const id of [...claim.requiredProbeIds].sort()) {
      const probe = store.getProbe(id);
      if (!probe) throw new Error('Unknown required probe: ' + id);
      let cell = cache.get(id);
      if (!cell) {
        const { receipt, flakyQuarantined } = await evaluateProbeFn({ store, repoDir, commitSha, probe });
        const passed = receipt.passed === true && !probe.flaky && !flakyQuarantined;
        cell = { passed, signature: passed ? '' : errorSignature(receipt) };
        if (probe.pure) cache.set(id, cell);
      }
      row.set(id, cell);
    }
    return row;
  };
}

function scopeCone(graph, scope) {
  const seeds = new Set(scope);
  for (const file of graph.nodes.keys()) {
    if (scope.some(s => s === '*' || file.startsWith(s.replace(/\/$/, '') + '/'))) seeds.add(file);
  }
  return dependencyCone(graph, [...seeds]).all;
}

export async function buildFailureMatrix({ store, repoDir, baseSha, claims, evaluateProbeFn }) {
  const evaluate = evaluator(store, repoDir, baseSha, evaluateProbeFn);
  const graph = scanModuleGraph(repoDir);
  const groups = new Map();
  const rows = new Map();
  const snapshots = new Map();
  const alreadySatisfiedClaimIds = [];
  for (const { id } of claims) {
    const claim = store.getClaim(id);
    if (!claim) throw new Error('Unknown claim: ' + id);
    snapshots.set(id, claim);
    const row = await evaluate(claim);
    rows.set(claim.id, Object.fromEntries(row));
    // An unarmed claim has no evidence of satisfaction.
    if (!row.size) continue;
    const failures = [...row].filter(([, cell]) => !cell.passed);
    if (!failures.length) {
      alreadySatisfiedClaimIds.push(claim.id);
      continue;
    }
    const normalizedFailures = failures.map(([pid, cell]) => {
      const p = store.getProbe(pid);
      return p?.reads?.length
        ? { reads: [...p.reads].sort(), signature: cell.signature }
        : { probeId: pid, signature: cell.signature };
    });
    const uniqueFailures = [...new Map(normalizedFailures.map(f => [JSON.stringify(f), f])).values()]
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const signature = sha256({ failures: uniqueFailures, scope: scopeCone(graph, claim.scope) });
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
}) {
  const primary = store.getClaim(primaryClaimId);
  const eligible = claim => claim && claim.id !== primaryClaimId && ['OPEN', 'ARMED'].includes(claim.state);
  function priority(claim) {
    if (primary?.rootCauseCluster && primary.rootCauseCluster === claim.rootCauseCluster) return 0;
    const overlaps = primary?.scope.some(a => claim.scope.some(b =>
      a === '*' || b === '*' || a === b || a.startsWith(b + '/') || b.startsWith(a + '/')));
    return overlaps ? 1 : 2;
  }
  const siblings = store.listClaims().filter(eligible).sort((a, b) => priority(a) - priority(b));
  const evaluate = evaluator(store, repoDir, candidateSha, evaluateProbeFn);
  const satisfiedClaimIds = [];
  for (const sibling of siblings) {
    const row = await evaluate(sibling);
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
