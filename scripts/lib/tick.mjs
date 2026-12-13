// D-0009, D-0010, D-0014, F-0020, P-0023, I-0001, R-0001-judge, R-0060-judge-frame-doc-system
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { preparedIn } from "../call.mjs";
import { integrationTarget, liveStall, nextLines, recordsOf, stallState } from "../loop.mjs";
import { dispatchState, idleSteps } from "./next-actions.mjs";
import { indexOfTree } from "../records-check.mjs";
import { parseRows, TRAJECTORY } from "../trajectory.mjs";
import { ALARMS, recordAlarm, stallKey } from "./alarms.mjs";
import { pendingActorAppeals, unsettledAppealFor } from "./blockers.mjs";
import { addEvent, BLUEPRINT, FEATURE_EVENTS, inspectBlueprint, renderBlueprint } from "./blueprint.mjs";
import { ownerAlarms } from "./blueprint-alarms.mjs";
import { docAlignState } from "./cadence.mjs";
import { criticConvergedAccepted, judgeAccepted, withVerifiedArchivedHistory } from "./ci.mjs";
import { isAncestorFast } from "./dag.mjs";
import { blobs, git, gitOk, regularFiles } from "./git-plumbing.mjs";
import { HANDOFFS, parseHandoffs } from "./handoff.mjs";
import { evaluateCertifiedWaveCoverage } from "./provenance.mjs";
import { appendJsonLines, commitRecords } from "./records-commit.mjs";
import { liveEvidenceStats, pruneAndCompactRecords } from "./records-prune.mjs";
import { discoverRecords, hostLoad, loadRegistry, productState } from "./registry.mjs";
import { checkSsot, defaultShaFor, parseSyncRows, SSOT_SYNC } from "./ssot.mjs";
import { MAX_LIVE_EVIDENCE_FILES, stallThreshold } from "./thresholds.mjs";

export const installedCapabilities = () => new Set();

const round2 = n => Math.round(n * 100) / 100;

export { stallThreshold };

export function stallAction(onStall) {
  if (onStall !== "resume") return "shown";
  return installedCapabilities().has("run-lead") ? "resume requested"
    : "resume unavailable: no installed adapter provides run-lead; the stall shows at the next start instead";
}

const BP_RELEVANT = p => /^(blueprint|decisions|plans|prune|purpose|rounds)\/.*\.md$/.test(p)
  || /^sealed\/(?:judge|critic)\/\d{4}\/[^/]+-\d+\.md$/.test(p)
  || /^evidence\/.*\.json$/.test(p) || [FEATURE_EVENTS, HANDOFFS, TRAJECTORY, BLUEPRINT, "loop.json"].includes(p);

