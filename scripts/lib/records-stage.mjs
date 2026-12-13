// F-0027, D-0070
import { resolve } from "node:path";
import { authorityCut } from "./authority-cut.mjs";
import { git, gitOk, run } from "./git-plumbing.mjs";

const hookIndex = process.env.GIT_INDEX_FILE && resolve(process.env.GIT_INDEX_FILE);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function stagedTree(repo) {
  const env = { ...process.env };
  if (hookIndex) env.GIT_INDEX_FILE = hookIndex;
  const read = (...args) => run("git", ["--no-replace-objects", "-C", repo, ...args], { env });
  if (read("ls-files", "--unmerged", "-z").length) throw new Error("unmerged records entries, resolve the index first");
  const head = gitOk(repo, "--no-replace-objects", "rev-parse", "--verify", "HEAD^{commit}")
    ? git(repo, "--no-replace-objects", "rev-parse", "HEAD") : null;
  return { head, tree: read("write-tree").toString().trim() };
}

export function treeEntries(repo, revision) {
  const items = run("git", ["--no-replace-objects", "-C", repo, "ls-tree", "-r", "-z", "--full-tree", revision]);
  const map = new Map();
  for (const row of utf8.decode(items).split("\0")) {
    if (!row) continue;
    const at = row.indexOf("\t"), path = row.slice(at + 1);
    const [mode, type, sha] = row.slice(0, at).split(" ");
    map.set(path, { path, mode, sha, regular: type === "blob" && /^100(?:644|755)$/.test(mode) });
  }
  return map;
}

export function treeChanges(before, after) {
  const changes = [];
  for (const path of new Set([...before.modes.keys(), ...after.modes.keys()])) {
    const old = before.modes.get(path), next = after.modes.get(path);
    if (old?.mode !== next?.mode || old?.sha !== next?.sha) changes.push({ path, old, next });
  }
  return changes;
}

export function recordsCut(state) {
  return state.head ? authorityCut(state) : null;
}
