#!/usr/bin/env node
// F-0008, F-0015, F-0024, P-0014, P-0015, D-0015, D-0016, D-0058, D-0060, D-0061, D-0066, D-0068, D-0069, R-0055-judge-frame-hygiene, R-0067-judge-frame-orca
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import "./lib/unbind-git.mjs";
import { canonical, eventsOf, FILE_TOOLS } from "./audit-access.mjs";
import { collectArchFacts, structuralBreaches } from "./lib/arch-facts.mjs";
import { parseArgs } from "./lib/args.mjs";
import { isMetaJudgeStep } from "./lib/blockers.mjs";
import { INTAKE } from "./lib/owner-intake.mjs";
import { WORDS, sha as digest } from "./lib/owner-words.mjs";
import { isReadOnlyTreeStep } from "./lib/cadence.mjs";
import {
  archBaselineFacts, callInputs, lastOuterBaselineSha, checkDocCadence, refuseExhaustedWindow, refuseOuterLoopOverdue,
  refuseUndiagnosed, reserveCall, endCall, exposeCall, settleOnce, taskOptions, EXIT, Stop, viewHandoffs, writeCallInputs,
} from "./lib/call-gates.mjs";
import { checkWorkspace, finish, refuseReviewer, removeWorktree, workspaceManifest } from "./lib/call-candidate.mjs";
import { checkBase } from "./lib/dispatch-integration.mjs";
import { isAncestorFast } from "./lib/dag.mjs";
import { orcaRecordable, validateDispatchCall } from "./lib/dispatch.mjs";
import { blobs, git, gitOk, regularFiles, writeFiles } from "./lib/git-plumbing.mjs";
import { HANDOFFS, hasPhaseFrame, idOf, parseHandoffs, recordOf, ROLES } from "./lib/handoff.mjs";
import { orcaLaunchArgv } from "./lib/orca.mjs";
import { readAttestedLaunch, runOrcaLaunch, scopeDigest } from "./lib/orca-launch.mjs";
import { holdsPrompt, holdCancelClaim, isPreparedRunner, PREPARED_RUNNERS, resolveAdapter, runnerArgv } from "./lib/paseo.mjs";
import { snapshot as planSnapshot } from "./lib/plan.mjs";
import { DISPLAY_SHA_LEN, renderSsotStatusMarkdown } from "./lib/ssot.mjs";
import { cancelPreparedCall, childPrompt, preparationFile, preparationScope, preparedIn, readPreparation, resolveChildSession, shellReviewer, transcriptEvents } from "./lib/paseo-child.mjs";
import { validateJudgeIndependence, validateModelVendors } from "./lib/vendor.mjs";
import { reclaimWorkspacePayloads } from "./lib/work-hygiene.mjs";
import { classify, DEFAULT_LAYOUT, inspect, isPublicKind, parseLayout, renderIndex } from "./records-check.mjs";
import { stageSuiteWorkspace } from "./suite-green.mjs";

export { archBaselineFacts, viewHandoffs, EXIT, Stop };
export const HEAVY_ROLES = ["critic", "actor", "judge"];
export const LOAD_ENV = "SELF_LOOP_LOAD_DIR";
export const loadDir = (env = process.env, home = homedir()) => env[LOAD_ENV] ? resolve(env[LOAD_ENV]) : join(home, ".self-loop", "load");
export { PUBLIC_KINDS } from "./records-check.mjs";
export { preparedIn } from "./lib/paseo-child.mjs";
const isMetaJudge = (role, step) => role === "judge" && isMetaJudgeStep(step);
const requiresPlan = (role, step) => role !== "reviewer" && !isMetaJudge(role, step);
const pad = n => String(n).padStart(4, "0");

function guarded(run) {
  try { return run(); } catch (e) {
    if (e instanceof Stop || Number.isInteger(e?.code)) return { code: e.code, message: e.message };
    return { code: EXIT.failure, message: String(e.stack ?? e) };
  }
}

export function load(configPath) {
  const abs = resolve(configPath);
  const raw = JSON.parse(readFileSync(abs, "utf8"));
  return { ...normalize(raw, dirname(abs)), configFile: abs };
}

export function normalize(cfg, base = process.cwd()) {
  for (const key of ["product", "records", "workDir", "phase", "briefs", "agents"]) if (!cfg[key]) throw new Stop(EXIT.usage, `config needs "${key}"`);
  const pol = validateJudgeIndependence(cfg.judgeIndependence);
  if (!pol.ok) throw new Stop(EXIT.usage, pol.error);
  const mv = validateModelVendors(cfg.modelVendors);
  if (!mv.ok) throw new Stop(EXIT.usage, mv.error);
  const out = { ...cfg, product: resolve(base, cfg.product), records: resolve(base, cfg.records), workDir: resolve(base, cfg.workDir) };
  out.sealed = (cfg.sealed ?? []).map(p => resolve(base, p));
  out.owns = cfg.owns ?? {};
  out.protected = cfg.protected ?? [];
  out.purpose = cfg.purpose ?? [];
  out.setup = cfg.setup ?? [];
  const inside = (a, b) => a === b || a.startsWith(`${b}/`);
  if (inside(canonical(out.workDir), canonical(out.records)) || inside(canonical(out.records), canonical(out.workDir)))
    throw new Stop(EXIT.usage, "workDir and records must not contain one another");
  return out;
}

