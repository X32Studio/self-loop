// F-0002, F-0009, F-0015, F-0024, D-0006, D-0007, D-0052, R-0033-judge-hooks, R-0067-judge-frame-orca
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { antigravityTranscript, collectAntigravityStoreWords, collectAntigravityWords } from "./antigravity-words.mjs";
import { git } from "./git-plumbing.mjs";
import {
  captureOwnerText,
  childFirstPrompt,
  codexAgentSession,
  inside,
  isHumanOrigin,
  isRoutineCheckInCandidate,
  isSubstantiveOwnerWord,
  MARKS,
  numberWords,
  ownerPrompt,
  ownerPromptText,
  projectRoots,
  rowsOf,
  screenedMail,
  sha,
  textOf,
  wordId,
  WORDS,
} from "./owner-words-core.mjs";
import { appendJsonLines, commitRecords, recordsSnapshot } from "./records-commit.mjs";

export {
  captureOwnerText,
  isRoutineCheckInCandidate,
  isSubstantiveOwnerWord,
  MARKS,
  ownerPrompt,
  projectRoots,
  sha,
  wordId,
  WORDS,
};

const CODEX_INJECTED = /^(?:<environment_context>|# AGENTS\.md instructions\b|<user_instructions>|<permissions instructions>|<turn_aborted>|<user_shell_command>)/;

const claudeTurn = row => row?.type === "user" && !row.toolUseResult && !row.isMeta && !row.isCompactSummary && !row.isSidechain
  && row.promptSource !== "system" && !row.origin?.kind && !row.source?.subagent;
const claudeOwnerPrompt = row => claudeTurn(row) ? ownerPrompt(textOf(row.message?.content), { claude: true, human: isHumanOrigin(row) }) : null;
const mailOf = (source, session, event, text, cwd, human) => {
  const mail = screenedMail(text, { human });
  return mail ? [{ cwd, entry: { source, session, event: event ?? null, ...mail } }] : [];
};
const scopedMail = (mail, roots) => mail.filter(m => !roots || (m.cwd && inside(m.cwd, roots))).map(m => m.entry);
const uniqueMail = list => [...new Map(list.map(m => [[m.source, m.session, m.event, m.sha256].join("\0"), m])).values()];

export const claudeOwnerText = row => claudeOwnerPrompt(row)?.text ?? null;

const claudeNativeSession = (rows, file) => rows.find(r => r.type === "user" && r.sessionId)?.sessionId ?? basename(file, ".jsonl");
const claudeState = (rows, workDirs, session) => {
  const firstPrompt = rows.map(claudeOwnerText).find(text => text !== null) ?? null;
  const { child, proof } = childFirstPrompt(firstPrompt ?? "", workDirs, session, "claude");
  return { agent: rows.some(row => row.type === "session_meta" && row.source?.subagent) || child, firstPrompt, proof };
};
const claudeAgent = (rows, workDirs, session) => claudeState(rows, workDirs, session).agent;

export function claudeSessionState(file, { workDirs = [] } = {}) {
  if (!existsSync(file)) return { agent: false, firstPrompt: null, proof: null };
  const rows = rowsOf(file);
  return claudeState(rows, workDirs, claudeNativeSession(rows, file));
}
export const claudeAgentSession = (file, opts) => claudeSessionState(file, opts).agent;

export function claudeHookSession(input, projects, { workDirs = [] } = {}) {
  return Boolean(input?.session_id && input.cwd && inside(input.cwd, projects)
    && !(input.transcript_path && claudeAgentSession(input.transcript_path, { workDirs })));
}

function claudeSessionItems(file, expected = null, workDirs = []) {
  const none = { session: null, items: [], words: [], echoes: [], mail: [] };
  if (!existsSync(file)) return none;
  const rows = rowsOf(file);
  if (claudeAgent(rows, workDirs, claudeNativeSession(rows, file))) return none;
  const fileSession = basename(file, ".jsonl");
  const session = expected ?? (rows.some(r => r.sessionId === fileSession) ? fileSession : rows.find(r => r.sessionId)?.sessionId ?? fileSession);
  const seen = new Set(), items = [], mail = [];
  for (const row of rows) {
    if (row.sessionId && row.sessionId !== session || expected && !row.sessionId) continue;
    const prompt = claudeOwnerPrompt(row), event = row.promptId ?? row.uuid;
    if (!prompt && claudeTurn(row)) mail.push(...mailOf("claude", session, event, textOf(row.message?.content), row.cwd, isHumanOrigin(row)));
    if (!prompt || event && seen.has(event)) continue;
    if (event) seen.add(event);
    items.push({ ...prompt, time: row.timestamp ?? null, cwd: row.cwd, event });
  }
  return { session, items, words: numberWords(session, items, "claude"), echoes: [], mail };
}

function claudeTranscript(file, roots, expected, workDirs = []) {
  const { items, words, echoes, mail } = claudeSessionItems(file, expected, workDirs);
  const inScope = item => item.cwd && inside(item.cwd, roots);
  return { words: roots ? words.filter((_, i) => inScope(items[i])) : words, echoes: roots ? echoes.filter(inScope) : echoes, filteredMail: scopedMail(mail, roots) };
}

export function claudeSessionWords(file, roots = null, { session = null, workDirs = [] } = {}) {
  return claudeTranscript(file, roots, session, workDirs).words;
}

function codexMessages(file) {
  const rows = rowsOf(file);
  const meta = rows.find(r => r.type === "session_meta")?.payload ?? {};
  let cwd = meta.cwd;
  const submitted = [], completed = [], rawResponses = [], session = meta.id ?? meta.session_id ?? file;
  const collect = (items, text, time, event) => {
    const owner = CODEX_INJECTED.test(text.trimStart()) ? null : ownerPromptText(text);
    items.push({ text: owner, time, cwd, event, mail: owner === null ? mailOf("codex", session, event, text, cwd) : [] });
  };
  for (const row of rows) {
    const p = row.payload;
    if (row.type === "turn_context" && p?.cwd) cwd = p.cwd;
    if (row.type === "event_msg" && p?.type === "user_message" && typeof p.message === "string")
      collect(submitted, p.message, row.timestamp, p.id);
    if (row.type === "event_msg" && p?.type === "item_completed" && p.item?.type === "UserMessage")
      collect(completed, textOf(p.item.content), row.timestamp, p.item.id);
    if (row.type === "response_item" && p?.type === "message" && p.role === "user")
      collect(rawResponses, textOf(p.content), row.timestamp, p.id);
  }
  const messages = completed.length ? completed : submitted.length ? submitted : rawResponses;
  return { meta, session, items: messages.filter(i => i.text), mail: messages.flatMap(i => i.mail) };
}

function codexSessionItems({ meta, session, items, mail }, sessions, workDirs = []) {
  if (codexAgentSession(meta) || !items.length && !mail.length) return { session, items: [], words: [], mail: [] };
  if (meta.forked_from_id) {
    const parent = sessions.get(meta.forked_from_id);
    if (parent) {
      let inherited = 0;
      while (inherited < items.length && inherited < parent.items.length) {
        const a = items[inherited], b = parent.items[inherited];
        if (a.text !== b.text || a.event && b.event && a.event !== b.event || a.time && b.time && a.time !== b.time) break;
        inherited++;
      }
      items = items.slice(inherited);
    } else {
      const forkedAt = Date.parse(meta.timestamp ?? "");
      items = items.filter(item => Date.parse(item.time ?? "") > forkedAt);
    }
  }
  if (items.length && childFirstPrompt(items[0].text, workDirs, session, "codex").child) return { session, items: [], words: [], mail: [] };
  return { session, items, words: numberWords(session, items, "codex"), mail };
}

function codexWords(sessionData, roots, sessions, workDirs = []) {
  const { items, words, mail } = codexSessionItems(sessionData, sessions, workDirs);
  return { words: words.filter((_, i) => items[i].cwd && inside(items[i].cwd, roots)), filteredMail: scopedMail(mail, roots) };
}

export const codexSessionWords = (file, roots, { workDirs = [] } = {}) => codexWords(codexMessages(file), roots, new Map(), workDirs).words;

const entries = dir => existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : [];
const jsonl = dir => entries(dir).filter(f => f.isFile() && f.name.endsWith(".jsonl")).map(f => join(dir, f.name));
const projectSessions = dir => entries(dir).filter(p => p.isDirectory()).flatMap(p => jsonl(join(dir, p.name)));
const walk = dir => [...jsonl(dir), ...entries(dir).filter(p => p.isDirectory()).flatMap(p => walk(join(dir, p.name)))];
export const claudeSlug = dir => resolve(dir).replace(/[/.]/g, "-");
const defaultClaude = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const defaultCodex = () => process.env.CODEX_HOME || join(homedir(), ".codex");

function loadCodexSessions(codexHome) {
  const rollouts = [...walk(join(codexHome, "sessions")), ...jsonl(join(codexHome, "archived_sessions"))];
  const sessions = new Map();
  for (const file of rollouts) {
    const session = codexMessages(file), prior = sessions.get(session.session);
    if (!prior || prior.items.length < session.items.length) sessions.set(session.session, session);
  }
  return sessions;
}

export function transcriptWordsReport(roots, { claudeHome = defaultClaude(), codexHome = defaultCodex(), env = process.env, home, sqliteLoader, workDirs = [] } = {}) {
  const claude = projectSessions(join(claudeHome, "projects")).map(file => claudeTranscript(file, roots, null, workDirs));
  const sessions = loadCodexSessions(codexHome);
  const codex = [...sessions.values()].map(s => codexWords(s, roots, sessions, workDirs));
  const antigravity = collectAntigravityWords(roots, { env, workDirs, ...(home !== undefined ? { home } : {}), ...(sqliteLoader ? { sqliteLoader } : {}) });
  const words = [...claude.flatMap(r => r.words), ...codex.flatMap(r => r.words), ...antigravity.words].sort((a, b) => String(a.time).localeCompare(String(b.time)));
  const filteredMail = uniqueMail([...claude, ...codex, antigravity].flatMap(r => r.filteredMail ?? []));
  return { words, filteredMail, antigravity: { skipped: antigravity.skipped, reason: antigravity.reason } };
}

export function transcriptStoreWordsReport(storeProducts, { routeProduct, claudeHome = defaultClaude(), codexHome = defaultCodex(), env = process.env, home, sqliteLoader,
  workDirs = storeProducts.map(p => p.workDir) } = {}) {
  const byProduct = new Map(storeProducts.map(p => [p.name, { words: [], filteredMail: [], antigravity: { skipped: 0, reason: null }, unresolved: [] }]));
  const unresolved = [];
  const routeSession = (source, session, items, words, mail = []) => {
    if (!items.length && !mail.length) return;
    const dirs = [...new Set([...items, ...mail].map(i => i.cwd).filter(Boolean))];
    const routed = routeProduct(dirs, storeProducts);
    if (routed.status === "skip") return;
    if (routed.status === "ambiguous") {
      unresolved.push({ status: "ambiguous", source, session, workspaces: dirs, products: routed.products ?? [], reason: routed.error });
      return;
    }
    const matched = words.filter((_, i) => items[i].cwd && inside(items[i].cwd, routed.projects));
    byProduct.get(routed.product.name).words.push(...matched);
    byProduct.get(routed.product.name).filteredMail.push(...scopedMail(mail, routed.projects));
  };
  for (const file of projectSessions(join(claudeHome, "projects"))) {
    const { session, items, words, mail } = claudeSessionItems(file, null, workDirs);
    routeSession("claude", session, items, words, mail);
  }
  const sessions = loadCodexSessions(codexHome);
  for (const s of sessions.values()) {
    const { session, items, words, mail } = codexSessionItems(s, sessions, workDirs);
    routeSession("codex", session, items, words, mail);
  }
  const ag = collectAntigravityStoreWords(storeProducts, { routeProduct, env, workDirs, ...(home !== undefined ? { home } : {}), ...(sqliteLoader ? { sqliteLoader } : {}) });
  unresolved.push(...ag.unresolved);
  let totalAgSkipped = ag.storeSkipped;
  const allAgReasons = [...ag.storeReasons];
  for (const p of storeProducts) {
    const bucket = byProduct.get(p.name);
    const agBucket = ag.byProduct.get(p.name) ?? { words: [], skipped: 0, reasons: [] };
    totalAgSkipped += agBucket.skipped;
    for (const r of agBucket.reasons) if (!allAgReasons.includes(r)) allAgReasons.push(r);
    bucket.words.push(...agBucket.words);
    bucket.filteredMail = uniqueMail([...bucket.filteredMail, ...(agBucket.filteredMail ?? [])]);
    bucket.words.sort((a, b) => String(a.time).localeCompare(String(b.time)));
    const reasons = [...ag.storeReasons];
    for (const r of agBucket.reasons) if (!reasons.includes(r)) reasons.push(r);
    bucket.antigravity = { skipped: agBucket.skipped + ag.storeSkipped, reason: reasons.length ? reasons.join("; ") : null };
    bucket.unresolved = unresolved.filter(u => !u.products.length || u.products.includes(p.name));
  }
  return { byProduct, unresolved, antigravity: { skipped: totalAgSkipped, reason: allAgReasons.length ? allAgReasons.join("; ") : null } };
}

export function transcriptWords(roots, opts = {}) {
  return transcriptWordsReport(roots, opts).words;
}

const gitDirs = new Map();
const pendingDir = records => {
  if (!gitDirs.has(records)) gitDirs.set(records, git(records, "rev-parse", "--absolute-git-dir"));
  return join(gitDirs.get(records), "self-loop-owner-pending");
};
const discardedPath = path => join(path, "..", "discarded", basename(path));
const mailLedger = records => join(pendingDir(records), "..", "self-loop-owner-mail-filtered.jsonl");

export function recordFilteredMail(records, list, time = new Date().toISOString()) {
  const file = mailLedger(records), key = m => [m.source, m.session, m.event, m.sha256].join("\0");
  const known = new Set(existsSync(file) ? rowsOf(file).map(row => key({ ...row, kind: row.mailKind })) : []), fresh = uniqueMail(list).filter(m => !known.has(key(m)));
  if (fresh.length) appendFileSync(file, fresh.map(m => `${JSON.stringify({ ...m, kind: "orca-mail-candidate", mailKind: m.kind, time })}\n`).join(""), { mode: 0o600 });
  return { file, fresh };
}
export const pendingKey = prompt => basename(prompt.path, ".json");

function savePending(path, value) {
  const folder = join(path, "..");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const draft = join(folder, `.${randomUUID()}.tmp`);
  writeFileSync(draft, JSON.stringify(value), { flag: "wx", mode: 0o600 });
  try { linkSync(draft, path); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  finally { rmSync(draft, { force: true }); }
}

export function queueOwnerPrompt(records, prompt) {
  const key = prompt.pendingKey ?? (prompt.event ? sha(JSON.stringify([prompt.session, prompt.event])) : randomUUID());
  const { pendingKey: _ignored, ...stored } = prompt;
  const path = join(pendingDir(records), `${key}.json`);
  if (!existsSync(discardedPath(path))) savePending(path, stored);
  if (!existsSync(discardedPath(path))) return path;
  rmSync(path, { force: true });
  return null;
}

const deferredPath = (records, session) => join(pendingDir(records), "deferred", `${sha(String(session))}.json`);

export function deferOwnerTurn(records, session, turn) {
  const path = deferredPath(records, session);
  if (!turn) return rmSync(path, { force: true });
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(turn), { mode: 0o600 });
}

export const deferredOwnerTurn = (records, session) => readPending(deferredPath(records, session));

function readPending(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

export function hasPendingForSession(records, session) {
  if (!session) return false;
  const dir = pendingDir(records);
  return entries(dir).some(f => {
    if (!f.isFile() || !f.name.endsWith(".json")) return false;
    const path = join(dir, f.name);
    if (existsSync(discardedPath(path))) return false;
    const prompt = readPending(path);
    return Boolean(prompt && prompt.session === session);
  });
}

function archivePending(path, prompt, note) {
  savePending(discardedPath(path), { ...prompt, note, discardedAt: new Date().toISOString() });
  rmSync(path, { force: true });
}

export function discardOwnerPrompt(records, key, note) {
  if (!/^(?:[0-9a-f]{64}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.test(key) || !note.trim()) return false;
  const path = join(pendingDir(records), `${key}.json`);
  const prompt = readPending(path);
  if (!prompt) return false;
  archivePending(path, prompt, note);
  return true;
}

export function pendingOwnerPrompts(records, session = null) {
  const dir = pendingDir(records);
  return entries(dir).filter(f => f.isFile() && f.name.endsWith(".json")).flatMap(f => {
    const path = join(dir, f.name);
    const prompt = readPending(path);
    if (!prompt || session && prompt.session !== session) return [];
    if (existsSync(discardedPath(path))) {
      rmSync(path, { force: true });
      return [];
    }
    const text = captureOwnerText(prompt.text);
    if (text !== null) return [{ ...prompt, text, path }];
    archivePending(path, prompt, "Rejected by the current owner prompt capture filter");
    return [];
  });
}

const stepIndexOf = event => {
  const m = /^step-(\d+)$/.exec(String(event ?? ""));
  return m ? Number(m[1]) : null;
};

export function reconcileOwnerPrompts(records, words, session = null, echoes = []) {
  const pending = pendingOwnerPrompts(records, session);
  const pool = [...words, ...echoes];
  const candidates = pending.map(prompt => {
    const expectedSource = prompt.source ?? "claude";
    const textMatches = pool.filter(word => {
      if (word.source !== expectedSource || word.session !== prompt.session) return false;
      if (word.text !== prompt.text) {
        const args = word.command && prompt.text.startsWith(word.command) && prompt.text.slice(word.command.length);
        if (!args || !/^\s/.test(args) || args.trimStart() !== word.text.trimStart()) return false;
      }
      return true;
    });
    if (prompt.event) {
      const exact = textMatches.filter(word => word.event === prompt.event);
      if (exact.length || !Number.isInteger(prompt.anchorStep)) return exact;
    }
    if (expectedSource === "antigravity") {
      return textMatches.filter(word => {
        if (Number.isInteger(prompt.anchorStep)) {
          const step = stepIndexOf(word.event);
          if (step === null || step < prompt.anchorStep) return false;
        }
        const diff = Math.abs(Date.parse(word.time) - Date.parse(prompt.time));
        return Number.isFinite(diff) && diff <= 10_000;
      });
    }
    return textMatches.filter(word => {
      const afterHook = Date.parse(word.time) - Date.parse(prompt.time);
      return afterHook >= 0 && afterHook <= 2_000;
    });
  });
  const counts = new Map();
  for (const matches of candidates) for (const w of matches) counts.set(w, (counts.get(w) ?? 0) + 1);
  const unresolved = [];
  for (const [i, prompt] of pending.entries()) {
    const matches = candidates[i];
    if (matches.length === 1 && (prompt.event || counts.get(matches[0]) === 1)) rmSync(prompt.path, { force: true });
    else unresolved.push(prompt.path);
  }
  return unresolved;
}

const HARNESS_ADAPTERS = {
  claude: {
    sessionId: input => input?.session_id,
    transcriptPath: input => input?.transcript_path,
    transcript: (file, projects, session, workDirs) => claudeTranscript(file, projects, session, workDirs),
  },
  antigravity: {
    sessionId: input => input?.conversationId,
    transcriptPath: input => input?.transcriptPath,
    transcript: (file, projects, session, workDirs) => antigravityTranscript(file, projects, session, { workDirs }),
  },
};

export function syncPromptSession(harness, records, projects, input, { workDirs = [] } = {}) {
  const adapter = HARNESS_ADAPTERS[harness];
  const session = adapter.sessionId(input);
  const path = adapter.transcriptPath(input);
  const { words, echoes } = path ? adapter.transcript(path, projects, session, workDirs) : { words: [], echoes: [] };
  if (words.length) appendWords(records, words);
  return { pending: reconcileOwnerPrompts(records, words, session, echoes), words, echoes };
}

export function syncClaudePromptSession(records, projects, input) {
  return syncPromptSession("claude", records, projects, input);
}

export const parseWords = text => text.split("\n").filter(Boolean).map(l => JSON.parse(l));

export const CLASSES = ["direction", "answer", "routine", "not-owner"];
export const LINKS = { direction: { flag: "intervention", pattern: /^I-\d{4}$/, form: "I-NNNN" },
  answer: { flag: "batch", pattern: /^B-\d{4}$/, form: "B-NNNN" } };

export function markProblem(mark) {
  if (typeof mark?.id !== "string" || !mark.id) return "a mark names the word's ID";
  if (!CLASSES.includes(mark.as)) return `--as must be ${CLASSES.join(", ")}`;
  const link = LINKS[mark.as];
  if (link && !link.pattern.test(mark[link.flag] ?? "")) return `--as ${mark.as} needs --${link.flag} ${link.form}`;
  for (const other of Object.values(LINKS))
    if (other !== link && mark[other.flag] !== undefined) return `--${other.flag} belongs to --as ${Object.keys(LINKS).find(k => LINKS[k] === other)}`;
  return null;
}

export const sameClass = (a, b) => a?.as === b?.as && (LINKS[a.as] ? a[LINKS[a.as].flag] === b[LINKS[a.as].flag] : true);

export function wordClasses(marks) {
  const latest = new Map();
  for (const mark of marks) if (!markProblem(mark)) latest.set(mark.id, mark);
  return latest;
}

export const committedWords = records => parseWords(recordsSnapshot(records).read(WORDS));

export function appendWords(records, words, { message = null, attempts = 5 } = {}) {
  const { commit, value: added } = commitRecords(records, ({ read, add }) => {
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
      if (matches(word.legacyId, word.text) || matches(word.trimmedId, word.text.trim())) continue;
      known.set(word.id, word);
      fresh.push(word);
    }
    if (fresh.length) add(WORDS, appendJsonLines(old, fresh));
    return { message: message ?? `owner: record ${fresh.length} word(s) verbatim`, value: fresh.length };
  }, { attempts });
  return { added, commit };
}

const QUOTE_RECORD_RE = /^(?:purpose\/(P-\d{4})|decisions\/(D-\d{4})|interventions\/(I-\d{4})|blueprint\/(F-\d{4}))\.md$/;
const WORD_CITE_RE = /(?<![\w-])W-[0-9a-zA-Z]+(?![\w-])/g;
const normQuote = text => String(text ?? "").replace(/\s+/g, " ").trim();

function quoteClauses(text) {
  const out = [];
  for (const part of String(text ?? "").split(/(?:\r?\n|[。！？!?；;，,：:]|\.(?:\s|$))+/)) {
    const norm = normQuote(part);
    if (norm.length >= 16) out.push(norm);
  }
  return out;
}

export function findVerbatimQuoteMatches(state, openList) {
  if (!state || !Array.isArray(openList) || !openList.length) return [];
  const snap = typeof state === "string" ? recordsSnapshot(state) : state;
  const paths = snap.files instanceof Map ? [...snap.files.keys()] : [...(snap.files ?? [])];
  const records = [];
  for (const path of paths.sort()) {
    const m = QUOTE_RECORD_RE.exec(path);
    if (!m) continue;
    const raw = snap.read(path) ?? "";
    if (!raw) continue;
    const cited = new Set([...raw.matchAll(WORD_CITE_RE)].map(x => x[0]));
    const quotedSpans = [...raw.matchAll(/(?:「([^」]{16,})」|“([^”]{16,})”|"([^"\r\n]{16,})")/g)]
      .map(x => normQuote(x[1] ?? x[2] ?? x[3])).filter(s => s.length >= 16);
    records.push({ recordId: m[1] || m[2] || m[3] || m[4], path, norm: normQuote(raw), cited, quotedSpans });
  }
  const matches = [];
  for (const w of openList) {
    const rawText = w?.text ?? w?.words ?? "";
    const norm = normQuote(rawText);
    if (norm.length < 10) continue;
    const clauses = norm.length >= 16 ? quoteClauses(rawText) : [];
    for (const rec of records) {
      if (rec.cited.has(w.id)) continue;
      if (rec.norm.includes(norm) || clauses.some(c => rec.norm.includes(c))
        || (norm.length >= 16 && rec.quotedSpans.some(span => norm.includes(span)))) {
        matches.push({ wordId: w.id, recordId: rec.recordId, path: rec.path });
      }
    }
  }
  return matches;
}
