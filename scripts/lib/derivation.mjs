// F-0027, D-0030, D-0070
import { authorityEvidence } from "./authority-cut.mjs";
import { FEATURE_ID, parsePointer } from "./blueprint.mjs";
import { JUDGE_FRAME_STEP } from "./cadence.mjs";
import { HANDOFFS, parseHandoffs } from "./handoff.mjs";
import { sha } from "./owner-words-core.mjs";
import { canonical, parseExactJSON } from "./plan-time-evidence.mjs";
import { renderMetaTask } from "./task-render.mjs";
import { judgeIndependenceProblem } from "./vendor.mjs";

const digest = v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const verified = new WeakMap();
const PROPOSAL = "self-loop-proposal/v1";
const RULING = "self-loop-ruling/v1";
const wordId = /^W-[a-f0-9]{10}$/;
const decisionId = /^D-\d{4}$/;
const reviewerStep = /^reviewer(?:-[a-z]+)+$/;
const claimId = /^[\w.:-]+$/;
const text = v => typeof v === "string" && !!v.trim();
const object = v => v !== null && typeof v === "object" && !Array.isArray(v);
const requireThat = (condition, message) => { if (!condition) throw new Error(message); };
const strings = items => Array.isArray(items) && items.every(text);

const canonicalDigest = value => sha(canonical(value));
const chainDigest = ({ bytes, commit, ...data }) => canonicalDigest([sha(bytes), commit ?? null, data]);

function identifiers(values, pattern, name) {
  requireThat(strings(values) && values.every(id => pattern.test(id)) && new Set(values).size === values.length,
    name + " must be a list of distinct IDs");
  return new Set(values);
}

export function packageClaimIds(pkg, proposal) {
  const keys = ["claimIds", "claims", "claimId"].filter(k => k in pkg);
  requireThat(keys.length <= 1, "ambiguous package claim references");
  if (!keys.length) return proposal.claims.map(c => c.claimId);
  return keys[0] === "claimId" ? [pkg.claimId] : pkg[keys[0]];
}

