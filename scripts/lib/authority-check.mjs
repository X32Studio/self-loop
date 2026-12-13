// F-0027, D-0070, D-0072
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { classify, DEFAULT_LAYOUT, indexOfTree, inspectStage, parseLayout } from "../records-check.mjs";
import { authorityCut } from "./authority-cut.mjs";
import { FEATURE_FILE, parseFeature } from "./blueprint.mjs";
import { ANSWERS, decisionState, renderOwnerDecision } from "./decision-proof.mjs";
import { projectAuthorityRecords, projectBlueprintFeature, verifyDerivationChain } from "./derivation.mjs";
import { engineProblems, migration } from "./engine-sync.mjs";
import { HANDOFFS, parseHandoffs, parseUniqueJSON } from "./handoff.mjs";
import { landingProblems } from "./landing-proof.mjs";
import { sha, WORDS } from "./owner-words-core.mjs";
import { parsePlan, plansFrom } from "./plan.mjs";
import { canonical } from "./plan-time-evidence.mjs";
import { compiledPlanProblems } from "./plan-compile.mjs";
import { parsePruneManifests, resolvePrunedEntry, verifyPruneTombstones } from "./prune-tombstones.mjs";
import { commitRecords, recordsSnapshot } from "./records-commit.mjs";
import { isPrunableHistoryPath, isPrunablePath } from "./records-prune.mjs";
import { recordsCut, treeChanges } from "./records-stage.mjs";
import { scopeRevisionProblems } from "./scope-change.mjs";
import { git } from "./git-plumbing.mjs";

const LOOP = "loop.json", INDEX = "INDEX.md", POLICY = "records.json";
const PD = /^(?:purpose\/P|decisions\/D)-\d{4}\.md$/;
const PLAN = /^plans\/PL-\d{4}\.md$/;
const BATCH = /^owner\/B-\d{4}\.md$/;
const need = (ok, message) => { if (!ok) throw new Error(message); };
const json = (s, path) => parseUniqueJSON(s.read(path) || "{}");
const at = (s, rev) => ({ ...recordsSnapshot(s.records, rev, { commit: true }), product: s.product });
const equal = (s, path, text) => s.modes.get(path)?.mode === "100644" && s.bytes(path).equals(Buffer.from(text));
const ids = s => s?.split(/,\s*/) ?? [];
const frozen = new WeakMap();
function references(state) {
  if (!frozen.has(state)) frozen.set(state, new Map());
  return frozen.get(state);
}
const pending = text => /^# (P-\d{4}) Pending\n\nid: \1\nstatus: pending\nwords: (W-[0-9a-f]{10})\n$/.exec(text);
const fault = (path, detail) => ({ rule: "authority", path, detail });

function chainAt(state, ruling, selected) {
  const chain = verifyDerivationChain(state, { ruling });
  const claims = chain.claims.filter(c => !selected || selected.includes(c.claimId));
  need(claims.length && (!selected || claims.length === selected.length), "no matching admitted claims");
  for (const claim of claims) {
    for (const q of claim.openValueQuestions) {
      const ref = /^(B-\d{4})#([1-9]\d*)$/.exec(q);
      const item = ref && decisionState(state).find(b => b.id === ref[1] && !b.replacedBy)?.items?.[Number(ref[2]) - 1];
      need(item?.status === "selected" && (!item.claimId || item.claimId === claim.claimId), "unresolved value item for " + claim.claimId);
    }
  }
  return chain;
}

function groups(state) {
  const cached = references(state);
  if (cached.has("groups")) return cached.get("groups");
  const result = [];
  for (const h of parseHandoffs(state.read(HANDOFFS))) {
    if (!h.artifacts?.some(a => a.schema === "self-loop-ruling/v1")) continue;
    try {
      const chain = verifyDerivationChain(state, { ruling: h.id });
      const rows = projectAuthorityRecords(chain);
      result.push({ rows, ruling: h.id });
    } catch (e) {
      if (/restore-history/.test(e.message)) throw e;
    }
  }
  cached.set("groups", result);
  return result;
}

