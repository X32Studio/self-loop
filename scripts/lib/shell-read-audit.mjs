// F-0027, D-0071
import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { shellCommandSegments } from "./git-push-command.mjs";
import { globMatch } from "./plan-globs.mjs";

const inside = (root, path) => path === root || path.startsWith(root + "/");
const directory = path => statSync(path, { throwIfNoEntry: false })?.isDirectory();

function rooted(root, cwd, value) {
  if (typeof value !== "string" || !value || /[\0\r\n]/.test(value) || !isAbsolute(value) && !cwd) return null;
  const parts = value.split("/");
  let path = isAbsolute(value) ? "/" : cwd;
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") return null;
    path = join(path, part);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) path = realpathSync.native(path);
  }
  return inside(root, path) ? path : null;
}

export function reviewerOutput(ws, cwd, value) {
  try {
    const root = join(ws, "out");
    if (!lstatSync(root).isDirectory()) return false;
    const dest = rooted(root, cwd, value);
    if (!dest || dest === root || !inside(root, resolve(cwd ?? ws, value))) return false;
    const stat = lstatSync(dest, { throwIfNoEntry: false });
    return !stat || stat.isFile() && stat.nlink === 1;
  } catch { return false; }
}

function readExpansion(ws, cwd, value) {
  const prefix = dirname(value), dir = rooted(ws, cwd, prefix);
  if (!dir) return false;
  const pattern = value.slice(value.lastIndexOf("/") + 1);
  const group = /^([\w.*?-]*)\{([\w.*?-]+(?:,[\w.*?-]+)+)\}([\w.*?-]*)$/.exec(pattern);
  if (!group && !/^[\w.*?-]+$/.test(pattern)) return false;
  let names;
  for (const part of group ? group[2].split(",") : [pattern]) {
    const leaf = group ? group[1] + part + group[3] : part;
    if (!rooted(ws, dir, leaf)) return false;
    if (!/[?*]/.test(leaf)) continue;
    if (leaf.startsWith(".") && globMatch(leaf, "..")) return false;
    names ??= directory(dir) ? readdirSync(dir) : [];
    for (const name of names) {
      if (globMatch(leaf, name) && !rooted(ws, dir, name)) return false;
    }
  }
  return true;
}

