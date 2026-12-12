// F-0024, F-0025, P-0028, P-0029, D-0016, D-0060, R-0067-judge-frame-orca
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { appDirFromTranscriptPath, orcaSessionDirOf, readConversationSummaries } from "./antigravity.mjs";
import { ORCA_LIMITS, orcaCliVersion, orcaLaunchArgv, orcaQuery, orcaTarget, parseReply } from "./orca.mjs";
import { canonical } from "./path-canonical.mjs";

export const launchReceiptFile = snapshotPath => `${snapshotPath}.launch.json`;
export const launchClaimFile = snapshotPath => `${snapshotPath}.launch.lock`;
export const visibilityReceiptFile = snapshotPath => `${snapshotPath}.visibility.json`;
export const ORCA_SESSION_SLACK_MS = 60_000;

const sha256 = text => createHash("sha256").update(text).digest("hex");
export const scopeDigest = scope => sha256(JSON.stringify(scope ?? null));
const str = v => typeof v === "string" && v.trim() !== "";
const isoUtc = v => typeof v === "string" && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v;
const COMMON = ["version", "runner", "surface", "at", "orcaVersion", "cwd", "worktree", "provider"];
const SHAPE = {
  worker: [...COMMON, "dispatchId", "taskId", "runId", "mode", "terminal", "workspace"],
  chat: [...COMMON, "sessionId", "handle", "tabId", "worktreeId", "operationId", "messageId"],
};
const MODES = ["terminal", "chat"];

function launchShapeOk(launch) {
  const keys = SHAPE[launch?.surface];
  if (!keys || Object.keys(launch).length !== keys.length || !keys.every(k => Object.hasOwn(launch, k))) return false;
  if (launch.version !== 1 || launch.runner !== "orca" || !isoUtc(launch.at) || !isAbsolute(launch.cwd)) return false;
  const strings = keys.filter(k => !["version", "terminal"].includes(k));
  if (!strings.every(k => str(launch[k]))) return false;
  if (launch.surface === "chat") return true;
  if (!MODES.includes(launch.mode)) return false;
  return launch.mode === "terminal" ? str(launch.terminal) : launch.terminal === null || str(launch.terminal);
}

export function parseOrcaLaunchReceipt(surface, rawStdout, { orcaVersion, cwd, worktree, provider, at } = {}) {
  const fail = (code, reason, extra = {}) => ({ ok: false, code, reason, ...extra });
  if (!SHAPE[surface]) return fail("surface", `unknown Orca launch surface ${surface}`);
  const reply = parseReply(rawStdout);
  if (!reply) return fail("malformed", "Orca returned no JSON launch envelope");
  if (reply.ok !== true) return fail(reply.error?.code ?? "orca_error", reply.error?.message ?? "Orca refused the launch", { refused: true });
  const r = reply.result;
  if (!r || typeof r !== "object" || Array.isArray(r)) return fail("malformed", "the Orca launch envelope has no result object");
  if (str(r.agent) && r.agent !== provider) return fail("provider", `Orca started ${r.agent}, not the prepared provider ${provider}`);
  const common = { version: 1, runner: "orca", surface, at, orcaVersion, cwd, worktree, provider };
  const launch = surface === "worker"
    ? { ...common, dispatchId: r.dispatchId, taskId: r.taskId, runId: r.runId, mode: r.mode, terminal: str(r.terminal) ? r.terminal : null, workspace: r.workspace }
    : r.outcome?.kind !== "structured" || r.prompt?.outcome !== "journaled"
      ? null
      : { ...common, sessionId: r.outcome.sessionId, handle: r.outcome.handle, tabId: r.outcome.tabId, worktreeId: r.worktreeId,
        operationId: r.operationId, messageId: r.prompt.messageId };
  if (!launch) return fail("malformed", "the chat launch has no structured outcome with a journaled prompt");
  if (!launchShapeOk(launch)) return fail("malformed", `the Orca ${surface} launch reply lacks required fields`);
  return { ok: true, launch };
}

