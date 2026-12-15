import { execFileSync } from 'node:child_process';
import { cleanGitEnv, scopesIntersect, sha256 } from './schema.mjs';
import { extractCommitContractSurface } from './graph.mjs';
import { checkWriteFences } from './intent.mjs';
import { certifyStanding } from './probe.mjs';

export function checkOccCompatibility({ trunkChanges, candidateChange }) {
  const writes = trunkChanges.flatMap(change => change.writes ?? []);
  const contracts = new Map(trunkChanges.flatMap(change => Object.entries(change.contractHashes ?? {})));
  const intersect = keys => [...new Set(keys)].filter(key => scopesIntersect(key, writes)).sort();
  const readConflicts = intersect(candidateChange.reads);
  const writeConflicts = intersect(candidateChange.writes);
  const contractConflicts = Object.entries(candidateChange.contractHashes ?? {})
    .filter(([key, hash]) => contracts.has(key) && hash !== contracts.get(key))
    .map(([key]) => key).sort();
  const fastPath = !(readConflicts.length || writeConflicts.length || contractConflicts.length);
  return { fastPath, readConflicts, writeConflicts, contractConflicts };
}

const KERNEL_IDENTITY = {
  GIT_AUTHOR_NAME: 'Warp Kernel',
  GIT_AUTHOR_EMAIL: 'warp@local',
  GIT_COMMITTER_NAME: 'Warp Kernel',
  GIT_COMMITTER_EMAIL: 'warp@local',
};

function git(repoDir, args, extraEnv = {}) {
  const env = cleanGitEnv({ ...KERNEL_IDENTITY, ...extraEnv });
  return execFileSync('git', ['-c', 'user.name=Warp Kernel', '-c', 'user.email=warp@local', ...args],
    { cwd: repoDir, env, encoding: 'utf8', stdio: 'pipe' }).trim();
}

