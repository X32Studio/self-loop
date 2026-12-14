// F-0002, F-0009, F-0015, F-0024, D-0016, D-0062, design/paseo-and-judge-policy.md#1, R-0067-judge-frame-orca
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { orcaMailEnvelope } from "./orca.mjs";
import { childIdentity } from "./paseo-child.mjs";
import { isPaseoSystemEnvelope, paseoDelivery, paseoRequest, stripChatHistorySummary } from "./paseo.mjs";
import { canonical } from "./path-canonical.mjs";

export const WORDS = "owner/words.jsonl";
export const MARKS = "owner/word-marks.jsonl";
const LEAD_MARKERS = ["self-loop call ", "[lead", "Your task is the file "];
const LEAD_MARKER_HARNESSES = new Set(["claude", "codex"]);
const HANDOFF = /^Context handoff \([a-z_]+\):(?:\r?\n|$)/;
const SLASH_COMMAND = /^<command-name>(\/[^<]+)<\/command-name>\s*<command-message>[\s\S]*?<\/command-message>\s*<command-args>([\s\S]*)<\/command-args>$/;
const DELEGATED = /^Act as the [\w -]+ sub-agent for this task\./;
const DELEGATED_NOTICE = /^Delegated task (?:node:|thread:)?delegated-task:\S+(?: \([^\r\n]*\))?(?: in child thread \S+)? (?:\[(?:completed|failed|cancelled|interrupted)\](?::|\. Use task_status\b)|asked a question and is still working\.)/;
const CALL_HEADER = /^(?:Act as the (?:critic|actor|judge|reviewer)\.(?:\r?\n){1,2})?self-loop call R-\d{4}-[a-z]+(?:-[a-z]+)* · nonce [0-9a-f]{16}(?:\r?\n|$)/;
const HARNESS_ENVELOPE = /^\s*(?:Delegated task node:delegated-task:|<CONTEXT_SUMMARY>|<SYSTEM_MESSAGE>)/;
const ROUTINE_CHECKIN_RE = /^(?:进展如何|进度如何|进度|如何了|怎么样了|到哪了|继续|继续吧|继续跑|继续跑吧|去做|去做吧|跑吧|好|好的|可以|行|收到|明白|ok|okay|go ahead|continue|status|progress)[!！。？?，,~～.\s]*$/iu;

const ROUTINE_ACKS = new Set([
  "ok", "okay", "k", "kk", "go", "go ahead", "yes", "y", "yep", "yeah", "sure", "done", "ack",
  "lgtm", "proceed", "continue", "confirm", "approved", "thanks", "thx", "ty",
  "好", "好的", "好吧", "行", "行的", "可以", "没问题", "同意", "确认", "继续", "去做", "去做吧",
  "开始", "开始吧", "执行", "通过", "批准", "收到", "明白", "了解", "谢谢", "嗯", "嗯嗯", "对", "是的",
]);

export const sha = text => createHash("sha256").update(text).digest("hex");
export const rowsOf = file => readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });
export const textOf = content => typeof content === "string" ? content : Array.isArray(content)
  ? content.filter(p => p?.type === "text" || p?.type === "input_text").map(p => p.text ?? "").join("\n") : "";

export const projectRoots = value => String(value ?? "").split(",").map(s => s.trim()).filter(Boolean).map(p => resolve(p));

const isLeadPrompt = text => DELEGATED.test(text.trimStart()) || LEAD_MARKERS.some(m => text.trimStart().startsWith(m));
const isDelegationPrompt = text => DELEGATED.test(text.trimStart()) || DELEGATED_NOTICE.test(text.trimStart());
const isStructuralChildPrompt = (text, harness) => isDelegationPrompt(text) || CALL_HEADER.test(text.trimStart())
  || (LEAD_MARKER_HARNESSES.has(harness) && isLeadPrompt(text));

export function childRequest(text, workDirs, session, harness, unwrap = value => value) {
  const { firstPrompt, marked } = paseoRequest(text, { unwrap });
  if (!marked) return { firstPrompt, ...childFirstPrompt(unwrap(firstPrompt), workDirs, session, harness) };
  const proof = firstPrompt && workDirs.length ? childIdentity(firstPrompt, workDirs, { includeInactive: true, session, delivery: true, harness }) : null;
  return { child: !!proof?.matched, proof, firstPrompt: proof?.matched ? firstPrompt : null };
}

export function childFirstPrompt(text, workDirs, session, harness) {
  const prompt = String(text ?? "");
  const proof = [workDirs].flat().some(Boolean) ? childIdentity(prompt, workDirs, { includeInactive: true, session }) : null;
  if (proof?.matched) return { child: true, proof };
  if (proof?.reason === "historical-session-mismatch" || proof?.reason === "body-mismatch") return { child: isDelegationPrompt(prompt), proof };
  return { child: isStructuralChildPrompt(prompt, harness), proof };
}
export const codexAgentSession = meta => meta.thread_source === "subagent" || Boolean(meta.source?.subagent)
  || Boolean(meta.parent_thread_id && !meta.forked_from_id) || meta.source === "exec" || meta.originator === "codex_exec";