const receiptDigest = ({ snapshotSha256, scope, launch }) => sha256(JSON.stringify({ version: 1, snapshotSha256, scope, launch }));

export function readAttestedLaunch(snapshotPath, { expectedScopeDigest = null } = {}) {
  const file = launchReceiptFile(snapshotPath);
  if (!existsSync(file)) return { ok: false, code: "absent", reason: "the preparation has no attested Orca launch" };
  let saved, snapshot;
  try { saved = JSON.parse(readFileSync(file, "utf8")); } catch { return { ok: false, code: "corrupt", reason: `${file} is not JSON` }; }
  try { snapshot = readFileSync(snapshotPath, "utf8"); } catch { return { ok: false, code: "unprepared", reason: "the preparation snapshot is gone" }; }
  if (saved?.version !== 1 || saved.digest !== receiptDigest(saved)) return { ok: false, code: "tampered", reason: "the launch receipt digest does not match its contents" };
  if (saved.snapshotSha256 !== sha256(snapshot)) return { ok: false, code: "foreign", reason: "the launch receipt is bound to a different preparation" };
  if (expectedScopeDigest !== null && saved.scope !== expectedScopeDigest) return { ok: false, code: "scope", reason: "the launch receipt was made for another scope" };
  if (!launchShapeOk(saved.launch)) return { ok: false, code: "malformed", reason: "the attested launch has an invalid shape" };
  return { ok: true, launch: saved.launch, digest: saved.digest };
}

function writeAtomic(path, value) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  renameSync(tmp, path);
}

function readClaim(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch (e) { return e?.code === "ENOENT" ? null : { state: "unknown" }; }
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; } };

function heldClaim(claim, snapshotPath) {
  const recovery = `Orca may already run this call. Check \`orca orchestration worker-list --json\` or \`orca agent list --json\`; if it is not running, cancel and prepare the call again (claim ${launchClaimFile(snapshotPath)}).`;
  if (claim?.state === "launching" && Number.isInteger(claim.pid) && claim.pid !== process.pid && alive(claim.pid))
    return { ok: false, pending: true, code: "launch-in-progress", reason: "another launch of this preparation is running", recovery: "Wait for it to finish, then rerun the launch." };
  return { ok: false, pending: true, code: "launch-uncertain", reason: claim?.reason ?? "an earlier launch did not confirm its outcome", recovery };
}

const NO_START_HINTS = {
  selector_not_found: "Run the launch from your registered Orca workspace, or pass --worktree <selector> naming one.",
  orca_missing: "Install the Orca CLI or set ORCA_CLI_COMMAND to its executable.",
};

