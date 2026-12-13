// F-0027, D-0071, D-0072, D-0073
import { Module } from "node:module";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

export function eventDirectory(value) {
  if (value == null) return undefined;
  try { return value.startsWith("file:") ? fileURLToPath(value) : value; } catch { return ""; }
}

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const nonempty = value => typeof value === "string" && value.trim().length > 0;
const requireProof = ok => { if (!ok) throw new Error("unresolved Codex action"); };

let parser;
function statements(source) {
  if (!parser) {
    const mod = new Module("self-loop-acorn");
    mod._compile(process.binding("natives")["internal/deps/acorn/acorn/dist/acorn"], "self-loop-acorn.cjs");
    parser = mod.exports;
  }
  return parser.parse(source, { ecmaVersion: "latest", sourceType: "module" }).body;
}

const opaque = Symbol("runtime data");
const identifier = node => node.type === "Identifier" ? node.name : null;
const plain = value => ["string", "number"].includes(typeof value);
const dynamicOptions = { cmd: opaque, workdir: opaque, chars: opaque };
const restricted = new Set(["tools", "globalThis", "eval", "Function", "global", "window", "self"]);
const helper = value => typeof value === "function";

function actions(source, stored, priorCommand) {
  const result = [];
  let bindings = new Map();
  function bind(id, value) {
    if (id.type === "AssignmentPattern") {
      const preset = read(id.right);
      return bind(id.left, value === undefined ? preset : value);
    }
    if (identifier(id)) bindings.set(id.name, value);
    else read(id);
  }
  function block(nodes) {
    let value;
    for (const node of nodes) value = read(node);
    return value;
  }
  function closure(node) {
    const scope = bindings;
    let state = 0;
    return args => {
      if (state) { state = 2; return opaque; }
      const outer = bindings, before = result.length;
      bindings = new Map(scope);
      state = 1;
      node.params.forEach((id, i) => bind(id, args[i]));
      const value = read(node.body);
      requireProof(state === 1 || result.length === before);
      state = 0;
      bindings = outer;
      return value;
    };
  }
  function tool(fn, args) {
    requireProof(!fn.computed && !fn.optional && args.length === 1);
    const arg = args[0], name = identifier(fn.property);
    if (name === "write_stdin") {
      requireProof(object(arg) && arg.session_id != null && arg.chars === "" && (priorCommand || result.some(a => "command" in a)));
    } else if (name === "exec_command") {
      requireProof(arg === opaque || object(arg) && !("command" in arg || "cwd" in arg));
      const command = arg === opaque ? opaque : arg.cmd;
      requireProof(command === opaque || nonempty(command));
      result.push({ command, cwd: arg === opaque ? opaque : arg.workdir });
    } else {
      requireProof(name === "apply_patch" && (arg === opaque || nonempty(arg)));
      result.push({ patch: arg });
    }
    return opaque;
  }
  function call(node) {
    const fn = node.callee, name = identifier(fn);
    if (name === "eval") {
      const arg = node.arguments[0];
      requireProof(node.arguments.length === 1 && arg.type === "CallExpression" && identifier(arg.callee) === "load");
      const code = read(arg);
      requireProof(nonempty(code));
      return block(statements(code));
    }
    if (fn.type === "MemberExpression" && identifier(fn.object) === "tools") {
      requireProof(!node.optional);
      return tool(fn, node.arguments.map(read));
    }
    const method = fn.type === "MemberExpression";
    const target = read(method ? fn.object : fn);
    const key = method && (fn.computed ? read(fn.property) : identifier(fn.property));
    requireProof(key !== "constructor" && !(method && helper(target)));
    const args = node.arguments.map(read);
    if (name === "store") {
      const [key, value] = args;
      if (typeof key === "string") stored.set(key, helper(value) ? opaque : value);
      else stored.clear();
    } else if (name === "load") return stored.has(args[0]) ? stored.get(args[0]) : opaque;
    else if (helper(target) && !method) return target(args);
    else if (method && object(target) && helper(target[key])) return target[key](args);
    else if (Array.isArray(target) && ["map", "forEach"].includes(key) && helper(args[0]))
      return target.map((value, i) => args[0]([value, i]));
    else for (const arg of args) if (helper(arg)) dataOnly(() => arg([]));
    return opaque;
  }
  function dataOnly(visit) {
    const before = result.length;
    visit();
    requireProof(before === result.length);
    return opaque;
  }
  function children(node) {
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach(read);
      else if (child?.type) read(child);
    }
    return opaque;
  }
  function read(node) {
    if (!node) return opaque;
    switch (node.type) {
      case "AwaitExpression": case "ReturnStatement": return read(node.argument);
      case "ExpressionStatement": return read(node.expression);
      case "BlockStatement": return block(node.body);
      case "Literal": return node.regex ? opaque : node.value;
      case "Identifier":
        requireProof(!restricted.has(node.name));
        return bindings.has(node.name) ? bindings.get(node.name) : opaque;
      case "AssignmentExpression": {
        const value = read(node.right), id = identifier(node.left);
        if (id) bindings.set(id, node.operator === "=" ? value : opaque);
        else if (node.left.type === "MemberExpression") {
          const obj = read(node.left.object);
          const key = node.left.computed ? read(node.left.property) : identifier(node.left.property);
          if (object(obj) && plain(key)) obj[key] = opaque;
          else if (object(obj)) Object.assign(obj, dynamicOptions);
        } else read(node.left);
        return opaque;
      }
      case "VariableDeclaration":
        for (const { id, init } of node.declarations) bind(id, read(init));
        return opaque;
      case "FunctionDeclaration": return bind(node.id, closure(node));
      case "ArrowFunctionExpression": case "FunctionExpression": return closure(node);
      case "CallExpression": return call(node);
      case "MemberExpression": {
        const value = read(node.object), key = node.computed ? read(node.property) : identifier(node.property);
        return object(value) && plain(key) && Object.hasOwn(value, key) ? value[key] : opaque;
      }
      case "ArrayExpression": return node.elements.map(read);
      case "ObjectExpression": {
        const obj = Object.create(null);
        for (const prop of node.properties) {
          if (prop.type === "SpreadElement") {
            const extra = read(prop.argument);
            if (object(extra)) Object.assign(obj, extra);
            else Object.assign(obj, dynamicOptions);
          } else {
            const key = prop.computed ? read(prop.key) : identifier(prop.key) ?? prop.key.value;
            const value = read(prop.value);
            if (plain(key)) obj[key] = value;
            else Object.assign(obj, dynamicOptions);
          }
        }
        return obj;
      }
      case "BinaryExpression": {
        const left = read(node.left), right = read(node.right);
        return node.operator === "+" && plain(left) && plain(right) ? left + right : opaque;
      }
      case "TemplateLiteral": {
        const values = node.expressions.map(read);
        if (!values.every(plain)) return opaque;
        return node.quasis.map((part, i) => part.value.cooked + (values[i] ?? "")).join("");
      }
      case "ForOfStatement": {
        const values = read(node.right);
        if (!Array.isArray(values)) return dataOnly(() => read(node.body));
        const id = node.left.declarations?.[0].id ?? node.left;
        for (const value of values) { bind(id, value); read(node.body); }
        return opaque;
      }
      case "IfStatement": case "ConditionalExpression": case "WhileStatement": case "ForStatement":
      case "DoWhileStatement": case "ForInStatement": case "SwitchStatement":
        return dataOnly(() => children(node));
      default: return children(node);
    }
  }
  block(statements(source));
  return result;
}

