// F-0027, D-0030, D-0070
import { isDeepStrictEqual } from "node:util";
import { FEATURE_FILE, parseFeature } from "./blueprint.mjs";
import { packageClaimIds, projectBlueprintFeature, verifyDerivationChain } from "./derivation.mjs";
import { authorityEvidence } from "./authority-cut.mjs";
import { run } from "./git-plumbing.mjs";
import { parsePlan, PLAN_ID, snapshot, validatePlan } from "./plan.mjs";
import { canonical } from "./plan-time-evidence.mjs";
import { scopeRevision, scopeRevisionProblems } from "./scope-change.mjs";

function line(value, key) {
  if (typeof value !== "string" || !value.trim() || /[\r\n]/.test(value) || value !== value.trim())
    throw new Error(key + " needs one nonempty line without surrounding whitespace");
  return value;
}

function publishedFeatures(state, chain) {
  const features = [];
  for (const path of state.files) {
    if (!FEATURE_FILE.test(path)) continue;
    const content = state.read(path);
    const f = parseFeature(path, content);
    if (f.derivation?.split(" ")[0] !== chain.rulingHandoff) continue;
    if (projectBlueprintFeature(chain, { ...f, feature: f.id }) !== content)
      throw new Error(path + " differs from the admitted projection");
    features.push(f.id);
  }
  if (!features.length) throw new Error("run blueprint.mjs publish for " + chain.rulingHandoff + " and commit the feature before compiling");
  return features.sort();
}

const histories = new WeakMap();

export function planHistory(state) {
  if (histories.has(state)) return histories.get(state);
  const evidence = authorityEvidence(state), first = new Map();
  const tokens = run("git", ["--no-replace-objects", "-C", state.records, "log", "--reverse", "--first-parent",
    "--no-renames", "--raw", "--no-ext-diff", "-z", "--format=%x01%H", state.revision ?? state.head, "--"]).toString().split("\0");
  let row;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i].trimStart();
    if (token.startsWith("\x01")) row = { commit: token.slice(1), parent: row?.commit ?? null };
    else if (token.startsWith(":")) {
      const path = tokens[++i];
      if (!first.has(path)) first.set(path, row);
    }
  }
  const publication = path => evidence.cut ? evidence.cut.firstPublication(path) : first.get(path);
  const history = { evidence, first, publication, parents: new Map() };
  histories.set(state, history);
  return history;
}

function nextId(state, historical = false) {
  let last = 0;
  for (const path of historical ? planHistory(state).first.keys() : state.files) {
    const m = /^plans\/PL-(\d{4})\.md$/.exec(path);
    if (m) last = Math.max(last, Number(m[1]));
  }
  return "PL-" + String(last + 1).padStart(4, "0");
}

function packageLines(pkg, chain, index, claims) {
  if (claims) for (const id of packageClaimIds(pkg, chain.proposal)) {
    if (!chain.ruling.admittedClaimIds.includes(id)) throw new Error(pkg.id + ": claim " + id + " is outside admittedClaimIds");
    claims.add(id);
  }
  const lines = ["", "## " + line(pkg.id, "package id")];
  const add = (k, v) => lines.push(k + ": " + line(v, pkg.id + " " + k));
  const list = (k, values) => {
    if (!Array.isArray(values) || values.some(v => typeof v !== "string" || !v.trim()))
      throw new Error(pkg.id + " needs a " + k + " array of strings");
    lines.push(k + ": " + JSON.stringify(values));
  };
  list("authority", pkg.authority ?? [chain.proposalHandoff, chain.rulingHandoff]);
  add("goal", pkg.goal);
  list("files", pkg.files);
  add("interface", pkg.interface);
  list("needs", pkg.needs ?? []);
  if ("reviews" in pkg) list("reviews", pkg.reviews);
  add("role", pkg.role);
  if (pkg.settings !== undefined) add("settings", typeof pkg.settings === "string" ? pkg.settings : JSON.stringify(pkg.settings));
  add("acceptance", pkg.acceptance);
  add("handoff", pkg.handoff ?? "R-" + String(chain.judge.round + index + 1).padStart(4, "0") + "-" + pkg.role);
  for (const key of ["hold", "release"]) if (key in pkg) add(key, pkg[key]);
  return lines;
}

export function renderRevision(state, prior, packages, path, digest, results) {
  const id = nextId(state, true);
  if (!PLAN_ID.test(id)) throw new Error("plan IDs exhausted");
  const text = [
    "# " + id, "scope: " + prior.scope, "phase: " + prior.phase, "supersedes: " + prior.id,
    ...["source-handoff", "source-digest", "ruling-handoff", "ruling-digest", "claims", "features", "product-base"]
      .map(k => k + ": " + prior[k]),
    "scope-change: " + path, "scope-digest: " + digest, "results: " + canonical(results),
    ...packages.flatMap(pkg => packageLines(pkg)), "",
  ].join("\n");
  return { path: "plans/" + id + ".md", text, plan: parsePlan(text) };
}

