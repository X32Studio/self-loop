// F-0008, F-0015, F-0020, D-0015, D-0016, D-0017, D-0058, D-0060, P-0011, R-0055-judge-frame-hygiene, R-0060-judge-frame-doc-system
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hostname } from "node:os";
import { isDeepStrictEqual as same } from "node:util";
import { dispatchAuthority, checkBase } from "./dispatch-integration.mjs";
import { validateDispatchCall } from "./dispatch.mjs";
import { hostLoad, resolveOwnerStore } from "./registry.mjs";
import { parsePlan, plansFrom } from "./plan.mjs";
import { compiledPlanProblems } from "./plan-compile.mjs";
import { scopeInputs, wordHolds } from "./word-scope.mjs";
import { reserveWriter, releaseWriter } from "./write-reservation.mjs";
import { preparationFile } from "./paseo-child.mjs";
import { UsageError } from "./args.mjs";
import { taskFeatures } from "./blueprint.mjs";
import { extractHandoffArtifacts, projectTargetWords, readProposal } from "./derivation.mjs";
import { recordsSnapshot } from "./records-commit.mjs";
import { renderMetaTask, resolvePackageTask, verifyRenderedTask } from "./task-render.mjs";
import { collectArchFacts } from "./arch-facts.mjs";
import { ARCH_STEP, JUDGE_FRAME_STEP, docAlignCadenceOf, docAlignState, outerCadenceOf, outerLoopState } from "./cadence.mjs";
import { withVerifiedArchivedHistory } from "./ci.mjs";
import { node as nodeCommand } from "./commands.mjs";
import { undiagnosedAlarms } from "./diagnosis.mjs";
import { git, gitOk } from "./git-plumbing.mjs";
import { HANDOFFS, parseHandoffs, recordOf } from "./handoff.mjs";
import { sha } from "./owner-words.mjs";
import { isPreparedRunner } from "./paseo.mjs";
import { globMatch } from "./plan-globs.mjs";
import { DISPLAY_SHA_LEN, SSOT_SYNC, parseSyncRows } from "./ssot.mjs";
import { preparedIn as defaultPreparedIn } from "./paseo-child.mjs";
import { parseWindows, windowAlarmKey, WINDOWS, windowState } from "./window-state.mjs";
import { ownerTree } from "../records-check.mjs";
import { parseRows, TRAJECTORY } from "../trajectory.mjs";

export class Stop extends Error { constructor(code, message) { super(message); this.code = code; } }
export const EXIT = { done: 0, failure: 1, gate: 2, violation: 6, records: 7, usage: 64 };
const stopError = (deps, code, message) => (deps?.Stop ? new deps.Stop(code, message) : Object.assign(new Error(message), { code }));

const VIEW_HIST_CACHE = new WeakMap();

function viewHistory(cfg, view, viewPaths) {
  const prev = VIEW_HIST_CACHE.get(viewPaths);
  if (prev && prev.records === cfg.records && prev.view === view) return prev.hist;
  const read = p => viewPaths.has(p) ? git(cfg.records, "show", `${view}:${p}`) : "";
  const hist = withVerifiedArchivedHistory(cfg.records, { head: view, files: viewPaths, read });
  VIEW_HIST_CACHE.set(viewPaths, { records: cfg.records, view, hist });
  return hist;
}

export function viewHandoffs(cfg, view, viewPaths) {
  if (!viewPaths.has(HANDOFFS)) return [];
  const hist = viewHistory(cfg, view, viewPaths);
  return parseHandoffs(hist.read(HANDOFFS)).filter(h => h.phase === cfg.phase && hist.files.has(h.record));
}

export function lastOuterBaselineSha(cfg, view, viewPaths) {
  const handoffs = viewHandoffs(cfg, view, viewPaths);
  const { baseline } = outerLoopState({ handoffs, phase: cfg.phase });
  const sha = baseline?.product?.base ?? baseline?.product?.commit ?? null;
  return sha && gitOk(cfg.product, "cat-file", "-e", `${sha}^{commit}`) ? sha : null;
}

