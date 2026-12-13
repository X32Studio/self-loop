#!/usr/bin/env node
// F-0004, F-0008, F-0009, F-0019, F-0020, F-0024, F-0025, P-0021, P-0024, D-0052, D-0060, R-0032-reviewer-architecture, R-0067-judge-frame-orca, design/mandatory-control-plane.md#2, design/orca-guards.md#2
import "./lib/unbind-git.mjs";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "./lib/args.mjs";
import {
  ANTIGRAVITY_DELEGATION_TOOLS, ANTIGRAVITY_FILE_TOOL_MAP, ANTIGRAVITY_SHELL_TOOLS, ANTIGRAVITY_WRITE_TOOLS,
  decodeToolCallArgs, extractHookDirs, extractStructuredToolPaths, isAntigravityHook, PRE_TOOL_USE_PASSTHROUGH,
} from "./lib/antigravity.mjs";
import { antigravitySessionState } from "./lib/antigravity-words.mjs";
import { activeForceLease, appendForceAudit, isForceLeaseTarget, shellTouchesForceLease } from "./lib/force-lease.mjs";
import { commandIndex, hasGitPush, isPureOrcaCompleteCommand, orcaShellScreen, shellCommandSegments } from "./lib/git-push-command.mjs";
import { claudeSessionState } from "./lib/owner-words.mjs";
import { canonical, commonGitDir } from "./lib/path-canonical.mjs";
import { DEFAULT_HOOK_ALLOW, LOOP, loadHookStore, matchHookProduct, real } from "./lib/registry.mjs";

const WRITE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", ...ANTIGRAVITY_WRITE_TOOLS]);
const SHELL_TOOLS = new Set(["Bash", ...ANTIGRAVITY_SHELL_TOOLS]);
const READ_CANONICAL = ["Read", "Glob", "Grep"];
const READ_TOOLS = new Set([...READ_CANONICAL, ...Object.keys(ANTIGRAVITY_FILE_TOOL_MAP).filter(name => READ_CANONICAL.includes(ANTIGRAVITY_FILE_TOOL_MAP[name].canonical))]);
const GLOB_META_RE = /[*?[\]{}]/, GLOB_BRACE_CAP = 256, GLOB_PATTERN_MAX = 4096;
export const DELEGATION_TOOLS = new Set(["Agent", "spawn_agent", ...ANTIGRAVITY_DELEGATION_TOOLS]);
const CHILD_WT_ROLES = new Set(["critic", "actor"]);
const DELEGATION_PROMPT_KEYS = Object.freeze(["task", "prompt", "Prompt", "message", "brief", "Script", "initialPrompt"]);
const LEAD_PATCH_CMD_RE = /(?:^|[\s;|&])(?:[^\s;|&]*\/)?node\s+(?:[^\s;|&]*\/)?(?:self-loop\.mjs\s+patch|lead-patch\.mjs)(?=$|[\s;|&])/;
const NONCE_RE = /^[0-9a-f]{16}$/;
const NONCE_TOKEN_RE = /\b[0-9a-f]{16}\b/g;
const GIT_TIMEOUT_MS = 2_000;
const CALL_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "call.mjs");
const shellWord = s => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);
const isPlainObject = v => v !== null && typeof v === "object" && !Array.isArray(v);

export function normalizeHookInput(input, formatFlag = null) {
  if (isAntigravityHook(input, formatFlag)) {
    const hasToolCall = isPlainObject(input) && Object.hasOwn(input, "toolCall");
    const decoded = hasToolCall ? decodeToolCallArgs(input.toolCall) : { ok: true, present: false, args: {}, error: null };
    const dirs = extractHookDirs(input);
    return { format: "antigravity", tool: isPlainObject(input?.toolCall) ? input.toolCall.name : undefined, args: decoded.args, cwd: dirs[0] ?? null, argError: decoded.ok ? null : decoded.error };
  }
  const rawInput = input?.tool_input;
  let args = {}, argError = null;
  if (rawInput !== undefined) {
    if (isPlainObject(rawInput)) args = rawInput;
    else if (typeof rawInput === "string") {
      try {
        const parsed = JSON.parse(rawInput);
        if (isPlainObject(parsed)) args = parsed;
        else argError = "tool_input must be a plain JSON object";
      } catch { argError = "malformed JSON in tool_input"; }
    } else argError = "tool_input must be a plain JSON object";
  }
  return { format: "claude", tool: input?.tool_name, args, cwd: typeof input?.cwd === "string" && input.cwd ? input.cwd : null, argError };
}

