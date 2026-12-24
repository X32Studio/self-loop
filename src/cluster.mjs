import fs from 'node:fs';
import path from 'node:path';
import { DIAGNOSTICS, NOISE, mapLimit, scopesIntersect, sha256 } from './schema.mjs';

// What the kernel knows about a matrix cell and never publishes: a holdout's real signature
// (clustered on, never shown) and whether its red is a deterministic FAIL.
const internal = new WeakMap();
const HOLDOUT_SIGNATURE = 'holdout failed';
const FRAME = /^at\s|^File "/;
const ANSI = /\x1b\[[0-9;]*m/g;

function normalize(text) {
  return text
    .replace(/(?:file:\/\/)?\/[^\s()'"]*?\/warp-probe-[^/\s]+(?:\/tree)?/g, '<checkout>')
    .replace(/(?:file:\/\/)?\/[^\s()'"]*?\/run-[^/\s]+\//g, '<tmp>/')
    .replace(/(?:file:\/\/)?\/(?:private\/)?tmp\/[^/ \n]+\//g, '<tmp>/')
    .replace(/:\d+(?::\d+)?\b/g, ':#')
    .replace(/\(\d+,\d+\)/g, '(#)')
    // An elapsed time is noise ("after 1203ms", "(12 ms)"); a bound is meaning ("max gap 350ms"): keep it.
    .replace(/\b0x[\da-f]+\b/gi, '#')
    .replace(/\b(in|after|took|elapsed)\s+\d+(?:\.\d+)?\s?m?s\b/gi, '$1 #')
    .replace(/\(\d+(?:\.\d+)?\s?m?s\)/g, '(#)')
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
  const lines = streams.flatMap(stream => stream.replace(ANSI, '').split(/\r?\n/).map(line => line.trim()))
    .filter(line => line && !NOISE.test(line));
  // The streamed diagnostic is the first line of the whole run that states a failure, so it covers
  // what the 4 KiB head and tail of a witness (or a 500-character preview) left out. Where they kept
  // it, it is that line and not a second one: counted twice, a stack frame that merely mentions a
  // failure would be both the error and its own frame. Where it was cut out it is read first,
  // because every kept line of its rank came after it. A receipt keeps at most 500 characters of it.
  const streamed = (receipt.diagnostic ?? '').replace(ANSI, '').trim();
  const kept = !streamed || NOISE.test(streamed)
    || lines.some(line => line === streamed || (streamed.length >= 400 && line.startsWith(streamed)));
  const extra = kept ? [] : [streamed];
  const said = [...extra, ...lines].filter(line => !FRAME.test(line));
  const error = DIAGNOSTICS.map(pattern => said.find(line => pattern.test(line))).find(Boolean) ?? said.at(-1);
  const frame = [...lines, ...extra].find(line => FRAME.test(line));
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
    const flaky = Boolean(probe.flaky || flakyQuarantined);
    cell.passed = receipt.passed === true && !flaky;
    // A timeout or a probe that could not start says nothing about the code: it is never a symptom.
    cell.unknown = receipt.verdict === 'UNKNOWN' || receipt.timedOut === true;
    // Only a deterministic FAIL is evidence against the code; a flaky probe's red is as empty as its green.
    const definiteRed = !flaky && !cell.unknown && (receipt.verdict ? receipt.verdict === 'FAIL' : receipt.passed === false);
    internal.set(cell, { definiteRed });
    if (!cell.passed) {
      cell.signature = cell.unknown ? 'unknown' : errorSignature(receipt, readWitness);
      if (probe.holdout && !cell.unknown) {
        // A holdout's diagnostic describes the hidden case. It is clustered on, so the same hidden
        // failure is still one root cause, and published only as this fixed token (a cluster is
        // named by a hash of its signatures, never by their text).
        internal.get(cell).signature = cell.signature;
        cell.signature = HOLDOUT_SIGNATURE;
      }
      if (!probe.holdout) {
        cell.lastFailureSummary = receipt.stderrPreview || receipt.stdoutPreview || null;
        cell.lastWitnessPath = receipt.witnessPath ?? null;
      }
    }
  });
  return rows;
}

const probeDefinitions = (store, claims) => sha256([...claims].flatMap(claim => claim.requiredProbeIds.map(id => store.getProbe(id))));

// A green behavioral baseline says nothing about whether the requested cut happened.
export function isCleanupClaim(claim) {
  return Boolean(claim && (claim.subtract || claim.consolidate || (claim.retire ?? claim.retires ?? claim.retireTargets)?.length > 0));
}

export async function checkClaimSatisfied({ store, repoDir, candidateSha, claim, evaluateProbeFn, jobs = 1 }) {
  if (isCleanupClaim(claim) || !claim.requiredProbeIds?.length || claim.requiredProbeIds.some(id => !store.getProbe(id))) return false;
  const rows = await evaluateRows({ store, repoDir, commitSha: candidateSha, claims: [claim], evaluateProbeFn, jobs });
  return [...rows.get(claim.id).values()].every(cell => cell.passed);
}

export async function buildFailureMatrix({ store, repoDir, baseSha, commitSha = baseSha, claims, evaluateProbeFn, jobs = 1, protectedClaimIds = null }) {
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
  const definitions = probeDefinitions(store, snapshots.values());
  const evaluated = await evaluateRows({ store, repoDir, commitSha, claims: snapshots.values(), evaluateProbeFn, jobs });
  for (const claim of snapshots.values()) {
    const row = evaluated.get(claim.id);
    rows.set(claim.id, Object.fromEntries(row));
    // An unarmed claim has no evidence of satisfaction.
    if (!row.size) continue;
    const failures = [...row].filter(([, cell]) => !cell.passed);
    if (!failures.length) {
      if (!isCleanupClaim(claim) && !protectedClaimIds?.has?.(claim.id)) alreadySatisfiedClaimIds.push(claim.id);
      continue;
    }
    if (failures.some(([, cell]) => cell.unknown)) {
      unknownClaimIds.push(claim.id);
      continue;
    }
    const normalizedFailures = failures.map(([pid, cell]) => {
      const signature = internal.get(cell)?.signature ?? cell.signature;
      return anchored(signature) ? { signature } : { probeId: pid, signature };
    });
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
      if (isCleanupClaim(current) !== isCleanupClaim(before) || current.state !== before.state || current.allowOracleUpdate !== before.allowOracleUpdate
          || sha256(current.scope) !== sha256(before.scope)
          || sha256(current.requiredProbeIds) !== sha256(before.requiredProbeIds)) {
        throw new Error('Claim changed during failure matrix evaluation: ' + id);
      }
    }
    if (probeDefinitions(store, snapshots.values()) !== definitions) throw new Error('Probe changed during failure matrix evaluation');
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

/**
 * After a change is admitted: which open claims did it also turn green (`satisfiedClaimIds`, proven
 * here at no agent cost), and what does that say about the primary's root-cause cluster? A cluster
 * is a hypothesis that one fix answers all its claims. Only a sibling observed deterministically
 * red on `candidateSha` contradicts it (`refutedClaimIds`: the caller takes those out of the
 * cluster). A sibling whose observation said nothing (UNKNOWN, a timeout, a flaky probe) is in
 * `unknownClaimIds`: neither credited nor refuted, it stays in the cluster until it can be observed.
 * Both lists are returned only when the primary is in a cluster: without one there is no
 * hypothesis to judge, and the result keeps the shape it always had.
 */
export async function sweepCollateralFixes({
  store, repoDir, candidateSha, primaryClaimId, changeId, evaluateProbeFn, estimatedTokensPerClaim = 15000,
  jobs = 1, sameClusterOnly = false, protectedClaimIds = null,
}) {
  const primary = store.getClaim(primaryClaimId);
  const eligible = claim => claim && !isCleanupClaim(claim) && claim.id !== primaryClaimId && !protectedClaimIds?.has?.(claim.id) && ['OPEN', 'ARMED'].includes(claim.state);
  function priority(claim) {
    if (primary?.rootCauseCluster && primary.rootCauseCluster === claim.rootCauseCluster) return 0;
    return scopesIntersect(primary?.scope, claim.scope) ? 1 : 2;
  }
  const siblings = store.listClaims(sameClusterOnly ? { cluster: primary?.rootCauseCluster } : {})
    .filter(c => eligible(c) && (!sameClusterOnly || priority(c) === 0))
    .sort((a, b) => priority(a) - priority(b));
  const definitions = probeDefinitions(store, siblings);
  const rows = await evaluateRows({ store, repoDir, commitSha: candidateSha, claims: siblings, evaluateProbeFn, jobs });
  const satisfiedClaimIds = [];
  const refutedClaimIds = [];
  const unknownClaimIds = [];
  for (const sibling of siblings) {
    const row = rows.get(sibling.id);
    if (!row.size) continue;
    const cells = [...row.values()];
    const green = cells.every(cell => cell.passed);
    if (!green && priority(sibling) !== 0) continue;
    store.tx(() => {
      const current = store.getClaim(sibling.id);
      // What was observed must still be what is owed: no credit, and no verdict, across a redefined probe.
      if (probeDefinitions(store, siblings) !== definitions) return;
      if (!eligible(current) || current.allowOracleUpdate !== sibling.allowOracleUpdate
          || !current.requiredProbeIds.length || !current.requiredProbeIds.every(id => row.has(id))) return;
      if (!green) {
        if (current.rootCauseCluster !== primary.rootCauseCluster) return;
        const red = cells.some(cell => internal.get(cell)?.definiteRed);
        (red ? refutedClaimIds : unknownClaimIds).push(current.id);
        return;
      }
      store.transitionClaim(current.id, 'PROVEN', { provisionalAt: candidateSha });
      store.recordDuplicateSaved(current.id, changeId, estimatedTokensPerClaim);
      satisfiedClaimIds.push(current.id);
    });
  }
  const canceledCount = satisfiedClaimIds.length;
  return {
    satisfiedClaimIds, canceledCount, estimatedTokensSaved: canceledCount * estimatedTokensPerClaim,
    ...(primary?.rootCauseCluster ? { refutedClaimIds, unknownClaimIds } : {}),
  };
}