export function inside(dir, roots) {
  const child = canonical(dir);
  return roots.some(root => {
    const r = relative(canonical(root), child);
    return r !== ".." && !r.startsWith(".." + sep) && !r.startsWith(sep);
  });
}

export function wordId(session, text, ordinal) {
  return `W-${sha(`${session}\0${text}\0${ordinal}`).slice(0, 10)}`;
}

export function handoffMessage(text) {
  if (!HANDOFF.test(text.trimStart())) return null;
  const marker = [...text.matchAll(/(?:\r?\n){2,}User message:\r?\n/g)].at(-1)
    ?? [...text.matchAll(/\r?\nUser message:\r?\n/g)].at(-1);
  const message = marker && text.slice(marker.index + marker[0].length);
  return message?.trim() ? message : null;
}

export const isHumanOrigin = item => item?.origin === "human" || item?.sourceOrigin === "human";

function unwrapTransfers(text) {
  for (;;) {
    if (HANDOFF.test(text.trimStart())) {
      text = handoffMessage(text);
      if (text === null) return null;
      continue;
    }
    const stripped = stripChatHistorySummary(text);
    if (stripped !== text) {
      text = stripped;
      continue;
    }
    return text;
  }
}

export function screenedMail(text, { human = false } = {}) {
  const unwrapped = typeof text === "string" && !human ? unwrapTransfers(text) : null;
  const mail = unwrapped === null ? null : orcaMailEnvelope(unwrapped);
  return mail ? { kind: mail.kind, sha256: sha(unwrapped), text: unwrapped } : null;
}

export function ownerPrompt(text, { claude = false, human = false } = {}) {
  if (typeof text !== "string") return null;
  const delivery = paseoDelivery(text);
  if (delivery) return delivery.kind === "user-message" ? { text: delivery.body } : null;
  text = unwrapTransfers(text);
  if (text === null || (!human && orcaMailEnvelope(text))) return null;
  const content = text.trim();
  if (!content
    || (claude && /^\[Request interrupted by user(?: for tool use)?\]$/.test(content))
    || /^(?:\[Historical (?:user|assistant); [^\]\r\n]*\]|<codex_internal_context\b)/.test(content)
    || DELEGATED_NOTICE.test(content) || HARNESS_ENVELOPE.test(content)
    || isPaseoSystemEnvelope(content)
    || /^<(task-notification|system-reminder|local-command-stdout)>[\s\S]*<\/\1>$/.test(content)
    || /^<local-command-caveat>[\s\S]*?<\/local-command-caveat>/.test(content)) return null;
  const command = SLASH_COMMAND.exec(content);
  if (command) return command[2].trim() ? { text: command[2], command: command[1] } : null;
  return { text };
}

export const ownerPromptText = (text, options) => ownerPrompt(text, options)?.text ?? null;

export function captureOwnerText(text, { human = false } = {}) {
  const owner = ownerPrompt(text, { claude: true, human })?.text ?? null;
  return owner && (!isLeadPrompt(owner) || text.includes("<paseo-message")) ? owner : null;
}

export function isSubstantiveOwnerWord(text) {
  if (typeof text !== "string") return false;
  const trimmed = stripChatHistorySummary(text).trim();
  if (!trimmed || HARNESS_ENVELOPE.test(trimmed) || DELEGATED_NOTICE.test(trimmed)
    || isPaseoSystemEnvelope(trimmed)) return false;
  if (/[?？]/.test(trimmed)) return true;
  const norm = trimmed.replace(/[.!。！~～,，]+$/u, "").trim().toLowerCase();
  return !(trimmed.length <= 8 && ROUTINE_ACKS.has(norm));
}

export function isRoutineCheckInCandidate(text) {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  return Boolean(trimmed) && trimmed.length <= 24 && ROUTINE_CHECKIN_RE.test(trimmed);
}

export function numberWords(session, items, source) {
  const seen = new Map(), trimmed = new Map();
  return items.map(({ time, text, event, command }) => {
    const n = (seen.get(text) ?? 0) + 1;
    seen.set(text, n);
    const normalized = text.trim();
    const ordinal = (trimmed.get(normalized) ?? 0) + 1;
    trimmed.set(normalized, ordinal);
    const occurrenceId = wordId(session, text, n);
    const id = event && (source === "claude" || source === "antigravity")
      ? wordId(session, `${source}-event:${event}`, 1) : occurrenceId;
    const word = { id, time, source, session, text, sha256: sha(text), ...(event ? { event } : {}) };
    return Object.defineProperties(word, { occurrenceId: { value: occurrenceId }, trimmedId: { value: wordId(session, normalized, ordinal) },
      command: { value: command } });
  });
}