const within = (dir, root) => {
  const r = relative(canonical(root), dir);
  return r !== ".." && !r.startsWith(".." + sep) && !isAbsolute(r);
};

const withinStrict = (dir, root) => {
  const r = relative(canonical(root), dir);
  return Boolean(r) && r !== ".." && !r.startsWith(".." + sep) && !isAbsolute(r);
};

function dedupePaths(list) {
  const seen = new Set(), out = [];
  for (const p of list) {
    if (!p) continue;
    const key = canonical(p);
    if (!seen.has(key)) { seen.add(key); out.push(p); }
  }
  return out;
}

export function isDelegationTool(tool) {
  return typeof tool === "string" && DELEGATION_TOOLS.has(tool);
}

export function extractDelegationPrompts(tool, args) {
  if (!isPlainObject(args)) return [];
  if (tool === "run_workflow" && typeof args.ScriptPath === "string" && args.ScriptPath.trim()) return [];
  const prompts = [];
  for (const key of DELEGATION_PROMPT_KEYS) if (typeof args[key] === "string") prompts.push(args[key]);
  return prompts;
}

function isLiveCallManifest(meta, expectedWs = null) {
  if (!isPlainObject(meta)) return false;
  if (typeof meta.nonce !== "string" || !NONCE_RE.test(meta.nonce)) return false;
  if (meta.recorded === true || meta.cancelled === true) return false;
  if (expectedWs !== null && typeof meta.ws === "string" && canonical(meta.ws) !== canonical(expectedWs)) return false;
  if (meta.wt === null || meta.wt === undefined) return true;
  if (typeof meta.wt !== "string" || !meta.wt) return false;
  return existsSync(meta.wt);
}

function liveCallManifests(workspaces = [], records = null) {
  const manifests = [];
  for (const root of workspaces) {
    if (!root || !existsSync(root)) continue;
    let entries;
    try { entries = readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const ws = join(root, entry.name), manifest = join(ws, "call.json");
      if (!existsSync(manifest)) continue;
      try {
        const meta = JSON.parse(readFileSync(manifest, "utf8"));
        if (isLiveCallManifest(meta, ws)) {
          manifests.push({
            nonce: meta.nonce,
            ws: canonical(meta.ws ?? ws),
            wt: typeof meta.wt === "string" && meta.wt ? canonical(meta.wt) : null,
            role: typeof meta.role === "string" ? meta.role : null,
          });
        }
      } catch {}
    }
  }
  for (const rec of (Array.isArray(records) ? records : records ? [records] : [])) {
    if (!rec) continue;
    const delegationsDir = join(rec, "delegations");
    if (!existsSync(delegationsDir)) continue;
    let entries;
    try { entries = readdirSync(delegationsDir, { withFileTypes: true }); } catch { entries = []; }
    for (const entry of entries) {
      if (!entry.isFile() || !/^T-.*\.json$/.test(entry.name)) continue;
      try {
        const meta = JSON.parse(readFileSync(join(delegationsDir, entry.name), "utf8"));
        if (isLiveCallManifest(meta)) {
          manifests.push({
            nonce: meta.nonce,
            ws: null,
            wt: typeof meta.wt === "string" && meta.wt ? canonical(meta.wt) : null,
            role: typeof meta.role === "string" ? meta.role : null,
          });
        }
      } catch {}
    }
  }
  return manifests;
}

export function liveCallNonces(workspaces = [], records = null) {
  return new Set(liveCallManifests(workspaces, records).map(m => m.nonce));
}

function hasGitSegment(root, target) {
  return relative(root, target).split(sep).some(part => part.toLowerCase() === ".git");
}

