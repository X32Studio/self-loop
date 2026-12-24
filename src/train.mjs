import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { ISOLATED_CLAIM_STATES, cleanGitEnv, collectCommitChangedPaths, isIndependentVendor, isTestFilePath as isTest, normalizeScopePath, readBlobs, scopesIntersect, sha256 } from './schema.mjs';
import * as debtMod from './debt.mjs';
import { isCleanupClaim } from './cluster.mjs';
import { lex, extractCommitContractSurface, diffSurfaceSignatures } from './graph.mjs';
import { checkWriteFences } from './intent.mjs';
import { evaluateProbe, certifyStanding, detectLockfileEpochFloor, probeProfile } from './probe.mjs';
export { formatClaimCommitMessage, validateCommitShape } from './schema.mjs';

export function isContestedChange(store, change) {
  if (!change) return false;
  const claim = store.getClaim?.(change.claimId);
  if (claim && ISOLATED_CLAIM_STATES.has(claim.state)) return false;
  if (claim && claim.state === 'CONTESTED') return true;
  const challenges = store.listChallenges?.(change.claimId) ?? [];
  return challenges.some((x) => x.disposition === 'CONTESTED' && x.candidateSha === change.headCommit);
}

export function partitionContestedChanges(store, pendingChanges, { requireReview = false } = {}) {
  const latestByClaim = new Map(pendingChanges.map((ch) => [ch.claimId, ch]));
  const isolatedClaimIds = new Set();
  const contestedClaimIds = new Set();
  for (const [claimId, ch] of latestByClaim) {
    if (ISOLATED_CLAIM_STATES.has(store.getClaim?.(claimId)?.state)) isolatedClaimIds.add(claimId);
    else if (isContestedChange(store, ch)) contestedClaimIds.add(claimId);
  }
  const isolatedChanges = pendingChanges.filter((ch) => isolatedClaimIds.has(ch.claimId));
  const contestedChanges = pendingChanges.filter((ch) => contestedClaimIds.has(ch.claimId));
  const eligibleChanges = pendingChanges.filter((ch) => !isolatedClaimIds.has(ch.claimId) && !contestedClaimIds.has(ch.claimId));
  const latestChanges = eligibleChanges.filter((ch) => latestByClaim.get(ch.claimId)?.id === ch.id);
  const isBlocking = (x) => x.disposition === 'BLOCK' || x.disposition === 'CONTESTED';
  const unresolvedChallenges = [];
  const unreviewedChanges = [];
  for (const ch of latestChanges) {
    const challenges = store.listChallenges?.(ch.claimId) ?? [];
    for (const x of challenges) {
      if (x.candidateSha === ch.headCommit && isBlocking(x) && (requireReview || x.pillar === 'sham-verification')) {
        unresolvedChallenges.push({
          changeId: ch.id, claimId: ch.claimId, challengeId: x.id, disposition: x.disposition,
          pillar: x.pillar ?? null, evidence: x.evidence ?? null, notes: x.notes ?? '',
        });
      }
    }
    if ((requireReview || challenges.some((x) => x.pillar === 'sham-verification' && isBlocking(x)))
        && !challenges.some((x) => x.candidateSha === ch.headCommit && x.disposition === 'NOTE'
          && !x.pillar && !x.evidence && isIndependentVendor(x.proberVendor, ch.builderVendor ?? ch.vendor ?? null))) {
      unreviewedChanges.push({ changeId: ch.id, claimId: ch.claimId });
    }
  }
  return {
    eligibleChanges, contestedChanges, contestedClaimIds, isolatedChanges, isolatedClaimIds,
    latestChanges, unresolvedChallenges, unreviewedChanges,
  };
}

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
  GIT_AUTHOR_NAME: 'Self-Loop Kernel',
  GIT_AUTHOR_EMAIL: 'self-loop@local',
  GIT_COMMITTER_NAME: 'Self-Loop Kernel',
  GIT_COMMITTER_EMAIL: 'self-loop@local',
};

