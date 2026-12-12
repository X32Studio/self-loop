// R-0008-judge-frame, R-0007-judge, D-0024, D-0064, D-0067, design/round9-b.md#one-ruling-one-transition

export const JUDGE_FRAME_STEP = /^judge-frame(?:-[a-z]+)*$/;
export const FIELDS = ["opened", "closed", "shelved", "carried"];
const LABELS = { opened: "OPENED", closed: "CLOSED", shelved: "SHELVED", carried: "CARRIED" };
const FIELD_OF = Object.fromEntries(FIELDS.map(f => [LABELS[f], f]));
const HEADER = /^(VERDICT|SHA|AREA|SUITE|OPENED|CLOSED|SHELVED|CARRIED|ACCEPTANCE):[ \t]*(.*?)\s*$/;
// design/round9-b.md#complete-tokens
const RUN = /[^\s,`*()\[\]{}"'<>|;]+/gu;
const NONE = /^(?:-|–|—|none|n\/a)?$/i;
const FORBIDDEN = [["opened", "carried"], ["opened", "shelved"], ["closed", "shelved"]];

const tokens = text => [...String(text).matchAll(RUN)].map(m => m[0].replace(/[.:]+$/u, "")).filter(Boolean);

export function isKey(text) {
  return /^[^\s,:]+:[^\s,]+$/u.test(String(text)) && !String(text).endsWith(":");
}

const idOf = key => key.slice(key.indexOf(":") + 1);
const listOf = value => (Array.isArray(value) ? value : typeof value === "string" && value !== "-" ? value.split(",") : [])
  .map(s => String(s).trim()).filter(Boolean);
export const dispositions = row => Object.fromEntries(FIELDS.map(f => [f, [...new Set(listOf(row?.[f]))]]));
export const isRuling = row => (row?.role === "judge" || row?.role === "critic") && row.verdict !== undefined && row.verdict !== "-";

// design/round9-b.md#the-transition
export function transition(state, row) {
  const next = new Map(state);
  const { opened, closed, shelved, carried } = dispositions(row);
  const at = { round: row.round, area: row.area ?? "-", phase: row.phase };
  for (const key of opened) next.set(key, { status: "open", origin: "opened", ...at });
  for (const key of carried) if (next.get(key)?.status !== "open") next.set(key, { status: "open", origin: "carried", ...at });
  for (const key of closed) next.set(key, { status: "closed", ...at });
  for (const key of shelved) next.set(key, { status: "shelved", ...at });
  return next;
}

export function rulingRows(rows, phase) {
  const unique = new Map();
  for (const row of rows.filter(r => isRuling(r) && (phase === undefined || r.phase === phase))) {
    const identity = JSON.stringify([row.phase, row.round, row.role, row.commit, row.area, row.verdict,
      ...FIELDS.map(f => dispositions(row)[f].sort())]);
    unique.set(identity, row);
  }
  return [...unique.values()].sort((a, b) => a.round - b.round);
}

export function blockerState(rows, { phase } = {}) {
  let state = new Map();
  for (const row of rulingRows(rows, phase)) state = transition(state, row);
  return state;
}

export const withStatus = (state, status) => [...state].filter(([, s]) => s.status === status).map(([key, s]) => ({ key, ...s }));

// design/round9-b.md#structured-fields
function splitTop(value) {
  const items = [];
  let depth = 0, item = "";
  for (const ch of value) {
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch) && depth > 0) depth--;
    if (ch === "," && depth === 0) { items.push(item); item = ""; } else item += ch;
  }
  return [...items, item];
}

function outsideGroups(text) {
  let out = "", depth = 0;
  for (const ch of text) {
    if ("([{".includes(ch)) { depth++; continue; }
    if (")]}".includes(ch) && depth > 0) { depth--; continue; }
    if (!depth) out += ch;
  }
  return depth ? text : out;
}

function fieldKeys(value) {
  const keys = [], unreadable = [];
  for (const item of splitTop(value)) {
    const bare = outsideGroups(item).replace(/[`*"']+(?=\s|$)|(?<=^|\s)[`*"']+/gu, " ").trim();
    if (NONE.test(bare)) continue;
    const words = tokens(bare), found = words.filter(isKey);
    if (!found.length || (found.length > 1 && found.length !== words.length)) unreadable.push(item.trim());
    else keys.push(...found);
  }
  return { keys: [...new Set(keys)], unreadable };
}

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function fenceAfter(fence, line) {
  const m = FENCE.exec(line);
  if (!m) return [fence, false];
  const ch = m[1][0], len = m[1].length;
  if (fence) return fence.ch === ch && len >= fence.len && !m[2].trim() ? [null, true] : [fence, false];
  return ch === "`" && m[2].includes("`") ? [null, false] : [{ ch, len }, true];
}

