// F-0008, F-0009, F-0015, F-0024, D-0016, D-0062, D-0066, D-0068, R-0067-judge-frame-orca, design/paseo-and-judge-policy.md#1
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { launchClaimFile } from "./orca-launch.mjs";

export const PREPARED_RUNNERS = Object.freeze(["paseo", "orca"]);
export const isPreparedRunner = runner => PREPARED_RUNNERS.includes(runner);
export const ANTIGRAVITY_PROVIDERS = Object.freeze(["antigravity", "better-paseo-antigravity"]);
export const isAntigravityProvider = provider => provider === "antigravity" || provider === "better-paseo-antigravity";
export const ADAPTERS = Object.freeze(["antigravity", "claude", "codex", "generic"]);
export const isAdapter = value => typeof value === "string" && ADAPTERS.includes(value);

export function canonicalProvider(provider) {
  if (isAntigravityProvider(provider)) return "antigravity";
  if (provider === "codex" || provider === "claude") return provider;
  return null;
}

export function resolveAdapter(agentOrProvider) {
  if (agentOrProvider && typeof agentOrProvider === "object") {
    if (agentOrProvider.adapter !== undefined && agentOrProvider.adapter !== null) {
      return isAdapter(agentOrProvider.adapter) ? agentOrProvider.adapter : null;
    }
    return resolveAdapter(agentOrProvider.provider);
  }
  if (typeof agentOrProvider !== "string") return null;
  const p = agentOrProvider.trim().toLowerCase();
  if (!p) return null;
  if (p.includes("antigravity")) return "antigravity";
  if (p.includes("claude")) return "claude";
  if (p.includes("codex")) return "codex";
  return "generic";
}

export const PASEO_MCP_TOOL_PREFIX = /^mcp(?:_paseo[-_]|__paseo__)(.+)$/;
export const isPaseoFramed = text => typeof text === "string" && /^<paseo-system(?:[\s>/]|$)/i.test(text.trimStart());

const PASEO_XML_ENTITIES = Object.freeze({
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  "#39": "'",
});

const OPEN_TAG_RE = /^<paseo-system((?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*="[^"]*")*)\s*>/;
const ATTR_RE = /([A-Za-z_:][A-Za-z0-9_.:-]*)="([^"]*)"/g;
const INNER_TAG_RE = /<\/?paseo-system[\s>/]/i;
const CLOSE_TAG = "</paseo-system>";

