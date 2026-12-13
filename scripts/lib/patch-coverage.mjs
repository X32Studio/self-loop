// F-0027, D-0060, D-0064, D-0070, D-0072
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { policyProof } from "./authority-check.mjs";
import { JUDGE_FRAME_STEP } from "./blockers.mjs";
import { addedProse } from "./comments.mjs";
import { isAncestorFast, parentsOfFast } from "./dag.mjs";
import { git, gitOk, run } from "./git-plumbing.mjs";
import { HANDOFFS, parseUniqueJSON } from "./handoff.mjs";
import { landingProblems } from "./landing-proof.mjs";
import { recordsCut } from "./records-stage.mjs";
import { judgeIndependenceProblem, validateJudgeIndependence } from "./vendor.mjs";
import { wordHolds } from "./word-scope.mjs";

const need = (value, reason) => { if (!value) throw new Error(reason); };
const original = "--no-replace-objects";
const PRE_CUT_LEAD_PATHS = ["VERSION", "docs/", "AGENTS.md", "CLAUDE.md", "README.md"];
export const DEFAULT_LEAD_PATHS = Object.freeze(["VERSION"]);
export const PATCH_LIMITS = Object.freeze({ maxLines: 20, maxFiles: 3, maxConsecutive: 2 });
const resetRoles = new Set(["actor", "critic", "judge"]);
const regular = new Set(["000000", "100644", "100755"]);
const decode = buf => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);

export function nextPatch(handoffs, phase) {
  let count = 0, number = 0;
  for (const h of handoffs) {
    if (h.role === "lead-patch") number = Math.max(number, Number(h.id.slice(3)));
    if (phase !== h.phase) continue;
    if (h.role === "lead-patch") count++;
    else if (resetRoles.has(h.role) && !h.deferred && (h.exit ?? 0) === 0) count = 0;
  }
  need(count < PATCH_LIMITS.maxConsecutive, `consecutive lead-patch limit reached (${count}/${PATCH_LIMITS.maxConsecutive}), dispatch a planned actor`);
  return "LP-" + String(number + 1).padStart(4, "0");
}

function checkPath(path) {
  const parts = path.split("/");
  need(!path.includes("\\") && !parts.some(p => !p || p === "." || p === ".." || p.toLowerCase() === ".git"), "invalid patch path: " + path);
  need(parts[0].toLowerCase() !== "sealed" && !(parts[0] === ".self-loop" && parts[1]?.toLowerCase() === "sealed"),
    "disallowed sealed path in patch: " + path);
}

export function inspectPatch(repo, base, tree) {
  const read = (...args) => run("git", [original, "-C", repo, ...args]);
  const diff = flag => decode(read("diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-abbrev", flag, "-z", base, tree, "--")).split("\0").filter(Boolean);
  const raw = diff("--raw"), files = [], prose = [];
  const { maxFiles, maxLines } = PATCH_LIMITS;
  need(raw.length && raw.length % 2 === 0, "diff produces no file changes");
  need(raw.length <= 2 * maxFiles, `changed files (${raw.length / 2}) exceeds hard cap (${maxFiles})`);
  for (let i = 0; i < raw.length; i += 2) {
    const path = raw[i + 1], [old, next, a, b] = raw[i].slice(1).split(" ");
    checkPath(path);
    need(regular.has(old) && regular.has(next), `disallowed file mode (${old} -> ${next}) for ${path}`);
    const content = id => {
      if (/^0+$/.test(id)) return null;
      const bytes = read("cat-file", "blob", id);
      need(!bytes.includes(0), "binary file " + path + " is not allowed in a lead micro-patch");
      return decode(bytes);
    };
    files.push(path);
    prose.push({ path, before: content(a), after: content(b) });
  }
  let added = 0, deleted = 0;
  const rows = diff("--numstat");
  need(rows.length === files.length, "changed file count mismatch");
  for (const [i, row] of rows.entries()) {
    const m = /^(\d+)\t(\d+)\t(.*)$/s.exec(row);
    need(m && m[3] === files[i], "binary file or invalid line count for " + files[i]);
    added += Number(m[1]);
    deleted += Number(m[2]);
  }
  const total = added + deleted;
  need(total, "no changed lines in diff");
  need(total <= maxLines, `changed lines (${total} = +${added}/-${deleted}) exceeds hard cap (${maxLines})`);
  const issues = addedProse(prose);
  need(!issues.length, "added prose or pending comment(s) refused (D-0016): " + issues.map(p => p.path + ":" + p.line + ": " + p.text).join("; "));
  return { files: files.sort(), stats: { added, deleted, total } };
}

