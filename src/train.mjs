import { execFileSync } from 'node:child_process';

export function checkOccCompatibility({ trunkChanges, candidateChange }) {
  const writes = new Set(trunkChanges.flatMap(change => change.writes ?? []));
  const contracts = new Map(trunkChanges.flatMap(change => Object.entries(change.contractHashes ?? {})));
  const intersect = keys => [...new Set(keys)].filter(key => writes.has(key)).sort();
  const readConflicts = intersect(candidateChange.reads);
  const writeConflicts = intersect(candidateChange.writes);
  const contractConflicts = Object.entries(candidateChange.contractHashes ?? {})
    .filter(([key, hash]) => contracts.has(key) && hash !== contracts.get(key))
    .map(([key]) => key).sort();
  const fastPath = !(readConflicts.length || writeConflicts.length || contractConflicts.length);
  return { fastPath, readConflicts, writeConflicts, contractConflicts };
}

function git(repoDir, ...args) {
  const env = {
    GIT_AUTHOR_NAME: 'Warp Kernel',
    GIT_AUTHOR_EMAIL: 'warp@local',
    GIT_COMMITTER_NAME: 'Warp Kernel',
    GIT_COMMITTER_EMAIL: 'warp@local',
    ...process.env,
  };
  return execFileSync('git', ['-c', 'user.name=Warp Kernel', '-c', 'user.email=warp@local', ...args], { cwd: repoDir, env, encoding: 'utf8', stdio: 'pipe' }).trim();
}

// A cherry-pick is a three-way merge with the picked commit's parent as base.
// Only objects are written, even for a conflicting or abandoned trial.
function integrate(repoDir, base, changes) {
  let tip = base;
  for (const { headCommit, id } of changes) {
    const parent = git(repoDir, 'rev-parse', '--verify', '--end-of-options', headCommit + '^1');
    if (parent === tip) {
      tip = headCommit;
      continue;
    }
    let tree;
    try {
      tree = git(repoDir, 'merge-tree', '--write-tree', '--no-messages', '--merge-base=' + parent,
        '--', tip, headCommit).split('\n')[0];
    } catch (error) {
      if (error.status === 1) return null;
      throw error;
    }
    tip = git(repoDir, 'commit-tree', tree, '-p', tip, '-m', 'Integrate ' + id);
  }
  return tip;
}

export async function admitToCandidateTrain({ store, repoDir, change, trunkChanges = [], verifyRebasedFn }) {
  const reject = reason => ({ admitted: false, newCandidateHead: null, zeroRetest: false, reason });
  const occ = checkOccCompatibility({ trunkChanges, candidateChange: change });
  if (occ.writeConflicts.length) return reject('write-conflict');
  const { candidateHead } = store.getFrontier();
  const commitSha = integrate(repoDir, candidateHead ?? change.baseCommit, [change]);
  if (!commitSha) return reject('write-conflict');
  if (!occ.fastPath) {
    const conflicts = [...occ.readConflicts, ...occ.contractConflicts];
    if (await verifyRebasedFn({ commitSha, change, conflicts }) !== true) return reject('verification-failed');
  }
  store.setCandidateHead(commitSha, candidateHead);
  return { admitted: true, newCandidateHead: commitSha, zeroRetest: occ.fastPath };
}

// Preserve input order. Support maps keyed by item or id, and id-keyed records.
export async function ddminFaults(items, testBatchFn, dependsMap = {}) {
  const key = item => item.id ?? item;
  const byKey = new Map(items.map(item => [key(item), item]));
  function closure(subset) {
    const selected = new Set(subset);
    for (const item of selected) {
      const deps = dependsMap instanceof Map
        ? dependsMap.get(item) ?? dependsMap.get(key(item))
        : Object.hasOwn(dependsMap, key(item)) ? dependsMap[key(item)] : null;
      for (const dep of deps ?? []) {
        const prerequisite = byKey.get(key(dep));
        if (prerequisite === undefined) throw new Error('Unknown dependency: ' + key(dep));
        selected.add(prerequisite);
      }
    }
    return items.filter(item => selected.has(item));
  }

  let current = closure(items);
  if (!current.length || await testBatchFn(current)) return [];
  let n = 2;
  while (current.length > 1) {
    const chunks = Array.from({ length: n }, (_, i) =>
      current.slice(Math.floor(i * current.length / n), Math.floor((i + 1) * current.length / n)));
    const seen = new Set();
    let reduced = false;
    for (const complement of [false, true]) {
      for (const chunk of chunks) {
        const excluded = new Set(chunk);
        const trial = closure(complement ? current.filter(item => !excluded.has(item)) : chunk);
        if (trial.length >= current.length) continue;
        const signature = JSON.stringify(trial.map(key));
        if (seen.has(signature)) continue;
        seen.add(signature);
        if (!await testBatchFn(trial)) {
          current = trial;
          n = complement ? Math.max(2, n - 1) : 2;
          reduced = true;
          break;
        }
      }
      if (reduced) break;
    }
    if (reduced) continue;
    if (n === current.length) break;
    n = Math.min(current.length, n * 2);
  }
  return current;
}

export async function advanceVerifiedTrain({ store, repoDir, pendingChanges, batchVerifierFn }) {
  const { verifiedHead } = store.getFrontier();
  const base = verifiedHead ?? pendingChanges[0]?.baseCommit;
  const conflicts = [];
  const quarantinedIds = [];
  const rejected = [];
  const trials = new Map();

  // Memoize the SHA with the verdict so promotion always uses the exact tested object.
  async function evaluate(batch) {
    const key = JSON.stringify(batch.map(change => change.id));
    if (!trials.has(key)) {
      const sha = integrate(repoDir, base, batch);
      const passed = sha !== null && await batchVerifierFn(batch, sha) === true;
      trials.set(key, { sha, passed });
    }
    return trials.get(key);
  }

  let remaining = pendingChanges;
  let advancedTo = null;
  while (remaining.length) {
    const result = await evaluate(remaining);
    if (result.passed) {
      advancedTo = result.sha;
      break;
    }
    const faults = await ddminFaults(remaining, async batch => (await evaluate(batch)).passed);
    const reason = (await evaluate(faults)).sha ? 'verification-failed' : 'write-conflict';
    conflicts.push({ changeIds: faults.map(change => change.id), reason });
    rejected.push(...faults);
    remaining = remaining.filter(change => !faults.includes(change));
  }

  store.tx(() => {
    if (advancedTo) store.setVerifiedHead(advancedTo, verifiedHead);
    else if (store.getFrontier().verifiedHead !== verifiedHead) throw new Error('Stale verified head');
    for (const change of rejected) {
      const claim = store.getClaim(change.claimId);
      const state = claim.repairBudgetRemaining > 0 ? 'REPAIR' : 'QUARANTINE';
      store.transitionClaim(claim.id, state);
      if (state === 'QUARANTINE') quarantinedIds.push(change.id);
    }
    for (const change of remaining) store.transitionClaim(change.claimId, 'LANDED');
  });
  return { advancedTo, promotedIds: remaining.map(change => change.id), quarantinedIds, conflicts };
}