function directory(value, base) {
  const path = eventDirectory(value) ?? base;
  if (path == null) return null;
  requireProof(nonempty(path) && !path.includes("\0") && !path.split("/").includes(".."));
  requireProof(isAbsolute(path) || base && isAbsolute(base));
  return resolve(base ?? "/", path);
}

function patchTargets(patch) {
  const lines = patch.trim().split(/\r?\n/);
  requireProof(lines.shift() === "*** Begin Patch" && lines.pop() === "*** End Patch");
  const targets = [];
  for (const line of lines) {
    if (!line.startsWith("***")) continue;
    const header = /^\*\*\* (Add|Delete|Update) File: (.+)$/.exec(line);
    if (header) targets.push({ path: header[2].trim(), type: header[1].toLowerCase() });
    else if (line.startsWith("*** Move to: ")) {
      const target = targets.at(-1);
      requireProof(target?.type === "update" && !target.move_path);
      target.move_path = line.slice("*** Move to: ".length).trim();
    } else requireProof(line === "*** End of File");
  }
  requireProof(targets.length);
  return targets;
}

function samePatch(patch, changes, base, cwd) {
  const targets = patchTargets(patch);
  const entries = Array.isArray(changes) ? changes.map(c => [c.path, c]) : Object.entries(changes);
  const pathKey = (path, dir) => {
    requireProof(nonempty(path) && !path.split("/").includes("..") && (isAbsolute(path) || dir));
    return resolve(dir ?? "/", path);
  };
  const expected = new Map(targets.map(t => [pathKey(t.path, base), t]));
  requireProof(expected.size === targets.length && entries.length === targets.length);
  for (const [path, change] of entries) {
    const key = pathKey(path, cwd), target = expected.get(key);
    const move = change.move_path ?? change.movePath;
    requireProof(target && (!change.type || target.type === change.type));
    requireProof(change.move_path == null || change.movePath == null || change.move_path === change.movePath);
    requireProof(move == null ? !target.move_path : pathKey(move, cwd) === pathKey(target.move_path, base));
    expected.delete(key);
  }
}

