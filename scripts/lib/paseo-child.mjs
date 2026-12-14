// F-0008, F-0022, F-0024, P-0026, D-0060, D-0066, D-0068, design/mandatory-control-plane.md#5, R-0067-judge-frame-orca
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { antigravityAppDirs, antigravityRequest, antigravityStatus, appDirFromTranscriptPath, conversationIdFromPath, readConversationSummaries, resolveAuthoritativeTranscript } from "./antigravity.mjs";
import { isReadOnlyTreeStep } from "./cadence.mjs";
import { eventDirectory, inertMetadata, verifyEnvelopes } from "./codex-envelope.mjs";
import { git, gitOk } from "./git-plumbing.mjs";
import { HANDOFFS, recordOf, ROLES } from "./handoff.mjs";
import { orcaAgySessionDirs } from "./orca.mjs";
import { holdsPrompt, isPreparedRunner, paseoRequest, resolveAdapter, unwrapPaseoAgentMessage } from "./paseo.mjs";
import { canonical } from "./path-canonical.mjs";
import { boundSession, persistHistoricalIdentity, promptDigest, reclaimWorkspacePayloads } from "./work-hygiene.mjs";

export { promptDigest };

const EXIT = { failure: 1, records: 7, usage: 64 }, TRAJECTORY = "metrics/trajectory.jsonl";
const INJECTED = /^(?:<environment_context>|# AGENTS\.md instructions\b|<user_instructions>|<permissions instructions>)/;
const samePath = (a, b) => typeof a === "string" && typeof b === "string" && canonical(a) === canonical(b);
const stop = (code, message) => Object.assign(new Error(message), { code });
const digest = text => createHash("sha256").update(text).digest("hex");
const commonDir = repo => canonical(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"));
const hasReviewerWorkspace = ws => ["purpose", "records", "out"].every(d => existsSync(join(ws, d)));
const codexHome = () => process.env.CODEX_HOME || join(homedir(), ".codex");
const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const lines = text => text.split("\n").filter(Boolean).flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });
const textOf = c => typeof c === "string" ? c : Array.isArray(c) ? c.map(p => p?.text ?? "").join("\n") : "";
const codexMeta = rows => rows.find(r => r.type === "session_meta")?.payload ?? {};
const codexSession = rows => codexMeta(rows).id ?? codexMeta(rows).session_id ?? null;
const claudeSession = rows => rows.find(r => r.type === "user" && r.sessionId)?.sessionId ?? null;
const recent = (dir, since) => (existsSync(dir) ? readdirSync(dir).filter(n => n.endsWith(".jsonl")).map(n => join(dir, n)).filter(f => statSync(f).mtimeMs >= since) : []);
const providerNameOf = x => (x && typeof x === "object" ? x.provider : x);
const distinctModels = list => [...new Set(list.filter(m => typeof m === "string" && m.trim()).map(m => m.trim()))];
const readDirs = dir => { try { return readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()); } catch { return []; } };

export const preparationFile = (cfg, ws) => join(cfg.workDir, ".prepared", `${basename(ws)}.json`);
export const preparationLaunchFile = (cfg, ws) => `${preparationFile(cfg, ws)}.launch.json`;
export const preparationScope = cfg => [canonical(cfg.records), canonical(cfg.product), cfg.phase, ...cfg.sealed.map(canonical)];

function preparedPhase(ctx, ws) {
  if (ctx.phase) return ctx.phase;
  const prompt = join(ws, "prompt.md");
  return existsSync(prompt) ? /, phase (.+?)\. Your working folder is /m.exec(readFileSync(prompt, "utf8"))?.[1] ?? null : null;
}

function codexFirstPrompt(rows) {
  for (const r of rows) {
    const p = r.type === "event_msg" || r.type === "response_item" ? r.payload : null;
    if (p?.type === "user_message" && typeof p.message === "string") return p.message;
    if (p?.type === "message" && p.role === "user") { const text = textOf(p.content); if (!INJECTED.test(text)) return text; }
  }
  return "";
}

const claudePrompt = r => r.type === "user" && !r.toolUseResult && !r.isMeta && !r.isCompactSummary && !r.isSidechain && r.promptSource !== "system"
  && (typeof r.message?.content === "string" || (Array.isArray(r.message?.content) && r.message.content.some(p => p?.type === "text")));
export const claudeFirstPrompt = rows => textOf(rows.find(claudePrompt)?.message?.content);

const mtimeOf = path => { try { return statSync(path).mtimeMs; } catch { return -Infinity; } };
const SESSION_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function transcriptIn(appDir, conversation) {
  const logs = join(appDir, "brain", conversation, ".system_generated", "logs");
  const full = join(logs, "transcript_full.jsonl"), compact = join(logs, "transcript.jsonl");
  return existsSync(full) ? full : existsSync(compact) ? compact : null;
}

