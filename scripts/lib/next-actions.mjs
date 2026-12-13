// F-0027, D-0070, D-0072, P-0030
import { join } from "node:path";
import { isMetaJudgeStep, JUDGE_FRAME_STEP } from "./blockers.mjs";
import { node } from "./commands.mjs";
import { packageClaimIds, readProposal, verifyDerivationChain } from "./derivation.mjs";
import { computeDispatchPlan, renderDispatchLines } from "./dispatch.mjs";
import { HANDOFFS } from "./handoff.mjs";
import { isPreparedRunner } from "./paseo.mjs";
import { compiledPlanProblems } from "./plan-compile.mjs";
import { isIdle, LEAD_STEPS, plansFrom, reconcilePlans } from "./plan.mjs";
import { scopeInputs, wordHolds } from "./word-scope.mjs";

const readyQuery = (records, plan) => node("plan.mjs", "ready", "--records", records, "--plan", plan);
const check = records => node("records-check.mjs", "--repo", records);
const stepOf = row => row.handoff.replace(/^R-\d{4}-/, "");
const codeRole = row => row.role !== "judge" || !isMetaJudgeStep(stepOf(row));
const release = hold => hold.kind === "task" ? "request reviewer-plan and independent admission for deterministic rendering" : hold.release;
const holds = row => row.holds.map(h => h.kind + " " + h.target + (h.path ? " via " + h.path.join(" -> ") : "")
  + "; release: " + release(h) + (h.computed === false ? " (in words, not checked)" : "")).join(" · ");

export const idleSteps = row => row.command ? [row.command] : row.holds.filter(h => LEAD_STEPS.includes(h.kind)).map(h => h.kind + ": " + h.target + "; " + release(h));

export function dispatchState(cfg, state, { host, base, now, window, summary = false }) {
  if (!state.files.some(path => /^plans\/PL-\d{4}\.md$/.test(path))) return null;
  const view = reconcilePlans(cfg.records, state.revision, cfg.phase, { host, base, now });
  if (!view.state) return view;
  const active = JSON.parse(view.state.read("loop.json") || "{}").authorityCut;
  const needDispatch = !summary || state.files.some(path => path.endsWith("/scope-change-receipt.json"));
  for (const entry of view.plans) {
    const { plan, result } = entry;
    if (!result) continue;
    if (active && !plan["source-handoff"]) {
      if (result.packages.every(p => p.status === "done")) continue;
      entry.needsCompilation = true;
      delete entry.result;
      continue;
    }
    if (!needDispatch) continue;
    try {
      const dp = computeDispatchPlan({ state: view.state, plan, ready: result, product: cfg.product, base, host, window, now });
      entry.dispatch = dp;
      result.packages = dp.packages;
      result.idle = dp.packages.filter(isIdle).map(p => p.id);
      result.ready = dp.packages.filter(p => p.status === "ready").map(p => p.id);
    } catch (err) {
      entry.problem = err.message;
      delete entry.result;
    }
  }
  const rows = view.plans.flatMap(({ plan, result }) => (result?.packages ?? []).map(p => ({ ...p, plan: plan.id })));
  view.idle = rows.filter(isIdle);
  view.unchecked = rows.filter(p => p.unchecked);
  view.frozen = new Set(rows.filter(p => p.holds.some(h => h.kind === "word")).map(p => p.handoff));
  return view;
}

export function nextActions({ cfg, config, round, target, branchHead, reconciled, waiting, frame }) {
  const { records } = cfg;
  const issued = new Map();
  const packages = (reconciled?.plans ?? []).flatMap(({ plan, result }) =>
    (result?.packages ?? []).filter(p => p.status !== "done" && codeRole(p)).map(p => ({ ...p, plan: plan.id })));
  function callFor(role, step = role, at = round, { alarms, intake, proposal, features } = {}) {
    if (role !== "reviewer" && waiting) return [waiting];
    if (role === "judge" && !target) return ["Waiting on the merge of the diverged heads: the judge runs on one integration SHA."];
    if (role === "reviewer" || isMetaJudgeStep(step)) {
      const args = [];
      for (const [key, value] of [["alarms", alarms], ["intake", intake], ["proposal", proposal], ["features", features], ["base", target ?? branchHead]])
        if (value?.length) args.push("--" + key, Array.isArray(value) ? value.join(",") : value);
      if (isPreparedRunner(cfg.agents[role]?.runner)) args.push("--prepare");
      const key = JSON.stringify(args);
      while (issued.has(at + step) && issued.get(at + step) !== key) at++;
      issued.set(at + step, key);
      return [node("call.mjs", config, role, "--round", at, "--step", step, "--render-task", ...args)];
    }
    const rows = packages.filter(p => p.role === role);
    const ready = rows.filter(p => p.status === "ready" && p.command);
    if (ready.length) return ready.map(p => p.command);
    const status = rows.map(p => p.plan + "/" + p.id + " (" + p.handoff + ") is " + p.status + (p.holds.length ? ": " + holds(p) : "."));
    if (rows.length && !rows.some(p => p.holds.some(h => h.kind === "task")))
      return [...status, ...[...new Set(rows.map(p => p.plan))].map(id => readyQuery(records, id))];
    return [...status, "No launchable " + role + " package. Request reviewer-plan, then independent judge-frame admission before compilation.",
      ...callFor("reviewer", "reviewer-plan", round, { features })];
  }

  function admissions(action, snap, handoffs) {
    const judges = handoffs.filter(h => h.role === "judge" && JUDGE_FRAME_STEP.test(h.step) && h.artifacts?.some(a => a.path.endsWith("/ruling.json")));
    const proposals = handoffs.filter(h => h.role === "reviewer" && h.artifacts?.some(a => a.path.endsWith("/proposal.json")));
    if ((!judges.length && !proposals.length) || reconciled?.problem) return;
    const ruled = new Set(), carried = new Map();
    for (const plan of plansFrom(snap)) {
      if (!plan["source-handoff"] || compiledPlanProblems(plan, snap).length) continue;
      const ruling = plan["ruling-handoff"];
      if (!carried.has(ruling)) carried.set(ruling, new Set());
      for (const id of plan.claims.split(", ")) carried.get(ruling).add(id);
    }
    for (const { id: ruling } of judges) {
      let chain;
      try { chain = verifyDerivationChain(snap, { ruling }); }
      catch (err) {
        action("Cannot verify " + ruling + ": " + err.message, HANDOFFS, check(records));
        continue;
      }
      ruled.add(chain.proposalHandoff);
      const pending = chain.ruling.admittedClaimIds.filter(id => !carried.get(ruling)?.has(id));
      if (!pending.length) continue;
      const packaged = new Set(chain.proposal.packages?.flatMap(pkg => packageClaimIds(pkg, chain.proposal)));
      const missing = pending.filter(id => !packaged.has(id));
      action("Admitted claims awaiting compilation: " + pending.join(", "), ruling,
        ...(missing.length ? ["Request reviewer-plan and a new ruling for claims without packages: " + missing.join(", "), ...callFor("reviewer", "reviewer-plan")] : []),
        ...(pending.some(id => packaged.has(id)) ? [node("plan.mjs", "compile", "--records", records, "--from", chain.proposalHandoff, "--ruling", ruling, "--dry-run")] : []));
    }
    for (const { id } of proposals) {
      if (ruled.has(id)) continue;
      try { readProposal(snap, id); }
      catch (err) { action("Cannot verify " + id + ": " + err.message, HANDOFFS, check(records)); continue; }
      action("Independent derivation ruling needed for " + id, HANDOFFS, ...(frame
        ? callFor("judge", "judge-frame", round, { proposal: id }) : callFor("reviewer", "reviewer-frame")));
    }
  }
  return { callFor, admissions };
}

