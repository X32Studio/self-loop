// F-0008, F-0015, F-0020, D-0015, D-0016, D-0017, D-0058, D-0060, P-0011, R-0055-judge-frame-hygiene, R-0060-judge-frame-doc-system
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UsageError } from "./args.mjs";
import { taskFeatures } from "./blueprint.mjs";
import { extractHandoffArtifacts, projectTargetWords, readProposal } from "./derivation.mjs";
import { recordsSnapshot } from "./records-commit.mjs";
import { renderMetaTask, resolvePackageTask, verifyRenderedTask } from "./task-render.mjs";
import { collectArchFacts } from "./arch-facts.mjs";
import { ARCH_STEP, JUDGE_FRAME_STEP, docAlignState, outerCadenceOf, outerLoopState } from "./cadence.mjs";
import { withVerifiedArchivedHistory } from "./ci.mjs";
import { node as nodeCommand } from "./commands.mjs";
import { undiagnosedAlarms } from "./diagnosis.mjs";
import { git, gitOk } from "./git-plumbing.mjs";
import { HANDOFFS, parseHandoffs, recordOf } from "./handoff.mjs";
import { sha } from "./owner-words.mjs";
import { isPreparedRunner } from "./paseo.mjs";
import { globMatch } from "./plan-globs.mjs";
import { DISPLAY_SHA_LEN } from "./ssot.mjs";
import { preparedIn as defaultPreparedIn } from "./paseo-child.mjs";
import { parseWindows, windowAlarmKey, WINDOWS, windowState } from "./window.mjs";
import { ownerTree } from "../records-check.mjs";
import { parseRows, TRAJECTORY } from "../trajectory.mjs";

const DEFAULT_EXIT = { done: 0, failure: 1, gate: 2, violation: 6, records: 7, usage: 64 };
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
  const exit = deps.EXIT ?? DEFAULT_EXIT;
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
    "Diagnose first: write a diagnosis task with the line",
    `  alarms: ${keys.join(", ")}`,
    `then run ${nodeCommand("call.mjs", cfg.configFile ?? "<config.json>", "reviewer", "--round", round, "--step", step, "--task", "<diagnosis task file>", ...prepareFlag)}`,
  ].join("\n"));
}

export function refuseExhaustedWindow(cfg, view, viewPaths, round, deps = {}) {
  const exit = deps.EXIT ?? DEFAULT_EXIT;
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
  const exit = deps.EXIT ?? DEFAULT_EXIT;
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
    `  ${nodeCommand("call.mjs", cfg.configFile ?? "<config.json>", "reviewer", "--round", round, "--step", "reviewer-architecture", "--base", base, "--task", "<architecture task file>", ...prepareFlag)}`,
  ].join("\n"));
}

export function refuseUndistilledOwnerWords(cfg, view, round, deps = {}) {
  const exit = deps.EXIT ?? DEFAULT_EXIT;
  const pending = ownerTree(cfg.records, view).undecided;
  if (!pending.length) return;
  const prepareFlag = isPreparedRunner(cfg.agents.reviewer?.runner) ? ["--prepare"] : [];
  throw stopError(deps, exit.records, [
    `phase ${cfg.phase} has ${pending.length} un-distilled substantive owner word(s) (0-turn grace; no model was called):`,
    ...pending.map(w => `  ${w.id} (${w.time}): ${w.text.replace(/\s+/g, " ").slice(0, 120)}`),
    "Settle by a valid owner-words.mjs mark or a captured judge-frame assessment. Start with:",
    `  ${nodeCommand("call.mjs", cfg.configFile ?? "<config.json>", "reviewer", "--round", round, "--step", "reviewer-distill", "--render-task", ...prepareFlag)}`,
  ].join("\n"));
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
  role = "actor", pkgFiles = null, productRepo = null, Stop = null, EXIT = null,
} = {}, deps = {}) {
  if (role !== "actor") return;
  const state = docAlignState({ cfg, handoffs, rows, plans, ssotSyncRows, productRepo: productRepo ?? cfg?.product ?? null, activeWindow });
  if (!state.enabled || !state.overdue || state.deferredByWindow) return state;
  const targets = docAlignTargets(cfg);
  const files = Array.isArray(pkgFiles) ? pkgFiles : [];
  if (files.some(p => targets.some(t => p === t || globMatch(p, t)))) return state;
  const errDeps = deps?.Stop ? deps : (Stop ? { Stop } : {});
  const exit = deps?.EXIT ?? EXIT ?? DEFAULT_EXIT;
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
  if (args["render-task"]) throw stopError(null, DEFAULT_EXIT.usage, "--render-task takes no text");
  return { renderTask, proposal: args.proposal, intakeIds: list("intake"), alarmKeys: list("alarms"), features: args.features === "none" ? "none" : list("features") };
}

