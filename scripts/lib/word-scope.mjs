// F-0027, D-0070, D-0060
import { isDeepStrictEqual } from "node:util";
import { ownerTree } from "../records-check.mjs";
import { authorityCut, recordsHistory } from "./authority-cut.mjs";
import { FEATURE_FILE, FEATURE_ID, parseFeature } from "./blueprint.mjs";
import { publishedRows } from "./owner-capture.mjs";
import { INTAKE, parseIntake, wordEvidence } from "./owner-intake.mjs";
import { isSubstantiveOwnerWord, sha, WORDS } from "./owner-words-core.mjs";
import { parseUniqueJSON } from "./handoff.mjs";
import { compiledPlanProblems } from "./plan-compile.mjs";
import { fileOverlap, validateGlob } from "./plan-globs.mjs";
import { planPackageMap } from "./plan-lineage.mjs";
import { canonical } from "./plan-time-evidence.mjs";
import { plansFrom, planSource, snapshot } from "./plan.mjs";

const digest = value => sha(canonical(value));
const need = (ok, reason) => { if (!ok) throw new Error(reason); };
const sortById = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const rows = text => text.split("\n").filter(Boolean).map(parseUniqueJSON);
const keyOf = (plan, pkg) => plan.id + "/" + pkg.id;
const planPath = id => "plans/" + id + ".md";
const history = new WeakMap();
const verifiedFiles = new WeakSet();
const accounting = state => ownerTree(state.entries ? state
  : { ...state, entries: Array.from(state.files, path => ({ path })), preload() {} });

function verifyGraphFiles(state, cut) {
  if (!cut || verifiedFiles.has(state)) return;
  const revision = state.head ?? state.revision;
  const original = recordsHistory({ records: state.records, revision }).snapshot(revision);
  const paths = [...original.modes.keys()].filter(p => FEATURE_FILE.test(p) || /^plans\/PL-\d{4}\.md$/.test(p) || p === "loop.json");
  const expected = new Set(paths);
  cut.preload(paths);
  for (const path of paths) {
    const bytes = cut.bytesAt(path, revision);
    need(bytes && state.files.has(path) && bytes.equals(Buffer.from(state.read(path))), "unverified graph file " + path);
  }
  for (const p of state.files) if (FEATURE_FILE.test(p) || /^plans\/PL-\d{4}\.md$/.test(p))
    need(expected.has(p), "unexpected graph file " + p);
  verifiedFiles.add(state);
}

function graphFor(state, { plans = [], phase } = {}, cut) {
  verifyGraphFiles(state, cut);
  const config = parseUniqueJSON(state.read("loop.json") || "{}");
  phase ??= config.phase;
  need(phase && (!config.phase || config.phase === phase), "expected active phase");
  const all = new Map(plansFrom(state).map(p => [p.id, p]));
  need(new Set(plans.map(p => p.id)).size === plans.length, "duplicate candidate plan ID");
  const draft = new Map();
  for (const p of plans) {
    const prior = all.get(p.id);
    if (prior) {
      need(isDeepStrictEqual(prior, p) && (!planSource(p) || planSource(p) === state.read(planPath(p.id))),
        "changed plan bytes " + p.id);
    } else {
      const text = planSource(p);
      need(text && /^PL-\d{4}$/.test(p.id), "parse the exact dry-run candidate bytes");
      draft.set(p.id, text);
      all.set(p.id, p);
    }
  }
  const active = [...all.values()].filter(p => p.phase === phase);
  const superseded = new Set(active.map(p => p.supersedes));
  const heads = active.filter(p => !superseded.has(p.id)).sort(sortById);
  need(new Set(heads.map(p => p.scope)).size === heads.length, "ambiguous current plans");
  const features = new Map();
  for (const path of state.files) if (FEATURE_FILE.test(path)) {
    const f = parseFeature(path, state.read(path));
    if (f.phase === phase) features.set(f.id, f);
  }
  const manifest = {
    phase,
    plans: heads.map(({ id }) => ({ id, sha256: sha(draft.get(id) ?? state.bytes?.(planPath(id)) ?? state.read(planPath(id))) })),
    features: [...features.values()].sort(sortById).map(({ id, path, text }) => ({ id, sha256: sha(state.bytes?.(path) ?? text) })),
    config: Object.fromEntries(["owns", "dependencies", "depends"].filter(k => k in config).map(k => [k, config[k]])),
  };
  return { manifest, graphDigest: digest(manifest), heads, features, views: new Map() };
}

