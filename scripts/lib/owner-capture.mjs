// F-0027, D-0070, D-0006
import { indexOfTree } from "../records-check.mjs";
import { run } from "./git-plumbing.mjs";
import { parseUniqueJSON } from "./handoff.mjs";
import { captureOwnerText, MARKS, sha, WORDS } from "./owner-words-core.mjs";
import { appendJsonLines, commitRecords } from "./records-commit.mjs";

export const parseWords = text => text.split("\n").filter(Boolean).map(l => JSON.parse(l));

export function refreshIndex({ records, tree, read, add }) {
  const index = indexOfTree(records, tree());
  if (index !== read("INDEX.md")) add("INDEX.md", index);
}

export function appendWords(records, words, { message = null, attempts = 5 } = {}) {
  const { commit, value: added } = commitRecords(records, tx => {
    const { read, add, files } = tx;
    const old = read(WORDS);
    const known = new Map(parseWords(old).map(w => [w.id, w]));
    const fresh = [];
    for (const word of words) {
      if (known.has(word.id)) continue;
      const matches = (id, text) => {
        const prior = known.get(id);
        return prior && !prior.event && prior.source === word.source && prior.session === word.session
          && prior.text === text && Math.abs(Date.parse(prior.time) - Date.parse(word.time)) <= 2_000;
      };
      if (matches(word.occurrenceId, word.text) || matches(word.trimmedId, word.text.trim())) continue;
      known.set(word.id, word);
      fresh.push(word);
    }
    if (fresh.length) {
      add(WORDS, appendJsonLines(old, fresh));
      if (!files.has(WORDS) && files.has("INDEX.md")) refreshIndex(tx);
    }
    return { message: message ?? `owner: record ${fresh.length} word(s) verbatim`, value: fresh.length };
  }, { attempts });
  return { added, commit };
}

const requireProof = (ok, message) => { if (!ok) throw new Error(message); };

function ownerHistory(state, ...args) {
  const env = { ...process.env, GIT_GRAFT_FILE: "/dev/null", GIT_NO_LAZY_FETCH: "1" };
  const data = run("git", ["--no-replace-objects", "-C", state.records, "log", "--reverse", "--first-parent",
    "--root", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--format=%x01%H %P", ...args], { env });
  return new TextDecoder("utf-8", { fatal: true }).decode(data).split("\n");
}

const publications = new WeakMap();

export function ownerPublications(state, cut) {
  if (!publications.has(cut)) {
    const dates = cut.firstParentDates(/^(owner\/B|decisions\/D)-\d{4}\.md$/);
    publications.set(cut, dates);
  }
  return new Map(publications.get(cut));
}

const rows = text => text.split("\n").filter(Boolean);

export function publishedRows(state, cut, path) {
  const pinned = cut.bytesAt(path) ?? Buffer.alloc(0);
  const prefix = cut.prefixLength(path);
  const original = rows(pinned.subarray(0, prefix).toString());
  const log = original.map(line => ({ line, inPrefix: true }));
  if (prefix === pinned.length) return log;
  const rev = state.head ?? state.revision;
  const range = cut.records ? cut.records + ".." + rev : rev;
  const failure = "restore-history: expected unambiguous append-only history for " + path;
  let commit, parent, removed;
  for (const line of ownerHistory(state, "--text", "-U0", range, "--", path)) {
    if (line.startsWith("\x01")) {
      const ids = line.slice(1).split(" ");
      requireProof(ids.length === 2 && !removed, failure);
      [commit, parent] = ids;
    } else if (line.startsWith("-") && !line.startsWith("--- ")) {
      requireProof(!removed && line.slice(1) === log.at(-1)?.line, failure);
      removed = line.slice(1);
    } else if (line.startsWith("+") && !line.startsWith("+++ ")) {
      if (removed) {
        requireProof(line.slice(1) === removed, failure);
        removed = null;
      } else if (line.length > 1) log.push({ line: line.slice(1), commit, parent });
    }
  }
  const current = rows(pinned.toString());
  requireProof(!removed && current.length === log.length && log.every((r, i) => r.line === current[i]), failure);
  return log;
}

export function captureReader(state, cut) {
  const words = new Map();
  for (const row of publishedRows(state, cut, WORDS)) {
    const w = parseUniqueJSON(row.line);
    requireProof(!words.has(w.id), "ambiguous owner word " + w.id);
    words.set(w.id, { ...row, w });
  }
  const marks = new Map(rows(cut.bytesAt(MARKS)?.toString() ?? "").map(line => {
    const m = parseUniqueJSON(line);
    return [m.id, m];
  }));
  const dates = ownerPublications(state, cut);
  return (id, batch, at) => {
    const { w, commit, parent } = words.get(id) ?? {};
    requireProof(/^W-[a-f0-9]{10}$/.test(id) && w && commit && parent && batch.commit && cut.ancestor(batch.commit, parent)
      && cut.ancestor(commit, at) && Date.parse(w.time) >= dates.get(batch.file), "unknown, pending or predating capture " + id + " for " + batch.id);
    requireProof(["claude", "codex", "antigravity"].includes(w.source) && typeof w.session === "string" && w.session.trim()
      && typeof w.time === "string" && !w.pending && w.confirmed !== false && w.status !== "pending"
      && (!w.origin || w.origin === "human") && w.human !== false && marks.get(id)?.as !== "not-owner"
      && typeof w.text === "string" && w.text.trim() && captureOwnerText(w.text, { human: true }) === w.text
      && w.sha256 === sha(w.text), "invalid human capture " + id);
    return { word: id, words: w.text, wordSha256: w.sha256, sourceCommit: commit };
  };
}