function match(state, path, text, sources) {
  const matches = sources.filter(g => g.rows.some(r => r.path === path && r.text === text));
  if (/^# D-\d{4} Owner decision\n/.test(text)) {
    try {
      const options = parseUniqueJSON(text.trimEnd().split("\n").at(-1));
      const row = renderOwnerDecision(state, options);
      if (row.path === path && row.text === text) matches.push({ rows: [row], options });
    } catch (e) { if (/restore-history/.test(e.message)) throw e; }
  }
  need(matches.length === 1, path + " needs one unique committed authority source, found " + matches.length);
  const group = matches[0];
  if (group.ruling) {
    const selected = [...new Set(group.rows.map(r => r.claimId))];
    const chain = chainAt(state, group.ruling, selected);
    if (authorityCut(state)) sourcesOf(state, chain, selected);
  }
  return group;
}

function verifySet(before, after, path, sources) {
  const text = after.read(path), ptr = pending(text);
  if (ptr && path === "purpose/" + ptr[1] + ".md") {
    need(before.read(WORDS).split("\n").filter(Boolean).map(parseUniqueJSON).some(w => w.id === ptr[2] && w.sha256 === sha(w.text)),
      "pending purpose needs a committed word");
    return;
  }
  const group = match(before, path, text, sources);
  for (const row of group.rows) {
    need(!before.modes.has(row.path) && equal(after, row.path, row.text), "partial or altered publication of " + row.path);
  }
  return group;
}

function authorityProjection(state, options) {
  const cut = authorityCut(state);
  need(cut, "activate authority before publishing");
  const rows = options.ruling ? projectAuthorityRecords(verifyDerivationChain(state, options)) : [renderOwnerDecision(state, options)];
  const current = groups(state);
  let publication;
  for (const { path, text } of rows) {
    const group = match(state, path, text, current);
    need(group.ruling === options.ruling, "source mismatch for " + path);
    const first = cut.firstPublication(path);
    if (publication === undefined) publication = first?.commit ?? null;
    need(publication === (first?.commit ?? null), "partial authority publication");
    if (first) {
      need(equal(state, path, text) && cut.original(path).equals(Buffer.from(text)), "authority collision at " + path);
      need(first.parent && cut.ancestor(cut.activation, first.parent), "destination predates activation");
      const parent = at(state, first.parent);
      const source = verifySet(parent, at(state, first.commit), path, groups(parent));
      need(source?.ruling === options.ruling && !cut.ancestor(first.commit, cut.activation), "invalid first publication");
    }
  }
  return { rows, repeat: Boolean(publication) };
}

function sourceProof(state, path) {
  const cut = authorityCut(state);
  need(state.files.has(path) && !pending(state.read(path)), "missing or pending authority " + path);
  const cache = references(state);
  if (cache.has(path)) return need(cache.get(path), "circular authority " + path);
  cache.set(path, false);
  if (cut.hasRecord(path)) { cache.set(path, true); return; }
  const first = cut.firstPublication(path);
  need(first?.parent && cut.ancestor(cut.activation, first.parent), "invalid authority origin " + path);
  const before = at(state, first.parent), after = at(state, first.commit);
  const source = verifySet(before, after, path, groups(before));
  const live = match(state, path, state.read(path), groups(state));
  need(live.ruling === source.ruling && cut.original(path).equals(state.bytes(path)), "changed source for " + path);
  for (const row of source.rows) need(equal(state, row.path, row.text), "missing authority sibling " + row.path);
  cache.set(path, true);
}

function sourcesOf(state, chain, selected) {
  const claims = chain.claims.filter(c => !selected || selected.includes(c.claimId));
  const references = new Set([...chain.proposal.sourceDecisions, ...claims.flatMap(c => c.sourceRefs)]);
  for (const ref of references) {
    if (/^[PD]-\d{4}$/.test(ref)) sourceProof(state, (ref[0] === "D" ? "decisions/" : "purpose/") + ref + ".md");
  }
}