export function archBaselineFacts(cfg, view, viewPaths, baseline, validBase) {
  if (!baseline || !ARCH_STEP.test(baseline.step ?? "")) return null;
  const factsPath = (baseline.files ?? []).find(p => p.endsWith("arch-facts.json") && viewPaths.has(p));
  if (factsPath) {
    try { return JSON.parse(git(cfg.records, "show", `${view}:${factsPath}`)); } catch {}
  }
  if (validBase) {
    try { return collectArchFacts(cfg.product, validBase); } catch {}
  }
  return null;
}

export function refuseUndiagnosed(cfg, view, round, deps = {}) {
  const exit = deps.EXIT ?? EXIT;
  let open;
  try { open = undiagnosedAlarms(cfg.records, view, cfg.phase, { repo: cfg.product }); }
  catch (e) { throw stopError(deps, exit.records, `the trajectory or hand-offs at view ${view.slice(0, DISPLAY_SHA_LEN)} cannot be read for the alarm check: ${e.message}`); }
  if (!open.length) return;
  const keys = open.map(a => a.key);
  const letters = "bcdefghijklmnopqrstuvwxyz";
  let step = "reviewer-diagnosis";
  for (let i = 0; gitOk(cfg.records, "cat-file", "-e", `HEAD:${recordOf(round, step)}`) && i < letters.length; i++) step = `reviewer-diagnosis-${letters[i]}`;
  const prepareFlag = isPreparedRunner(cfg.agents.reviewer?.runner) ? ["--prepare"] : [];
  throw stopError(deps, exit.records, [
    `phase ${cfg.phase} has ${open.length} alarm(s) that no reviewer-diagnosis hand-off recorded after them names (records ${view.slice(0, DISPLAY_SHA_LEN)}; no model was called):`,
    ...open.map(a => `  ${a.key}  (row of round ${a.round}: ${a.message})`),
    "Diagnose first with the structured alarm keys",
    `  alarms: ${keys.join(", ")}`,
    `then run ${nodeCommand("call.mjs", cfg.configFile ?? "<config.json>", "reviewer", "--round", round, "--step", step, "--render-task", "--alarms", keys.join(","), ...prepareFlag)}`,
  ].join("\n"));
}

export function refuseExhaustedWindow(cfg, view, viewPaths, round, deps = {}) {
  const exit = deps.EXIT ?? EXIT;
  if (!viewPaths.has(WINDOWS)) return { mode: "normal", active: null, actorBlocked: false };
  let win;
  try {
    const windows = parseWindows(git(cfg.records, "show", `${view}:${WINDOWS}`), WINDOWS);
    const handoffs = viewHandoffs(cfg, view, viewPaths);
    const rows = viewPaths.has(TRAJECTORY) ? parseRows(git(cfg.records, "show", `${view}:${TRAJECTORY}`)).filter(r => r.phase === cfg.phase) : [];
    win = windowState({ windows, handoffs, rows, phase: cfg.phase, nextRound: round });
  } catch (e) {
    throw stopError(deps, exit.records, `the windows ledger at view ${view.slice(0, DISPLAY_SHA_LEN)} cannot be read: ${e.message}`);
  }
  if (!win.actorBlocked) return win;
  const w = win.active;
  const alarmKey = windowAlarmKey(cfg.phase, w.id);
  throw stopError(deps, exit.records, [
    `bounded window ${w.id} in phase ${cfg.phase} exhausted its horizon (${win.usedActorRounds}/${w.horizon} actor rounds used, start ${w.startRound}, end ${w.endRound}); further actor calls are refused until the window is closed (no model was called).`,
    "Verify (suite-green, CI if configured, critic, different-vendor judge) and close with:",
    `  ${nodeCommand("window.mjs", "close", "--records", cfg.records, "--id", w.id, "--verdict", "verified", "--commit", "<integration-sha>", ...(cfg.configFile ? ["--config", cfg.configFile] : []))}`,
    `Or run reviewer-diagnosis with \`alarms: ${alarmKey}\` and close reframed with:`,
    `  ${nodeCommand("window.mjs", "close", "--records", cfg.records, "--id", w.id, "--verdict", "reframed")}`,
  ].join("\n"));
}

