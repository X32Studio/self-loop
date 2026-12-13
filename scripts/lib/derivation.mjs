// F-0027, D-0030, D-0070
import { FEATURE_ID, parsePointer } from "./blueprint.mjs";
import { JUDGE_FRAME_STEP } from "./cadence.mjs";
import { HANDOFFS, parseHandoffs } from "./handoff.mjs";
import { sha } from "./owner-words-core.mjs";
import { canonical, parseExactJSON } from "./plan-time-evidence.mjs";
import { judgeIndependenceProblem } from "./vendor.mjs";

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

function validateProposal(p) {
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
    if (name !== "proposal.json" && name !== "ruling.json") continue;
    checkRole(name, role, step);
    const data = parseExactJSON(bytes);
    if (name === "proposal.json") validateProposal(data);
    else {
      requireThat(source, "ruling.json requires --proposal");
      validateRuling(data, source);
      requireIndependence(agent, source, modelVendors);
    }
    artifacts.push({ path: tag + "/out/" + name, sha256: sha(bytes), schema: data.schema });
  }
  return artifacts;
}

function committedArtifact(state, handoffs, id, name, schema) {
  const matching = handoffs.filter(h => h.id === id);
  requireThat(matching.length === 1, "expected one committed hand-off for " + id);
  const [h] = matching;
  checkRole(name, h.role, h.step);
  const root = h.role === "judge" ? "sealed/judge" : "evidence";
  const path = root + "/" + String(h.round).padStart(4, "0") + "/" + h.step + "-" + h.attempt + "/out/" + name;
  const refs = h.artifacts?.filter(a => a.schema === schema || a.path === path);
  requireThat(refs?.length === 1 && refs[0].schema === schema && refs[0].path === path && h.files.includes(path)
    && state.files.has(path), id + " needs a committed " + name + " artifact");
  const bytes = state.bytes(path);
  requireThat(sha(bytes) === refs[0].sha256, id + " " + name + " sha256 mismatch");
  return { handoff: h, bytes, data: parseExactJSON(bytes) };
}

export function readProposal(state, id, handoffs = parseHandoffs(state.read(HANDOFFS))) {
  const { handoff, bytes, data } = committedArtifact(state, handoffs, id, "proposal.json", PROPOSAL);
  const proposal = validateProposal(data);
  return { handoff, bytes, proposal, proposalHandoff: id, proposalDigest: canonicalDigest(proposal) };
}

export function verifyDerivationChain(state, { from, ruling }) {
  requireThat(text(ruling), "a committed --ruling is required");
  const handoffs = parseHandoffs(state.read(HANDOFFS));
  const judge = committedArtifact(state, handoffs, ruling, "ruling.json", RULING);
  const source = readProposal(state, from ?? judge.data?.proposalHandoff, handoffs);
  const data = validateRuling(judge.data, source);
  const config = state.files.has("loop.json") ? JSON.parse(state.read("loop.json")) : {};
  requireIndependence(judge.handoff.agent, source, config.modelVendors);
  const admitted = new Set(data.admittedClaimIds);
  const claims = source.proposal.claims.filter(c => admitted.has(c.claimId));
  return { ...source, ruling: data, rulingHandoff: ruling, rulingDigest: canonicalDigest(data), judge: judge.handoff, claims };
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
