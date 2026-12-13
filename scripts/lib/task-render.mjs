// F-0027, D-0070, D-0060
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { UsageError } from "./args.mjs";
import { isMetaJudgeStep, JUDGE_FRAME_STEP } from "./blockers.mjs";
import { FEATURE_ID } from "./blueprint.mjs";
import { node } from "./commands.mjs";

const SHA256 = /^[a-f0-9]{64}$/i;
const STEP = /^(reviewer|judge)-[a-z]+(?:-[a-z]+)*$/;
const text = (value, pattern) => typeof value === "string" && pattern.test(value);
const list = value => Array.isArray(value) ? value.join(", ") : value;
const contract = (plan, pkg, features) => [
  `features: ${features}`, "", `# ${pkg.handoff} (${plan.id} :: ${pkg.id})`, "",
  `goal: ${pkg.goal}`, `files: ${(pkg.files ?? []).join(", ")}`, `interface: ${pkg.interface}`, `acceptance: ${pkg.acceptance}`,
];

function featureLine(features, step = "") {
  const ids = typeof features === "string" ? features.split(",").map(s => s.trim()) : features;
  const empty = features === "none" || (Array.isArray(ids) && !ids.length);
  if (empty && (step.startsWith("reviewer-") || JUDGE_FRAME_STEP.test(step))) return "none";
  if (!Array.isArray(ids) || !ids.length || !ids.every(id => text(id, FEATURE_ID)))
    throw new UsageError("features must name F-NNNN IDs");
  return list(ids);
}

function outputHeaders(step) {
  const role = step.split("-")[0];
  let fields = ["VERDICT"];
  if (role === "actor") fields = ["APPEAL"];
  if (role === "critic") fields = ["VERDICT", "ACCEPTANCE", "DISPUTES", "OPENED"];
  if (role === "judge" && !isMetaJudgeStep(step))
    fields = ["VERDICT", "SHA", "AREA", "SUITE", "OPENED", "CLOSED", "SHELVED", "CARRIED", "ACCEPTANCE"];
  return ["", "## Output headers", ...fields.map(field => `${field}:`), ""];
}

export function renderPackageTask({ plan, pkg, planDigest }) {
  if (!Object.hasOwn(plan, "source-handoff") || !text(planDigest, SHA256))
    throw new UsageError("renderPackageTask needs a compiled plan and its SHA-256 digest");
  const step = pkg.handoff.replace(/^R-\d+-/, "");
  const lines = contract(plan, pkg, featureLine(plan.features));
  lines.push("", `plan-digest: ${planDigest}`);
  for (const key of ["source-handoff", "source-digest", "ruling-handoff", "ruling-digest", "claims", "product-base"])
    if (plan[key] !== undefined) lines.push(`${key}: ${list(plan[key])}`);
  for (const key of ["authority", "needs", "reviews"])
    if (pkg[key]?.length) lines.push(`${key}: ${list(pkg[key])}`);
  return [...lines, ...outputHeaders(step)].join("\n");
}