export function reconcileBlueprintDone(recordsDir, { cfg = null, apply = false, now = () => new Date() } = {}) {
  const repo = resolve(recordsDir);
  if (!gitOk(repo, "rev-parse", "--verify", "--quiet", "HEAD^{commit}")) return { apply, events: [], commit: null };
  const dateIso = (now() instanceof Date ? now() : new Date(now())).toISOString().replace(/\.\d{3}Z$/, "Z");
  const compute = head => {
    const entries = regularFiles(repo, head), files = entries.map(e => e.path), fileSet = new Set(files);
    if (!files.some(p => /^blueprint\/F-\d{4}\.md$/.test(p))) return { bp: null, events: [] };
    const sel = entries.filter(e => BP_RELEVANT(e.path));
    const data = new Map(blobs(repo, sel.map(e => e.sha)).map((b, i) => [sel[i].path, b.toString("utf8")]));
    const read = p => data.get(p) ?? "", has = p => fileSet.has(p);
    const hist = withVerifiedArchivedHistory(repo, { head, files: fileSet, read });
    const hasHist = p => hist.files.has(p), readHist = hist.read;
    const bp = inspectBlueprint(repo, { files, read, ...(cfg?.product ? { product: { product: cfg.product, tip: cfg.branch } } : {}) });
    if (bp.failures.length) return { bp, events: [], skipped: "blueprint has existing failures" };
    const handoffs = has(HANDOFFS) ? parseHandoffs(read(HANDOFFS)) : [];
    const rows = has(TRAJECTORY) ? parseRows(read(TRAJECTORY)) : [];
    const events = [], appealsByPhase = new Map();
    const appealsOf = phase => appealsByPhase.get(phase) ?? appealsByPhase.set(phase, pendingActorAppeals({ handoffs, read: readHist, has: hasHist, phase })).get(phase);
    const product = cfg?.product && existsSync(cfg.product) ? cfg.product : null;
    const ancestor = product ? (a, b) => isAncestorFast(product, a, b) : null;
    for (const f of bp.features.values()) {
      if (["done", "retired"].includes(bp.latest.get(f.id)?.status)) continue;
      for (let i = handoffs.length - 1; i >= 0; i--) {
        const h = handoffs[i];
        if (!Array.isArray(h.features) || !h.features.includes(f.id)) continue;
        if (f.phase && h.phase && h.phase !== f.phase) continue;
        let row = null;
        if (h.role === "judge") {
          if (!judgeAccepted(h, { has: hasHist, read: readHist })) continue;
          row = rows.findLast(r => r.role === "judge" && r.round === h.round && r.verdict === "CONVERGED" && r.ciReceipt && (!h.product?.base || r.commit === h.product.base));
        } else if (h.role === "critic") {
          if (!criticConvergedAccepted(h, { has: hasHist, read: readHist })) continue;
          const certSha = h.product?.commit || h.product?.base || null;
          if (unsettledAppealFor({ commit: certSha, isAncestor: ancestor, appeals: appealsOf(h.phase) })) continue;
          row = rows.findLast(r => r.role === "critic" && r.round === h.round && (r.verdict === "PASS" || r.verdict === "CONVERGED") && r.ciReceipt && (!certSha || r.commit === certSha || r.tip === certSha))
            ?? rows.findLast(r => r.role === "critic" && r.round === h.round && (r.verdict === "PASS" || r.verdict === "CONVERGED") && r.ciReceipt);
          if (row && product) {
            const cov = evaluateCertifiedWaveCoverage({ repo: product, records: repo, snap: hist, revision: head, cfg, phase: h.phase, targetCommit: row.commit, targetRuling: row, judge: h, allHandoffs: handoffs, allRows: rows, requireActor: false });
            if (!cov.ok) row = null;
          }
        }
        if (!row) continue;
        const ev = { feature: f.id, phase: f.phase, status: "done", time: dateIso, by: "doc-align",
          note: `Reconciled from committed ${h.id} + ${row.ciReceipt}`,
          evidence: { round: h.id, commit: row.commit, ...(row.tip ? { tip: row.tip } : {}), ci: row.ciReceipt } };
        try { addEvent(bp, ev, { writing: true }); events.push(ev); break; } catch {}
      }
    }
    return { bp, events };
  };
  if (!apply) {
    const res = compute(git(repo, "rev-parse", "HEAD"));
    return { apply: false, events: res.events, commit: null, ...(res.skipped ? { skipped: res.skipped } : {}) };
  }
  let outEvents = [], skipped = null;
  const { commit } = commitRecords(repo, ctx => {
    const res = compute(ctx.head);
    outEvents = res.events;
    skipped = res.skipped ?? null;
    if (!outEvents.length) return { message: "", value: null };
    ctx.add(FEATURE_EVENTS, appendJsonLines(ctx.read(FEATURE_EVENTS), outEvents));
    ctx.add(BLUEPRINT, renderBlueprint(res.bp, ownerAlarms(res.bp).map(a => a.detail)));
    if (ctx.files.has("INDEX.md")) {
      const idx = indexOfTree(repo, ctx.tree());
      if (idx !== ctx.read("INDEX.md")) ctx.add("INDEX.md", idx);
    }
    return { message: `doc-align: reconcile ${outEvents.length} blueprint done event(s)`, value: outEvents.length };
  });
  return { apply: true, events: outEvents, commit: outEvents.length ? commit : null, ...(skipped ? { skipped } : {}) };
}