function antigravityRoots(extraAppDirs, dirCutoff) {
  const seen = new Set(), roots = [], bounded = dirCutoff !== null;
  const known = bounded ? [...antigravityAppDirs({ orcaSessions: false }), ...orcaAgySessionDirs({ home: process.env.HOME || homedir(), minMtimeMs: dirCutoff }).filter(d => mtimeOf(d) >= dirCutoff)] : antigravityAppDirs();
  for (const [dir, extra] of [...known.map(d => [d, false]), ...[extraAppDirs].flat().filter(d => typeof d === "string" && d).map(d => [resolve(d), true])]) {
    if (extra && bounded && mtimeOf(dir) < dirCutoff) continue;
    const key = canonical(dir);
    if (!seen.has(key)) { seen.add(key); roots.push(dir); }
  }
  return roots;
}

function antigravityCandidates(since, session, { extraAppDirs = [], minMtimeMs = null } = {}) {
  const dirCutoff = Number.isFinite(minMtimeMs) ? minMtimeMs : null, files = [];
  for (const appDir of antigravityRoots(extraAppDirs, session === null ? dirCutoff : null)) {
    if (session !== null) {
      const file = SESSION_SEGMENT.test(session) ? transcriptIn(appDir, session) : null;
      if (file) files.push(file);
      continue;
    }
    for (const d of readDirs(join(appDir, "brain"))) {
      if (dirCutoff !== null && mtimeOf(join(appDir, "brain", d.name)) < dirCutoff) continue;
      const file = transcriptIn(appDir, d.name);
      if (file && mtimeOf(file) >= since) files.push(file);
    }
  }
  return files;
}