function fieldBlock(body) {
  let fence = null, block = null;
  for (const line of body) {
    const [next, marker] = fenceAfter(fence, line);
    if (marker) { fence = next; if (block) break; continue; }
    const m = !fence && HEADER.exec(line);
    if (m) { (block ??= []).push([m[1], m[2]]); continue; }
    if (block) break;
  }
  return block ?? [];
}

const shaOf = text => /^[0-9a-f]{7,64}\b/.exec(text ?? "")?.[0] ?? null;

function recordHead(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const end = lines.findIndex((line, i) => i > 0 && /^## /.test(line));
  const head = lines.slice(0, end === -1 ? lines.length : end);
  const value = name => head.map(line => new RegExp(`^${name}:\\s*(.*?)\\s*$`).exec(line)?.[1]).find(v => v !== undefined);
  return { lines, end, value };
}

export function readRuling(path, text) {
  const { lines, end, value } = recordHead(text);
  const body = lines[end] === TASK_HEADING ? reportBody(text).split(/\r?\n/) : end === -1 ? [] : lines.slice(end + 1);
  const block = fieldBlock(body);
  const sha = shaOf(value("product")) ?? shaOf(block.find(([name]) => name === "SHA")?.[1]);
  const fields = Object.fromEntries(FIELDS.map(f => [f, []])), unreadable = {};
  let structured = false;
  for (const [name, text] of block) {
    const field = FIELD_OF[name];
    if (!field) continue;
    structured = true;
    const read = fieldKeys(text);
    fields[field] = [...new Set([...fields[field], ...read.keys])];
    if (read.unreadable.length) unreadable[field] = [...(unreadable[field] ?? []), ...read.unreadable];
  }
  return { path, phase: value("phase") || null, sha, structured, fields, unreadable, tokens: new Set(tokens(body.join("\n"))) };
}

function named(key, rulings) {
  if (rulings.some(r => r.tokens.has(key))) return true;
  const id = idOf(key);
  if (!rulings.some(r => r.tokens.has(id))) return false;
  return !rulings.some(r => [...r.tokens].some(t => t !== key && isKey(t) && idOf(t) === id));
}

const matches = (commit, sha) => typeof commit === "string" && commit.length >= sha.length && commit.startsWith(sha);

// R-0008-judge-frame
export function admit(row, rulings, flags, { where = "the records" } = {}) {
  const mine = rulings.filter(r => !r.phase || r.phase === row.phase);
  const candidates = mine.filter(r => r.structured && (!r.sha || matches(row.commit, r.sha)));
  const bound = candidates.slice(-1);
  const derived = new Map();
  for (const r of bound) {
    const own = new Map();
    for (const f of FIELDS) for (const key of r.fields[f]) (own.get(key) ?? own.set(key, new Set()).get(key)).add(f);
    for (const [key, set] of own) {
      const clash = FORBIDDEN.find(([a, b]) => set.has(a) && set.has(b));
      if (clash) return { refusal: `${r.path} lists ${key} under both ${LABELS[clash[0]]} and ${LABELS[clash[1]]}; a further judge call of the round (call.mjs ... judge --step judge-<word>) settles it` };
      derived.set(key, { set, path: r.path });
    }
  }
  const unreadable = new Map();
  for (const r of bound) for (const [f, items] of Object.entries(r.unreadable)) unreadable.set(f, [...(unreadable.get(f) ?? []), `${r.path}: ${items.map(i => `\`${i}\``).join(", ")}`]);
  const fields = Object.fromEntries(FIELDS.map(f => [f, []]));
  for (const [key, { set }] of derived) for (const f of set) fields[f].push(key);
  const roleLabel = row.role === "critic" ? "critic" : "judge";
  const roundFiles = `rounds/${String(row.round).padStart(4, "0")}-${roleLabel}*.md`;
  for (const f of FIELDS) {
    const given = [...new Set(flags[f] ?? [])];
    if (unreadable.has(f) && !given.length)
      return { refusal: `the ${LABELS[f]} line of ${unreadable.get(f).join("; ")} names no class:id key that can be read; give the keys with --${f}, each named by the ruling as class:id, or a further ${roleLabel} call of the round (call.mjs ... ${roleLabel} --step ${roleLabel}-<word>) writes the line` };
    const unnamed = [];
    for (const key of given) {
      const ruled = derived.get(key);
      if (ruled) {
        if (!ruled.set.has(f)) return { refusal: `--${f} ${key}: ${ruled.path} records it under ${[...ruled.set].map(x => LABELS[x]).join(" and ")}, not ${LABELS[f]}; the row takes the ruling's dispositions` };
        continue;
      }
      if (f === "opened" || bound.length || unreadable.has(f)) {
        if (!mine.length) return { refusal: `--${f} ${given.join(",")}: ${where} holds no ${roleLabel} record of round ${row.round}, phase ${row.phase} (${roundFiles}), so no ruling names these blockers` };
        if (!named(key, mine)) unnamed.push(key);
      }
      fields[f].push(key);
    }
    if (unnamed.length)
      return { refusal: `--${f} ${unnamed.join(",")}: not named (by class:id, or by its id) in ${mine.map(r => r.path).join(", ")}; an id alone names a key only while no other class:id of the round claims that id. Copy the keys from the ruling's ${LABELS[f]}: line; when the ruling itself lacks one, a further ${roleLabel} call of the round (call.mjs ... ${roleLabel} --step ${roleLabel}-<word>) names it` };
  }
  return { fields: Object.fromEntries(FIELDS.map(f => [f, [...new Set(fields[f])]])), sources: bound.map(r => r.path), refusal: null };
}