export function publicPaths(cfg, commit, layout, role = null, files = regularFiles(cfg.records, commit)) {
  const has = new Set(files.map(f => f.path));
  const text = path => (has.has(path) ? git(cfg.records, "show", `${commit}:${path}`) : "");
  const publicRounds = new Set();
  if (has.has(HANDOFFS)) for (const h of parseHandoffs(text(HANDOFFS))) publicRounds.add(h.record);
  if (has.has("records.json")) {
    const imports = JSON.parse(text("records.json")).publicImports ?? [];
    for (const p of imports) if (classify(layout, p)?.kind !== "Sealed") publicRounds.add(p);
  }
  return files.filter(f => {
    if (f.path === WORDS || f.path === INTAKE) return false;
    if (publicRounds.has(f.path)) return true;
    if (role === "judge" && f.path.startsWith("sealed/judge/")) return true;
    const c = classify(layout, f.path);
    return c && isPublicKind(c.kind);
  });
}

export function buildView(cfg, commit, into, layout, extraKinds = [], role = null, files) {
  const entries = publicPaths(cfg, commit, layout, role, files);
  mkdirSync(into, { recursive: true });
  writeFiles(into, entries, blobs(cfg.records, entries.map(e => e.sha)));
  const state = inspect(into, { files: entries.map(e => e.path), config: { extraKinds }, blueprint: false });
  writeFileSync(join(into, "INDEX.md"), renderIndex(state));
  return entries.map(e => e.path);
}

function recordsConfig(cfg, commit) {
  return gitOk(cfg.records, "cat-file", "-e", `${commit}:records.json`) ? JSON.parse(git(cfg.records, "show", `${commit}:records.json`)) : {};
}

export const argv = (agent, options) => runnerArgv(agent, { ...options, fileTools: FILE_TOOLS });

function prompt({ binding, shellReadAudit, role, step = role, round, phase, ws, view, base, owns, sealed, wt = null, ssotHint = null, suiteHint = null }) {
  const treeReviewer = role === "reviewer" && isReadOnlyTreeStep(step);
  return [
    `You are the ${role} of a self-loop, round ${round}, phase ${phase}. Your working folder is ${ws}.`,
    `Read brief-shared.md, brief.md and task.md there first and follow them. records/ is a read-only view of the loop's records at commit ${view}; read records/INDEX.md before anything else in it. Write only under out/.`,
    binding.projectedWordsDigest ? "Read the targeted Owner words in projected-words.json or projected-words.md and graph and word hashes in scope-inputs.json." : "",
    binding.proposalHandoff ? `The read-only proposal.json is from ${binding.proposalHandoff}. Use proposalDigest ${binding.proposalDigest} for its ruling.` : "",
    treeReviewer
      ? `Read-only product worktree is ${wt ?? join(ws, "wt")}, detached at ${base}. Deterministic whole-repo metrics are in arch-facts.json. purpose/ holds the product's purpose documents. ${shellReadAudit ? "Never" : "File tools only; never"} modify the product worktree.`
      : role === "reviewer"
        ? "Only the files in your working folder exist for this task; purpose/ holds the product's purpose documents."
        : `The product worktree is ${wt ?? "your current directory"}, detached at ${base}. Write only: ${owns.join(", ") || "(nothing in the product)"}. Do not commit; your owned paths are committed for you.`,
    shellReadAudit ? `Shell-read-audit reviewer. Begin every shell command with absolute cd ${ws} && ... or cd to its wt/ when present. Stay inside ${ws}. Use cat, head, tail, wc, nl -ba, ls, pwd, rg, grep, sed -n '1,80p', find with -name/-type/-print, and git -C ${ws}/wt show, log, diff or ls-files only in a provided worktree. Use literal paths and simple flags. Join reads with &&, ||, ; or |. No scripts, expansion, substitution, background jobs, web, MCP or delegation. Write only under ${ws}/out/ using file changes or cat > ${ws}/out/report.md <<'EOF' with a final EOF line. Other redirects only to /dev/null. Run any Orca completion alone. Violations discard your output.` : "",
    "Write your report to out/report.md. Questions only the owner can decide go to out/decisions.json (see your brief).",
    role === "judge" ? "out/report.md is your full ruling and stays private to you and the lead. out/public.md is the only part the other roles read: properties broken, blockers by class and id, to-do lists; never held-out content, names or paths." : "",
    role === "judge" && sealed.length ? `Held-out cases (yours alone): ${sealed.join(", ")}.` : "",
    binding.packageFiles ? "The package further limits product writes to " + JSON.stringify(binding.packageFiles) + "." : "",
    binding.patches?.length ? "Review Lead patches in this base, including any Critic-owned files. " + JSON.stringify(binding.patches) : "",
    suiteHint ?? "",
    ssotHint ?? "",
  ].filter(Boolean).join("\n");
}