function candidateFiles(runnerOrAgent, since, session = null, options = {}) {
  const kind = resolveAdapter(runnerOrAgent);
  since = !Number.isFinite(since) && Number.isFinite(options.minMtimeMs) ? options.minMtimeMs : since - 2_000;
  if (kind === "claude") return readDirs(join(claudeHome(), "projects")).flatMap(p => recent(join(claudeHome(), "projects", p.name), since));
  if (kind === "antigravity") return antigravityCandidates(since, session, options);
  if (kind !== "codex") return [];
  const files = recent(join(codexHome(), "archived_sessions"), since);
  for (let t = since - 86_400_000; t <= Date.now() + 86_400_000; t += 86_400_000) {
    const d = new Date(t);
    files.push(...recent(join(codexHome(), "sessions", String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")), since));
  }
  return files;
}

export function findTranscripts(runnerOrAgent, nonce, since, session = null, options = {}) {
  const provider = providerNameOf(runnerOrAgent), kind = resolveAdapter(runnerOrAgent);
  if (!kind || kind === "generic") return [];
  const first = kind === "antigravity" ? antigravityRequest
    : kind === "claude" ? rows => paseoRequest(claudeFirstPrompt(rows)) : rows => ({ firstPrompt: codexFirstPrompt(rows) });
  const identity = kind === "codex" ? codexSession : kind === "antigravity" ? ((_r, f) => conversationIdFromPath(f)) : claudeSession;
  return [...new Set(candidateFiles(kind, since, session || null, options ?? {}))].flatMap(file => {
    const rows = lines(readFileSync(file, "utf8")), nativeId = identity(rows, file);
    const request = first(rows);
    if (!session && kind !== "codex" && options?.expected !== undefined && !holdsPrompt(request, options.expected)) return [];
    return (!session || session === nativeId) && request.firstPrompt.includes(nonce) ? [{ runner: provider, adapter: kind, file, session: nativeId }] : [];
  });
}

// D-0060, D-0068, design/mandatory-control-plane.md#5
export function resolveChildSession(runnerOrAgent, nonce, since, explicitSession = null, explicitTranscript = null, options = {}) {
  const provider = providerNameOf(runnerOrAgent), kind = resolveAdapter(runnerOrAgent);
  if (explicitTranscript) return { runner: provider, adapter: kind, file: resolve(explicitTranscript), session: explicitSession || null };
  if (kind === "generic") throw stop(EXIT.failure, `provider ${provider} uses the generic adapter and does not auto-discover transcripts; pass --transcript <file> (and --session <id> if not recorded in the transcript)`);
  const matches = findTranscripts(runnerOrAgent, nonce, since, explicitSession || null, options);
  if (matches.length === 1) return matches[0];
  throw stop(EXIT.failure, matches.length
    ? `${matches.length} transcripts hold nonce ${nonce} (${matches.map(f => `${f.file} [${f.session}]`).join(", ")}); pass --session and, if needed, --transcript`
    : `no transcript holds nonce ${nonce} for the prepared ${provider} child; check the provider session ID`);
}

function claudeStatus(rows) {
  let complete = false;
  for (const r of rows) {
    if (r.type === "user" && r.promptSource !== "sdk" && /^\[Request interrupted by user(?: for tool use)?\]$/.test(textOf(r.message?.content))) return "failed";
    if (r.type === "result" && (r.is_error || r.subtype?.startsWith("error"))) return "failed";
    if (claudePrompt(r)) complete = false;
    if ((r.type === "result" && r.subtype === "success") || (r.type === "assistant" && r.message?.stop_reason === "end_turn")) complete = true;
  }
  return complete ? "complete" : "pending";
}

function codexStatus(rows) {
  let turn = null, complete = false;
  for (const { type, payload: p } of rows) {
    if (type !== "event_msg" || !p || (p.root_turn_id && p.turn_id && p.root_turn_id !== p.turn_id)) continue;
    if (p.type === "task_started") { turn = p.turn_id ?? null; complete = false; }
    if (turn && p.turn_id && turn !== p.turn_id) continue;
    if (["turn_aborted", "task_failed", "turn_failed"].includes(p.type)) return "failed";
    if (p.type === "task_complete") complete = true;
  }
  return complete ? "complete" : "pending";
}

// F-0027, D-0071
export const shellReviewer = (role, agent) => role === "reviewer" && agent?.confinement === "shell-read-audit"
  && (agent.runner === "codex" || isPreparedRunner(agent.runner) && resolveAdapter(agent) === "codex");

function codexTools(rows, strict) {
  const calls = new Map(), outputs = new Map(), completed = [], fileEvents = [], unknown = [], items = new Map();
  const execEv = ({ command, call, exit, cwd }) => ({ type: "item.completed", item: { type: "command_execution", command, ...(strict ? { cwd: eventDirectory(cwd) } : {}), id: call, exit_code: exit ?? null } });
  for (const r of rows) {
    const p = r.payload;
    if (strict && (["world_state", "token_usage_record"].includes(r.type) ||
        r.type === "response_item" && ["additional_tools", "compaction"].includes(p?.type))) {
      if (!inertMetadata(r)) unknown.push(p?.type ?? r.type);
      continue;
    }
    if (strict && r.type === "event_msg") {
      if (["item_started", "item_completed"].includes(p?.type)) {
        const kind = p.item?.type;
        const message = ["AgentMessage", "Reasoning", "UserMessage", "Plan", "ContextCompaction"].includes(kind);
        if (!["CommandExecution", "FileChange"].includes(kind) && !(message && inertMetadata(r))) unknown.push(kind ?? p.type);
      } else if (!inertMetadata(r) || /tool/i.test(p?.type)) unknown.push(p?.type);
    }
    if (strict && r.type === "response_item" && p && !["function_call", "custom_tool_call", "function_call_output", "custom_tool_call_output", "message", "reasoning"].includes(p.type)) unknown.push(p.type);
    if (strict && !["event_msg", "response_item", "session_meta", "turn_context", "compacted"].includes(r.type)) fileEvents.push(r);
    if (r.type === "event_msg" && p?.type === "item_completed" && p.item?.type === "FileChange") {
      fileEvents.push({ type: "item.completed", item: { ...p.item, type: "file_change", ...(strict ? { cwd: eventDirectory(p.item.cwd) } : {}) } });
      if (strict) items.set(r, fileEvents.at(-1).item);
    }
    if (r.type === "event_msg" && p?.type === "item_completed" && p.item?.type === "CommandExecution") {
      const a = p.item.command;
      let cmd = a;
      if (Array.isArray(a)) {
        if (!strict) cmd = a.length >= 3 && /^-l?c$/.test(a.at(-2)) ? a.at(-1) : a.join(" ");
        else if (!a.every(v => typeof v === "string")) cmd = null;
        else if (a.length === 3 && /^(?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh|dash)$/.test(a[0]) && /^-l?c$/.test(a[1])) cmd = a[2];
        else cmd = a.map(v => "'" + v.replaceAll("'", "'\\''") + "'").join(" ");
      }
      if (typeof cmd === "string" && cmd.trim()) {
        const event = execEv({ command: cmd, cwd: p.item.cwd, exit: p.item.exit_code, call: p.item.call_id ?? p.item.id });
        completed.push(event);
        if (strict) items.set(r, event.item);
      } else unknown.push(p.item.id);
    }
    if (r.type !== "response_item" || !p) continue;
    if (p.type === "function_call" || p.type === "custom_tool_call") (!p.call_id || calls.has(p.call_id)) ? unknown.push(p.call_id) : calls.set(p.call_id, p);
    if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
      const call = calls.get(p.call_id);
      if (!p.call_id || outputs.has(p.call_id) || strict && call && p.type !== call.type + "_output") unknown.push(p.call_id);
      else outputs.set(p.call_id, p.output);
    }
  }
  const events = [...completed, ...fileEvents], counted = new Set(completed.map(e => e.item.id));
  if (strict) unknown.push(...verifyEnvelopes(rows, items, calls, codexMeta(rows).cwd));
  for (const [id, call] of calls) {
    const shell = ["exec_command", "shell_command", "shell"].includes(call.name);
    const envelope = call.name === "exec" && call.type === "custom_tool_call" && typeof call.input === "string";
    if (strict && envelope) continue;
    let args;
    if (call.type === "function_call") try { args = JSON.parse(call.arguments); } catch {}
    if (strict && shell && (args?.cmd != null && args.command != null && args.cmd !== args.command ||
        args?.cwd != null && args.workdir != null && eventDirectory(args.cwd) !== eventDirectory(args.workdir))) unknown.push(call.name);
    if (counted.has(id) && (!strict || shell)) continue;
    if (!strict && outputs.has(id) && (call.name === "wait" || envelope)) continue;
    const command = args?.cmd ?? args?.command;
    if (shell && typeof command === "string" && command.trim()) {
      events.push(execEv({ command, cwd: args.workdir ?? args.cwd, call: id, exit: outputs.get(id)?.exit_code }));
      if (!outputs.has(id)) unknown.push(id);
    } else unknown.push(strict ? call.name ?? id : id);
  }
  for (const id of outputs.keys()) if (!calls.has(id) && !counted.has(id)) unknown.push(id);
  return events.concat(unknown.map(call_id => ({ type: "unparsed_tool_call", ...(strict ? { tool: call_id } : {}), call_id: call_id ?? null })));
}

function genericFirstPrompt(rows, text) {
  for (const r of rows) {
    const role = r?.role ?? r?.message?.role ?? r?.payload?.role, type = r?.type ?? r?.payload?.type;
    if (!["user"].includes(role) && !["user", "user_message", "USER_INPUT"].includes(type)) continue;
    const raw = textOf(r?.content ?? r?.message?.content ?? r?.text ?? r?.prompt ?? r?.payload?.message ?? r?.payload?.content);
    if (raw.trim()) return unwrapPaseoAgentMessage(raw)?.body ?? raw;
  }
  return text;
}

function genericStatus(rows, text) {
  if (!rows.length) return text.trim() ? "complete" : "pending";
  let complete = false, sawPending = false;
  for (const r of rows) {
    const type = r?.type ?? r?.payload?.type, status = r?.status ?? r?.payload?.status;
    if (r?.is_error === true || ["error", "turn_aborted", "task_failed", "turn_failed"].includes(type) || ["failed", "error", "aborted"].includes(status)) return "failed";
    if (["complete", "completed", "done", "DONE"].includes(status) || type === "result" || type === "task_complete") complete = true;
    else if (["pending", "running", "in_progress"].includes(status)) { sawPending = true; complete = false; }
  }
  return complete || !sawPending ? "complete" : "pending";
}

export function transcriptEvents(id, { runner, file, adapter = null, session: explicitSession = null, shellReadAudit = false, allowDelivery = true }) {
  const kind = adapter ? resolveAdapter({ adapter }) : resolveAdapter(runner);
  const actualFile = kind === "antigravity" ? resolveAuthoritativeTranscript(file) : file;
  const text = readFileSync(actualFile, "utf8"), rows = lines(text);
  const times = rows.map(r => Date.parse(r.timestamp ?? r.created_at ?? "")).filter(Number.isFinite);
  const seconds = times.length ? Math.round((Math.max(...times) - Math.min(...times)) / 100) / 10 : null;
  if (kind === "antigravity") {
    const session = conversationIdFromPath(actualFile), nonAuthoritative = basename(actualFile) !== "transcript_full.jsonl";
    const truncated = rows.length !== text.split("\n").filter(line => line.trim()).length || rows.some(r => Array.isArray(r.truncated_fields) && r.truncated_fields.length > 0);
    if (nonAuthoritative || truncated) return { nonAuthoritative, truncated, refusalReason: "Antigravity child record requires an untruncated transcript_full.jsonl",
      events: [], session, forked: false, status: "failed", firstPrompt: "", observedModel: null, observedModels: [], seconds, cwd: null, text };
    const appDir = appDirFromTranscriptPath(actualFile), db = appDir ? readConversationSummaries(appDir) : { state: "unavailable" };
    const summary = db.state === "ok" && session ? (db.rows.get(session) ?? null) : null, request = antigravityRequest(rows, { allowDelivery });
    const forked = Boolean(summary?.parent_conversation_id) || (summary?.nesting_depth ?? 0) > 0 || /^Context handoff \([a-z_]+\):/.test(request.firstPrompt.trimStart());
    const observedModels = distinctModels(rows.map(r => (r?.type === "PLANNER_RESPONSE" ? r.model : null)));
    return { events: rows.map(event => ({ id, event })), session, forked, status: antigravityStatus(rows, summary),
      ...request, observedModel: observedModels[0] ?? null, observedModels, seconds, cwd: summary?.workspaces?.[0] ?? null, text };
  }
  if (kind === "claude") {
    const session = claudeSession(rows), observedModels = distinctModels(rows.map(r => (r?.type === "assistant" ? r.message?.model : r?.type === "system" ? r.model : null)));
    return { events: rows.filter(r => r.type === "assistant" || r.type === "user").map(event => ({ id, event })), session,
      forked: rows.some(r => r.sessionId && r.sessionId !== session), status: claudeStatus(rows), ...paseoRequest(claudeFirstPrompt(rows), { allowDelivery }),
      observedModel: observedModels[0] ?? null, ...(observedModels.length ? { observedModels } : {}), seconds, cwd: rows.find(r => typeof r.cwd === "string")?.cwd ?? null, text };
  }
  if (kind === "codex") {
    const meta = codexMeta(rows), observedModels = distinctModels(rows.map(r => (r?.type === "turn_context" ? r.payload?.model : null)));
    const tools = codexTools(rows, shellReadAudit);
    if (shellReadAudit && rows.length !== text.split("\n").filter(Boolean).length) tools.push({ type: "unparsed_tool_call" });
    return { events: tools.map(event => ({ id, event })), session: codexSession(rows), forked: Boolean(meta.forked_from_id),
      status: codexStatus(rows), firstPrompt: codexFirstPrompt(rows), observedModel: observedModels[0] ?? null,
      ...(observedModels.length ? { observedModels } : {}), seconds, cwd: (shellReadAudit ? eventDirectory(meta.cwd) : meta.cwd) ?? null, text };
  }
  const genSession = rows.flatMap(r => [r?.sessionId, r?.session_id, r?.session, r?.conversationId, r?.threadId, r?.payload?.id, r?.payload?.session_id]).find(c => typeof c === "string" && c.trim())?.trim() ?? null;
  const session = genSession ?? (typeof explicitSession === "string" && explicitSession.trim() ? explicitSession.trim() : null);
  const observedModels = distinctModels(rows.flatMap(r => [r?.model, r?.message?.model, r?.payload?.model]));
  const cwdRow = rows.find(r => typeof r?.cwd === "string" || typeof r?.payload?.cwd === "string");
  return { events: [], session, forked: rows.some(r => Boolean(r?.forked_from_id || r?.payload?.forked_from_id || r?.parent_conversation_id)),
    status: genericStatus(rows, text), firstPrompt: genericFirstPrompt(rows, text), observedModel: observedModels[0] ?? null,
    ...(observedModels.length ? { observedModels } : {}), seconds, cwd: typeof cwdRow?.cwd === "string" ? cwdRow.cwd : (typeof cwdRow?.payload?.cwd === "string" ? cwdRow.payload.cwd : null), text };
}

const RUNNER_SURFACE = Object.freeze({ paseo: "a Paseo child agent", orca: "an Orca child agent" });

export function childPrompt({ id, nonce, wt, ws, text, runner = "paseo", role = null, shellReadAudit = false }) {
  if (!Object.hasOwn(RUNNER_SURFACE, runner)) throw stop(EXIT.usage, `no child prompt phrasing for runner ${JSON.stringify(runner)}`);
  const confined = role === null ? !wt : role === "reviewer", area = confined && wt ? `${ws} and the read-only product worktree ${wt}` : ws;
  const scope = runner === "orca"
    ? `- Confined reviewer mode: use file tools only inside ${area} (write only under ${ws}/out). The only shell command you may run is one Orca coordination command from the preamble above (orca orchestration send --type worker_done or --type escalation, ask, reply, task-update, check), alone, with no chaining, redirection or command substitution. Any other shell, web, delegation or MCP tool call, or any path outside ${area}, fails the access audit.`
    : `- Confined reviewer mode: use file tools only (no shell, web, delegation, or MCP tools) and stay strictly inside ${area} (write only under ${ws}/out). Any disallowed tool call or path outside ${area} fails the access audit.`;
  return [`self-loop call ${id} · nonce ${nonce}`, "",
    `You run as ${RUNNER_SURFACE[runner]} whose session starts in another directory. Work only in the folders below, by absolute path.`,
    `- Your working folder: ${ws} (brief-shared.md, brief.md, task.md, records/${confined ? ", purpose/" : ""}; write under ${ws}/out).`,
    shellReadAudit ? null : confined ? scope : `- The product worktree: ${wt}. Run every shell command as \`cd ${wt} && ...\`.`,
    "- Do not commit, push, stash or switch branches: when you finish, the lead records your work from this folder and your transcript.", "", text].filter(l => l !== null).join("\n");
}

// F-0024, D-0060, R-0067-judge-frame-orca
const CHILD_HEADER = /^self-loop call (R-\d{4}-[a-z]+(?:-[a-z]+)*) · nonce ([0-9a-f]{16})(?:\n|$)/m;
const normalizePrompt = text => String(text ?? "").replace(/\r\n/g, "\n").trimEnd();
const readText = file => { try { return readFileSync(file, "utf8"); } catch { return null; } };
const readJson = file => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
const HISTORY = ".history.json", historyIndexes = new Map();

function historyIndex(workDir) {
  const dir = join(workDir, ".prepared"), mtime = mtimeOf(dir), hit = historyIndexes.get(dir);
  if (hit?.mtime === mtime) return hit.index;
  const index = new Map();
  for (const name of (() => { try { return readdirSync(dir).filter(n => n.endsWith(HISTORY)); } catch { return []; } })()) {
    const held = readJson(join(dir, name)), key = `${held?.id}\0${held?.nonce}`;
    if (held?.settled === true) index.set(key, [...(index.get(key) ?? []), [name.slice(0, -HISTORY.length), held]]);
  }
  historyIndexes.set(dir, { mtime, index });
  return index;
}

function preparedCalls(workDirs, id, nonce, includeInactive) {
  const seen = new Map();
  const add = (workDir, name, ctx) => {
    const ws = join(workDir, name);
    if (!ctx || ctx.id !== id || ctx.nonce !== nonce || !(samePath(ctx.ws, ws) || (typeof ctx.ws === "string" && basename(ctx.ws) === name))) return;
    const key = canonical(ws);
    if (!seen.has(key)) seen.set(key, { ws, ctx, snapshot: readJson(join(workDir, ".prepared", `${name}.json`)) });
  };
  for (const workDir of [workDirs].flat().filter(d => typeof d === "string" && d)) {
    for (const entry of readDirs(workDir)) add(workDir, entry.name, readJson(join(workDir, entry.name, "call.json")));
    if (includeInactive) for (const [name, held] of historyIndex(workDir).get(`${id}\0${nonce}`) ?? [])
      if (!existsSync(join(workDir, name, "call.json"))) add(workDir, name, held);
  }
  return [...seen.values()];
}

function paseoAdapter(agent) {
  const adapter = agent?.runner === "paseo" && resolveAdapter(agent);
  return ["antigravity", "claude"].includes(adapter) ? adapter : null;
}

function provenBody(call, slice, includeInactive, exact) {
  const live = call.ctx.recorded !== true && call.ctx.cancelled !== true && call.ctx.settled !== true;
  if (!live && !includeInactive) return { ok: false, reason: "inactive-call" };
  if (exact && live && !samePath(call.ctx.ws, call.ws)) return { ok: false, reason: "workspace-mismatch" };
  const raw = readText(join(call.ws, "child-prompt.md"));
  if (raw !== null) {
    if (call.snapshot?.prompt && call.snapshot.prompt !== digest(raw)) return { ok: false, reason: "prompt-not-attested" };
    const matches = exact ? raw === slice : normalizePrompt(raw) === normalizePrompt(slice);
    return matches ? { ok: true, live } : { ok: false, reason: "body-mismatch" };
  }
  if (live) return { ok: false, reason: "prompt-missing" };
  if (exact) return digest(slice) === (call.snapshot?.prompt ?? call.ctx.promptSha256) ? { ok: true, live } : { ok: false, reason: "body-mismatch" };
  const held = [call.ctx.promptSha256, call.snapshot?.prompt].filter(d => typeof d === "string" && /^[0-9a-f]{64}$/.test(d));
  if (!held.length) return { ok: false, reason: "prompt-unverifiable" };
  const lf = String(slice).replace(/\r\n/g, "\n"), offered = new Set([promptDigest(slice), digest(lf), digest(`${lf.trimEnd()}\n`)]);
  return held.some(d => offered.has(d)) ? { ok: true, live: false } : { ok: false, reason: "body-mismatch" };
}

const ORCA_CLAUDE_PASTE = /^Please carry out this task from my Orca coordinator by following the brief I pasted below\.[ \t]*\n\n<pasted_content id="([^"\s]+)">\n([\s\S]*?)\n<\/pasted_content(?: id="\1")?>[ \t]*\n?$/;
const unwrapOrcaPaste = text => ORCA_CLAUDE_PASTE.exec(text.replace(/\r\n/g, "\n"))?.[2] ?? text;