export function refuseOuterLoopOverdue(cfg, view, viewPaths, base, round, win, packageFiles = null, deps = {}) {
  if (win && (win.mode === "slack" || win.mode === "converging")) return;
  const exit = deps.EXIT ?? EXIT;
  const listPrepared = deps.preparedIn ?? defaultPreparedIn;
  let outerCfg, handoffs, rows;
  try {
    outerCfg = outerCadenceOf(cfg);
    handoffs = viewHandoffs(cfg, view, viewPaths);
    rows = viewPaths.has(TRAJECTORY) ? parseRows(git(cfg.records, "show", `${view}:${TRAJECTORY}`)).filter(r => r.phase === cfg.phase) : [];
  } catch (e) {
    throw stopError(deps, exit.records, `outer-loop cadence check failed at view ${view.slice(0, DISPLAY_SHA_LEN)}: ${e.message}`);
  }
  const baseCheck = outerLoopState({ handoffs, rows, phase: cfg.phase });
  const baselineSha = baseCheck.baseline?.product?.base ?? baseCheck.baseline?.product?.commit ?? null;
  const validBase = baselineSha && gitOk(cfg.product, "cat-file", "-e", `${baselineSha}^{commit}`) ? baselineSha : null;
  const baselineFacts = archBaselineFacts(cfg, view, viewPaths, baseCheck.baseline, validBase);
  const currentFacts = collectArchFacts(cfg.product, base, { baselineSha: validBase });
  const outer = outerLoopState({
    handoffs, rows, currentFacts, baselineFacts, prepared: listPrepared(cfg), packageFiles,
    deliveries: outerCfg.deliveries, outerGrace: outerCfg.outerGrace, phase: cfg.phase, targetSha: base,
  });
  if (!outer.blocked) return;
  const reasons = [];
  if (outer.t1Due) reasons.push(`T1 delivery cadence (${outer.deliveriesSince}/${outer.deliveries} committed deliveries, grace +${outer.outerGrace} exceeded)`);
  if (outer.t3Due) reasons.push(`T3 arch-facts breach (${outer.archBreaches.map(b => `${b.kind} ${b.path}: ${b.detail}`).join("; ")})`);
  const prepareFlag = isPreparedRunner(cfg.agents.reviewer?.runner) ? ["--prepare"] : [];
  throw stopError(deps, exit.records, [
    `outer loop is hard-due in phase ${cfg.phase}: ${reasons.join("; ")}; further actor calls are refused until reviewer-architecture commits (no model was called).`,
    "Run read-only architectural review:",
    `  ${nodeCommand("call.mjs", cfg.configFile ?? "<config.json>", "reviewer", "--round", round, "--step", "reviewer-architecture", "--base", base, "--render-task", ...prepareFlag)}`,
  ].join("\n"));
}

export function refuseUndistilledOwnerWords(cfg, view, round, deps = {}) {
  const exit = deps.EXIT ?? EXIT;
  const state = recordsSnapshot(cfg.records, "HEAD");
  const holds = wordHolds(state, { phase: cfg.phase });
  const pending = ownerTree(state).undecided.filter(w => holds.global.includes(w.id));
  if (!pending.length) return;
  const prepareFlag = isPreparedRunner(cfg.agents.reviewer?.runner) ? ["--prepare"] : [];
  throw stopError(deps, exit.records, [
    `phase ${cfg.phase} has ${pending.length} un-distilled substantive owner word(s) (0-turn grace; no model was called):`,
    ...pending.map(w => `  ${w.id} (${w.time}): ${w.text.replace(/\s+/g, " ").slice(0, 120)}`),
    "Settle by a valid owner-words.mjs mark or a captured judge-frame assessment. Start with:",
    `  ${nodeCommand("call.mjs", cfg.configFile ?? "<config.json>", "reviewer", "--round", round, "--step", "reviewer-distill", "--render-task", ...prepareFlag)}`,
  ].join("\n"));
}