function childWriteScope(proof) {
  if (!proof?.matched || !proof.active || typeof proof.ws !== "string") return null;
  const ws = canonical(proof.ws), rawOut = canonical(join(ws, "out"));
  const out = withinStrict(rawOut, ws) ? rawOut : null;
  const wt = CHILD_WT_ROLES.has(proof.role) && typeof proof.wt === "string" && proof.wt && withinStrict(canonical(proof.wt), ws) ? canonical(proof.wt) : null;
  const readRoots = [ws, ...(proof.role === "reviewer" && typeof proof.wt === "string" && proof.wt ? [canonical(proof.wt)] : [])];
  return { ws, out, wt, readRoots, role: proof.role, runner: proof.runner ?? null };
}

function promptlessScope(prompt, allWorkspaces) {
  const tokens = new Set(prompt.match(NONCE_TOKEN_RE) ?? []);
  const matches = liveCallManifests(allWorkspaces).filter(m => m.ws && tokens.has(m.nonce));
  if (matches.length !== 1 || existsSync(join(matches[0].ws, "child-prompt.md"))) return null;
  return childWriteScope({ matched: true, active: true, ...matches[0] });
}

function attestedChild(session, structural, parent, allWorkspaces) {
  const prompt = typeof session.firstPrompt === "string" ? session.firstPrompt : "";
  const scope = childWriteScope(session.proof) ?? (structural && prompt && !session.proof?.matched ? promptlessScope(prompt, allWorkspaces) : null);
  return { delegated: parent || structural, scope };
}

function sessionChild(input, format, allWorkspaces) {
  if (format === "antigravity") {
    const parent = typeof input?.parentConversationId === "string" && input.parentConversationId.length > 0;
    if (typeof input?.transcriptPath !== "string" || !input.transcriptPath) return { delegated: parent, scope: null };
    const session = antigravitySessionState(input.transcriptPath, { conversationId: input?.conversationId ?? null, workDirs: allWorkspaces });
    return attestedChild(session, session.state === "confirmed-child", parent, allWorkspaces);
  }
  const parent = Boolean(input?.agent_id || input?.agent_transcript_path);
  if (typeof input?.transcript_path !== "string" || !input.transcript_path) return { delegated: parent, scope: null };
  try {
    const session = claudeSessionState(input.transcript_path, { workDirs: allWorkspaces });
    return attestedChild(session, session.agent || Boolean(session.proof?.matched), parent, allWorkspaces);
  } catch { return { delegated: true, scope: null }; }
}

function allowedByChildScope(path, scope) {
  if (scope.out && withinStrict(path, scope.out)) return true;
  return Boolean(scope.wt && withinStrict(path, scope.wt) && !hasGitSegment(scope.wt, path));
}

function childScopeRefusal(path, scope) {
  const granted = [scope.out && `${scope.out}/`, scope.wt && `${scope.wt}/ (excluding .git)`].filter(Boolean);
  const dirs = granted.length ? granted.join(" and ") : `no valid directories inside ${scope.ws}`;
  return `${path} is outside delegated child workspace scope (${scope.ws}). This child may write only under ${dirs}.`;
}

function braceAlternatives(pattern) {
  const queue = [pattern], done = [];
  for (let steps = 0, s, stack, g; (s = queue.pop()) !== undefined; steps++) {
    for (let i = (stack = [], g = null, 0); i < s.length; i++)
      if (s[i] === "\\") i++; else if (s[i] === "{") stack.push([i]); else if (s[i] === "," && stack.length) stack.at(-1).push(i);
      else if (s[i] === "}" && stack.length && ((g = { cuts: stack.pop(), end: i }), !stack.length)) break;
    if (g && (pattern.length > GLOB_PATTERN_MAX || steps >= 4 * GLOB_BRACE_CAP || done.length + queue.length + g.cuts.length > GLOB_BRACE_CAP)) return null;
    if (g) queue.push(...g.cuts.map((start, k) => s.slice(0, g.cuts[0]) + s.slice(start + 1, g.cuts[k + 1] ?? g.end) + s.slice(g.end + 1))); else done.push(s);
  } return done;
}

