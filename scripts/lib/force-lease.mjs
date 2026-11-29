// F-0019, P-0021, D-0016
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { canonical } from "./path-canonical.mjs";

export const FORCE_DIR_ENV = "SELF_LOOP_FORCE_DIR";
export const MAX_TTL_MIN = 60;
export const DEFAULT_TURN_TTL_MIN = 15;
const MAX_TTL_MS = MAX_TTL_MIN * 60_000, DEFAULT_TURN_TTL_MS = DEFAULT_TURN_TTL_MIN * 60_000;
const FORCE_HEAD_RE = /^\/force(?:\s+([\s\S]*)|$)/i, FORCE_OFF_RE = /^off(?:\s+([\s\S]*)|$)/i, FORCE_TTL_RE = /^(\d+)m(?:\s+([\s\S]*)|$)/i;
const ANSI_HEX = { x: /^[0-9a-fA-F]{1,2}/, u: /^[0-9a-fA-F]{1,4}/, U: /^[0-9a-fA-F]{1,8}/ };
const ANSI_ESC = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
const isPlainObject = v => v !== null && typeof v === "object" && !Array.isArray(v);
const sha256 = text => createHash("sha256").update(String(text)).digest("hex");
const homeDir = (env = process.env) => (typeof env?.HOME === "string" && env.HOME.trim()) || homedir();
const rawEnvDir = (env = process.env) => (typeof env?.[FORCE_DIR_ENV] === "string" ? env[FORCE_DIR_ENV].trim() : "");
const rawForceDir = (env = process.env) => (rawEnvDir(env) ? resolve(rawEnvDir(env)) : join(homeDir(env), ".self-loop", "force-leases"));

export const forceLeaseDir = (env = process.env) => canonical(rawForceDir(env));
export const forceLeasePath = (sessionId, env = process.env) => join(forceLeaseDir(env), `${sha256(String(sessionId)).slice(0, 24)}.json`);
export const forceAuditPath = (env = process.env) => join(forceLeaseDir(env), "audit.jsonl");

export function parseForceDirective(text) {
  const head = typeof text === "string" ? FORCE_HEAD_RE.exec(text.trimStart()) : null;
  if (!head) return null;
  const rest = (head[1] ?? "").trim(), off = FORCE_OFF_RE.exec(rest);
  if (off) return { action: "revoke", reason: (off[1] ?? "").trim() };
  const ttl = FORCE_TTL_RE.exec(rest);
  if (!ttl) return { action: "grant", mode: "turn", ttlMs: DEFAULT_TURN_TTL_MS, reason: rest };
  const rawMin = Number(ttl[1]);
  if (Number.isNaN(rawMin) || rawMin === 0) return null;
  return { action: "grant", mode: "ttl", ttlMs: Math.min(rawMin, MAX_TTL_MIN) * 60_000, reason: (ttl[2] ?? "").trim() };
}

