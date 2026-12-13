// F-0027, D-0070, D-0072, D-0059
import { spawnSync } from "node:child_process";
import { isDeepStrictEqual as same } from "node:util";
import { normalize } from "../call.mjs";
import { policyProof, provePlan } from "./authority-check.mjs";
import { recordsCut } from "./records-stage.mjs";
import { node as nodeCommand } from "./commands.mjs";
import { computeWaves } from "./dispatch.mjs";
import { isAncestorFast } from "./dag.mjs";
import { git, gitOk, run } from "./git-plumbing.mjs";
import { HANDOFFS, parseHandoffs, parseUniqueJSON } from "./handoff.mjs";
import { landingProblems } from "./landing-proof.mjs";
import { loadPlan, packageOrder, plansFrom, snapshot } from "./plan.mjs";
import { verifyProvenance } from "./provenance.mjs";
import { wordHolds } from "./word-scope.mjs";
import { withVerifiedArchivedHistory } from "./ci.mjs";

const need = (ok, message) => { if (!ok) throw new Error(message); };

export function dispatchAuthority(cfg, state, plan, base) {
  const cut = recordsCut(state);
  if (!cut) {
    need(!cfg.authorityCut, "missing authority activation in committed history");
    return null;
  }
  policyProof(state);
  const policy = normalize(parseUniqueJSON(state.read("loop.json")), state.records);
  for (const k of ["product", "records", "phase", "agents", "owns", "briefs", "workDir", "protected", "branch", "gates", "setup", "sealed", "modelVendors", "judgeIndependence"])
    need(same(policy[k], cfg[k]), "use the committed loop.json setting for " + k);
  need(policy.records === state.records, "wrong records repository");
  if (base) need(isAncestorFast(cfg.product, cut.product, base), "base outside active product history");
  if (plan) {
    provePlan(state, plan, state.read("plans/" + plan.id + ".md"), { published: true });
    if (base) need(isAncestorFast(cfg.product, plan["product-base"], base), "base predates admitted plan inputs");
  }
  return cut;
}

export function packageHolds(state, plan, pkg) {
  const { global, byPackage } = wordHolds(state, { plans: [plan], phase: plan.phase });
  const key = plan.id + "/" + pkg.id, errors = [];
  for (const id of [...global, ...(byPackage.get(key) ?? []).map(h => h.id)])
    errors.push("0-turn grace: un-distilled substantive owner word " + id + " holds " + key + ", settle or run reviewer-distill --render-task");
  const pending = scopeDeferrals(state, plan).get(pkg.id);
  if (pending) errors.push("deferred scope-change, run " + pending.command);
  return errors;
}

export function scopeDeferrals(state, plan) {
  const pending = new Map();
  for (const file of state.files) {
    if (!/^evidence\/\d{4}\/actor(?:-[a-z]+)*-\d+\/out\/scope-change-receipt\.json$/.test(file)) continue;
    const receipt = parseUniqueJSON(state.read(file));
    if (receipt.schema !== "self-loop-scope-receipt/v1" || receipt.dispatch?.plan !== plan.id) continue;
    const pkg = plan.packages.find(p => p.id === receipt.dispatch.package && p.handoff === receipt.id);
    if (!pkg) continue;
    const path = file.replace("-receipt.json", ".json");
    const command = nodeCommand("plan.mjs", "compile", "--records", state.records, "--scope-change", path, "--dry-run");
    pending.set(pkg.id, { path, command });
  }
  return pending;
}

export function checkLanding(state, product, handoff, mode) {
  const { base, commit } = handoff.product;
  const tree = git(product, "--no-replace-objects", "rev-parse", commit + "^{tree}");
  const problems = landingProblems({ state, product, handoff, candidate: { base, commit, tree }, mode });
  need(!problems.length, "landing-proof: " + problems.map(p => p.detail).join(", "));
}

