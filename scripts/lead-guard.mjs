#!/usr/bin/env node
// F-0004, F-0008, F-0009, F-0019, F-0020, P-0021, P-0024, D-0052, D-0060, R-0032-reviewer-architecture, design/mandatory-control-plane.md#2
import "./lib/unbind-git.mjs";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "./lib/args.mjs";
import {
  ANTIGRAVITY_DELEGATION_TOOLS, ANTIGRAVITY_SHELL_TOOLS, ANTIGRAVITY_WRITE_TOOLS,
  decodeToolCallArgs, extractHookDirs, extractStructuredToolPaths, isAntigravityHook, PRE_TOOL_USE_PASSTHROUGH,
} from "./lib/antigravity.mjs";
import { antigravitySessionState } from "./lib/antigravity-words.mjs";
import { activeForceLease, appendForceAudit, isForceLeaseTarget, shellTouchesForceLease } from "./lib/force-lease.mjs";
import { hasGitPush } from "./lib/git-push-command.mjs";
import { claudeAgentSession } from "./lib/owner-words.mjs";
import { canonical, commonGitDir } from "./lib/path-canonical.mjs";
import { DEFAULT_HOOK_ALLOW, loadHookStore, real } from "./lib/registry.mjs";

const WRITE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", ...ANTIGRAVITY_WRITE_TOOLS]);
const SHELL_TOOLS = new Set(["Bash", ...ANTIGRAVITY_SHELL_TOOLS]);
export const DELEGATION_TOOLS = new Set(["Agent", "spawn_agent", ...ANTIGRAVITY_DELEGATION_TOOLS]);
const CHILD_WT_ROLES = new Set(["critic", "actor"]);
const DELEGATION_PROMPT_KEYS = Object.freeze(["task", "prompt", "Prompt", "message", "brief", "Script", "initialPrompt"]);
const LEAD_PATCH_CMD_RE = /(?:^|[\s;|&])(?:[^\s;|&]*\/)?node\s+(?:[^\s;|&]*\/)?(?:self-loop\.mjs\s+patch|lead-patch\.mjs)(?=$|[\s;|&])/;
const NONCE_RE = /^[0-9a-f]{16}$/;
const NONCE_TOKEN_RE = /\b[0-9a-f]{16}\b/g;
const GIT_TIMEOUT_MS = 2_000;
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

function resolveChildWriteScope(input, format, allWorkspaces) {
  if (format !== "antigravity") return null;
  if (typeof input?.transcriptPath !== "string" || !input.transcriptPath) return null;
  const session = antigravitySessionState(input.transcriptPath, { conversationId: input?.conversationId ?? null });
  if (session.state !== "confirmed-child" || typeof session.firstPrompt !== "string" || !session.firstPrompt) return null;
  const tokens = new Set();
  for (const match of session.firstPrompt.matchAll(NONCE_TOKEN_RE)) tokens.add(match[0]);
  if (!tokens.size) return null;
  const matches = liveCallManifests(allWorkspaces).filter(m => m.ws && tokens.has(m.nonce));
  if (matches.length !== 1) return null;
  const [manifest] = matches;
  const rawOut = canonical(join(manifest.ws, "out"));
  const out = withinStrict(rawOut, manifest.ws) ? rawOut : null;
  const wt = CHILD_WT_ROLES.has(manifest.role) && manifest.wt && withinStrict(manifest.wt, manifest.ws) ? manifest.wt : null;
  return { ws: manifest.ws, out, wt };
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

const SHELL_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_LEADING = new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "{"]);
const GH_VALUE_FLAGS = new Set(["-R", "--repo", "--hostname"]);
const GH_WORKFLOW_VALUE_FLAGS = new Set(["-f", "--field", "-F", "--raw-field", "-r", "--ref", "-R", "--repo", "--hostname"]);

function skipHereDoc(command, start, { delimiter, stripTabs, quoted }) {
  let continued = "";
  while (start < command.length) {
    const end = command.indexOf("\n", start);
    if (end === -1) return command.length;
    const line = command.slice(start, end);
    start = end + 1;
    if (!quoted && /(?:^|[^\\])(?:\\\\)*\\$/.test(line)) { continued += line.slice(0, -1); continue; }
    const logical = continued + line;
    if ((stripTabs ? logical.replace(/^\t+/, "") : logical) === delimiter) return start;
    continued = "";
  }
  return start;
}

