#!/usr/bin/env node
// D-0015, D-0016, D-0064, D-0067, F-0015, F-0016, F-0020, F-0021, P-0024, P-0025, R-0055-judge-frame-hygiene, R-0060-judge-frame-doc-system
import { recordsCut, stagedTree, treeChanges } from "./lib/records-stage.mjs";
import "./lib/unbind-git.mjs";
import { authorityCommand, authorityProblems, checkAuthorityState } from "./lib/authority-check.mjs";
import { decisionState } from "./lib/decision-proof.mjs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cli, need, parseArgs, UsageError } from "./lib/args.mjs";
import { ANSWERS, parseEvents, replacementProblems } from "./decisions.mjs";
import { HANDOFFS, LEAD_PATCH_ROLE, parseHandoffs } from "./lib/handoff.mjs";
import { BLUEPRINT, FEATURE_EVENTS, FEATURE_FILE, inspectBlueprint, renderBlueprint } from "./lib/blueprint.mjs";
import { blueprintAlarms, ownerAlarms } from "./lib/blueprint-alarms.mjs";
import { rowReceiptProblem } from "./lib/ci-receipt.mjs";
import { gitOk } from "./lib/git-plumbing.mjs";
import { BAR, judgeBarFindings } from "./lib/judge-bar.mjs";
import { INTAKE, ownerWordAccounting } from "./lib/owner-intake.mjs";
import { MARKS, WORDS } from "./lib/owner-words.mjs";
import { parsePruneManifests, resolvePrunedEntry, verifyPruneTombstones } from "./lib/prune-tombstones.mjs";
import { recordsSnapshot } from "./lib/records-commit.mjs";
import { isPrunableDesignPath, isPrunableHistoryPath, isPrunablePath, pruneAndCompactRecords } from "./lib/records-prune.mjs";
import { ssotRecordsFindings } from "./lib/ssot.mjs";
import { parseWindows, WINDOWS } from "./lib/window-state.mjs";
import { parseRows, TRAJECTORY } from "./trajectory.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_LAYOUT = join(here, "..", "RECORDS.md");
export const PUBLIC_KINDS = ["Purpose", "Decisions", "Design", "Blueprint", "Rounds", "Hand-offs", "Trajectory",
  "Windows", "Owner batches", "Owner answers", "Interventions", "Lessons", "Research", "Plan"];