export function childIdentity(firstUserText, workDirs, { includeInactive = false, session = null, delivery = false, harness = null } = {}) {
  const text = delivery ? firstUserText : unwrapOrcaPaste(String(firstUserText ?? "")), header = CHILD_HEADER.exec(text);
  const miss = reason => ({ matched: false, active: false, reason });
  if (!header) return miss("no-line-initial-header");
  const [, id, nonce] = header, slice = text.slice(header.index), calls = preparedCalls(workDirs, id, nonce, includeInactive);
  if (!calls.length) return miss("unknown-call");
  if (calls.length > 1) return miss("ambiguous-call");
  const [call] = calls;
  const adapter = paseoAdapter(call.ctx.agent), exact = delivery || !!adapter;
  if (delivery && !call.ctx.settled && (!adapter || adapter !== harness)) return miss("wrong-runner");
  if (delivery && header.index) return miss("body-mismatch");
  const proof = provenBody(call, slice, includeInactive, exact);
  if (!proof.ok) return miss(proof.reason);
  const known = proof.live && !exact ? null : boundSession(call.ws, call.ctx);
  if (known && !(typeof session === "string" && session === known)) return miss("historical-session-mismatch");
  return { matched: true, active: proof.live, reason: null, id, nonce, ws: call.ws, wt: call.ctx.wt ?? null, role: call.ctx.role ?? null, runner: call.ctx.agent?.runner ?? null,
    step: call.ctx.step ?? null, round: call.ctx.round ?? null, prefix: text.slice(0, header.index) };
}