const paseoHint = "Use create_agent in the current Paseo workspace with child-prompt.md verbatim as initialPrompt. Omit workspaceId on this host. Do not call create_workspace. ws is the isolated role directory.";
export function call(cfg, role, opts, { log = () => {}, now = () => new Date() } = {}) {
  return guarded(() => callInner(cfg, role, opts, { log, now }));
}

function callInner(cfg, role, { round, step = role, task, view: viewRev = "HEAD", base: baseRev, dry = false, prepare = false, plan: planId = null, package: pkgOpt = null, pkg: pkgArg = null, ...options }, { log, now }) {
  const packageId = pkgArg ?? pkgOpt ?? null;
  if (Boolean(planId) !== Boolean(packageId)) throw new Stop(EXIT.usage, "--plan and --package must be passed together");
  if (!ROLES.includes(role)) throw new Stop(EXIT.usage, `role must be one of ${ROLES.join(", ")}`);
  if (!Number.isInteger(round) || round < 1) throw new Stop(EXIT.usage, "--round must be a whole number from 1");
  if (step !== role && !new RegExp(`^${role}(-[a-z]+)+$`).test(step)) throw new Stop(EXIT.usage, `--step must be ${role} or ${role}-<word>`);
  if (task === undefined && !options.renderTask) throw new Stop(EXIT.usage, "provide --task <file> or --render-task");
  const agent = cfg.agents[role];
  if (!agent) throw new Stop(EXIT.usage, `config needs agents.${role}`);
  argv(agent, { confined: true, cwd: ".", addDirs: [] });
  const shellReadAudit = shellReviewer(role, agent);
  if (role === "reviewer" && !shellReadAudit && agent.runner === "codex") throw new Stop(EXIT.usage, "the frame reviewer cannot run on codex: its sandbox does not confine reads (DEBT.md)");
  if (role === "reviewer" && !shellReadAudit && isPreparedRunner(agent.runner) && resolveAdapter(agent) === "codex")
    throw new Stop(EXIT.usage, `the frame reviewer cannot run on ${agent.runner}:codex: Codex transcripts use shell command_execution rather than structured file-only tools and cannot be strictly file-confined`);
  if (isPreparedRunner(agent.runner) !== Boolean(prepare) && !dry) throw new Stop(EXIT.usage, isPreparedRunner(agent.runner)
    ? `agents.${role} runs as ${agent.runner === "orca" ? "an Orca child agent: prepare it with --prepare, start it with `launch --ws`" : "a Paseo child agent: prepare it with --prepare. " + paseoHint}, then \`record --ws\``
    : `--prepare is only for a role whose runner is ${PREPARED_RUNNERS.join(" or ")}`);
  const id = idOf(round, step);
  const record = recordOf(round, step);
  if (gitOk(cfg.records, "cat-file", "-e", `HEAD:${record}`) || existsSync(join(cfg.records, record)))
    throw new Stop(EXIT.records, `${record} already exists: round ${round} has a ${step} record; choose another round or step (no model was called)`);
  if (gitOk(cfg.records, "cat-file", "-e", `HEAD:${HANDOFFS}`) && !gitOk(cfg.records, "diff", "--quiet", "HEAD", "--", HANDOFFS))
    throw new Stop(EXIT.records, `${HANDOFFS} has uncommitted changes; commit or discard them first`);
  if (role !== "reviewer") {
    const head = git(cfg.records, "rev-parse", "HEAD");
    const paths = new Set(regularFiles(cfg.records, head).map(f => f.path));
    const handoffs = paths.has(HANDOFFS) ? parseHandoffs(git(cfg.records, "show", `${head}:${HANDOFFS}`)) : [];
    if (!hasPhaseFrame(handoffs, cfg.phase, path => paths.has(path)))
      throw new Stop(EXIT.records, `phase ${cfg.phase} has no committed reviewer-frame hand-off in ${HANDOFFS}; run the frame reviewer first`);
  }
  let view;
  try { view = git(cfg.records, "rev-parse", "--verify", "--quiet", `${viewRev}^{commit}`); } catch { throw new Stop(EXIT.usage, `--view ${viewRev} is not a records commit`); }
  const viewFiles = regularFiles(cfg.records, view);
  const viewPaths = new Set(viewFiles.map(f => f.path));
  const briefs = [cfg.briefs.shared, cfg.briefs[role]].filter(Boolean);
  if (!cfg.briefs[role]) throw new Stop(EXIT.usage, `config needs briefs.${role}`);
  for (const b of briefs) if (!viewPaths.has(b)) throw new Stop(EXIT.usage, `brief ${b} is not committed in the records at ${view.slice(0, DISPLAY_SHA_LEN)}`);
  const baseName = baseRev ?? cfg.branch ?? "HEAD";
  let base;
  try { base = git(cfg.product, "rev-parse", "--verify", "--quiet", `${baseName}^{commit}`); } catch { throw new Stop(EXIT.usage, `--base ${baseName} is not a product commit`); }
  const branch = gitOk(cfg.product, "show-ref", "--verify", "--quiet", `refs/heads/${baseName}`) ? baseName : null;
  const commits = ["critic", "actor"].includes(role);
  if (commits && branch && cfg.protected.includes(branch)) throw new Stop(EXIT.usage, `${branch} is protected; a role works on a loop branch, the lead promotes with gated-push.mjs`);
  const headSnap = planSnapshot(cfg.records);
  if (role !== "reviewer" && !isMetaJudge(role, step)) refuseUndiagnosed(cfg, view, round, { Stop, EXIT });
  if (HEAVY_ROLES.includes(role)) {
    try { checkBase(cfg, headSnap, base); } catch (e) { throw new Stop(EXIT.records, e.message); }
  }
  if (requiresPlan(role, step) && !planId)
    throw new Stop(EXIT.records, `${role} (${step}) requires --plan PL-NNNN --package <id> (D-0060; only reviewer, judge-frame*, and judge-comments* are exempt)`);
  const win = role === "actor" ? refuseExhaustedWindow(cfg, headSnap.head, headSnap.files, round, { Stop, EXIT }) : null;
  let dispatchMeta = null, check = null;
  if (planId && packageId) {
    check = validateDispatchCall({
      cfg, state: headSnap, planId, packageId, role, step, round, base,
      prepared: preparedIn(cfg), window: win,
    });
    if (!check.ok) throw new Stop(EXIT.records, check.errors.join("\n"));
    dispatchMeta = { plan: planId, package: packageId, files: check.scopeFiles, peerFiles: check.peerFiles };
  }
  const inputs = callInputs(cfg, { role, step, round, task, view, viewFiles, viewPaths, base, state: headSnap, dispatch: check, options });
  task = inputs.task;
  const { features, binding } = inputs;
  if (role === "actor") refuseOuterLoopOverdue(cfg, headSnap.head, headSnap.files, base, round, win, dispatchMeta?.files ?? null, { Stop, EXIT, preparedIn });
  if (role === "actor") checkDocCadence(cfg, headSnap, win, dispatchMeta?.files, { Stop, EXIT });

  const extra = recordsConfig(cfg, view);
  const extraKinds = extra.extraKinds ?? [];
  const layoutText = readFileSync(DEFAULT_LAYOUT, "utf8");
  const layout = parseLayout(layoutText, extraKinds);

  mkdirSync(cfg.workDir, { recursive: true });
  const ws = mkdtempSync(join(cfg.workDir, `${pad(round)}-${step}-`));
  mkdirSync(join(ws, "out"));
  const holds = buildView(cfg, view, join(ws, "records"), layout, extraKinds, role, viewFiles);
  const briefBytes = blobs(cfg.records, briefs.map(path => viewFiles.find(f => f.path === path)?.sha));
  writeFileSync(join(ws, "brief-shared.md"), cfg.briefs.shared ? briefBytes[0] : "");
  writeFileSync(join(ws, "brief.md"), briefBytes.at(-1));
  writeFileSync(join(ws, "task.md"), task);
  writeCallInputs(ws, inputs);
  const treeReviewer = role === "reviewer" && isReadOnlyTreeStep(step);
  let wt = null, keep = false, reserved;
  const cleanup = () => { if (!keep) removeWorktree(cfg, wt); };
  try {
    if (role === "reviewer") {
      const purpose = regularFiles(cfg.product, base).filter(f => cfg.purpose.some(p => f.path === p || f.path.startsWith(`${p.replace(/\/$/, "")}/`)));
      mkdirSync(join(ws, "purpose"), { recursive: true });
      writeFiles(join(ws, "purpose"), purpose, blobs(cfg.product, purpose.map(f => f.sha)));
      if (treeReviewer) {
        wt = join(ws, "wt");
        git(cfg.product, "worktree", "add", "-q", "--detach", wt, base);
        const baselineSha = lastOuterBaselineSha(cfg, view, viewPaths);
        const facts = collectArchFacts(cfg.product, base, { baselineSha });
        const factsFile = join(ws, "arch-facts.json");
        writeFileSync(factsFile, `${JSON.stringify({ ...facts, breaches: structuralBreaches(facts) }, null, 2)}\n`);
        chmodSync(factsFile, 0o444);
      }
    } else {
      wt = join(ws, "wt");
      git(cfg.product, "worktree", "add", "-q", "--detach", wt, base);
      for (const cmd of cfg.setup) {
        const r = spawnSync(cmd[0], cmd.slice(1), { cwd: wt, encoding: "utf8", maxBuffer: 1 << 28 });
        if (r.status !== 0) throw new Stop(EXIT.failure, `setup \`${cmd.join(" ")}\` exited ${r.status} in the ${role}'s worktree; no model was called\n${`${r.stdout ?? ""}${r.stderr ?? ""}`.slice(-2000)}`);
      }
    }
    const owns = cfg.owns[role] ?? [];
    let suiteReceipt = null, suiteHint = null;
    if (!dry && cfg.gates?.suite) {
      const suiteCmd = cfg.gates.suite, suiteInstall = cfg.gates.install ?? "", suiteFormat = cfg.gates.format ?? "auto";
      const ensureSuite = (role === "judge" && !isMetaJudge(role, step)) || (role === "critic" && Array.isArray(dispatchMeta?.files) && dispatchMeta.files.length === 0);
      if (ensureSuite) {
        const staged = stageSuiteWorkspace({ repo: cfg.product, sha: base, command: suiteCmd, install: suiteInstall, format: suiteFormat, ws, mode: "ensure" });
        if (!staged.ok) throw new Stop(EXIT.gate, `pre-${role} suite gate failed on ${base.slice(0, DISPLAY_SHA_LEN)} (${(staged.reasons ?? []).join("; ")}); no ${role} model was called`);
        const rec = staged.receipt;
        suiteReceipt = { tree: rec.tree, sha: rec.sha, green: rec.green, summary: rec.summary, stagedPath: staged.stagedPath, command: suiteCmd };
        suiteHint = `Host-verified ${staged.stagedPath} is staged for HEAD^{tree} ${rec.tree}; verify tree === HEAD^{tree} and do NOT re-run \`${suiteCmd}\` on unchanged wt.`;
      } else if (commits) {
        const staged = stageSuiteWorkspace({ repo: cfg.product, sha: base, command: suiteCmd, install: suiteInstall, format: suiteFormat, ws, mode: "lookup" });
        if (staged.ok && staged.receipt) {
          const rec = staged.receipt;
          suiteReceipt = { tree: rec.tree, sha: rec.sha, green: rec.green, summary: rec.summary, stagedPath: staged.stagedPath, command: suiteCmd };
          suiteHint = `Host-verified ${staged.stagedPath} is staged for base tree ${rec.tree}; do NOT re-run \`${suiteCmd}\` on unchanged wt.`;
        }
      }
    }
    let ssotHint = null;
    if ((role === "actor" || role === "critic" || role === "judge") && Object.hasOwn(cfg, "ssot")) {
      const status = renderSsotStatusMarkdown(cfg, { configFile: cfg.configFile, sha: base });
      if (status) {
        const statusFile = join(ws, "ssot-status.md");
        writeFileSync(statusFile, status.markdown);
        chmodSync(statusFile, 0o444);
        const verb = role === "actor" ? "editing" : role === "critic" ? "reviewing" : "ruling";
        ssotHint = `SSOT status at ${base.slice(0, DISPLAY_SHA_LEN)}: read ssot-status.md before ${verb} (${status.summary}).`;
      }
    }
    if (dispatchMeta) binding.packageFiles = dispatchMeta.files;
    if (role === "critic") binding.patches = parseHandoffs(headSnap.read(HANDOFFS)).filter(h => h.role === "lead-patch" && isAncestorFast(cfg.product, h.product.commit, base))
      .map(h => ({ id: h.id, commit: h.product.commit, files: h.files, criticOwned: h.criticFiles ?? [] }));
    const text = prompt({ binding, shellReadAudit, role, step, round, phase: cfg.phase, ws, view, base, owns, sealed: cfg.sealed, wt: isPreparedRunner(agent.runner) || treeReviewer ? wt : null, ssotHint, suiteHint });
    writeFileSync(join(ws, "prompt.md"), text);
    if (dry) return { code: EXIT.done, message: `dry run: ${ws} (view ${view.slice(0, DISPLAY_SHA_LEN)}, ${holds.length} records); nothing called or recorded`, ws };

    const nonce = randomBytes(8).toString("hex");
    const ctx = { nonce, role, round, step, phase: cfg.phase, task, features, ...binding, id, record, view, briefs, base, branch, commits, extraKinds, ws, wt, owns, agent,
      ...(dispatchMeta ? { dispatch: dispatchMeta, planDigest: digest(headSnap.bytes("plans/" + planId + ".md")) } : {}),
      ...(suiteReceipt ? { suiteReceipt } : {}) };
    reserveCall(cfg, ctx, { start: true });
    reserved = ctx;
    if (prepare) {
      const renderedPrompt = childPrompt({ shellReadAudit, id, nonce, wt, ws, text, runner: agent.runner, role });
      const manifest = `${JSON.stringify({ version: 2, ...ctx, nonce, preparedAt: now().getTime() }, null, 1)}\n`;
      const snapshot = preparationFile(cfg, ws);
      mkdirSync(dirname(snapshot), { recursive: true, mode: 0o700 });
      writeFileSync(join(ws, "child-prompt.md"), renderedPrompt);
      const staged = join(ws, "call.json.tmp");
      writeFileSync(staged, manifest, { flag: "wx" });
      renameSync(staged, join(ws, "call.json"));
      writeFileSync(snapshot, JSON.stringify({ manifest: digest(manifest), prompt: digest(renderedPrompt), task: digest(task), scope: preparationScope(cfg),
        ...(shellReadAudit ? { workspace: workspaceManifest(ws) } : {}) }), { mode: 0o600, flag: "wx" });
      exposeCall(cfg, ctx);
      keep = true;
      const launch = agent.runner === "orca" ? { ...orcaLaunchArgv(ctx, { worktree: "current" }), cwd: process.cwd() } : null;
      if (!launch) log(paseoHint);
      return { code: EXIT.done, message: launch ? `${id} prepared for an Orca child in ${ws}; from your registered Orca workspace run: call.mjs <config> launch --ws ${ws}, then: call.mjs <config> record --ws ${ws}`
        : `${id} prepared in ${ws}; after the Paseo child finishes: call.mjs <config> record --ws ${ws}`,
        prepared: { id, ws, wt, nonce, prompt: renderedPrompt, target: { provider: agent.provider, model: agent.model ?? null, effort: agent.effort ?? null, ...(agent.adapter ? { adapter: agent.adapter } : {}) }, ...(launch ? { launch } : { paseoHint }), ...(suiteReceipt ? { suiteReceipt } : {}) } };
    }
    const confined = role === "reviewer";
    const cwd = confined ? ws : wt;
    const addDirs = confined ? (treeReviewer && wt ? [wt] : []) : [ws, ...(role === "judge" ? cfg.sealed : [])];
    const [command, args] = argv(shellReadAudit ? { ...agent, sandbox: "workspace-write" } : agent, { confined, cwd, addDirs });
    if (shellReadAudit) ctx.workspace = workspaceManifest(ws);
    log(`${id}: ${role} (${agent.runner}${agent.model ? ` ${agent.model}` : ""})`);
    exposeCall(cfg, ctx);
    keep = true;
    const started = Date.now();
    const release = HEAVY_ROLES.includes(role) ? holdLease({ role, id, records: cfg.records }, log) : () => {};
    let r;
    try {
      r = spawnSync(command, args, { cwd, input: text, encoding: "utf8", maxBuffer: 1 << 30, timeout: (cfg.timeoutMin ?? 120) * 60_000,
        env: { ...process.env, SELF_LOOP_WORKSPACE: ws } });
    } finally { release(); }
    const events = eventsOf(role, r.stdout ?? "", shellReadAudit);
    const cliModels = [...new Set(events.map(({ event: e }) =>
      e?.type === "system" && e.subtype === "init" ? e.model
        : e?.type === "assistant" ? e.message?.model : e?.type === "turn_context" ? e.payload?.model : null)
      .filter(m => typeof m === "string" && m.trim()).map(m => m.trim()))];
    const session = events.map(({ event: e }) => e.type === "thread.started" ? e.thread_id : e.type === "system" && e.subtype === "init" ? e.session_id : null).find(Boolean);
    const run = { status: r.status, error: r.error ?? null, log: `${r.stdout ?? ""}\n${r.stderr ?? ""}`, events, cwd,
      facts: { runner: agent.runner, ...(session ? { session } : {}), model: agent.model ?? null, effort: agent.effort ?? null,
        ...(agent.vendor ? { vendor: agent.vendor } : {}),
        observedModel: cliModels[0] ?? null, ...(cliModels.length ? { observedModels: cliModels } : {}),
        costUsd: events.find(e => e.event.type === "result")?.event.total_cost_usd ?? null, seconds: Math.round((Date.now() - started) / 100) / 10 } };
    return finish(cfg, ctx, run, { log, now });
  } finally {
    if (!keep && reserved) {
      rmSync(join(ws, "call.json"), { force: true });
      endCall(cfg, reserved, "rollback");
    }
    cleanup();
  }
}