export function checkBase(cfg, state, base) {
  const result = verifyProvenance({ repo: cfg.product, records: cfg.records, sha: base, cfg, mode: "base" });
  need(result.ok, "--base " + base.slice(0, 12) + " failed provenance verification: " + result.reasons.join(", "));
  if (recordsCut(state)) {
    for (const h of parseHandoffs(state.read(HANDOFFS)))
      if (h.product?.commit === base && h.product.base !== base && h.role !== "lead-patch") checkLanding(state, cfg.product, h, "use");
  }
}

const isWriterPkg = p => p.role === "actor" || (p.role === "critic" && p.files.length > 0);

export function integrateWave(input) {
  try {
    const state = snapshot(input.cfg.records);
    const plan = loadPlan(state, input.plan.id);
    need(same(plan, input.plan) && input.cfg.phase === plan.phase && !plansFrom(state).some(p => p.supersedes === plan.id), "stale or superseded integration plan");
    const cut = dispatchAuthority(input.cfg, state, plan);
    return integrate({ ...input, state, plan, cut });
  } catch (e) { return { ok: false, conflicts: [], message: e.message }; }
}

export function writerBranch(cfg) {
  const hasBranch = Boolean(cfg.branch && gitOk(cfg.product, "show-ref", "--verify", "--quiet", `refs/heads/${cfg.branch}`));
  const branchRef = hasBranch && !(cfg.protected ?? []).includes(cfg.branch) ? cfg.branch : null;
  const branchHead = branchRef ? git(cfg.product, "rev-parse", `refs/heads/${branchRef}`) : null;
  const refHead = branchHead ?? (hasBranch ? git(cfg.product, "rev-parse", `refs/heads/${cfg.branch}`)
    : gitOk(cfg.product, "rev-parse", "--verify", "--quiet", "HEAD^{commit}") ? git(cfg.product, "rev-parse", "HEAD^{commit}") : null);
  return { branchRef, branchHead, refHead };
}
export const integratesHandoff = (repo, pkg, h, refHead) => Boolean(h?.product?.commit
  && (h.product.commit !== h.product.base || (pkg.role === "actor" && refHead && !isAncestorFast(repo, h.product.commit, refHead))));