export function settlePreparedManifest(ws, fields) {
  const manifest = join(ws, "call.json"), saved = JSON.parse(readFileSync(manifest, "utf8")), prompt = readText(join(ws, "child-prompt.md"));
  const hash = paseoAdapter(saved.agent) ? digest : promptDigest;
  const merged = { ...saved, ...(prompt !== null && !saved.promptSha256 ? { promptSha256: hash(prompt) } : {}), ...fields };
  const settled = merged.recorded === true || merged.cancelled === true, session = settled ? boundSession(ws, merged) : null;
  const updated = { ...merged, ...(settled ? { session } : {}) };
  writeFileSync(manifest, `${JSON.stringify(updated, null, 1)}\n`);
  if (settled) persistHistoricalIdentity(ws, updated);
  return updated;
}

// D-0060, design/mandatory-control-plane.md#5
export function isStalePreparation(prep, currentMaxRound = null) {
  if (!prep || typeof prep !== "object" || prep.cancelled === true || prep.recorded === true) return true;
  if (Number.isSafeInteger(currentMaxRound) && Number.isSafeInteger(prep.round) && prep.round < currentMaxRound) {
    if (Number.isInteger(prep.pid) && prep.pid > 0) try { process.kill(prep.pid, 0); return false; } catch (e) { if (e.code === "EPERM") return false; }
    return true;
  }
  return false;
}