export function deliveryAuthority(repo, snap, preCutConfig) {
  const state = snap && { ...snap, product: repo ? resolve(repo) : undefined };
  const cut = state && recordsCut(state);
  if (!cut) {
    need(!preCutConfig?.authorityCut, "missing committed authorityCut");
    return { cfg: preCutConfig, paths: () => preCutConfig?.leadPaths ?? PRE_CUT_LEAD_PATHS };
  }
  const cfg = parseUniqueJSON(state.read("loop.json"));
  const configured = resolve(state.records, cfg.product);
  const common = p => realpathSync(git(p, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  need(!repo || common(configured) === common(repo), "authorityCut: mismatched product repository");
  state.product = configured;
  policyProof(state);
  const old = cut.records && parseUniqueJSON(cut.bytesAt("loop.json", cut.records).toString());
  const paths = sha => cut.hasProduct(sha) ? old?.leadPaths ?? PRE_CUT_LEAD_PATHS : DEFAULT_LEAD_PATHS;
  return { cfg: { ...cfg, provenanceBaseline: cfg.provenanceBaseline ?? cut.product }, state, cut, paths };
}

const codeRole = h => h.role === "actor" || h.role === "critic" || (h.role === "judge" && !JUDGE_FRAME_STEP.test(h.step));

function provePatch(repo, h, prior, cut) {
  const { base, commit } = h.product;
  need(same(parentsOfFast(repo, commit), [base]), h.id + " invalid patch parent");
  if (h.audit.tree) need(h.audit.tree === git(repo, original, "rev-parse", commit + "^{tree}"), h.id + " patch tree mismatch");
  const { files, stats } = inspectPatch(repo, base, commit);
  need(same(files, [...h.files].sort()) && same(stats, h.lines), h.id + " actual paths or lines differ from patch audit");
  need(h.id === nextPatch(prior, h.phase), h.id + " invalid patch sequence");
  if (cut) {
    const first = cut.handoff(h.id);
    need(same(first.handoff, h) && cut.ancestor(cut.activation, first.parent) && isAncestorFast(repo, cut.product, base),
      h.id + " changed or unanchored patch");
  }
}

export function deliveryProof({ repo, authority, handoffs, target, baseline }) {
  const { state, cut } = authority;
  const patches = [], active = new Map();
  const ancestor = (a, b) => isAncestorFast(repo, a, b);
  const prove = (h, mode) => {
    const { base, commit } = h.product;
    const tree = git(repo, original, "rev-parse", "--verify", commit + "^{tree}");
    const errors = landingProblems({ state, product: state.product, handoff: h, candidate: { base, commit, tree }, mode });
    need(!errors.length, h.id + " landing-proof: " + errors.map(e => e.detail).join(", "));
  };
  if (cut) {
    need(cut.hasProduct(target) || ancestor(cut.product, target), "target outside authorityCut product lineage");
    cut.prefixLength(HANDOFFS);
  }
  for (const [index, h] of handoffs.entries()) {
    if (h.role !== "lead-patch" && (!cut || !codeRole(h))) continue;
    const c = h.product?.commit;
    if (!c || !ancestor(c, target) || (!cut && baseline && ancestor(c, baseline))) continue;
    if (cut && cut.hasProduct(c)) {
      const first = cut.handoff(h.id);
      if (cut.ancestor(first.commit, cut.records)) {
        if (codeRole(h) && (!baseline || !ancestor(c, baseline))) {
          const paths = [h.record, ...h.files.filter(p => p.startsWith("sealed/") && p.endsWith(".md"))];
          if (h.dispatch?.plan) paths.push("plans/" + h.dispatch.plan + ".md");
          for (const path of paths) if (state.files.has(path) && !cut.hasRecord(path))
            cut.original(path, cut.bytesAt(path, cut.records) ? cut.records : first.commit);
        }
        continue;
      }
    }
    if (h.role === "lead-patch") {
      if (cut || baseline || h.audit.tree) provePatch(repo, h, handoffs.slice(0, index), cut);
      patches.push(h);
    } else {
      prove(h, "replay");
      active.set(h.id, h);
    }
  }
  function use(priors, judge) {
    let holds;
    for (const h of active.values()) {
      if (h !== judge && priors.some(c => h.product.commit !== target && ancestor(h.product.commit, c))) continue;
      prove(h, "use");
      if (h.dispatch && state.files.has("owner/words.jsonl")) {
        holds ??= wordHolds(state, { phase: h.phase });
        const key = h.dispatch.plan + "/" + h.dispatch.package;
        const held = [...holds.global, ...(holds.byPackage.get(key) ?? []).map(x => x.id)];
        need(!held.length, key + " is frozen by owner word " + held.join(", "));
      }
    }
  }
  function review(critics, end, priors = []) {
    const missing = patches.filter(lp => ancestor(lp.product.commit, end) && !priors.some(c => ancestor(lp.product.commit, c))
      && !critics.some(cr => {
        if (cr.phase !== lp.phase || !cr.product || cr.audit?.violations !== 0 || (cr.exit ?? 0) !== 0
          || handoffs.indexOf(cr) <= handoffs.indexOf(lp) || !ancestor(lp.product.commit, cr.product.base)
          || !ancestor(cr.product.base, cr.product.commit) || !ancestor(cr.product.commit, end)) return false;
        if (cut && !cut.ancestor(cut.handoff(lp.id).commit, cr.view)) return false;
        if (!lp.agent) return true;
        return !judgeIndependenceProblem(cr.agent, lp.agent, authority.cfg.judgeIndependence ?? "vendor", { modelVendors: authority.cfg.modelVendors })
          && (!lp.agent.session || lp.agent.session !== cr.agent?.session);
      }));
    return missing.length ? "missing independent post-patch critic for " + missing.map(h => h.id + " (" + h.files.join(", ") + ")").join(", ") : null;
  }
  return { use, review, patches, active };
}

const SHA = /^[0-9a-f]{40}$/, ZERO_SHA = /^0+$/;
function readGitBlobs(repo, specs) {
  if (!specs.length) return [];
  const r = spawnSync("git", ["-C", repo, original, "cat-file", "--batch"], { input: `${specs.join("\n")}\n`, maxBuffer: 1 << 26 });
  if (r.status !== 0 || !Buffer.isBuffer(r.stdout)) return specs.map(() => null);
  const out = r.stdout, res = [];
  for (let i = 0, at = 0; i < specs.length; i++) {
    const nl = out.indexOf(10, at);
    if (nl < 0) { res.push(null); continue; }
    const header = out.subarray(at, nl).toString("utf8");
    if (header.endsWith(" missing") || header.endsWith(" ambiguous")) { res.push(null); at = nl + 1; continue; }
    const [, type, size] = header.split(" "), n = Number(size), start = nl + 1;
    res.push(type === "blob" ? out.subarray(start, start + n).toString("utf8") : null);
    at = start + n + 1;
  }
  return res;
}

function blamedCommits(repo, revision, path) {
  const r = spawnSync("git", ["-C", repo, original, "blame", "--porcelain", revision, "--", path], { encoding: "utf8", maxBuffer: 1 << 26 });
  if (r.status !== 0) return null;
  const res = [];
  for (let sha = null, lines = r.stdout.split("\n"), i = 0; i < lines.length; i++) {
    const m = /^([0-9a-f]{40}) \d+ \d+/.exec(lines[i]);
    if (m) sha = m[1]; else if (lines[i].startsWith("\t") && lines[i].length > 1) res.push(sha);
  }
  return res;
}

export function makeHistoricalPolicyResolver({ records, revision, files, allHandoffs, allRows, currentPolicy, trajectory: TRAJECTORY }) {
  const handoffIdx = new Map((allHandoffs ?? []).map((h, i) => [h, i])), rowIdx = new Map((allRows ?? []).map((r, i) => [r, i]));
  const hasRevLoop = files ? files.has("loop.json") : Boolean(records && revision && gitOk(records, original, "cat-file", "-e", `${revision}:loop.json`));
  const policyCache = new Map(), real = c => (c && SHA.test(c) && !ZERO_SHA.test(c) ? c : null);
  let handoffCommits, rowCommits;
  const parsePolicy = text => {
    if (text === null) return { present: false, ok: false, policy: null };
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { present: true, ok: false, policy: null };
      const v = validateJudgeIndependence(parsed.judgeIndependence);
      return { present: true, ok: v.ok, policy: v.policy };
    } catch { return { present: true, ok: false, policy: null }; }
  };
  const prime = () => {
    if (handoffCommits !== undefined) return;
    handoffCommits = files && !files.has(HANDOFFS) ? null : blamedCommits(records, revision, HANDOFFS);
    rowCommits = files && !files.has(TRAJECTORY) ? null : blamedCommits(records, revision, TRAJECTORY);
    const list = [...new Set([
      ...(allHandoffs ?? []).flatMap((h, i) => (h.role === "judge" || h.role === "critic") ? [real(handoffCommits?.[i]), real(h.view)] : []),
      ...(allRows ?? []).map((r, i) => (r.role === "judge" || r.role === "critic") ? real(rowCommits?.[i]) : null),
    ].filter(Boolean))];
    readGitBlobs(records, list.map(s => `${s}:loop.json`)).forEach((t, i) => policyCache.set(list[i], parsePolicy(t)));
  };
  return (pr, pj) => {
    if (!records || !revision) return [currentPolicy];
    prime();
    const jIdx = pj ? handoffIdx.get(pj) : undefined, rIdx = pr ? rowIdx.get(pr) : undefined;
    if ((jIdx !== undefined && files?.has(HANDOFFS) && !handoffCommits) || (rIdx !== undefined && files?.has(TRAJECTORY) && !rowCommits)) return null;
    const required = [...new Set([real(handoffCommits?.[jIdx]), real(rowCommits?.[rIdx])].filter(Boolean))];
    if (!required.length) return [currentPolicy];
    const reqEntries = required.map(s => policyCache.get(s) ?? { present: false, ok: false, policy: null });
    if (reqEntries.every(e => !e.present)) return hasRevLoop ? null : [currentPolicy];
    if (reqEntries.some(e => !e.present || !e.ok)) return null;
    const policies = [...new Set(reqEntries.map(e => e.policy))], viewSha = real(pj?.view);
    const ve = viewSha && !required.includes(viewSha) ? policyCache.get(viewSha) : null;
    if (ve?.present) { if (!ve.ok) return null; if (!policies.includes(ve.policy)) policies.push(ve.policy); }
    return policies;
  };
}