export function checkDocCadence(cfg, state, window, pkgFiles, deps) {
  if (!docAlignCadenceOf(cfg).configured) return;
  const all = plansFrom(state).filter(p => !p.phase || p.phase === cfg.phase);
  const plans = all.filter(p => !all.some(o => o.supersedes === p.id));
  const rows = parseRows(state.read(TRAJECTORY)).filter(r => r.phase === cfg.phase);
  const ssotSyncRows = parseSyncRows(state.read(SSOT_SYNC));
  refuseDocAlignOverdue(cfg, state.head, {
    handoffs: viewHandoffs(cfg, state.head, state.files), rows, plans, ssotSyncRows, activeWindow: window, pkgFiles,
  }, deps);
}

function docAlignTargets(cfg) {
  const targets = [];
  for (const entry of cfg?.ssot?.entries ?? []) {
    if (!entry?.monoContract) continue;
    if (typeof entry.doc === "string" && entry.doc) targets.push(entry.doc);
    if (typeof entry.diagram === "string" && entry.diagram) targets.push(entry.diagram);
  }
  return targets.length ? [...new Set(targets)] : ["docs/MONO.md", "docs/architecture.drawio"];
}

export function refuseDocAlignOverdue(cfg, view, {
  handoffs = [], rows = [], plans = [], ssotSyncRows = [], activeWindow = null,
  role = "actor", pkgFiles = null, productRepo = null, Stop = null, EXIT: exitCodes = null,
} = {}, deps = {}) {
  if (role !== "actor") return;
  const state = docAlignState({ cfg, handoffs, rows, plans, ssotSyncRows, productRepo: productRepo ?? cfg?.product ?? null, activeWindow });
  if (!state.enabled || !state.overdue || state.deferredByWindow) return state;
  const targets = docAlignTargets(cfg);
  const files = Array.isArray(pkgFiles) ? pkgFiles : [];
  if (files.some(p => targets.some(t => p === t || globMatch(p, t)))) return state;
  const errDeps = deps?.Stop ? deps : (Stop ? { Stop } : {});
  const exit = deps?.EXIT ?? exitCodes ?? EXIT;
  const targetText = targets.join(" & ");
  const cmdArgs = cfg?.configFile ? ["--config", cfg.configFile] : cfg?.records ? ["--records", cfg.records] : [];
  const cmd = nodeCommand("self-loop.mjs", "doc-align", ...cmdArgs, "--apply");
  const viewText = typeof view === "string" && view ? ` at view ${view.slice(0, DISPLAY_SHA_LEN)}` : "";
  throw stopError(errDeps, exit.records, [
    `doc-align is overdue in phase ${cfg?.phase ?? "current"}${viewText}: ${state.completedProposals}/${state.threshold} completed proposals (grace +${state.grace} exceeded); unrelated actor calls are refused until ${targetText} is aligned (no model was called).`,
    `Run deterministic alignment/pruning (${cmd}) or dispatch an actor package touching ${targetText}.`,
  ].join("\n"));
}

// F-0027, D-0070
export function taskOptions(args) {
  const list = key => key in args ? args[key].split(",").map(v => v.trim()) : [];
  const renderTask = "render-task" in args;
  if (args["render-task"]) throw stopError(null, EXIT.usage, "--render-task takes no text");
  return { renderTask, candidate: args["scope-candidate"], proposal: args.proposal, intakeIds: list("intake"), alarmKeys: list("alarms"), features: args.features === "none" ? "none" : list("features") };
}

