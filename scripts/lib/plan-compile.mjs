// F-0027, D-0030, D-0070
import { isDeepStrictEqual } from "node:util";
import { FEATURE_FILE, parseFeature } from "./blueprint.mjs";
import { packageClaimIds, projectBlueprintFeature, verifyDerivationChain } from "./derivation.mjs";
import { parsePlan, PLAN_ID, validatePlan } from "./plan.mjs";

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

function nextId(state) {
  let last = 0;
  for (const path of state.files) {
    const m = /^plans\/PL-(\d{4})\.md$/.exec(path);
    if (m) last = Math.max(last, Number(m[1]));
  }
  return "PL-" + String(last + 1).padStart(4, "0");
}

function packageLines(pkg, chain, index, claims) {
  for (const id of packageClaimIds(pkg, chain.proposal)) {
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
  if ("settings" in pkg) add("settings", typeof pkg.settings === "string" ? pkg.settings : JSON.stringify(pkg.settings));
  add("acceptance", pkg.acceptance);
  add("handoff", pkg.handoff ?? "R-" + String(chain.judge.round + index + 1).padStart(4, "0") + "-" + pkg.role);
  for (const key of ["hold", "release"]) if (key in pkg) add(key, pkg[key]);
  return lines;
}

function render(state, { from, ruling, plan = nextId(state), scope, phase, supersedes, base }) {
  if (!from) throw new Error("compile needs --from R-NNNN-reviewer-*");
  if (typeof plan !== "string" || !PLAN_ID.test(plan)) throw new Error("expected --plan PL-NNNN");
  const chain = verifyDerivationChain(state, { from, ruling });
  const { proposal, proposalDigest, rulingDigest, handoff, judge } = chain;
  if (!proposal.packages?.length) throw new Error("compile needs a proposal with packages from the reviewer");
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
  const result = render(state, options);
  const errors = validatePlan(result.plan, state);
  if (errors.length) throw new Error(errors.join("\n"));
  return result;
}

export function compiledPlanProblems(plan, state) {
  if (!Object.hasOwn(plan, "source-handoff")) return [];
  try {
    const { plan: expected } = render(state, {
      from: plan["source-handoff"], ruling: plan["ruling-handoff"], plan: plan.id, scope: plan.scope,
      phase: plan.phase, supersedes: plan.supersedes, base: plan["product-base"],
    });
    const fields = new Set([...Object.keys(expected), ...Object.keys(plan)]);
    const errors = [];
    for (const key of fields) {
      if (!Object.hasOwn(expected, key) || !Object.hasOwn(plan, key) || !isDeepStrictEqual(expected[key], plan[key]))
        errors.push(plan.id + ": compiled " + key + " differs from the admitted contract");
    }
    return errors;
  } catch (e) {
    return [plan.id + ": " + e.message];
  }
}