function wordInputs(state) {
  const intake = new Map(parseIntake(state.read(INTAKE)).map(e => [e.id, e]));
  const seen = new Set();
  return rows(state.read(WORDS)).map(w => {
    const e = intake.get(w.id), wordSha256 = sha(w.text);
    need(!seen.has(w.id), "duplicate word " + w.id);
    seen.add(w.id);
    const valid = e && e.capturedAt === w.time && e.wordSha256 === wordSha256 && w.sha256 === wordSha256;
    return { id: w.id, wordSha256, intakeDigest: valid ? digest(e) : null };
  });
}

export function scopeInputs(state, options) {
  const cut = state.records && (state.head || state.revision) ? authorityCut(state) : null;
  const { manifest, graphDigest } = graphFor(state, options, cut);
  const ids = new Set(options?.ids?.length ? options.ids : accounting(state).open.map(w => w.id));
  const words = wordInputs(state).filter(w => ids.has(w.id));
  need(words.length === ids.size, "unknown scope input word");
  return { manifest, graphDigest, words };
}

function graphAt(state, view, graph, cut) {
  if (graph.views.has(view)) return graph.views.get(view);
  const prior = snapshot(state.records, view);
  if (state.product) prior.product = state.product;
  const plans = graph.heads.filter(p => !prior.files.has(planPath(p.id)));
  for (const p of plans) {
    need(p["source-handoff"] && !compiledPlanProblems(p, prior, { text: planSource(p) }).length,
      "candidate was not derivable at assessment");
  }
  const value = graphFor(prior, { phase: graph.manifest.phase, plans }, cut).graphDigest;
  graph.views.set(view, value);
  return value;
}

function selectedScope(state, cut, graph, chains, input) {
  const proofs = new Map(), superseded = new Set();
  for (const chain of chains) {
    const { proposal, ruling, rulingHandoff: key, handoff, judge } = chain;
    const row = proposal.wordScopes?.find(w => w.id === input.id);
    if (!row) continue;
    const vote = ruling.scopeRulings.find(w => w.id === input.id);
    need(vote?.scopeDigest === digest(row) && vote.basis.trim() && row.basis.trim(), "invalid scope signature");
    need(!proposal.claims.length && !proposal.packages.length && proposal.noChangeReason.trim()
      && !ruling.wordAssessments.length && !ruling.claimRulings.length && !ruling.admittedClaimIds.length,
    "scope-only assessment required");
    const previous = row.supersedes ?? vote.supersedes;
    if ("supersedes" in row || "supersedes" in vote) {
      need(typeof previous === "string" && (!("supersedes" in row && "supersedes" in vote) || row.supersedes === vote.supersedes)
        && proofs.has(previous) && cut.ancestor(cut.handoff(previous).commit, handoff.view), "unverified scope successor");
      superseded.add(previous);
    }
    proofs.set(key, { row, vote, handoff, judge });
  }
  const heads = [...proofs.keys()].filter(id => !superseded.has(id));
  need(heads.length === 1, "missing or ambiguous scope assessment");
  const { row, vote, handoff, judge } = proofs.get(heads[0]);
  need(row.impact === "local" && vote.disposition === "KEEP" && row.graphDigest === graph.graphDigest
    && row.wordSha256 === input.wordSha256 && input.intakeDigest && row.intakeDigest === input.intakeDigest, "unproven local scope");
  for (const h of [handoff, judge]) {
    const intake = rows(cut.bytesAt(INTAKE, h.view)?.toString() ?? "").findLast(e => e.id === input.id);
    need(h.phase === graph.manifest.phase && intake && digest(intake) === input.intakeDigest
      && graphAt(state, h.view, graph, cut) === graph.graphDigest, "assessment inputs differ");
  }
  return row;
}

function featureList(raw) {
  if (!raw || raw === "none") return [];
  const ids = Array.isArray(raw) ? raw : raw.split(",").map(s => s.trim());
  need(ids.every(id => FEATURE_ID.test(id)), "malformed feature list");
  return ids;
}