function git(repoDir, args, extraEnv = {}) {
  const env = cleanGitEnv({ ...KERNEL_IDENTITY, ...extraEnv });
  return execFileSync('git', ['-c', 'user.name=Self-Loop Kernel', '-c', 'user.email=self-loop@local', ...args],
    { cwd: repoDir, env, encoding: 'utf8', stdio: 'pipe', maxBuffer: 64 << 20 }).trim();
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

const flatSurface = (surface) => Object.entries(surface ?? {}).flatMap(([file, names]) => names.map((name) => `${file}:${name}`)).sort();
export function contractDrift(repoDir, contract, commitSha, readSurface = extractCommitContractSurface, matched, parent, compare = true) {
  const withSigs = Boolean(contract.surfaceSignatures);
  const actual = readSurface(repoDir, commitSha, contract.owns, { includeSignatures: withSigs });
  const ref = contract.pinnedSha ?? parent;
  const pinnedSurf = !compare ? null : contract.surfaceExports
    ? { exports: contract.surfaceExports, ...(withSigs ? { signatures: contract.surfaceSignatures } : {}) }
    : (ref ? readSurface(repoDir, ref, contract.owns, { includeSignatures: withSigs }) : null);
  const pinned = pinnedSurf?.exports ?? null;
  const before = flatSurface(pinned);
  const expectedHash = pinned ? sha256(withSigs ? { exports: pinned, signatures: pinnedSurf.signatures ?? {} } : pinned) : null;
  const drifted = Boolean(pinned) && expectedHash !== actual.hash;
  matched?.set(contract.id, { contract, after: actual, changed: drifted });
  const changedSignatures = withSigs && pinnedSurf ? diffSurfaceSignatures(pinnedSurf.signatures, actual.signatures) : [];
  return {
    contractId: contract.id, owns: contract.owns,
    ...(!parent ? { frozen: contract.frozen !== false, pinnedSha: contract.pinnedSha, pinned: Boolean(pinned) } : {}),
    expectedHash, actualHash: actual.hash, drifted,
    removedExports: before.filter((name) => !actual.flatExports.includes(name)),
    addedExports: pinned ? actual.flatExports.filter((name) => !before.includes(name)) : [],
    ...(changedSignatures.length ? { changedSignatures } : {}),
  };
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
    const compare = written && (c.frozen !== false || !!claim?.allowContractUpdate);
    const { drifted, ...diff } = contractDrift(repoDir, c, integratedSha, readSurface, matched, parentSha, compare);
    hashes.set(c.id, diff.actualHash);
    if (drifted && !claim?.allowContractUpdate) violations.push(diff);
  }
  return { violations, contractHashes: Object.fromEntries(hashes) };
}

const targets = claim => [].concat(claim?.retire ?? claim?.retires ?? claim?.retireTargets ?? []).filter(Boolean);
const probesFor = (store, claim) => claim.requiredProbeIds.map(id => store.getProbe(id));
const probeOracle = (store, id) => {
  let p = store.getProbe(id);
  const seen = new Set();
  while (p?.supersedes && !seen.has(p.id)) {
    seen.add(p.id);
    const prev = store.getProbe(p.supersedes);
    if (prev?.supersededBy !== p.id) break;
    p = prev;
  }
  return p && [p.id, p.command, p.cwd, p.reads, p.pinnedOracleSha, p.pinnedPaths, p.ratchet, p.holdout, p.surface, p.twinCassette];
};

function cleanupSeal(store, claim) {
  if (!isCleanupClaim(claim) && !claim?.bad) return null;
  const { subtract, consolidate, bad, minTokens, mutate, allowClone, writeScope } = claim;
  return sha256({ subtract, consolidate, bad, minTokens, mutate, allowClone, writeScope,
    retire: targets(claim), probes: (claim.requiredProbeIds ?? []).map(id => probeOracle(store, id)) });
}

function activeSealedRows(store) {
  const latest = new Map();
  for (const row of store.listAdmissions?.({ unpromotedOnly: true }) ?? []) {
    const cl = store.getClaim?.(row.claimId);
    if (!cl || ISOLATED_CLAIM_STATES.has(cl.state)) continue;
    latest.set(row.claimId, row);
  }
  return latest;
}

// Only changed blobs are needed for pending retirements and the pre-sensor fallback.
function changedBlobs(repoDir, baseSha, headSha) {
  const raw = git(repoDir, ['diff', '--raw', '--no-abbrev', '--no-renames', '-z', baseSha, headSha, '--']).split('\0');
  const changes = [], ids = new Set();
  for (let i = 0; raw[i]; i += 2) {
    const [from, to, a, b] = raw[i].slice(1).split(' ');
    if (from.startsWith('100')) ids.add(a);
    if (to.startsWith('100')) ids.add(b);
    changes.push({ file: raw[i + 1], a, b, deleted: to === '000000' });
  }
  const blobs = readBlobs(repoDir, ids);
  const tokens = (file, id) => lex(blobs.get(id) ?? '', path.posix.extname(file)).tokens;
  return changes.map(row => ({ ...row, before: tokens(row.file, row.a), after: tokens(row.file, row.b) }));
}

