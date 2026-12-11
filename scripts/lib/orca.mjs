// F-0024, P-0028, D-0016, D-0060, D-0068, R-0067-judge-frame-orca
import { execFileSync } from "node:child_process";
import { accessSync, constants, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";

export const ORCA_MAIL_KINDS = Object.freeze(["worker_done", "escalation", "question", "status", "handoff"]);
export const ORCA_LIMITS = Object.freeze({ launchTimeoutMs: 120_000, queryTimeoutMs: 30_000, maxBuffer: 16 * 1024 * 1024 });

const BAR = "─";
const FOOTER = BAR.repeat(60);
const HEADER = new RegExp(`^${BAR}{4} From: (.+) \\(([^\\s()]+)\\)(?: \\[[A-Z]+\\])? \\(([^\\s()]+)\\) ${BAR}{4}$`);
const HEADER_LIKE = new RegExp(`^${BAR}+ From: `);
const ONLY_BARS = new RegExp(`^${BAR}+$`);
const MAIL_TAIL = "[Agent mail. ";
const PREAMBLE_OPENING = "You are working inside Orca, a multi-agent IDE. You are a dispatched worker.";
const PREAMBLE_TASK = /(?:^|\n)=== TASK ===[ \t]*\n?$/;

export const orcaBinary = (env = process.env) => (typeof env?.ORCA_CLI_COMMAND === "string" && env.ORCA_CLI_COMMAND.trim() ? env.ORCA_CLI_COMMAND : "orca");

const nonEmpty = v => typeof v === "string" && v.trim() !== "";

function readableDir(path) {
  try {
    const real = realpathSync(path);
    if (!statSync(real).isDirectory()) return null;
    accessSync(real, constants.R_OK | constants.X_OK);
    return real;
  } catch { return null; }
}

export function orcaUserDataRoots({ env = process.env, home = homedir(), platform = process.platform } = {}) {
  const candidates = [env.ORCA_USER_DATA, env.ORCA_USER_DATA_PATH].filter(p => nonEmpty(p) && isAbsolute(p));
  if (nonEmpty(env.XDG_CONFIG_HOME) && isAbsolute(env.XDG_CONFIG_HOME)) candidates.push(join(env.XDG_CONFIG_HOME, "orca"));
  if (nonEmpty(home) && (platform === "linux" || platform === "darwin")) candidates.push(join(home, ".config", "orca"));
  if (nonEmpty(home) && platform === "darwin") candidates.push(join(home, "Library", "Application Support", "orca"));
  const roots = [];
  for (const candidate of candidates) {
    const real = readableDir(candidate);
    if (real && !roots.includes(real)) roots.push(real);
  }
  return roots;
}

function sessionDir(path, minMtimeMs) {
  try {
    const real = realpathSync(path), dir = statSync(real);
    if (!dir.isDirectory()) return null;
    const brain = lstatSync(join(real, "brain"));
    if (!brain.isDirectory()) return null;
    if (Number.isFinite(minMtimeMs) && Math.max(dir.mtimeMs, brain.mtimeMs) < minMtimeMs) return null;
    return real;
  } catch { return null; }
}

export function orcaAgySessionDirs({ env = process.env, home = homedir(), platform = process.platform, minMtimeMs = null } = {}) {
  const found = [];
  for (const root of orcaUserDataRoots({ env, home, platform })) {
    let names;
    try { names = readdirSync(join(root, "agy-sessions")).sort(); } catch { continue; }
    for (const name of names) {
      const real = sessionDir(join(root, "agy-sessions", name), minMtimeMs);
      if (real && !found.includes(real)) found.push(real);
    }
  }
  return found;
}

function transportLines(text) {
  let body = text;
  if (body.endsWith("\r\n")) body = body.slice(0, -2);
  else if (body.endsWith("\n")) body = body.slice(0, -1);
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const lines = body.split(eol);
  return lines.some(line => line.includes("\r") || line.includes("\n")) ? null : lines;
}

export function orcaMailEnvelope(text) {
  if (typeof text !== "string") return null;
  const lines = transportLines(text);
  if (!lines || lines.length < 5) return null;
  const header = HEADER.exec(lines[0]);
  if (!header) return null;
  const [, label, handle, kind] = header;
  if (!nonEmpty(label) || !ORCA_MAIL_KINDS.includes(kind)) return null;
  if (!lines[1].startsWith("Subject: ")) return null;
  const last = lines[lines.length - 1];
  if (lines[lines.length - 3] !== FOOTER || lines[lines.length - 2] !== "") return null;
  if (!last.startsWith(MAIL_TAIL) || !last.endsWith("]") || !last.slice(MAIL_TAIL.length, -1).trim()) return null;
  const inner = lines.slice(1, -3);
  if (inner.some(line => HEADER_LIKE.test(line) || ONLY_BARS.test(line) || line.startsWith(MAIL_TAIL))) return null;
  return { matched: true, label, handle, kind, subject: lines[1].slice("Subject: ".length), body: inner.slice(1).join("\n") };
}

export function orcaPreambleKnown(prefix) {
  if (typeof prefix !== "string") return false;
  const text = prefix.replace(/\r\n/g, "\n");
  return text.startsWith(PREAMBLE_OPENING) && PREAMBLE_TASK.test(text);
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const BOOLEAN_FLAGS = new Set(["--json", "--keep-open", "--help", "-h", "--wait", "--all", "--force", "--yes", "-y", "--verbose", "--quiet"]);
const VALUE_FLAGS = new Set(["--agent", "--spec-file", "--prompt", "--worktree", "--model", "--effort", "--type", "--to", "--from", "--subject",
  "--body", "--id", "--dispatch", "--environment", "--surface", "--task-title", "--note", "--question", "--terminal", "--item", "--payload"]);
const READ = {
  agent: ["show", "read", "wait", "list", "installed", "models"],
  orchestration: ["worker-show", "worker-list", "worker-read", "run-list", "run-show", "run-current", "task-list", "brief", "dispatch-show", "inbox"],
  worktree: ["current", "list", "show", "ps"],
};
const COMPLETE = ["ask", "check", "reply", "task-update"];
const COMPLETION_TYPES = ["worker_done", "escalation"];

function commandStart(words) {
  let i = 0;
  for (;;) {
    while (words[i] !== undefined && ASSIGNMENT.test(words[i])) i++;
    if (words[i] === "command" || words[i] === "exec") {
      const exec = words[i++] === "exec";
      for (; words[i] !== undefined && /^-[a-zA-Z]+$/.test(words[i]); i++) {
        if (!exec && /[vV]/.test(words[i])) return -1;
        if (exec && words[i].endsWith("a")) i++;
      }
      if (words[i] === "--") i++;
      continue;
    }
    if (words[i] !== undefined && basename(words[i]) === "env") {
      i++;
      while (words[i] !== undefined) {
        const arg = words[i];
        if (arg === "-u" || arg === "--unset") i += 2;
        else if (ASSIGNMENT.test(arg) || arg === "-i" || arg === "--ignore-environment" || arg.startsWith("--unset=")) i++;
        else break;
      }
      if (words[i] === "--") i++;
      continue;
    }
    return i;
  }
}

function parseArgs(args) {
  const positional = [], flags = new Map();
  let help = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") { positional.push(...args.slice(i + 1)); break; }
    if (!arg.startsWith("-") || arg === "-") { positional.push(arg); continue; }
    const eq = arg.indexOf("=");
    if (arg.startsWith("--") && eq > 2) { flags.set(arg.slice(0, eq), arg.slice(eq + 1)); continue; }
    if (arg === "--help" || arg === "-h") { help = true; continue; }
    if (BOOLEAN_FLAGS.has(arg)) { flags.set(arg, true); continue; }
    const next = args[i + 1];
    if (next !== undefined && (VALUE_FLAGS.has(arg) || !next.startsWith("-"))) { flags.set(arg, next); i++; }
    else flags.set(arg, true);
  }
  return { positional, flags, help };
}

export function classifyOrcaCommand(words, { env = process.env } = {}) {
  const list = (Array.isArray(words) ? words : []).map(w => (typeof w === "string" ? w : w?.value)).filter(w => typeof w === "string");
  const start = commandStart(list);
  const argv0 = start < 0 ? undefined : list[start];
  const names = new Set(["orca"]);
  if (nonEmpty(env?.ORCA_CLI_COMMAND)) names.add(basename(env.ORCA_CLI_COMMAND.trim()));
  if (argv0 === undefined || !names.has(basename(argv0))) return { kind: "none" };
  const { positional, flags, help } = parseArgs(list.slice(start + 1));
  const [group = null, verb = null] = positional;
  const value = name => (typeof flags.get(name) === "string" ? flags.get(name) : null);
  const base = { group, verb };
  if (help || group === null || group === "status") return { kind: "read", ...base };
  const spawn = (group === "orchestration" && verb === "worker-start") || (group === "agent" && verb === "launch")
    || (group === "worktree" && verb === "create" && flags.has("--agent"));
  if (spawn) return { kind: "spawn", ...base, agent: value("--agent"), specFile: value("--spec-file"), prompt: value("--prompt"), worktree: value("--worktree") };
  if (group === "orchestration" && verb === "send") {
    const type = value("--type");
    return { kind: COMPLETION_TYPES.includes(type) ? "complete" : "unknown", ...base, type };
  }
  if (group === "orchestration" && COMPLETE.includes(verb)) return { kind: "complete", ...base };
  if (READ[group]?.includes(verb)) return { kind: "read", ...base };
  return { kind: "unknown", ...base };
}

const WORKER_ROLES = ["actor", "critic", "judge"];

export const orcaTarget = prep => {
  const target = prep?.agent ?? prep?.target ?? prep ?? {};
  return { provider: target.provider ?? null, model: target.model ?? null, effort: target.effort ?? null };
};

export function orcaLaunchArgv(prep, { worktree = "current", promptText = null, env = process.env } = {}) {
  const { provider, model, effort } = orcaTarget(prep);
  if (!nonEmpty(provider)) throw new Error("the prepared call names no Orca provider");
  if (!nonEmpty(worktree)) throw new Error("the Orca worktree selector is empty");
  const tuning = [...(nonEmpty(model) ? ["--model", model] : []), ...(nonEmpty(effort) ? ["--effort", effort] : [])];
  const bin = orcaBinary(env);
  if (prep.role === "reviewer") {
    if (typeof promptText !== "string" || !promptText) throw new Error("a reviewer launch needs the exact prepared prompt bytes");
    return { runner: "orca", surface: "chat", worktree,
      argv: [bin, "agent", "launch", "--agent", provider, "--surface", "chat", "--worktree", worktree, ...tuning, "--prompt", promptText, "--json"] };
  }
  if (!WORKER_ROLES.includes(prep.role)) throw new Error(`role ${prep.role} has no Orca launch surface`);
  if (!nonEmpty(prep.ws) || !isAbsolute(prep.ws)) throw new Error("a worker launch needs the absolute prepared workspace");
  return { runner: "orca", surface: "worker", worktree,
    argv: [bin, "orchestration", "worker-start", "--environment", "local", "--spec-file", join(prep.ws, "child-prompt.md"),
      "--worktree", worktree, "--agent", provider, ...tuning, "--keep-open", "--json"] };
}

export function orcaQuery(args, { execFile = execFileSync, env = process.env, cwd } = {}) {
  let stdout;
  try {
    stdout = execFile(orcaBinary(env), args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      timeout: ORCA_LIMITS.queryTimeoutMs, maxBuffer: ORCA_LIMITS.maxBuffer });
  } catch (e) {
    const reply = parseReply(e?.stdout);
    if (reply?.ok === false) return { ok: false, code: reply.error?.code ?? "orca_error", error: reply.error?.message ?? "Orca refused the query", exec: false };
    return { ok: false, code: e?.code === "ENOENT" ? "orca_missing" : "orca_exec", error: String(e?.stderr || e?.message || e).trim(), exec: true };
  }
  const reply = parseReply(stdout);
  if (!reply) return { ok: false, code: "malformed", error: "Orca returned no JSON envelope", exec: false };
  if (reply.ok !== true) return { ok: false, code: reply.error?.code ?? "orca_error", error: reply.error?.message ?? "Orca refused the query", exec: false };
  return { ok: true, result: reply.result };
}