function featureProof(state, path, text) {
  const f = parseFeature(path, text);
  const chain = chainAt(state, f.derivation?.split(" ")[0]);
  const p = chain.proposal, meta = typeof p.feature === "object" ? p.feature : p;
  const next = 1 + Math.max(0, ...[...state.files].filter(s => FEATURE_FILE.test(s)).map(s => Number(s.slice(-7, -3))));
  const feature = meta.id ?? (typeof p.feature === "string" ? p.feature : "F-" + String(next).padStart(4, "0"));
  const title = meta.title ?? p.scope ?? chain.proposalHandoff;
  const expected = projectBlueprintFeature(chain, { feature, phase: chain.handoff.phase, title, depends: meta.depends ?? [] });
  need(text === expected && feature === f.id && chain.judge.phase === f.phase, "feature differs from authorized publication " + path);
  sourcesOf(state, chain);
}

export function provePlan(state, plan, text, { published = false } = {}) {
  const path = "plans/" + plan.id + ".md";
  const issues = !published && "scope-change" in plan ? scopeRevisionProblems({ before: state, path, text })
    : compiledPlanProblems(plan, state, { path, text });
  need(!issues.length && plan["source-handoff"], issues.join(", ") || "compiled plan required");
  const selected = ids(plan.claims);
  const chain = chainAt(state, plan["ruling-handoff"], selected);
  sourcesOf(state, chain, selected);
  const cut = authorityCut(state);
  for (const id of ids(plan.features)) {
    const path = "blueprint/" + id + ".md";
    need(state.files.has(path), "missing feature " + id);
    if (!cut.hasRecord(path)) {
      const first = cut.firstPublication(path);
      need(first?.parent && cut.ancestor(cut.activation, first.parent), "invalid feature origin " + path);
      featureProof(at(state, first.parent), path, cut.original(path).toString());
    }
  }
  for (const pkg of plan.packages) for (const id of pkg.authority) {
    if (/^D-\d{4}$/.test(id)) sourceProof(state, "decisions/" + id + ".md");
    else need([chain.proposalHandoff, chain.rulingHandoff].includes(id), "unbound authority " + id);
  }
  if (!published) {
    const other = plansFrom(state);
    const current = other.filter(p => p.phase === plan.phase && p.scope === plan.scope && !other.some(q => q.supersedes === p.id));
    need(plan.supersedes ? current.length === 1 && current[0].id === plan.supersedes : !current.length, "stale plan predecessor");
    const product = state.product ?? resolve(state.records, json(state, LOOP).product);
    git(product, "--no-replace-objects", "cat-file", "-e", plan["product-base"] + "^{commit}");
  }
}

function engineGrants(state) {
  const result = {};
  for (const group of groups(state)) for (const row of group.rows) {
    if (!equal(state, row.path, row.text)) continue;
    const line = /^engine-digests: (.+)$/m.exec(row.text);
    if (!line) continue;
    const verified = match(state, row.path, row.text, groups(state));
    need(verified.rows.every(r => equal(state, r.path, r.text)), "incomplete engine admission");
    for (const [key, digest] of Object.entries(parseUniqueJSON(line[1]))) {
      need(!result[key] || result[key] === digest, "ambiguous custom engine approvals");
      result[key] = digest;
    }
  }
  return result;
}

function projectMigration(state, sync, checkClean) {
  if (authorityCut(state)) policyProof(state);
  return migration(state, { sync, checkClean, authorized: engineGrants(state) });
}

function policyGrant(state, path, cfg) {
  const cut = authorityCut(state);
  const marker = "policy-sha256: " + path + " " + sha(canonical(cfg));
  const found = [];
  for (const file of state.files) {
    if (!/^decisions\/D-\d{4}\.md$/.test(file) || cut.hasRecord(file)) continue;
    const text = state.read(file);
    if (!text.includes(marker)) continue;
    const authorized = text.split("\n").includes(marker) || /^# D-\d{4} Owner decision\n/.test(text)
      && parseUniqueJSON(text.trimEnd().split("\n").at(-1)).option === marker;
    if (!authorized) continue;
    sourceProof(state, file);
    found.push(file);
  }
  need(found.length === 1, "unauthorized policy change at " + path);
}

function policy(cfg) {
  const { phase, tick, timeoutMin, commitPrefix, capacity, cadence, engineDigests, ...rest } = cfg;
  return rest;
}