function reviewerReadRefusal(tool, args, cwd, scope, env) {
  const home = env.HOME || homedir(), expand = p => p.replace(/^~(?=\/|$)/, home), literal = p => p.replace(/\\([^])/g, "$1");
  const glob = tool === "Glob" && typeof args.pattern === "string", alternatives = glob ? braceAlternatives(args.pattern) : [""];
  if (!alternatives) return `Glob pattern ${args.pattern} exceeds the brace expansion budget (${GLOB_BRACE_CAP} alternatives, ${4 * GLOB_BRACE_CAP} steps, ${GLOB_PATTERN_MAX} characters); a confirmed reviewer child must use narrower patterns.`;
  const fixed = glob ? args.pattern.split("/").findIndex(part => GLOB_META_RE.test(part)) : -1, targets = extractStructuredToolPaths(args);
  for (const parts of alternatives.map(alternative => alternative.split("/"))) {
    const stop = parts.findIndex(part => GLOB_META_RE.test(part)), raw = (stop < 0 ? parts : parts.slice(0, stop)).join("/");
    if (fixed >= 0 && parts.slice(fixed).some(part => literal(part) === "..")) return `Glob pattern ${args.pattern} climbs outside the view; a confirmed reviewer child reads only under ${scope.readRoots.join(" and ")}.`;
    const prefix = /^~(?:\/|$)/.test(raw) ? home + literal(raw.slice(1)) : literal(raw) || (stop > 0 ? "/" : "");
    for (const base of targets.length ? targets.map(expand) : ["."]) {
      if (!isAbsolute(base) && (targets.length || !isAbsolute(prefix)) && !cwd) return `relative or omitted read target "${base}" requires hook cwd`;
      const checks = targets.length && prefix ? [resolve(cwd ?? "/", base), resolve(cwd ?? "/", base, prefix)] : [resolve(cwd ?? "/", base, prefix)];
      const path = checks.map(candidate => canonical(candidate)).find(candidate => !scope.readRoots.some(root => within(candidate, root)));
      if (path) return `${path} is outside the confined reviewer view (${scope.ws}). This child may read only under ${scope.readRoots.join(" and ")}.`;
    }
  }
  return null;
}

function promptContainsLiveNonce(text, liveNonces) {
  if (typeof text !== "string" || !text || !liveNonces.size) return false;
  for (const match of text.matchAll(NONCE_TOKEN_RE)) if (liveNonces.has(match[0])) return true;
  return false;
}

export function productCode(top, rel, { timeoutMs = GIT_TIMEOUT_MS } = {}) {
  if (rel.split("/").some(part => part.toLowerCase() === ".git")) return null;
  const git = (...argv) => spawnSync("git", ["-C", top, ...argv], { encoding: "utf8", timeout: timeoutMs });
  const timedOut = r => r.error?.code === "ETIMEDOUT";
  const failed = r => (r.error?.message ?? r.stderr ?? "").trim() || `exit ${r.status}`;
  const listed = git("ls-files", "-z", "--cached", "--", `:(literal,icase)${rel}`);
  if (timedOut(listed)) return `git timed out resolving ${rel}`;
  if (listed.status !== 0) return `Git could not list it: ${failed(listed)}`;
  const entries = listed.stdout.split("\0").filter(Boolean);
  if (entries.some(e => e === rel || e.startsWith(`${rel}/`))) return "tracked by Git";
  if (entries.length) {
    const ic = git("config", "--type=bool", "--get", "core.ignorecase");
    if (timedOut(ic)) return `git timed out resolving ${rel}`;
    if (ic.stdout?.trim() === "true") return "tracked by Git";
  }
  const ignored = git("check-ignore", "-q", "--no-index", "--", `./${rel}`);
  if (timedOut(ignored)) return `git timed out resolving ${rel}`;
  if (ignored.status === 0) return null;
  if (ignored.status === 1) return "untracked and not ignored, so Git would track it";
  return `Git could not tell whether it is ignored: ${failed(ignored)}`;
}

const GH_VALUE_FLAGS = new Set(["-R", "--repo", "--hostname"]);
const GH_WORKFLOW_VALUE_FLAGS = new Set(["-f", "--field", "-F", "--raw-field", "-r", "--ref", "-R", "--repo", "--hostname"]);