function readRecordsMeta(cfg, needMaxRound = true) {
  const handoffRows = [];
  let max = 0;
  if (!cfg?.records || !existsSync(cfg.records)) return { maxRound: null, handoffRows };
  const readHeadRows = path => gitOk(cfg.records, "cat-file", "-e", `HEAD:${path}`)
    ? git(cfg.records, "show", `HEAD:${path}`).split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
  const bump = row => { if (needMaxRound && (!cfg.phase || row.phase === cfg.phase) && Number.isSafeInteger(row.round) && row.round > max) max = row.round; };
  try { for (const row of readHeadRows(HANDOFFS)) { if (typeof row?.id === "string") handoffRows.push({ id: row.id, phase: row.phase ?? null }); bump(row); } } catch {}
  if (needMaxRound) try { for (const row of readHeadRows(TRAJECTORY)) bump(row); } catch {}
  return { maxRound: max > 0 ? max : null, handoffRows };
}

export function readPreparation(cfg, ws) {
  const manifest = join(ws, "call.json");
  if (!existsSync(manifest)) throw stop(EXIT.usage, `${ws} holds no call.json: it was not prepared with --prepare`);
  const bytes = readFileSync(manifest, "utf8"), ctx = JSON.parse(bytes);
  if (ctx.cancelled === true) throw stop(EXIT.records, `${ws} was cancelled (${ctx.cancelReason ?? "no reason"}); prepare a new call`);
  const expected = readFileSync(join(ws, "child-prompt.md"), "utf8"), task = readFileSync(join(ws, "task.md"), "utf8"), snapshot = preparationFile(cfg, ws);
  if (existsSync(snapshot)) {
    const saved = JSON.parse(readFileSync(snapshot, "utf8"));
    if (saved.manifest !== digest(bytes) || saved.task !== digest(task) || saved.prompt !== digest(expected) || JSON.stringify(saved.scope) !== JSON.stringify(preparationScope(cfg)))
      throw stop(EXIT.records, "the repositories, phase, or prepared files differ from the lead's preparation snapshot");
  } else if (ctx.version !== 1 || preparedPhase(ctx, ws) !== cfg.phase || task !== ctx.task || !gitOk(cfg.records, "cat-file", "-e", `${ctx.view}^{commit}`)) {
    throw stop(EXIT.records, "the call has no matching preparation snapshot");
  }
  if (!samePath(ctx.ws, ws)) throw stop(EXIT.records, "the prepared workspace or worktree does not match call.json");
  const isRev = ctx.role === "reviewer", treeReviewer = isRev && isReadOnlyTreeStep(ctx.step ?? "");
  if (isRev && resolveAdapter(ctx.agent) === "codex" && !shellReviewer(ctx.role, ctx.agent)) throw stop(EXIT.records, `the frame reviewer cannot run on ${ctx.agent?.runner ?? "paseo"}:codex`);
  if (isRev && !treeReviewer) {
    if (ctx.wt !== null) throw stop(EXIT.records, "the prepared workspace or worktree does not match call.json");
    if (!hasReviewerWorkspace(ws)) throw stop(EXIT.failure, `the prepared workspace ${ws} is gone; prepare the call again`);
  } else {
    if (!samePath(ctx.wt, join(ws, "wt"))) throw stop(EXIT.records, "the prepared workspace or worktree does not match call.json");
    if (!existsSync(ctx.wt) || (treeReviewer && !hasReviewerWorkspace(ws)))
      throw stop(EXIT.failure, `the ${treeReviewer ? `prepared workspace ${ws}` : `worktree ${ctx.wt}`} is gone; prepare the call again`);
    if (commonDir(ctx.wt) !== commonDir(cfg.product)) throw stop(EXIT.records, "the prepared worktree belongs to a different product repository");
  }
  ctx.phase = preparedPhase(ctx, ws);
  return { ctx, expected, binding: snapshot + ".session" };
}

