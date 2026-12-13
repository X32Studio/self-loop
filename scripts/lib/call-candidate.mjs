// F-0027, D-0060, D-0061, D-0016
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { auditAccess, serializeBoundedAudit } from "../audit-access.mjs";
import { classify, DEFAULT_LAYOUT, inspect, parseLayout, renderIndex } from "../records-check.mjs";
import { verbatimRecord } from "./blockers.mjs";
import { isReadOnlyTreeStep } from "./cadence.mjs";
import { childOutput, endCall, EXIT, reserveCall, Stop, verifyCallOutputs } from "./call-gates.mjs";
import { node as nodeCommand } from "./commands.mjs";
import { isAncestorFast } from "./dag.mjs";
import { checkLanding } from "./dispatch-integration.mjs";
import { isPreparedRunner } from "./paseo.mjs";
import { settlePreparedManifest, shellReviewer } from "./paseo-child.mjs";
import { appendJsonLines, commitRecords } from "./records-commit.mjs";
import { parsePruneManifests } from "./records-prune.mjs";
import { recordsCut } from "./records-stage.mjs";
import { DISPLAY_SHA_LEN } from "./ssot.mjs";
import { collectCleanOutFiles, reclaimWorkspacePayloads } from "./work-hygiene.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { addedProse, commentResolutions } from "./comments.mjs";
import { blobs, git, gitOk, regularFiles, run } from "./git-plumbing.mjs";
import { HANDOFFS, handoffsAttestTree, parseHandoffs, validateHandoff } from "./handoff.mjs";
import { sha } from "./owner-words-core.mjs";
import { globMatch } from "./plan-globs.mjs";
import { parseExactJSON } from "./plan-time-evidence.mjs";
import { scopeRequestProblems } from "./scope-change.mjs";
import { purgeTreeReceipts, suiteGreen } from "../suite-green.mjs";