// P-0012, D-0059, design/parallel-dispatch.md#4
function integrate({ cut, cfg, state, plan, wave = null, apply = false }) {
  const waveMap = computeWaves(plan);
  const planWriters = plan.packages.filter(p => isWriterPkg(p) && (wave === null || waveMap.get(p.id) === wave));
  if (!planWriters.length) return { ok: false, conflicts: [], message: `no writer packages in ${plan.id}${wave !== null ? ` wave ${wave}` : ""}` };
  const hist = withVerifiedArchivedHistory(state.records, state);
  const handoffById = new Map(parseHandoffs(hist.read(HANDOFFS)).filter(h => h.phase === plan.phase && hist.files.has(h.record)).map(h => [h.id, h]));
  if (wave !== null) {
    const missing = planWriters.filter(p => !handoffById.has(p.handoff)).map(p => `${p.id} (${p.handoff})`);
    if (missing.length) return { ok: false, conflicts: [], message: `wave ${wave} is incomplete; missing handoff(s): ${missing.join(", ")}` };
  }
  const { branchRef, branchHead, refHead } = writerBranch(cfg);
  const landed = planWriters.flatMap(p => {
    const h = handoffById.get(p.handoff);
    if (!integratesHandoff(cfg.product, p, h, refHead)) return [];
    const files = h.product.commit === h.product.base ? [] : run("git", ["--no-replace-objects", "-C", cfg.product, "diff", "--no-renames", "--name-only", "-z", h.product.base, h.product.commit, "--"]).toString().split("\0").filter(Boolean);
    return [{ id: p.id, role: p.role, handoff: h.id, wave: waveMap.get(p.id), base: h.product.base, commit: h.product.commit, files }];
  });
  if (!landed.length) return { ok: false, conflicts: [], message: `no landed writer commits to integrate for ${plan.id}${wave !== null ? ` wave ${wave}` : ""}` };
  const { ordered } = packageOrder(plan);
  const conflicts = [];
  for (let i = 0; i < landed.length; i++) {
    const aSet = new Set(landed[i].files);
    for (let j = i + 1; j < landed.length; j++) {
      if (ordered(landed[i].id, landed[j].id) && (
        isAncestorFast(cfg.product, landed[i].commit, landed[j].commit)
        || isAncestorFast(cfg.product, landed[j].commit, landed[i].commit)
      )) continue;
      const shared = landed[j].files.filter(f => aSet.has(f));
      if (shared.length) conflicts.push({ left: landed[i].id, right: landed[j].id, files: shared });
    }
  }
  if (conflicts.length) {
    return { ok: false, disjoint: false, conflicts, commits: landed, message: `overlapping modified files across wave actors: ${conflicts.map(c => `${c.left}/${c.right}: ${c.files.join(", ")}`).join("; ")}` };
  }
  if (branchHead) checkBase(cfg, state, branchHead);
  for (const pkg of planWriters) {
    const h = handoffById.get(pkg.handoff);
    if (!h) continue;
    const issues = packageHolds(state, plan, pkg);
    need(!issues.length, issues.join(", "));
    need(h.role === pkg.role && h.product?.commit, "invalid writer " + h.id);
    if (cut) checkLanding(state, cfg.product, h, "use");
    checkBase(cfg, state, h.product.commit);
  }
  const actorCommits = branchHead ? [] : planWriters.filter(p => p.role === "actor").map(p => handoffById.get(p.handoff)?.product?.commit).filter(Boolean);
  const candidates = [...new Set([...(branchHead ? [branchHead] : []), ...landed.map(a => a.commit), ...actorCommits])];
  const independent = candidates.length > 1 ? git(cfg.product, "merge-base", "--independent", ...candidates).split("\n").filter(Boolean) : candidates;
  const parents = branchHead && independent.includes(branchHead) ? [branchHead, ...independent.filter(sha => sha !== branchHead)] : independent;

  let acc = parents[0], mergedTree = git(cfg.product, "rev-parse", `${acc}^{tree}`);
  for (let i = 1; i < parents.length; i++) {
    const res = spawnSync("git", ["-C", cfg.product, "merge-tree", "--write-tree", "--name-only", acc, parents[i]], { encoding: "utf8" });
    if (res.status !== 0) {
      const lines = (res.stdout ?? "").split("\n");
      const conflictFiles = lines.slice(1, lines.indexOf("") > 0 ? lines.indexOf("") : lines.length).filter(Boolean);
      return { ok: false, disjoint: true, conflicts: conflictFiles.map(file => ({ file })), commits: landed, message: `git merge-tree conflict integrating ${parents[i].slice(0, 12)}: ${(res.stderr || res.stdout || "merge conflict").trim()}` };
    }
    mergedTree = res.stdout.trim().split("\n")[0];
    if (i + 1 < parents.length) acc = git(cfg.product, "commit-tree", mergedTree, "-p", acc, "-p", parents[i], "-m", "self-loop: merge-tree fold");
  }

  const base = branchHead ?? landed[0].base;
  if (!apply) return { ok: true, dryRun: true, base, commits: landed, parents, mergedTree, disjoint: true };
  const commit = parents.length === 1 ? parents[0]
    : git(cfg.product, "commit-tree", mergedTree, ...parents.flatMap(p => ["-p", p]), "-m", `self-loop: integrate ${plan.id}${wave !== null ? ` wave ${wave}` : ""} (${landed.map(a => a.id).join(", ")})`);
  need(git(cfg.records, "rev-parse", "HEAD") === state.head, "records changed, retry integration");
  if (branchRef && branchHead !== commit && !gitOk(cfg.product, "update-ref", `refs/heads/${branchRef}`, commit, branchHead)) {
    return { ok: false, conflicts: [], message: `branch ${branchRef} moved concurrently while integrating ${plan.id}` };
  }
  return { ok: true, dryRun: false, base, commit, parents, mergedTree, branch: branchRef, commits: landed, disjoint: true };
}

