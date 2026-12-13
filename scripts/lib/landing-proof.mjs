// F-0027, D-0070, D-0072
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { authorityCut, authorityEvidence } from "./authority-cut.mjs";
import { policyProof, provePlan } from "./authority-check.mjs";
import { parsePlan, plansFrom } from "./plan.mjs";
import { renderMetaTask, resolvePackageTask } from "./task-render.mjs";
import { isAncestorFast } from "./dag.mjs";
import { git, run } from "./git-plumbing.mjs";
import { HANDOFFS, parseHandoffs, parseUniqueJSON } from "./handoff.mjs";
import { sha } from "./owner-words-core.mjs";
import { globMatch } from "./plan-globs.mjs";
import { recordsSnapshot } from "./records-commit.mjs";
import { judgeIndependenceProblem } from "./vendor.mjs";

const oid = s => typeof s === "string" && /^[0-9a-f]{40}$/.test(s);
const need = (ok, message) => { if (!ok) throw new Error(message); };
const pinned = (records, rev, product) => ({ ...recordsSnapshot(records, rev, { commit: true }), product });
const config = state => parseUniqueJSON(state.read("loop.json"));
const contains = (repo, a, b) => oid(a) && oid(b) && isAncestorFast(repo, a, b);
const decode = bytes => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);

function productProof(product, candidate, h) {
  const { base, commit, tree } = candidate;
  need([base, commit, tree].every(oid) && base === h.product?.base && commit === h.product.commit
    && (!h.product.tree || h.product.tree === tree), "candidate does not match recorded product");
  const actual = git(product, "--no-replace-objects", "show", "-s", "--format=%H %T %P", commit, "--").split(" ");
  need(actual[0] === commit && actual[1] === tree, "candidate tree does not match product");
  if (base === commit) return [];
  need(same(actual.slice(2), [base]), "expected the original single candidate parent");
  const paths = decode(run("git", ["--no-replace-objects", "-C", product, "diff-tree", "--no-commit-id", "--no-ext-diff",
    "--no-renames", "--name-only", "-z", "-r", base, commit, "--"])).split("\0").filter(Boolean);
  need(paths.length, "empty product commit");
  return paths;
}

function originalRow(row, first, evidence) {
  const { filesCompacted: c, ...rest } = row;
  if (c) {
    need(c.count === first.files.length && c.sha256 === sha(JSON.stringify([...first.files].sort()))
      && evidence.bytesAt("prune/" + c.tombstone + ".md")
      && same(row.files, first.files.filter(path => row.files.includes(path))), "unverified handoff compaction");
    rest.files = first.files;
  }
  need(same(first, rest), "changed original handoff");
}

function attempt(h, original, design) {
  const tag = (h.role === "judge" ? "sealed/judge/" : "evidence/") + String(h.round).padStart(4, "0") + "/" + h.step + "-" + h.attempt;
  const auditPath = tag + "-audit.json", record = h.role === "judge" ? tag + ".md" : h.record;
  need(h.exit === 0 && h.audit.file === auditPath && h.agent.session?.trim() && new Set(h.files).size === h.files.length,
    "missing successful audited session or ambiguous attempt");
  const member = path => {
    need(h.files.includes(path), "missing handoff file " + path);
    return original(path);
  };
  for (const path of h.files) {
    need(!path.split("/").some(s => !s || s === "." || s === ".."), "invalid record membership");
    if (path.startsWith("design/") && h.role === "actor") {
      need(member(tag + "/out/" + path).equals(design(path)), "design differs from actual attempt " + path);
      continue;
    }
    need(path === h.record || path === record || path === auditPath || path === tag + ".log.gz"
      || path === tag + "-arch-facts.json" || path.startsWith(tag + "/out/"), "foreign handoff file " + path);
    if (path === tag + "-arch-facts.json" || path.startsWith(tag + "/out/")) member(path);
  }
  const audit = parseUniqueJSON(decode(member(auditPath)));
  need(audit.id === h.id && audit.attempt === h.attempt && audit.role === h.role && audit.exit === 0
    && same(audit.agent, h.agent) && same(audit.violations, []) && !audit.truncatedCounts?.violations, "audit mismatch");
  need(member(tag + ".log.gz").length, "missing attempt log");
  if (record !== h.record) member(h.record);
  for (const a of h.artifacts ?? []) need(sha(member(a.path)) === a.sha256, "artifact digest mismatch " + a.path);
  const lines = decode(member(record)).split("\n");
  const product = h.product.base + (h.product.base === h.product.commit ? "" : " -> " + h.product.commit);
  need(lines[0] === "# " + h.id && lines[2] === "phase: " + h.phase && lines[3] === "role: " + h.role
    && lines[5] === "view: records@" + h.view && lines[6] === "briefs: " + h.briefs.join(", ")
    && lines[7] === "product: " + product && lines[8].startsWith("audit: 0 violations") && lines[8].endsWith("(" + auditPath + ")"), "attempt header mismatch");
  const count = Number(/^task-lines: (\d+)$/.exec(lines[9])?.[1]);
  need(count > 0 && lines[11] === "## Task (verbatim)" && lines[13] === "```text" && lines[14 + count] === "```", "missing recorded task");
  const task = lines.slice(14, 14 + count).join("\n") + "\n";
  need(h.task === sha(task), "task digest mismatch");
  return task;
}