export function unescapePaseoXml(text) {
  if (typeof text !== "string") return "";
  return text.replace(/&(amp|lt|gt|quot|apos|#39);/g, (_, name) => PASEO_XML_ENTITIES[name]);
}

const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const MARKER = /^(?: [a-z-]+="(?:[^"<>&]|&(?:amp|quot|apos|lt|gt|#39);)*")+\/>$/;
const SEPARATOR = "\n\n<paseo-message";

export function paseoDelivery(text) {
  const end = typeof text === "string" ? text.lastIndexOf(SEPARATOR) : -1;
  if (end < 0) return null;
  const marker = text.slice(end + SEPARATOR.length);
  if (!MARKER.test(marker)) return null;
  const entries = [...marker.matchAll(ATTR_RE)].map(([, key, value]) => [key, unescapePaseoXml(value)]);
  const attrs = Object.fromEntries(entries), kind = attrs.kind, id = attrs["message-id"];
  if (entries.length !== Object.keys(attrs).length || attrs.length !== String(end)) return null;
  const body = text.slice(0, end);
  if (kind === "user-message") return UUID.test(id) && entries.length === 3 ? { kind, body, attrs } : null;
  const notification = kind === "agent-notification";
  if (notification) {
    if (!id?.endsWith(":final") || !UUID.test(id.slice(0, -6)) || !attrs.event?.trim()) return null;
  } else if (kind !== "agent-message" || !UUID.test(id)) return null;
  if (!UUID.test(attrs["source-agent-id"]) || !attrs["source-agent-title"]?.trim()) return null;
  const server = Object.hasOwn(attrs, "source-server-id");
  if (server && !attrs["source-server-id"].trim()) return null;
  if (entries.length !== 5 + Number(server) + Number(notification) || body !== body.trimStart()) return null;
  const previous = body.lastIndexOf(SEPARATOR);
  if (previous >= 0 && MARKER.test(body.slice(previous + SEPARATOR.length).trimEnd())) return null;
  return { kind, body, attrs };
}

export function paseoRequest(text, { allowDelivery = true, unwrap = value => value } = {}) {
  const delivery = paseoDelivery(text);
  if (delivery) return { marked: true, firstPrompt: allowDelivery && delivery.kind === "agent-message" ? delivery.body : "" };
  if (/<paseo-message/i.test(text)) return { marked: true, firstPrompt: text };
  const plain = unwrap(text);
  const firstPrompt = isPaseoFramed(plain) ? unwrapPaseoAgentMessage(plain)?.body ?? "" : plain;
  return { marked: /<paseo-message/i.test(firstPrompt), firstPrompt };
}

export const holdsPrompt = ({ marked, firstPrompt }, expected) => marked ? firstPrompt === expected : firstPrompt.includes(expected);

export function unwrapPaseoAgentMessage(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  const open = OPEN_TAG_RE.exec(trimmed);
  if (!open || !trimmed.endsWith(CLOSE_TAG)) return null;
  const openEnd = open[0].length;
  const closeStart = trimmed.length - CLOSE_TAG.length;
  if (closeStart < openEnd || trimmed.indexOf(CLOSE_TAG, openEnd) !== closeStart) return null;
  const innerRaw = trimmed.slice(openEnd, closeStart);
  if (INNER_TAG_RE.test(innerRaw)) return null;
  const attrs = {};
  for (const [, key, val] of open[1].matchAll(ATTR_RE)) {
    if (key === "kind" && Object.hasOwn(attrs, "kind")) return null;
    Object.defineProperty(attrs, key, { value: val, enumerable: true, writable: true, configurable: true });
  }
  if (attrs.kind !== "agent-message") return null;
  const framed = innerRaw.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
  return { body: unescapePaseoXml(framed), attrs };
}

export function isPaseoSystemEnvelope(text) {
  if (typeof text !== "string") return false;
  let rest = text.trim();
  if (!rest) return false;
  let count = 0;
  while (rest.length > 0) {
    const open = OPEN_TAG_RE.exec(rest);
    if (!open) return false;
    const openEnd = open[0].length;
    const closeIdx = rest.indexOf(CLOSE_TAG, openEnd);
    if (closeIdx === -1 || INNER_TAG_RE.test(rest.slice(openEnd, closeIdx))) return false;
    count++;
    rest = rest.slice(closeIdx + CLOSE_TAG.length).trimStart();
  }
  return count > 0;
}

const CHAT_SUMMARY_OPEN_RE = /^<chat-history-summary(?:\s[^>]*)?>/i;
const CHAT_SUMMARY_CLOSE_RE = /<\/chat-history-summary>/i;
const CHAT_SUMMARY_NESTED_RE = /<chat-history-summary(?:\s|>)/i;

export function stripChatHistorySummary(text) {
  if (typeof text !== "string") return "";
  const leading = text.trimStart();
  const open = CHAT_SUMMARY_OPEN_RE.exec(leading);
  if (!open) return text;
  const afterOpen = leading.slice(open[0].length);
  const close = CHAT_SUMMARY_CLOSE_RE.exec(afterOpen);
  if (!close) return text;
  if (CHAT_SUMMARY_NESTED_RE.test(afterOpen.slice(0, close.index))) return text;
  return afterOpen.slice(close.index + close[0].length).trimStart();
}

export function isChatHistorySummaryEnvelope(text) {
  if (typeof text !== "string") return false;
  const stripped = stripChatHistorySummary(text);
  if (stripped === text) return false;
  const rest = stripped.trim();
  return !rest || isPaseoSystemEnvelope(rest);
}

// F-0008, F-0024, D-0068, design/orca-launch.md#runner-registry
const EXIT = Object.freeze({ gate: 2, usage: 64 });
const refuse = (code, message) => Object.assign(new Error(message), { code });

export function runnerArgv(agent, { confined, cwd, addDirs, fileTools }) {
  if (agent.runner === "claude") return ["claude", ["-p", "--restricted", "--strict-mcp-config",
    ...(confined ? ["--tools", fileTools.join(",")] : ["--tools", [...fileTools, "Bash"].join(","), "--allowedTools", "Bash"]),
    "--permission-mode", "acceptEdits", ...addDirs.flatMap(d => ["--add-dir", d]),
    ...(agent.model ? ["--model", agent.model] : []), ...(agent.effort ? ["--effort", agent.effort] : []),
    "--output-format", "stream-json", "--verbose"]];
  if (agent.runner === "codex" && agent.sandbox && !["workspace-write", "danger-full-access"].includes(agent.sandbox))
    throw refuse(EXIT.usage, `unknown codex sandbox ${agent.sandbox} (workspace-write or danger-full-access)`);
  if (agent.runner === "codex") return ["codex", ["exec", "--json", "--skip-git-repo-check", "-C", cwd,
    "-c", `sandbox_mode="${agent.sandbox ?? "workspace-write"}"`, ...addDirs.flatMap(d => ["--add-dir", d]),
    ...(agent.model ? ["-m", agent.model] : []), ...(agent.effort ? ["-c", `model_reasoning_effort="${agent.effort}"`] : []), "-"]];
  if (isPreparedRunner(agent.runner)) {
    if (typeof agent.provider !== "string" || !agent.provider.trim()) {
      throw refuse(EXIT.usage, `the ${agent.runner} runner needs a non-empty provider string (a Paseo provider or an Orca agent ID)`);
    }
    if (agent.adapter !== undefined && agent.adapter !== null && !isAdapter(agent.adapter)) {
      throw refuse(EXIT.usage, `unknown adapter ${JSON.stringify(agent.adapter)} (expected ${ADAPTERS.join(", ")})`);
    }
    return null;
  }
  if (agent.runner === "cmd") {
    if (process.env.SELF_LOOP_TEST !== "1") throw refuse(EXIT.usage, "the cmd runner is a test stand-in and is refused unless SELF_LOOP_TEST=1; use claude or codex");
    return [agent.cmd[0], agent.cmd.slice(1)];
  }
  throw refuse(EXIT.usage, `unknown runner ${agent.runner} (claude, codex, paseo or cmd)`);
}

const pidAlive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; } };

export function holdCancelClaim(ws, snapshotPath) {
  let runner = null;
  try { runner = JSON.parse(readFileSync(join(ws, "call.json"), "utf8")).agent?.runner; } catch {}
  if (runner !== "orca") return () => {};
  const claim = launchClaimFile(snapshotPath);
  try { writeFileSync(claim, `${JSON.stringify({ state: "cancelled", pid: process.pid, reason: "the call was cancelled" })}\n`, { flag: "wx" }); }
  catch (e) {
    if (e?.code !== "EEXIST") throw e;
    let held = null;
    try { held = JSON.parse(readFileSync(claim, "utf8")); } catch {}
    if (held?.state === "launching" && Number.isInteger(held.pid) && held.pid !== process.pid && pidAlive(held.pid))
      throw refuse(EXIT.gate, `an Orca launch of ${ws} is in progress; wait for it to finish, then cancel`);
    return () => {};
  }
  return () => rmSync(claim, { force: true });
}
