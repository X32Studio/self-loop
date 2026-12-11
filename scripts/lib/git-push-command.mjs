// F-0004, F-0024, D-0007, D-0060, R-0067-judge-frame-orca, design/mandatory-control-plane.md#2, design/orca-guards.md#1
import { basename } from "node:path";
import { parseArgs } from "./args.mjs";
import { classifyOrcaCommand } from "./orca.mjs";

const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/;
const leading = new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "{"]);
const globalValue = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--attr-source", "--shallow-file"]);
const globalEquals = new Set(["--exec-path"]);
const globalFlag = new Set(["-p", "-P", "--paginate", "--no-pager", "--no-replace-objects", "--no-lazy-fetch", "--no-optional-locks",
  "--no-advice", "--bare", "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs"]);
const nodeValue = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--env-file", "--title", "--input-type"]);
const nodeEval = new Set(["-e", "--eval", "-p", "--print"]);
const orcaVariable = new Set(["$ORCA_CLI_COMMAND", "${ORCA_CLI_COMMAND}"]);
const shells = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const transparent = new Set(["nohup", "time"]);
const SCRIPT_DEPTH = 3;

export function commandIndex(words) {
  let i = 0;
  while (words[i]?.assignment || words[i]?.plain && leading.has(words[i].value)) i++;
  const is = value => words[i]?.value === value;
  if (is("command") || is("exec")) {
    i++;
    if (is("--")) i++;
  }
  if (words[i] && basename(words[i].value) === "env") {
    i++;
    while (words[i]) {
      const arg = words[i].value;
      if (arg === "-u" || arg === "--unset") i += 2;
      else if (assignment.test(arg) || ["-i", "--ignore-environment"].includes(arg) || arg.startsWith("--unset=")) i++;
      else break;
    }
    if (is("--")) i++;
  }
  return i;
}

function isGitPush(words) {
  let i = commandIndex(words);
  if (!words[i] || basename(words[i++].value) !== "git") return false;
  while (words[i]) {
    const arg = words[i].value;
    if (arg === "push") return !["-h", "--help"].includes(words[i + 1]?.value);
    const eq = arg.indexOf("=");
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (globalValue.has(arg)) i += 2;
    else if (globalFlag.has(arg) || (eq > 0 && (globalValue.has(flag) || globalEquals.has(flag))) || (/^-[Cc].+/.test(arg))) i++;
    else return false;
  }
  return false;
}

function skipHereDocument(command, start, { delimiter, stripTabs, quoted }) {
  let continued = "";
  while (start < command.length) {
    const end = command.indexOf("\n", start);
    if (end === -1) return command.length;
    const line = command.slice(start, end);
    start = end + 1;
    if (!quoted && /(?:^|[^\\])(?:\\\\)*\\$/.test(line)) {
      continued += line.slice(0, -1);
      continue;
    }
    const logicalLine = continued + line;
    if ((stripTabs ? logicalLine.replace(/^\t+/, "") : logicalLine) === delimiter) return start;
    continued = "";
  }
  return start;
}