export function runOrcaLaunch({ prep, promptText, snapshotPath, cwd = process.cwd(), worktree = "current", execFile = execFileSync, env = process.env, now = () => new Date() } = {}) {
  const existing = readAttestedLaunch(snapshotPath);
  if (existing.ok) return { ok: true, launch: existing.launch, alreadyLaunched: true };
  if (existing.code !== "absent") return { ok: false, pending: false, code: existing.code, reason: existing.reason, recovery: "Cancel and prepare the call again." };
  let snapshot, plan;
  try { snapshot = readFileSync(snapshotPath, "utf8"); } catch { return { ok: false, pending: false, code: "unprepared", reason: "the preparation snapshot is missing", recovery: "Prepare the call again." }; }
  try { plan = orcaLaunchArgv(prep, { worktree, promptText, env }); } catch (e) { return { ok: false, pending: false, code: "invalid-preparation", reason: e.message, recovery: "Prepare the call again." }; }
  const claimPath = launchClaimFile(snapshotPath), held = readClaim(claimPath);
  if (held) return heldClaim(held, snapshotPath);
  const orcaVersion = orcaCliVersion({ execFile, env });
  if (!orcaVersion) return { ok: false, pending: false, code: "orca_missing", reason: "the Orca CLI version could not be read", recovery: NO_START_HINTS.orca_missing };
  try { writeFileSync(claimPath, JSON.stringify({ state: "launching", pid: process.pid, surface: plan.surface }) + "\n", { flag: "wx" }); }
  catch (e) { return e?.code === "EEXIST" ? heldClaim(readClaim(claimPath), snapshotPath) : { ok: false, pending: false, code: "claim", reason: e.message, recovery: "Check the preparation folder permissions." }; }
  const release = (code, reason) => { rmSync(claimPath, { force: true }); return { ok: false, pending: false, code, reason, recovery: NO_START_HINTS[code] ?? "Fix the reported problem and rerun the launch." }; };
  const retain = reason => { writeAtomic(claimPath, { state: "uncertain", pid: process.pid, surface: plan.surface, reason }); return heldClaim({ state: "uncertain", reason }, snapshotPath); };
  const runCwd = canonical(cwd), at = now().toISOString();
  let stdout;
  try {
    stdout = execFile(plan.argv[0], plan.argv.slice(1), { cwd: runCwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      timeout: ORCA_LIMITS.launchTimeoutMs, maxBuffer: ORCA_LIMITS.maxBuffer });
  } catch (e) {
    if (e?.code === "ENOENT" && !e.signal) return release("orca_missing", `cannot execute ${plan.argv[0]}`);
    const reply = parseReply(e?.stdout);
    if (reply?.ok === false && !e.signal && e.code !== "ETIMEDOUT") return release(reply.error?.code ?? "orca_error", reply.error?.message ?? "Orca refused the launch");
    return retain(`the launch ${e?.signal ? `was interrupted by ${e.signal}` : "ended without a confirmed reply"}`);
  }
  const parsed = parseOrcaLaunchReceipt(plan.surface, stdout, { orcaVersion, cwd: runCwd, worktree, provider: orcaTarget(prep).provider, at });
  if (!parsed.ok) return parsed.refused ? release(parsed.code, parsed.reason) : retain(`Orca replied without a valid receipt: ${parsed.reason}`);
  const scope = (() => { try { return scopeDigest(JSON.parse(snapshot).scope); } catch { return scopeDigest(null); } })();
  const body = { version: 1, snapshotSha256: sha256(snapshot), scope, launch: parsed.launch };
  writeAtomic(launchReceiptFile(snapshotPath), { ...body, digest: receiptDigest(body) });
  writeAtomic(claimPath, { state: "launched", pid: process.pid, surface: plan.surface });
  return { ok: true, launch: parsed.launch, alreadyLaunched: false };
}

const NATIVE_LOCATORS = ["nativeConversationId", "appDataDir", "transcriptPath"];
const CHAT_PLACE = ["workspace", "paneKey", "updatedAt", ...NATIVE_LOCATORS];
const sameWhenExposed = (value, expected) => value === undefined || value === null || value === expected;
const ORCA_HANDON_HOPS = 16;

function sessionRow(rows, launch) {
  const kind = launch.mode;
  const matches = (Array.isArray(rows) ? rows : []).filter(row => row && str(row.orcaSessionId) && (
    (str(row.dispatchId) && row.dispatchId === launch.dispatchId)
    || (str(row.terminal) && row.terminal === launch.terminal)
    || (row.title === `worker-${launch.taskId}` && row.agent === launch.provider && row.kind === kind && row.workspace === launch.workspace)));
  return matches.length === 1 ? matches[0] : null;
}

function followHandOn(first, launch, show) {
  let cur = first;
  for (const seen = new Set([first.dispatchId]); !str(cur.terminal) && str(cur.handedOnTo); ) {
    if (seen.has(cur.handedOnTo) || seen.size > ORCA_HANDON_HOPS) return { wrong: ["handedOnTo"] };
    seen.add(cur.handedOnTo);
    const q = show(cur.handedOnTo);
    if (!q.ok) return { query: q, dispatchId: cur.handedOnTo };
    const next = q.result ?? {};
    const wrong = [["dispatchId", next.dispatchId === cur.handedOnTo], ["followUpOf", next.followUpOf === cur.dispatchId],
      ["runId", sameWhenExposed(next.runId, launch.runId)], ["workspace", next.workspace === launch.workspace]].filter(([, ok]) => !ok).map(([k]) => k);
    if (wrong.length) return { wrong };
    cur = next;
  }
  return { cur };
}

