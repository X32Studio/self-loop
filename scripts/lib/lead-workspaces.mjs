// F-0027, D-0070, D-0072
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { ANTIGRAVITY_ARRAY_PATH_KEYS, ANTIGRAVITY_SCALAR_PATH_KEYS } from "./antigravity.mjs";
import { canonical } from "./path-canonical.mjs";
import { LOOP } from "./registry.mjs";

export function configuredRoots(records) {
  const workspaces = [], products = [];
  for (const dir of records) {
    let cfg;
    try { cfg = JSON.parse(readFileSync(join(dir, LOOP), "utf8")); } catch { continue; }
    for (const [key, roots] of [["workDir", workspaces], ["product", products]])
      if (typeof cfg?.[key] === "string" && cfg[key]) roots.push(resolve(dir, cfg[key]));
  }
  return { workspaces, products };
}

function destinations(args, paths) {
  const add = value => {
    if (typeof value !== "string" || !value.trim()) throw new Error("expected a structured destination path");
    paths.add(/^file:/i.test(value.trim()) ? fileURLToPath(value.trim()) : value);
  };
  for (const key of ANTIGRAVITY_SCALAR_PATH_KEYS) if (args[key] != null) add(args[key]);
  for (const key of ANTIGRAVITY_ARRAY_PATH_KEYS) if (args[key] != null) {
    if (!Array.isArray(args[key])) throw new Error("expected an array of destination paths");
    for (const item of args[key]) add(item);
  }
  for (const edits of [args.edits, args.changes]) if (Array.isArray(edits)) for (const edit of edits) destinations(edit, paths);
  if (args.changes && !Array.isArray(args.changes) && typeof args.changes === "object")
    for (const [key, change] of Object.entries(args.changes)) {
      add(key);
      if (change?.move_path) add(change.move_path);
    }
}

function physicalPath(base, file) {
  const parts = file.split(sep).reverse();
  let dir = isAbsolute(file) ? sep : base, links = 0;
  while (parts.length) {
    const part = parts.pop();
    if (!part || part === ".") continue;
    if (part === "..") { dir = dirname(dir); continue; }
    const next = join(dir, part);
    let stat;
    try { stat = lstatSync(next, { throwIfNoEntry: false }); }
    catch (e) { if (e.code !== "ENOTDIR") throw e; }
    if (!stat?.isSymbolicLink()) { dir = next; continue; }
    if (++links > 40) throw new Error("too many symbolic links in destination");
    const target = readlinkSync(next);
    if (isAbsolute(target)) dir = sep;
    parts.push(...target.split(sep).reverse());
  }
  return canonical(dir);
}

export function writeTargets(args, cwd, home) {
  const paths = new Set();
  destinations(args, paths);
  return [...paths].map(file => {
    const expanded = file.replace(/^~(?=\/|$)/, () => home);
    if (!isAbsolute(expanded) && !cwd) throw new Error('relative write path "' + file + '" requires hook cwd');
    const base = /^file:/i.test(cwd) ? fileURLToPath(cwd) : cwd ?? sep;
    const raw = resolve(base, expanded);
    const path = physicalPath(canonical(base), expanded);
    return { raw, path, normalized: canonical(raw) };
  });
}