export function appendForceAudit(entry, env = process.env) {
  try {
    const dir = forceLeaseDir(env), file = join(dir, "audit.jsonl");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(file, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
    try { chmodSync(file, 0o600); } catch {}
  } catch {}
}

export function mintForceLease({ sessionId, harness, mode, ttlMs, promptText, records = null, reason = "", env = process.env, now = Date.now() }) {
  if (typeof sessionId !== "string" || !sessionId.trim()) throw new Error("force-lease: sessionId must be non-empty");
  if (mode !== "turn" && mode !== "ttl") throw new Error("force-lease: mode must be turn or ttl");
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > MAX_TTL_MS) throw new Error("force-lease: ttlMs must be positive and bounded");
  const ts = Number.isFinite(now) ? now : Date.now(), promptSha256 = sha256(String(promptText ?? "")), cleanReason = String(reason ?? "").slice(0, 200);
  const mintedAt = new Date(ts).toISOString(), expiresAt = new Date(ts + ttlMs).toISOString();
  const lease = { version: 1, sessionId, harness: String(harness ?? ""), mode, promptSha256, reason: cleanReason, mintedAt, expiresAt, records };
  const dir = forceLeaseDir(env), dest = forceLeasePath(sessionId, env);
  const tmp = join(dir, `.lease-${process.pid}-${ts}-${randomBytes(4).toString("hex")}.tmp`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(tmp, `${JSON.stringify(lease)}\n`, { encoding: "utf8", mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch {}
    renameSync(tmp, dest);
  } catch (error) { try { unlinkSync(tmp); } catch {} throw error; }
  appendForceAudit({ event: "mint", time: mintedAt, sessionId, harness: lease.harness, mode, promptSha256, expiresAt, reason: cleanReason }, env);
  return lease;
}

export function activeForceLease(sessionId, { env = process.env, now = Date.now() } = {}) {
  if (typeof sessionId !== "string" || !sessionId.trim()) return null;
  const file = forceLeasePath(sessionId, env);
  if (!existsSync(file)) return null;
  let lease;
  try { lease = JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
  if (!isPlainObject(lease) || lease.version !== 1 || lease.sessionId !== sessionId) return null;
  if ((lease.mode !== "turn" && lease.mode !== "ttl") || typeof lease.expiresAt !== "string") return null;
  const exp = Date.parse(lease.expiresAt), ts = Number.isFinite(now) ? now : Date.now();
  if (!Number.isFinite(exp)) return null;
  if (exp <= ts) { try { unlinkSync(file); } catch {} return null; }
  return lease;
}

export function revokeForceLease(sessionId, { mode = null, reason = "revoked", env = process.env, now = Date.now() } = {}) {
  if (typeof sessionId !== "string" || !sessionId.trim()) return { revoked: false, mode: null };
  const file = forceLeasePath(sessionId, env);
  if (!existsSync(file)) return { revoked: false, mode: null };
  let existing = null;
  try { existing = JSON.parse(readFileSync(file, "utf8")); } catch {}
  const existingMode = isPlainObject(existing) && typeof existing.mode === "string" ? existing.mode : null;
  if (mode !== null && mode !== undefined && existingMode !== mode) return { revoked: false, mode: existingMode };
  try { unlinkSync(file); } catch { return { revoked: false, mode: existingMode }; }
  const ts = Number.isFinite(now) ? now : Date.now();
  appendForceAudit({ event: "revoke", time: new Date(ts).toISOString(), sessionId, mode: existingMode, reason }, env);
  return { revoked: true, mode: existingMode };
}

function resolveWithSymlinks(path, depth = 0) {
  let head = resolve(path);
  const rest = [];
  for (;;) {
    try { return join(realpathSync(head), ...rest); } catch {}
    if (depth < 8) {
      try { if (lstatSync(head).isSymbolicLink()) return resolveWithSymlinks(join(resolve(dirname(head), readlinkSync(head)), ...rest), depth + 1); } catch {}
    }
    const parent = dirname(head);
    if (parent === head) return canonical(path);
    rest.unshift(basename(head));
    head = parent;
  }
}

export function isForceLeaseTarget(path, env = process.env) {
  if (typeof path !== "string" || !path) return false;
  const rel = relative(forceLeaseDir(env), resolveWithSymlinks(path));
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

function decodeAnsiC(s, i) {
  let out = "";
  for (; i < s.length && s[i] !== "'"; i++) {
    if (s[i] !== "\\" || i + 1 >= s.length) { out += s[i]; continue; }
    const n = s[++i], hex = ANSI_HEX[n]?.exec(s.slice(i + 1)), oct = !hex && /^[0-7]{1,3}/.exec(s.slice(i));
    if (hex) { const cp = parseInt(hex[0], 16); if (cp <= 0x10ffff) out += String.fromCodePoint(cp); i += hex[0].length; }
    else if (oct) { out += String.fromCharCode(parseInt(oct[0], 8) & 0xff); i += oct[0].length - 1; }
    else out += ANSI_ESC[n] ?? n;
  }
  return [out, i];
}

function dequoteShell(command) {
  let out = "", quote = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i], next = command[i + 1];
    if (quote === "'") { if (c === "'") quote = null; else out += c; continue; }
    if (c === "\\" && next !== undefined && (!quote || next === "\n" || (next === "\r" && command[i + 2] === "\n") || /[\\"$`]/.test(next))) {
      if (next === "\n") i++;
      else if (next === "\r" && command[i + 2] === "\n") i += 2;
      else { out += next; i++; }
      continue;
    }
    if (quote === '"') { if (c === '"') quote = null; else out += c; continue; }
    if (c === "$" && next === "'") { const [t, end] = decodeAnsiC(command, i + 2); out += t; i = end; continue; }
    if (c === "$" && next === '"') { quote = '"'; i++; continue; }
    if (c === "'" || c === '"') { quote = c; continue; }
    out += c;
  }
  return out;
}

export function shellTouchesForceLease(command, env = process.env) {
  if (typeof command !== "string" || !command) return false;
  const dequoted = dequoteShell(command), collapsed = dequoted.replace(/\/+(?:\.\/+)*/g, "/");
  const home = canonical(homeDir(env));
  const expanded = collapsed.replace(/(^|[\s;|&=<>])(?:~|\$\{HOME\}|\$HOME)(?=\/|$)/g, (_, p) => `${p}${home}`);
  const forms = [command, dequoted, collapsed, expanded];
  const needles = [FORCE_DIR_ENV, "force-leases", forceLeaseDir(env), rawForceDir(env), rawEnvDir(env)].filter(Boolean);
  return needles.some(n => forms.some(f => f.includes(n)));
}