function holdLease(fields, log) {
  try {
    const dir = loadDir();
    mkdirSync(dir, { recursive: true });
    for (let n = 0; ; n++) {
      const file = join(dir, `call-${process.pid}-${n}.json`);
      try {
        writeFileSync(file, `${JSON.stringify({ kind: "call", pid: process.pid, ...fields })}\n`, { flag: "wx" });
        return () => rmSync(file, { force: true });
      } catch (error) { if (error.code !== "EEXIST") throw error; }
    }
  } catch (error) {
    log(`screening host-load the call runs without a lease in ${loadDir()}: ${error.message}`);
    return () => {};
  }
}

// F-0024, D-0060, R-0067-judge-frame-orca, design/orca-launch.md#attested-preparation
export function readPrepared(cfg, ws) {
  const raw = readFileSync(join(ws, "call.json"), "utf8"), { launch, ...rest } = JSON.parse(raw);
  if (rest.writer && !existsSync(preparationFile(cfg, ws))) throw new Stop(EXIT.records, "writer has no matching preparation snapshot");
  if (launch === undefined || rest.recorded === true || rest.cancelled === true) return { ...readPreparation(cfg, ws), attested: null };
  const snapshot = preparationFile(cfg, ws), saved = JSON.parse(readFileSync(snapshot, "utf8"));
  const attested = readAttestedLaunch(snapshot, { expectedScopeDigest: scopeDigest(preparationScope(cfg)) });
  if (!attested.ok || !isDeepStrictEqual(attested.launch, launch) || saved.manifest !== digest(`${JSON.stringify(rest, null, 1)}\n`))
    throw new Stop(EXIT.records, `call.json carries a launch that is not the attested Orca launch of this preparation (${attested.ok ? "it differs from the host receipt" : attested.reason}); cancel and prepare the call again`);
  const shadow = mkdtempSync(join(dirname(snapshot), ".launched-"));
  try {
    mkdirSync(join(shadow, ".prepared"));
    writeFileSync(join(shadow, ".prepared", basename(snapshot)), JSON.stringify({ ...saved, manifest: digest(raw) }));
    return { ...readPreparation({ ...cfg, workDir: shadow }, ws), binding: `${snapshot}.session`, attested };
  } finally { rmSync(shadow, { recursive: true, force: true }); }
}