export function scopeSteps(snap, phase, ids) {
  const { global, byPackage } = wordHolds(snap, { phase });
  const lines = [];
  try {
    const { graphDigest, words } = scopeInputs(snap, { phase, ids });
    lines.push("scope-inputs.json graphDigest " + graphDigest, ...words.map(w => w.id + " intakeDigest " + (w.intakeDigest ?? "missing")));
  } catch (error) { lines.push("Cannot verify scope inputs: " + error.message, check(snap.records)); }
  if (global.length) lines.push("Global hold pending independent scope or settlement: " + global.join(", "));
  else lines.push("Local holds affect " + byPackage.size + " package(s). Independent ready work may proceed.");
  return lines;
}

export function showPlans(action, records, view, callFor) {
  if (view.problem) return action(view.problem, "plans/", check(records));
  const source = "plans/, " + HANDOFFS + ", prepared call.json, D-0025";
  for (const { plan, errors, result, problem, needsCompilation, dispatch: dp } of view.plans) {
    const query = readyQuery(records, plan.id);
    if (needsCompilation) {
      action(plan.id + " requires a compiled successor for new calls", source, ...callFor("reviewer", "reviewer-plan"));
      continue;
    }
    if (errors) {
      action("plan " + plan.id + " does not validate", source, ...errors, node("plan.mjs", "validate", join(records, "plans", plan.id + ".md"), "--records", records));
      continue;
    }
    if (problem) { action("plan " + plan.id + " cannot be reconciled: " + problem, source, query); continue; }
    const by = status => result.packages.filter(p => p.status === status);
    const frozen = by("running").filter(p => p.holds.length);
    const waiting = by("waiting").filter(p => !p.idle);
    const steps = [];
    if (result.idle.length) steps.push("Ready by the plan and not started: " + result.idle.join(", ") + " (the A3 item above).");
    for (const p of [...waiting, ...frozen]) {
      steps.push(p.id + " (" + p.handoff + ") " + (p.status === "running" ? "running, landing blocked" : "waits") + ": " + holds(p));
      for (const h of p.holds) if (h.kind === "scope-change")
        steps.push(h.release, "If expansion requires a new admission:", ...callFor("reviewer", "reviewer-plan"));
    }
    if (by("waiting").some(p => p.holds.some(h => h.kind === "task"))) steps.push(...callFor("reviewer", "reviewer-plan"));
    if (plan["source-handoff"]) for (const p of [...by("ready"), ...by("waiting")])
      steps.push(node("plan.mjs", "render-task", "--records", records, "--plan", plan.id, "--package", p.id));
    if (steps.length)
      action(`plan ${plan.id} (${plan.scope}): ${by("ready").length} ready, ${by("waiting").length} waiting, ${by("running").length} running, ${by("done").length} done`,
        source, ...steps, "This reading reserves no capacity and records no launch.", query);
    if (dp && (dp.parallelBatch.actors.length >= 2 || dp.parallelBatch.critics.length >= 2 || dp.needsIntegration))
      action(`Parallel wave (${plan.id}, topology: ${dp.coverage.topology}): ${dp.parallelBatch.actors.length} parallel actor(s), ${dp.parallelBatch.critics.length} ready critic(s)${dp.needsIntegration ? ", integration needed" : ""}`,
        "plans/, D-0059, P-0012", ...renderDispatchLines(dp));
  }
}