export function policyProof(state) {
  const cut = authorityCut(state);
  if (!cut) return;
  const initial = parseUniqueJSON(cut.bytesAt(LOOP, cut.activation).toString());
  const current = json(state, LOOP);
  need(current.product === initial.product && current.records === initial.records && current.provenanceBaseline === initial.provenanceBaseline,
    "changed repository or provenance baseline");
  if (!same(policy(initial), policy(current))) policyGrant(state, LOOP, policy(current));
  if (!same(cut.bytesAt(POLICY, cut.activation), cut.bytesAt(POLICY))) {
    need(state.files.has(POLICY), "removed records policy");
    policyGrant(state, POLICY, json(state, POLICY));
  }
  const errors = engineProblems(state);
  need(!errors.length, errors[0]?.detail);
}

export function checkAuthorityState(result, options) {
  const state = recordsSnapshot(result.repo);
  if (!options.write && !options.files) {
    result.failures = result.failures.filter(f => {
      if (f.rule !== "undeclared" || state.modes.has(f.path)) return true;
      result.screening.push({ ...f, detail: "uncommitted addition, --staged will refuse it. " + f.detail });
      return false;
    });
  }
  let cut;
  try {
    cut = recordsCut(state);
    if (!cut) {
      if (state.files.has(LOOP)) result.screening.push({ rule: "authority-migration", path: LOOP,
        detail: "preview records-check.mjs --activate-authority before release" });
      return;
    }
    policyProof(state);
    for (const path of state.modes.keys()) {
      if (!(PD.test(path) || PLAN.test(path) || FEATURE_FILE.test(path)) || cut.hasRecord(path)) continue;
      const first = cut.firstPublication(path);
      need(first?.parent && cut.ancestor(cut.activation, first.parent), "invalid publication " + path);
      const parent = at(state, first.parent), origin = at(state, first.commit);
      const text = cut.original(path).toString();
      need(equal(origin, path, text), "invalid mode or encoding " + path);
      if (PD.test(path)) verifySet(parent, origin, path, groups(parent));
      else if (FEATURE_FILE.test(path)) featureProof(parent, path, text);
      else {
        const plan = parsePlan(text);
        need(path === "plans/" + plan.id + ".md", "wrong plan destination " + path);
        provePlan(parent, plan, text);
      }
    }
  } catch (e) {
    result.failures.push(fault(LOOP, e.message));
  }
}

function archival(before, after, changes) {
  const pruned = parsePruneManifests(after.files, after.read);
  const checks = [], archived = new Set(), cut = authorityCut(before);
  for (const { path, old, next } of changes) {
    if (!old || !(isPrunablePath(path) || isPrunableHistoryPath(path))) continue;
    const entry = resolvePrunedEntry(pruned, path);
    if (!entry || (next && entry.action !== "compacted")) continue;
    const compact = entry.action === "compacted";
    if (compact) need(next && path.endsWith("-audit.json") && entry.newSha256 === sha(after.bytes(path))
      && entry.newBytes === after.bytes(path).length, "invalid audit compaction");
    if (!compact && next) continue;
    need((entry.allTrees ?? [entry]).some(t => cut.ancestor(t.originCommit)
      && (t.originCommit === before.head || same(cut.bytesAt(path, t.originCommit), before.bytes(path)))), "archive origin mismatch " + path);
    checks.push({ h: { id: path }, f: path, entry });
    archived.add(path);
  }
  const failures = [], screening = [];
  verifyPruneTombstones(before.records, checks, failures, screening, { prunedByPath: pruned });
  need(!failures.length && !screening.length, failures[0]?.detail ?? "restore-history: cannot verify prune");
  return archived;
}

function append(before, after, path) {
  const old = before.bytes(path) ?? Buffer.alloc(0), bytes = after.bytes(path);
  need(bytes && bytes.subarray(0, old.length).equals(old) && (!old.length || old.at(-1) === 10 || bytes[old.length] === 10),
    "expected exact append-only prefix " + path);
  if (path.endsWith(".jsonl")) for (const line of bytes.subarray(old.length).toString().split("\n").filter(Boolean)) parseUniqueJSON(line);
}