export function launchCall(cfg, wsDir, { worktree = "current", cwd = process.cwd(), execFile, env = process.env, now = () => new Date() } = {}) {
  return guarded(() => {
    const ws = resolve(wsDir), { ctx, attested } = readPrepared(cfg, ws);
    if (ctx.agent?.runner !== "orca") throw new Stop(EXIT.usage, `${ctx.id} runs on ${ctx.agent?.runner}; call.mjs launch starts only a role whose runner is orca`);
    reserveCall(cfg, ctx);
    const result = runOrcaLaunch({ prep: ctx, snapshotPath: preparationFile(cfg, ws), cwd, worktree, execFile, env, now });
    if (!result.ok) throw new Stop(EXIT.failure, `${ctx.id} was not launched in Orca (${result.code}: ${result.reason}). ${result.recovery}`);
    if (!attested) {
      const manifest = join(ws, "call.json"), staged = `${manifest}.${process.pid}.tmp`;
      writeFileSync(staged, `${JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), launch: result.launch }, null, 1)}\n`);
      renameSync(staged, manifest);
    }
    return { code: EXIT.done, launch: result.launch, message: `${ctx.id} ${result.alreadyLaunched ? "was already launched" : "launched"} as an Orca ${result.launch.surface} from ${result.launch.cwd}; when it has finished: call.mjs <config> record --ws ${ws}` };
  });
}

