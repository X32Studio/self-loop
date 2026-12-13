// F-0027, D-0070, D-0072
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { verifyDerivationChain } from "./derivation.mjs";
import { isAncestorFast } from "./dag.mjs";
import { git } from "./git-plumbing.mjs";
import { HANDOFFS, parseHandoffs } from "./handoff.mjs";
import { sha } from "./owner-words-core.mjs";
import { preparedIn } from "./paseo-child.mjs";
import { compiledPlanProblems, planHistory, renderRevision } from "./plan-compile.mjs";
import { globMatch, validateGlob } from "./plan-globs.mjs";
import { HANDOFF_ID, planPackageMap } from "./plan-lineage.mjs";
import { canonical, parseExactJSON } from "./plan-time-evidence.mjs";
import { parsePlan, plansFrom, PLAN_ID } from "./plan.mjs";
import { resolvePackageTask } from "./task-render.mjs";

const REQUEST = /^evidence\/(\d{4})\/(actor(?:-[a-z]+)*)-([1-9]\d*)\/out\/scope-change\.json$/;
const SCHEMA = "self-loop-scope-change/v1";
const fields = ["schema", "plan", "planDigest", "package", "handoff", "base", "addFiles", "basis", "contracts", "tests", "consumers", "results"];
const need = (ok, detail) => { if (!ok) throw new Error(detail); };
const object = v => v !== null && typeof v === "object" && !Array.isArray(v);
const exact = (v, keys) => object(v) && keys.length === Object.keys(v).length && keys.every(k => Object.hasOwn(v, k));
const text = v => typeof v === "string" && v.trim().length > 0;
const oid = v => text(v) && /^[a-f0-9]{40}$/.test(v);
const strings = list => Array.isArray(list) && list.every(text);
const distinct = list => strings(list) && list.length === new Set(list).size;
const matches = (path, patterns) => patterns.some(p => globMatch(p, path));
const owned = (path, roots) => roots.some(root => path === root || path.startsWith(root.replace(/\/$/, "") + "/"));
const relative = p => text(p) && !/^[a-z]:|[\\\x00-\x1f\x7f]/i.test(p)
  && p.split("/").every(part => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
const literal = p => relative(p) && !/[*?[\]{}]|[!+@]\(/.test(p);
const config = state => parseExactJSON(planHistory(state).evidence.bytesAt("loop.json"));
const productOf = (state, cfg) => resolve(state.records, state.product ?? cfg.product);
const has = (state, id) => parseHandoffs(state.read(HANDOFFS)).some(h => h.id === id);

function checkShape(r) {
  need(exact(r, fields) && r.schema === SCHEMA && text(r.basis) && PLAN_ID.test(r.plan) && oid(r.base), "invalid scope-change request");
  need(distinct(r.addFiles) && r.addFiles.length && r.addFiles.every(literal), "addFiles requires distinct literal repository paths");
  for (const key of ["contracts", "tests", "consumers"])
    need(strings(r[key]) && r[key].every(s => !/[\x00-\x1f]|^\/|(?:^|\/)\.\.(?:\/|$)/.test(s)), key + " must list concrete references");
  need(Array.isArray(r.results) && distinct(r.results.map(row => row?.package)) && r.results.every(row =>
    exact(row, ["package", "status", "basis"]) && text(row.basis) && ["reusable", "reference", "redo"].includes(row.status)),
  "invalid scope-change results");
}

function checkAttempt(state, r, a) {
  checkShape(r);
  need(a?.role === "actor" && a.id === r.handoff && Number.isSafeInteger(a.attempt) && a.attempt > 0
    && oid(a.view) && isAncestorFast(state.records, a.view, state.head ?? state.revision) && a.base === r.base && a.head === r.base, "scope-change requires the original Actor attempt, view and unchanged base");
  const audit = a.audit;
  need(audit?.id === a.id && audit.role === a.role && audit.attempt === a.attempt && audit.exit === 0
    && Array.isArray(audit.violations) && !audit.violations.length && !audit.truncatedCounts?.violations
    && text(a.agent?.runner) && canonical(a.agent) === canonical(audit.agent), "scope-change audit or agent mismatch");
  const path = "plans/" + r.plan + ".md", { evidence } = planHistory(state);
  const bytes = evidence.original(path);
  need(state.files.has(path) && sha(bytes) === r.planDigest && bytes.equals(evidence.bytesAt(path, a.view)),
    "scope-change plan digest or view mismatch");
  const plan = parsePlan(bytes.toString()), pkg = plan.packages.find(p => p.id === r.package);
  need(plan.id === r.plan && plan["source-handoff"] && pkg?.role === "actor" && pkg.handoff === r.handoff
    && a.dispatch?.plan === r.plan && a.dispatch.package === r.package && isDeepStrictEqual(a.dispatch.files, pkg.files),
  "scope-change requires the matching compiled Actor dispatch");
  const errors = compiledPlanProblems(plan, state);
  need(!errors.length, errors.join("\n"));
  need(!plansFrom(state).some(p => p.supersedes === plan.id), "scope-change predecessor is superseded");
  const cfg = config(state), settings = cfg.agents?.actor;
  if (settings) need((!settings.model || a.agent.model === settings.model)
    && (!settings.runner || a.agent.runner.split(":")[0] === settings.runner), "scope-change requires the configured Actor");
  need(cfg.phase === plan.phase && isAncestorFast(productOf(state, cfg), plan["product-base"], a.base),
    "scope-change needs the admitted phase and a product base descending from the plan");
  need(a.task === sha(resolvePackageTask({ state, plan, pkg }).task), "scope-change task digest mismatch");
  need(!has(state, a.id), "scope-change attempt has a successful handoff");
  need(r.results.every(row => plan.packages.some(p => p.id === row.package)), "unknown scope-change result package");
  const peers = plan.packages.filter(p => p !== pkg).flatMap(p => p.files);
  need(distinct(a.changed) && a.changed.every(p => relative(p) && owned(p, cfg.owns.actor)
    && matches(p, pkg.files) && !matches(p, peers) && !matches(p, a.dispatch.peerFiles ?? []) && !r.addFiles.includes(p)),
  "scope-change cannot include peer or out-of-domain edits");
}

export function scopeRequestProblems({ state, request, attempt }) {
  try {
    checkAttempt(state, request, attempt);
    return [];
  } catch (error) { return [error.message]; }
}

function readRequest(state, path, current) {
  const [, round, step, n] = REQUEST.exec(path), tag = path.slice(0, path.indexOf("/out/"));
  const { evidence, publication } = planHistory(state);
  const files = { request: path, audit: tag + "-audit.json", log: tag + ".log.gz",
    report: tag + "/out/report.md", diff: tag + "/out/scope-change.diff" };
  const receipt = tag + "/out/scope-change-receipt.json";
  const published = publication(path);
  need(published?.parent, "missing committed scope-change " + path);
  evidence.preload([receipt, ...Object.values(files)]);
  const now = current && planHistory(current).evidence;
  now?.preload([receipt, ...Object.values(files)]);
  const read = file => {
    need(publication(file)?.commit === published.commit, "missing or unbound scope-change evidence " + file);
    const bytes = evidence.original(file);
    if (now) need(bytes.equals(now.original(file)), "changed scope-change evidence " + file);
    return bytes;
  };
  const proof = parseExactJSON(read(receipt));
  need(proof.schema === "self-loop-scope-receipt/v1" && proof.id === "R-" + round + "-" + step && proof.attempt === Number(n)
    && oid(proof.view) && isAncestorFast(state.records, proof.view, published.parent),
  "scope-change receipt must bind this attempt to a preceding view");
  const bound = {};
  for (const [key, file] of Object.entries(files)) {
    bound[key] = read(file);
    need(sha(bound[key]) === proof[key], "scope-change receipt digest mismatch for " + file);
  }
  const request = parseExactJSON(bound.request), attempt = { ...proof, audit: parseExactJSON(bound.audit) };
  need(bound.log.length && text(bound.report.toString()) && Boolean(bound.diff.length) === Boolean(attempt.changed?.length),
    "missing deferred log, report or diff");
  const problems = scopeRequestProblems({ state, request, attempt });
  need(!problems.length, problems.join("\n"));
  if (now) need(sha(now.original("plans/" + request.plan + ".md")) === request.planDigest, "changed predecessor");
  return { request, digest: proof.request };
}

function liveDomains(state, cfg) {
  const product = productOf(state, cfg);
  const common = git(product, "rev-parse", "--path-format=absolute", "--git-common-dir");
  let claims = [];
  try { claims = parseExactJSON(readFileSync(join(common, "self-loop-writers", "claims.json"))); }
  catch (e) { if (e.code !== "ENOENT") throw e; }
  const live = claims.map(c => c.binding);
  if (cfg.workDir) {
    const workDir = resolve(state.records, cfg.workDir);
    for (const w of preparedIn({ ...cfg, product, records: state.records, workDir }, { includeStale: true })) {
      if (w.liveWorkspace && !w.cancelled && !w.recorded && ["actor", "critic"].includes(w.role))
        live.push({ handoff: w.id, files: w.dispatch?.files ?? [] });
    }
  }
  return live;
}

function expansion(state, prior, current, r, live) {
  const chain = verifyDerivationChain(state, { from: prior["source-handoff"], ruling: prior["ruling-handoff"] });
  const ceiling = chain.proposal.packages.find(p => p.id === r.package)?.scopeFiles;
  const cfg = config(state), owners = cfg.owns?.actor;
  const conflicts = current.flatMap(plan => plan.packages.map(p => ({ handoff: p.handoff, files: p.files })));
  if (live) conflicts.push(...liveDomains(state, cfg));
  const additions = r.addFiles.toSorted();
  if (strings(ceiling)) {
    try { ceiling.forEach(validateGlob); }
    catch (e) { throw new Error("return " + r.handoff + " to reviewer-plan for invalid scopeFiles: " + e.message); }
  }
  const blocked = additions.filter(path => !strings(ceiling) || !matches(path, ceiling) || !strings(owners)
    || !owned(path, owners) || conflicts.some(p => p.role === "lead-patch" ? p.files.includes(path) : matches(path, p.files)));
  need(!blocked.length, "return " + r.handoff + " and conflicting paths " + blocked.join(", ")
    + " to reviewer-plan for fresh admission, or reviewer-frame for a changed promise");
  return additions;
}

function inventory(state) {
  const { first, evidence } = planHistory(state);
  const archived = [...first.keys()].filter(path => /^plans\/PL-\d{4}\.md$/.test(path) && !state.files.has(path));
  evidence.preload(archived);
  const plans = plansFrom(state);
  const historical = archived.map(path => {
    const plan = parsePlan(evidence.original(path).toString());
    need(path === "plans/" + plan.id + ".md", "archived plan ID differs from " + path);
    return plan;
  });
  return { plans, all: [...plans, ...historical] };
}

function lastRound(state, plans) {
  let last = 0;
  const include = n => { if (Number.isInteger(n)) last = Math.max(last, n); };
  for (const path of planHistory(state).first.keys()) {
    const m = /^(?:rounds\/(\d{4})-|(?:evidence|sealed\/judge)\/(\d{4})\/[a-z-]+-\d+-audit\.json$)/.exec(path);
    if (m) include(Number(m[1] ?? m[2]));
  }
  for (const plan of plans)
    for (const pkg of plan.packages) include(Number(HANDOFF_ID.exec(pkg.handoff)?.[1]));
  for (const h of parseHandoffs(state.read(HANDOFFS))) include(h.round);
  for (const line of state.read("metrics/trajectory.jsonl").split("\n").filter(Boolean)) include(parseExactJSON(line).round);
  return last;
}

function revise(prior, target, additions, round) {
  const byRef = planPackageMap(prior), affected = new Set([target]), consumers = new Map();
  for (const pkg of prior.packages) {
    const releases = pkg.release?.split(",").map(part => part.trim()).filter(ref => HANDOFF_ID.test(ref)) ?? [];
    for (const ref of [...pkg.needs, ...(pkg.reviews ?? []), ...releases]) {
      const dependency = byRef.get(ref);
      if (!dependency) continue;
      if (!consumers.has(dependency.id)) consumers.set(dependency.id, []);
      consumers.get(dependency.id).push(pkg.id);
    }
  }
  for (const id of affected) for (const consumer of consumers.get(id) ?? []) affected.add(consumer);
  const remap = new Map(), results = [];
  for (const pkg of prior.packages) {
    if (!affected.has(pkg.id)) continue;
    const [, , role, suffix] = HANDOFF_ID.exec(pkg.handoff);
    need(++round <= 9999, "handoff rounds exhausted");
    remap.set(pkg.handoff, "R-" + String(round).padStart(4, "0") + "-" + role + suffix);
    results.push({ package: pkg.id, status: "redo", basis: pkg.id === target ? "changed files" : "changed input lineage" });
  }
  const mapped = ref => remap.get(ref) ?? ref;
  const packages = prior.packages.map(pkg => !affected.has(pkg.id) ? pkg : {
    ...pkg, handoff: mapped(pkg.handoff), needs: pkg.needs.map(mapped),
    ...(pkg.reviews ? { reviews: pkg.reviews.map(mapped) } : {}),
    ...(pkg.release ? { release: pkg.release.split(",").map(v => remap.has(v.trim()) ? v.replace(v.trim(), mapped(v.trim())) : v).join(",") } : {}),
    ...(pkg.id === target ? { files: [...pkg.files, ...additions] } : {}),
  });
  return { packages, results };
}

export function scopeRevision(state, path, { live = false, currentState } = {}) {
  need(text(path) && REQUEST.test(path), "expected a committed Actor attempt path ending in /out/scope-change.json");
  const { plans, all } = inventory(state);
  const existing = all.filter(p => p["scope-change"] === path);
  if (existing.length) {
    need(live && existing.length === 1, "scope-change has already been applied");
    const [plan] = existing, file = "plans/" + plan.id + ".md";
    const original = planHistory(state).evidence.original(file).toString();
    const replay = state.files.has(file) ? state : { ...state, files: new Set([...state.files, file]),
      read: path => path === file ? original : state.read(path) };
    const errors = compiledPlanProblems(plan, replay);
    need(!errors.length, errors.join("\n"));
    return { path: file, text: original, plan };
  }
  const { request, digest } = readRequest(state, path, currentState);
  const replaced = new Set(all.map(p => p.supersedes));
  const current = plans.filter(p => !replaced.has(p.id));
  const prior = current.find(p => p.id === request.plan);
  need(prior && !current.some(p => p !== prior && p.phase === prior.phase && p.scope === prior.scope),
    "superseded or ambiguous predecessor, request the current compiled plan");
  const additions = expansion(state, prior, current.filter(p => p.phase === prior.phase), request, live);
  const { packages, results } = revise(prior, request.package, additions, lastRound(state, all));
  return renderRevision(state, prior, packages, path, digest, results);
}

export function scopeRevisionProblems({ before, path, text, currentState }) {
  try {
    if (Buffer.isBuffer(text)) text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(text);
    need(typeof text === "string", "missing scope-change plan bytes");
    const result = scopeRevision(before, parsePlan(text)["scope-change"], { currentState });
    need(result.path === path && result.text === text, "scope-change revision differs from exact compiler output");
    return [];
  } catch (error) { return [path + ": " + error.message]; }
}
