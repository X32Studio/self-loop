// F-0003, F-0009, F-0015, P-0014, P-0015, I-0001, D-0016, D-0052, D-0060, R-0033-judge-hooks, R-0055-judge-frame-hygiene
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { load, Stop } from "../call.mjs";
import { UsageError } from "./args.mjs";
import { command } from "./commands.mjs";
import { git } from "./git-plumbing.mjs";
import { checkAntigravityHooks } from "./hooks.mjs";
import { liveEvidenceStats } from "./records-prune.mjs";
import { loadRegistry, LocalLoopError, LOOP, resolveConfig } from "./registry.mjs";
import { MAX_LIVE_EVIDENCE_BYTES, MAX_LIVE_EVIDENCE_FILES, MAX_STALE_WORKSPACES } from "./thresholds.mjs";
import { discoveryFindings, findingLine, idleFindings, uncheckedFindings, inspectProduct, liveStallFinding, quietCount } from "./tick.mjs";
import { cleanWorkDir } from "./work-hygiene.mjs";
import { nextLines, queryClock, recordsOf } from "../loop.mjs";

function probeHygieneReadOnly(cfg, state) {
  const findings = [];
  if (!existsSync(join(cfg.records, ".githooks", "pre-commit"))) {
    findings.push(`records pre-commit hook missing: run node scripts/self-loop.mjs hooks install --records ${cfg.records}`);
  } else {
    let hooksPath = "";
    try { hooksPath = git(cfg.records, "config", "--local", "--get", "core.hooksPath"); } catch {}
    if (!hooksPath) findings.push(`records core.hooksPath is unset: run node scripts/self-loop.mjs hooks install --records ${cfg.records}`);
  }
  try {
    const ev = liveEvidenceStats({ repo: cfg.records, head: state?.revision ?? "HEAD", files: state?.files ?? [], read: state?.read });
    const maxRound = Math.max(0, ...(state?.handoffs ?? []).map(h => Number.isInteger(h.round) ? h.round : 0));
    const work = cleanWorkDir(cfg.workDir, { maxRound, recordedIds: new Set((state?.handoffs ?? []).map(h => h.id)), apply: false });
    const over = [];
    if (ev.fileCount > MAX_LIVE_EVIDENCE_FILES) over.push(`${ev.fileCount} live evidence files`);
    if (ev.totalBytes > MAX_LIVE_EVIDENCE_BYTES) over.push(`${Math.round(ev.totalBytes / 1048576)} MiB live evidence`);
    if (ev.oversizedAudits.length) over.push(`${ev.oversizedAudits.length} oversized audit(s)`);
    if (work.candidates.length > MAX_STALE_WORKSPACES) over.push(`${work.candidates.length} stale workspace(s)`);
    if (over.length) findings.push(`operational hygiene (${over.join(", ")}): run node scripts/self-loop.mjs clean --config ${cfg.configFile ?? join(cfg.records, LOOP)} --apply`);
  } catch {}
  return findings;
}

function watchFindings(i, now) {
  if (i.problem) return [{ kind: i.problem.kind, ...i.where, detail: i.problem.detail }];
  const stall = liveStallFinding(i, now);
  return [...(stall ? [{ ...stall, loop: join(i.product.records, LOOP) }] : []), ...[...idleFindings(i), ...uncheckedFindings(i)].map(f => ({ ...f, loop: join(i.product.records, LOOP) })),
    ...i.errors.map(detail => ({ kind: "error", ...i.where, detail }))];
}

function sessionOf({ config, env, cwd, store, inspected, clock, sessionRoute = null, full = false }) {
  if (sessionRoute?.problem) return { product: null, problem: sessionRoute.problem };
  let resolved;
  if (sessionRoute?.product) {
    const p = sessionRoute.product;
    resolved = { config: join(p.records, LOOP), product: { name: p.name, records: p.records, cfg: null }, source: "registry" };
  } else {
    try { resolved = resolveConfig({ config, env, cwd, store: () => store }); }
    catch (e) {
      if (e instanceof LocalLoopError) throw e;
      if (e instanceof UsageError) return { product: null, problem: e.message };
      throw e;
    }
  }
  const seen = resolved.product && inspected.find(i => i.product?.name === resolved.product.name && i.state);
  let cfg = seen?.product.cfg, state = seen?.state;
  if (!cfg) {
    try {
      const loaded = resolved.product?.cfg ?? load(resolved.config);
      cfg = resolved.product ? { ...loaded, records: resolved.product.records } : loaded;
    }
    catch (e) {
      if (e instanceof Stop || e.code === "ENOENT" || e instanceof SyntaxError) throw new UsageError(`${resolved.config}: ${e.message}`);
      throw e;
    }
  }
  const session = { product: resolved.product?.name ?? null, records: cfg.records, config: resolved.config, source: resolved.source, next: null, error: null };
  let loadedState = state ?? null;
  try {
    loadedState ??= recordsOf(cfg);
    session.next = nextLines(cfg, resolved.config, loadedState, { store, ...clock, full });
  }
  catch (e) { session.error = `next failed: ${e.message}`; }
  const hygieneFindings = probeHygieneReadOnly(cfg, loadedState);
  session.hygiene = { healthy: hygieneFindings.length === 0, findings: hygieneFindings };
  const probe = checkAntigravityHooks({ cfg, env, cwd });
  if (probe.detected) {
    session.hooks = { harness: probe.harness, scope: probe.scope, healthy: probe.healthy, ok: probe.ok, findings: probe.findings };
  }
  return session;
}