function callProjection(cfg, role, step, view, proposal, intakeIds, candidate) {
  const judgeFrame = role === "judge" && JUDGE_FRAME_STEP.test(step);
  if (proposal !== undefined && (!judgeFrame || !proposal)) throw new UsageError("--proposal needs a judge-frame step and a reviewer hand-off");
  if (role !== "reviewer" && !judgeFrame) return {};
  const snap = recordsSnapshot(cfg.records, view, { commit: true });
  const source = proposal ? readProposal(snap, proposal) : null;
  const ids = [...new Set([...intakeIds, ...(source?.proposal.sourceWords ?? [])])];
  const { states, open } = ownerTree(snap);
  const words = states.map(({ word, intake }) => intake ? word : { ...word, sha256: sha(word.text) });
  const projection = projectTargetWords({ role, step, words, open, ids, intakes: states.map(s => s.intake).filter(Boolean) });
  if (candidate && !projection) throw new UsageError("--scope-candidate requires a scope assessment");
  let scope;
  if (projection) {
    const plans = [];
    if (candidate) {
      const text = readFileSync(candidate, "utf8"), plan = parsePlan(text);
      const problems = compiledPlanProblems(plan, snap, { text });
      if (!plan["source-handoff"] || problems.length) throw new Error("invalid compiled scope candidate " + problems.join(", "));
      plans.push(plan);
    }
    scope = JSON.stringify(scopeInputs(snap, { phase: cfg.phase, ids, plans }), null, 2) + "\n";
  }
  return { projection, source, scope };
}

export function callInputs(cfg, { role, step, task, view, viewFiles, viewPaths, base, state, dispatch, options, round }) {
  const { renderTask, proposal, intakeIds = [], alarmKeys = [], features = [] } = options;
  try {
    const cut = dispatchAuthority(cfg, state, dispatch?.plan, base);
    const pinned = cut && recordsSnapshot(cfg.records, view, { commit: true });
    if (cut) {
      if (!cut.ancestor(cut.activation, view) || !cut.ancestor(view, state.head)) throw new Error("view outside active authority history");
      dispatchAuthority(cfg, pinned, dispatch?.plan, base);
      if (dispatch && !state.bytes("plans/" + dispatch.plan.id + ".md").equals(pinned.bytes("plans/" + dispatch.plan.id + ".md")))
        throw new Error("plan differs from launched view");
    }
    const { projection, source, scope } = callProjection(cfg, role, step, view, proposal, intakeIds, options.candidate);
    const binding = source ? { proposalHandoff: source.proposalHandoff, proposalDigest: source.proposalDigest } : {};
    if (dispatch) {
      const { plan, pkg } = dispatch;
      if (cut || renderTask || Object.hasOwn(plan, "source-handoff")) {
        const expected = resolvePackageTask({ cfg, state, plan, pkg }).task;
        if (task !== undefined && Object.hasOwn(plan, "source-handoff")) {
          const result = verifyRenderedTask(expected, task, { records: cfg.records, plan: plan.id, pkg: pkg.id });
          if (!result.ok) throw new Error(result.message);
        }
        task = expected;
      }
    } else if (renderTask || cut) {
      const pointers = { step, intakeIds, alarmKeys, features, base, ...binding };
      const expected = renderMetaTask({ state: pinned || undefined, ...pointers });
      if (cut && task !== undefined) {
        const diff = verifyRenderedTask(expected, task, { records: cfg.records, round, ...pointers });
        if (!diff.ok) throw new Error(diff.message);
      }
      task = expected;
      binding.pointers = pointers;
    }
    if (Buffer.isBuffer(task)) task = task.toString("utf8");
    if (typeof task !== "string" || !task.trim()) throw new UsageError("--task must name a non-empty file");
    const declared = taskFeatures(task, role, step);
    const missing = declared.find(fid => !viewPaths.has(`blueprint/${fid}.md`));
    if (missing) throw new Error(`features: ${missing} is not a regular blueprint record at view ${view.slice(0, DISPLAY_SHA_LEN)}`);
    if (source) binding.proposalBytesDigest = sha(source.bytes);
    if (projection) {
      binding.scopeDigest = sha(scope);
      binding.projectedWordsDigest = projection.projectedWordsDigest;
      binding.projectedMarkdownDigest = sha(projection.md);
    }
    return { task, features: declared, binding, projection, source, scope };
  } catch (e) {
    throw stopError(null, e instanceof UsageError ? EXIT.usage : EXIT.records, e.message);
  }
}

