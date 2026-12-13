// F-0027, P-0031, D-0070
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { run } from "./git-plumbing.mjs";
import { HANDOFFS, parseHandoffs, parseUniqueJSON } from "./handoff.mjs";
import { parsePruneManifests, PRUNE_FILE_RE, resolvePrunedEntry } from "./prune-tombstones.mjs";

const oid = s => typeof s === "string" && /^[a-f0-9]{40}$/.test(s);
const regular = e => e?.mode === "100644" || e?.mode === "100755";
const same = (a, b) => regular(a) && a.mode === b?.mode && a.sha === b.sha;
const sha256 = b => createHash("sha256").update(b).digest("hex");
const need = (ok, detail) => { if (!ok) throw new Error("authorityCut: " + detail); };
const restore = detail => { throw new Error("authorityCut: restore-history: restore complete original Git history for " + detail); };
const LOOP = "loop.json";
const cache = new Map(), MAX_CACHED_CUTS = 8;

function git(repo, args, input) {
  const env = { ...process.env, GIT_GRAFT_FILE: "/dev/null", GIT_NO_LAZY_FETCH: "1", GIT_CONFIG_NOSYSTEM: "1" };
  for (const k of ["DIR", "INDEX_FILE", "WORK_TREE", "COMMON_DIR", "OBJECT_DIRECTORY", "ALTERNATE_OBJECT_DIRECTORIES", "SHALLOW_FILE"])
    delete env["GIT_" + k];
  for (const key of Object.keys(env)) if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(key)) delete env[key];
  try { return run("git", ["--no-replace-objects", "-C", repo, ...args], { input, env }); }
  catch (e) { restore(repo + " (" + e.message + ")"); }
}

function complete(repo) {
  if (git(repo, ["rev-parse", "--is-shallow-repository"]).toString().trim() !== "false") restore(repo + " (shallow)");
}

function objects(repo) {
  const found = new Map();
  function load(specs) {
    const missing = [...new Set(specs)].filter(s => !found.has(s));
    if (!missing.length) return;
    const data = git(repo, ["cat-file", "--batch"], missing.join("\n") + "\n");
    let at = 0;
    for (const spec of missing) {
      const end = data.indexOf(10, at);
      const [sha, type, size] = data.toString("ascii", at, end).split(" ");
      if (end < 0 || type !== "blob" || sha !== spec || !/^\d+$/.test(size)) restore(repo + " blob " + spec);
      const bytes = data.subarray(end + 1, end + 1 + Number(size));
      if (bytes.length !== Number(size)) restore(spec);
      found.set(spec, bytes);
      at = end + 2 + bytes.length;
    }
  }
  return { load, get(sha) { load([sha]); return found.get(sha); } };
}

function readGraph(repo, head) {
  complete(repo);
  const raw = git(repo, ["log", "--topo-order", "--reverse", "--root", "--diff-merges=first-parent",
    "--raw", "--no-abbrev", "--no-renames", "--no-ext-diff", "-z", "--format=%x01%H %ct %P", head, "--"]);
  const tokens = new TextDecoder("utf-8", { fatal: true }).decode(raw).split("\0"), commits = new Map(), paths = new Map(), blobs = objects(repo);
  let current;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i].trimStart();
    if (!token) continue;
    if (token.startsWith("\x01")) {
      const [commit, seconds, ...parents] = token.slice(1).trim().split(" ");
      if (!parents.every(p => commits.has(p))) restore(commit);
      current = { commit, time: Number(seconds) * 1000, parents, parent: parents[0] ?? null, changes: new Map() };
      commits.set(commit, current);
    } else {
      const [before, mode, , sha] = token.split(" "), path = tokens[++i];
      need(token.startsWith(":") && path && oid(sha), "invalid Git change");
      const entry = { mode, sha, added: before === ":000000", commit: current.commit };
      current.changes.set(path, entry);
      if (!paths.has(path)) paths.set(path, []);
      paths.get(path).push(entry);
    }
  }
  if (!commits.has(head)) restore(repo + " commit " + head);
  return { repo, head, paths, commits, blobs, products: new Map() };
}