export function runDocAlign({ recordsDir, cfg = null, apply = false, retainRounds = null, now = () => new Date() }) {
  const repo = resolve(recordsDir);
  const recordsResult = pruneAndCompactRecords(repo, {
    ...(retainRounds !== null ? { retainRounds } : {}), apply, installHooks: false, now,
    ...(cfg ? { config: cfg, configFile: cfg.configFile ?? join(repo, "loop.json"), product: cfg.product } : {}),
  });
  const blueprint = reconcileBlueprintDone(repo, { cfg, apply, now });
  let ssot = null;
  if (cfg && Object.hasOwn(cfg, "ssot") && cfg.product && existsSync(cfg.product)) {
    try {
      const sha = defaultShaFor({ product: cfg.product, branch: cfg.branch });
      const res = checkSsot({ product: cfg.product, records: repo, configFile: cfg.configFile ?? join(repo, "loop.json"), ssot: cfg.ssot, sha, strict: false, runChecks: false });
      ssot = { ok: res.ok, rung2Ok: res.rung2Ok, rung3Ok: res.rung3Ok, sha: res.sha, failures: res.failures, drift: res.drift, warnings: res.warnings };
    } catch (e) { ssot = { ok: false, error: e.message }; }
  }
  return { apply, records: repo, recordsResult, blueprint, ssot };
}

function maybeRunTickDocAlign(i, now) {
  const cfg = i.product?.cfg;
  if (!cfg || !i.state) return null;
  try {
    const hist = withVerifiedArchivedHistory(cfg.records, i.state);
    const active = preparedIn(cfg).filter(p => (!p.phase || p.phase === cfg.phase) && !hist.files.has(p.record) && p.liveWorkspace);
    if (active.length > 0) return null;
    if (git(cfg.records, "status", "--porcelain") !== "") return null;
    const handoffs = i.state.handoffs.filter(h => h.phase === cfg.phase && hist.files.has(h.record));
    const rows = i.state.rows.filter(r => r.phase === cfg.phase);
    let ssotSyncRows = [];
    try { if (i.state.read(SSOT_SYNC)) ssotSyncRows = parseSyncRows(i.state.read(SSOT_SYNC)); } catch {}
    const da = docAlignState({ cfg, handoffs, rows, plans: i.plans ?? [], ssotSyncRows, productRepo: cfg.product });
    const ev = liveEvidenceStats({ repo: cfg.records, head: i.state.revision, files: i.state.files, read: i.state.read });
    if (!da.due && ev.fileCount <= MAX_LIVE_EVIDENCE_FILES) return { docAlign: da, ran: null };
    const ran = runDocAlign({ recordsDir: cfg.records, cfg, apply: true, now: () => new Date(now) });
    return { docAlign: da, ran };
  } catch { return null; }
}

export function inspectState(product, { now = Date.now(), hours = null, next = true, store = null } = {}) {
  const where = { product: product.name, records: product.records };
  const out = { product, where, problem: null, state: null, threshold: null, stall: null, alarm: null, idle: [], unchecked: [], plans: [], next: null, errors: [] };
  if (!product.exists) return { ...out, problem: { kind: "missing", detail: "the registered records folder does not exist" } };
  if (!product.loop) return { ...out, problem: { kind: "no loop", detail: "no loop.json, so neither next nor stall can see this product" } };
  if (product.error) return { ...out, problem: { kind: "error", detail: product.error } };
  const { cfg, loop, settings } = product;
  try { out.state = recordsOf(cfg); }
  catch (e) { return { ...out, problem: { kind: "error", detail: `the records cannot be read: ${e.message}` } }; }
  out.threshold = stallThreshold(settings, hours);
  try { out.stall = stallState(cfg, out.state, out.threshold, now); } catch (e) { out.errors.push(`stall failed: ${e.message}`); }
  try { out.alarm = liveStall(cfg, out.state); } catch (e) { out.errors.push(`the alarm ledger ${ALARMS} cannot be read: ${e.message}`); }
  const onPlans = reconciled => {
    if (!reconciled) return;
    if (reconciled.problem) out.errors.push(reconciled.problem);
    out.idle = reconciled.idle;
    out.unchecked = reconciled.unchecked;
    out.plans = reconciled.plans.map(p => p.plan);
  };
  if (next) try { out.next = nextLines(cfg, loop, out.state, { store, now, clockMode: "live", onPlans }); }
  catch (e) { out.errors.push(`next failed: ${e.message}`); }
  else if (out.state.files.some(path => /^plans\/PL-\d{4}\.md$/.test(path))) try {
    onPlans(dispatchState(cfg, out.state, { host: hostLoad({ store, cfg }), base: integrationTarget(cfg, out.state), now, summary: true }));
  } catch (e) { out.errors.push(`the plans cannot be reconciled: ${e.message}`); }
  return out;
}