function unresolved(query, code, recovery) {
  return { ok: false, pending: query.exec === true || query.code === "malformed", code: query.exec ? "visibility-unavailable" : code, reason: query.error, recovery };
}

export function verifyOrcaVisibility(launch, { execFile = execFileSync, env = process.env, cwd } = {}) {
  if (!launchShapeOk(launch)) return { ok: false, pending: false, contradicted: true, code: "launch-invalid", reason: "no valid Orca launch receipt", recovery: "Launch the prepared call with call.mjs launch." };
  const where = launch.cwd ?? cwd;
  const mismatch = fields => ({ ok: false, pending: false, contradicted: true, code: "visibility-mismatch", reason: `Orca reports different ${fields.join(", ")}`, recovery: "Cancel and prepare the call again." });
  if (launch.surface === "chat") {
    const recovery = `Run \`orca agent show orca_session_id:${launch.sessionId} --json\` from ${where}.`;
    const q = orcaQuery(["agent", "show", `orca_session_id:${launch.sessionId}`, "--json"], { execFile, env, cwd: where });
    if (!q.ok) return unresolved(q, "visibility-missing", recovery);
    const { places, ...top } = q.result ?? {};
    const place = Array.isArray(places) ? places.find(p => p?.orcaSessionId === launch.sessionId) ?? places[0] : null;
    const r = place && typeof place === "object" ? { ...top, ...place } : top;
    const wrong = [["orcaSessionId", launch.sessionId], ["agent", launch.provider], ["worktreeId", launch.worktreeId]].filter(([k, v]) => r[k] !== v).map(([k]) => k);
    if (wrong.length) return mismatch(wrong);
    const exposed = Object.fromEntries(CHAT_PLACE.map(k => [k, str(r[k]) ? r[k] : null]));
    return { ok: true, surface: "chat", state: r.state ?? null, orcaSessionId: r.orcaSessionId,
      evidence: { orcaSessionId: r.orcaSessionId, agent: r.agent, kind: r.kind ?? null, worktreeId: r.worktreeId, state: r.state ?? null, ...exposed } };
  }
  const recovery = dispatchId => `Run \`orca orchestration worker-show --dispatch ${dispatchId} --json\` from ${where}.`;
  const show = dispatchId => orcaQuery(["orchestration", "worker-show", "--dispatch", dispatchId, "--json"], { execFile, env, cwd: where });
  const q = show(launch.dispatchId);
  if (!q.ok) return unresolved(q, "visibility-missing", recovery(launch.dispatchId));
  const r = q.result ?? {};
  const wrong = [];
  if (r.dispatchId !== launch.dispatchId) wrong.push("dispatchId");
  for (const k of ["taskId", "runId", "workspace", "mode"]) if (!sameWhenExposed(r[k], launch[k])) wrong.push(k);
  const chain = launch.mode === "terminal" && !wrong.length ? followHandOn(r, launch, show) : { cur: r };
  if (chain.query) return unresolved(chain.query, "visibility-missing", recovery(chain.dispatchId));
  const cur = chain.cur;
  if (chain.wrong) wrong.push(...chain.wrong);
  else if (launch.mode === "terminal" && (cur.terminal !== launch.terminal || cur.workspace !== launch.workspace)) wrong.push("terminal");
  if (wrong.length) return mismatch([...new Set(wrong)]);
  const list = orcaQuery(["agent", "list", "--json"], { execFile, env, cwd: where });
  const row = list.ok ? sessionRow(listRows(list.result), launch) : null;
  if (launch.mode === "chat" && !row)
    return { ok: false, pending: true, code: "worker-chat-unresolved", reason: "the chat-mode worker has no uniquely corroborated Orca session yet", recovery: "Run `orca agent list --json` and retry the record." };
  return { ok: true, surface: "worker", state: r.state ?? null, orcaSessionId: row?.orcaSessionId ?? null,
    evidence: { dispatchId: r.dispatchId, taskId: r.taskId ?? null, runId: r.runId ?? null, mode: r.mode ?? null, terminal: cur.terminal ?? null,
      workspace: r.workspace ?? null, state: r.state ?? null, stage: r.stage ?? null, liveness: r.liveness ?? null, orcaSessionId: row?.orcaSessionId ?? null,
      ...(cur === r ? {} : { handedOnTo: cur.dispatchId }) } };
}