function authorityRows(p, ids) {
  const rows = p.authorityRecords, paths = new Set();
  requireThat(Array.isArray(rows), "authorityRecords must be a list");
  for (const row of rows) {
    const { path, text: body, claimId } = row ?? {};
    const id = text(path) && /^(?:purpose\/(P-\d{4})|decisions\/(D-\d{4}))\.md$/.exec(path)?.slice(1).find(Boolean);
    requireThat(id && !paths.has(path) && ids.has(claimId) && Object.keys(row).length === 3,
      "invalid authorityRecords path, duplicate destination or unknown claim");
    const declared = text(body) && [...body.split(/^## /m, 1)[0].matchAll(/^id:[ \t]*(.*?)[ \t]*$/gm)];
    requireThat(declared && /^# ([PD]-\d{4})(?=\s|$)/.exec(body)?.[1] === id && !body.includes("\0")
      && declared.length <= 1 && declared.every(m => m[1] === id), "authorityRecords identity mismatch at " + path);
    paths.add(path);
  }
  return rows;
}

function validateScopes(p, step) {
  requireThat(/^reviewer-(?:distill|frame)(?:-[a-z]+)*$/.test(step) && !p.claims.length
    && Array.isArray(p.packages) && !p.packages.length && Array.isArray(p.wordScopes) && p.wordScopes.length
    && !p.answerItems && !p.authorityRecords, "expected a scope-only distill or frame proposal");
  const ids = identifiers(p.wordScopes.map(w => w?.id), wordId, "wordScopes.id");
  requireThat(ids.size === p.sourceWords.length && p.sourceWords.every(id => ids.has(id)), "wordScopes must cover sourceWords");
  for (const w of p.wordScopes) {
    requireThat([w.wordSha256, w.intakeDigest, w.graphDigest].every(digest) && text(w.basis)
      && ["unknown", "global", "local"].includes(w.impact), "missing or malformed scope evidence for " + w.id);
    identifiers(w.packages, /^PL-\d{4}\/[\w.-]+$/, "wordScopes.packages");
    identifiers(w.features, FEATURE_ID, "wordScopes.features");
    identifiers(w.files, /^(?![A-Za-z]:|\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[^\\\x00-\x1f]+$/, "wordScopes.files");
    requireThat(w.impact !== "local" || w.packages.length + w.features.length + w.files.length, "missing local scope seed");
  }
}

function validateProposal(p, step) {
  requireThat(p?.schema === PROPOSAL, "expected " + PROPOSAL);
  identifiers(p.sourceWords, wordId, "sourceWords");
  identifiers(p.sourceDecisions, decisionId, "sourceDecisions");
  requireThat(Array.isArray(p.claims) && (p.claims.length || text(p.noChangeReason)), "supply claims or a noChangeReason");
  if ("noChangeReason" in p) requireThat(text(p.noChangeReason), "invalid noChangeReason");
  const ids = identifiers(p.claims.map(c => c?.claimId), claimId, "claims.claimId");
  for (const c of p.claims) {
    requireThat(strings(c.sourceRefs) && c.sourceRefs.length, c.claimId + " needs sourceRefs");
    for (const key of ["necessity", "costOfInaction", "simplestAlternative", "falsifier"])
      requireThat(text(c[key]), c.claimId + " needs " + key);
    for (const key of ["minVerification", "scope", "externalContract"]) {
      const v = c[key];
      requireThat(text(v) || strings(v) && v.length || object(v) && Object.keys(v).length, c.claimId + " needs " + key);
    }
    requireThat(strings(c.openValueQuestions), c.claimId + " needs an openValueQuestions list");
  }
  if ("packages" in p) {
    requireThat(Array.isArray(p.packages) && p.packages.every(object), "packages must be a list of objects");
    for (const pkg of p.packages) {
      requireThat(text(pkg.id) && /^[\w.-]+$/.test(pkg.id), "package needs a simple id");
      const refs = packageClaimIds(pkg, p);
      identifiers(refs, claimId, "package claimIds");
      requireThat(refs.length && refs.every(id => ids.has(id)), "package must reference proposed claims");
    }
  }
  if ("authorityRecords" in p) authorityRows(p, ids);
  if ("wordScopes" in p) validateScopes(p, step);
  return p;
}

function validateRuling(r, source) {
  requireThat(r?.schema === RULING, "expected " + RULING);
  const proposalStep = /^R-\d{4}-(.+)$/.exec(r.proposalHandoff)?.[1];
  requireThat(text(r.proposalHandoff) && reviewerStep.test(proposalStep), "invalid proposalHandoff");
  requireThat(text(r.proposalDigest) && /^[a-f0-9]{64}$/.test(r.proposalDigest), "invalid proposalDigest");
  requireThat(Array.isArray(r.wordAssessments) && Array.isArray(r.claimRulings), "expected wordAssessments and claimRulings");
  identifiers(r.wordAssessments.map(w => w?.id), wordId, "wordAssessments.id");
  for (const w of r.wordAssessments)
    requireThat(["captured", "missed", "distorted"].includes(w.assessment) && text(w.basis), "invalid word assessment or basis for " + w.id);
  identifiers(r.claimRulings.map(c => c?.claimId), claimId, "claimRulings.claimId");
  const sound = new Set();
  for (const c of r.claimRulings) {
    requireThat(["SOUND", "UNSOUND", "UNSUPPORTED"].includes(c.inference)
      && ["KEEP", "AMEND", "REJECT"].includes(c.disposition) && text(c.basis), "invalid claim ruling or basis for " + c.claimId);
    if (c.inference === "SOUND" && c.disposition === "KEEP") sound.add(c.claimId);
  }
  for (const id of identifiers(r.admittedClaimIds, claimId, "admittedClaimIds"))
    requireThat(sound.has(id), "admittedClaimIds requires SOUND and KEEP for " + id);
  requireThat(r.proposalHandoff === source.proposalHandoff, "proposalHandoff does not match the projected proposal");
  requireThat(r.proposalDigest === source.proposalDigest, "proposalDigest does not match the projected proposal");
  const proposed = new Set(source.proposal.claims.map(c => c.claimId));
  for (const { claimId: id } of r.claimRulings) requireThat(proposed.has(id), "ruling on unknown claim " + id);
  if ("scopeRulings" in r || "wordScopes" in source.proposal) {
    const scopes = source.proposal.wordScopes;
    requireThat(Array.isArray(scopes) && Array.isArray(r.scopeRulings) && r.scopeRulings.length === scopes.length
      && !r.wordAssessments.length && !r.claimRulings.length && !r.admittedClaimIds.length, "scope-only ruling required");
    identifiers(r.scopeRulings.map(w => w?.id), wordId, "scopeRulings.id");
    for (const w of r.scopeRulings) {
      const row = scopes.find(s => s.id === w.id);
      requireThat(row && canonicalDigest(row) === w.scopeDigest && ["KEEP", "REJECT"].includes(w.disposition)
        && text(w.basis), "invalid scope ruling or scopeDigest for " + w.id);
    }
  }
  return r;
}

function checkRole(name, role, step) {
  if (name === "proposal.json") requireThat(role === "reviewer" && reviewerStep.test(step), "proposal.json needs a reviewer-* call");
  else requireThat(role === "judge" && JUDGE_FRAME_STEP.test(step), "ruling.json needs a judge-frame call");
}

function requireIndependence(agent, source, modelVendors) {
  for (const policy of ["vendor", "session"]) {
    const problem = judgeIndependenceProblem(agent, source.handoff.agent, policy, { modelVendors });
    if (problem) throw new Error("derivation of " + source.proposalHandoff + ": " + problem);
  }
}

export function extractHandoffArtifacts({ outputs, tag, role, step, source, agent, modelVendors }) {
  const artifacts = [];
  for (const [name, bytes] of outputs) {
    if (!["proposal.json", "ruling.json", "decisions.json", "scope-change.json"].includes(name)) continue;
    const path = tag + "/out/" + name;
    const root = role === "judge" ? "sealed/judge" : "evidence";
    requireThat(tag === "" || (typeof step === "string" && /^[a-z]+(?:-[a-z]+)*$/.test(step)
      && step.split("-")[0] === role && new RegExp("^" + root + "/[0-9]{4,}/" + step + "-[1-9][0-9]*$").test(tag)),
    "invalid artifact attempt path");
    requireThat(!artifacts.some(a => a.path === path), "duplicate artifact " + name);
    const data = parseExactJSON(bytes);
    if (name === "decisions.json") {
      requireThat(Array.isArray(data) || Array.isArray(data?.questions), "decisions.json needs questions");
      artifacts.push({ path, sha256: sha(bytes), schema: "self-loop-decisions/v1" });
      continue;
    }
    if (name === "scope-change.json") {
      requireThat(role === "actor" && data?.schema === "self-loop-scope-change/v1", "expected Actor scope-change request");
    } else if (name === "proposal.json") {
      checkRole(name, role, step);
      validateProposal(data, step);
    } else {
      checkRole(name, role, step);
      requireThat(source, "ruling.json requires --proposal");
      validateRuling(data, source);
      requireIndependence(agent, source, modelVendors);
    }
    artifacts.push({ path, sha256: sha(bytes), schema: data.schema });
  }
  return artifacts;
}

function evidenceView(state) {
  if (state.records && (state.head || state.revision)) return authorityEvidence(state);
  requireThat(!state.files.has("loop.json") || !parseExactJSON(state.read("loop.json")).authorityCut,
    "active derivation requires a pinned records commit");
  return { cut: null, bytesAt: path => state.files.has(path) ? state.bytes?.(path) ?? Buffer.from(state.read(path)) : null };
}

function auditAttempt(cut, h, commit, path) {
  const tag = path.slice(0, path.lastIndexOf("/out/"));
  const file = tag + "-audit.json", full = h.role === "judge" ? tag + ".md" : h.record;
  requireThat(h.exit === 0 && h.audit.file === file && digest(h.task) && h.view !== commit && cut.ancestor(h.view, commit),
    h.id + " requires a successful attempt and an earlier committed view");
  for (const f of new Set([h.record, full, file, path])) {
    requireThat(h.files.includes(f) && cut.firstPublication(f)?.commit === commit, h.id + " missing first publication of " + f);
  }
  const audit = parseExactJSON(cut.original(file, commit));
  requireThat(audit.id === h.id && audit.role === h.role && audit.attempt === h.attempt && audit.exit === 0
    && Array.isArray(audit.violations) && !audit.violations.length && !audit.truncatedCounts?.violations
    && canonical(audit.agent) === canonical(h.agent), "audit identity or violations mismatch for " + h.id);
  if (full !== h.record) cut.original(h.record, commit);
  const record = new TextDecoder("utf-8", { fatal: true }).decode(cut.original(full, commit));
  const header = /^# (.+)\n\nphase: (.+)\nrole: (.+)\nagent: .*\nview: records@([a-f0-9]{40})\n/.exec(record);
  const parts = /\ntask-lines: (\d+)\n\n## Task \(verbatim\)\n\n```text\n/.exec(record);
  requireThat(header && header[1] === h.id && header[2] === h.phase && header[3] === h.role && header[4] === h.view && parts,
    "attempt record mismatch for " + h.id);
  const lines = record.slice(parts.index + parts[0].length).split("\n"), n = Number(parts[1]);
  const task = lines.slice(0, n).join("\n");
  requireThat(lines[n] === "```" && h.task === sha(task + "\n"), "task digest mismatch for " + h.id);
  const list = key => task.split("\n").find(line => line.startsWith(key + ": "))?.slice(key.length + 2).split(", ") ?? [];
  return { text: task + "\n", pointers: { step: h.step, features: h.features, base: h.product?.base, intakeIds: list("intake"), alarmKeys: list("alarms") } };
}

function verifyTask(proof, source) {
  if (!proof.task) return;
  const binding = source ? { proposalHandoff: source.proposalHandoff, proposalDigest: source.proposalDigest } : {};
  requireThat(renderMetaTask({ ...proof.task.pointers, ...binding }) === proof.task.text,
    "structured task does not match original attempt " + proof.handoff.id);
}

function published(view, row, path) {
  const { cut } = view, { handoff, commit } = view.handoff(row.id);
  const { filesCompacted, ...live } = row;
  if (filesCompacted) {
    requireThat(view.bytesAt("prune/" + filesCompacted.tombstone + ".md") && filesCompacted.count === handoff.files.length && filesCompacted.sha256 === sha(JSON.stringify([...handoff.files].sort()))
      && live.files.every(f => handoff.files.includes(f)), "invalid filesCompacted for " + row.id);
    live.files = handoff.files;
  }
  requireThat(canonical(live) === canonical(handoff), "changed original hand-off " + row.id);
  const active = cut && !cut.ancestor(commit, cut.records);
  requireThat(!active || cut.ancestor(cut.activation, commit), "restore-history: ambiguous publication " + row.id);
  const task = active ? auditAttempt(cut, handoff, commit, path) : null;
  return { handoff, commit, task };
}

function committedArtifact({ handoffs, view }, id, name, schema) {
  const { cut } = view;
  const matching = handoffs.filter(h => h.id === id);
  requireThat(matching.length === 1, "expected one committed hand-off for " + id);
  const [row] = matching;
  checkRole(name, row.role, row.step);
  const root = row.role === "judge" ? "sealed/judge" : "evidence";
  const path = root + "/" + String(row.round).padStart(4, "0") + "/" + row.step + "-" + row.attempt + "/out/" + name;
  const proof = cut || row.filesCompacted && view.handoff ? published(view, row, path) : { handoff: row };
  const h = proof.handoff;
  const refs = h.artifacts?.filter(a => a.schema === schema || a.path === path);
  requireThat(refs?.length === 1 && refs[0].schema === schema && refs[0].path === path && h.files.includes(path),
    id + " needs a committed " + name + " artifact");
  const bytes = cut ? cut.original(path, proof.commit) : view.bytesAt(path) ?? view.original?.(path, proof.commit);
  requireThat(bytes, id + " needs a committed " + name + " artifact");
  requireThat(sha(bytes) === refs[0].sha256, id + " " + name + " sha256 mismatch");
  return { ...proof, bytes, data: parseExactJSON(bytes) };
}

function evidence(state) {
  const view = evidenceView(state);
  const handoffs = parseHandoffs(view.bytesAt(HANDOFFS)?.toString() ?? "");
  view.preload?.(handoffs.filter(h => h.artifacts?.length).flatMap(h =>
    [h.record, h.audit.file, h.audit.file?.replace(/-audit\.json$/, ".md"), ...h.artifacts.map(a => a.path)].filter(Boolean)));
  return { view, handoffs };
}

function proposalFrom(id, context) {
  const proof = committedArtifact(context, id, "proposal.json", PROPOSAL);
  verifyTask(proof);
  const { handoff, bytes, data, commit } = proof;
  const proposal = validateProposal(data, handoff.step);
  return { handoff, bytes, proposal, proposalHandoff: id, proposalDigest: canonicalDigest(proposal), commit };
}

export function readProposal(state, id) {
  return proposalFrom(id, evidence(state));
}

export function verifyDerivationChain(state, { from, ruling }) {
  requireThat(text(ruling), "a committed --ruling is required");
  const context = evidence(state), { view } = context, { cut } = view;
  const judge = committedArtifact(context, ruling, "ruling.json", RULING);
  const source = proposalFrom(from ?? judge.data?.proposalHandoff, context);
  const data = validateRuling(judge.data, source);
  if (judge.task) {
    requireThat(cut.ancestor(source.commit, judge.handoff.view) && judge.handoff.phase === source.handoff.phase,
      "proposal must be present at the ruling view in the same phase");
    verifyTask(judge, source);
    requireThat(data.wordAssessments.every(w => source.proposal.sourceWords.includes(w.id)), "assessment outside sourceWords");
    if (source.proposal.wordScopes) requireThat(digest(source.handoff.projectedWordsDigest)
      && source.handoff.projectedWordsDigest === judge.handoff.projectedWordsDigest, "scope targeted words differ");
  }
  const config = parseExactJSON(view.bytesAt("loop.json", judge.task ? judge.handoff.view : judge.commit) ?? "{}");
  requireIndependence(judge.handoff.agent, source, config.modelVendors);
  const admitted = new Set(data.admittedClaimIds);
  const claims = source.proposal.claims.filter(c => admitted.has(c.claimId));
  const chain = { ...source, ruling: data, rulingHandoff: ruling, rulingDigest: canonicalDigest(data), judge: judge.handoff, claims };
  if (view.original) verified.set(chain, chainDigest(chain));
  return chain;
}

export function projectAuthorityRecords(chain) {
  requireThat(verified.has(chain) && verified.get(chain) === chainDigest(chain), "expected an unchanged verified derivation chain");
  const ids = new Set(chain.claims.map(c => c.claimId));
  const rows = authorityRows(chain.proposal, new Set(chain.proposal.claims.map(c => c.claimId)))
    .filter(row => ids.has(row.claimId)).map(row => ({ ...row }));
  requireThat(rows.length, "no admitted authority records to publish");
  return rows.sort((a, b) => a.path < b.path ? -1 : 1);
}

export function projectTargetWords({ role, step, words, open = [], ids = [], intakes = [] }) {
  if (!(role === "reviewer" && /^reviewer-(?:distill|frame)(?:-[a-z]+)*$/.test(step)
    || role === "judge" && JUDGE_FRAME_STEP.test(step))) return null;
  const selected = new Set(ids.length ? ids : open.map(w => typeof w === "string" ? w : w.id));
  const byId = new Map(intakes.map(row => [row.id, row]));
  const entries = [];
  for (const { id, time, source, sha256, text } of words) {
    if (!selected.delete(id)) continue;
    requireThat(sha(text) === sha256, "word sha256 mismatch for " + id);
    entries.push({ id, time, source, sha256, text, intake: byId.get(id) ?? null });
  }
  requireThat(!selected.size, "unknown target words: " + [...selected].join(", "));
  const json = JSON.stringify(entries, null, 2) + "\n";
  const md = entries.map(w => "## " + w.id + "\n\n" + w.text + "\n").join("\n");
  return { json, md, projectedWordsDigest: sha(json) };
}

export function projectBlueprintFeature(chain, { feature, phase, title, depends = [], decisions = chain.proposal.sourceDecisions }) {
  const { claims, rulingHandoff, rulingDigest, proposalHandoff, proposalDigest } = chain;
  requireThat(claims.length, "no admitted claims to publish");
  requireThat(FEATURE_ID.test(feature), "expected --feature F-NNNN");
  for (const v of [title, phase]) requireThat(text(v) && !/[\r\n]/.test(v), "title and phase must each fit one line");
  identifiers(depends, FEATURE_ID, "depends");
  identifiers(decisions, decisionId, "decisions");
  const requirements = new Set(claims.flatMap(c => c.sourceRefs).filter(ref => /^P-\d{4}$/.test(ref) || parsePointer(ref)));
  if (!requirements.size) requirements.add("P-0001");
  return [
    "# " + feature + " " + title.trim(), "", "id: " + feature, "phase: " + phase.trim(),
    "requirements: " + [...requirements].join(", "), "depends: " + depends.join(", "), "decisions: " + decisions.join(", "),
    "derivation: " + [rulingHandoff, rulingDigest, proposalHandoff, proposalDigest].join(" "), "",
    "## 已获准的主张", "", "```json", JSON.stringify(claims, null, 2), "```", "",
  ].join("\n");
}