export function writeCallInputs(ws, { projection, source, scope }) {
  const put = (path, data) => writeFileSync(join(ws, path), data, { flag: "wx", mode: 0o444 });
  if (projection) {
    put("scope-inputs.json", scope);
    put("projected-words.json", projection.json);
    put("projected-words.md", projection.md);
  }
  if (source) put("proposal.json", source.bytes);
}

const hostOutputs = new Set(["scope-change-receipt.json", "scope-change.diff", "candidate-suite.json", "outside-inventory.json"]);
export const childOutput = ([path]) => !hostOutputs.has(path.split("/")[0]);

export function verifyCallOutputs(cfg, ctx, outputs, agent) {
  const { role, step, ws, view, proposalHandoff, proposalDigest, projectedWordsDigest } = ctx;
  const read = name => {
    const file = join(ws, name);
    if (!lstatSync(file).isFile()) throw new Error(`expected regular ${name}`);
    return readFileSync(file);
  };
  if (ctx.scopeDigest && sha(read("scope-inputs.json")) !== ctx.scopeDigest) throw new Error("scope inputs changed");
  if (projectedWordsDigest && (sha(read("projected-words.json")) !== projectedWordsDigest
    || sha(read("projected-words.md")) !== ctx.projectedMarkdownDigest))
    throw new Error("projected words changed since preparation");
  const source = proposalHandoff ? readProposal(recordsSnapshot(cfg.records, view, { commit: true }), proposalHandoff) : null;
  if (source && (source.proposalDigest !== proposalDigest || !read("proposal.json").equals(source.bytes)))
    throw new Error("proposal.json differs from the bound proposal");
  for (const name of ["proposal.json", "ruling.json", "scope-change.json", "outside.json", "decisions.json"]) {
    if (!outputs.some(([path]) => path === name) && lstatSync(join(ws, "out", name), { throwIfNoEntry: false }))
      throw new Error(`out/${name} must be a regular file within the output limits`);
  }
  const artifacts = extractHandoffArtifacts({ role, step, source, agent, modelVendors: cfg.modelVendors, outputs, tag: "" });
  return tag => ({
    ...(projectedWordsDigest ? { projectedWordsDigest } : {}),
    ...(artifacts.length ? { artifacts: artifacts.map(a => ({ ...a, path: tag + a.path })) } : {}),
  });
}

// F-0027, D-0072
const intentFile = (cfg, ws) => preparationFile(cfg, ws) + ".preparing";
const requireInput = (ok, message) => { if (!ok) throw new Error(message); };

export function settleOnce(cfg, ws, run) {
  const file = preparationFile(cfg, ws);
  if (!existsSync(file)) return run();
  const lock = file + ".settling", pending = mkdtempSync(file + ".pending-");
  const owner = [sha(hostname()), process.pid, pending.slice(-6)].join(".");
  try {
    writeFileSync(join(pending, owner), "", { flag: "wx" });
    try {
      const [old] = readdirSync(lock);
      if (old) {
        const [machine, pid] = old.split(".");
        if (machine === sha(hostname()) && /^[1-9]\d*$/.test(pid)) {
          try { process.kill(Number(pid), 0); }
          catch (e) { if (e.code === "ESRCH") rmSync(join(lock, old), { force: true }); }
        }
      }
    } catch (e) { if (e.code !== "ENOENT") throw e; }
    try { renameSync(pending, lock); }
    catch (e) {
      if (!["ENOTEMPTY", "EEXIST"].includes(e.code)) throw e;
      throw stopError(null, EXIT.records, "another record or cancel is in progress for " + ws);
    }
  } finally { rmSync(pending, { recursive: true, force: true }); }
  try { return run(); }
  finally { rmSync(join(lock, owner), { force: true }); }
}