function noisyWatchInWords(words) {
  let i = 0;
  while (words[i]?.assignment || (words[i]?.plain && SHELL_LEADING.has(words[i].value))) i++;
  if (words[i]?.value === "command" || words[i]?.value === "exec") { i++; if (words[i]?.value === "--") i++; }
  if (words[i] && basename(words[i].value) === "env") {
    i++;
    while (words[i]) {
      const arg = words[i].value;
      if (arg === "-u" || arg === "--unset") i += 2;
      else if (SHELL_ASSIGN_RE.test(arg) || ["-i", "--ignore-environment"].includes(arg) || arg.startsWith("--unset=")) i++;
      else break;
    }
    if (words[i]?.value === "--") i++;
  }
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
  let words = [], value = "", quote = null, plain = true, started = false, assigns = false, redirect = false, stripTabs = null;
  const heredocs = [];
  const finishWord = () => {
    if (!started) return;
    if (stripTabs !== null) { heredocs.push({ delimiter: value, stripTabs, quoted: !plain }); stripTabs = null; }
    else if (!redirect) words.push({ value, plain, assignment: assigns });
    value = ""; started = false; plain = true; assigns = false; redirect = false;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i], next = command[i + 1];
    if (c === quote) { quote = null; continue; }
    if (quote !== "'" && c === "\\" && next && (!quote || /[\\"$`\n]/.test(next))) {
      i++; if (next !== "\n") { value += next; started = true; plain = false; } continue;
    }
    if (quote) { value += c; continue; }
    if (c === "'" || c === '"') { quote = c; started = true; plain = false; continue; }
    if (c === "#" && !started) { const end = command.indexOf("\n", i); i = end < 0 ? command.length : end - 1; continue; }
    if (c === "<" || c === ">" || (c === "&" && next === ">")) {
      if (started && plain && /^\d+$/.test(value) && c !== "&") started = false;
      else finishWord();
      value = "";
      if (stripTabs !== null) return null;
      if (c === "<" && next === "<") {
        i++;
        if (command[i + 1] === "<") { i++; redirect = true; continue; }
        stripTabs = command[i + 1] === "-";
        if (stripTabs) i++;
      } else { if (c === "&") i++; if (["&", ">", "|"].includes(command[i + 1])) i++; }
      redirect = true;
      continue;
    }
    if (/[\t \r]/.test(c)) { finishWord(); continue; }
    if (/[\n;|&()]/.test(c)) {
      finishWord();
      const found = noisyWatchInWords(words);
      if (found) return found;
      words = []; redirect = false;
      if (stripTabs !== null) return null;
      if (c === "\n" && heredocs.length) {
        let start = i + 1;
        for (const heredoc of heredocs) start = skipHereDoc(command, start, heredoc);
        heredocs.length = 0; i = start - 1;
      }
      continue;
    }
    if (c === "=" && plain && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) assigns = true;
    started = true; value += c;
  }
  if (quote) return null;
  finishWord();
  return noisyWatchInWords(words);
}

export function isLeadPatchCommand(command) {
  return typeof command === "string" && LEAD_PATCH_CMD_RE.test(command);
}

function isDelegatedSession(input, format) {
  if (format === "antigravity") {
    if (typeof input?.parentConversationId === "string" && input.parentConversationId.length > 0) return true;
    if (typeof input?.transcriptPath === "string" && input.transcriptPath)
      return antigravitySessionState(input.transcriptPath, { conversationId: input?.conversationId ?? null }).state === "confirmed-child";
    return false;
  }
  if (input?.agent_id || input?.agent_transcript_path) return true;
  if (typeof input?.transcript_path === "string" && input.transcript_path) {
    try { return claudeAgentSession(input.transcript_path); } catch { return true; }
  }
  return false;
}

export function refusal(input, { product = null, workspaces = [], allow = null, records = null, ownerStore = null, format = null, gitTimeoutMs = GIT_TIMEOUT_MS, env = process.env } = {}) {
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
  const allWorkspaces = dedupePaths(rawWorkspaces), allRecords = dedupePaths(rawRecords);
  if (isDelegationTool(tool)) {
    const liveNonces = liveCallNonces(allWorkspaces, allRecords), prompts = extractDelegationPrompts(tool, args);
    if (!prompts.length || !prompts.every(p => promptContainsLiveNonce(p, liveNonces))) {
      return `${tool} requires a live, unrecorded 16-hex call.json nonce in every prompt/task. Prepare the role call first with call.mjs <role> --prepare or dispatch.mjs prepare.`;
    }
    return null;
  }
  if (WRITE_TOOLS.has(tool)) {
    const files = extractStructuredToolPaths(args);
    if (!files.length) return `${tool} requires a structured destination path`;
    const childScope = resolveChildWriteScope(input, hookFormat, allWorkspaces);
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
        if (lease && !isDelegatedSession(input, hookFormat, env)) {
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
    if (hasGitPush(cmd))
      return "A direct git push. Every push goes through gated-push.mjs (suite-green receipt, CI and protected branches checked).";
    const noisyWatch = hasNoisyWatchCommand(cmd);
    if (noisyWatch) {
      const inChildWorktree = Boolean(cwd && allWorkspaces.some(w => withinStrict(canonical(cwd), w) && !withinStrict(canonical(cwd), join(w, "tasks"))));
      if (!isDelegatedSession(input, hookFormat, env) && !inChildWorktree) {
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
      const opts = {
        ownerStore: hasOwnerStore ? args["owner-store"] : null,
        product: hasOwnerStore ? (args.product ? resolve(args.product) : null) : resolve(args.product),
        workspaces: String(args.workspaces ?? "").split(",").filter(Boolean).map(w => resolve(w)),
        allow: args.allow ? String(args.allow).split(",").map(s => s.trim()).filter(Boolean) : null,
        records: args.records ? resolve(args.records) : null,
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