export const isPublicKind = kind => kind !== "Rounds" && PUBLIC_KINDS.includes(kind);
const gitEnv = () => ({ GIT_TERMINAL_PROMPT: "0", ...process.env });
const QUOTED = new Set(["Backtests", "Evidence", "Blueprint evidence", "Sealed", "Index", "Blueprint view"]);
const SUPERSESSION_KINDS = new Set(["Purpose", "Decisions", "Plan"]);
const JSONL = /\.jsonl$/i;
const TEXT = /\.(md|tsv|json|txt|mjs|js|ts|ya?ml)$/i;
const INVALID_STAGED_PATH = /["\x00-\x1f]|^\s|\s$/;

function templateSource(template, { anchored }) {
  let source = "";
  const re = /<NNNN>|NNNN|<([a-z]+)>|[.*+?^${}()|[\]\\]|[^]/g;
  for (const m of template.matchAll(re)) {
    if (m[0] === "NNNN" || m[0] === "<NNNN>") source += anchored ? "(?<n>\\d{4})" : "\\d{4}";
    else if (m[1]) source += anchored ? `(?<${m[1]}>[^/]+)` : "[a-z](?:[a-z0-9-]*[a-z0-9])?";
    else if (/[.*+?^${}()|[\]\\]/.test(m[0])) source += `\\${m[0]}`;
    else source += m[0];
  }
  if (anchored && template.endsWith("/")) source += ".+";
  return source;
}

export function parseLayout(recordsMd, extraKinds = []) {
  const rows = [];
  let inTable = false;
  for (const line of recordsMd.split("\n")) {
    if (/^\|\s*Kind\s*\|\s*Path\s*\|/.test(line)) { inTable = true; continue; }
    if (!inTable) continue;
    if (!line.startsWith("|")) break;
    const cells = line.split("|").slice(1, -1).map(c => c.trim());
    if (/^-+$/.test(cells[0])) continue;
    rows.push({ kind: cells[0], path: cells[1], changes: cells[3] ?? "", citedAs: cells[4] ?? "" });
  }
  const repoRow = rows.find(row => row.kind === "Repository");
  if (repoRow && !repoRow.path.includes("`.githooks/pre-commit`")) repoRow.path += ", `.githooks/pre-commit`";
  if (!rows.some(row => row.kind === "Prune")) rows.push({ kind: "Prune", path: "`prune/PR-NNNN.md`", changes: "immutable", citedAs: "`PR-NNNN`" });
  for (const extra of extraKinds) {
    const path = `\`${extra.path}\``;
    const native = rows.findIndex(row => row.kind === extra.kind && row.path === path);
    if (native !== -1) rows.splice(native, 1);
    rows.push({ kind: extra.kind, path, changes: extra.changes ?? "", citedAs: extra.citedAs ? `\`${extra.citedAs}\`` : "", settlesOwnerWords: extra.settlesOwnerWords === true });
  }
  if (!rows.length) throw new Error("no layout table found (a row starting with | Kind | Path |)");
  return rows.map(({ kind, path, changes, citedAs, settlesOwnerWords }) => {
    const paths = [...path.matchAll(/`([^`]+)`/g)].map(m => m[1]);
    const cite = [...citedAs.matchAll(/`([^`]+)`/g)].map(m => m[1]).find(c => !c.includes("/"));
    return {
      kind, paths, settlesOwnerWords,
      changes: /append-only/i.test(changes) ? "append-only" : /immutable/i.test(changes) ? "immutable" : "editable",
      matchers: paths.map(p => new RegExp(`^${templateSource(p, { anchored: true })}$`)),
      cite, idPattern: cite && paths.some(p => !JSONL.test(p)) ? templateSource(cite, { anchored: false }) : null,
    };
  });
}

const recordId = (cite, m) => cite ? cite.replace(/<NNNN>|NNNN/, m.groups?.n ?? "")
  .replace(/<([a-z]+)>/g, (_, name) => m.groups?.[name] ?? "") : null;

export function classify(layout, path, { citeLogs = false } = {}) {
  for (const kind of layout) for (const matcher of kind.matchers) {
    const m = matcher.exec(path);
    if (!m) continue;
    const id = !citeLogs && JSONL.test(path) ? null : recordId(kind.cite, m);
    const record = { kind: kind.kind, id, changes: kind.changes };
    if (kind.settlesOwnerWords) record.settlesOwnerWords = true;
    return record;
  }
  return null;
}

export function listFiles(repo, { untracked = false } = {}) {
  if (existsSync(join(repo, ".git"))) {
    const out = execFileSync("git", ["-C", repo, "ls-files", "-z", ...(untracked ? ["--others", "--exclude-standard"] : ["--cached"])], { encoding: "utf8", env: gitEnv(), maxBuffer: 1 << 28 });
    return [...new Set(out.split("\0").filter(Boolean))].filter(p => existsSync(join(repo, p))).sort();
  }
  const files = [];
  const walk = dir => {
    for (const name of readdirSync(join(repo, dir))) {
      if (name === ".git") continue;
      const rel = dir ? `${dir}/${name}` : name;
      if (statSync(join(repo, rel)).isDirectory()) walk(rel); else files.push(rel);
    }
  };
  walk("");
  return files.sort();
}

const WORD_ID = "W-[0-9a-f]{10}";
const wordCitation = new RegExp(`(?<![\\w-])${WORD_ID}(?![\\w-])`, "g");
const wordList = new RegExp(`^${WORD_ID}(?:[, \\t]+${WORD_ID})*$`);
const wordIds = text => text.matchAll(wordCitation);
const DISTILLATIONS = new Set(["Purpose", "Decisions", "Blueprint", "Interventions", "Lessons"]);
const ownerCitation = (path, record) => TEXT.test(path) && (DISTILLATIONS.has(record?.kind) || record?.settlesOwnerWords === true);

function ownerWordState(snap, citations, hasRecord) {
  const cited = new Set();
  for (const text of citations) for (const match of wordIds(text)) cited.add(match[0]);
  return ownerWordAccounting(snap, { cited, hasRecord });
}

const idRegexOf = layout => new RegExp(`(?<![\\w-])(?:${layout.filter(k => k.idPattern).map(k => k.idPattern).join("|")})(?![\\w-])`, "g");
const OWNER_EXTRA = path => path === HANDOFFS || path === ANSWERS || path === "loop.json" || /^owner\/B-\d{4}\.md$/.test(path);

export function ownerTree(repo, rev = "HEAD", { extra = () => false } = {}) {
  const snap = typeof repo === "string" ? recordsSnapshot(repo, rev, { commit: true }) : repo;
  const layout = parseLayout(readFileSync(DEFAULT_LAYOUT, "utf8"), snap.files.has("records.json") ? JSON.parse(snap.read("records.json")).extraKinds : []);
  const classified = snap.entries.map(f => ({ ...f, record: classify(layout, f.path) }));
  const ids = new Map(classified.filter(f => f.record?.id).map(f => [f.record.id, f.path]));
  const interventions = classified.filter(f => f.record?.kind === "Interventions" && TEXT.test(f.path));
  const selected = classified.filter(f => f.path === WORDS || f.path === MARKS || f.path === INTAKE || ownerCitation(f.path, f.record) || f.record?.kind === "Interventions" || extra(f.path));
  snap.preload(selected.map(f => f.path));
  const citations = selected.filter(f => f.path !== WORDS && f.path !== MARKS && ownerCitation(f.path, f.record)).map(f => snap.read(f.path));
  const state = ownerWordState(snap, citations, id => ids.has(id));
  return { ...state, rev: snap.head, layout, ids, read: snap.read, interventions: interventions.map(f => ({ path: f.path, id: f.record.id, text: snap.read(f.path) })) };
}

// SL-01
export const openWords = (repo, rev = "HEAD") => ownerTree(repo, rev).open;

export function ownerRecords(repo, rev = "HEAD") {
  const tree = ownerTree(repo, rev, { extra: OWNER_EXTRA });
  const raised = raisedFirstFindings({ interventions: tree.interventions, states: tree.states, ids: tree.ids,
    idRegex: idRegexOf(tree.layout), firstCommit: firstCommits(repo, tree.rev) });
  return { ...tree, raised };
}

const RAISED_FIRST = /^raised-first:[ \t]*(.*)$/gm;

export function interventionClaim(text, idRegex) {
  const words = [...new Set([...wordIds(text)].map(w => w[0]))];
  const value = [...text.matchAll(RAISED_FIRST)].at(-1)?.[1].trim();
  if (value === undefined) return { words, value, named: undefined };
  if (/^no(?![\p{L}\p{N}_-])/iu.test(value)) return { words, value, named: null };
  return { words, value, named: [...new Set([...value.matchAll(idRegex)].map(m => m[0]))] };
}

// F-0011, R-0008-judge-mechanisms, design/generative-engine.md#intervention-dispositions
export const RUNGS = Object.freeze(["construction", "hard gate", "screening predicate", "question bank", "owner-only"]);
const RUNG_LINE = /^rung:[ \t]*(.*)$/gm;
const CARRIED_BY_LINE = /^carried-by:[ \t]*(.*)$/gm;

export function interventionDisposition(text) {
  const given = [...text.matchAll(RUNG_LINE)].at(-1)?.[1].trim();
  const carriedBy = [...text.matchAll(CARRIED_BY_LINE)].at(-1)?.[1].trim();
  const rung = given === undefined ? null : given.toLowerCase().replace(/\s+/g, " ");
  const problems = [];
  if (given === undefined) problems.push("no rung: line");
  else if (!given) problems.push("its rung: line is blank");
  else if (!RUNGS.includes(rung)) problems.push(`rung "${given}" is not one of ${RUNGS.join(", ")}`);
  if (carriedBy === undefined) problems.push("no carried-by: line");
  else if (!carriedBy) problems.push("its carried-by: line is blank");
  else if (/^none(?![\p{L}\p{N}_-])/iu.test(carriedBy) && !carriedBy.replace(/^none[\s:—–-]*/iu, "").trim())
    problems.push("carried-by: none gives no reason why no mechanism can carry it");
  return { rung: RUNGS.includes(rung) ? rung : given ?? null, carriedBy: carriedBy ?? null, disposed: !problems.length, problems };
}

function firstCommits(repo, rev = "HEAD") {
  const cache = new Map();
  try {
    rev = execFileSync("git", ["-C", repo, "rev-parse", "--verify", `${rev}^{commit}`],
      { encoding: "utf8", env: gitEnv(), stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (execFileSync("git", ["-C", repo, "rev-parse", "--is-shallow-repository"],
      { encoding: "utf8", env: gitEnv(), stdio: ["ignore", "pipe", "ignore"] }).trim() === "true") return () => undefined;
  } catch { return () => undefined; }
  return path => {
    if (!cache.has(path)) {
      let found;
      try {
        const line = execFileSync("git", ["-C", repo, "log", "--reverse", "--full-history", "--no-renames", "--diff-filter=A", "--format=%H %ct", rev, "--", path],
          { encoding: "utf8", env: gitEnv(), stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 28 }).split("\n")[0].trim();
        found = line ? { sha: line.split(" ")[0], time: Number(line.split(" ")[1]) } : null;
      } catch { found = undefined; }
      cache.set(path, found);
    }
    return cache.get(path);
  };
}

const iso = seconds => new Date(seconds * 1000).toISOString().replace(".000Z", "Z");

export function raisedFirstFindings({ interventions, states, ids, idRegex, firstCommit }) {
  const failures = [], screening = [], claims = new Map();
  const words = new Map(states.map(s => [s.word.id, s.word]));
  for (const { path, id, text } of interventions) {
    const claim = interventionClaim(text, idRegex);
    const linked = states.filter(s => s.mark?.as === "direction" && s.mark.intervention === id).map(s => s.word.id);
    const cited = [...new Set([...claim.words, ...linked])];
    const problems = [];
    const fail = detail => { problems.push(detail); failures.push({ rule: "raised-first", path, detail }); };
    const screen = detail => screening.push({ rule: "raised-first", path, detail });
    claims.set(id, { ...claim, cited, problems, verified: false });
    if (claim.named === undefined) { screen(`${id} has no raised-first: line (a record ID, or no)`); continue; }
    if (claim.named === null) continue;
    if (!claim.named.length) { fail(`raised-first: ${claim.value} names no record ID; name the record that raised it first, or write no`); continue; }
    const compared = cited.filter(w => words.has(w) && Number.isFinite(Date.parse(words.get(w).time)));
    for (const w of cited) if (!words.has(w)) screen(`${id} cites ${w}, which ${WORDS} does not hold; raised-first is not checked against its capture time`);
    for (const w of cited) if (words.has(w) && !Number.isFinite(Date.parse(words.get(w).time)))
      screen(`${id} cites ${w} with an unreadable capture time; raised-first cannot be verified`);
    if (!compared.length) screen(`${id} names ${claim.named.join(", ")} as raised first but has no cited or marked word with a known capture time`);
    let unread = false;
    for (const named of claim.named) {
      if (!ids.has(named)) { fail(`raised-first: names ${named}, which no record carries`); continue; }
      const first = firstCommit(ids.get(named));
      if (first === undefined) { unread = true; screen(`the history of ${ids.get(named)} cannot be read, so raised-first: ${named} is not checked`); continue; }
      if (first === null) { fail(`raised-first: ${named} (${ids.get(named)}) has no commit, so it was not on record before the owner's words`); continue; }
      for (const w of compared) {
        const word = words.get(w);
        if (!(first.time * 1000 < Date.parse(word.time)))
          fail(`raised-first: ${named} was first committed at ${iso(first.time)} (${first.sha.slice(0, 12)}), not before ${w} (captured ${word.time})`);
      }
    }
    claims.get(id).verified = !problems.length && !unread && compared.length > 0 && compared.length === cited.length;
  }
  return { failures, screening, claims };
}

function checkOwnerWords(repo, records, texts, read, has, ids, failures, screening) {
  let state;
  try {
    state = has.has(INTAKE) && existsSync(join(repo, ".git")) ? ownerTree(repo)
      : ownerWordState({ read: path => has.has(path) ? read(path) : "" },
        records.filter(r => ownerCitation(r.path, r)).map(r => texts.get(r.path)), id => ids.has(id));
  }
  catch (e) {
    screening.push({ rule: "owner-word-log", path: WORDS, detail: `could not check the owner ledgers: ${e.message}` });
    return null;
  }
  const known = new Set(state.words.map(w => w.id));
  for (const { word, mark, settled, intake } of state.states) {
    if (settled) continue;
    screening.push({ rule: "open-owner-word", path: WORDS, detail: mark?.as === "direction"
      ? `${word.id} is a direction word; its intervention ${mark.intervention} is not recorded`
      : intake ? `${word.id} intake recorded, awaiting a captured ruling or mark` : `${word.id} has no record citation or mark` });
  }
  for (const { path, kind } of records) {
    if (kind !== "Purpose") continue;
    const fields = new Map();
    for (const line of (texts.get(path) ?? "").split(/\r?\n/).slice(1)) {
      if (!line.trim()) continue;
      const match = /^(\w[\w-]*):[ \t]*(.*)$/.exec(line);
      if (!match) break;
      fields.set(match[1], match[2].trim());
    }
    const citations = (fields.get("words") ?? "").replaceAll("`", "");
    const named = new Set(wordList.test(citations) ? [...wordIds(citations)].map(m => m[0]) : []);
    for (const id of named) if (!known.has(id)) failures.push({ rule: "unknown-owner-word", path, detail: `words: names ${id}, missing from ${WORDS}` });
    const date = fields.get("date") ?? "";
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && date >= "2026-11-21" && !named.size)
      screening.push({ rule: "purpose-words", path, detail: `purpose dated ${date} needs a words: line naming recorded owner words` });
  }
  return state;
}

const firstHeading = text => (/^#\s+(.+)$/m.exec(text)?.[1] ?? "").trim();

function sealedScreenText(record, text) {
  if (record.path === HANDOFFS) {
    return text.split("\n").map(line => {
      try {
        const handoff = JSON.parse(line);
        delete handoff.files;
        delete handoff.artifacts;
        if (handoff.audit && typeof handoff.audit === "object") delete handoff.audit.file;
        return JSON.stringify(handoff);
      } catch { return line; }
    }).join("\n");
  }
  if (record.kind !== "Rounds") return text;
  const lines = text.split(/\r?\n/);
  const fields = ["phase", "role", "agent", "view", "briefs", "product", "audit"];
  if (lines[0] !== `# ${record.id}` || lines[1] !== "" || lines[9] !== ""
      || !/^## (?:Task \(verbatim\)|Public report \(verbatim, out\/public\.md\))$/.test(lines[10] ?? "")
      || !fields.every((field, i) => lines[i + 2]?.startsWith(field + ": "))) return text;
  return lines.map((line, i) => i < 10 ? "" : line).join("\n");
}

const ownStatus = text => /^status:\s*(.+)$/mi.exec(text)?.[1]?.trim() ?? "";

export function inspect(repo, { layoutText, config = {}, files, own, screenOnly, read, blueprint: includeBlueprint = true, fast = false, before, write } = {}) {
  repo = resolve(repo);
  const given = Boolean(read && files);
  read ??= p => readFileSync(join(repo, p), "utf8");
  const layout = parseLayout(layoutText ?? readFileSync(DEFAULT_LAYOUT, "utf8"), config.extraKinds ?? []);
  const sealedReaders = new Set(config.sealedReaders ?? ["judge", "lead"]);
  const sealedRoots = [join(repo, "sealed"), ...(config.sealed ?? []).map(p => resolve(repo, p))];
  const untracked = files || !existsSync(join(repo, ".git")) ? [] : listFiles(repo, { untracked: true });
  files = (files ?? listFiles(repo)).filter(p => given || existsSync(join(repo, p)));
  if (write && !given && files.includes("loop.json") && /"authorityCut"/.test(read("loop.json")))
    files.push(...untracked.filter(p => /^owner\/(?:B-\d{4}\.md|answers\.jsonl)$/.test(p)));
  files.sort();
  const checked = new Set(own ?? files);
  const records = [], failures = [], screening = [], ids = new Map(), idKinds = new Map();
  for (const path of files) {
    const c = classify(layout, path);
    if (!c) { (checked.has(path) ? failures : screening).push({ rule: "undeclared", path, detail: "no declared kind and path (RECORDS.md layout or records.json extraKinds)" }); continue; }
    records.push({ path, ...c });
    if (c.id) { ids.set(c.id, path); idKinds.set(c.id, c.kind); }
  }
  for (const path of untracked) screening.push({ rule: "untracked", path, detail: `not committed or staged, so not in the index${classify(layout, path) ? "" : "; no declared kind either"}` });
  const idRegex = idRegexOf(layout), has = new Set(files), prunedByPath = parsePruneManifests(files, read);
  let handoffs = [];
  const tombstoneChecks = [], compactedChecks = [];
  if (has.has(HANDOFFS)) {
    try {
      handoffs = parseHandoffs(read(HANDOFFS));
      const seen = new Set(), seenLeadPatch = new Set();
      for (const h of handoffs) {
        if (h.role === LEAD_PATCH_ROLE) {
          if (seenLeadPatch.has(h.id)) failures.push({ rule: "handoff", path: HANDOFFS, detail: `two hand-offs for ${h.id}` });
          seenLeadPatch.add(h.id);
          continue;
        }
        if (seen.has(h.record)) failures.push({ rule: "handoff", path: HANDOFFS, detail: `two hand-offs for ${h.record}` });
        seen.add(h.record);
        if ("filesCompacted" in h) {
          const fc = h.filesCompacted;
          if (!fc || typeof fc !== "object" || Array.isArray(fc) || !Number.isInteger(fc.count) || fc.count < Math.max(1, h.files.length)
              || typeof fc.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(fc.sha256)
              || typeof fc.tombstone !== "string" || !/^PR-\d{4}$/.test(fc.tombstone) || !has.has(`prune/${fc.tombstone}.md`)) {
            failures.push({ rule: "handoff", path: HANDOFFS, detail: `${h.id} has invalid or missing filesCompacted tombstone` });
          } else compactedChecks.push({ h, prId: fc.tombstone });
        }
        for (const f of h.files) {
          if (has.has(f)) continue;
          const entry = resolvePrunedEntry(prunedByPath, f);
          const okDesign = isPrunableDesignPath(f) && (entry?.action === "archive-design" || entry?.action === "prune-tree");
          const okHistory = isPrunableHistoryPath(f) && (entry?.action === "archive-history" || entry?.action === "prune-tree");
          const okPruned = isPrunablePath(f) && !isPrunableDesignPath(f) && (entry?.action === "pruned" || entry?.action === "prune-tree");
          if (okDesign || okHistory || okPruned) tombstoneChecks.push({ h, f, entry });
          else failures.push({ rule: "handoff", path: HANDOFFS, detail: `${h.id} names ${f}, which the records do not hold` });
        }
      }
    } catch (e) { failures.push({ rule: "handoff", path: HANDOFFS, detail: e.message }); }
  }
  verifyPruneTombstones(repo, tombstoneChecks, failures, screening, { prunedByPath, compactedChecks });
  if (has.has(WINDOWS)) try { parseWindows(read(WINDOWS), WINDOWS); } catch (e) { failures.push({ rule: "window", path: WINDOWS, detail: e.message }); }
  const roleView = new Set([...handoffs.map(h => h.record).filter(Boolean), ...(config.publicImports ?? [])]);
  const isPublicMaterial = record => record.kind !== "Sealed" && (roleView.has(record.path) || isPublicKind(record.kind));
  const supersededBy = new Map(), decisionCitations = new Set(), texts = new Map();
  for (const record of records) {
    if (fast && (QUOTED.has(record.kind) || record.kind === "Prune")) continue;
    if (!TEXT.test(record.path) && !(JSONL.test(record.path) && isPublicMaterial(record))) continue;
    const text = read(record.path);
    texts.set(record.path, text);
    if (record.kind === "Decisions") for (const m of text.matchAll(idRegex)) decisionCitations.add(m[0]);
    if (SUPERSESSION_KINDS.has(record.kind) && record.id) {
      for (const m of text.matchAll(/^supersedes:\s*(.+)$/gmi)) {
        for (const target of m[1].split(/[,\s]+/).filter(Boolean)) {
          if (target !== record.id && idKinds.get(target) === record.kind) supersededBy.set(target, record.id);
        }
      }
    }
  }
  const latestActorWrite = new Map();
  for (const [i, h] of handoffs.entries()) if (h.role === "actor") for (const path of h.files) latestActorWrite.set(path, i);
  for (const [i, h] of handoffs.entries()) {
    if (decisionCitations.has(h.id)) continue;
    for (const conflict of h.designConflicts ?? []) {
      if (latestActorWrite.get(conflict.path) > i) continue;
      const current = texts.has(conflict.path) ? createHash("sha256").update(texts.get(conflict.path)).digest("hex") : null;
      if (current === conflict.current) screening.push({ rule: "design-conflict", path: conflict.path,
        detail: `${h.id} proposed a design based on an older view. The current design changed at ${conflict.changed}${conflict.writer ? ` (prior design hand-off ${conflict.writer})` : ""}. Compare ${conflict.proposal} with the current design` });
    }
  }
  if (!fast) {
    const screened = screenOnly ? new Set(screenOnly) : null;
    const archivedIds = new Set();
    const hasGit = existsSync(join(repo, ".git"));
    for (const [p, entry] of prunedByPath) {
      if (entry.action === "archive-history" || entry.action === "archive-design") {
        const id = classify(layout, p)?.id;
        if (id) archivedIds.add(id);
      } else if (entry.action === "prune-tree" && hasGit && /^(?:rounds|plans|delegations)$/.test(entry.dirPath)) {
        for (const t of entry.allTrees ?? [entry]) {
          try {
            const names = execFileSync("git", ["-C", repo, "--no-replace-objects", "ls-tree", "--name-only", "-z", `${t.originCommit}:${t.dirPath}`], { encoding: "utf8", env: gitEnv(), stdio: ["ignore", "pipe", "ignore"] }).split("\0").filter(Boolean);
            for (const n of names) { const id = classify(layout, `${t.dirPath}/${n}`)?.id; if (id) archivedIds.add(id); }
          } catch {}
        }
      }
    }
    const blobShaCache = new Map();
    for (const record of records) {
      const text = texts.get(record.path);
      if (text === undefined || screened && !screened.has(record.path)) continue;
      const lineOf = index => text.slice(0, index).split("\n").length;
      const role = record.kind === "Rounds" ? /\d{4}-([a-z]+)/.exec(record.path)?.[1] : record.kind === "Engines" ? /([^/]+)\.md$/.exec(record.path)?.[1] : null;
      const publicMaterial = isPublicMaterial(record);
      if (publicMaterial || role && !sealedReaders.has(role)) {
        const material = sealedScreenText(record, text);
        for (const root of sealedRoots) {
          for (const form of [root, ...(root.startsWith(`${repo}/`) ? [root.slice(repo.length + 1) + "/"] : [])]) {
            const escaped = form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const tail = form.endsWith("/") ? "[\\w.@/-]*" : "(?:/[\\w.@/-]*)?(?![\\w@/-]|\\.[\\w.@-])";
            for (const m of material.matchAll(new RegExp(`(?<![\\w./-])${escaped}${tail}`, "g")))
              screening.push({ rule: "sealed-path", path: record.path, line: material.slice(0, m.index).split("\n").length,
                detail: `${publicMaterial ? "public role" : role} material names sealed path ${m[0]}` });
          }
        }
      }
      if (!TEXT.test(record.path) || QUOTED.has(record.kind) || record.kind === "Prune") continue;
      for (const m of text.matchAll(idRegex))
        if (!ids.has(m[0]) && !archivedIds.has(m[0]) && m[0] !== record.id) screening.push({ rule: "dangling-id", path: record.path, line: lineOf(m.index), detail: `cites ${m[0]}, which no record carries` });
      screen(repo, record, text, lineOf, ids, screening, prunedByPath, blobShaCache);
    }
    screenChanged(repo, records, screening);
  }
  const answered = new Set(), replaced = new Map();
  try {
    if (has.has("loop.json") && /"authorityCut"/.test(read("loop.json")) && !before && existsSync(join(repo, ".git"))
      && gitOk(repo, "rev-parse", "--verify", "HEAD^{commit}")) before = recordsSnapshot(repo);
    if (before?.head && recordsCut(before)) {
      for (const b of decisionState(before, { files: has, read: p => has.has(p) ? read(p) : "" })) {
        if (b.replacedBy) replaced.set(b.id, b.replacedBy);
        else if (b.answered) answered.add(b.id);
      }
    } else if (has.has(ANSWERS)) {
      const events = parseEvents(read(ANSWERS));
      for (const e of events) if ("replacedBy" in e) { if (!replaced.has(e.batch)) replaced.set(e.batch, e.replacedBy); } else answered.add(e.batch);
      const batch = id => `owner/${id}.md`;
      for (const detail of replacementProblems(events, { exists: id => has.has(batch(id)), textOf: id => read(batch(id)) })) failures.push({ rule: "answers", path: ANSWERS, detail });
    }
  } catch (e) { failures.push({ rule: "answers", path: ANSWERS, detail: e.message }); }
  let blueprint;
  if (includeBlueprint) {
    const owner = checkOwnerWords(repo, records, texts, read, has, ids, failures, screening);
    if (owner) {
      const raised = raisedFirstFindings({ states: owner.states, ids, idRegex,
        interventions: records.filter(r => r.kind === "Interventions" && texts.has(r.path)).map(r => ({ path: r.path, id: r.id, text: texts.get(r.path) })),
        firstCommit: existsSync(join(repo, ".git")) ? firstCommits(repo) : () => undefined });
      for (const f of raised.failures) (checked.has(f.path) || checked.has(WORDS) || checked.has(MARKS) ? failures : screening).push(f);
      screening.push(...raised.screening);
    }
    blueprint = inspectBlueprint(repo, { files, read, handoffs });
    failures.push(...blueprint.failures);
    let rows = [];
    // D-0015, design/version-tip.md#who-reads-what
    if (has.has(TRAJECTORY)) {
      try {
        rows = parseRows(read(TRAJECTORY));
        for (const row of rows) {
          const problem = ["CONVERGED", "PASS"].includes(row.verdict) && row.ciReceipt && rowReceiptProblem(row, path => has.has(path) ? read(path) : null);
          if (problem) failures.push({ rule: "trajectory", path: TRAJECTORY, detail: problem });
        }
      } catch (e) { failures.push({ rule: "trajectory", path: TRAJECTORY, detail: e.message }); }
    }
    const bar = config.blockerBar ?? BAR;
    if (typeof bar !== "string" || !/^[^/\\].*\.md$/.test(bar))
      failures.push({ rule: "judge-bar", path: "records.json", detail: `blockerBar must be the records path of a decision (default ${BAR}), got ${JSON.stringify(bar)}` });
    else {
      const judged = judgeBarFindings(repo, { records, rows, read, bar });
      for (const f of judged.failures) (checked.has(f.path) || checked.has(TRAJECTORY) ? failures : screening).push(f);
      screening.push(...judged.screening);
    }
    screening.push(...blueprintAlarms(blueprint, handoffs.filter(h => h.role !== LEAD_PATCH_ROLE)));
    if (has.has("loop.json")) {
      const { phase } = JSON.parse(read("loop.json"));
      if (phase) {
        const currentDesigns = new Set(handoffs.filter(h => h.role === "actor" && h.phase === phase).flatMap(h => h.files));
        for (const { kind, path } of records) if (kind === "Design" && !currentDesigns.has(path)) screening.push({ rule: "stale-design", path, detail: `no actor hand-off wrote this design in phase ${phase}` });
      }
    }
    const ssotRec = ssotRecordsFindings(repo, { has, read, given });
    failures.push(...ssotRec.failures);
    screening.push(...ssotRec.screening);
  }
  return { repo, layout, files, records, ids, supersededBy, failures, screening, sealedRoots, answered, replaced, read, blueprint, prunedByPath };
}

function screenChanged(repo, records, screening) {
  if (!existsSync(join(repo, ".git"))) return;
  let changed;
  try { changed = new Set(execFileSync("git", ["-C", repo, "diff", "--name-only", "--diff-filter=MT", "HEAD"], { encoding: "utf8", env: gitEnv(), stdio: ["ignore", "pipe", "ignore"] }).split("\n").filter(Boolean)); }
  catch { return; }
  for (const r of records) {
    if (!changed.has(r.path) || r.changes === "editable") continue;
    if (r.changes === "append-only") {
      let before = "";
      try { before = execFileSync("git", ["-C", repo, "show", `HEAD:${r.path}`], { encoding: "utf8", env: gitEnv(), stdio: ["ignore", "pipe", "ignore"] }); } catch { continue; }
      if (existsSync(join(repo, r.path)) && readFileSync(join(repo, r.path), "utf8").startsWith(before)) continue;
    }
    screening.push({ rule: "changed-record", path: r.path, detail: `${r.changes} record differs from HEAD other than by appending` });
  }
}

const SECRET = [
  /gh[pousr]_[A-Za-z0-9]{30,}/, /github_pat_[A-Za-z0-9_]{40,}/, /sk-ant-[A-Za-z0-9_-]{20,}/, /\bsk-[A-Za-z0-9]{32,}/,
  /\bAKIA[0-9A-Z]{16}\b/, /\bASIA[0-9A-Z]{16}\b/,
  /["']?(?:aws_secret_access_key|AWS_SECRET_ACCESS_KEY|SecretAccessKey)["']?\s*[:=]\s*["']?[A-Za-z0-9/+=]{40}(?![A-Za-z0-9/+=])/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\bxox[abpr]-[A-Za-z0-9-]{10,}/,
];
const SCRATCH = /(?:^|[\s(\[`'"])((?:\/private)?\/tmp\/[^\s)\]`'"]+|\/var\/folders\/[^\s)\]`'"]+)/g;

function blobSha256At(repo, originCommit, relPath, cache) {
  const key = `${originCommit}:${relPath}`;
  if (cache?.has(key)) return cache.get(key);
  let digest;
  if (!existsSync(join(repo, ".git"))) digest = undefined;
  else {
    try {
      const buf = execFileSync("git", ["-C", repo, "--no-replace-objects", "cat-file", "blob", key], { env: gitEnv(), maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] });
      digest = createHash("sha256").update(buf).digest("hex");
    } catch { digest = null; }
  }
  cache?.set(key, digest);
  return digest;
}

function screen(repo, record, text, lineOf, ids, screening, prunedByPath, blobShaCache) {
  const add = (rule, index, detail) => screening.push({ rule, path: record.path, line: lineOf(index), detail });
  for (const m of text.matchAll(/(?<![\w@/.-])((?:\/|\.{0,2}\/)?[\w.@-]+(?:\/[\w.@-]+)*\.[A-Za-z]{1,8}):(\d+)\b/g))
    if (!/@[0-9a-f]{7,40}$/.test(m[1]) && !/^\d+\.\d+$/.test(m[1])) add("bare-line-citation", m.index, `${m[1]}:${m[2]} names a line without a commit`);
  for (const m of text.matchAll(SCRATCH)) add("scratch-path", m.index, `${m[1]} lives in scratch space`);
  for (const m of text.matchAll(/(?<![\w/.-])([\w.-]+(?:\/[\w.-]+)*)@([0-9a-f]{7,40})\b/g)) {
    const [, path, commit] = m;
    if (!existsSync(join(repo, ".git")) || !existsSync(join(repo, path.split("/")[0]))) continue;
    try { execFileSync("git", ["-C", repo, "cat-file", "-e", `${commit}:${path}`], { env: gitEnv(), stdio: "ignore" }); }
    catch { add("commit-citation", m.index, `${path}@${commit} does not resolve in the records repository`); }
  }
  for (const m of text.matchAll(/(evidence\/\d{4}\/[^\s)`'"]+|design\/[A-Za-z0-9][A-Za-z0-9._-]*\.md|(?:rounds|reviews|delegations|plans)\/[^\s)`'"]+\.md)\s+sha256:([0-9a-f]{64})/g)) {
    const file = join(repo, m[1]);
    if (!existsSync(file)) {
      const pruned = resolvePrunedEntry(prunedByPath, m[1]);
      const validPruned = pruned && (isPrunableDesignPath(m[1]) ? (pruned.action === "archive-design" || pruned.action === "prune-tree")
        : isPrunableHistoryPath(m[1]) ? (pruned.action === "archive-history" || pruned.action === "prune-tree")
        : pruned.action === "pruned" || pruned.action === "prune-tree");
      if (validPruned) {
        if (pruned.action === "prune-tree") {
          const actuals = (pruned.allTrees ?? [pruned]).map(t => blobSha256At(repo, t.originCommit, m[1], blobShaCache));
          const present = actuals.find(a => a);
          if (!actuals.includes(m[2])) {
            if (present) add("digest", m.index, `${m[1]} (${pruned.prId}) has sha256 ${present.slice(0, 12)}…, cited ${m[2].slice(0, 12)}…`);
            else if (actuals.every(a => a === null)) add("digest", m.index, `${m[1]} cited by digest does not exist in ${pruned.originCommit}`);
          }
        } else if (pruned.sha256 !== m[2]) add("digest", m.index, `${m[1]} (${pruned.prId}) has sha256 ${pruned.sha256.slice(0, 12)}…, cited ${m[2].slice(0, 12)}…`);
      } else add("digest", m.index, `${m[1]} cited by digest does not exist`);
      continue;
    }
    const actual = createHash("sha256").update(readFileSync(file)).digest("hex");
    const compacted = resolvePrunedEntry(prunedByPath, m[1]);
    if (actual !== m[2] && !(compacted?.action === "compacted" && compacted.sha256 === m[2]))
      add("digest", m.index, `${m[1]} has sha256 ${actual.slice(0, 12)}…, cited ${m[2].slice(0, 12)}…`);
  }
  for (const pattern of SECRET) { const m = pattern.exec(text); if (m) add("secret", m.index, `secret-like string (${pattern.source.slice(0, 24)}…)`); }
  if (record.kind === "Design")
    for (const m of text.matchAll(/^#{1,6}\s.*(?:\bRound\s+\d+|第\s*\d+\s*轮)/gmi)) add("history-in-design", m.index, `history heading in a design file: ${m[0].trim()}`);
}

const MAX_INDEX_ROUNDS = 10;
const MAX_INDEX_PLANS = 10;
const MAX_INDEX_TITLE = 64;
const MAX_INDEX_STATUS = 40;
const SUMMARY_FOLDER_KINDS = new Set(["Backtests", "Evidence", "Blueprint evidence"]);
const NORMATIVE_INDEX_KINDS = new Set(["Purpose", "Blueprint", "Constraints", "Lessons", "Interventions", "Engines", "Research", "Repository"]);
const compactCell = (text, max) => text.length > max ? `${text.slice(0, max - 1)}…` : text;
const rangeLabel = items => {
  const first = items[0].id ?? items[0].path, last = items.at(-1).id ?? items.at(-1).path;
  return items.length === 1 ? `\`${first}\`` : `\`${first}\`..\`${last}\``;
};

export function renderIndex(state, { citeLogs = false } = {}) {
  const { layout, records, supersededBy } = state;
  if (!state.answered) throw new Error("renderIndex needs the state from inspect");
  const lines = ["# Index", "", "Generated by `node scripts/records-check.mjs --write`; do not edit. A record not listed here does not exist for the loop.", ""];
  for (const kind of layout) {
    if (kind.kind === "Index" || kind.kind === "Blueprint view") continue;
    const mine = records.filter(r => r.kind === kind.kind);
    if (!mine.length) continue;
    lines.push(`## ${kind.kind}`, "");
    if (kind.kind === "Sealed") { lines.push(`${mine.length} sealed file(s); readable only by the judge and the lead.`, ""); continue; }
    if (SUMMARY_FOLDER_KINDS.has(kind.kind)) {
      const dirs = [...new Set(mine.map(r => r.path.split("/").slice(0, 2).join("/")))].sort();
      const root = mine[0].path.split("/")[0];
      const summary = dirs.length === 1 ? `\`${dirs[0]}/\`` : `\`${root}/\` (${dirs.length} folders: \`${dirs[0]}/\`..\`${dirs.at(-1)}/\`)`;
      lines.push("| Folder | Files |", "|---|---|", `| ${summary} | ${mine.length} |`, "");
      continue;
    }
    if (kind.kind === "Prune") {
      lines.push("| Folder | Files |", "|---|---|", `| \`prune/\` (${rangeLabel(mine)}) | ${mine.length} |`, "");
      continue;
    }
    lines.push("| ID | Path | Title | Status |", "|---|---|---|---|");
    let rows = mine;
    if (kind.kind === "Plan" && mine.length > MAX_INDEX_PLANS) {
      const sup = mine.filter(r => supersededBy.has(r.id ?? r.path));
      const active = mine.filter(r => !supersededBy.has(r.id ?? r.path));
      if (sup.length) lines.push(`| — | \`plans/\` (${sup.length} superseded) | ${rangeLabel(sup)} | superseded |`);
      if (active.length > MAX_INDEX_PLANS) {
        const older = active.slice(0, active.length - MAX_INDEX_PLANS);
        lines.push(`| — | \`plans/\` (${older.length} earlier) | ${rangeLabel(older)} | summarized |`);
        rows = active.slice(-MAX_INDEX_PLANS);
      } else rows = active;
    } else if (kind.kind === "Owner batches" && mine.length > MAX_INDEX_PLANS) {
      const open = mine.filter(r => !state.answered.has(r.id) && !state.replaced?.has(r.id));
      const closed = mine.filter(r => state.answered.has(r.id) || state.replaced?.has(r.id));
      if (closed.length > 5) {
        const older = closed.slice(0, closed.length - 5);
        lines.push(`| — | \`owner/\` (${older.length} earlier closed) | ${rangeLabel(older)} | closed |`);
        rows = [...closed.slice(-5), ...open].sort((a, b) => a.path.localeCompare(b.path));
      }
    } else if (!NORMATIVE_INDEX_KINDS.has(kind.kind) && mine.length > MAX_INDEX_ROUNDS) {
      const older = mine.slice(0, mine.length - MAX_INDEX_ROUNDS);
      const root = mine[0].path.includes("/") ? `${mine[0].path.split("/")[0]}/` : kind.kind;
      lines.push(`| — | \`${root}\` (${older.length} earlier) | ${rangeLabel(older)} | summarized |`);
      rows = mine.slice(-MAX_INDEX_ROUNDS);
    }
    for (const r of rows) {
      let title = "", status = "";
      if (/\.md$/.test(r.path)) {
        const text = state.read(r.path);
        title = compactCell(firstHeading(text).replace(/\|/g, "\\|"), MAX_INDEX_TITLE);
        if (r.kind === "Owner batches") status = state.answered.has(r.id) ? "answered" : state.replaced?.has(r.id) ? `replaced by ${state.replaced.get(r.id)}` : "open";
        else if (r.kind !== "Blueprint") status = ownStatus(text);
      }
      const by = supersededBy.get(r.id ?? r.path);
      if (by) status = `superseded by ${by}`;
      status = compactCell(status, MAX_INDEX_STATUS);
      const id = citeLogs && JSONL.test(r.path) ? classify(layout, r.path, { citeLogs }).id : r.id;
      lines.push(`| ${id ?? "—"} | \`${r.path}\` | ${title} | ${status} |`);
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export function indexOfTree(repo, treeish, { before, layoutText = readFileSync(DEFAULT_LAYOUT, "utf8") } = {}) {
  const snap = recordsSnapshot(repo, treeish);
  const all = [...snap.files].filter(p => p !== "INDEX.md");
  const config = snap.files.has("records.json") ? JSON.parse(snap.read("records.json")) : {};
  const layout = parseLayout(layoutText, config.extraKinds ?? []);
  snap.preload(all.filter(p => p === ANSWERS || (/\.md$/.test(p) && !QUOTED.has(classify(layout, p)?.kind) && classify(layout, p)?.kind !== "Prune")));
  return renderIndex(inspect(repo, { before, layoutText, config, files: all, screenOnly: [], blueprint: false, fast: true, read: snap.read }));
}

export function checkStaged(repo, { layoutText = readFileSync(DEFAULT_LAYOUT, "utf8") } = {}) {
  repo = resolve(repo);
  try {
    const { head, tree } = stagedTree(repo);
    const before = head ? recordsSnapshot(repo, head) : recordsSnapshot(repo, null, { entries: [] });
    const snap = recordsSnapshot(repo, tree);
    return inspectStage(before, snap, { layoutText });
  } catch (e) {
    return { ok: false, failures: [{ rule: "staged-records", path: "index", detail: e.message }], stagedCount: 0 };
  }
}

export function inspectStage(before, snap, { layoutText = readFileSync(DEFAULT_LAYOUT, "utf8"), generatedOnly = false } = {}) {
  const repo = before.records, changes = treeChanges(before, snap), stagedCount = changes.length;
  const failures = generatedOnly ? [] : authorityProblems({ before, after: snap, changes });
  if (!stagedCount) return { ok: !failures.length, failures, stagedCount };
  const config = snap.files.has("records.json") ? JSON.parse(snap.read("records.json")) : {};
  const layout = parseLayout(layoutText, config.extraKinds ?? []);
  for (const { path: p, next } of changes) {
    if (!next) continue;
    if (INVALID_STAGED_PATH.test(p) || !classify(layout, p))
      failures.push({ rule: "staged-stray-file", path: p, detail: `staged path is outside declared RECORDS.md kinds and records.json extraKinds (unstage with: git reset HEAD -- ${JSON.stringify(p)})` });
  }
  const allPaths = [...snap.files].sort();
  const hasBp = allPaths.some(p => p === BLUEPRINT || p === FEATURE_EVENTS || FEATURE_FILE.test(p));
  snap.preload(allPaths.filter(p => p === "INDEX.md" || p === BLUEPRINT || p === ANSWERS || p === "loop.json"
    || (hasBp && (p === FEATURE_EVENTS || p === HANDOFFS)) || (/\.md$/.test(p) && !QUOTED.has(classify(layout, p)?.kind) && classify(layout, p)?.kind !== "Prune")));
  if (hasBp && snap.files.has(FEATURE_EVENTS)) {
    const ciPaths = [];
    for (const line of snap.read(FEATURE_EVENTS).split(/\r?\n/)) {
      try { const ci = JSON.parse(line)?.evidence?.ci; if (ci && snap.files.has(ci)) ciPaths.push(ci); } catch {}
    }
    snap.preload(ciPaths);
  }
  const state = inspect(repo, { before, layoutText, config, files: allPaths.filter(p => p !== "INDEX.md"), screenOnly: [], blueprint: false, fast: true, read: snap.read });
  failures.push(...state.failures.filter(f => f.rule === "answers"));
  const actualIdx = snap.files.has("INDEX.md") ? snap.read("INDEX.md") : null;
  if (actualIdx !== renderIndex(state) && actualIdx !== renderIndex(state, { citeLogs: true })) {
    failures.push({ rule: "staged-index-drift", path: "INDEX.md", detail: `INDEX.md out of sync with staged records. Run: node ${join(here, "records-check.mjs")} --repo ${repo} --write && git add INDEX.md${hasBp ? " BLUEPRINT.md" : ""}` });
  }
  if (hasBp) {
    const bp = inspectBlueprint(repo, { files: allPaths, read: snap.read });
    const alarms = ownerAlarms(bp).map(a => a.detail);
    const actualBp = snap.files.has(BLUEPRINT) ? snap.read(BLUEPRINT) : null;
    if (actualBp !== renderBlueprint(bp, alarms) && actualBp !== renderBlueprint(bp, alarms, { doneOnly: true })) {
      failures.push({ rule: "staged-index-drift", path: BLUEPRINT, detail: `BLUEPRINT.md out of sync with staged records. Run: node ${join(here, "records-check.mjs")} --repo ${repo} --write && git add INDEX.md BLUEPRINT.md` });
    }
  }
  return { ok: !failures.length, failures, stagedCount };
}

export function check(repo, options = {}) {
  const state = inspect(repo, options);
  if (existsSync(join(state.repo, ".git")) && gitOk(state.repo, "rev-parse", "--verify", "HEAD^{commit}"))
    checkAuthorityState(state, options);
  checkGenerated("INDEX.md", renderIndex(state), "index-drift", () => renderIndex(state, { citeLogs: true }));
  if (state.blueprint && state.files.some(p => p === BLUEPRINT || p === FEATURE_EVENTS || FEATURE_FILE.test(p))) {
    const alarms = ownerAlarms(state.blueprint).map(alarm => alarm.detail);
    checkGenerated(BLUEPRINT, renderBlueprint(state.blueprint, alarms), "blueprint-drift", () => renderBlueprint(state.blueprint, alarms, { doneOnly: true }));
  }
  return state;

  function checkGenerated(path, expected, rule, previousFormat) {
    const file = join(state.repo, path);
    if (options.write) { writeFileSync(file, expected); return; }
    const actual = existsSync(file) ? readFileSync(file, "utf8") : null;
    if (actual === expected) return;
    if (actual !== null && actual === previousFormat()) { state.screening.push({ rule: "generated-format", path, detail: "matches the previous generated format; regenerate with --write" }); return; }
    state.failures.push({ rule, path, detail: `${actual === null ? "missing" : "differs from the generated " + (path === BLUEPRINT ? "blueprint" : "index")}; fix: node ${join(here, "records-check.mjs")} --repo ${state.repo} --write` });
  }
}

const loadConfig = repo => existsSync(join(repo, "records.json")) ? JSON.parse(readFileSync(join(repo, "records.json"), "utf8")) : {};

if (process.argv[1] === fileURLToPath(import.meta.url)) process.nextTick(() => cli(() => {
  const args = parseArgs(process.argv.slice(2));
  need(args, "repo");
  const repo = resolve(args.repo), layoutText = readFileSync(args.layout || DEFAULT_LAYOUT, "utf8");
  if (["activate-authority", "publish-authority", "sync-engines"].some(k => k in args))
    return authorityCommand(repo, args, process.argv.slice(2));
  if ("staged" in args) {
    const res = checkStaged(repo, { layoutText });
    if ("json" in args) console.log(JSON.stringify(res, null, 2));
    else for (const f of res.failures) console.error(`certain\t${f.rule}\t${f.path}: ${f.detail}`);
    return res.ok ? 0 : 2;
  }
  if ("prune" in args) {
    if ("apply" in args && "dry-run" in args) throw new UsageError("cannot pass both --apply and --dry-run");
    const retainRounds = args["retain-rounds"] !== undefined ? Number(args["retain-rounds"]) : 5;
    if (!Number.isInteger(retainRounds) || retainRounds < 0) throw new UsageError(`--retain-rounds must be a non-negative integer, got ${args["retain-rounds"]}`);
    const retainLogRounds = args["retain-log-rounds"] !== undefined ? Number(args["retain-log-rounds"]) : undefined;
    if (retainLogRounds !== undefined && (!Number.isInteger(retainLogRounds) || retainLogRounds < 0)) throw new UsageError(`--retain-log-rounds must be a non-negative integer, got ${args["retain-log-rounds"]}`);
    const res = pruneAndCompactRecords(repo, {
      retainRounds,
      ...(retainLogRounds !== undefined ? { retainLogRounds } : {}),
      apply: "apply" in args,
      ...("deep" in args ? { deep: true } : {}),
      ...("archive-history" in args ? { archiveHistory: true } : {}),
    });
    if ("json" in args) console.log(JSON.stringify(res, null, 2));
    else {
      const extra = [
        ...(res.prunedTrees?.length ? [`${res.prunedTrees.length} tree(s)`] : []),
        ...(res.archivedHistory?.length ? [`${res.archivedHistory.length} archived-history`] : []),
        ...(res.compactedManifests?.length ? [`${res.compactedManifests.length} compacted-manifest`] : []),
        ...(res.compactedHandoffs ? [`${res.compactedHandoffs} compacted-handoff`] : []),
      ];
      console.log(`${res.apply ? "applied" : "dry-run"}: ${res.prunedFiles.length} pruned, ${res.archivedDesigns.length} archived-design, ${res.compactedAudits.length} compacted${extra.length ? `, ${extra.join(", ")}` : ""}, ${res.bytesSaved} bytes saved${res.tombstonePath ? ` (${res.tombstonePath})` : ""}`);
    }
    return 0;
  }
  const state = check(repo, { layoutText, config: loadConfig(repo), write: "write" in args, fast: "fast" in args });
  if ("json" in args) console.log(JSON.stringify({ failures: state.failures, screening: state.screening }, null, 2));
  else {
    const show = (items, max = 40) => {
      for (const f of items.slice(0, max)) console.log(`  ${f.rule}  ${f.path}${f.line ? `:${f.line}` : ""}  ${f.detail}`);
      if (items.length > max) console.log(`  … ${items.length - max} more (use --json)`);
    };
    console.log(`${state.files.length} files, ${state.records.length} declared records`);
    if (state.failures.length) { console.log(`FAILED: ${state.failures.length} certain finding(s)`); show(state.failures); }
    if (state.screening.length) { console.log(`${state.screening.length} screening finding(s) for review (not blocking)`); show(state.screening, 20); }
    if (!state.failures.length) console.log("records check passed");
  }
  return state.failures.length ? 1 : 0;
}));