function render(state, options) {
  const { from, ruling } = options;
  let { plan, scope, phase, supersedes, base } = options;
  if (!from) throw new Error("compile needs --from R-NNNN-reviewer-*");
  const chain = verifyDerivationChain(state, { from, ruling });
  const { proposal, proposalDigest, rulingDigest, handoff, judge } = chain;
  if (!proposal.packages?.length) throw new Error("compile needs a proposal with packages from the reviewer");
  if (state.records && (state.revision || state.head) && authorityEvidence(state).cut) {
    const fixed = { plan: nextId(state, true), scope: proposal.scope ?? from, phase: handoff.phase,
      supersedes: proposal.supersedes, base: handoff.product?.base ?? judge.product?.base };
    for (const [key, value] of Object.entries(fixed)) if (options[key] !== undefined && options[key] !== value)
      throw new Error(key + " differs from the admitted publication");
    ({ plan, scope, phase, supersedes, base } = fixed);
    if (judge.phase !== phase) throw new Error("ruling phase differs from proposal");
  }
  plan ??= nextId(state);
  if (typeof plan !== "string" || !PLAN_ID.test(plan)) throw new Error("expected --plan PL-NNNN");
  const claims = new Set();
  const packages = proposal.packages.flatMap((pkg, i) => packageLines(pkg, chain, i, claims));
  if (!claims.size) throw new Error("no admitted claims to compile");
  const features = publishedFeatures(state, chain);
  const productBase = base ?? handoff.product?.base ?? judge.product?.base;
  if (typeof productBase !== "string" || !/^[a-f0-9]{40}$/.test(productBase)) throw new Error("provide a full product commit with --base");
  if (supersedes !== undefined && (typeof supersedes !== "string" || !PLAN_ID.test(supersedes))) throw new Error("expected --supersedes PL-NNNN");
  const text = [
    "# " + plan, "scope: " + line(scope ?? from, "scope"), "phase: " + line(phase ?? handoff.phase, "phase"),
    ...(supersedes ? ["supersedes: " + supersedes] : []),
    "source-handoff: " + from, "source-digest: " + proposalDigest,
    "ruling-handoff: " + ruling, "ruling-digest: " + rulingDigest,
    "claims: " + [...claims].join(", "), "features: " + features.join(", "), "product-base: " + productBase,
    ...packages, "",
  ].join("\n");
  return { path: "plans/" + plan + ".md", text, plan: parsePlan(text) };
}

export function compilePlan(state, options) {
  let result;
  if ("scope-change" in options || "scopeChange" in options) {
    if (["from", "ruling", "plan", "scope", "phase", "base", "supersedes"].some(key => key in options)
        || "scope-change" in options && "scopeChange" in options) throw new Error("scope-change cannot take overrides");
    result = scopeRevision(state, options["scope-change"] ?? options.scopeChange, { live: true });
    if (planHistory(state).first.has(result.path)) return result;
  } else result = render(state, options);
  const errors = validatePlan(result.plan, state);
  if (errors.length) throw new Error(errors.join("\n"));
  return result;
}

function publicationParent(state, path, evidence) {
  const { publication, parents } = planHistory(state);
  const { parent } = publication(path) ?? {};
  if (!parent) throw new Error("restore-history: missing first publication parent for " + path);
  const original = evidence.original(path);
  if (state.files.has(path) && !original.equals(Buffer.from(state.read(path)))) throw new Error("changed original " + path);
  if (!parents.has(parent)) {
    const before = snapshot(state.records, parent);
    if (state.product) before.product = state.product;
    parents.set(parent, before);
  }
  return parents.get(parent);
}

export function compiledPlanProblems(plan, state, { path = "plans/" + plan.id + ".md", text } = {}) {
  try {
    if (Buffer.isBuffer(text)) text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(text);
    const revision = Object.hasOwn(plan, "scope-change") || Object.hasOwn(plan, "scope-digest");
    const compiled = Object.hasOwn(plan, "source-handoff");
    if (!compiled && !revision && !state?.head && !state?.files?.has("loop.json") && !state?.files?.has(path)) return [];
    const evidence = state?.records && (state.revision || state.head) ? authorityEvidence(state) : null;
    if (!evidence && state?.files?.has("loop.json") && JSON.parse(state.read("loop.json")).authorityCut)
      throw new Error("active plans require a pinned records commit");
    const active = evidence?.cut && !evidence.cut.hasRecord(path);
    if (!compiled && !revision && !active) return [];
    if (!compiled || !PLAN_ID.test(plan.id) || path !== "plans/" + plan.id + ".md") throw new Error("expected compiled plan at " + path);
    const present = state.files.has(path);
    const source = present ? state.read(path) : undefined;
    if (present && text !== undefined && text !== source) throw new Error("differs from committed " + path);
    text ??= source;
    const before = present && evidence ? publicationParent(state, path, evidence) : state;
    if (revision && text === undefined) text = scopeRevision(before, plan["scope-change"]).text;
    if (text !== undefined && !isDeepStrictEqual(JSON.parse(JSON.stringify(parsePlan(text))), JSON.parse(JSON.stringify(plan))))
      throw new Error("compiled fields differ from " + path);
    if (before !== state) {
      const chain = verifyDerivationChain(state, { from: plan["source-handoff"], ruling: plan["ruling-handoff"] });
      if (chain.proposalDigest !== plan["source-digest"] || chain.rulingDigest !== plan["ruling-digest"])
        throw new Error("changed derivation chain");
    }
    if (revision) return scopeRevisionProblems({ before, path, text, currentState: present ? state : undefined });
    const expected = render(before, {
      from: plan["source-handoff"], ruling: plan["ruling-handoff"], plan: plan.id, scope: plan.scope,
      phase: plan.phase, supersedes: plan.supersedes, base: plan["product-base"],
    });
    if (text === undefined ? !isDeepStrictEqual(expected.plan, plan) : text !== expected.text)
      throw new Error("compiled plan differs from the admitted contract");
    return [];
  } catch (e) {
    return [plan.id + ": " + e.message];
  }
}