function noisyWatchInWords(words) {
  let i = commandIndex(words);
  if (!words[i] || basename(words[i++].value) !== "gh") return null;
  const skipGhFlags = () => {
    while (words[i]) {
      const arg = words[i].value;
      if (arg === "-h" || arg === "--help" || arg === "--version") return false;
      if (GH_VALUE_FLAGS.has(arg)) { i += 2; continue; }
      if (arg.startsWith("--repo=") || arg.startsWith("--hostname=") || (arg.startsWith("-R") && arg.length > 2)) { i++; continue; }
      return true;
    }
    return true;
  };
  if (!skipGhFlags() || !words[i]) return null;
  const sub = words[i++].value;
  if (sub === "run") {
    if (!skipGhFlags() || words[i]?.value !== "watch") return null;
    for (let j = i + 1; j < words.length; j++) {
      if (words[j].value === "--") break;
      if (words[j].value === "-h" || words[j].value === "--help") return null;
    }
    return "gh run watch";
  }
  if (sub === "workflow") {
    if (!skipGhFlags() || words[i]?.value !== "run") return null;
    let watch = false;
    for (let j = i + 1; j < words.length; j++) {
      const arg = words[j].value;
      if (arg === "--") break;
      if (arg === "-h" || arg === "--help") return null;
      if (GH_WORKFLOW_VALUE_FLAGS.has(arg)) { j++; continue; }
      if (arg === "-w" || arg === "--watch" || arg === "--watch=true") watch = true;
    }
    return watch ? "gh workflow run --watch" : null;
  }
  return null;
}

export function hasNoisyWatchCommand(command) {
  if (typeof command !== "string" || !command) return null;
  for (const segment of shellCommandSegments(command)) {
    if (segment.broken) return null;
    const found = noisyWatchInWords(segment.words);
    if (found) return found;
  }
  return null;
}

export function isLeadPatchCommand(command) {
  return typeof command === "string" && LEAD_PATCH_CMD_RE.test(command);
}

function launchCommand(cwd, products, records) {
  const match = cwd ? matchHookProduct([cwd], products.filter(p => p.projects)) : { status: "skip" };
  const recordsDir = match.status === "matched" ? match.product.records : records.length === 1 ? records[0] : null;
  return `node ${shellWord(CALL_SCRIPT)} ${recordsDir ? shellWord(join(recordsDir, LOOP)) : "<config.json>"} launch --ws <prepared workspace>`;
}

function orcaShellRefusal(cmd, child, { env, launch, liveReviewer }) {
  const orca = orcaShellScreen(cmd, { env }), nested = orca.spawn.length > 0 || orca.launch;
  if (!nested && !liveReviewer()) return null;
  const { delegated, scope } = child();
  if (scope?.role === "reviewer" && scope.runner === "orca")
    return isPureOrcaCompleteCommand(cmd, { env }) ? null : `a confirmed Orca reviewer child (${scope.ws}) may run only one unchained Orca coordination command (orca orchestration send --type worker_done or escalation, ask, reply, task-update, check): review with file tools and write under its out/ folder.`;
  if (scope?.role === "reviewer") return `a confirmed reviewer child (${scope.ws}) has no shell: review with file tools only and write under its out/ folder.`;
  const what = orca.spawn[0] ?? "call.mjs launch";
  if (delegated && nested) return `nested delegation (${what}) is not allowed from a delegated child session. Report back with orca orchestration send --type worker_done or --type escalation.`;
  if (orca.spawn.length) return `raw Orca spawn (${what}) bypasses the attesting launch wrapper. Prepare the role call, then run ${launch()}.`;
  return null;
}

function enforcedRoots(records, strictTasks) {
  const roots = [];
  for (const dir of records) {
    try {
      const cfg = JSON.parse(readFileSync(join(dir, LOOP), "utf8"));
      if ((strictTasks || cfg.roleBoundaries === "enforced") && cfg.workDir) roots.push(resolve(dir, cfg.workDir));
    } catch {}
  }
  return roots;
}