function match(expected, observed, base) {
  requireProof(expected.length === observed.length);
  const commands = observed.filter(i => i.type === "command_execution");
  const patches = observed.filter(i => i.type === "file_change");
  const requests = expected.filter(a => "command" in a);
  const unknowns = a => Number(a.command === opaque) + Number(a.cwd === opaque);
  for (const action of requests.sort((a, b) => unknowns(a) - unknowns(b))) {
    const index = commands.findIndex(item =>
      (action.command === opaque || action.command === item.command) &&
      (action.cwd === opaque || directory(action.cwd, base) === directory(item.cwd, base)));
    requireProof(index >= 0);
    commands.splice(index, 1);
  }
  for (const { patch } of expected.filter(a => "patch" in a)) {
    const item = patches.shift();
    requireProof(item);
    if (patch !== opaque) samePatch(patch, item.changes, base, directory(item.cwd, base));
  }
}

function consistentStart(start, item) {
  return start.type === item.type && ["command", "changes", "call_id"].every(k => start[k] == null || isDeepStrictEqual(start[k], item[k]))
    && (start.cwd == null || eventDirectory(start.cwd) === eventDirectory(item.cwd));
}

export function verifyEnvelopes(rows, items, calls, sessionCwd) {
  const invalid = [], seen = new Set(), started = new Map(), direct = new Map();
  const envelopes = new Set([...calls.values()].filter(c => c.name === "exec" && c.type === "custom_tool_call").map(c => c.call_id));
  const base = eventDirectory(sessionCwd);
  const stored = new Map();
  let open = null, priorCommand = false;
  for (const row of rows) {
    const p = row.payload;
    if (row.type === "response_item" && p?.type === "custom_tool_call" && p.name === "exec") {
      if (open) invalid.push("exec");
      open = { call: p, items: [] };
    } else if (row.type === "response_item" && p?.type === "custom_tool_call_output" && envelopes.has(p.call_id)) {
      if (open?.call.call_id !== p.call_id) { invalid.push("exec"); continue; }
      try {
        requireProof(nonempty(p.call_id) && typeof open.call.input === "string");
        match(actions(open.call.input, stored, priorCommand), open.items, base);
        priorCommand ||= open.items.some(item => item.type === "command_execution");
      } catch { invalid.push("exec"); }
      open = null;
    } else if (row.type === "event_msg" && p?.type === "item_started" && ["CommandExecution", "FileChange"].includes(p.item?.type)) {
      const id = p.item.id ?? p.item.call_id;
      if (started.has(id) || seen.has(id)) invalid.push("duplicate_item");
      started.set(id, { item: p.item, open });
    } else if (items.has(row)) {
      const item = items.get(row), id = p.item.id ?? p.item.call_id;
      if (id != null && (!nonempty(id) || seen.has(id))) invalid.push("duplicate_item");
      seen.add(id);
      const start = started.get(id);
      if (start && (start.open !== open || !consistentStart(start.item, p.item))) invalid.push("conflicting_item");
      if (/^(?:pending|running|in_?progress)$/i.test(p.item.status)) invalid.push("unfinished_item");
      started.delete(id);
      const link = p.item.call_id ?? id;
      if (open) {
        if (!nonempty(id) || !nonempty(link) || [id, link].some(key => calls.has(key) && key !== open.call.call_id)) invalid.push("exec");
        open.items.push(item);
      } else if (calls.has(link) && !envelopes.has(link)) {
        if (direct.has(link)) invalid.push("duplicate_item");
        direct.set(link, item);
      } else if (envelopes.size || calls.has(id)) invalid.push("unclaimed_item");
    }
  }
  if (open) invalid.push("exec");
  if (started.size) invalid.push("unfinished_item");
  for (const [id, item] of direct) {
    const call = calls.get(id);
    try {
      const args = JSON.parse(call.arguments);
      requireProof(call.type === "function_call" && object(args) && item.type === "command_execution");
      match([{ command: args.cmd ?? args.command, cwd: args.workdir ?? args.cwd }], [item], base);
    } catch { invalid.push(call.name); }
  }
  return invalid;
}