function scriptHead(command) {
  const [head, ...lines] = command.split("\n");
  if (!lines.length) return { head, heredoc: false };
  const match = /<<\s*(['"])([a-zA-Z_]\w*)\1[ \t]*$/.exec(head);
  if (!match || lines.indexOf(match[2]) !== lines.length - 1) return null;
  return { head: head.slice(0, match.index), heredoc: true };
}

function parse(command) {
  if (typeof command !== "string" || /[\0\r]/.test(command)) return null;
  const script = scriptHead(command.replace(/\n$/, ""));
  if (!script) return null;
  const { head, heredoc } = script;
  const segments = shellCommandSegments(head);
  if (!segments.length || segments.some(s => s.opaque || s.broken)) return null;
  const token = /[ \t]+|&&|\|\||[|;]|(?:[012])?>>?|(?:'[^']*'|"(?:[^"\\$`]|\\[\s\S])*"|\\.|[^ \t'"\\$`~&|;()<>#])+/gy;
  let index = 0, count = 0, redirect = false, offset = 0;
  for (const m of head.matchAll(token)) {
    const raw = m[0], segment = segments[index];
    offset += raw.length;
    if (/^[ \t]/.test(raw)) continue;
    if (!segment) return null;
    if (/^[;&|]/.test(raw)) {
      if (redirect || count !== segment.words.length) return null;
      segment.operator = raw;
      count = 0;
      index++;
    } else if (/^[012]?>/.test(raw)) {
      if (redirect) return null;
      redirect = true;
    } else if (redirect) {
      if (/[?*{}[\]]/.test(raw)) return null;
      const target = shellCommandSegments(raw)[0]?.words[0]?.value;
      (segment.outputs ??= []).push(target);
      redirect = false;
    } else {
      if (/[?*{[]/.test(raw) && !/^('[^']*'|"[^"]*")$/.test(raw)) {
        if (!/^[\w./-]+\/[\w.*?{},-]+$/.test(raw) || raw.startsWith("-")) return null;
        (segment.expansions ??= []).push(raw);
      }
      count++;
    }
  }
  if (offset !== head.length || redirect || index !== segments.length - 1 || count !== segments.at(-1).words.length) return null;
  if (heredoc && !(segments.at(-1).outputs?.length && segments.at(-1).words[0]?.value === "cat")) return null;
  return segments;
}

const viewers = new Map([
  ["cat", /^-[AbEnstTv]+$/],
  ["nl", /^(?:-ba|-bt|-bn|-n(?:ln|rn|rz)|-w\d+)$/],
  ["ls", /^(?:-[1aAlhtrSdFiRsUX]+|--color=(?:never|auto|always))$/],
  ["wc", /^-[clmwL]+$/],
  ["head", /^(?:-[qv]+|-(?:[nc])?\d+|--(?:lines|bytes)=\d+)$/],
  ["tail", /^(?:-[qv]+|-(?:[nc])?\+?\d+|--(?:lines|bytes)=\+?\d+)$/],
  ["pwd", /^-[LP]$/],
]);
const searchFlag = {
  rg: /^(?:-[inHhFvlorwcsSuUxqI]+|--(?:files|hidden|no-ignore|line-number|no-heading|heading|fixed-strings|ignore-case|count|files-with-matches|no-filename|with-filename|smart-case|multiline|only-matching|word-regexp|no-config)|--color=(?:never|auto|always))$/,
  grep: /^(?:-[inHhFvlorwcsxqEIPa]+|--(?:recursive|line-number|fixed-strings|ignore-case|count|files-with-matches|no-filename|with-filename|only-matching|word-regexp))$/,
};
const number = /^\d+$/;

function viewer(program, args, path) {
  let options = true;
  while (args.length) {
    const arg = args.shift();
    if (options && arg === "--") { options = false; continue; }
    if (options && arg.startsWith("-") && arg !== "-") {
      if (["head", "tail"].includes(program) && ["-n", "-c", "--lines", "--bytes"].includes(arg)) {
        if (!number.test(args.shift())) return false;
      } else if (program === "nl" && ["-b", "-w"].includes(arg)) {
        if (!/^(?:a|t|n|\d+)$/.test(args.shift())) return false;
      } else if (!viewers.get(program).test(arg)) return false;
    } else if (!path(arg)) return false;
  }
  return true;
}

function search(program, args, path) {
  let options = true, pattern = false, first = null;
  while (args.length) {
    const arg = args.shift();
    if (options && arg === "--") { options = false; continue; }
    if (options && arg.startsWith("-") && arg !== "-") {
      if (arg === "--files" || arg === "-e" || arg === "--regexp") {
        if (first !== null && !path(first)) return false;
        pattern = true;
      }
      if (searchFlag[program].test(arg) || /^-[ABCm]\d+$/.test(arg)) continue;
      if (/^-[ABCm]$|^--(?:max-count|context|before-context|after-context)$/.test(arg)) {
        if (!number.test(args.shift())) return false;
      } else if (program === "rg" && ["-g", "--glob", "-t", "--type", "--max-depth"].includes(arg) || ["-e", "--regexp"].includes(arg)) {
        if (!args.length) return false;
        args.shift();
      } else if (!(program === "rg" && /^--(?:glob|type)=./.test(arg))) return false;
    } else {
      if (pattern && !path(arg)) return false;
      if (!pattern) first = arg;
      pattern = true;
    }
  }
  return pattern || program === "rg";
}

function find(args, path) {
  while (args.length) {
    const arg = args.shift();
    if (["-print", "-print0", "-empty", "-a", "-o", "-not", "!", "-and", "-or", "-prune"].includes(arg)) continue;
    if (["-name", "-iname", "-path", "-ipath", "-regex", "-iregex", "-type", "-maxdepth", "-mindepth"].includes(arg)) {
      if (!args.length) return false;
      args.shift();
    } else if (arg.startsWith("-") || !path(arg)) return false;
  }
  return true;
}

function sed(args, path) {
  if (args.shift() !== "-n") return false;
  if (args[0] === "-e") args.shift();
  const address = "(?:[0-9]+|\\$|/[^/\\\\]*/)";
  const print = new RegExp(`^(?:${address}(?:,\\s*${address})?)?\\s*[pP=]$`);
  return Boolean(args.length && args.shift().split(";").every(s => print.test(s.trim()))
    && args.every(arg => !arg.startsWith("-") && path(arg)));
}

const gitFlag = /^(?:-[pwsUuMbBCR]+|-\d+|-[nU]\d+|--(?:stat|shortstat|numstat|name-only|name-status|oneline|graph|all|branches|tags|abbrev-commit|no-patch|patch|no-color|no-ext-diff|no-textconv|no-renames|cached|staged|summary|raw|relative|reverse|first-parent|no-merges|full-name|others|exclude-standard|stage|check)|--(?:max-count|unified|abbrev)=\d+|--(?:format|pretty|date|since|until)=.+)$/;

function gitRead(ws, cwd, args) {
  while (["-C", "--no-pager"].includes(args[0])) {
    if (args.shift() === "-C") {
      cwd = rooted(ws, cwd, args.shift());
      if (!cwd || !directory(cwd)) return false;
    }
  }
  if (!cwd || !inside(join(ws, "wt"), cwd) || !["show", "log", "diff", "ls-files"].includes(args.shift())) return false;
  let options = true;
  while (args.length) {
    const arg = args.shift();
    if (options && arg === "--") { options = false; continue; }
    if (options && arg.startsWith("-")) {
      if (arg === "-n") { if (!number.test(args.shift())) return false; }
      else if (!gitFlag.test(arg)) return false;
    } else if (!rooted(ws, cwd, arg)) return false;
  }
  return true;
}

export function isReadOnlyCommand(command, { ws, cwd = ws }) {
  try {
    ws = realpathSync(ws);
    const segments = parse(command);
    if (!segments) return false;
    let dir = cwd && isAbsolute(cwd) ? rooted(ws, null, cwd) : null;
    if (dir && !directory(dir)) return false;
    for (const [index, segment] of segments.entries()) {
      const [program, ...args] = segment.words.map(w => w.value);
      if (segment.expansions && (!dir || program === "cd" || program === "git" || segment.expansions.some(arg => !readExpansion(ws, dir, arg)))) return false;
      if (segment.outputs?.some(dest => dest !== "/dev/null" && !reviewerOutput(ws, dir, dest))) return false;
      if (program === "cd") {
        if (args[0] === "--") args.shift();
        if (args.length !== 1 || args[0].startsWith("-") || segment.outputs || segment.operator !== "&&"
            || index && segments[index - 1].operator !== "&&") return false;
        dir = rooted(ws, dir, args[0]);
        if (!dir || !directory(dir) || segments.slice(index + 1).some(s => s.operator && !["&&", "|"].includes(s.operator))) return false;
        continue;
      }
      if (!dir && program !== "git") return false;
      const path = value => Boolean(rooted(ws, dir, value));
      const allowed = viewers.has(program) ? viewer(program, args, path)
        : Object.hasOwn(searchFlag, program) ? search(program, args, path)
        : program === "sed" ? sed(args, path)
        : program === "find" ? find(args, path)
        : program === "git" && gitRead(ws, dir, args);
      if (!allowed) return false;
    }
    return true;
  } catch { return false; }
}