export function refusal(input, { product = null, workspaces = [], strictTasks = false, allow = null, records = null, ownerStore = null, format = null, gitTimeoutMs = GIT_TIMEOUT_MS, env = process.env } = {}) {
  const { format: hookFormat, tool, args, cwd, argError } = normalizeHookInput(input, format);
  if (argError) return argError;
  const sessionId = hookFormat === "antigravity" ? input?.conversationId : input?.session_id;
  const allProducts = [], rawWorkspaces = [...workspaces], rawRecords = Array.isArray(records) ? [...records] : records ? [records] : [];
  const explicitAllow = Array.isArray(allow) ? allow : null;
  if (ownerStore !== null && ownerStore !== undefined) {
    const loaded = loadHookStore(ownerStore, { defaultAllow: explicitAllow ?? DEFAULT_HOOK_ALLOW });
    if (!loaded.ok) return loaded.error;
    for (const p of loaded.products) allProducts.push(explicitAllow ? { ...p, allow: explicitAllow } : p);
    rawWorkspaces.push(...loaded.workspaces);
    rawRecords.push(...loaded.recordsDirs);
  }
  if (product) {
    const prodRepo = commonGitDir(product);
    allProducts.push({ name: null, product, repoCommon: prodRepo ? real(prodRepo.common) : null, allow: explicitAllow ?? [...DEFAULT_HOOK_ALLOW] });
  }
  const allRecords = dedupePaths(rawRecords);
  const configured = WRITE_TOOLS.has(tool) ? enforcedRoots(allRecords, strictTasks) : [];
  const allWorkspaces = dedupePaths([...rawWorkspaces, ...configured]);
  let identity = null;
  const child = () => (identity ??= sessionChild(input, hookFormat, allWorkspaces));
  let liveReviewer = null;
  const hasLiveReviewer = () => (liveReviewer ??= liveCallManifests(allWorkspaces).some(m => m.role === "reviewer"));
  if (allWorkspaces.length && !WRITE_TOOLS.has(tool) && !SHELL_TOOLS.has(tool) && hasLiveReviewer() && child().scope?.role === "reviewer") {
    const { scope } = child();
    if (!READ_TOOLS.has(tool)) return `a confirmed reviewer child (${scope.ws}) may not use ${tool}: it reads with file tools inside its view, writes under its out/ folder and completes through its runner.`;
    return reviewerReadRefusal(tool, args, cwd, scope, env);
  }
  if (isDelegationTool(tool)) {
    if (allWorkspaces.length && child().delegated) return `nested delegation (${tool}) is not allowed from a delegated child session. Report back to the coordinator instead.`;
    const liveNonces = liveCallNonces(allWorkspaces, allRecords), prompts = extractDelegationPrompts(tool, args);
    if (!prompts.length || !prompts.every(p => promptContainsLiveNonce(p, liveNonces))) {
      return `${tool} requires a live, unrecorded 16-hex call.json nonce in every prompt/task. Prepare the role call first with call.mjs <role> --prepare or dispatch.mjs prepare.`;
    }
    return null;
  }
  if (WRITE_TOOLS.has(tool)) {
    const files = extractStructuredToolPaths(args);
    const strict = strictTasks ? allWorkspaces : configured;
    if (!files.length) return `${tool} requires a structured destination path`;
    const childScope = allWorkspaces.length ? child().scope : null;
    for (const file of files) {
      if (!isAbsolute(file) && !cwd) return `relative write path "${file}" requires hook cwd`;
      const rawPath = resolve(cwd ?? "/", file);
      const path = canonical(rawPath);
      if (isForceLeaseTarget(rawPath, env) || isForceLeaseTarget(path, env))
        return `${path} is inside the protected force-lease directory; the agent may never create, edit, or forge a /force lease.`;
      if (childScope) {
        if (allowedByChildScope(path, childScope)) continue;
        return childScopeRefusal(path, childScope);
      }
      const enforced = strict.find(w => within(path, w));
      if (enforced) return `Lead writes inside ${enforced} are disabled, including tasks/. Use call.mjs --render-task.`;
      const containingWs = allWorkspaces.filter(w => within(path, w));
      if (containingWs.length > 0) {
        if (containingWs.every(w => withinStrict(path, join(w, "tasks")))) continue;
        const ws = containingWs.find(w => !withinStrict(path, join(w, "tasks"))) ?? containingWs[0];
        const relWs = relative(canonical(ws), path).split(sep).join("/") || ".";
        return `${relWs} is inside workspace root ${ws}. The lead may write only under ${join(ws, "tasks")}/, never inside role workspaces, worktrees, call.json, or out/.`;
      }
      const repo = commonGitDir(existsSync(path) ? path : dirname(path));
      const targetProd = repo ? allProducts.find(p => p.repoCommon && real(repo.common) === p.repoCommon) : null;
      if (!targetProd) continue;
      const rel = relative(repo.top, path).split(sep).join("/");
      if (targetProd.allow.some(a => (a.endsWith("/") ? rel.startsWith(a) : rel === a))) continue;
      const why = productCode(repo.top, rel, { timeoutMs: gitTimeoutMs });
      if (!why) continue;
      if (!childScope && typeof sessionId === "string" && sessionId) {
        const lease = activeForceLease(sessionId, { env });
        if (lease && !child().delegated) {
          appendForceAudit({
            event: "allow-write", time: new Date().toISOString(), sessionId, harness: hookFormat,
            mode: lease.mode, repo: repo.top, path: rel, promptSha256: lease.promptSha256,
          }, env);
          continue;
        }
      }
      return `${rel} is product code in ${repo.top} (${why}). The lead does not write product code: a self-loop actor does, in its workspace (call.mjs actor --prepare, then record). The lead edits only ${targetProd.allow.join(", ")} and files Git ignores.`;
    }
    return null;
  }
  if (SHELL_TOOLS.has(tool)) {
    const cmd = String(args.command ?? args.CommandLine ?? "");
    if (shellTouchesForceLease(cmd, env))
      return "shell command targets protected force-lease storage; only the host owner-words capture hook may mint or revoke /force leases.";
    const orcaRefusal = orcaShellRefusal(cmd, child, { env, launch: () => launchCommand(cwd, allProducts, allRecords),
      liveReviewer: hasLiveReviewer });
    if (orcaRefusal) return orcaRefusal;
    if (hasGitPush(cmd))
      return "A direct git push. Every push goes through gated-push.mjs (suite-green receipt, CI and protected branches checked).";
    const noisyWatch = hasNoisyWatchCommand(cmd);
    if (noisyWatch) {
      const inChildWorktree = Boolean(cwd && allWorkspaces.some(w => withinStrict(canonical(cwd), w) && !withinStrict(canonical(cwd), join(w, "tasks"))));
      if (!inChildWorktree && !child().delegated) {
        return `Noisy streaming watch command (${noisyWatch}) floods main-agent context (P-0024, TB-15). Use ci-green.mjs or gh run view <id> --json status,conclusion,jobs instead.`;
      }
    }
    if (isLeadPatchCommand(cmd)) return null;
  }
  return null;
}