export function shellCommandSegments(command) {
  const segments = [];
  if (typeof command !== "string") return segments;
  let words = [], opaque = false, value = "", quote = null, plain = true, started = false, assigns = false, redirect = false;
  const heredocs = [];
  let stripTabs = null;
  const finishWord = () => {
    if (!started) return;
    if (stripTabs !== null) {
      heredocs.push({ delimiter: value, stripTabs, quoted: !plain });
      stripTabs = null;
    } else if (!redirect) words.push({ value, plain, assignment: assigns });
    value = "";
    started = false;
    plain = true;
    assigns = false;
    redirect = false;
  };
  const endSegment = (broken = false) => {
    if (words.length || opaque || broken) segments.push({ words, opaque, broken });
    words = [];
    opaque = false;
    return segments;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i], next = command[i + 1];
    if (c === quote) { quote = null; continue; }
    if (quote !== "'" && c === "\\" && next && (!quote || /[\\"$`\n]/.test(next))) {
      i++;
      if (next !== "\n") { value += next; started = true; plain = false; }
      continue;
    }
    if (quote !== "'" && (c === "`" || c === "$" && (next === "(" || next === "{"))) opaque = true;
    if (quote) { value += c; continue; }
    if (c === "'" || c === '"') { quote = c; started = true; plain = false; continue; }
    if (c === "#" && !started) {
      const end = command.indexOf("\n", i);
      i = end < 0 ? command.length : end - 1;
      continue;
    }
    if (c === "<" || c === ">" || c === "&" && next === ">") {
      if (started && plain && /^\d+$/.test(value) && c !== "&") started = false;
      else finishWord();
      value = "";
      if (stripTabs !== null) return endSegment(true);
      if (c === "<" && next === "<") {
        i++;
        if (command[i + 1] === "<") { i++; opaque = true; redirect = true; continue; }
        stripTabs = command[i + 1] === "-";
        if (stripTabs) i++;
      } else {
        if (c === "&") i++;
        if (["&", ">", "|"].includes(command[i + 1])) i++;
      }
      redirect = true;
      continue;
    }
    if (/[\t \r]/.test(c)) { finishWord(); continue; }
    if (/[\n;|&()]/.test(c)) {
      if (c === "(" || c === ")") opaque = true;
      finishWord();
      endSegment();
      redirect = false;
      if (stripTabs !== null) return endSegment(true);
      if (c === "\n" && heredocs.length) {
        let start = i + 1;
        for (const heredoc of heredocs) start = skipHereDocument(command, start, heredoc);
        heredocs.length = 0;
        i = start - 1;
      }
      continue;
    }
    if (c === "=" && plain && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) assigns = true;
    started = true;
    value += c;
  }
  if (quote) return endSegment(true);
  finishWord();
  return endSegment();
}

export function hasGitPush(command) {
  for (const segment of shellCommandSegments(command)) {
    if (segment.opaque || segment.broken) return false;
    if (isGitPush(segment.words)) return true;
  }
  return false;
}

const wordsOf = words => (Array.isArray(words) ? words : [])
  .map(w => (typeof w === "string" ? { value: w, plain: true, assignment: assignment.test(w) } : w))
  .filter(w => typeof w?.value === "string");

export function isCallLaunchCommand(words) {
  const list = wordsOf(words);
  let i = commandIndex(list);
  if (list[i] && /^node(?:js)?$/.test(basename(list[i].value))) {
    for (i++; list[i]?.value.startsWith("-") && list[i].value !== "--"; i++) {
      if (nodeEval.has(list[i].value)) return false;
      if (nodeValue.has(list[i].value)) i++;
    }
    if (list[i]?.value === "--") i++;
  }
  if (!list[i] || basename(list[i].value) !== "call.mjs") return false;
  return parseArgs(list.slice(i + 1).map(w => w.value))._[1] === "launch";
}

function stripTransparent(words) {
  const i = commandIndex(words);
  return transparent.has(words[i]?.value) ? stripTransparent(words.slice(i + 1)) : words;
}

function shellScript(words) {
  const i = commandIndex(words);
  if (!words[i] || !shells.has(basename(words[i].value))) return null;
  for (let j = i + 1; words[j]?.value.startsWith("-"); j++) if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(words[j].value)) return words[j + 1]?.value ?? null;
  return null;
}

export function orcaShellScreen(command, { env = process.env } = {}, depth = 0) {
  const found = { spawn: [], launch: false, unknown: [], unscreened: false };
  const cli = typeof env?.ORCA_CLI_COMMAND === "string" && env.ORCA_CLI_COMMAND.trim() ? basename(env.ORCA_CLI_COMMAND.trim()) : "orca";
  const mentioned = typeof command === "string" && ["orca", cli, "call.mjs"].some(name => command.includes(name));
  for (const segment of shellCommandSegments(command)) {
    if ((segment.opaque || segment.broken) && mentioned) found.unscreened = true;
    if (segment.broken) continue;
    const words = stripTransparent(segment.words.map(w => (orcaVariable.has(w.value) ? { ...w, value: "orca" } : w)));
    const script = shellScript(words);
    if (script !== null && depth < SCRIPT_DEPTH) {
      const inner = orcaShellScreen(script, { env }, depth + 1);
      found.spawn.push(...inner.spawn);
      found.unknown.push(...inner.unknown);
      found.launch ||= inner.launch;
      found.unscreened ||= inner.unscreened;
      continue;
    }
    const kind = classifyOrcaCommand(words, { env });
    if (kind.kind === "spawn") found.spawn.push(`orca ${kind.group} ${kind.verb}`);
    if (kind.kind === "unknown") found.unknown.push(`orca ${kind.group ?? ""} ${kind.verb ?? ""}`.trim());
    if (isCallLaunchCommand(words)) found.launch = true;
  }
  return found;
}