let graph;
function history(repo, head) {
  if (graph?.repo !== repo || !graph.commits.has(head)) graph = readGraph(repo, head);
  const { head: query, commits, paths, blobs, products } = graph;
  function* lineage(start) {
    const seen = new Set(), stack = [start];
    while (stack.length) {
      const id = stack.pop();
      if (seen.has(id)) continue;
      yield id;
      seen.add(id);
      stack.push(...commits.get(id).parents);
    }
  }
  const visible = head === query ? commits : new Set(lineage(head));
  const includes = id => visible.has(id);
  const ancestor = (a, b = head) => includes(a) && includes(b) && (b === head || lineage(b).some(id => id === a));
  function entry(path, rev = head) {
    if (rev && !includes(rev)) restore(rev);
    if (!paths.has(path)) return null;
    for (let row = commits.get(rev); row; row = commits.get(row.parent)) {
      if (row.changes.has(path)) {
        const e = row.changes.get(path);
        return e.mode === "000000" ? null : e;
      }
    }
    return null;
  }
  const preload = entries => blobs.load(entries.filter(regular).map(e => e.sha));
  const bytes = (path, rev = head) => {
    const e = entry(path, rev);
    need(regular(e), "missing or non-regular " + path + " at " + rev);
    return blobs.get(e.sha);
  };
  const changes = path => (paths.get(path) ?? []).filter(e => includes(e.commit));
  function firstParentDates(pattern) {
    const dates = new Map();
    for (let row = commits.get(head); row; row = commits.get(row.parent))
      for (const path of row.changes.keys()) if (pattern.test(path)) dates.set(path, row.time);
    return dates;
  }
  return { repo, head, commits, paths, changes, entry, includes, ancestor, bytes, preload, firstParentDates, products, blobs };
}

export function recordsHistory({ records, revision }) {
  need(oid(revision), "expected a pinned records commit");
  const repo = realpathSync(records);
  const h = history(repo, revision);
  function snapshot(head) {
    need(h.includes(head), "snapshot outside query history");
    const modes = new Map(), seen = new Set();
    for (let row = h.commits.get(head); row; row = h.commits.get(row.parent)) {
      for (const [path, value] of row.changes) {
        if (seen.has(path)) continue;
        seen.add(path);
        if (value.mode !== "000000") modes.set(path, { path, mode: value.mode, sha: value.sha, regular: regular(value) });
      }
    }
    const entries = [...modes.values()].filter(e => e.regular).map(({ path, sha }) => ({ path, sha }));
    entries.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
    const shas = new Map(entries.map(e => [e.path, e.sha])), files = new Set(shas.keys());
    const preload = paths => h.preload(paths.map(p => modes.get(p)));
    const bytes = path => files.has(path) ? Buffer.from(h.bytes(path, head)) : null;
    const read = path => bytes(path)?.toString() ?? "";
    return { records: repo, revision: head, head, modes, entries, files, shas, preload, bytes, read };
  }
  function modified(path) {
    const rows = h.changes(path);
    return rows.some(e => !e.added || !same(rows[0], e));
  }
  function* events(matches) {
    const paths = [...h.paths.keys()].filter(matches);
    h.preload(paths.flatMap(h.changes));
    for (const { commit, parents, changes } of h.commits.values()) {
      if (!h.includes(commit)) continue;
      const changed = new Map();
      for (const [path, e] of changes) if (matches(path)) changed.set(path, e);
      if (parents.length > 1) {
        for (const path of paths) {
          if (changed.has(path)) continue;
          const value = h.entry(path, commit);
          if (parents.slice(1).some(parent => {
            const prior = h.entry(path, parent);
            return prior?.sha !== value?.sha || prior?.mode !== value?.mode;
          })) changed.set(path, value);
        }
      }
      if (changed.size) yield { commit, changes: [...changed].map(([path, e]) =>
        [path, regular(e) ? Buffer.from(h.blobs.get(e.sha)) : null]) };
    }
  }
  return { snapshot, modified, events };
}