function emitDeny(isAg, reason) {
  const full = `lead-guard: ${reason}`;
  if (isAg) console.log(JSON.stringify({ decision: "deny", reason: full }));
  else console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: full } }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const formatFlag = args.harness || args.format || null;
  let isAg = formatFlag === "antigravity";
  try {
    const raw = readFileSync(0, "utf8");
    let input = {};
    if (raw.trim()) {
      try { input = JSON.parse(raw); }
      catch (error) {
        if (isAg) console.error(`lead-guard: ${error?.message ?? error}`);
        emitDeny(isAg, `malformed hook JSON on stdin (${error?.message ?? error})`);
        input = null;
      }
      if (input !== null && !isPlainObject(input)) {
        emitDeny(isAg, "malformed hook JSON on stdin (expected object)");
        input = null;
      }
    }
    if (input !== null) {
      const hasOwnerStore = "owner-store" in args;
      if (!hasOwnerStore && !args.product && !args.records && !args.workspaces) throw new Error("missing product, records, workspaces or owner store");
      const opts = {
        ownerStore: hasOwnerStore ? args["owner-store"] : null,
        product: args.product ? resolve(args.product) : null,
        workspaces: String(args.workspaces ?? "").split(",").filter(Boolean).map(w => resolve(w)),
        allow: args.allow ? String(args.allow).split(",").map(s => s.trim()).filter(Boolean) : null,
        records: args.records ? resolve(args.records) : null,
        strictTasks: "strict-tasks" in args,
        format: formatFlag,
      };
      isAg = isAntigravityHook(input, formatFlag);
      const reason = refusal(input, opts);
      if (reason) emitDeny(isAg, reason);
      else if (isAg && PRE_TOOL_USE_PASSTHROUGH) console.log(PRE_TOOL_USE_PASSTHROUGH);
    }
  } catch (error) {
    if (isAg) {
      console.error(`lead-guard: ${error?.message ?? error}`);
      if (PRE_TOOL_USE_PASSTHROUGH) console.log(PRE_TOOL_USE_PASSTHROUGH);
    }
  }
  process.exitCode = 0;
}