export function inspectProduct(entry, options) {
  try { return inspectState(productState(entry), options); }
  catch (e) {
    const where = { product: entry.name, records: entry.records };
    return { product: null, where, problem: { kind: "error", detail: `the product could not be inspected: ${e.message}` }, errors: [] };
  }
}

const problemFinding = i => ({ kind: i.problem.kind, ...i.where, detail: i.problem.detail });

// F-0012, R-0008-judge-mechanisms, design/generative-engine.md#idle-packages-and-holds
export const idleFindings = i => i.idle?.length ? [{ kind: "idle", ...i.where, phase: i.product.cfg.phase,
  packages: i.idle.map(p => ({ id: p.id, plan: p.plan, handoff: p.handoff, steps: idleSteps(p) })) }] : [];
// R-0008-judge, design/heartbeat-holds.md#data-flow
export const uncheckedFindings = i => i.unchecked?.length ? [{ kind: "unchecked-release", ...i.where, phase: i.product.cfg.phase,
  packages: i.unchecked.map(p => ({ id: p.id, plan: p.plan, handoff: p.handoff, ...p.unchecked })) }] : [];
const errorFindings = i => i.errors.map(detail => ({ kind: "error", ...i.where, detail }));

function decidedStall(i) {
  const { cfg, settings } = i.product, { stall } = i;
  return { kind: "stall", ...i.where, phase: cfg.phase, since: stall.last.time, source: stall.last.source, hours: round2(stall.elapsed),
    threshold: i.threshold, unsettled: stall.unsettled, alarm: stallKey(cfg.phase, stall.last.time), onStall: settings.onStall,
    action: stallAction(settings.onStall) };
}

function tickFindings(i, now) {
  if (i.problem) return [problemFinding(i)];
  const findings = [];
  if (i.stall?.stalled) {
    const d = decidedStall(i);
    const finding = { ...d, recorded: false, next: i.next };
    const alarm = { type: "stall", key: d.alarm, time: new Date(now).toISOString(), phase: d.phase, since: d.since, source: d.source,
      hours: d.hours, threshold: d.threshold, unsettled: d.unsettled, by: "tick", onStall: d.onStall, action: d.action };
    try {
      const written = recordAlarm(i.product.cfg.records, alarm);
      finding.recorded = written.recorded;
      if (written.recorded) finding.commit = written.commit;
    } catch (e) { finding.detail = `the alarm could not be recorded in ${ALARMS}: ${e.message}`; }
    findings.push(finding);
  }
  const hygiene = maybeRunTickDocAlign(i, now);
  if (hygiene?.docAlign?.enabled && hygiene.docAlign.overdue && !hygiene.docAlign.deferredByWindow) {
    findings.push({ kind: "doc-align", ...i.where, phase: i.product.cfg.phase,
      detail: `doc-align overdue (${hygiene.docAlign.completedProposals}/${hygiene.docAlign.threshold} completed proposals)` });
  }
  return [...findings, ...idleFindings(i), ...uncheckedFindings(i), ...errorFindings(i)];
}