// D-0060, F-0015, F-0024, design/mandatory-control-plane.md#5
export function cancelCall(cfg, wsDir, { reason, now = () => new Date() } = {}) {
  return guarded(() => settleOnce(cfg, resolve(wsDir), () => {
    const ws = resolve(wsDir);
    const { ctx } = readPrepared(cfg, ws);
    const release = holdCancelClaim(ws, preparationFile(cfg, ws));
    let cancelled;
    try { cancelled = cancelPreparedCall({ ws: wsDir, product: cfg.product, reason, now }); } catch (e) { release(); throw e; }
    endCall(cfg, ctx, "cancelled");
    reclaimWorkspacePayloads(cancelled.ws);
    return { code: EXIT.done, message: `${cancelled.id} cancelled (${cancelled.ws}): ${cancelled.cancelReason}`, cancelled };
  }));
}

export function recordCall(cfg, wsDir, { transcript = null, session = null, log = () => {}, now = () => new Date() } = {}) {
  return guarded(() => settleOnce(cfg, resolve(wsDir), () => {
    const ws = resolve(wsDir), manifest = join(ws, "call.json"), snapshot = preparationFile(cfg, ws);
    const saved = existsSync(snapshot) ? JSON.parse(readFileSync(snapshot, "utf8")) : null;
    if (saved?.workspace && !lstatSync(manifest, { throwIfNoEntry: false })?.isFile()) refuseReviewer("changed call.json");
    if (existsSync(manifest)) {
      let record;
      try { ({ record } = JSON.parse(readFileSync(manifest, "utf8"))); }
      catch (error) {
        if (saved?.workspace) refuseReviewer("invalid call.json");
        throw error;
      }
      if (gitOk(cfg.records, "cat-file", "-e", `HEAD:${record}`)) throw new Stop(EXIT.records, `${record} already exists: this call was recorded`);
    }
    let prep;
    try { prep = readPrepared(cfg, ws); }
    catch (error) {
      if (saved?.workspace) checkWorkspace(ws, saved.workspace, null, null);
      throw error;
    }
    const { ctx, expected, binding, attested } = prep;
    if (parseHandoffs(planSnapshot(cfg.records).read(HANDOFFS)).some(h => h.id === ctx.id))
      throw new Stop(EXIT.records, ctx.id + " already has a hand-off");
    const shellReadAudit = shellReviewer(ctx.role, ctx.agent);
    if (shellReadAudit) {
      if (!shellReviewer("reviewer", cfg.agents.reviewer)) throw new Stop(EXIT.records, "Codex reviewer confinement is no longer enabled");
      ctx.workspace = saved?.workspace;
      if (attested) ctx.attestedManifest = saved.manifest;
    }
    if (!isPreparedRunner(ctx.agent?.runner))
      throw new Stop(EXIT.usage, `unknown runner ${ctx.agent?.runner} (claude, codex, paseo or cmd)`);
    const runner = ctx.agent.provider, adapter = resolveAdapter(ctx.agent);
    const bound = existsSync(binding) ? readFileSync(binding, "utf8") : null;
    if (bound && session && bound !== session) throw new Stop(EXIT.records, "the call is already bound to a different provider session");
    session ??= bound;
    const orca = ctx.agent.runner === "orca" ? orcaRecordable(cfg, ctx, attested, { session, transcript }) : null;
    const match = orca?.match ?? resolveChildSession(ctx.agent, ctx.nonce, ctx.preparedAt, session, transcript, { expected });
    const t = transcriptEvents(ctx.id, { ...match, adapter, session, shellReadAudit, allowDelivery: !orca });
    if (t.nonAuthoritative || t.truncated)
      throw new Stop(EXIT.records, t.refusalReason ?? `the transcript is not authoritative (${match.file})`);
    const verbatim = holdsPrompt(t, expected);
    if (!verbatim) throw new Stop(EXIT.records, `the child's first prompt does not hold child-prompt.md verbatim: start the child with exactly that text (${match.file})`);
    if (!t.session || t.forked || (session && session !== t.session))
      throw new Stop(EXIT.records, `the transcript is not from the prepared ${runner} child session (${match.file})`);
    const resolvedSession = session ?? match.session ?? t.session;
    if (!bound) {
      mkdirSync(dirname(binding), { recursive: true, mode: 0o700 });
      try { writeFileSync(binding, resolvedSession, { mode: 0o600, flag: "wx" }); }
      catch (error) { if (error.code !== "EEXIST" || readFileSync(binding, "utf8") !== resolvedSession) throw error; }
    }
    if (t.status === "pending") throw new Stop(EXIT.failure, `the child's transcript has no terminal event yet; its ${ctx.wt ? "worktree" : "workspace"} is still available`);
    const run = { status: t.status === "failed" ? 1 : 0, error: null, log: t.text, events: t.events, cwd: shellReadAudit ? t.cwd : t.cwd ?? ctx.wt ?? null, orca: orca?.evidence ?? null,
      facts: { runner: `${ctx.agent.runner}:${runner}`, session: resolvedSession, model: ctx.agent.model ?? null, effort: ctx.agent.effort ?? null,
        ...(ctx.agent.vendor ? { vendor: ctx.agent.vendor } : {}),
        ...(ctx.agent.adapter ? { adapter: ctx.agent.adapter } : {}),
        observedModel: t.observedModel, ...(t.observedModels ? { observedModels: t.observedModels } : {}),
        costUsd: null, seconds: t.seconds } };
    log(`${ctx.id}: recording the ${orca ? "Orca" : "Paseo"} child's transcript ${match.file}`);
    return finish(cfg, ctx, run, { log, now, reclaim: true });
  }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const [configPath, role] = args._;
  let result;
  try {
    if (role === "record") {
      if (!configPath || !args.ws) throw new Stop(EXIT.usage, "node call.mjs <config.json> record --ws <prepared workspace> [--session <provider session ID>] [--transcript <file>]");
      result = recordCall(load(configPath), args.ws, { transcript: args.transcript || null, session: args.session || null, log: m => console.error(m) });
    } else if (role === "launch") {
      if (!configPath || !args.ws) throw new Stop(EXIT.usage, "node call.mjs <config.json> launch --ws <prepared workspace> [--worktree <Orca worktree selector>]");
      result = launchCall(load(configPath), args.ws, { worktree: args.worktree || "current" });
    } else if (role === "cancel") {
      if (!configPath || !args.ws || !args.reason) throw new Stop(EXIT.usage, "node call.mjs <config.json> cancel --ws <prepared workspace> --reason <text>");
      result = cancelCall(load(configPath), args.ws, { reason: args.reason });
    } else {
      if (!configPath || !role || !args.round || (!args.task && !("render-task" in args))) throw new Stop(EXIT.usage, "node call.mjs <config.json> <role> --round N (--task <file> | --render-task) [--proposal R-NNNN-reviewer-*] [--step s] [--view rev] [--base rev] [--plan PL-NNNN --package id] [--dry-run | --prepare]");
      if ("task" in args && !existsSync(args.task)) throw new Stop(EXIT.usage, `--task ${args.task} does not exist`);
      result = call(load(configPath), role, { round: Number(args.round), step: args.step || role, task: args.task ? readFileSync(args.task) : undefined, ...taskOptions(args),
        view: args.view || "HEAD", base: args.base || undefined, dry: "dry-run" in args, prepare: "prepare" in args,
        plan: "plan" in args ? args.plan : null, package: "package" in args ? args.package : null }, { log: m => console.error(m) });
    }
  } catch (e) { result = { code: e instanceof Stop || Number.isInteger(e?.code) ? e.code : EXIT.failure, message: e.message }; }
  if (result.prepared) console.log(JSON.stringify(result.prepared));
  if (result.handoff) console.log(JSON.stringify(result.handoff));
  if (result.cancelled) console.log(JSON.stringify(result.cancelled));
  if (result.launch) console.log(JSON.stringify(result.launch));
  console.error(result.message);
  process.exitCode = result.code;
}