function dependencies({ heads, features }) {
  const vertices = new Map(), edges = new Map(), handoffs = new Map();
  const link = (from, to) => {
    if (!edges.has(from)) edges.set(from, new Set());
    edges.get(from).add(to);
  };
  const consumers = id => "consumers/" + id;
  for (const f of features.values()) for (const id of f.depends) {
    need(features.has(id), "unknown feature dependency " + id);
    link(id, f.id);
    link(consumers(id), f.id);
  }
  for (const plan of heads) for (const p of plan.packages) {
    const key = keyOf(plan, p);
    need(![".", ".."].includes(p.id) && !vertices.has(key) && !handoffs.has(p.handoff), "ambiguous package or handoff");
    handoffs.set(p.handoff, key);
    vertices.set(key, p);
    for (const file of p.files) validateGlob(file);
    link(key, plan.id);
    for (const id of [...featureList(plan.features), ...featureList(p.features)]) {
      need(features.has(id), "unknown feature " + id);
      link(id, key);
      link(key, consumers(id));
    }
  }
  for (const plan of heads) {
    const local = planPackageMap(plan);
    for (const p of plan.packages) {
      const key = keyOf(plan, p);
      for (const ref of p.reviews ?? []) {
        need(local.has(ref), "unknown review target");
        link(keyOf(plan, local.get(ref)), key);
      }
      const pointers = [p.interface, p.acceptance].map(s => /^((?:PL|F)-\d{4}|R-\d{4}-[a-z-]+)(?:#\S+)?$/.exec(s)?.[1]).filter(Boolean);
      for (const ref of [...p.needs, ...pointers]) {
        if (local.has(ref)) link(keyOf(plan, local.get(ref)), key);
        else if (handoffs.has(ref)) link(handoffs.get(ref), key);
        else if (FEATURE_ID.test(ref) || /^PL-\d{4}$/.test(ref)) {
          need(features.has(ref) || heads.some(q => q.id === ref), "unresolved dependency " + ref);
          link(ref, key);
          if (features.has(ref) && p.needs.includes(ref)) link(consumers(ref), key);
        } else need(/^(?:R-\d{4}-[a-z-]+|[DPBIL]-\d{4})$/.test(ref), "unknown dependency " + ref);
      }
    }
  }
  for (const [a, left] of vertices) for (const [b, right] of vertices) if (a < b && fileOverlap(left.files, right.files)) {
    link(a, b);
    link(b, a);
  }
  return { vertices, edges, features };
}

function closure({ vertices, edges, features }, row) {
  const paths = new Map();
  for (const key of row.packages) {
    need(vertices.has(key), "unknown package " + key);
    paths.set(key, [row.id, key]);
  }
  for (const id of row.features) {
    need(features.has(id), "unknown feature " + id);
    paths.set(id, [row.id, id]);
  }
  for (const file of row.files) {
    validateGlob(file);
    let resolved = false;
    for (const [key, p] of vertices) if (fileOverlap([file], p.files)) {
      resolved = true;
      if (!paths.has(key)) paths.set(key, [row.id, file, key]);
    }
    need(resolved, "unresolved file " + file);
  }
  for (const [key, path] of paths) for (const next of edges.get(key) ?? [])
    if (!paths.has(next)) paths.set(next, [...path, next.replace(/^consumers\//, "")]);
  const affected = [...paths].filter(([key]) => vertices.has(key));
  need(affected.length, "no affected package");
  return affected;
}

function evaluate(state, graph, cut, pending) {
  const global = [], byPackage = new Map();
  const { chains, invalid } = wordEvidence(state, cut);
  need(!invalid.length, "broken assessment chain");
  const events = new Map(wordInputs(state).map(e => [e.id, e]));
  const current = new Map();
  for (const entry of publishedRows(state, cut, INTAKE)) {
    const event = parseUniqueJSON(entry.line);
    current.set(event.id, entry.inPrefix || event.sourceCommit === entry.parent ? digest(event) : null);
  }
  let index;
  for (const id of pending) {
    try {
      need(current.get(id) === events.get(id)?.intakeDigest, "unverified current intake event");
      const row = selectedScope(state, cut, graph, chains, events.get(id));
      index ??= dependencies(graph);
      for (const [key, path] of closure(index, row)) {
        if (!byPackage.has(key)) byPackage.set(key, []);
        byPackage.get(key).push({ id, path });
      }
    } catch { global.push(id); }
  }
  return { global, byPackage };
}

export function wordHolds(state, options = {}) {
  const byPackage = new Map();
  if (!state.files.has(WORDS)) return { global: [], byPackage };
  let pending;
  try {
    const cache = history.get(state) ?? new Map();
    if (!history.has(state)) history.set(state, cache);
    if (!cache.has("pending")) cache.set("pending", accounting(state).undecided.map(w => w.id));
    pending = cache.get("pending");
    const cut = pending.length && state.records && (state.head || state.revision) && authorityCut(state);
    if (!cut) return { global: [...pending], byPackage };
    const graph = graphFor(state, options, cut);
    if (!cache.has(graph.graphDigest)) cache.set(graph.graphDigest, evaluate(state, graph, cut, pending));
    return structuredClone(cache.get(graph.graphDigest));
  } catch {
    const all = pending ?? state.read(WORDS).split("\n").filter(Boolean).map(s => JSON.parse(s))
      .filter(w => isSubstantiveOwnerWord(w.text)).map(w => w.id);
    return { global: [...all], byPackage };
  }
}