export function preparedIn(cfg, { currentMaxRound = null, includeStale = false } = {}) {
  if (!existsSync(cfg.workDir)) return [];
  const meta = readRecordsMeta(cfg, currentMaxRound === null), maxRound = currentMaxRound ?? meta.maxRound, found = [];
  for (const entry of readDirs(cfg.workDir)) {
    const ws = join(cfg.workDir, entry.name), file = join(ws, "call.json");
    if (!existsSync(file)) continue;
    let ctx;
    try { ctx = JSON.parse(readFileSync(file, "utf8")); } catch { throw new Error(`${file} is not a supported prepared call`); }
    if (!ctx || typeof ctx !== "object" || ![1, 2].includes(ctx.version) || !ctx.nonce || !ROLES.includes(ctx.role)
        || !Number.isInteger(ctx.round) || !/^[a-z]+(-[a-z]+)*$/.test(ctx.step) || ctx.record !== recordOf(ctx.round, ctx.step))
      throw new Error(`${file} is not a supported prepared call`);
    const phase = preparedPhase(ctx, ws), phaseMax = !cfg.phase || !phase || phase === cfg.phase ? maxRound : null;
    const isRecorded = Boolean(ctx.id && meta.handoffRows.some(r => r.id === ctx.id && (!phase || !r.phase || r.phase === phase)));
    if (!includeStale && (ctx.recorded === true || ctx.cancelled === true || isRecorded || isStalePreparation(ctx, phaseMax))) continue;
    if (!samePath(ctx.ws, ws) && !(typeof ctx.ws === "string" && isAbsolute(ctx.ws) && basename(ctx.ws) === basename(ws)))
      throw new Error(`${file} is not a supported prepared call`);
    const wtOk = samePath(ctx.wt, join(ws, "wt")) && existsSync(join(ws, "wt"));
    const liveWorkspace = ctx.role === "reviewer"
      ? (isReadOnlyTreeStep(ctx.step) ? wtOk && hasReviewerWorkspace(ws) : ctx.wt === null && hasReviewerWorkspace(ws)) : wtOk;
    found.push({ ...ctx, phase, ws, liveWorkspace });
  }
  return found.sort((a, b) => a.round - b.round || a.step.localeCompare(b.step) || a.ws.localeCompare(b.ws));
}