function priorFeatures(state, plan, pkg) {
  const raw = [pkg.features, plan.features, pkg.goal, pkg.interface, pkg.acceptance].filter(Boolean).join(" ");
  const cited = [...new Set([...raw.matchAll(/(?<![\w-])F-\d{4}(?![\w-])/g)].map(m => m[0]))].filter(id => state.files.has(`blueprint/${id}.md`));
  if (cited.length) return list(cited);
  const bp = [...state.files].filter(f => /^blueprint\/F-\d{4}\.md$/.test(f)).sort();
  const phaseRe = new RegExp(`^phase:\\s*${plan.phase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "m");
  const samePhase = bp.filter(f => phaseRe.test(state.read(f)));
  const inferred = (samePhase.length ? samePhase : bp).map(f => f.slice(10, 16));
  return inferred.length ? list(inferred) : pkg.role === "reviewer" ? "none" : "";
}

export function resolvePackageTask({ state, plan, pkg, cfg, materialize = false }) {
  if (Object.hasOwn(plan, "source-handoff")) {
    const path = `plans/${plan.id}.md`;
    const bytes = state.bytes ? state.bytes(path) : state.read(path);
    if (!bytes?.length) throw new Error(`missing committed plan ${path}`);
    const planDigest = createHash("sha256").update(bytes).digest("hex");
    return { task: renderPackageTask({ plan, pkg, planDigest }), taskFile: null };
  }
  const taskFile = resolve(cfg.workDir, pkg.task ?? `tasks/${pkg.handoff}.md`);
  if (existsSync(taskFile)) return { task: readFileSync(taskFile, "utf8"), taskFile };
  const task = [...contract(plan, pkg, priorFeatures(state, plan, pkg)), ""].join("\n");
  if (materialize) {
    mkdirSync(dirname(taskFile), { recursive: true });
    writeFileSync(taskFile, task);
  }
  return { task, taskFile };
}

const SKELETONS = {
  "reviewer-distill": "Derive claims from the projected Owner words and record their sources in out/proposal.json.",
  "reviewer-frame": "Review the direction against purpose, projected words and trajectory. Write proposed claims to out/proposal.json.",
  "reviewer-plan": "Use read-only wt/ and arch-facts.json to propose packages and their external contracts in out/proposal.json.",
  "reviewer-architecture": "Audit the architecture using read-only wt/ and arch-facts.json.",
  "reviewer-diagnosis": "Diagnose each listed alarm from the trajectory and record the supporting evidence.",
  "reviewer-subtraction": "Identify deletions and check which requirements and tests each would affect.",
  "reviewer-consistency": "Check the records for conflicting requirements, decisions and claims.",
  "judge-frame": "Independently assess the derivations against the Owner words. For a supplied proposal.json, record each ruling in out/ruling.json.",
  "judge-comments": "Assess the disputed comments and record the evidence in out/comment-resolutions.json.",
};

export function renderMetaTask({ step, intakeIds = [], proposalHandoff, proposalDigest, alarmKeys = [], base, features = [], ...extra }) {
  if (Object.keys(extra).length) throw new UsageError("meta tasks accept only structured pointers");
  const skeleton = text(step, STEP) && SKELETONS[step.split("-").slice(0, 2).join("-")];
  if (!skeleton) throw new UsageError("unknown meta task step");
  const lines = [`features: ${featureLine(features, step)}`, "", `# ${step}`, "", skeleton, ""];
  if (!Array.isArray(intakeIds) || !intakeIds.every(id => text(id, /^W-[0-9a-f]{10}$/)))
    throw new UsageError("intakeIds must be Owner word IDs");
  if (intakeIds.length) lines.push(`intake: ${list(intakeIds)}`);
  if (proposalHandoff !== undefined || proposalDigest !== undefined) {
    if (!text(proposalHandoff, /^R-\d{4}-reviewer(?:-[a-z]+)*$/) || !text(proposalDigest, SHA256))
      throw new UsageError("proposal needs a reviewer hand-off ID and SHA-256 digest");
    lines.push(`proposal-handoff: ${proposalHandoff}`, `proposal-digest: ${proposalDigest}`);
  }
  if (!Array.isArray(alarmKeys) || !alarmKeys.every(key => text(key, /^[a-z][a-z0-9-]*:[^\s,\x00-\x1f]+$/)))
    throw new UsageError("alarmKeys must be structured alarm keys");
  if (alarmKeys.length) lines.push(`alarms: ${list(alarmKeys)}`);
  if (base !== undefined) {
    if (!text(base, /^[a-f0-9]{40}$/)) throw new UsageError("base must be a full commit SHA");
    lines.push(`base: ${base}`);
  }
  return [...lines, ...outputHeaders(step)].join("\n");
}

function changedLine(bytes, offset) {
  if (offset === bytes.length) return "(end of file)";
  const start = offset ? bytes.lastIndexOf(10, offset - 1) + 1 : 0;
  const end = bytes.indexOf(10, offset);
  const line = bytes.subarray(start, end < 0 ? bytes.length : end + 1);
  const value = line.toString("utf8");
  return Buffer.from(value).equals(line) ? JSON.stringify(value) : `hex ${line.toString("hex")}`;
}

export function verifyRenderedTask(expected, actual, { records, plan, pkg }) {
  const a = Buffer.from(expected), b = Buffer.from(actual);
  if (a.equals(b)) return { ok: true };
  let offset = 0, line = 1;
  while (a[offset] === b[offset]) {
    if (a[offset] === 10) line++;
    offset++;
  }
  const diff = `@@ line ${line}, byte ${offset + 1} @@\n- ${changedLine(a, offset)}\n+ ${changedLine(b, offset)}`;
  const command = node("plan.mjs", "render-task", "--records", records, "--plan", plan, "--package", pkg);
  return { ok: false, diff, command, message: `--task differs from the rendered task\n${diff}\nRegenerate with ${command}` };
}