// P-0030, F-0026, R-0079-reviewer-architecture, R-0079-critic-cert-appeal, design/anti-nitpicking.md#report-body
const TASK_HEADING = "## Task (verbatim)";
const REPORT_HEADING = "## Report (verbatim)";
const REPORT_LINE = /^## Report \(verbatim\)[ \t]*$/;
const UNCOUNTED_DELIMITER = `\n\`\`\`\n\n${REPORT_HEADING}\n\n`;
const TASK_LINES = "task-lines";
export const CRITIC_TAIL_THRESHOLD = 2;

export function verbatimRecord(header, task, report) {
  const head = header.at(-1) === "" ? header.slice(0, -1) : header;
  const text = String(task ?? "").trim();
  return [...head, `${TASK_LINES}: ${text.split("\n").length}`, "", TASK_HEADING, "", "```text", text, "```", "",
    REPORT_HEADING, "", String(report ?? "").trim(), ""].join("\n");
}

function reportLines({ lines, end: at, value }) {
  const count = /^\d+$/.exec(value(TASK_LINES) ?? "") ? Number(value(TASK_LINES)) : null;
  if (count === null || lines[at] !== TASK_HEADING || lines[at + 1] !== "") return null;
  const [opened] = fenceAfter(null, lines[at + 2] ?? "");
  const close = at + 3 + count;
  if (!opened || !fenceAfter(opened, lines[close] ?? "")[1] || lines[close + 1] !== "" || !REPORT_LINE.test(lines[close + 2] ?? "")) return null;
  return lines.slice(lines[close + 3] === "" ? close + 4 : close + 3);
}

export function reportBody(full) {
  const text = String(full ?? "");
  const head = recordHead(text), { lines } = head;
  const structured = reportLines(head);
  if (structured) return structured.join("\n");
  const boundary = text.indexOf(UNCOUNTED_DELIMITER);
  if (boundary >= 0) return text.slice(boundary + UNCOUNTED_DELIMITER.length);
  const heading = lines.findIndex(line => REPORT_LINE.test(line));
  return heading === -1 ? text : lines.slice(heading + 1).join("\n");
}

const TOP_FIELD = /^[*_]{0,2}([A-Z][A-Z-]*)(?:[*_]{0,2}:|:[*_]{0,2})[ \t]*(.*?)\s*$/;