function recoverAttempt(cfg, { binding: b, token, pid, host }) {
  if (!b.ws || host !== hostname() || !existsSync(cfg.workDir) || dirname(b.ws) !== realpathSync(cfg.workDir)) return null;
  try { process.kill(pid, 0); return null; }
  catch (e) { if (e.code !== "ESRCH") return null; }
  try {
    const saved = preparationFile(cfg, b.ws);
    if (existsSync(intentFile(cfg, b.ws)) && !existsSync(saved) && !existsSync(join(b.ws, "call.json"))
      && readFileSync(intentFile(cfg, b.ws), "utf8") === b.attempt) return { token, kind: "rollback" };
    if (!existsSync(saved + ".terminal")) {
      const state = recordsSnapshot(cfg.records);
      const success = parseHandoffs(state.read(HANDOFFS)).find(h => h.id === b.handoff);
      const prefix = b.handoff.replace(/^R-(\d{4})-/, b.role === "judge" ? "sealed/judge/$1/" : "evidence/$1/");
      for (const path of state.files) {
        if (!path.startsWith(prefix + "-") || !/^\d+-audit\.json$/.test(path.slice(prefix.length + 1))) continue;
        const audit = JSON.parse(state.read(path));
        if (audit.id !== b.handoff || audit.writerDigest !== sha(JSON.stringify(token))) continue;
        if (success?.audit.file === path) return { token, kind: "recorded" };
        const receipt = path.replace("-audit.json", "/out/scope-change-receipt.json");
        if (state.files.has(receipt) && JSON.parse(state.read(receipt)).audit === sha(state.bytes(path))) return { token, kind: "deferred" };
        if (audit.exit !== 0 || audit.violations?.length) return { token, kind: "rejected" };
      }
      return null;
    }
    const receipt = JSON.parse(readFileSync(saved + ".terminal", "utf8"));
    if (same(receipt.token, token) && receipt.id === b.handoff && receipt.nonce === b.attempt) return receipt;
  } catch {}
  return null;
}

function checkInputs(cfg, ctx, state, check, cut) {
  const { ws, view, task, role, base, pointers } = ctx;
  const read = path => {
    const file = join(ws, path);
    requireInput(lstatSync(file).isFile(), "invalid " + path);
    return readFileSync(file);
  };
  requireInput(read("task.md").equals(Buffer.from(task)), "task.md changed since preparation");
  requireInput(same(ctx.owns, cfg.owns[role] ?? []) && same(ctx.agent, cfg.agents[role]) && ctx.phase === cfg.phase,
    "role settings or authority changed, prepare again");
  if (cut) {
    requireInput(cut.ancestor(cut.activation, view) && cut.ancestor(view, state.head), "stale view");
    const pinned = recordsSnapshot(cfg.records, view, { commit: true });
    dispatchAuthority(cfg, pinned, check?.plan, base);
    for (const [name, brief] of [["brief.md", cfg.briefs[role]], ["brief-shared.md", cfg.briefs.shared]])
      requireInput(read(name).equals(pinned.bytes(brief)) && state.bytes(brief).equals(pinned.bytes(brief)), "changed brief " + brief);
    if (!check) {
      requireInput(pointers && pointers.step === ctx.step && pointers.base === base, "missing rendered meta pointers");
      for (const snap of [pinned, state]) requireInput(renderMetaTask({ state: snap, ...pointers }) === task, "meta task changed");
    }
  }
  if (check?.plan["source-handoff"]) {
    const expected = resolvePackageTask({ cfg, state, plan: check.plan, pkg: check.pkg }).task;
    requireInput(expected === task, "compiled package task changed, prepare again");
  }
  for (const [file, hash] of [["projected-words.json", ctx.projectedWordsDigest], ["projected-words.md", ctx.projectedMarkdownDigest],
    ["scope-inputs.json", ctx.scopeDigest], ["proposal.json", ctx.proposalBytesDigest]])
    if (hash) requireInput(sha(read(file)) === hash, file + " changed since preparation");
}