export function cancelPreparedCall({ ws, product, reason, now = () => new Date() }) {
  const wsDir = resolve(ws), manifest = join(wsDir, "call.json");
  if (!existsSync(manifest)) throw stop(EXIT.usage, `${wsDir} holds no call.json: it was not prepared with --prepare`);
  if (typeof reason !== "string" || !reason.trim()) throw stop(EXIT.usage, "--reason must be a non-empty string");
  const ctx = JSON.parse(readFileSync(manifest, "utf8"));
  if (!samePath(ctx.ws, wsDir) || !ctx.id || !ctx.nonce) throw stop(EXIT.records, `${manifest} does not match workspace ${wsDir}`);
  if (ctx.wt && existsSync(ctx.wt)) {
    spawnSync("git", ["-C", product, "worktree", "remove", "--force", ctx.wt], { stdio: "ignore" });
    if (existsSync(ctx.wt)) { rmSync(ctx.wt, { recursive: true, force: true }); spawnSync("git", ["-C", product, "worktree", "prune"], { stdio: "ignore" }); }
  }
  const updated = settlePreparedManifest(wsDir, { cancelled: true, cancelledAt: now().toISOString(), cancelReason: reason.trim() });
  reclaimWorkspacePayloads(wsDir);
  return { id: ctx.id, ws: wsDir, cancelled: true, cancelReason: updated.cancelReason };
}