export function parseReply(stdout) {
  const text = typeof stdout === "string" ? stdout : Buffer.isBuffer(stdout) ? stdout.toString("utf8") : "";
  try {
    const value = JSON.parse(text.trim());
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

const ids = list => (Array.isArray(list) ? list : []).map(x => (typeof x === "string" ? x : x?.id)).filter(nonEmpty);
const listOf = (result, key) => (Array.isArray(result) ? result : result?.[key]);

export function orcaInstalled({ execFile, env = process.env } = {}) {
  const reply = orcaQuery(["agent", "installed", "--json"], { execFile, env });
  if (!reply.ok) return { ok: false, agents: [], error: reply.error };
  const list = listOf(reply.result, "agents");
  return Array.isArray(list) ? { ok: true, agents: ids(list), error: null } : { ok: false, agents: [], error: "Orca returned no agent inventory" };
}

export function orcaModels(agent, { execFile, env = process.env } = {}) {
  if (!nonEmpty(agent)) return { ok: false, models: [], error: "no Orca agent given" };
  const reply = orcaQuery(["agent", "models", "--agent", agent, "--json"], { execFile, env });
  if (!reply.ok) return { ok: false, models: [], error: reply.error };
  const list = listOf(reply.result, "models");
  return Array.isArray(list) ? { ok: true, models: ids(list), error: null } : { ok: false, models: [], error: "Orca returned no model inventory" };
}

export function orcaCliVersion({ execFile = execFileSync, env = process.env } = {}) {
  for (const key of ["ORCA_APP_VERSION", "ORCA_VERSION"]) if (nonEmpty(env?.[key])) return env[key].trim();
  const status = orcaQuery(["status", "--json"], { execFile, env });
  const app = status.ok ? status.result?.runtime?.appVersion : null;
  if (nonEmpty(app)) return app.trim();
  try {
    const out = execFile(orcaBinary(env), ["--version"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: ORCA_LIMITS.queryTimeoutMs });
    return /\b(\d+\.\d+\.\d+[^\s]*)/.exec(String(out))?.[1] ?? null;
  } catch { return null; }
}