const DISPLAY_LIMIT = 50;
const need = (ok, reason) => { if (!ok) throw new Error(reason); };
const json = value => JSON.stringify(value, null, 2) + "\n";
const matches = (patterns, path) => patterns.some(g => globMatch(g, path));
const common = repo => realpathSync(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"));

function classifyOutside(paths, bytes) {
  need(bytes, "unresolved outside edits, classify all paths in out/outside.json as discarded or required: " + paths.join(", "));
  const data = parseExactJSON(bytes);
  need(data && Object.keys(data).length === 2 && Array.isArray(data.discarded) && Array.isArray(data.required)
    && same([...data.discarded, ...data.required].sort(), paths.toSorted()), "outside classification must cover every path exactly once");
  need(!data.required.length, "required outside edits need a scope-change or owning-role repair: " + data.required.join(", "));
}

function proseChanges(repo, base, tree, paths, records) {
  if (!paths.length) return [];
  const wanted = new Set(paths);
  const contents = rev => {
    const listed = regularFiles(repo, rev).filter(entry => wanted.has(entry.path));
    return new Map(blobs(repo, listed.map(e => e.sha)).map((bytes, i) => [listed[i].path, bytes.toString("utf8")]));
  };
  const before = contents(base), after = contents(tree);
  return addedProse(paths.map(path => ({ path, before: before.get(path) ?? null, after: after.get(path) ?? null })),
    { resolutions: commentResolutions(records) });
}

function verifyCrop(cfg, product, outputs) {
  const { suite: command, install = "", format = "auto" } = cfg.gates ?? {};
  need(command?.trim(), "outside crop needs a host verifier, configure gates.suite and retry");
  const { text, ...receipt } = suiteGreen({ repo: cfg.product, sha: product.commit, command, install, format });
  const bytes = json({ ...receipt, format });
  outputs.push(["candidate-suite.json", bytes]);
  need(receipt.sha === product.commit && receipt.tree === product.tree && receipt.green,
    "post-crop candidate verification failed, repair the owned change and retry: " + receipt.reasons.join(", "));
  product.verification = { sha: product.commit, tree: product.tree, command, install: receipt.install, format,
    receiptDigest: sha(bytes), green: receipt.green, exit: receipt.exit };
}

function commitOwned(cfg, ctx, product, outputs, index) {
  const { wt, owns, dispatch, base, id } = ctx;
  const env = { ...process.env, GIT_INDEX_FILE: index, GIT_NO_REPLACE_OBJECTS: "1", GIT_LITERAL_PATHSPECS: "1" };
  const raw = (...args) => run("git", ["-C", wt, ...args], { env });
  const read = (...args) => raw(...args).toString().trim();
  const paths = tree => new TextDecoder("utf-8", { fatal: true }).decode(raw("diff", "--no-ext-diff", "--no-renames",
    "--name-only", "-z", base, tree, "--")).split("\0").filter(Boolean);
  const allowed = path => owns.some(o => path === o || path.startsWith(o.replace(/\/$/, "") + "/")) && matches(dispatch.files, path);
  const head = read("rev-parse", "HEAD");
  read("read-tree", base);
  read("add", "-A", "--", ".");
  const full = read("write-tree"), changed = paths(full);
  const inside = changed.filter(allowed), outside = changed.filter(p => !allowed(p));
  product.outside = outside.slice(0, DISPLAY_LIMIT);
  const peers = outside.filter(p => matches(dispatch.peerFiles, p));
  need(!peers.length, "cross-package write violation (" + dispatch.plan + "/" + dispatch.package + "): modified peer-owned path(s) " + peers.join(", "));
  const request = outputs.find(([path]) => path === "scope-change.json")?.[1];
  if (request) {
    need(head === base && !outside.length, "scope-change requires unchanged HEAD and no outside edits");
    const diff = raw("diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-renames", base, full, "--");
    return { scope: { head, changed, diff, request } };
  }
  const classification = outputs.find(([path]) => path === "outside.json")?.[1];
  if (outside.length) {
    const inventory = json(outside);
    outputs.push(["outside-inventory.json", inventory]);
    product.outsideCount = outside.length;
    product.outsideDigest = sha(inventory);
  }
  if (outside.length || classification) classifyOutside(outside, classification);
  if (outside.length) {
    need(inside.length, "discarded outside edits alone cannot deliver a new candidate");
    product.outsideDisposition = "discarded";
    run("git", ["-C", wt, "restore", "--staged", "--source", base, "--pathspec-from-file=-", "--pathspec-file-nul"],
      { env, input: outside.join("\0") + "\0" });
  }
  const tree = read("write-tree");
  const prose = proseChanges(wt, base, tree, inside, cfg.records);
  if (prose.length || !inside.length) return { prose };
  const commit = read("commit-tree", tree, "-p", base, "-m", (cfg.commitPrefix ?? "self-loop") + ": " + id);
  const actual = paths(commit);
  need(same(actual, inside) && actual.every(allowed) && read("show", "-s", "--format=%P %T", commit) === base + " " + tree,
    "candidate differs from actual role and package changes");
  Object.assign(product, { commit, tree });
  if (!handoffsAttestTree(cfg.records, cfg.product, tree)) purgeTreeReceipts(cfg.product, tree);
  if (outside.length) verifyCrop(cfg, product, outputs);
  return { prose };
}

function buildCandidate(cfg, ctx, product, outputs) {
  const { wt } = ctx;
  need(lstatSync(wt).isDirectory() && realpathSync(wt) === realpathSync(git(wt, "rev-parse", "--show-toplevel"))
    && common(wt) === common(cfg.product), "unexpected product worktree");
  const dir = mkdtempSync(join(tmpdir(), "call-index-"));
  try { return commitOwned(cfg, ctx, product, outputs, join(dir, "index")); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

function deferScope({ state, ctx, scope, tag, attempt, audit, log, report, put }) {
  const { id, role, base, view, dispatch, task } = ctx;
  const { changed, head, request, diff } = scope;
  const facts = { id, role, attempt, base, view, dispatch, task: sha(task), changed, head, agent: parseExactJSON(audit).agent };
  const problems = scopeRequestProblems({ state, request: parseExactJSON(request), attempt: { ...facts, audit: parseExactJSON(audit) } });
  need(!problems.length, problems.join(", "));
  const receipt = { schema: "self-loop-scope-receipt/v1", ...facts, request: sha(request), audit: sha(audit), log: sha(log),
    report: sha(report), diff: sha(diff) };
  const prefix = tag + "/out/";
  put(prefix + "report.md", report);
  put(prefix + "scope-change.diff", diff);
  put(prefix + "scope-change-receipt.json", json(receipt));
  return prefix + "scope-change.json";
}

const QUOTED = new Set(["Backtests", "Evidence", "Blueprint evidence", "Sealed"]);
function changedPaths(wt) {
  const out = spawnSync("git", ["-C", wt, "status", "--porcelain=v1", "-z", "--untracked-files=all"], { encoding: "utf8", maxBuffer: 1 << 28 }).stdout;
  const entries = out.split("\0").filter(Boolean);
  const changed = [];
  for (let i = 0; i < entries.length; i++) {
    changed.push(entries[i].slice(3));
    if (/[RC]/.test(entries[i].slice(0, 2))) changed.push(entries[++i]);
  }
  return [...new Set(changed)];
}

function indexHandOff(records, own, { tree, add, read }, { layoutText, extraKinds, sealed }) {
  const layout = parseLayout(layoutText, extraKinds);
  const all = regularFiles(records, tree()).filter(e => e.path !== "INDEX.md");
  const { publicImports = [] } = JSON.parse(read("records.json") || "{}");
  const textual = all.filter(e => !QUOTED.has(classify(layout, e.path)?.kind) || publicImports.includes(e.path));
  const contents = new Map(blobs(records, textual.map(e => e.sha)).map((bytes, i) => [textual[i].path, bytes.toString("utf8")]));
  const state = inspect(records, { layoutText, files: all.map(e => e.path), own, screenOnly: own, blueprint: false,
    config: { extraKinds, sealed, publicImports }, read: p => contents.get(p) ?? "" });
  const failures = state.failures.filter(f => own.includes(f.path) || f.path === HANDOFFS);
  if (failures.length) throw new Stop(EXIT.records, `records check refused the hand-off: ${failures.slice(0, 5).map(f => `${f.rule} ${f.path} ${f.detail}`).join("; ")}`);
  add("INDEX.md", renderIndex(state));
  return state.screening.filter(s => own.includes(s.path));
}

function designOutputs(ws, role, layout) {
  const dir = join(ws, "out", "design");
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory()) throw new Stop(EXIT.records, "out/design must be a directory of actor design files");
  return readdirSync(dir, { withFileTypes: true }).map(entry => {
    const path = `design/${entry.name}`;
    if (role !== "actor" || !entry.isFile() || classify(layout, path)?.kind !== "Design")
      throw new Stop(EXIT.records, `out/${path} is not an actor's out/design/<area>.md regular file`);
    return path;
  });
}

function moveBranch(cfg, name, from, to) {
  return gitOk(cfg.product, "update-ref", `refs/heads/${name}`, to, from);
}

// F-0027, D-0071
export function workspaceManifest(ws, attestedManifest) {
  const entries = [];
  function walk(dir) {
    for (const name of readdirSync(join(ws, dir)).sort()) {
      const path = join(dir, name);
      if (path === "out") continue;
      const file = join(ws, path), st = lstatSync(file);
      if (st.isDirectory()) { entries.push([path, st.mode]); walk(path); }
      else if (st.isFile()) entries.push([path, st.mode, path === "call.json" && attestedManifest || sha(readFileSync(file))]);
      else if (st.isSymbolicLink()) entries.push([path, st.mode, sha(readlinkSync(file, "buffer"))]);
      else throw new Error(`unsupported workspace entry ${path}`);
    }
  }
  walk("");
  return entries;
}

export function refuseReviewer(detail) {
  throw new Stop(EXIT.violation, `Codex reviewer access violation: ${detail}. Output discarded. Prepare again or configure a non-Codex reviewer.`);
}

export function checkWorkspace(ws, expected, wt, base, attestedManifest) {
  try {
    if (!Array.isArray(expected)) refuseReviewer("missing workspace manifest");
    const actual = workspaceManifest(ws, attestedManifest);
    if (!same(actual, expected)) {
      const changed = actual.findIndex((row, i) => !same(row, expected[i]));
      const index = changed === -1 ? actual.length : changed;
      refuseReviewer(`changed workspace or read-only worktree at ${[actual[index]?.[0], expected[index]?.[0]].filter(Boolean).join(" / ")}`);
    }
    if (!lstatSync(join(ws, "out")).isDirectory()) refuseReviewer("invalid out directory");
    const report = lstatSync(join(ws, "out/report.md"), { throwIfNoEntry: false });
    if (report && (!report.isFile() || report.nlink !== 1)) refuseReviewer("invalid out/report.md");
    if (wt && (git(wt, "rev-parse", "HEAD") !== base || git(wt, "status", "--porcelain", "--untracked-files=all")))
      refuseReviewer(`read-only worktree ${wt} moved or dirty`);
  } catch (error) {
    if (error instanceof Stop) throw error;
    refuseReviewer(`cannot verify workspace integrity: ${error.message}`);
  }
}

export function finish(cfg, ctx, run, opts) {
  try { return recordAttempt(cfg, ctx, run, opts); }
  catch (error) {
    if (!isPreparedRunner(ctx.agent.runner) && ctx.writer && !ctx.terminal) endCall(cfg, ctx, "rejected");
    throw error;
  }
}

function recordAttempt(cfg, ctx, run, { log, now, reclaim = false }) {
  const { role, round, step, phase = cfg.phase, task, features, id, record, view, briefs, base, branch, commits, extraKinds, ws, wt, owns, agent, dispatch = null, suiteReceipt = null } = ctx;
  const confined = role === "reviewer";
  const treeReviewer = confined && isReadOnlyTreeStep(step);
  const layoutText = readFileSync(DEFAULT_LAYOUT, "utf8");
  const visible = confined ? (treeReviewer && wt ? [ws, wt] : [ws]) : [ws, wt, ...(role === "judge" ? cfg.sealed : [])];
  const shellReadAudit = shellReviewer(role, agent);
  const audit = auditAccess(visible, run.events, confined
    ? { cwd: run.cwd, shellReadAudit, allowOrcaCompleteOnly: agent.runner === "orca" }
    : { tools: null, cwd: run.cwd, forbidden: role === "judge" ? [cfg.records] : [cfg.records, ...cfg.sealed], stagedSuiteCommand: suiteReceipt?.command ?? null });
  if (shellReadAudit) {
    if (audit.violations.length) refuseReviewer(audit.violations.slice(0, 3).map(v => `${v.tool} ${v.command || v.path}`).join("; "));
    checkWorkspace(ws, ctx.workspace, wt, base, ctx.attestedManifest);
  }
  const summary = { violations: audit.violations.length, denied: audit.denied.length, flags: audit.flags.length, unrecognized: audit.unrecognized };
  const reportFile = join(ws, "out", "report.md");
  const report = lstatSync(join(ws, "out")).isDirectory() && lstatSync(reportFile, { throwIfNoEntry: false })?.isFile()
    ? readFileSync(reportFile, "utf8") : "";
  const reviewerMutation = Boolean(!shellReadAudit && treeReviewer && wt && (git(wt, "rev-parse", "HEAD") !== base || changedPaths(wt).length > 0));
  let failure = audit.violations.length ? [EXIT.violation, `${role} accessed what it may not see: ${audit.violations.slice(0, 3).map(v => `${v.tool} ${v.path}`).join("; ")}`]
    : reviewerMutation ? [EXIT.violation, `${step} modified the read-only product worktree`]
    : confined && isPreparedRunner(agent.runner) && (audit.unparsedCalls > 0 || (audit.unrecognized > 0 && audit.toolEvents === 0))
      ? [EXIT.violation, `${role} confinement could not be verified from structured transcript events (${audit.unparsedCalls} unparsed tool calls, ${audit.unrecognized} unrecognized events, ${audit.toolEvents} tool events)`]
    : run.error ? [EXIT.failure, `${role} could not run: ${run.error.message}`]
    : run.status !== 0 ? [EXIT.failure, `${role} exited ${run.status}`]
    : !report.trim() ? [EXIT.failure, `${role} wrote no out/report.md`] : null;
  const designs = new Set(designOutputs(ws, role, parseLayout(layoutText, extraKinds)));
  const outCollected = collectCleanOutFiles(join(ws, "out"), { role });
  const included = outCollected.included.filter(childOutput);
  if (included.length !== outCollected.included.length) failure ??= [EXIT.records, "reserved host evidence path under out/"];
  const outputs = included.filter(([path]) => role === "judge" || path !== "report.md");
  const agentFacts = run.facts;
  let evidence;
  if (!failure) {
    try { evidence = verifyCallOutputs(cfg, ctx, outputs, agentFacts); }
    catch (e) { failure = [EXIT.records, e.message]; }
  }
  const product = { base, commit: base };
  const retry = isPreparedRunner(agent.runner);
  let prose = [], scope, recoverable = false;
  if (!failure && commits) {
    try { reserveCall(cfg, ctx, { recording: true }); }
    catch (e) { failure = [EXIT.records, e.message]; recoverable = !/superseded|writer plan digest changed/.test(e.message); }
  }
  if (!failure && commits) {
    try {
      ({ prose = [], scope } = buildCandidate(cfg, ctx, product, outputs));
      if (prose.length) {
        failure = [EXIT.records, [`the ${role}'s product changes add or change ${prose.length} ${prose.some(p => p.status === "pending") ? "comment candidate(s) awaiting action" : "prose comment line(s)"}; a comment is a pointer (record ID or design anchor) or a tool directive (D-0016):`,
          ...prose.map(p => p.status === "pending"
            ? `  ${p.path}:${p.line}: pending independent resolution (${p.scope}); source sha256 ${p.source}; rule ${p.rule}; ${p.text}`
            : `  ${p.path}:${p.line}: ${p.text}`),
          ...(prose.some(p => p.status === "pending") ? ["No prose verdict for pending candidates. Have an independent judge emit out/comment-resolutions.json by copying each candidate identity (path, source, line, rule, contract, scope, language, text) and adding verdict and authoritative evidence. For comment scope: literal/directive/pointer/prose. For source scope: compliant only after reviewing the ENTIRE source for D-0016, or prose, then retry unchanged source."] : []),
          ...(prose.some(p => p.scope === "source") ? ["Source prose never supplies generic move credit. For a code-only edit or partial comment deletion, an independent judge may publish complete proseComments inventories for both frozen sources (RECORDS.md, Comment resolution). Later edits to an old resolution or audit do not count; record a fresh audited judge hand-off."] : []),
          retry ? `Nothing was committed; the worktree ${wt} is kept: ${prose.some(p => p.status === "pending") ? "obtain the independent resolution described above" : "move the prose into records or design and leave a pointer"}, then run ${nodeCommand("call.mjs", cfg.configFile ?? "<config.json>", "record", "--ws", ws)} again`
            : "Nothing was committed to the product; call the role again with the rule in its task"].join("\n")];
      }
    } catch (e) {
      failure = [EXIT.records, e.message];
      recoverable = !e.message.startsWith("cross-package");
    }
  } else if (!failure && wt) Object.assign(product, { headMoved: git(wt, "rev-parse", "HEAD") !== base, changes: changedPaths(wt).slice(0, DISPLAY_LIMIT) });

  let done;
  try {
    done = commitRecords(cfg.records, (candidate) => {
      const { files, shas, read, add } = candidate;
      const exists = path => files.has(path) || existsSync(join(cfg.records, path));
      const pruned = parsePruneManifests(files.keys(), read);
      const evDir = role === "judge" ? `sealed/judge/${String(round).padStart(4, "0")}` : `evidence/${String(round).padStart(4, "0")}`;
      let attempt = 1;
      while (exists(`${evDir}/${step}-${attempt}-audit.json`)
        || pruned.has(`${evDir}/${step}-${attempt}-audit.json`)
        || pruned.has(`${evDir}/${step}-${attempt}.log.gz`)) attempt++;
      const tag = `${evDir}/${step}-${attempt}`;
      const own = [];
      const put = (path, data, replace = false) => {
        if (!replace && exists(path)) throw new Stop(EXIT.records, `${path} already exists`);
        add(path, data);
        own.push(path);
      };
      const logBytes = gzipSync(run.log);
      put(`${tag}.log.gz`, logBytes);
      if (prose.length) put(`${tag}-comments.json`, `${JSON.stringify({ id, role, attempt, base, prose }, null, 1)}\n`);
      const auditPayload = {
        writerDigest: sha(JSON.stringify(ctx.writer ?? null)),
        id, role, attempt, exit: run.status, nonce: retry ? ctx.nonce : null, agent: agentFacts, ...(run.orca ? { orca: run.orca } : {}), ...audit,
        ...(outCollected.excludedCount ? { excludedOutPaths: outCollected.excludedPaths, excludedOutCount: outCollected.excludedCount, ...(outCollected.truncated ? { outIngestionTruncated: true } : {}) } : {}),
      };
      const auditBytes = serializeBoundedAudit(auditPayload, 1048576);
      put(`${tag}-audit.json`, auditBytes);
      if (treeReviewer && existsSync(join(ws, "arch-facts.json"))) put(`${tag}-arch-facts.json`, readFileSync(join(ws, "arch-facts.json")));
      for (const [path, bytes] of outputs) put(`${tag}/out/${path}`, bytes);
      let handoff, deferred, issue = failure;
      const designConflicts = [];
      if (!issue) {
        try {
          reserveCall(cfg, ctx, { recording: true, parent: candidate.head });
          if (scope) deferred = deferScope({ state: candidate, ctx, scope, tag, attempt, audit: auditBytes, log: logBytes, report, put });
        } catch (e) { issue = [EXIT.records, e.message]; }
      }
      if (!issue && !deferred) {
        if (product.outsideCount) product.outsideEvidence = tag + "/out/outside-inventory.json";
        for (const [path, bytes] of outputs) if (designs.has(path)) {
          const dest = lstatSync(join(cfg.records, path), { throwIfNoEntry: false });
          const parent = lstatSync(join(cfg.records, "design"), { throwIfNoEntry: false });
          if ((parent && !parent.isDirectory()) || (dest && (!dest.isFile() || !files.has(path))))
            throw new Stop(EXIT.records, `${path} has local changes or is not a regular records path; resolve it before recording the design`);
          const previous = git(cfg.records, "ls-tree", view, "--", path).split(/\s+/)[2];
          if (previous !== shas.get(path)) {
            const current = files.has(path) ? sha(read(path)) : null;
            if (current !== sha(bytes)) {
              const changed = git(cfg.records, "log", "-1", "--format=%H", candidate.head, "--", path) || candidate.head;
              const writer = parseHandoffs(read(HANDOFFS)).findLast(h => h.files.includes(path));
              designConflicts.push({ path, current, changed, writer: writer?.id, proposal: `${tag}/out/${path}` });
            }
            continue;
          }
          put(path, bytes, true);
        }
        const header = [`# ${id}`, "", `phase: ${phase}`, `role: ${role}`, `agent: ${agent.runner} ${agent.model ?? ""}`.trim(), `view: records@${view}`,
          `briefs: ${briefs.join(", ")}`, `product: ${product.base}${product.commit !== product.base ? ` -> ${product.commit}` : ""}`,
          `audit: ${summary.violations} violations, ${summary.denied} denied, ${summary.flags} flags (${tag}-audit.json)`, ""];
        const full = verbatimRecord(header, task, report);
        if (role === "judge") {
          const pub = join(ws, "out", "public.md");
          const text = existsSync(pub) ? readFileSync(pub, "utf8").trim() : "";
          put(record, [...header, "## Public report (verbatim, out/public.md)", "", text || "(the judge wrote no public report)", ""].join("\n"));
          put(`${tag}.md`, full);
        } else put(record, full);
        handoff = validateHandoff({ id, time: now().toISOString().slice(0, 19) + "Z", phase, round, step, role, attempt, agent: agentFacts, view,
          ...evidence(tag), ...(features === undefined ? {} : { features }), briefs, task: sha(task), product, exit: run.status,
          audit: { ...summary, file: `${tag}-audit.json` }, record, files: [...own],
          ...(designConflicts.length ? { designConflicts } : {}),
          ...(dispatch ? { dispatch: { plan: dispatch.plan, package: dispatch.package, files: dispatch.files } } : {}) });
        put(HANDOFFS, appendJsonLines(read(HANDOFFS), [handoff]), true);
        if (recordsCut(candidate)) checkLanding(candidate, cfg.product, handoff, "publication");
      }
      const screening = indexHandOff(cfg.records, own, candidate, { layoutText, extraKinds, sealed: cfg.sealed });
      return { message: `${cfg.commitPrefix ?? "self-loop"}: ${id}${issue ? ` attempt ${attempt} failed` : deferred ? " deferred" : ""}`,
        value: { tag, handoff, screening, designConflicts, issue, deferred } };
    });
  } catch (error) {
    if (failure) throw new Stop(failure[0], `${failure[1]}; its evidence could not be committed: ${error.message}`);
    throw new Stop(EXIT.records, error.message);
  }
  const { tag, handoff, screening, designConflicts, issue, deferred } = done.value;
  if (issue || deferred) {
    const again = retry && !deferred && (prose.length || recoverable || !failure);
    if (!again) {
      if (retry) settlePreparedManifest(ws, deferred ? { deferred, cancelled: true, cancelReason: "scope-change" } : { rejected: true, cancelled: true, cancelReason: issue[1] });
      endCall(cfg, ctx, deferred ? "deferred" : "rejected");
      ctx.terminal = true;
      removeWorktree(cfg, wt);
    }
    if (deferred) {
      const command = nodeCommand("plan.mjs", "compile", "--records", cfg.records, "--scope-change", deferred, "--dry-run");
      return { code: EXIT.records, message: "scope-change deferred: " + command, deferred: { path: deferred, command } };
    }
    throw new Stop(issue[0], issue[1] + " (attempt evidence: " + tag + "*; no hand-off)" + (again ? " Retry record --ws " + ws : ""));
  }
  for (const conflict of designConflicts) log(`screening design-conflict ${conflict.path} changed since the actor's view at ${conflict.changed}${conflict.writer ? ` (prior design hand-off ${conflict.writer})` : ""}. Proposal retained at ${conflict.proposal}`);
  for (const s of screening.slice(0, 10)) log(`screening ${s.rule} ${s.path}${s.line ? `:${s.line}` : ""} ${s.detail}`);
  const moved = [];
  if (product.commit !== base && git(cfg.records, "rev-parse", "HEAD") === done.commit) {
    const integration = cfg.branch && !cfg.protected.includes(cfg.branch) && gitOk(cfg.product, "show-ref", "--verify", "--quiet", `refs/heads/${cfg.branch}`) ? cfg.branch : null;
    if (branch && !cfg.protected.includes(branch) && branch !== integration)
      moved.push(moveBranch(cfg, branch, base, product.commit) ? `${branch} moved to ${product.commit.slice(0, DISPLAY_SHA_LEN)}`
        : `${branch} moved meanwhile, so it was not moved (the commit is ${product.commit})`);
    if (integration) {
      const head = git(cfg.product, "rev-parse", `refs/heads/${integration}`);
      moved.push(!isAncestorFast(cfg.product, head, product.commit)
        ? `${integration} at ${head.slice(0, DISPLAY_SHA_LEN)} was not moved: ${product.commit.slice(0, DISPLAY_SHA_LEN)} does not descend from it (next names both heads)`
        : moveBranch(cfg, integration, head, product.commit) ? `${integration} fast-forwarded to ${product.commit.slice(0, DISPLAY_SHA_LEN)}`
        : `${integration} moved meanwhile, so it was not moved (the commit is ${product.commit})`);
    }
  }
  if (product.commit !== base && !moved.length && branch) moved.push("check integration after concurrent records or branch changes");
  if (retry && existsSync(join(ws, "call.json"))) {
    try { settlePreparedManifest(ws, { recorded: true, recordedAt: now().toISOString(), session: agentFacts?.session ?? null }); } catch {}
  }
  endCall(cfg, ctx, "recorded");
  ctx.terminal = true;
  removeWorktree(cfg, wt);
  if (reclaim) reclaimWorkspacePayloads(ws);
  return { code: EXIT.done, message: `${id} recorded in records ${done.commit.slice(0, DISPLAY_SHA_LEN)}${moved.map(m => `; ${m}`).join("")}`, handoff, ws };
}

export function removeWorktree(cfg, wt) {
  if (!wt) return;
  try { spawnSync("git", ["-C", cfg.product, "worktree", "remove", "--force", wt], { stdio: "ignore" }); } catch {}
  try { if (existsSync(wt)) rmSync(wt, { recursive: true, force: true }); } catch {}
  try { spawnSync("git", ["-C", cfg.product, "worktree", "prune"], { stdio: "ignore" }); } catch {}
}