const operationFields = new Set(["item", "callid", "tool", "toolname", "arguments", "cmd", "command", "changes", "patch", "movepath", "invocation", "calls", "actions", "argv", "chars"]);
const actionTag = /(?:toolcall|tooluse|functioncall|commandexecution|execcommand|applypatch|patchapply|filechange|websearch|shellcommand|toolinvocation|itemcompleted|itemstarted|mcpaction|readfile|writefile|writestdin|terminalinteraction|shelltool|mcpinvoke|fileread|filewrite)/;
const tag = key => String(key).toLowerCase().replace(/[_ .-]/g, "");

export function inertMetadata(row) {
  const p = row.payload, declarations = row.type === "response_item" && p?.type === "additional_tools";
  const wrapper = row.type === "event_msg" && ["item_started", "item_completed"].includes(p?.type);
  if (!object(p)) return false;
  if (declarations && (p.role !== "developer" || !Array.isArray(p.tools))) return false;
  const pending = [row], schemas = new Set(), properties = new Set();
  while (pending.length) {
    const entry = pending.pop();
    for (const [key, value] of Object.entries(entry)) {
      if (properties.has(entry)) {
        if (object(value)) { schemas.add(value); pending.push(value); }
        continue;
      }
      const field = tag(key);
      if (wrapper && entry === p && key === "type") continue;
      if (wrapper && entry === p && key === "item") { pending.push(value); continue; }
      if (operationFields.has(field) || actionTag.test(field)) return false;
      if (["type", "kind", "event"].includes(field) && typeof value === "string" && actionTag.test(tag(value))) return false;
      if (["input", "output"].includes(field) && typeof value !== "number") return false;
      if (declarations && ["parameters", "input_schema"].includes(key) && object(value)) schemas.add(value);
      if (schemas.has(entry) && key === "properties" && object(value)) properties.add(value);
      if (value && typeof value === "object") pending.push(value);
    }
  }
  return true;
}