function activation(h) {
  const changes = h.changes(LOOP);
  h.preload(changes);
  let active;
  for (const { commit, mode } of changes) {
    const { parent, parents } = h.commits.get(commit);
    let config;
    try {
      config = mode === "000000" ? {} : parseUniqueJSON(new TextDecoder("utf-8", { fatal: true }).decode(h.bytes(LOOP, commit)));
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
      if (changes.some(row => regular(row) && /authorityCut|\\u/.test(h.bytes(LOOP, row.commit).toString())))
        restore("ambiguous loop.json at " + commit);
      continue;
    }
    const cut = config?.authorityCut;
    if (active && h.ancestor(active.commit, commit)) {
      need(isDeepStrictEqual(cut, active.cut), "removed or moved authorityCut at " + commit);
      continue;
    }
    if (cut === undefined) continue;
    if (active || parents.length > 1) restore("ambiguous or forked activation " + commit);
    need(cut?.schema === "self-loop-authority/v1" && Object.keys(cut).length === 3
      && cut.records === parent && oid(cut.product), "invalid schema, records parent or product anchor at " + commit);
    active = { commit, cut: { ...cut }, product: config.product };
  }
  if (active) {
    const final = h.entry(LOOP);
    if (!final || !h.ancestor(active.commit, final.commit)) restore("forked or omitted authorityCut at " + h.head);
  }
  return active;
}

function publicationReaders(h, cut) {
  const { repo, head, paths, commits, ancestor, entry, bytes, preload } = h;
  const first = new Map();
  function firstPublication(path) {
    if (!first.has(path)) {
      const changes = h.changes(path);
      if (!changes.length) return null;
      const { commit } = changes[0], { parent, parents } = commits.get(commit);
      if (parents.length > 1 || changes.some(e => !ancestor(commit, e.commit))) restore("ambiguous first publication of " + path);
      first.set(path, Object.freeze({ commit, parent }));
    }
    return first.get(path);
  }
  const hasRecord = (path, rev = head) => same(entry(path, cut.records), entry(path, rev));
  function prefixLength(path, rev = head) {
    const old = entry(path, cut.records);
    if (!old) return 0;
    need(regular(old) && old.mode === entry(path, rev)?.mode, "changed append log mode or missing " + path);
    const prefix = bytes(path, cut.records), now = bytes(path, rev);
    need(now.subarray(0, prefix.length).equals(prefix)
      && (prefix.length === 0 || prefix.length === now.length || prefix.at(-1) === 10 || now[prefix.length] === 10),
    "changed append log prefix " + path);
    return prefix.length;
  }
  let pruned, trees;
  function archived(path, original, commit) {
    if (!pruned) {
      const files = [...paths.keys()].filter(p => PRUNE_FILE_RE.test(p) && regular(entry(p)));
      preload(files.map(p => entry(p)));
      pruned = parsePruneManifests(files, p => bytes(p).toString());
    }
    const proof = resolvePrunedEntry(pruned, path);
    if (!proof || !/^(?:evidence\/\d{4}\/(?!time-binding\/)|sealed\/judge\/\d{4}\/[^/]+(?:\/out\/|-audit\.json|\.log\.gz)|(?:plans|rounds|reviews|delegations|design)\/)/.test(path)) return false;
    if (proof.action === "prune-tree" && !trees) {
      const rows = [...pruned.values()].filter(p => p.action === "prune-tree").flatMap(p => p.allTrees ?? [p]);
      const specs = rows.filter(p => oid(p.originCommit) && ancestor(p.originCommit) && !/[\r\n]/.test(p.dirPath))
        .map(p => p.originCommit + ":" + p.dirPath);
      const data = git(repo, ["cat-file", "--batch-check"], specs.join("\n") + "\n").toString().split("\n");
      trees = new Map(specs.map((s, i) => [s, data[i].split(" ").slice(0, 2).join(" ")]));
    }
    return (proof.allTrees ?? [proof]).some(p => {
      if (!ancestor(p.originCommit) || !same(original, entry(path, p.originCommit)) && !(cut && ancestor(p.originCommit, cut.records) && ancestor(commit, p.originCommit) && regular(entry(path, p.originCommit)))) return false;
      if (p.action === "prune-tree") return !entry(path) && trees.get(p.originCommit + ":" + p.dirPath) === p.treeSha + " tree";
      const b = bytes(path, p.originCommit);
      if (b.length !== p.bytes || sha256(b) !== p.sha256) return false;
      return p.action === "compacted" ? path.endsWith("-audit.json") && original.mode === entry(path)?.mode && p.newSha256 === sha256(bytes(path))
        && p.newBytes === bytes(path).length : !entry(path);
    });
  }
  function original(path, commit = firstPublication(path)?.commit) {
    const e = entry(path, commit);
    need(commit && regular(e) && (same(e, entry(path)) || archived(path, e, commit)), "changed or unverified archived evidence " + path);
    return Buffer.from(bytes(path, commit));
  }
  let publications;
  function handoff(id) {
    publications ??= indexHandoffs(h);
    const found = publications.get(id);
    need(found, "missing original hand-off " + id);
    return structuredClone(found);
  }
  return { firstPublication, hasRecord, prefixLength, handoff, original, ancestor,
    bytesAt: (path, rev) => entry(path, rev) ? Buffer.from(bytes(path, rev)) : null,
    preload: paths => preload(paths.map(p => entry(p, firstPublication(p)?.commit))) };
}