function newHandoffs(before, after) {
  const previous = parseHandoffs(before.read(HANDOFFS)), rows = parseHandoffs(after.read(HANDOFFS));
  need(rows.length >= previous.length, "removed handoffs");
  if (!after.read(HANDOFFS).startsWith(before.read(HANDOFFS))) {
    const cut = authorityCut(before);
    for (const [i, prior] of previous.entries()) {
      const h = rows[i];
      if (same(h, prior)) continue;
      const { filesCompacted: c, ...rest } = h;
      need(!prior.filesCompacted && c && c.count === prior.files.length && c.sha256 === sha(JSON.stringify([...prior.files].sort()))
        && after.files.has("prune/" + c.tombstone + ".md") && same({ ...rest, files: prior.files }, prior)
        && same(h.files, prior.files.filter(p => h.files.includes(p))), "invalid handoff compaction");
      for (const path of prior.files) if (!h.files.includes(path)) {
        need(!after.files.has(path), "contraction of live handoff files");
        if (!before.files.has(path)) cut.original(path);
      }
    }
    need(previous.some((p, i) => !same(p, rows[i])), "modified handoff prefix");
  } else append(before, after, HANDOFFS);
  return rows.slice(previous.length);
}

function verifyDelta(before, after, changes) {
  const cut = recordsCut(before);
  const next = json(after, LOOP);
  if (next.authorityCut) need(after.modes.get(LOOP)?.mode === "100644", "invalid loop.json mode");
  if (!cut && !next.authorityCut && same(json(before, LOOP).engineDigests, next.engineDigests)) return;
  const different = new Set(changes.map(c => c.path));
  if (!cut || !same(json(before, LOOP).engineDigests, next.engineDigests)) {
    need(before.head, "use init for genesis authority");
    need(!changes.some(c => c.next && c.next.mode !== "100644"), "untrusted migration mode");
    const { writes } = projectMigration(before, !next.authorityCut || Boolean(cut), false);
    need(writes.size && changes.every(c => c.path === INDEX || writes.has(c.path)), "unexpected migration delta");
    for (const [path, bytes] of writes) need(equal(after, path, bytes), "migration differs at " + path);
    need(equal(after, INDEX, indexOfTree(before.records, after.head, { before })), "migration needs generated INDEX.md");
    return;
  }
  policyProof(before);
  const prior = json(before, LOOP);
  need(same(prior.authorityCut, next.authorityCut) && same(prior.briefs, next.briefs)
    && prior.product === next.product && prior.records === next.records && prior.provenanceBaseline === next.provenanceBaseline,
    "authority cut, repositories, briefs and provenance baseline are pinned");
  if (!same(policy(prior), policy(next))) policyGrant(before, LOOP, policy(next));
  if (different.has(POLICY)) {
    need(after.files.has(POLICY), "removed records policy");
    policyGrant(before, POLICY, json(after, POLICY));
  }
  need(!different.has(".githooks/pre-commit"), "unauthorized hook change");
  const layout = parseLayout(readFileSync(DEFAULT_LAYOUT, "utf8"), json(before, POLICY).extraKinds);
  const archived = changes.some(c => c.old && (isPrunablePath(c.path) || isPrunableHistoryPath(c.path)))
    ? archival(before, after, changes) : new Set();
  let sources;
  for (const { path, old, next } of changes) {
    need(!old || old.regular, "untrusted original mode " + path);
    need(!next || next.mode === (old?.mode ?? "100644"), "unexpected file type or mode " + path);
    const record = classify(layout, path);
    need(record, "undeclared records path " + path);
    if (archived.has(path)) continue;
    if (PD.test(path) || FEATURE_FILE.test(path) || PLAN.test(path)) {
      need(!old && next && !cut.firstPublication(path), "immutable authority " + path);
      const text = after.read(path);
      need(equal(after, path, text), "invalid UTF-8 publication " + path);
      if (PD.test(path)) verifySet(before, after, path, sources ??= groups(before));
      else if (FEATURE_FILE.test(path)) featureProof(before, path, text);
      else {
        const plan = parsePlan(text);
        need(path === "plans/" + plan.id + ".md", "invalid plan destination");
        provePlan(before, plan, text);
      }
    } else if (path === HANDOFFS) {
      for (const h of newHandoffs(before, after)) {
        if (h.role === "lead-patch") continue;
        const product = resolve(before.records, json(before, LOOP).product);
        const candidate = { ...h.product, tree: git(product, "--no-replace-objects", "rev-parse", h.product.commit + "^{tree}") };
        const errors = landingProblems({ state: { ...before, after }, product, handoff: h, candidate, mode: "publication" });
        need(!errors.length, errors[0]?.detail);
      }
    } else if (path.startsWith("engines/")) throw new Error("use certified engine sync for " + path);
    else if (record.changes === "append-only") append(before, after, path);
    else if (record.changes === "immutable") need(!old && !cut.firstPublication(path), "immutable record " + path);
  }
  if (changes.some(c => BATCH.test(c.path) || c.path === ANSWERS)) decisionState(before, after);
}