export function discoveryFindings(registry, store, inspected) {
  const exclude = [store.path, ...inspected.map(i => i.product?.cfg?.workDir).filter(Boolean)];
  const { unregistered, problems } = discoverRecords(registry, { exclude });
  const findings = [];
  for (const found of unregistered) {
    findings.push({ kind: "unregistered", path: found.path, detail: "holds records.json, but products.json does not register it" });
    if (!found.loop) findings.push({ kind: "no loop", path: found.path, detail: "no loop.json, so neither next nor stall can see it" });
  }
  for (const problem of problems) findings.push({ kind: "error", path: problem.path, detail: problem.detail });
  return findings;
}

export function tick({ store, now = Date.now(), hours = null }) {
  const registry = loadRegistry(store);
  const inspected = registry.products.map(entry => inspectProduct(entry, { now, hours, store }));
  const findings = [...inspected.flatMap(i => tickFindings(i, now)), ...discoveryFindings(registry, store, inspected)];
  return { time: new Date(now).toISOString(), ownerStore: store.path, products: registry.products.length, findings };
}

export function liveStallFinding(i, now) {
  if (i.problem) return null;
  const { alarm } = i;
  if (alarm)
    return { kind: "stall", ...i.where, phase: alarm.phase, since: alarm.since, source: alarm.source, hours: round2((now - Date.parse(alarm.since)) / 3600_000),
      threshold: alarm.threshold, unsettled: alarm.unsettled ?? [], alarm: alarm.key, raised: alarm.time, onStall: alarm.onStall, action: alarm.action };
  if (!i.stall?.stalled) return null;
  return { ...decidedStall(i), raised: null,
    action: "no alarm recorded: no tick has run since this product went idle (is the heartbeat installed? self-loop.mjs heartbeat install)" };
}

export function findingLine(f) {
  const label = { stall: "STALL", "no loop": "NO LOOP", missing: "MISSING", error: "ERROR", unregistered: "UNREGISTERED", "doc-align": "DOC ALIGN" };
  const who = f.product ? `${f.product} (${f.records})` : f.path;
  if (f.kind === "unchecked-release")
    return `UNCHECKED RELEASE ${who}: phase ${f.phase}, ${f.packages.length} release(s) in words awaiting review (A3, screening): ${f.packages.map(p => `${p.id} (${p.plan}, ${p.handoff}) waits "${p.hold}" until "${p.release}": ${p.review}`).join("; ")}`;
  if (f.kind === "idle")
    return `IDLE ${who}: phase ${f.phase}, ${f.packages.length} package(s) ready by the plan with no start and no recorded hold (A3, screening): ${f.packages.map(p => `${p.id} (${p.plan}, ${p.handoff})`).join(", ")}; start ready packages or request reviewer-plan and independent admission for revised holds`;
  if (f.kind !== "stall") return `${label[f.kind]} ${who}: ${f.detail}`;
  const head = `STALL ${who}: phase ${f.phase}, no recorded activity since ${f.since} (${f.source}), ${f.hours}h ≥ ${f.threshold}h; unfinished ${f.unsettled.join(", ") || "no features"}`;
  if ("raised" in f) return head + (f.raised ? ` · alarm raised ${f.raised} by tick [${ALARMS}] · onStall ${f.onStall}: ${f.action}` : ` · ${f.action}`);
  return head + ` · alarm ${f.recorded ? "recorded" : f.detail ? "NOT recorded" : "already recorded"} in ${ALARMS} · onStall ${f.onStall}: ${f.action}`;
}

export const quietCount = (report) => report.products - new Set(report.findings.filter(f => f.product).map(f => f.product)).size;

export function tickText(report) {
  const lines = [`tick ${report.time} · owner store ${report.ownerStore} · ${report.products} registered product(s)`];
  for (const f of report.findings) {
    lines.push(findingLine(f));
    if (f.kind === "idle") for (const p of f.packages) lines.push(`  ${p.id} (${p.plan}):`, ...p.steps.map(step => `    ${step}`));
    if (f.kind !== "stall") continue;
    if (f.detail) lines.push(`  ${f.detail}`);
    if (f.next) lines.push(...f.next.split("\n").map(line => `  ${line}`));
  }
  lines.push(`${quietCount(report)} registered product(s) quiet`);
  return lines.join("\n");
}