const listRows = result => (Array.isArray(result) ? result : Array.isArray(result?.agents) ? result.agents : []);

export function writeAttestedVisibility(snapshotPath, attested, seen, now = () => new Date()) {
  writeAtomic(visibilityReceiptFile(snapshotPath), { digest: attested.digest, at: now().toISOString(), surface: seen.surface,
    state: seen.state ?? null, orcaSessionId: seen.orcaSessionId ?? null, evidence: seen.evidence });
}

export function readAttestedVisibility(snapshotPath, expectedLaunchDigest) {
  let saved;
  try { saved = JSON.parse(readFileSync(visibilityReceiptFile(snapshotPath), "utf8")); } catch { return null; }
  if (!str(expectedLaunchDigest) || saved?.digest !== expectedLaunchDigest || !isoUtc(saved.at) || !SHAPE[saved.surface]) return null;
  if (!saved.evidence || typeof saved.evidence !== "object" || Array.isArray(saved.evidence)) return null;
  return { ok: true, persisted: true, at: saved.at, surface: saved.surface, state: saved.state ?? null, orcaSessionId: saved.orcaSessionId ?? null, evidence: saved.evidence };
}

export function settleOrcaVisibility(snapshotPath, attested, { execFile = execFileSync, env = process.env, now = () => new Date() } = {}) {
  const live = verifyOrcaVisibility(attested.launch, { execFile, env, cwd: attested.launch.cwd });
  if (live.ok) writeAttestedVisibility(snapshotPath, attested, live, now);
  if (live.ok || live.contradicted) return live;
  return readAttestedVisibility(snapshotPath, attested.digest) ?? live;
}

const samePath = (a, b) => str(a) && str(b) && canonical(a) === canonical(b);
const mtimeMs = file => { try { return statSync(file).mtimeMs; } catch { return NaN; } };

export function orcaRuntimeLocators(seen) {
  const ev = seen?.evidence ?? {}, of = k => (str(ev[k]) ? ev[k] : null);
  return { session: of("nativeConversationId"), appDataDir: of("appDataDir"), transcript: of("transcriptPath") };
}

export function orcaChatCorrelated(launch, seen, { session, file, events = [], bound = null, explicit = false }) {
  if (launch?.surface !== "chat" || !str(session) || orcaSessionDirOf(file) === null) return false;
  const ev = seen?.evidence ?? {}, appDir = appDirFromTranscriptPath(file);
  const located = { nativeConversationId: session === ev.nativeConversationId, appDataDir: samePath(ev.appDataDir, appDir), transcriptPath: samePath(ev.transcriptPath, file) };
  const exposed = NATIVE_LOCATORS.filter(k => str(ev[k]));
  if (exposed.some(k => !located[k])) return false;
  if (bound !== null && bound !== session) return false;
  if (!exposed.length && bound === null && explicit !== true) return false;
  const db = appDir ? readConversationSummaries(appDir) : null, row = db?.state === "ok" ? db.get(session).summary : null;
  const root = launch.worktreeId.split("::").slice(1).join("::");
  if (!root || !(row?.workspaces ?? []).some(w => samePath(w, root))) return false;
  const stamp = Date.parse(events.find(e => e?.event?.type === "USER_INPUT")?.event?.created_at ?? "");
  return (Number.isFinite(stamp) ? stamp : mtimeMs(file)) >= Date.parse(launch.at) - ORCA_SESSION_SLACK_MS;
}