export function authorityProblems({ before, after, changes, generated = false }) {
  try {
    need(before.records === after.records && after.head, "missing candidate or mismatched repositories");
    const delta = treeChanges(before, after);
    verifyDelta(before, after, delta);
    if (generated && before.head && recordsCut(before)) return inspectStage(before, after, { generatedOnly: true }).failures;
    return [];
  } catch (error) { return [fault(changes?.[0]?.path ?? LOOP, error.message)]; }
}

export function authorityCommand(repo, args, argv) {
  const modes = ["activate-authority", "sync-engines", "publish-authority"].filter(k => k in args);
  const publish = modes[0] === "publish-authority", sync = modes[0] === "sync-engines";
  const keys = ["repo", "write", "json", ...modes, ...(publish ? ["ruling", "batch", "item", "word"] : [])];
  const flags = argv.filter(x => x.startsWith("--"));
  if (modes.length !== 1 || flags.length !== new Set(flags).size || args._.length
    || flags.some(x => !keys.includes(x.slice(2))) || [...modes, "write", "json"].some(k => args[k])
    || publish && ("ruling" in args ? !/^R-\d{4}-judge-frame(?:-[a-z]+)*$/.test(args.ruling)
      || ["batch", "item", "word"].some(k => k in args)
      : !/^B-\d{4}$/.test(args.batch) || !/^[1-9]\d*$/.test(args.item) || !/^W-[a-f0-9]{10}$/.test(args.word))) {
    console.error("usage: choose --activate-authority, --sync-engines or --publish-authority (--ruling ID | --batch B-NNNN --item N --word W-ID) [--write]");
    return 64;
  }
  const options = args.ruling ? { ruling: args.ruling } : { batch: args.batch, item: Number(args.item), word: args.word };
  const build = state => {
    let value, writes;
    const cut = authorityCut(state);
    if (publish) {
      policyProof(state);
      const { rows, repeat } = authorityProjection(state, options);
      value = { rows, repeat };
      writes = new Map((repeat ? [] : rows).map(row => [row.path, row.text]));
    } else if (cut && !sync) {
      policyProof(state);
      value = { authorityCut: cut, repeat: true };
      writes = new Map();
    } else {
      const result = projectMigration(state, sync, true);
      writes = result.writes;
      value = { authorityCut: result.authorityCut, engines: result.preview, repeat: !writes.size };
    }
    if (state.add && writes.size) {
      for (const [path, bytes] of writes) state.add(path, bytes);
      const index = indexOfTree(repo, state.tree(), { before: state });
      if (index !== state.read(INDEX)) state.add(INDEX, index);
    }
    return { message: "records: " + modes[0], value };
  };
  try {
    const result = "write" in args ? commitRecords(repo, build) : build(recordsSnapshot(repo));
    console.log(JSON.stringify({ ...result.value, commit: result.commit }, null, 2));
    return 0;
  } catch (e) {
    console.error("authority: " + e.message);
    return 2;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.nextTick(() => {
  const [, , repo, head, tree] = process.argv;
  const before = recordsSnapshot(repo, head, { commit: true }), after = recordsSnapshot(repo, tree);
  const changes = treeChanges(before, after);
  console.log(JSON.stringify(authorityProblems({ before, after, changes, generated: true })));
});