function callProjection(cfg, role, step, view, entries, proposal, intakeIds) {
  const judgeFrame = role === "judge" && JUDGE_FRAME_STEP.test(step);
  if (proposal !== undefined && (!judgeFrame || !proposal)) throw new UsageError("--proposal needs a judge-frame step and a reviewer hand-off");
  if (role !== "reviewer" && !judgeFrame) return {};
  const snap = recordsSnapshot(cfg.records, view, { entries });
  const source = proposal ? readProposal(snap, proposal) : null;
  const ids = [...new Set([...intakeIds, ...(source?.proposal.sourceWords ?? [])])];
  const { states, open } = ownerTree(snap);
  const words = states.map(({ word, intake }) => intake ? word : { ...word, sha256: sha(word.text) });
  const projection = projectTargetWords({ role, step, words, open, ids, intakes: states.map(s => s.intake).filter(Boolean) });
  return { projection, source };
}

export function callInputs(cfg, { role, step, task, view, viewFiles, viewPaths, base, state, dispatch, options }) {
  const { renderTask, proposal, intakeIds = [], alarmKeys = [], features = [] } = options;
  try {
    const { projection, source } = callProjection(cfg, role, step, view, viewFiles, proposal, intakeIds);
    const binding = source ? { proposalHandoff: source.proposalHandoff, proposalDigest: source.proposalDigest } : {};
    if (dispatch) {
      const { plan, pkg } = dispatch;
      if (renderTask || Object.hasOwn(plan, "source-handoff")) {
        const expected = resolvePackageTask({ cfg, state, plan, pkg }).task;
        if (task !== undefined && Object.hasOwn(plan, "source-handoff")) {
          const result = verifyRenderedTask(expected, task, { records: cfg.records, plan: plan.id, pkg: pkg.id });
          if (!result.ok) throw new Error(result.message);
        }
        task = expected;
      }
    } else if (renderTask) {
      task = renderMetaTask({ step, intakeIds, alarmKeys, features, base, ...binding });
    }
    if (Buffer.isBuffer(task)) task = task.toString("utf8");
    if (typeof task !== "string" || !task.trim()) throw new UsageError("--task must name a non-empty file");
    const declared = taskFeatures(task, role, step);
    const missing = declared.find(fid => !viewPaths.has(`blueprint/${fid}.md`));
    if (missing) throw new Error(`features: ${missing} is not a regular blueprint record at view ${view.slice(0, DISPLAY_SHA_LEN)}`);
    if (projection) {
      binding.projectedWordsDigest = projection.projectedWordsDigest;
      binding.projectedMarkdownDigest = sha(projection.md);
    }
    return { task, features: declared, binding, projection, source };
  } catch (e) {
    throw stopError(null, e instanceof UsageError ? DEFAULT_EXIT.usage : DEFAULT_EXIT.records, e.message);
  }
}

export function writeCallInputs(ws, { projection, source }) {
  const put = (path, data) => writeFileSync(join(ws, path), data, { flag: "wx", mode: 0o444 });
  if (projection) {
    put("projected-words.json", projection.json);
    put("projected-words.md", projection.md);
  }
  if (source) put("proposal.json", source.bytes);
}

export function verifyCallOutputs(cfg, ctx, outputs, agent) {
  const { role, step, ws, view, proposalHandoff, proposalDigest, projectedWordsDigest } = ctx;
  const read = name => {
    const file = join(ws, name);
    if (!lstatSync(file).isFile()) throw new Error(`expected regular ${name}`);
    return readFileSync(file);
  };
  if (projectedWordsDigest && (sha(read("projected-words.json")) !== projectedWordsDigest
    || sha(read("projected-words.md")) !== ctx.projectedMarkdownDigest))
    throw new Error("projected words changed since preparation");
  const source = proposalHandoff ? readProposal(recordsSnapshot(cfg.records, view, { commit: true }), proposalHandoff) : null;
  if (source && (source.proposalDigest !== proposalDigest || !read("proposal.json").equals(source.bytes)))
    throw new Error("proposal.json differs from the bound proposal");
  for (const name of ["proposal.json", "ruling.json"]) {
    if (!outputs.some(([path]) => path === name) && lstatSync(join(ws, "out", name), { throwIfNoEntry: false }))
      throw new Error(`out/${name} must be a regular file within the output limits`);
  }
  const artifacts = extractHandoffArtifacts({ role, step, source, agent, modelVendors: cfg.modelVendors, outputs, tag: "" });
  return tag => ({
    ...(projectedWordsDigest ? { projectedWordsDigest } : {}),
    ...(artifacts.length ? { artifacts: artifacts.map(a => ({ ...a, path: tag + a.path })) } : {}),
  });
}