export function startReport({ store, config, env = process.env, cwd = process.cwd(), now, clockMode, hours = null, skill, sessionRoute = null, full = false }) {
  const clock = queryClock({ now, clockMode });
  now = clock.now;
  let registry = null, registryProblem = null;
  try { registry = loadRegistry(store); }
  catch (e) {
    if (!(e instanceof UsageError)) throw e;
    registryProblem = e.message;
  }
  const inspected = registry ? registry.products.map(entry => inspectProduct(entry, { now, hours, next: false, store })) : [];
  const findings = [...inspected.flatMap(i => watchFindings(i, now)), ...(registry ? discoveryFindings(registry, store, inspected) : [])];
  const version = skill && existsSync(join(skill, "VERSION")) ? readFileSync(join(skill, "VERSION"), "utf8").trim() : null;
  const session = sessionOf({ config, env, cwd, store, inspected, clock, sessionRoute, full });
  const hooks = session.hooks
    ? { healthy: session.hooks.healthy, findings: session.hooks.findings }
    : (() => {
      const probe = checkAntigravityHooks({ env, cwd });
      return { healthy: probe.healthy, findings: probe.findings };
    })();
  return { time: new Date(now).toISOString(), clock: { now: new Date(now).toISOString(), mode: clock.clockMode, source: clock.clockMode === "simulation" ? "injected" : "system-utc" }, release: { version, path: skill ?? null }, ownerStore: store.path, registry: registryProblem,
    products: registry?.products.length ?? 0, findings, hooks, session };
}

export function startText(report, { selfLoop = "self-loop.mjs", full = false } = {}) {
  const { release } = report;
  const lines = [`self-loop start ${report.time} · ${report.clock?.mode === "simulation" ? "read-only simulation" : "live clock"} · release ${release.version ?? "unknown"} (${release.path ?? "?"}) · owner store ${report.ownerStore} · ${report.products} registered product(s)`];
  if (report.registry) lines.push(`registry: ${report.registry}; no other product is watched from here`);
  else {
    lines.push("", "Every registered product, from its committed records (start records nothing):");
    const shown = full ? report.findings : report.findings.slice(0, 5);
    for (const f of shown) {
      lines.push(findingLine(f));
      if (f.kind === "stall" || f.kind === "idle" || f.kind === "unchecked-release") lines.push("  next: " + command("node", selfLoop, "next", "--config", f.loop));
    }
    if (report.findings.length > shown.length) lines.push(`  (+${report.findings.length - shown.length} more finding(s); run self-loop.mjs start --full)`);
    lines.push(`${quietCount(report)} registered product(s) quiet`);
  }
  const { session } = report;
  lines.push("");
  if (session.problem) {
    lines.push(`This session: ${session.problem}`);
    if (report.hooks && !report.hooks.healthy && report.hooks.findings.length) {
      lines.push(`hooks (antigravity): ${report.hooks.findings.join("; ")}`);
    }
  } else {
    lines.push(`This session: ${session.product ?? "configured product"} · ${session.records} · ${session.config} (${session.source})`);
    if (session.hooks && !session.hooks.healthy && session.hooks.findings.length) {
      lines.push(`hooks (${session.hooks.harness}): ${session.hooks.findings.join("; ")}`);
    }
    if (!session.next && session.hygiene && !session.hygiene.healthy && session.hygiene.findings.length) {
      lines.push(`hygiene: ${session.hygiene.findings.join("; ")}`);
    }
    lines.push(session.next ?? session.error);
  }
  return lines.join("\n");
}