function configured(h, cfg) {
  const settings = cfg.agents?.[h.role];
  need(settings && h.phase === cfg.phase && same(h.briefs, [cfg.briefs.shared, cfg.briefs[h.role]]), "role, phase or brief mismatch");
  const [runner, provider] = h.agent.runner.split(":");
  need((!settings.runner || settings.runner === runner || settings.runner === h.agent.runner)
    && (!settings.provider || settings.provider === provider || settings.provider === h.agent.provider)
    && ["model", "effort"].every(k => !settings[k] || settings[k] === h.agent[k]), "agent settings mismatch");
  return settings;
}

function metaTask(h, task, view) {
  const field = name => task.split("\n").find(line => line.startsWith(name + ": "))?.slice(name.length + 2);
  const proposalHandoff = field("proposal-handoff");
  const expected = renderMetaTask({ state: view, step: h.step, base: h.product.base, features: h.features,
    intakeIds: field("intake")?.split(", "), alarmKeys: field("alarms")?.split(", "),
    proposalHandoff, proposalDigest: field("proposal-digest") });
  need(expected === task, "unbound meta task");
  if (proposalHandoff) {
    const proposer = parseHandoffs(view.read(HANDOFFS)).find(p => p.id === proposalHandoff);
    for (const rule of ["vendor", "session"]) {
      const issue = judgeIndependenceProblem(h.agent, proposer.agent, rule, { modelVendors: config(view).modelVendors });
      need(!issue, issue);
    }
  }
}

function currentPackage(state, plan, pkg) {
  const plans = plansFrom(state), visited = new Set();
  for (;;) {
    const successors = plans.filter(p => p.supersedes === plan.id);
    if (!successors.length) return;
    need(successors.length === 1 && !visited.has(plan.id), "ambiguous successor");
    visited.add(plan.id);
    plan = successors[0];
    need(plan["scope-change"] && same(plan.packages.find(p => p.id === pkg.id), pkg), "superseded package");
    provePlan(state, plan, state.read("plans/" + plan.id + ".md"), { published: true });
  }
}

function packageTask(h, task, view, product, paths, checkpoints, settings) {
  const { plan: id, package: name, files } = h.dispatch;
  const path = "plans/" + id + ".md", bytes = view.bytes(path);
  need(bytes, "plan missing at writer view");
  const plan = parsePlan(decode(bytes)), packages = plan.packages.filter(p => p.id === name), pkg = packages[0];
  need(plan.id === id && plan.phase === h.phase && plan["source-handoff"] && packages.length === 1 && pkg.role === h.role
    && pkg.handoff === h.id && plan.packages.filter(p => p.handoff === h.id).length === 1 && same(files, pkg.files)
    && same(h.features, plan.features.split(/,\s*/)), "package, features or dispatch mismatch");
  need(!pkg.settings || pkg.settings === "current" || Object.entries(pkg.settings).every(([k, v]) => same(settings[k], v)),
    "package settings mismatch");
  need(contains(product, plan["product-base"], h.product.base), "call base does not descend from admitted product base");
  need(resolvePackageTask({ state: view, plan, pkg }).task === task, "task differs from committed package");
  for (const state of new Set([view, ...checkpoints])) {
    const cut = authorityCut(state);
    need(cut.original(path).equals(bytes), "changed or unverified plan");
    const replay = state.files.has(path) ? state : { ...state, files: new Set([...state.files, path]),
      read: p => p === path ? bytes.toString() : state.read(p) };
    provePlan(replay, plan, bytes.toString(), { published: true });
    currentPackage(state, plan, pkg);
    const cfg = config(state);
    for (const p of paths) need(cfg.owns?.[h.role]?.some(o => p === o || p.startsWith(o.replace(/\/$/, "") + "/"))
      && files.some(pattern => globMatch(pattern, p)), "outside role or package: " + p);
  }
}