export function reserveCall(cfg, ctx, { start = false, recording = false, parent } = {}) {
  const { role, id, round, step, base, dispatch, ws, nonce } = ctx;
  if (start) {
    mkdirSync(dirname(preparationFile(cfg, ws)), { recursive: true, mode: 0o700 });
    writeFileSync(intentFile(cfg, ws), nonce, { flag: "wx", mode: 0o600 });
  }
  try {
    if (!start) requireInput(ctx.writer && nonce, "missing writer reservation, cancel and prepare again");
    ctx.writer = reserveWriter({
      product: cfg.product, records: cfg.records, role, handoff: id, ws, attempt: nonce,
      plan: dispatch?.plan, package: dispatch?.package, planDigest: ctx.planDigest, files: dispatch?.files ?? [],
      ...(start ? {} : { token: ctx.writer }), recover: row => recoverAttempt(cfg, row),
      validate({ head, claims }) {
        const state = recordsSnapshot(cfg.records, head, { commit: true });
        requireInput(!parent || parent === head, "records HEAD changed during record, retry");
        requireInput(!state.files.has(ctx.record), "already recorded " + id);
        const cut = dispatchAuthority(cfg, state, null, base);
        if (role !== "reviewer" || cut) checkBase(cfg, state, base);
        if (cut && !recording && dispatch) refuseUndiagnosed(cfg, head, round);
        if (!recording && role === "actor") {
          const window = refuseExhaustedWindow(cfg, head, state.files, round);
          if (!start) refuseOuterLoopOverdue(cfg, head, state.files, base, round, window, dispatch?.files);
          checkDocCadence(cfg, state, window, dispatch?.files);
        }
        const peers = defaultPreparedIn(cfg, { includeStale: true }).filter(w => w.ws !== ws && !w.cancelled && !w.recorded && !w.deferred && !w.rejected);
        for (const { binding: b } of claims) {
          if (peers.some(w => w.ws === b.ws && w.nonce === b.attempt)) continue;
          peers.push({ id: b.handoff, role: b.role, liveWorkspace: true, dispatch: { plan: b.plan, package: b.package, files: b.files } });
        }
        let check;
        if (dispatch) {
          const host = recording ? { admits: true, over: [] } : hostLoad({ cfg, store: resolveOwnerStore() });
          check = validateDispatchCall({ cfg, state, planId: dispatch.plan, packageId: dispatch.package,
            role, step, round, base, prepared: peers, renewing: !start, host });
          requireInput(check.ok, check.errors.join("\n"));
          requireInput(same(dispatch.files, check.scopeFiles), "package files changed");
          dispatch.peerFiles = [...new Set([...dispatch.peerFiles, ...check.peerFiles])];
        } else requireInput(!peers.some(w => w.id === id && w.liveWorkspace), "already prepared " + id);
        checkInputs(cfg, ctx, state, check, cut);
        return true;
      },
    });
  } catch (error) {
    if (start) rmSync(intentFile(cfg, ws), { force: true });
    throw stopError(null, EXIT.records, error.message);
  }
}

export function exposeCall(cfg, ctx) {
  rmSync(intentFile(cfg, ctx.ws));
}

export function endCall(cfg, ctx, kind) {
  const { writer: token, ws, id, nonce } = ctx;
  if (!token) return;
  releaseWriter(token, row => {
    requireInput(row.binding.handoff === id && row.binding.attempt === nonce && row.binding.ws === realpathSync(ws), "wrong terminal attempt");
    const receipt = { token, kind, id, nonce };
    if (kind !== "rollback") writeFileSync(preparationFile(cfg, ws) + ".terminal", JSON.stringify(receipt), { mode: 0o600 });
    return receipt;
  });
  rmSync(intentFile(cfg, ws), { force: true });
  rmSync(preparationFile(cfg, ws) + ".terminal", { force: true });
}