function isAncestor(repoDir, ancestor, descendant) {
  try {
    git(repoDir, ['merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

function treesOf(repoDir, shas) {
  return shas.length ? git(repoDir, ['rev-parse', ...shas.map(sha => sha + '^{tree}')]).split('\n') : [];
}

// A change is the whole range baseCommit..headCommit, never just its last commit.
const resolved = new Map();
function resolveChange(repoDir, change) {
  const head = String(change.headCommit ?? '');
  const base = change.baseCommit ? String(change.baseCommit) : head + '^1';
  if (!head || head.startsWith('-') || base.startsWith('-')) throw new RangeError('Invalid commit in change ' + change.id);
  const key = [repoDir, base, head].join('\0');
  if (!resolved.has(key)) {
    const [baseSha, headSha] = git(repoDir, ['rev-parse', base + '^{commit}', head + '^{commit}']).split('\n');
    if (!isAncestor(repoDir, baseSha, headSha)) {
      throw new RangeError('Change ' + change.id + ': baseCommit ' + baseSha + ' is not an ancestor of headCommit ' + headSha);
    }
    if (resolved.size >= 4096) resolved.clear();
    resolved.set(key, { baseSha, headSha });
  }
  return resolved.get(key);
}

// Apply the range base..head on top of `tip`. Only objects are written, even for a conflicting or
// abandoned trial. A merge commit takes its dates from `head`, so the same integration always
// yields the same SHA: a rebuilt chain is byte-identical to the chain that was admitted.
function applyRange(repoDir, tip, base, head, label) {
  if (base === tip) return head; // fast-forward: every commit of the range is kept as is
  let tree;
  try {
    tree = git(repoDir, ['merge-tree', '--write-tree', '--no-messages', '--merge-base=' + base, '--', tip, head]).split('\n')[0];
  } catch (error) {
    if (error.status === 1) return null; // textual conflict
    throw error;
  }
  const [authorDate, committerDate] = git(repoDir, ['show', '-s', '--format=%ad%n%cd', '--date=raw', head]).split('\n');
  return git(repoDir, ['commit-tree', tree, '-p', tip, '-m', 'Integrate ' + label],
    { ...KERNEL_IDENTITY, GIT_AUTHOR_DATE: authorDate, GIT_COMMITTER_DATE: committerDate });
}

function integrateChange(repoDir, tip, change) {
  const { baseSha, headSha } = resolveChange(repoDir, change);
  return applyRange(repoDir, tip, baseSha, headSha, change.id);
}

function integrate(repoDir, base, changes) {
  let tip = base;
  for (const change of changes) {
    tip = integrateChange(repoDir, tip, change);
    if (!tip) return null;
  }
  return tip;
}

// Every path whose content, mode or type differs between two commits, byte-exact and with a move on
// both sides: the same tree comparison as `runners.collectChangedFiles`, which this layer cannot import.
function changedPaths(repoDir, fromSha, toSha) {
  if (fromSha === toSha) return [];
  return execFileSync('git', ['diff-tree', '-r', '-z', '--no-renames', '--ignore-submodules=none', '--name-only', fromSha, toSha],
    { cwd: repoDir, env: cleanGitEnv(), encoding: 'utf8', stdio: 'pipe', maxBuffer: 2 ** 28 }).split('\0').filter(Boolean);
}

// Admission can reuse scans of immutable Git objects and retain the matching surfaces
// for OCC and pin updates. Contract policy itself is always read live.
export function checkContractSurfaces({ store, repoDir, claim, parentSha, integratedSha, writes },
  { readSurface = extractCommitContractSurface, matched } = {}) {
  const contracts = typeof store?.listContracts === 'function' ? store.listContracts() : [];
  if (!contracts.length) return { violations: [], contractHashes: {} };
  const violations = [];
  const hashes = new Map();
  for (const c of contracts) {
    const written = scopesIntersect(c.owns, writes);
    if (!written && !claim?.contracts?.includes(c.id)) continue;
    const after = readSurface(repoDir, integratedSha, c.owns);
    hashes.set(c.id, after.hash);
    const baseExports = written && (c.frozen !== false || claim?.allowContractUpdate)
      ? c.surfaceExports ?? readSurface(repoDir, c.pinnedSha ?? parentSha, c.owns).exports
      : null;
    const expectedHash = baseExports && sha256(baseExports);
    const changed = baseExports !== null && after.hash !== expectedHash;
    matched?.set(c.id, { contract: c, after, changed });
    if (!changed || claim?.allowContractUpdate) continue;

    const before = new Set(Object.entries(baseExports).flatMap(([file, names]) => names.map(name => `${file}:${name}`)));
    const actual = new Set(after.flatExports);
    violations.push({
      contractId: c.id, owns: c.owns, expectedHash, actualHash: after.hash,
      removedExports: [...before].filter(name => !actual.has(name)).sort(),
      addedExports: after.flatExports.filter(name => !before.has(name)),
    });
  }
  return { violations, contractHashes: Object.fromEntries(hashes) };
}

/**
 * Merge first, judge second. Overlapping declared write sets are only a hint: the change is refused
 * as `write-conflict` when git cannot merge it, and re-verified when the hint (or `alwaysVerifyMerge`
 * on any real merge) says the merged tree was never observed.
 *
 * Write fences are judged here too, on what the admission really adds to the candidate head: the
 * tree delta `parentSha -> integratedSha`, never the write set a change declares for itself. A range
 * of several commits, a merge inside it, an understated `writes` or a merge that carries an edit
 * along a rename cannot put a fenced path there. `policyCheck({ change, parentSha, integratedSha,
 * writes })` returns the violations (synchronously; none admits); by default it is the store's live
 * `denyWrites` decisions and the claim's `writeScope`, and `policyCheck: null` turns it off. A refusal
 * is `fence-violation` with the `violations`; `mergeOnly` says the change's own range crosses nothing
 * and only the merge onto a moved head does, which is a rebase and not the builder's fault.
 */
export async function admitToCandidateTrain({
  store, repoDir, change, trunkChanges = [], verifyRebasedFn, alwaysVerifyMerge = false, onAdmitTx, recordJournal = Boolean(onAdmitTx),
  policyCheck,
}) {
  const reject = (reason, detail = {}) => ({ admitted: false, newCandidateHead: null, zeroRetest: false, reason, ...detail });
  const blocked = () => ['QUARANTINE', 'RETIRED'].includes(store.getClaim(change.claimId)?.state);
  if (blocked()) return reject('claim-ineligible');
  const { candidateHead } = store.getFrontier();
  const { baseSha, headSha } = resolveChange(repoDir, change);
  const parentSha = candidateHead ?? baseSha;
  const commitSha = applyRange(repoDir, parentSha, baseSha, headSha, change.id);
  if (!commitSha) return reject('write-conflict');

  const policyEnabled = policyCheck !== null && policyCheck !== false;
  const checkContracts = policyEnabled && typeof store?.listContracts === 'function';
  const fenced = policyEnabled && (typeof policyCheck === 'function' || typeof store.listDecisions === 'function');
  const crossings = writes => {
    const violations = typeof policyCheck === 'function'
      ? policyCheck({ change, parentSha, integratedSha: commitSha, writes })
      : checkWriteFences(store, store.getClaim(change.claimId), writes);
    if (violations?.then) throw new TypeError('policyCheck must be synchronous');
    return violations ?? [];
  };
  const integratedWrites = fenced || checkContracts ? changedPaths(repoDir, parentSha, commitSha) : [];
  const refuseFenced = violations => reject('fence-violation', {
    violations,
    mergeOnly: commitSha !== headSha && crossings(changedPaths(repoDir, baseSha, headSha)).length === 0,
  });
  // Boundaries first: they are certain and cost no probe run.
  if (fenced) {
    const violations = crossings(integratedWrites);
    if (violations.length) return refuseFenced(violations);
  }

  const scans = new Map();
  const readSurface = (repo, sha, owns) => {
    const key = JSON.stringify([sha, owns]);
    if (!scans.has(key)) scans.set(key, extractCommitContractSurface(repo, sha, owns));
    return scans.get(key);
  };
  const inspectContracts = () => {
    const matched = new Map();
    if (!checkContracts) return { matched, contractHashes: {} };
    const claim = store.getClaim(change.claimId);
    const { violations, contractHashes } = checkContractSurfaces({
      store, repoDir, claim, parentSha, integratedSha: commitSha, writes: integratedWrites,
    }, { readSurface, matched });
    if (violations.length) {
      const mergeOnly = parentSha !== baseSha && checkContractSurfaces({
        store, repoDir, claim, parentSha: baseSha, integratedSha: headSha, writes: changedPaths(repoDir, baseSha, headSha),
      }, { readSurface }).violations.length === 0;
      return { refusal: reject('contract-drift', { violations, mergeOnly }) };
    }
    return { claim, matched, contractHashes };
  };
  const checked = inspectContracts();
  if (checked.refusal) return checked.refusal;

  // The builder observed headSha. Comparing two copies of the integrated hash would
  // miss a provider update, especially when trunkChanges has only path information.
  const observed = { ...checked.contractHashes, ...change.contractHashes };
  const moved = new Map();
  if (parentSha !== baseSha) {
    for (const [id, { contract, after }] of checked.matched) {
      const original = readSurface(repoDir, headSha, contract.owns).hash;
      if (original !== after.hash) {
        observed[id] = original;
        moved.set(id, after.hash);
      }
    }
  }
  const occ = checkOccCompatibility({
    trunkChanges: moved.size ? [...trunkChanges, { contractHashes: Object.fromEntries(moved) }] : trunkChanges,
    candidateChange: { ...change, contractHashes: observed },
  });
  const mustVerify = !occ.fastPath || (alwaysVerifyMerge && commitSha !== headSha);
  if (mustVerify) {
    const conflicts = [...new Set([...occ.readConflicts, ...occ.writeConflicts, ...occ.contractConflicts])].sort();
    if (await verifyRebasedFn({ commitSha, change, conflicts }) !== true) return reject('verification-failed');
  }
  const journal = recordJournal && typeof store.recordAdmission === 'function';
  const treeSha = journal ? treesOf(repoDir, [commitSha])[0] : null;
  return store.tx(() => {
    // Recheck eligibility under the write lock after any asynchronous merge verification.
    if (blocked()) return reject('claim-ineligible');
    // ... and the fences: one recorded while the merge was being verified binds this admission too.
    const violations = fenced ? crossings(integratedWrites) : [];
    if (violations.length) return refuseFenced(violations);
    const live = inspectContracts();
    if (live.refusal) return live.refusal;
    store.setCandidateHead(commitSha, candidateHead);
    if (live.claim?.allowContractUpdate) {
      for (const { contract, after, changed } of live.matched.values()) {
        if (!changed) continue;
        // A legacy SHA-only pin has no published export list on its first surface capture.
        const pinOnly = contract.pinnedSha && !contract.surfaceExports && !contract.exports?.length;
        store.putContract({
          ...contract, pinnedSha: commitSha, surfaceExports: after.exports, hash: after.hash,
          exports: pinOnly ? contract.exports : after.flatExports,
        });
      }
    }
    if (live.matched.size) {
      const stored = store.getChange?.(change.id);
      if (stored && typeof store.putChange === 'function') {
        store.putChange({ ...stored, contractHashes: { ...stored.contractHashes, ...live.contractHashes } });
      }
    }
    const admission = journal && store.recordAdmission({
      changeId: change.id, claimId: change.claimId, baseSha, parentSha, integratedSha: commitSha, treeSha,
    });
    const result = onAdmitTx?.({ integratedSha: commitSha, seq: admission?.seq ?? null });
    if (result?.then) throw new TypeError('onAdmitTx must be synchronous');
    return { admitted: true, newCandidateHead: commitSha, zeroRetest: !mustVerify };
  });
}

export { admitToCandidateTrain as admitCandidate };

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

// One transaction settles the frontier, every claim and (optionally) the candidate chain.
function settle({ store, repoDir, frontier, base, advancedTo, chain, culprits, deferred, sync }) {
  const quarantinedIds = [];
  const candidateHead = advancedTo ?? base;
  let survivors = null;
  if (sync) {
    const rows = store.listAdmissions({ unpromotedOnly: true });
    const upToDate = frontier.candidateHead === candidateHead && rows.length === chain.length && rows.every((row, index) =>
      row.changeId === chain[index].change.id && row.parentSha === chain[index].parentSha && row.integratedSha === chain[index].sha);
    if (!upToDate) {
      const trees = treesOf(repoDir, chain.map(entry => entry.sha));
      survivors = chain.map((entry, index) => ({
        changeId: entry.change.id,
        claimId: entry.change.claimId,
        baseSha: resolveChange(repoDir, entry.change).baseSha,
        parentSha: entry.parentSha,
        integratedSha: entry.sha,
        treeSha: trees[index],
      }));
    }
  }
  const unsettled = new Set([...culprits, ...deferred].map(change => change.claimId));
  store.tx(() => {
    if (advancedTo) store.setVerifiedHead(advancedTo, frontier.verifiedHead);
    else if (store.getFrontier().verifiedHead !== frontier.verifiedHead) throw new Error('Stale verified head');
    for (const change of culprits) {
      const claim = store.getClaim(change.claimId);
      if (!claim) continue;
      const state = claim.repairBudgetRemaining > 0 ? 'REPAIR' : 'QUARANTINE';
      store.transitionClaim(claim.id, state);
      if (state === 'QUARANTINE') quarantinedIds.push(change.id);
    }
    for (const change of deferred) {
      // Not this change's fault: it only lost the code it was stacked on. No budget is spent.
      const claim = store.getClaim(change.claimId);
      if (!claim || claim.state === 'QUARANTINE') continue;
      store.transitionClaim(claim.id, 'ARMED', {}, { spendBudget: false, cause: 'rebase' });
    }
    for (const { change } of chain) {
      if (!unsettled.has(change.claimId)) store.transitionClaim(change.claimId, 'LANDED', { provisionalAt: null });
    }
    if (survivors) {
      // A rejected change must not stay in the base the next builder starts from.
      store.replaceAdmissionsAfter({
        verifiedHead: frontier.verifiedHead,
        survivors,
        newCandidateHead: candidateHead,
        expectedCandidateHead: frontier.candidateHead,
      });
    }
  });
  return quarantinedIds;
}

async function advanceByDdmin({ store, repoDir, pendingChanges, batchVerifierFn, syncCandidate }) {
  const frontier = store.getFrontier();
  const base = frontier.verifiedHead ?? (pendingChanges.length ? resolveChange(repoDir, pendingChanges[0]).baseSha : null);
  const conflicts = [];
  const rejected = [];
  const deferred = [];
  const trials = new Map();

  // Memoize the SHA with the verdict so promotion always uses the exact tested object.
  async function evaluate(batch, phase = 'prefix') {
    const key = JSON.stringify(batch.map(change => change.id));
    if (!trials.has(key)) {
      const sha = integrate(repoDir, base, batch);
      const passed = sha !== null && await batchVerifierFn(batch, sha, phase);
      trials.set(key, { sha, passed });
    }
    return trials.get(key);
  }

  let remaining = pendingChanges;
  let advancedTo = null;
  while (remaining.length) {
    const result = await evaluate(remaining, 'tip');
    if (result.passed) {
      advancedTo = result.sha;
      break;
    }
    const faults = await ddminFaults(remaining, async batch => (await evaluate(batch)).passed);
    // A set git cannot even merge was never run: nothing was observed red, so nobody is blamed.
    const merges = (await evaluate(faults)).sha !== null;
    conflicts.push({ changeIds: faults.map(change => change.id), reason: merges ? 'verification-failed' : 'write-conflict' });
    (merges ? rejected : deferred).push(...faults);
    remaining = remaining.filter(change => !faults.includes(change));
  }

  const sync = syncCandidate && pendingChanges.length > 0;
  const chain = [];
  if (sync) {
    let tip = base;
    for (const change of remaining) {
      const sha = integrateChange(repoDir, tip, change);
      chain.push({ change, parentSha: tip, sha });
      tip = sha;
    }
  } else {
    for (const change of remaining) chain.push({ change });
  }
  const quarantinedIds = settle({ store, repoDir, frontier, base, advancedTo, chain, culprits: rejected, deferred, sync });
  return {
    advancedTo,
    promotedIds: remaining.map(change => change.id),
    quarantinedIds,
    deferredRebaseIds: deferred.map(change => change.id),
    conflicts,
  };
}

// The admissions journal already holds the SHA of every prefix; use it when it describes exactly
// the pending changes, in admission order, from the verified head up to the candidate head.
function journaledChain(store, frontier, pendingChanges) {
  if (typeof store.listAdmissions !== 'function') return null;
  const rows = store.listAdmissions({ unpromotedOnly: true });
  const byId = new Map(pendingChanges.map(change => [change.id, change]));
  if (rows.length === 0 || rows.length !== pendingChanges.length || byId.size !== rows.length) return null;
  let parent = frontier.verifiedHead ?? rows[0].parentSha;
  const chain = [];
  for (const row of rows) {
    const change = byId.get(row.changeId);
    if (!change || row.parentSha !== parent) return null;
    chain.push({ change, parentSha: row.parentSha, sha: row.integratedSha });
    parent = row.integratedSha;
  }
  return parent === frontier.candidateHead ? chain : null;
}

/**
 * Ordered prefix bisection. Every prefix of the admission order is a state the candidate head
 * really went through, so it always integrates and contains whatever a later change was stacked
 * on. One red train costs about log2(N) verifier runs and evicts one change: the first whose
 * arrival turns a green prefix red. Changes that only stop applying because of an eviction are
 * handed back for a rebase without blame, and a train with no green prefix at all blames nobody.
 */
async function advanceByBisection({ store, repoDir, pendingChanges, batchVerifierFn, syncCandidate }) {
  const frontier = store.getFrontier();
  const conflicts = [];
  const culprits = [];
  const deferred = [];
  const removed = []; // { id, sha }: every entry taken out of the chain, with the SHA it had there

  let chain = journaledChain(store, frontier, pendingChanges);
  const base = frontier.verifiedHead ?? chain?.[0].parentSha
    ?? (pendingChanges.length ? resolveChange(repoDir, pendingChanges[0]).baseSha : null);
  if (!chain) {
    chain = [];
    let tip = base;
    for (const change of pendingChanges) {
      const sha = integrateChange(repoDir, tip, change);
      if (sha === null) {
        deferred.push(change);
        conflicts.push({ changeIds: [change.id], reason: 'rebase' });
        continue;
      }
      chain.push({ change, parentSha: tip, sha });
      tip = sha;
    }
  }

  // A prefix SHA fixes both the tree and the changes in it, so a verdict is reusable across rounds.
  const verdicts = new Map();
  async function green(length, phase = 'prefix') {
    if (length === 0) return true; // the verified head itself
    const sha = chain[length - 1].sha;
    if (!verdicts.has(sha)) {
      verdicts.set(sha, await batchVerifierFn(chain.slice(0, length).map(entry => entry.change), sha, phase));
    }
    return verdicts.get(sha);
  }

  let known = 0; // chain[0, known) is green
  let baseObserved = false;
  while (chain.length > known) {
    if (await green(chain.length, 'tip')) break; // the first check is the candidate head itself
    let lo = known;
    let hi = chain.length;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (await green(mid)) lo = mid;
      else hi = mid;
    }
    if (lo === 0 && !baseObserved) {
      // Blaming the first change says "the verified head is green and this change turned it red".
      // Observe the first half of that sentence before acting on the second.
      baseObserved = true;
      if (await batchVerifierFn([], base, 'base') !== true) {
        // The verifier wants something the verified head does not have, so its verdicts are not
        // ordered along the chain. The newest prefix that is green on its own is still a witness:
        // the change right after it turned a green tree red.
        lo = -1;
        for (let length = chain.length - 1; length > 0 && lo < 0; length--) {
          if (await green(length)) lo = length;
        }
        if (lo < 0) {
          // Nothing was ever green: there is no witness against anyone. Touch nothing.
          return {
            advancedTo: null,
            promotedIds: [],
            quarantinedIds: [],
            deferredRebaseIds: [],
            conflicts: [...conflicts, { changeIds: [], reason: 'base-red' }],
          };
        }
        hi = lo + 1;
      }
    }
    known = lo;
    const culprit = chain[hi - 1];
    // A change built on top of something already taken out cannot be judged on what is left of it.
    const lostBase = removed.find(gone => isAncestor(repoDir, gone.sha, resolveChange(repoDir, culprit.change).baseSha));
    if (lostBase) {
      deferred.push(culprit.change);
      conflicts.push({ changeIds: [culprit.change.id], reason: 'rebase', dependsOn: lostBase.id });
    } else {
      culprits.push(culprit.change);
      conflicts.push({ changeIds: [culprit.change.id], reason: 'verification-failed' });
    }
    removed.push({ id: culprit.change.id, sha: culprit.sha });

    // Replay what came after it; a change that no longer applies was textually stacked on it.
    let tip = lo === 0 ? base : chain[lo - 1].sha;
    const kept = [];
    for (const entry of chain.slice(hi)) {
      const sha = applyRange(repoDir, tip, entry.parentSha, entry.sha, entry.change.id);
      if (sha === null) {
        deferred.push(entry.change);
        conflicts.push({ changeIds: [entry.change.id], reason: 'rebase', dependsOn: culprit.change.id });
        removed.push({ id: entry.change.id, sha: entry.sha });
        continue;
      }
      kept.push({ change: entry.change, parentSha: tip, sha });
      tip = sha;
    }
    chain = [...chain.slice(0, lo), ...kept];
  }

  const advancedTo = chain.length ? chain.at(-1).sha : null;
  const sync = syncCandidate && pendingChanges.length > 0;
  const quarantinedIds = settle({ store, repoDir, frontier, base, advancedTo, chain, culprits, deferred, sync });
  return {
    advancedTo,
    promotedIds: chain.map(entry => entry.change.id),
    quarantinedIds,
    deferredRebaseIds: deferred.map(change => change.id),
    conflicts,
  };
}

/**
 * `isolationMode: 'ddmin'` (default) minimises a failing subset and rejects all of it.
 * `isolationMode: 'bisect'` walks the admission order instead (see advanceByBisection).
 * `syncCandidate` also moves the candidate head and the admissions journal onto the surviving chain.
 */
export async function advanceVerifiedTrain({
  store, repoDir, pendingChanges, batchVerifierFn, isolationMode = 'ddmin', syncCandidate = false,
}) {
  if (!['bisect', 'ddmin'].includes(isolationMode)) throw new RangeError('Unsupported isolationMode: ' + isolationMode);
  const advance = isolationMode === 'bisect' ? advanceByBisection : advanceByDdmin;
  let preferClaimIds = [];
  // Abort even nested ddmin trials before settle can move a frontier or charge any claim.
  const unknown = new Error('verification-unknown');
  async function verify(batch, sha, phase) {
    const result = await batchVerifierFn(batch, sha, { phase, preferClaimIds, failFast: phase === 'prefix' });
    if (typeof result === 'boolean') return result;
    if (result?.verdict !== 'PASS' && result?.verdict !== 'FAIL') {
      store.appendEvent?.('train.verification_unknown', {
        phase, sha, unknownClaimIds: result?.unknownClaimIds ?? [], spendBudget: false, cause: 'infra',
      });
      throw unknown;
    }
    if (phase === 'tip') preferClaimIds = result.failedClaimIds ?? [];
    return result.verdict === 'PASS';
  }
  try {
    return await advance({ store, repoDir, pendingChanges, batchVerifierFn: verify, syncCandidate });
  } catch (err) {
    if (err !== unknown) throw err;
    return {
      advancedTo: null, infraBlocked: true, promotedIds: [], quarantinedIds: [], deferredRebaseIds: [],
      conflicts: [{ changeIds: [], reason: 'verification-unknown' }],
    };
  }
}

// Promoted admissions were settled above. Unpromoted admissions still belong to the next train.
export async function settleProvisionalClaims({ store, repoDir, advancedTo, jobs = 4 }) {
  const pendingIds = () => new Set(store.listAdmissions({ unpromotedOnly: true }).map(row => row.claimId));
  const pending = pendingIds();
  const claims = advancedTo ? store.listClaims().filter(c =>
    (c.state === 'PROVEN' && !pending.has(c.id)) || (c.state === 'MOOT' && c.provisionalAt)) : [];
  const { failedClaimIds, unknownClaimIds } = await certifyStanding({ store, repoDir, commitSha: advancedTo, claims, jobs });
  const landedClaimIds = [], retainedMootClaimIds = [], evictedClaimIds = [];
  store.tx(() => {
    // A claim can be edited or admitted while its probes run. Leave changed obligations for the next pass.
    const skip = pendingIds();
    for (const id of unknownClaimIds) skip.add(id);
    for (const claim of claims) {
      if (skip.has(claim.id) || sha256(store.getClaim(claim.id)) !== sha256(claim)) continue;
      if (failedClaimIds.includes(claim.id)) {
        store.transitionClaim(claim.id, 'ARMED', { provisionalAt: null }, { spendBudget: false, cause: 'provisional-evicted' });
        evictedClaimIds.push(claim.id);
      } else {
        const moot = claim.state === 'MOOT';
        store.transitionClaim(claim.id, moot ? 'MOOT' : 'LANDED', { provisionalAt: null });
        (moot ? retainedMootClaimIds : landedClaimIds).push(claim.id);
      }
    }
  });
  return { landedClaimIds, retainedMootClaimIds, evictedClaimIds, unknownClaimIds };
}