function verify({ state, product, handoff, candidate, mode }) {
  need(["publication", "replay", "use"].includes(mode) && candidate && typeof product === "string", "invalid mode or missing target");
  const publishing = mode === "publication", supplied = publishing ? state.before ?? state : state;
  const head = supplied.head ?? supplied.revision;
  need(oid(head) && (!supplied.revision || supplied.revision === head), "expected pinned records commit");
  const now = pinned(supplied.records, head, product), evidence = authorityEvidence(now);
  const cut = evidence.cut, id = typeof handoff === "string" ? handoff : handoff?.id;
  const after = publishing ? state.after ?? (state.tree && recordsSnapshot(now.records, state.tree())) : now;
  need(after?.records === now.records, "publication requires the proposed records tree and its parent");
  const row = parseHandoffs(after.read(HANDOFFS)).find(r => r.id === id);
  need(row && row.role !== "lead-patch" && (typeof handoff === "string" || same(row, handoff)), "missing or mismatched original handoff");
  const first = publishing ? { handoff: row, parent: head } : evidence.handoff(id);
  const h = first.handoff;
  if (publishing) need(!parseHandoffs(now.read(HANDOFFS)).some(r => r.id === id)
    && after.read(HANDOFFS).startsWith(now.read(HANDOFFS)), "duplicate handoff or changed ledger");
  else originalRow(row, h, evidence);
  const parent = publishing ? now : pinned(now.records, first.parent ?? first.commit, product);
  const paths = productProof(product, candidate, h);
  if (parent.files.has("loop.json") && config(parent).product)
    need(realpathSync(resolve(parent.records, config(parent).product)) === realpathSync(product), "mismatched product repository");
  const preCut = !cut || !publishing && cut.ancestor(first.commit, cut.records);
  if (preCut) {
    need(!publishing && (!cut || cut.hasProduct(candidate.commit)), "old handoff cannot authorize a new candidate");
    need(evidence.original(h.record, first.commit).length && h.product, "missing historical record");
    if (h.dispatch) {
      const path = "plans/" + h.dispatch.plan + ".md";
      need(evidence.bytesAt(path, first.commit) || evidence.bytesAt(path, first.parent), "missing historical plan");
    }
    return;
  }
  need(cut.ancestor(cut.activation, h.view) && cut.ancestor(h.view, first.parent), "view must precede publication in active history");
  const view = pinned(now.records, h.view, product);
  const checkpoints = [parent];
  if (mode === "use") checkpoints.push(now);
  for (const s of [view, ...checkpoints]) {
    policyProof(s);
    need(realpathSync(resolve(now.records, config(s).product)) === realpathSync(product), "mismatched product repository");
  }
  need(contains(product, cut.product, h.product.base), "base outside active product history");
  const task = attempt(h, path => {
    if (publishing) {
      need(!cut.firstPublication(path) && after.modes.get(path)?.mode === "100644", "missing or reused attempt file " + path);
      return after.bytes(path);
    }
    need(cut.firstPublication(path)?.commit === first.commit, "attempt file was not first published with handoff " + path);
    return cut.original(path, first.commit);
  }, path => publishing ? after.bytes(path) : evidence.bytesAt(path, first.commit));
  const settings = configured(h, config(view));
  for (const s of checkpoints) configured(h, config(s));
  if (!["actor", "critic"].includes(h.role)) need(!paths.length, "read-only role changed product");
  if (h.dispatch) packageTask(h, task, view, product, paths, checkpoints, settings);
  else {
    need(!paths.length && ["reviewer", "judge"].includes(h.role), "writer needs compiled dispatch");
    metaTask(h, task, view);
  }
}

export function landingProblems(input = {}) {
  try { verify(input); return []; }
  catch (e) { return [{ rule: "landing-proof", path: HANDOFFS, detail: e.message }]; }
}