function indexHandoffs({ repo, head, commits, ancestor }) {
  const patch = git(repo, ["log", "--reverse", "--topo-order", "--full-history", "--root", "--diff-merges=first-parent",
    "--format=%x01%H", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", "--text", "-U0", head, "--", HANDOFFS]);
  const result = new Map();
  let commit, removed;
  for (const line of new TextDecoder("utf-8", { fatal: true }).decode(patch).split("\n")) {
    if (line.startsWith("\x01")) {
      commit = line.slice(1);
      removed = new Set();
    } else if (line.startsWith("-") && !line.startsWith("--- ") && line.length > 1) {
      removed.add(parseUniqueJSON(line.slice(1)).id);
    } else if (line.startsWith("+") && !line.startsWith("+++ ") && line.length > 1) {
      const [handoff] = parseHandoffs(line.slice(1)), prior = result.get(handoff.id);
      const { parent, parents } = commits.get(commit);
      if (prior) {
        if (!ancestor(prior.commit, commit) || (!removed.has(handoff.id) && parents.length < 2))
          restore("ambiguous hand-off " + handoff.id);
      } else {
        if (parents.length > 1) restore("ambiguous hand-off publication " + handoff.id);
        result.set(handoff.id, { commit, parent, handoff });
      }
    }
  }
  return result;
}

function resolveEvidence(repo, head, product) {
  const h = history(repo, head), active = activation(h);
  const readers = publicationReaders(h, active?.cut);
  if (!active) {
    const { bytesAt, preload, original, handoff } = readers;
    return Object.freeze({ cut: null, bytesAt, preload, original, handoff });
  }
  const { cut, commit } = active;
  const location = product ?? active.product;
  need(typeof location === "string" && location.length, "missing product repository at activation");
  const dir = resolve(repo, location);
  let productRoot;
  try { productRoot = realpathSync(dir); } catch { restore("product repository " + dir); }
  need(productRoot !== repo, "records and product must be distinct repositories");
  const key = JSON.stringify([productRoot, cut.product]);
  if (!h.products.has(key)) {
    complete(dir);
    const ancestors = new Set(git(dir, ["rev-list", cut.product, "--"]).toString().trim().split("\n"));
    if (!ancestors.has(cut.product)) restore("product anchor " + cut.product);
    h.products.set(key, ancestors);
  }
  const ancestors = h.products.get(key);
  readers.activation = commit;
  readers.firstParentDates = h.firstParentDates;
  readers.hasProduct = sha => ancestors.has(sha);
  for (const [name, value] of Object.entries(readers)) Object.defineProperty(cut, name, { value });
  return Object.freeze({ cut: Object.freeze(cut), ...readers });
}

export function authorityEvidence(state) {
  const head = state?.head ?? state?.revision;
  need(oid(head) && (!state.revision || state.revision === head) && typeof state.records === "string", "expected a pinned records snapshot");
  const repo = realpathSync(state.records), product = state.product;
  const key = JSON.stringify([repo, head, product]);
  if (!cache.has(key)) {
    if (cache.size >= MAX_CACHED_CUTS) cache.delete(cache.keys().next().value);
    cache.set(key, resolveEvidence(repo, head, product));
  }
  return cache.get(key);
}

export function authorityCut(state) {
  return authorityEvidence(state).cut;
}