function retiredLeak(changes, retired, requireRemoval = false) {
  for (const target of retired) {
    const [file, name] = target.split('#');
    const owned = changes.find(row => row.file === file);
    const symbol = name ?? (!owned && /^[\w$]+$/.test(file) ? file : null);
    if (!symbol) {
      if (requireRemoval ? !owned?.deleted : owned && !owned.deleted) return target;
      continue;
    }
    const mentions = tokens => tokens.filter(t => t === symbol || (/^['"`]/.test(t) && t.slice(1, -1) === symbol)).length;
    if (requireRemoval && !changes.some(row => (!name || file === row.file) && mentions(row.before) && !mentions(row.after))) return target;
    if (changes.some(row => mentions(row.after) > mentions(row.before))) return target;
  }
  return null;
}

function lexicalDelta(changes) {
  const delta = { netSrcTokens: 0, netTestTokens: 0, regexDelta: 0, dualTrackFiles: [] };
  for (const { file, before, after } of changes) {
    const n = after.length - before.length;
    delta[isTest(file) ? 'netTestTokens' : 'netSrcTokens'] += n;
    if (n > 0) delta.dualTrackFiles.push(file);
    const regexes = tokens => tokens.filter(t => t === '/regex/').length;
    delta.regexDelta += regexes(after) - regexes(before);
  }
  return delta;
}

const defaultGate = debtMod.evaluateEntropyGate;
async function probeVerdict(store, repoDir, probe, commitSha) {
  // A narrow declared read set cannot establish a historical counterexample.
  const { receipt, flakyQuarantined } = await evaluateProbe({ store, repoDir, commitSha, probe: { ...probe, reads: [] } });
  return flakyQuarantined || receipt.setupFailed ? 'UNKNOWN' : receipt.verdict;
}

async function witnessFailure(store, repoDir, claim, parent, head) {
  if (!claim?.subtract && !claim?.bad) return null;
  const probes = probesFor(store, claim);
  if (!probes.length || probes.some(p => !p || p.flaky)) return claim.bad ? 'missed-witness' : 'subtraction-vacuous';
  if (!claim.bad) {
    const trivial = p => {
      if (p.reads.length) return false;
      const command = p.command.replace(/^(?:ba)?sh -c (['"])(.*)\1$/, '$2');
      return command.split(/&&|;|\n/).every(part =>
        /^(?:(?:(?:\/usr)?\/bin\/)?true|:|exit\s+0|node -e ['"]process\.exit\(0\)['"])?$/.test(part.trim()));
    };
    return probes.every(trivial) ? 'subtraction-vacuous' : null;
  }
  const bad = claim.bad;
  if (!/^[a-f0-9]{7,64}$/i.test(bad)) return 'missed-witness';
  try {
    if (!isAncestor(repoDir, bad, parent)) return 'missed-witness';
  } catch { return 'missed-witness'; }
  const writes = new Set(collectCommitChangedPaths(repoDir, parent, head));
  const changed = collectCommitChangedPaths(repoDir, bad, parent);
  if (!changed.some(f => !isTest(f) && writes.has(f))) return 'missed-witness';
  for (const probe of probes) {
    if (await probeVerdict(store, repoDir, probe, bad) === 'FAIL'
        && await probeVerdict(store, repoDir, probe, head) === 'PASS') return null;
  }
  return 'missed-witness';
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
export async function admitToCandidateTrain(options) {
  const plan = await prepareAdmission(options);
  return plan.publish ? options.store.tx(plan.publish) : plan;
}

async function prepareAdmission({
  store, repoDir, change, trunkChanges = [], verifyRebasedFn, alwaysVerifyMerge = false, onAdmitTx, recordJournal = Boolean(onAdmitTx),
  policyCheck, entropyGateFn = defaultGate, candidateHead = store.getFrontier().candidateHead, retired = [],
}) {
  const reject = (reason, detail = {}) => ({ admitted: false, newCandidateHead: null, zeroRetest: false, reason, ...detail });
  const blocked = () => ISOLATED_CLAIM_STATES.has(store.getClaim(change.claimId)?.state);
  if (blocked()) return reject('claim-ineligible');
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
  const integratedWrites = fenced || checkContracts ? collectCommitChangedPaths(repoDir, parentSha, commitSha) : [];
  const refuseFenced = violations => reject('fence-violation', {
    violations,
    mergeOnly: commitSha !== headSha && crossings(collectCommitChangedPaths(repoDir, baseSha, headSha)).length === 0,
  });
  // Boundaries first: they are certain and cost no probe run.
  if (fenced) {
    const violations = crossings(integratedWrites);
    if (violations.length) return refuseFenced(violations);
  }

  const scans = new Map();
  const readSurface = (repo, sha, owns, opts) => {
    const withSigs = Boolean(opts?.includeSignatures);
    const key = JSON.stringify([sha, owns, withSigs]);
    if (!scans.has(key)) scans.set(key, extractCommitContractSurface(repo, sha, owns, { includeSignatures: withSigs }));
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
        store, repoDir, claim, parentSha: baseSha, integratedSha: headSha, writes: collectCommitChangedPaths(repoDir, baseSha, headSha),
      }, { readSurface }).violations.length === 0;
      return { refusal: reject('contract-drift', { violations, mergeOnly }) };
    }
    return { claim, matched, contractHashes };
  };
  const checked = inspectContracts();
  if (checked.refusal) return checked.refusal;

  const subject = store.getClaim(change.claimId);
  const seal = cleanupSeal(store, subject);
  for (const [claimId, row] of activeSealedRows(store)) {
    if (claimId === change.claimId) continue;
    const prior = store.getClaim(claimId);
    if (row.cleanupSeal && row.cleanupSeal !== cleanupSeal(store, prior)) return reject('witness-drift');
    retired.push(...targets(prior));
  }
  if (retired.length) {
    const leak = retiredLeak(changedBlobs(repoDir, parentSha, commitSha), retired);
    if (leak) return reject('pending-retirement', { detail: 'Reintroduced pending retirement: ' + leak });
  }
  const kernelGate = await defaultGate(repoDir, { baseSha: parentSha, headSha: commitSha, claim: subject, stateDir: store.rootDir });
  if (!kernelGate.ok) return reject(kernelGate.reason, {
    violations: kernelGate.violations, detail: kernelGate.detail || kernelGate.violations?.map(v => v.detail).join('\n') || kernelGate.reason,
  });
  if (typeof entropyGateFn === 'function' && entropyGateFn !== defaultGate) {
    const extraGate = await entropyGateFn(repoDir, { baseSha: parentSha, headSha: commitSha, claim: subject, stateDir: store.rootDir });
    if (!extraGate.ok) return reject(extraGate.reason, {
      violations: extraGate.violations, detail: extraGate.detail || extraGate.violations?.map(v => v.detail).join('\n') || extraGate.reason,
    });
  }
  const failure = await witnessFailure(store, repoDir, subject, parentSha, commitSha);
  if (failure) return reject(failure, { detail: failure });

  // The builder observed headSha. Comparing two copies of the integrated hash would
  // miss a provider update, especially when trunkChanges has only path information.
  const observed = { ...checked.contractHashes, ...change.contractHashes };
  const moved = new Map();
  if (parentSha !== baseSha) {
    for (const [id, { contract, after }] of checked.matched) {
      const original = readSurface(repoDir, headSha, contract.owns, contract.surfaceSignatures ? { includeSignatures: true } : undefined).hash;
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
  const journal = (recordJournal || seal) && typeof store.recordAdmission === 'function';
  const treeSha = journal ? treesOf(repoDir, [commitSha])[0] : null;
  return { commitSha, publish() {
    // Recheck eligibility under the write lock after any asynchronous merge verification.
    if (blocked()) return reject('claim-ineligible');
    // ... and the fences: one recorded while the merge was being verified binds this admission too.
    const violations = fenced ? crossings(integratedWrites) : [];
    if (violations.length) return refuseFenced(violations);
    const live = inspectContracts();
    if (live.refusal) return live.refusal;
    if (seal !== cleanupSeal(store, store.getClaim(change.claimId))) return reject('witness-drift');
    store.setCandidateHead(commitSha, candidateHead);
    if (live.claim?.allowContractUpdate) {
      for (const { contract, after, changed } of live.matched.values()) {
        if (!changed) continue;
        store.putContract({
          ...contract, pinnedSha: commitSha, surfaceExports: after.exports, hash: after.hash, exports: after.flatExports,
          ...(after.signatures ? { surfaceSignatures: after.signatures } : {}),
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
      changeId: change.id, claimId: change.claimId, baseSha, parentSha, integratedSha: commitSha, treeSha, cleanupSeal: seal,
    });
    const result = onAdmitTx?.({ integratedSha: commitSha, seq: admission?.seq ?? null });
    if (result?.then) throw new TypeError('onAdmitTx must be synchronous');
    return { admitted: true, newCandidateHead: commitSha, zeroRetest: !mustVerify };
  } };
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

class CleanupRefusal extends Error {
  constructor(change, reason) {
    super(reason);
    this.changeId = change.id;
  }
}

async function verifyCuts(store, repoDir, chain, advancedTo, journal) {
  const latestByClaim = new Map(chain.map((entry) => [entry.change.claimId, entry]));
  for (const { change, parentSha, sha } of chain) {
    if (latestByClaim.get(change.claimId)?.change.id !== change.id) continue;
    const row = journal.get(change.id);
    const claim = store.getClaim(change.claimId);
    const seal = cleanupSeal(store, claim);
    if ((row?.cleanupSeal ?? null) !== seal) throw new CleanupRefusal(change, 'witness-drift');
    if (!seal) continue;
    // Reprice the cut on the surviving prefix. A sibling's growth or deletion
    // cannot change the credit earned by this cleanup.
    const gate = await defaultGate(repoDir, { baseSha: parentSha, headSha: sha, claim, stateDir: store.rootDir });
    if (!gate.ok) throw new CleanupRefusal(change, gate.reason);
    if (row.parentSha !== parentSha || row.integratedSha !== sha) {
      const failure = await witnessFailure(store, repoDir, claim, parentSha, sha);
      if (failure) throw new CleanupRefusal(change, failure);
    }
    if (sha !== advancedTo) {
      const own = chain.filter((e) => e.change.claimId === change.claimId);
      const later = changedBlobs(repoDir, sha, advancedTo);
      if (retiredLeak(later, targets(claim))) throw new CleanupRefusal(change, 'pending-retirement');
      const writes = new Set(own.flatMap((e) => collectCommitChangedPaths(repoDir, e.parentSha, e.sha)));
      if (claim.subtract && later.some(row => writes.has(row.file))) {
        // Do not let a subsequent edit silently undo a cut with no named retirement.
        const finalDelta = lexicalDelta(changedBlobs(repoDir, own[0].parentSha, advancedTo).filter(row => writes.has(row.file)));
        const net = [...writes].some(f => !isTest(f)) ? finalDelta.netSrcTokens : finalDelta.netTestTokens;
        if (net >= 0) throw new CleanupRefusal(change, 'subtraction-violated');
      }
    }
    for (const probe of probesFor(store, claim)) {
      if (await probeVerdict(store, repoDir, probe, advancedTo) !== 'PASS') throw new CleanupRefusal(change, 'missed-witness');
    }
  }
}

// One transaction settles the frontier, every claim and (optionally) the candidate chain.
async function settle({ store, repoDir, frontier, base, advancedTo, chain, culprits, deferred, sync }) {
  const quarantinedIds = [];
  const candidateHead = advancedTo ?? base;
  const rows = store.listAdmissions?.({ unpromotedOnly: true }) ?? [];
  const journal = new Map(rows.map(row => [row.changeId, row]));
  await verifyCuts(store, repoDir, chain, advancedTo, journal);
  const wave = advancedTo && store.recordWaveEntropy ? { baseSha: base, headSha: advancedTo } : null;
  let survivors = null;
  if (sync) {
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
        cleanupSeal: journal.get(entry.change.id)?.cleanupSeal,
      }));
    }
  }
  const unsettled = new Set([...culprits, ...deferred].map(change => change.claimId));
  const latestInChain = new Map(chain.map(entry => [entry.change.claimId, entry.change]));
  store.tx(() => {
    for (const change of latestInChain.values()) {
      if ((journal.get(change.id)?.cleanupSeal ?? null) !== cleanupSeal(store, store.getClaim(change.claimId))) {
        throw new CleanupRefusal(change, 'witness-drift');
      }
    }
    if (wave) store.recordWaveEntropy(wave);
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
      if (unsettled.has(change.claimId)) continue;
      if (isContestedChange(store, change) || ISOLATED_CLAIM_STATES.has(store.getClaim?.(change.claimId)?.state)) continue;
      store.transitionClaim(change.claimId, 'LANDED', { provisionalAt: null });
    }
    if (advancedTo) {
      const landed = new Set(chain.map(entry => entry.change.claimId));
      for (const finding of store.listAuditFindings?.({ status: 'CLAIMED' }) ?? []) {
        if (landed.has(finding.claimId) && store.getClaim(finding.claimId).state === 'LANDED') {
          store.settleAuditFinding(finding.id, { claimId: finding.claimId, verifiedSha: advancedTo });
        }
      }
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
  if (sync || remaining.some(change => cleanupSeal(store, store.getClaim(change.claimId)))) {
    let tip = base;
    for (const change of remaining) {
      const sha = integrateChange(repoDir, tip, change);
      chain.push({ change, parentSha: tip, sha });
      tip = sha;
    }
  } else {
    for (const change of remaining) chain.push({ change });
  }
  const quarantinedIds = await settle({ store, repoDir, frontier, base, advancedTo, chain, culprits: rejected, deferred, sync });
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

// Thrown by the verifier wrapper: it aborts every nested trial before settle can move a frontier or charge any claim.
const VERIFICATION_UNKNOWN = new Error('verification-unknown');

/**
 * Ordered prefix bisection. Every prefix of the admission order is a state the candidate head
 * really went through, so it always integrates and contains whatever a later change was stacked
 * on. One red train costs about log2(N) verifier runs and evicts one change: the first whose
 * arrival turns a green prefix red. Changes that only stop applying because of an eviction are
 * handed back for a rebase without blame, and a train with no green prefix at all blames nobody.
 *
 * The tip is certified in full; a prefix is only searched for what the tip was red on (`redTip`,
 * kept by the verifier wrapper). The two verdicts answer different questions, so every tree that
 * gets promoted is one a tip certification passed. Two things narrow the search before it halves:
 * the lockfile epoch of the host install is its floor (below it nothing can be observed, so a red
 * floor blocks the train without blaming anyone), and the change that owns or writes what the red
 * witnesses read is tried first, with its predecessor: two runs convict it.
 */
async function advanceByBisection({
  store, repoDir, pendingChanges, batchVerifierFn, syncCandidate, redTip = { claimIds: [], failures: [] }, epochFloor = null,
}) {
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

  const admissionConflicts = [...conflicts];
  // A prefix SHA fixes both the tree and the changes in it, so a verdict is reusable across rounds:
  // for the question it answered. A prefix verdict is about one red set and never certifies a tip.
  const verdicts = new Map();
  async function green(length, phase = 'prefix') {
    if (length === 0) return true; // the verified head itself
    const sha = chain[length - 1].sha;
    const key = [phase, phase === 'tip' ? '' : JSON.stringify([...redTip.claimIds].sort()), sha].join('\0');
    if (!verdicts.has(key)) {
      verdicts.set(key, await batchVerifierFn(chain.slice(0, length).map(entry => entry.change), sha, phase));
    }
    return verdicts.get(key);
  }

  // The newest change in chain(lo, hi] that owns a red claim, else the newest whose tree delta
  // touches what the red witnesses declare: the claims' scope and the reads of their red probes.
  function suspect(lo, hi) {
    const red = new Set(redTip.claimIds);
    for (let s = hi; s > lo; s--) if (red.has(chain[s - 1].change.claimId)) return s;
    const closure = [...red].flatMap(id => {
      const claim = store.getClaim?.(id);
      const witnessed = redTip.failures.filter(failure => failure.claimId === id).map(failure => failure.probeId);
      const probeIds = witnessed.length ? witnessed : claim?.requiredProbeIds ?? [];
      return [...(claim?.scope ?? []), ...probeIds.flatMap(probeId => store.getProbe?.(probeId)?.reads ?? [])];
    }).filter(pattern => normalizeScopePath(pattern) !== '*'); // the whole tree singles out nobody
    if (!closure.length) return 0;
    for (let s = hi; s > lo; s--) {
      const { parentSha, sha } = chain[s - 1];
      if (scopesIntersect(closure, collectCommitChangedPaths(repoDir, parentSha, sha))) return s;
    }
    return 0;
  }

  let known = 0; // chain[0, known) was green for the red set of the round that found it
  let floor = null;
  let baseObserved = false;
  while (chain.length) {
    if (await green(chain.length, 'tip')) break; // the first check is the candidate head itself
    let hi = chain.length;
    let lo = 0;
    // A bound found for another red set says nothing about this one: ask again (answered from memory for the same set).
    if (known > 0 && known < hi) {
      if (await green(known)) lo = known;
      else hi = known;
    }
    floor ??= Math.max(0, Math.min(chain.length, Math.floor(
      epochFloor ?? detectLockfileEpochFloor(repoDir, chain, { ownedRoots: probeProfile(store).setup.flatMap(setup => setup.outputs) }).floorIndex)));
    if (floor > lo) {
      // Below the floor the host install belongs to another lockfile: nothing observed there is evidence.
      const observable = floor < chain.length && await green(floor).catch((err) => {
        if (err !== VERIFICATION_UNKNOWN) throw err;
        return false;
      });
      if (!observable) {
        return {
          advancedTo: null, infraBlocked: true, lockfileEpochBlocked: true, epochFloorIndex: floor,
          promotedIds: [], quarantinedIds: [], deferredRebaseIds: [], tipFailures: redTip.failures,
          conflicts: [...admissionConflicts, { changeIds: chain.slice(0, floor).map(entry => entry.change.id), reason: 'environment-drift' }],
        };
      }
      lo = floor;
    }
    if (hi - lo > 2 && redTip.claimIds.length) {
      const s = suspect(lo, hi);
      if (s && s < hi && await green(s)) lo = s; // not this one: it and everything before it are cleared
      else if (s) {
        hi = s;
        if (s - 1 > lo) {
          if (await green(s - 1)) lo = s - 1;
          else hi = s - 1;
        }
      }
    }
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
  const quarantinedIds = await settle({ store, repoDir, frontier, base, advancedTo, chain, culprits, deferred, sync });
  return {
    advancedTo,
    promotedIds: chain.map(entry => entry.change.id),
    quarantinedIds,
    deferredRebaseIds: deferred.map(change => change.id),
    conflicts,
  };
}

// A verifier answers with a boolean or with a certification: `{ verdict, passed, failedClaimIds, failures, unknownClaimIds }`.
function verdictOf(result) {
  if (result?.verdict != null) return result.verdict === 'PASS' || result.verdict === 'FAIL' ? result.verdict : 'UNKNOWN';
  if (result?.passed === true) return 'PASS';
  return result?.passed === false && (result.failedClaimIds?.length || !result.unknownClaimIds?.length) ? 'FAIL' : 'UNKNOWN';
}

/**
 * `isolationMode: 'ddmin'` (default) minimises a failing subset and rejects all of it.
 * `isolationMode: 'bisect'` walks the admission order instead (see advanceByBisection); `epochFloor`
 * overrides the lockfile epoch floor it detects (0: none).
 * `syncCandidate` also moves the candidate head and the admissions journal onto the surviving chain.
 *
 * `batchVerifierFn(batch, sha, context)` is told the `phase` ('tip', 'prefix' or 'base'), the claims
 * the last tip was red on (`preferClaimIds`) and `failFast` on a prefix. A bisection prefix also
 * carries `context.onlyClaimIds`: the red set to search for, or null when the tip named no claim.
 * The result carries `tipFailures`, the witnesses of a tip that was left red.
 */
export async function advanceVerifiedTrain({
  store, repoDir, pendingChanges, batchVerifierFn, isolationMode = 'ddmin', syncCandidate = false, epochFloor = null,
}) {
  if (!['bisect', 'ddmin'].includes(isolationMode)) throw new RangeError('Unsupported isolationMode: ' + isolationMode);
  const bisect = isolationMode === 'bisect';
  const tip = { claimIds: [], failures: [] }; // what the last tip certification was red on
  async function verify(batch, sha, phase) {
    if (phase === 'prefix') {
      const sub = partitionContestedChanges(store, batch);
      if (sub.unresolvedChallenges.length || sub.unreviewedChanges.length) return false;
    }
    const context = { phase, preferClaimIds: tip.claimIds, failFast: phase === 'prefix' };
    // v3.2 pinned the enumerable shape of this context. The red set is read by name and a spread
    // does not carry it. ddmin memoizes a subset for both phases, so it never narrows a trial.
    if (bisect && phase === 'prefix') Object.defineProperty(context, 'onlyClaimIds', { value: tip.claimIds.length ? tip.claimIds : null });
    const result = await batchVerifierFn(batch, sha, context);
    if (typeof result === 'boolean') return result;
    const verdict = verdictOf(result);
    if (verdict === 'UNKNOWN') {
      store.appendEvent?.('train.verification_unknown', {
        phase, sha, unknownClaimIds: result?.unknownClaimIds ?? [], spendBudget: false, cause: 'infra',
      });
      throw VERIFICATION_UNKNOWN;
    }
    if (phase === 'tip') {
      tip.claimIds = result.failedClaimIds ?? [];
      tip.failures = result.failures ?? [];
    }
    return verdict === 'PASS';
  }
  const withWitnesses = result => (tip.failures.length ? { ...result, tipFailures: tip.failures } : result);
  const {
    eligibleChanges, contestedChanges, isolatedChanges, unresolvedChallenges, unreviewedChanges,
  } = partitionContestedChanges(store, pendingChanges);
  const gateConflict = contestedChanges.length
    ? { changeIds: contestedChanges.map((c) => c.id), reason: 'contested-claim' }
    : unresolvedChallenges.length
      ? { changeIds: [...new Set(unresolvedChallenges.map((u) => u.changeId))], reason: 'unresolved-challenge' }
      : unreviewedChanges.length
        ? { changeIds: unreviewedChanges.map((u) => u.changeId), reason: 'missing-independent-review' }
        : null;
  if (gateConflict) {
    return withWitnesses({ advancedTo: null, promotedIds: [], quarantinedIds: [], deferredRebaseIds: [], conflicts: [gateConflict] });
  }
  if (isolatedChanges.length && !eligibleChanges.length) {
    const frontier = store.getFrontier?.() ?? {};
    const base = frontier.verifiedHead ?? (pendingChanges.length ? resolveChange(repoDir, pendingChanges[0]).baseSha : null);
    if (syncCandidate && base && typeof store.replaceAdmissionsAfter === 'function') {
      store.tx(() => {
        store.replaceAdmissionsAfter({
          verifiedHead: frontier.verifiedHead,
          survivors: [],
          newCandidateHead: base,
          expectedCandidateHead: frontier.candidateHead,
        });
      });
    }
    return withWitnesses({
      advancedTo: null,
      promotedIds: [],
      quarantinedIds: [],
      evictedIsolatedIds: isolatedChanges.map((c) => c.id),
      deferredRebaseIds: [],
      conflicts: [],
    });
  }
  const finish = withWitnesses;
  try {
    // Refuse changed commands before even the first tip trial can run them.
    for (const [claimId, row] of activeSealedRows(store)) {
      if (row.cleanupSeal && row.cleanupSeal !== cleanupSeal(store, store.getClaim(claimId))) {
        throw new CleanupRefusal({ id: row.changeId }, 'witness-drift');
      }
    }
    const advance = bisect ? advanceByBisection : advanceByDdmin;
    const res = await advance({ store, repoDir, pendingChanges: eligibleChanges, batchVerifierFn: verify, syncCandidate, redTip: tip, epochFloor });
    return finish(isolatedChanges.length ? { ...res, evictedIsolatedIds: isolatedChanges.map((c) => c.id) } : res);
  } catch (err) {
    if (err instanceof CleanupRefusal) return finish({
      advancedTo: null, promotedIds: [], quarantinedIds: [], deferredRebaseIds: [],
      conflicts: [{ changeIds: [err.changeId], reason: err.message }],
    });
    if (err !== VERIFICATION_UNKNOWN) throw err;
    return finish({
      advancedTo: null, infraBlocked: true, promotedIds: [], quarantinedIds: [], deferredRebaseIds: [],
      conflicts: [{ changeIds: [], reason: 'verification-unknown' }],
    });
  }
}

// Promoted admissions were settled above. Unpromoted admissions still belong to the next train.
export async function settleProvisionalClaims({ store, repoDir, advancedTo, jobs = 4 }) {
  const pendingIds = () => new Set(store.listAdmissions({ unpromotedOnly: true }).map(row => row.claimId));
  const pending = pendingIds();
  const claims = advancedTo ? store.listClaims().filter(c =>
    !isCleanupClaim(c) && ((c.state === 'PROVEN' && !pending.has(c.id)) || (c.state === 'MOOT' && c.provisionalAt))) : [];
  // Landing a claim takes all of its proof, whatever tier its probes are re-certified at afterwards.
  const { passedClaimIds = [], failedClaimIds, unknownClaimIds } = await certifyStanding({ store, repoDir, commitSha: advancedTo, claims, jobs, includeDemoted: true });
  const passedSet = new Set(passedClaimIds);
  const failedSet = new Set(failedClaimIds);
  const deferredUnknown = [...unknownClaimIds];
  for (const claim of claims) {
    if (!failedSet.has(claim.id) && !passedSet.has(claim.id) && !deferredUnknown.includes(claim.id)) {
      deferredUnknown.push(claim.id);
    }
  }
  const landedClaimIds = [], retainedMootClaimIds = [], evictedClaimIds = [];
  store.tx(() => {
    // A claim can be edited or admitted while its probes run. Leave changed obligations for the next pass.
    const skip = pendingIds();
    for (const id of deferredUnknown) skip.add(id);
    for (const claim of claims) {
      if (skip.has(claim.id) || sha256(store.getClaim(claim.id)) !== sha256(claim)) continue;
      if (failedSet.has(claim.id)) {
        store.transitionClaim(claim.id, 'ARMED', { provisionalAt: null }, { spendBudget: false, cause: 'provisional-evicted' });
        evictedClaimIds.push(claim.id);
      } else {
        const moot = claim.state === 'MOOT';
        store.transitionClaim(claim.id, moot ? 'MOOT' : 'LANDED', { provisionalAt: null });
        (moot ? retainedMootClaimIds : landedClaimIds).push(claim.id);
      }
    }
  });
  return { landedClaimIds, retainedMootClaimIds, evictedClaimIds, unknownClaimIds: deferredUnknown };
}

// Plan against immutable objects. No prefix is published until the combined tip is certified.
// Cache subset results so delta debugging cannot verify a trial twice.
export async function admitBatch({ store, repoDir, changes, verify }) {
  const base = store.getFrontier().candidateHead;
  const trials = new Map(), failures = [];
  async function plan(subset) {
    let tip = base;
    const steps = [], retired = [];
    for (const change of subset) {
      const step = await prepareAdmission({ store, repoDir, change, candidateHead: tip, retired: [...retired],
        recordJournal: true, onAdmitTx: () => store.transitionClaim(change.claimId, 'PROVEN') });
      if (!step.publish) return { ...step, change };
      steps.push(step);
      retired.push(...targets(store.getClaim(change.claimId)));
      tip = step.commitSha;
    }
    return await verify(subset, tip) ?? { steps, tip };
  }
  function trial(subset) {
    const key = JSON.stringify(subset.map(c => c.id));
    if (!trials.has(key)) trials.set(key, plan(subset));
    return trials.get(key);
  }
  let pending = changes;
  while (pending.length) {
    const result = await trial(pending);
    if (result.steps) {
      try {
        const admissions = store.tx(() => result.steps.map((step, i) => {
          const adm = step.publish();
          if (!adm.admitted) throw Object.assign(new Error(adm.reason), { refusal: adm, change: pending[i] });
          const zeroRetest = adm.newCandidateHead === pending[i].headCommit;
          if (zeroRetest) store.recordZeroRetest();
          return { change: pending[i], zeroRetest };
        }));
        return { admissions, failures, newCandidateHead: result.tip };
      } catch (e) {
        if (!e.refusal) throw e;
        failures.push({ ...e.refusal, change: e.change });
        pending = pending.filter(c => c !== e.change);
        trials.clear();
        continue;
      }
    }
    const minimal = await ddminFaults(pending, async subset => Boolean((await trial(subset)).steps));
    const fault = await trial(minimal);
    // For an interaction, retain the earlier compatible change and defer only its conflicting peer.
    const change = fault.change ?? minimal.at(-1);
    failures.push({ ...fault, change });
    pending = pending.filter(c => c !== change);
  }
  return { admissions: [], failures, newCandidateHead: null };
}