// design/anti-nitpicking.md#top-header-block
export function topFields(text, names) {
  const found = Object.fromEntries(names.map(name => [name, []]));
  const lines = reportBody(text).split(/\r?\n/), fenced = [];
  let fence = null;
  for (const line of lines) {
    const [next, marker] = fenceAfter(fence, line);
    fenced.push(marker || Boolean(fence)); fence = next;
  }
  const live = (from, to) => {
    for (let i = from; i < to; i++) {
      const m = !fenced[i] && TOP_FIELD.exec(lines[i]);
      if (m && names.includes(m[1])) found[m[1]].push(m[2]);
    }
  };
  const heading = lines.findIndex((line, i) => !fenced[i] && /^## /.test(line));
  live(0, heading === -1 ? lines.length : heading);
  const counted = recordHead(text).value(TASK_LINES) !== undefined;
  if (heading === -1 || counted || !names.includes("VERDICT") || names.some(name => found[name].length)) return found;
  let end = lines.length, start;
  while (end > heading && !lines[end - 1].trim()) end--;
  for (start = end; start > heading + 1 && !fenced[start - 1] && TOP_FIELD.test(lines[start - 1]);) start--;
  live(start, end);
  return found;
}

function findingTokens(values) {
  const found = [];
  for (const value of values) for (const item of splitTop(value)) {
    const bare = outsideGroups(item).replace(/[`*"']+/gu, " ").trim();
    const first = NONE.test(bare) ? null : tokens(bare)[0];
    if (first && !NONE.test(first)) found.push(first);
  }
  return [...new Set(found)];
}

export function readAppeals(path, text) {
  const { value } = recordHead(text);
  return { path, phase: value("phase") || null, sha: shaOf(value("product")), appeals: findingTokens(topFields(text, ["APPEAL"]).APPEAL) };
}

// design/anti-nitpicking.md#settlement
const inPhase = (h, phase) => phase === undefined || phase === null || h.phase === phase;
const JUDGE_COMMENTS_STEP = /^judge-comments(?:-[a-z]+)*$/;
export const isMetaJudgeStep = step => JUDGE_FRAME_STEP.test(String(step ?? "")) || JUDGE_COMMENTS_STEP.test(String(step ?? ""));
const codeRuling = h => h?.role === "judge" && !isMetaJudgeStep(h.step) && Boolean(h.product);
function reportOf(h, read, has) {
  const sealed = `sealed/${h.role}/${String(h.round).padStart(4, "0")}/${h.step}-${h.attempt}.md`;
  const file = Array.isArray(h.files) && h.files.includes(sealed) && has(sealed) ? sealed : h.record;
  return typeof file === "string" && has(file) ? read(file) ?? "" : "";
}

export function pendingActorAppeals({ handoffs = [], read, has, phase } = {}) {
  const pending = [];
  handoffs.forEach((h, i) => {
    if (h?.role !== "actor" || !inPhase(h, phase)) return;
    const { appeals } = readAppeals(h.record, reportOf(h, read, has));
    if (!appeals.length || handoffs.some((j, k) => k > i && j?.phase === h.phase && codeRuling(j))) return;
    pending.push({ id: h.id, round: h.round, record: h.record, commit: h.product?.commit ?? null, appeals });
  });
  return pending;
}

export function unsettledAppealFor({ commit, isAncestor = null, appeals = null, ...scope } = {}) {
  if (!commit) return null;
  const pending = appeals ?? pendingActorAppeals(scope);
  return pending.find(a => a.commit && (a.commit === commit || Boolean(isAncestor?.(a.commit, commit)))) ?? null;
}

// design/anti-nitpicking.md#escalating-tail
const facets = token => {
  const at = token.indexOf(":");
  return at > 0 && at < token.length - 1 ? [`id ${token.slice(at + 1)}`, `class ${token.slice(0, at)}`] : [`id ${token}`];
};

export function escalatingCriticTail({ handoffs = [], read, has, phase, threshold = CRITIC_TAIL_THRESHOLD } = {}) {
  const mine = handoffs.filter(h => h && inPhase(h, phase));
  const streak = [];
  for (const h of mine.slice(mine.findLastIndex(codeRuling) + 1)) {
    if (h.role !== "critic") continue;
    const fields = topFields(reportOf(h, read, has), ["VERDICT", "OPENED"]);
    if (fields.VERDICT[0] !== "CONTINUE") { streak.length = 0; continue; }
    streak.push({ id: h.id, record: h.record, opened: findingTokens(fields.OPENED) });
  }
  let shared = null;
  const run = [];
  for (const critic of streak.toReversed()) {
    const own = new Set(critic.opened.flatMap(facets));
    const next = shared ? new Set([...shared].filter(f => own.has(f))) : own;
    if (!next.size) break;
    shared = next;
    run.unshift(critic);
  }
  if (run.length < Math.max(1, threshold)) return null;
  return { repeated: run.at(-1).opened.filter(t => facets(t).some(f => shared.has(f))), critics: run.map(c => c.id), records: run.map(c => c.record), count: run.length };
}
