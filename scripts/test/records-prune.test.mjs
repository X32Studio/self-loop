// F-0015, F-0020, F-0021, F-0023, P-0025, P-0027, D-0016, D-0069, R-0055-judge-frame-hygiene, R-0055-judge-frame-alphax, R-0060-judge-frame-doc-system
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { MAX_AUDIT_JSON_BYTES } from "../audit-access.mjs";
import { commentResolutions } from "../lib/comments.mjs";
import { hasPhaseFrame } from "../lib/handoff.mjs";
import { archiveSupersededDesigns, isPrunableHistoryPath, isPrunablePath, liveEvidenceStats, parsePruneManifests, pruneAndCompactRecords, resolvePrunedEntry } from "../lib/records-prune.mjs";
import { check, inspect } from "../records-check.mjs";
import { git, repo } from "./helpers.mjs";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const sha256 = data => createHash("sha256").update(data).digest("hex");
const put = (root, rel, content) => { const full = join(root, rel); mkdirSync(dirname(full), { recursive: true }); writeFileSync(full, content); };
const pad4 = n => String(n).padStart(4, "0");
const mkHandoff = (round, step, role, files, extra = {}) => {
  const sha = extra.sha ?? SHA_A;
  const { sha: _, ...rest } = extra;
  return {
    id: `R-${pad4(round)}-${step}`, time: `2026-11-${String(Math.min(28, 19 + round)).padStart(2, "0")}T00:00:00Z`,
    phase: "v1", round, step, role, attempt: 1, view: sha, agent: { runner: "paseo" },
    product: { base: sha, commit: sha }, audit: { violations: 0 }, record: `rounds/${pad4(round)}-${step}.md`, files, ...rest,
  };
};
const syncIndex = (r, msg, { files = [], config } = {}) => {
  if (files.length) git(r, "add", ...files);
  check(r, { write: true, ...(config ? { config } : {}) });
  git(r, "add", "INDEX.md", ...(existsSync(join(r, "BLUEPRINT.md")) ? ["BLUEPRINT.md"] : [])); git(r, "commit", "-qm", msg);
};
const ciJson = sha => JSON.stringify({ repository: "example/app", sha, ci: "success", ok: true, missing: [], conclusions: { "ci/test": "success" } });
const mkGiantAudit = (id, role = "actor", session) => `${JSON.stringify({
  id, role, attempt: 1, exit: 0, nonce: "n-8", agent: { runner: "paseo", model: "gemini-2.5-flash", ...(session ? { session } : {}) },
  unrecognized: 0, unparsedCalls: 0, toolEvents: 3, violations: [], denied: [], duplicateSuiteRuns: [],
  flags: [...Array.from({ length: 80 }, (_, i) => ({ id: role, command: "z".repeat(18_000), path: `/outside/f-${i}.ts` })), { id: role, command: "cat /sealed/case.mjs", path: "/sealed/case.mjs", forbidden: true }],
}, null, 2)}\n`;
const assertPresence = (r, kept, gone) => { for (const p of kept) assert.equal(existsSync(join(r, p)), true, `keep ${p}`); for (const p of gone) assert.equal(existsSync(join(r, p)), false, `prune ${p}`); };

test("isPrunablePath and isPrunableHistoryPath classify prunable evidence, sealed outputs/audits, designs, and history", () => {
  for (const p of [
    "evidence/0001/actor-1/out/junk.txt", "evidence/0001/actor-1.log.gz", "sealed/judge/0001/judge-1.log.gz",
    "sealed/judge/0001/judge-1-log.jsonl", "sealed/judge/0001/judge-1-audit.json", "sealed/judge/0001/judge-1/out/report.md", "design/old-draft.md",
  ]) assert.equal(isPrunablePath(p), true, p);
  for (const hp of ["rounds/0001-actor.md", "reviews/2026-11-01.md", "delegations/T-0001.md", "plans/PL-0001.md"]) assert.equal(isPrunableHistoryPath(hp), true, hp);
  for (const nh of ["decisions/D-0001.md", "purpose/P-0001.md", "blueprint/F-0001.md", "lessons/L-0001.md"]) assert.equal(isPrunableHistoryPath(nh), false, nh);
  for (const prot of [
    "rounds/0001-actor.md", "decisions/D-0001.md", "prune/PR-0001.md", "design/nested/sub.md", "design/.hidden.md",
    `evidence/0001/time-binding/TB-${"a".repeat(64)}.json`, "evidence/normal-entry/entry.json", "evidence/blueprint/ci.json",
    "sealed/judge/0001/judge-1.md", "sealed/critic/0001/critic-1.md", "sealed/cases/held-out.mjs",
  ]) assert.equal(isPrunablePath(prot), false, prot);
});

test("pruneAndCompactRecords enforces P1-P6 protection, compacts >1 MiB audits in place, and passes records-check", () => {
  const junkBody = "unused build output\n", junkDigest = sha256(junkBody);
  const giantAuditStr = mkGiantAudit("R-0008-actor"), giantSealedAudit = mkGiantAudit("R-0001-judge", "judge", "judge-s1");
  assert.ok(Buffer.byteLength(giantAuditStr, "utf8") > MAX_AUDIT_JSON_BYTES);
  const bigSealedLog = Buffer.alloc(MAX_AUDIT_JSON_BYTES + 4096, 65), tbHash = "b".repeat(64), ciReceipt = ciJson(SHA_A);
  const resPayload = JSON.stringify([{ path: "scripts/x.mjs", source: "c".repeat(64), line: 1, rule: "D-0016", contract: "comment-admission-v2", scope: "comment", language: "js", text: "ok", verdict: "pointer", evidence: "verified" }]) + "\n";
  const handoffs = [
    mkHandoff(1, "actor", "actor", ["rounds/0001-actor.md", "evidence/0001/actor-1-audit.json", "evidence/0001/actor-1/out/junk.txt", "evidence/0001/actor-1/out/proposal.md"], {
      audit: { violations: 0, file: "evidence/0001/actor-1-audit.json" },
      designConflicts: [{ path: "design/core.md", current: sha256("# Core\n"), changed: SHA_A, proposal: "evidence/0001/actor-1/out/proposal.md" }],
    }),
    mkHandoff(1, "reviewer-architecture", "reviewer", ["rounds/0001-reviewer-architecture.md", "evidence/0001/reviewer-architecture-1-audit.json", "evidence/0001/reviewer-architecture-1-arch-facts.json"], { audit: { violations: 0, file: "evidence/0001/reviewer-architecture-1-audit.json" } }),
    mkHandoff(1, "judge", "judge", [
      "rounds/0001-judge.md", "sealed/judge/0001/judge-1.md", "sealed/judge/0001/judge-1-audit.json", "sealed/judge/0001/judge-1.log.gz",
      "sealed/judge/0001/judge-2.log.gz", "sealed/judge/0001/judge-1/out/comment-resolutions.json",
    ], { agent: { runner: "paseo", session: "judge-s1" }, audit: { violations: 0, file: "sealed/judge/0001/judge-1-audit.json" } }),
    mkHandoff(8, "actor", "actor", ["rounds/0008-actor.md", "evidence/0008/actor-1-audit.json"], { audit: { violations: 0, file: "evidence/0008/actor-1-audit.json" } }),
  ];
  const r = repo({
    "README.md": "# records\n", "loop.json": '{"phase":"v1"}\n',
    "records.json": JSON.stringify({ publicImports: ["evidence/0001/public-import.txt"] }) + "\n",
    "purpose/P-0001.md": "# P-0001 Core\n", "blueprint/F-0001.md": "# F-0001 Feature\n\nid: F-0001\nphase: v1\nrequirements: P-0001\n",
    "design/core.md": "# Core\n", "decisions/D-0001.md": "# D-0001 Keep cited\n\nby: owner\nSee evidence/0001/cited.txt\n",
    "plans/PL-0000.md": "# PL-0000 Abandoned Old Plan\n\n## pkg-old\nrole: actor\nhandoff: R-0002-actor-abandoned\n",
    "plans/PL-0001.md": "# PL-0001 Active Plan\n\n## pkg-active\nrole: actor\nhandoff: R-0007-actor-active\n",
    "rounds/0001-actor.md": "# R-0001-actor\n", "rounds/0001-reviewer-architecture.md": "# R-0001-reviewer-architecture\n",
    "rounds/0001-judge.md": "# R-0001-judge\n\nVERDICT: CONVERGED\n", "rounds/0008-actor.md": "# R-0008-actor\n",
    "metrics/handoffs.jsonl": handoffs.map(h => JSON.stringify(h)).join("\n") + "\n",
    "metrics/trajectory.jsonl": `${JSON.stringify({ round: 1, phase: "v1", role: "judge", area: "core", verdict: "CONVERGED", commit: SHA_A, suite: "5/0", ci: "success", ciReceipt: "evidence/0001/ci-traj/receipt.json" })}\n`,
    "metrics/blueprint.jsonl": `${JSON.stringify({ feature: "F-0001", status: "done", time: "2026-11-20T00:00:00Z", by: "lead", note: "done", evidence: { round: "R-0001-judge", commit: SHA_A, ci: "evidence/0001/ci-bp/receipt.json" } })}\n`,
    "metrics/windows.jsonl": `${JSON.stringify({ type: "open", id: "W-0001", phase: "v1", startRound: 7, horizon: 4, goal: "hygiene", invariants: ["tests green"], openedAt: "2026-11-25T00:00:00Z", openedBy: "lead" })}\n`,
    "evidence/0001/ci-traj/receipt.json": ciReceipt, "evidence/0001/ci-bp/receipt.json": ciReceipt,
    [`evidence/0001/time-binding/TB-${tbHash}.json`]: "{}\n", "evidence/normal-entry/entry.json": "{}\n",
    "evidence/blueprint/base.json": "{}\n", "evidence/0001/reviewer-architecture-1-arch-facts.json": "{}\n",
    "evidence/0001/reviewer-architecture-1-audit.json": "{}\n", "evidence/0001/actor-1-audit.json": "{}\n",
    "evidence/0001/actor-1/out/junk.txt": junkBody, "evidence/0001/actor-1/out/proposal.md": "# Conflict proposal\n",
    "evidence/0001/cited.txt": "cited\n", "evidence/0001/public-import.txt": "pub\n",
    "evidence/0002/actor-abandoned-1/out/stale.txt": "abandoned plan round 2\n", "evidence/0003/uncited-old.bin": "old-prunable\n",
    "evidence/0007/actor-active-1/out/keep.txt": "active plan round 7\n",
    "evidence/0007/window-open.txt": "open window round 7\n", "evidence/0008/actor-1-audit.json": giantAuditStr,
    "sealed/judge/0001/judge-1.md": "# Judge full\n", "sealed/critic/0001/critic-1.md": "# Critic full\n",
    "sealed/judge/0001/judge-1-audit.json": giantSealedAudit, "sealed/judge/0001/judge-1/out/comment-resolutions.json": resPayload,
    "sealed/judge/0001/judge-2.log.gz": "small-log",
  });
  put(r, "sealed/judge/0001/judge-1.log.gz", bigSealedLog);
  syncIndex(r, "seed full records", { files: ["sealed/judge/0001/judge-1.log.gz"] });
  assert.equal(commentResolutions(r).length, 1);

  const statsBefore = liveEvidenceStats(inspect(r));
  assert.ok(statsBefore.fileCount >= 10 && statsBefore.oversizedAudits.length === 2);
  const optInThreshold = pruneAndCompactRecords(r, { retainRounds: 2, maxSealedLogBytes: MAX_AUDIT_JSON_BYTES, apply: false });
  assert.equal(optInThreshold.prunedFiles.some(f => f.path === "sealed/judge/0001/judge-2.log.gz"), false);
  const dry = pruneAndCompactRecords(r, { retainRounds: 2, apply: false });
  assert.deepEqual([dry.apply, dry.commit, dry.tombstonePath, existsSync(join(r, "prune/PR-0001.md"))], [false, null, "prune/PR-0001.md", false]);
  assert.deepEqual(dry.prunedFiles.map(f => f.path).sort(), [
    "evidence/0001/actor-1-audit.json", "evidence/0001/actor-1/out/junk.txt", "evidence/0001/reviewer-architecture-1-audit.json",
    "evidence/0002/actor-abandoned-1/out/stale.txt", "evidence/0003/uncited-old.bin", "sealed/judge/0001/judge-1.log.gz", "sealed/judge/0001/judge-2.log.gz",
  ]);
  assert.deepEqual(dry.compactedAudits.map(c => c.path).sort(), ["evidence/0008/actor-1-audit.json", "sealed/judge/0001/judge-1-audit.json"]);
  const applied = pruneAndCompactRecords(r, { retainRounds: 2, apply: true, installHooks: true });
  assert.ok(applied.apply && /^[0-9a-f]{40}$/.test(applied.commit));
  assert.deepEqual([applied.tombstonePath, existsSync(join(r, ".githooks/pre-commit")), git(r, "config", "--local", "--get", "core.hooksPath")], ["prune/PR-0001.md", true, ".githooks"]);
  assertPresence(r, [
    "evidence/0001/ci-traj/receipt.json", "evidence/0001/ci-bp/receipt.json", `evidence/0001/time-binding/TB-${tbHash}.json`,
    "evidence/normal-entry/entry.json", "evidence/blueprint/base.json", "evidence/0001/reviewer-architecture-1-arch-facts.json",
    "evidence/0001/actor-1/out/proposal.md", "evidence/0001/cited.txt", "evidence/0001/public-import.txt",
    "evidence/0007/actor-active-1/out/keep.txt", "evidence/0007/window-open.txt", "evidence/0008/actor-1-audit.json",
    "sealed/judge/0001/judge-1.md", "sealed/critic/0001/critic-1.md", "sealed/judge/0001/judge-1-audit.json", "sealed/judge/0001/judge-1/out/comment-resolutions.json",
  ], ["evidence/0001/actor-1/out/junk.txt", "evidence/0002/actor-abandoned-1/out/stale.txt", "sealed/judge/0001/judge-1.log.gz", "sealed/judge/0001/judge-2.log.gz"]);
  for (const compactedPath of ["evidence/0008/actor-1-audit.json", "sealed/judge/0001/judge-1-audit.json"]) {
    const raw = readFileSync(join(r, compactedPath), "utf8"), parsed = JSON.parse(raw);
    assert.ok(Buffer.byteLength(raw, "utf8") <= MAX_AUDIT_JSON_BYTES && parsed.truncated === true && parsed.flags[0].forbidden === true);
  }
  put(r, "decisions/D-0002.md", `# D-0002 Historical digest refs\n\nby: lead\nPruned: evidence/0001/actor-1/out/junk.txt sha256:${junkDigest}\nCompacted: evidence/0008/actor-1-audit.json sha256:${sha256(giantAuditStr)}\n`);
  syncIndex(r, "cite historical digests", { files: ["decisions/D-0002.md"] });
  const checked = check(r);
  assert.deepEqual([checked.failures, checked.screening.filter(s => s.rule === "digest")], [[], []]);
  const manifests = parsePruneManifests(["prune/PR-0001.md"], p => readFileSync(join(r, p), "utf8"));
  assert.deepEqual([resolvePrunedEntry(manifests, "evidence/0001/actor-1/out/junk.txt")?.action, manifests.get("evidence/0008/actor-1-audit.json")?.action], ["prune-tree", "compacted"]);
  const second = pruneAndCompactRecords(r, { retainRounds: 2, apply: true });
  assert.deepEqual([second.tombstonePath, second.commit, commentResolutions(r).length], [null, null, 1]);
  const jRow = readFileSync(join(r, "metrics/handoffs.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l)).find(h => h.id === "R-0001-judge");
  assert.equal("filesCompacted" in jRow, false);
});

test("records-check refuses forged prune tombstones with non-ancestor originCommit, tampered hash, or non-prunable path", () => {
  const evPath = "evidence/0001/actor-1/out/file.txt", evBytes = "original\n";
  const r = repo({
    "README.md": "# records\n", "rounds/0001-actor.md": "# R-0001-actor\n", [evPath]: evBytes,
    "metrics/handoffs.jsonl": `${JSON.stringify(mkHandoff(1, "actor", "actor", ["rounds/0001-actor.md", evPath]))}\n`,
  });
  const goodOrigin = git(r, "rev-parse", "HEAD");
  git(r, "checkout", "-q", "--orphan", "forged-branch");
  put(r, evPath, evBytes);
  git(r, "add", evPath); git(r, "commit", "-qm", "orphan commit");
  const orphanCommit = git(r, "rev-parse", "HEAD");
  git(r, "checkout", "-q", "main"); git(r, "rm", "-q", evPath);
  const manifest = (path, hash, bytes, origin) => [
    "# PR-0001 Forged", "", "| Path | Action | SHA-256 | Bytes | Origin commit | New SHA-256 | New bytes | Reason |",
    "|---|---|---|---:|---|---|---:|---|", `| \`${path}\` | pruned | \`${hash}\` | \`${bytes}\` | \`${origin}\` | — | — | test |`, "",
  ].join("\n");
  put(r, "prune/PR-0001.md", manifest(evPath, sha256(evBytes), Buffer.byteLength(evBytes), orphanCommit));
  syncIndex(r, "forged non-ancestor", { files: ["prune/PR-0001.md"] });
  assert.ok(check(r).failures.some(f => f.rule === "handoff" && /not an ancestor of HEAD/.test(f.detail)));
  put(r, "prune/PR-0001.md", manifest(evPath, "0".repeat(64), Buffer.byteLength(evBytes), goodOrigin));
  git(r, "add", "prune/PR-0001.md"); git(r, "commit", "-qm", "forged hash");
  assert.ok(check(r).failures.some(f => f.rule === "handoff" && /does not match/.test(f.detail)));
  put(r, "prune/PR-0001.md", manifest(evPath, sha256(evBytes), Buffer.byteLength(evBytes), goodOrigin));
  git(r, "add", "prune/PR-0001.md"); git(r, "commit", "-qm", "valid tombstone");
  assert.deepEqual(check(r).failures, []);
});

test("F-0020 A4: bare evidence/, wildcards, placeholders, and old closed round prose do not block evidence pruning", () => {
  const r = repo({
    "README.md": "# records\n",
    "records.json": JSON.stringify({ publicImports: ["evidence/", "evidence/0001/", "evidence/0001/real-import.txt"] }) + "\n",
    "purpose/P-0014.md": "# P-0014 Hygiene\n\nPrune stale `evidence/` and `evidence/0001/` logs, glob evidence/0001/actor-1* and evidence/0001/<step>/out.txt, plus evidence/0001/foo...bar and evidence/0001/NNNN-audit.json.\n",
    "decisions/D-0001.md": "# D-0001 Cited\n\nby: owner\nKeep evidence/0001/cited-real.txt.\n",
    "rounds/0001-actor.md": "# R-0001-actor\n\nHistorical self-mention evidence/0001/old-round-only.txt.\n",
    "rounds/0008-actor.md": "# R-0008-actor\n\nRecent cite evidence/0001/recent-round-cited.txt.\n",
    "evidence/0001/actor-1/out/prune-me.txt": "stale\n", "evidence/0001/old-round-only.txt": "old-round-only\n",
    "evidence/0001/real-import.txt": "import\n", "evidence/0001/cited-real.txt": "cited\n",
    "evidence/0001/recent-round-cited.txt": "recent-cited\n", "evidence/0008/actor-1/out/keep-recent.txt": "keep\n",
  });
  syncIndex(r, "index");
  const dry = pruneAndCompactRecords(r, { retainRounds: 2, apply: false });
  assert.deepEqual(dry.prunedFiles.map(f => f.path).sort(), ["evidence/0001/actor-1/out/prune-me.txt", "evidence/0001/old-round-only.txt"]);
  const app = pruneAndCompactRecords(r, { retainRounds: 2, apply: true });
  assert.equal(app.prunedFiles.length, 2);
  assertPresence(r, ["evidence/0001/cited-real.txt", "evidence/0001/real-import.txt", "evidence/0001/recent-round-cited.txt"],
    ["evidence/0001/actor-1/out/prune-me.txt", "evidence/0001/old-round-only.txt"]);
  assert.deepEqual(check(r).failures, []);
});

test("F-0020 A4: archiveSupersededDesigns runs iff monoConfigured, enforces protections (a)-(d), and passes records-check archive-design tombstones", () => {
  const oldBody = "# Superseded Draft\n", oldDigest = sha256(oldBody);
  const prod = repo({
    "docs/MONO.md": "# MONO\n\n## 3. Retained Deep-Dive Specifications\n\n| Document Path | Repo | Governed Subsystem IDs | Why Retained |\n|---|---|---|---|\n| `RECORDS.md` | product | records | layout |\n| `design/retained.md` | records | core | deep protocol |\n",
  });
  const handoffs = [
    mkHandoff(1, "actor", "actor", ["rounds/0001-actor.md", "design/obsolete.md", "evidence/0001/actor-1/out/p.md"], {
      designConflicts: [{ path: "design/conflict.md", current: sha256("# Conflict\n"), changed: SHA_A, proposal: "evidence/0001/actor-1/out/p.md" }],
    }),
    mkHandoff(8, "actor", "actor", ["rounds/0008-actor.md", "design/recent.md"]),
  ];
  const r = repo({
    "README.md": "# records\n", "loop.json": JSON.stringify({ phase: "v1" }) + "\n",
    "purpose/P-0001.md": "# P-0001\n\nHistorical note design/obsolete.md\n",
    "decisions/D-0001.md": "# D-0001 Closed\n\nby: owner\nstatus: active\nHistorical ref design/obsolete.md\n",
    "decisions/D-0003.md": "# D-0003 Pending\n\nby: owner\nstatus: pending\nSee design/pending-dec.md\n",
    "blueprint/F-0001.md": "# F-0001 Done\n\nid: F-0001\nphase: v1\nrequirements: P-0001\n\n## Scope\n\nRef design/done-feat.md\n",
    "blueprint/F-0002.md": "# F-0002 Open\n\nid: F-0002\nphase: v1\nrequirements: P-0001\n\n## Scope\n\nRef design/open-feat.md\n",
    "metrics/blueprint.jsonl": [
      { feature: "F-0001", status: "done", time: "2026-11-20T00:00:00Z", by: "lead", note: "done", evidence: { round: "R-0001-judge", commit: SHA_A, ci: "evidence/0001/ci.json" } },
      { feature: "F-0002", status: "building", time: "2026-11-21T00:00:00Z", by: "lead", note: "wip", evidence: {} },
    ].map(x => JSON.stringify(x)).join("\n") + "\n",
    "evidence/0001/ci.json": ciJson(SHA_A),
    "design/obsolete.md": oldBody, "design/done-feat.md": "# Done Feature Design\n", "design/open-feat.md": "# Open Feature Design\n",
    "design/pending-dec.md": "# Pending Decision Design\n", "design/retained.md": "# Retained\n", "design/recent.md": "# Recent\n",
    "design/conflict.md": "# Conflict\n", "design/active-plan.md": "# Active Plan Cited\n", "design/pinned-only.md": "# Pinned Citation Only\n",
    "evidence/0001/actor-1/out/p.md": "# Proposal\n",
    "plans/PL-0001.md": `# PL-0001 Active\n\n## pkg-a\nrole: actor\nhandoff: R-0009-actor-pending\ninterface: design/active-plan.md, design/pinned-only.md@${SHA_A.slice(0, 7)}\n`,
    "rounds/0001-actor.md": "# R-0001-actor\n", "rounds/0001-judge.md": "# R-0001-judge\n\nVERDICT: CONVERGED\n", "rounds/0008-actor.md": "# R-0008-actor\n",
    "metrics/handoffs.jsonl": handoffs.map(h => JSON.stringify(h)).join("\n") + "\n",
  });
  syncIndex(r, "seed");
  const uncfg = archiveSupersededDesigns(r, { retainRounds: 2, apply: false });
  assert.deepEqual([uncfg.monoConfigured, uncfg.archivedDesigns], [false, []]);
  put(r, "loop.json", JSON.stringify({
    phase: "v1", product: prod,
    ssot: { entries: [{ id: "mono", doc: "docs/MONO.md", repo: "product", watch: ["scripts/**"], monoContract: { codeGlobs: ["scripts/*.mjs"] } }] },
  }) + "\n");
  git(r, "add", "loop.json"); git(r, "commit", "-qm", "enable mono ssot");
  const dry = archiveSupersededDesigns(r, { retainRounds: 2, apply: false });
  assert.deepEqual([dry.monoConfigured, dry.retainedDesigns, dry.archivedDesigns.map(d => d.path).sort()],
    [true, ["design/retained.md"], ["design/done-feat.md", "design/obsolete.md", "design/pinned-only.md"]]);
  const app = pruneAndCompactRecords(r, { retainRounds: 2, apply: true });
  assert.deepEqual(app.archivedDesigns.map(d => d.path).sort(), ["design/done-feat.md", "design/obsolete.md", "design/pinned-only.md"]);
  assertPresence(r, ["design/retained.md", "design/recent.md", "design/conflict.md", "design/active-plan.md", "design/open-feat.md", "design/pending-dec.md"], ["design/done-feat.md", "design/obsolete.md", "design/pinned-only.md"]);
  assert.equal(resolvePrunedEntry(parsePruneManifests([app.tombstonePath], p => readFileSync(join(r, p), "utf8")), "design/obsolete.md")?.action, "prune-tree");
  put(r, "decisions/D-0002.md", `# D-0002 Cite archived design\n\nby: lead\nArchived: design/obsolete.md sha256:${oldDigest}\n`);
  syncIndex(r, "cite archived design digest", { files: ["decisions/D-0002.md"] });
  const checked = check(r);
  assert.deepEqual([checked.failures, checked.screening.filter(s => s.rule === "digest")], [[], []]);
  const emptyRetainedRepo = repo({
    "README.md": "# records\n", "loop.json": JSON.stringify({ phase: "v1", ssot: { retainedDesigns: [] } }) + "\n",
    "design/draft.md": "# Old Draft\n", "rounds/0001-actor.md": "# R-0001-actor\n",
    "metrics/handoffs.jsonl": `${JSON.stringify(mkHandoff(1, "actor", "actor", ["rounds/0001-actor.md", "design/draft.md"]))}\n`,
  });
  syncIndex(emptyRetainedRepo, "seed single design");
  const emptyRes = archiveSupersededDesigns(emptyRetainedRepo, { retainRounds: 0, apply: true });
  assert.deepEqual([emptyRes.monoConfigured, emptyRes.archivedDesigns.map(d => d.path), existsSync(join(emptyRetainedRepo, "design/draft.md"))], [true, ["design/draft.md"], false]);
  assert.equal(parsePruneManifests([emptyRes.tombstonePath], p => readFileSync(join(emptyRetainedRepo, p), "utf8")).get("design/draft.md")?.action, "archive-design");
  put(emptyRetainedRepo, emptyRes.tombstonePath, readFileSync(join(emptyRetainedRepo, emptyRes.tombstonePath), "utf8").replace("| archive-design |", "| pruned |"));
  git(emptyRetainedRepo, "add", emptyRes.tombstonePath); git(emptyRetainedRepo, "commit", "-qm", "wrong action for design");
  assert.ok(check(emptyRetainedRepo).failures.some(f => f.rule === "handoff" && /design\/draft\.md/.test(f.detail)));
});

test("F-0021: whole-folder prune-tree emission, oversized >100KB manifest compaction, and resolvePrunedEntry precedence", () => {
  const tb = `evidence/0002/time-binding/TB-${"c".repeat(64)}.json`;
  const files = { "README.md": "# rec\n", [tb]: "{}\n", "rounds/0010-actor.md": "# R-0010-actor\n", "evidence/0010/keep.txt": "recent\n" };
  for (let i = 0; i < 6; i++) files[`evidence/0001/actor-a-1/out/f${i}.txt`] = `body-${i}\n`;
  for (let i = 0; i < 4; i++) files[`evidence/0002/actor-b-1/out/g${i}.txt`] = `part-${i}\n`;
  const r = repo(files);
  const headBefore = git(r, "rev-parse", "HEAD");
  const expectedTree1 = git(r, "rev-parse", `${headBefore}:evidence/0001`);
  const expectedTree2 = git(r, "rev-parse", `${headBefore}:evidence/0002`);
  put(r, "rounds/0001-actor.md", "# R-0001-actor\n");
  put(r, "metrics/handoffs.jsonl", `${JSON.stringify(mkHandoff(1, "actor", "actor", ["rounds/0001-actor.md", "evidence/0001/actor-a-1/out/f0.txt", "evidence/0002/actor-b-1/out/g0.txt"]))}\n`);
  syncIndex(r, "handoff and index", { files: ["rounds/0001-actor.md", "metrics/handoffs.jsonl"] });

  const app = pruneAndCompactRecords(r, { retainRounds: 2, apply: true });
  assert.deepEqual(app.prunedTrees.map(t => [t.dirPath, t.treeSha, t.fileCount]), [["evidence/0001", expectedTree1, 6], ["evidence/0002", expectedTree2, 4]]);
  const parsed = parsePruneManifests([app.tombstonePath], p => readFileSync(join(r, p), "utf8"));
  const hit = resolvePrunedEntry(parsed, "evidence/0001/actor-a-1/out/f5.txt");
  assert.deepEqual([hit?.action, hit?.treeSha, existsSync(join(r, tb))], ["prune-tree", expectedTree1, true]);
  put(r, "decisions/D-0001.md", `# D-0001\n\nby: lead\nRef evidence/0001/actor-a-1/out/f0.txt sha256:${sha256("body-0\n")}\n`);
  syncIndex(r, "cite tree blob", { files: ["decisions/D-0001.md"] });
  const checked = check(r);
  assert.deepEqual([checked.failures, checked.screening.filter(s => s.rule === "digest")], [[], []]);

  const ovFiles = { "README.md": "# rec\n", "evidence/0004/keep-partial.txt": "keep\n", "evidence/0004/prune-partial.txt": "partial\n", "evidence/0005/keep-ci.json": "{}\n", "evidence/0005/p1.txt": "a\n", "evidence/0005/p2.txt": "b\n" };
  for (let d = 1; d <= 3; d++) for (let i = 0; i < 240; i++) ovFiles[`evidence/${pad4(d)}/actor-1/out/item-${pad4(i)}.txt`] = `v${d}-${i}\n`;
  const ov = repo(ovFiles), ovOrigin = git(ov, "rev-parse", "HEAD");
  const ovRows = Object.entries(ovFiles).filter(([p]) => p.startsWith("evidence/") && !p.includes("keep-"))
    .map(([p, body]) => `| \`${p}\` | pruned | \`${sha256(body)}\` | \`${Buffer.byteLength(body)}\` | \`${ovOrigin}\` | — | — | uncited evidence outside retainRounds=5 |`);
  git(ov, "rm", "-q", "-r", "evidence/0001", "evidence/0002", "evidence/0003", "evidence/0004/prune-partial.txt", "evidence/0005/p1.txt", "evidence/0005/p2.txt");
  const bigPr = [
    "# PR-0001 Oversized", "", "id: PR-0001", "date: 2026-11-29T00:00:00Z", `baseCommit: ${ovOrigin}`, "retainRounds: 5", "", "## Manifest", "",
    "| Path | Action | SHA-256 | Bytes | Origin commit | New SHA-256 | New bytes | Reason |", "|---|---|---|---:|---|---|---:|---|", ...ovRows, "",
  ].join("\n");
  assert.ok(Buffer.byteLength(bigPr, "utf8") > 100 * 1024);
  put(ov, "prune/PR-0001.md", bigPr);
  syncIndex(ov, "oversized manifest", { files: ["prune/PR-0001.md"] });
  const comp = pruneAndCompactRecords(ov, { retainRounds: 5, apply: true });
  assert.ok(comp.compactedManifests.length === 1 && statSync(join(ov, "prune/PR-0001.md")).size < 4096);
  const compMap = parsePruneManifests(["prune/PR-0001.md"], p => readFileSync(join(ov, p), "utf8"));
  assert.deepEqual([compMap.get("evidence/0001")?.action, compMap.get("evidence/0005")?.action, compMap.get("evidence/0005")?.fileCount, compMap.get("evidence/0004/prune-partial.txt")?.action, compMap.has("evidence/0004")], ["prune-tree", "prune-tree", 2, "pruned", false]);
  assert.deepEqual([check(ov).failures, pruneAndCompactRecords(ov, { retainRounds: 5, apply: true }).commit], [[], null]);
});

test("F-0021: P4 sealed/out & audit pruning, P5 closed-round cited evidence, and archiveHistory on small and multi-round repos", () => {
  const extraKinds = [
    { kind: "Delegations", path: "delegations/T-NNNN.md", changes: "immutable", citedAs: "T-NNNN" },
    { kind: "Reviews", path: "reviews/<slug>.md", changes: "immutable" },
  ];
  const files = {
    "README.md": "# rec\n", "loop.json": JSON.stringify({ phase: "v1", ssot: { retainedDesigns: [] } }) + "\n",
    "records.json": JSON.stringify({ extraKinds }) + "\n", "purpose/P-0001.md": "# P-0001 Core\n\nstatus: active\n",
    "decisions/D-0001.md": "# D-0001 Closed evidence cite\n\nby: owner\nSee evidence/0001/decision-cited.txt.\n",
    "blueprint/F-0001.md": "# F-0001 Done\n\nid: F-0001\nphase: v1\nrequirements: P-0001\n",
    "blueprint/F-0002.md": "# F-0002 Open\n\nid: F-0002\nphase: v1\nrequirements: P-0001\n\n## Scope\n\nNeeds evidence/0001/open-feature.txt.\n",
    "lessons/L-0001.md": "# L-0001 Lesson\n", "interventions/I-0001.md": "# I-0001\n\nraised-first: R-0002-actor\n",
    "engines/actor.md": "# Actor\n", "plans/PL-0001.md": "# PL-0001 Old\n\nscope: a\nphase: v1\n",
    "plans/PL-0002.md": "# PL-0002 Active\n\nscope: a\nphase: v1\nsupersedes: PL-0001\n",
    "evidence/0001/decision-cited.txt": "old cited blob\n", "evidence/0001/open-feature.txt": "still open\n",
    "evidence/0001/ci.json": ciJson(SHA_B), "sealed/judge/0001/judge-1.md": "# Judge ruling\n",
    "sealed/critic/0001/critic-1.md": "# Critic ruling\n", "sealed/judge/0001/judge-1/out/suite.tap": "TAP version 13\n",
    "sealed/judge/0001/judge-1/out/raw.log": "raw output\n", "sealed/judge/0001/judge-1-audit.json": '{"violations":0}\n',
    "rounds/0001-judge.md": "# R-0001-judge\n", "rounds/0003-critic.md": "# R-0003-critic\n\nVERDICT: PASS\nACCEPTANCE: pass\nDISPUTES: -\nOPENED: -\n",
    "rounds/0001-actor.md": "# R-0001-actor\n", "rounds/0002-actor.md": "# R-0002-actor\n", "rounds/0008-actor.md": "# R-0008-actor\n",
    "reviews/0001-review.md": "# Review 1\n", "delegations/T-0001.md": "# T-0001\n",
    "metrics/trajectory.jsonl": `${JSON.stringify({ round: 8, phase: "v1", role: "judge", area: "core", verdict: "CONVERGED", commit: SHA_B, suite: "5/0", ci: "success", ciReceipt: "evidence/0001/ci.json" })}\n`,
    "metrics/blueprint.jsonl": [
      { feature: "F-0001", status: "done", time: "2026-11-20T00:00:00Z", by: "lead", note: "done", evidence: { round: "R-0003-critic", commit: SHA_B, ci: "evidence/0001/ci.json" } },
      { feature: "F-0002", status: "building", time: "2026-11-21T00:00:00Z", by: "lead", note: "wip", evidence: {} },
    ].map(x => JSON.stringify(x)).join("\n") + "\n",
    "metrics/handoffs.jsonl": [
      mkHandoff(1, "actor", "actor", ["rounds/0001-actor.md", "evidence/0001/decision-cited.txt"], { sha: SHA_B }),
      mkHandoff(1, "judge", "judge", [
        "rounds/0001-judge.md", "sealed/judge/0001/judge-1.md", "sealed/judge/0001/judge-1-audit.json",
        "sealed/judge/0001/judge-1/out/suite.tap", "sealed/judge/0001/judge-1/out/raw.log",
      ], { sha: SHA_B, audit: { violations: 0, file: "sealed/judge/0001/judge-1-audit.json" } }),
      mkHandoff(3, "critic", "critic", ["rounds/0003-critic.md"], { sha: SHA_B }),
    ].map(h => JSON.stringify(h)).join("\n") + "\n",
  };
  const r = repo(files);
  syncIndex(r, "seed hygiene v2", { config: { extraKinds } });

  const withRetain = pruneAndCompactRecords(r, { retainRounds: 2, retainHistory: 1, apply: false });
  assert.deepEqual(["reviews/0001-review.md", "delegations/T-0001.md", "rounds/0001-actor.md"].map(p => withRetain.archivedHistory.some(h => h.path === p)), [false, false, true]);
  const res = pruneAndCompactRecords(r, { retainRounds: 2, apply: true });
  assert.ok(res.prunedTrees.some(t => t.dirPath === "sealed/judge/0001" && t.fileCount === 3) && res.prunedTrees.some(t => t.dirPath === "rounds" && t.fileCount === 2));
  assertPresence(r, [
    "sealed/judge/0001/judge-1.md", "sealed/critic/0001/critic-1.md", "evidence/0001/open-feature.txt", "evidence/0001/ci.json",
    "rounds/0002-actor.md", "rounds/0003-critic.md", "rounds/0008-actor.md", "plans/PL-0002.md",
    "purpose/P-0001.md", "decisions/D-0001.md", "blueprint/F-0001.md", "lessons/L-0001.md", "interventions/I-0001.md", "engines/actor.md",
  ], [
    "sealed/judge/0001/judge-1/out/suite.tap", "sealed/judge/0001/judge-1/out/raw.log", "sealed/judge/0001/judge-1-audit.json",
    "evidence/0001/decision-cited.txt", "rounds/0001-actor.md", "rounds/0001-judge.md", "plans/PL-0001.md", "reviews/0001-review.md", "delegations/T-0001.md",
  ]);
  assert.deepEqual(check(r, { config: { extraKinds } }).failures, []);
});

test("F-0021 backprop: protectedRounds never freezes old raw .log.gz/-log.jsonl transcripts or unbound sealed audits while keeping rulings, receipts, time-binding, and open-window logs", () => {
  const tb = `evidence/0006/time-binding/TB-${"d".repeat(64)}.json`, log500k = Buffer.alloc(500 * 1024, 0x67);
  const handoffs = [
    mkHandoff(6, "actor", "actor", ["rounds/0006-actor.md", "evidence/0006/actor-1.log.gz", "evidence/0006/actor-1-log.jsonl", "evidence/0006/ci-1/receipt.json", "evidence/0006/suite-1.json"], { dispatch: { plan: "PL-0006", package: "a", files: [] } }),
    mkHandoff(6, "judge", "judge", [
      "rounds/0006-judge.md", "sealed/judge/0006/judge-1.md", "sealed/judge/0006/judge-1.log.gz", "sealed/judge/0006/judge-1-log.jsonl", "sealed/judge/0006/judge-1-audit.json",
    ], { audit: { violations: 0, file: "sealed/judge/0006/judge-1-audit.json" }, dispatch: { plan: "PL-0006", package: "j", files: [] } }),
    mkHandoff(6, "judge-cr", "judge", ["rounds/0006-judge-cr.md", "sealed/judge/0006/judge-cr-1.md", "sealed/judge/0006/judge-cr-1-audit.json", "sealed/judge/0006/judge-cr-1/out/comment-resolutions.json"], { audit: { violations: 0, file: "sealed/judge/0006/judge-cr-1-audit.json" } }),
    mkHandoff(18, "actor", "actor", ["rounds/0018-actor.md", "evidence/0018/actor-1.log.gz"]),
    mkHandoff(20, "judge", "judge", ["rounds/0020-judge.md", "sealed/judge/0020/judge-1.md", "sealed/judge/0020/judge-1.log.gz"]),
  ];
  const r = repo({
    "README.md": "# rec\n", "loop.json": JSON.stringify({ phase: "v1" }) + "\n",
    "plans/PL-0006.md": "# PL-0006 Unconverged\n\n## a\nrole: actor\nhandoff: R-0006-actor\n## pending\nrole: actor\nhandoff: R-0006-missing\n",
    "rounds/0006-actor.md": "# R-0006-actor\n\nMention evidence/0006/actor-1.log.gz\n", "rounds/0006-judge.md": "# R-0006-judge\n",
    "rounds/0006-judge-cr.md": "# R-0006-judge-cr\n", "rounds/0018-actor.md": "# R-0018-actor\n", "rounds/0020-judge.md": "# R-0020-judge\n",
    "metrics/handoffs.jsonl": handoffs.map(h => JSON.stringify(h)).join("\n") + "\n",
    "metrics/trajectory.jsonl": `${JSON.stringify({ round: 6, phase: "v1", role: "judge", area: "core", verdict: "CONVERGED", commit: SHA_A, suite: "5/0", ci: "success", ciReceipt: "evidence/0006/ci-1/receipt.json", suiteReceipt: "evidence/0006/suite-1.json" })}\n`,
    "metrics/windows.jsonl": `${JSON.stringify({ type: "open", id: "W-0001", phase: "v1", startRound: 18, horizon: 4, goal: "win", invariants: ["ok"], openedAt: "2026-11-28T00:00:00Z", openedBy: "lead" })}\n`,
    [tb]: "{}\n", "evidence/0006/ci-1/receipt.json": ciJson(SHA_A), "evidence/0006/suite-1.json": '{"green":true}\n',
    "evidence/0006/actor-1-log.jsonl": '{"e":1}\n', "sealed/judge/0006/judge-1.md": "# Ruling\n",
    "sealed/judge/0006/judge-1-log.jsonl": '{"e":2}\n', "sealed/judge/0006/judge-1-audit.json": '{"violations":0}\n',
    "sealed/judge/0006/judge-cr-1.md": "# Ruling CR\n", "sealed/judge/0006/judge-cr-1-audit.json": '{"violations":0}\n',
    "sealed/judge/0006/judge-cr-1/out/comment-resolutions.json": "[]\n",
    "evidence/0018/actor-1.log.gz": "open-window-log", "sealed/judge/0020/judge-1.md": "# Recent\n", "sealed/judge/0020/judge-1.log.gz": "recent-log",
  });
  put(r, "evidence/0006/actor-1.log.gz", log500k);
  put(r, "sealed/judge/0006/judge-1.log.gz", log500k);
  syncIndex(r, "seed protected round logs", { files: ["evidence/0006/actor-1.log.gz", "sealed/judge/0006/judge-1.log.gz"] });

  const res = pruneAndCompactRecords(r, { retainRounds: 2, apply: true });
  assert.ok(res.bytesSaved >= 1000 * 1024);
  assertPresence(r, [
    tb, "evidence/0006/ci-1/receipt.json", "evidence/0006/suite-1.json", "sealed/judge/0006/judge-1.md", "sealed/judge/0006/judge-cr-1.md",
    "sealed/judge/0006/judge-cr-1-audit.json", "sealed/judge/0006/judge-cr-1/out/comment-resolutions.json", "evidence/0018/actor-1.log.gz", "sealed/judge/0020/judge-1.log.gz",
  ], ["evidence/0006/actor-1.log.gz", "evidence/0006/actor-1-log.jsonl", "sealed/judge/0006/judge-1.log.gz", "sealed/judge/0006/judge-1-log.jsonl", "sealed/judge/0006/judge-1-audit.json"]);
  assert.deepEqual(check(r).failures, []);
});

test("F-0021 v3: retainLogRounds defaults to 1 independently of retainRounds=5 and respects loop.json / opts override", () => {
  const handoffs = [
    mkHandoff(8, "actor", "actor", ["rounds/0008-actor.md", "evidence/0008/actor-1.log.gz", "evidence/0008/actor-1-audit.json", "evidence/0008/ci-1/receipt.json"]),
    mkHandoff(8, "judge", "judge", ["rounds/0008-judge.md", "sealed/judge/0008/judge-1.md", "sealed/judge/0008/judge-1.log.gz", "sealed/judge/0008/judge-1-audit.json"]),
    mkHandoff(9, "actor", "actor", ["rounds/0009-actor.md", "evidence/0009/actor-1.log.gz", "evidence/0009/actor-1-log.jsonl"]),
    mkHandoff(10, "actor", "actor", ["rounds/0010-actor.md", "evidence/0010/actor-1.log.gz"]),
  ];
  const r = repo({
    "README.md": "# rec\n", "loop.json": JSON.stringify({ phase: "v1", retainLogRounds: 2 }) + "\n",
    "rounds/0008-actor.md": "# R-0008-actor\n", "rounds/0008-judge.md": "# R-0008-judge\n",
    "rounds/0009-actor.md": "# R-0009-actor\n", "rounds/0010-actor.md": "# R-0010-actor\n",
    "evidence/0008/actor-1.log.gz": "r8-log", "evidence/0008/actor-1-audit.json": '{"violations":0}\n',
    "evidence/0008/ci-1/receipt.json": ciJson(SHA_A), "sealed/judge/0008/judge-1.md": "# R8 Judge\n",
    "sealed/judge/0008/judge-1.log.gz": "r8-jlog", "sealed/judge/0008/judge-1-audit.json": '{"violations":0}\n',
    "evidence/0009/actor-1.log.gz": "r9-log", "evidence/0009/actor-1-log.jsonl": '{"e":9}\n',
    "evidence/0010/actor-1.log.gz": "r10-log",
    "metrics/handoffs.jsonl": handoffs.map(h => JSON.stringify(h)).join("\n") + "\n",
  });
  syncIndex(r, "seed retainLogRounds");
  const cfgDry = pruneAndCompactRecords(r, { retainRounds: 5, apply: false });
  assert.deepEqual(cfgDry.prunedFiles.map(f => f.path).sort(), ["evidence/0008/actor-1.log.gz", "sealed/judge/0008/judge-1.log.gz"]);
  const app = pruneAndCompactRecords(r, { retainRounds: 5, retainLogRounds: 1, apply: true });
  assert.deepEqual(app.prunedFiles.map(f => f.path).sort(), ["evidence/0008/actor-1.log.gz", "evidence/0009/actor-1-log.jsonl", "evidence/0009/actor-1.log.gz", "sealed/judge/0008/judge-1.log.gz"]);
  assertPresence(r, ["evidence/0008/actor-1-audit.json", "evidence/0008/ci-1/receipt.json", "sealed/judge/0008/judge-1.md", "sealed/judge/0008/judge-1-audit.json", "evidence/0010/actor-1.log.gz"],
    ["evidence/0008/actor-1.log.gz", "evidence/0009/actor-1.log.gz", "evidence/0009/actor-1-log.jsonl", "sealed/judge/0008/judge-1.log.gz"]);
  assert.deepEqual(check(r).failures, []);
});

test("F-0021 steady-state: bounded open-feature round pinning, retired-feature archiving, and handoffs.jsonl filesCompacted verification/tamper rejection", () => {
  const evPaths = Array.from({ length: 8 }, (_, i) => `evidence/0001/actor-1/out/art-${i}.txt`);
  const handoffs = [
    mkHandoff(1, "reviewer-frame", "reviewer", ["rounds/0001-reviewer-frame.md"], { features: [] }),
    mkHandoff(2, "reviewer-frame", "reviewer", ["rounds/0002-reviewer-frame.md"], { features: [] }),
    mkHandoff(1, "actor", "actor", ["rounds/0001-actor.md", ...evPaths], { features: ["F-0003"] }),
    mkHandoff(1, "actor-ret", "actor", ["rounds/0001-actor-ret.md"], { features: ["F-0002"] }),
    mkHandoff(2, "actor", "actor", ["rounds/0002-actor.md"], { features: ["F-0003"] }),
    mkHandoff(2, "critic", "critic", ["rounds/0002-critic.md"], { features: ["F-0003"] }),
    mkHandoff(3, "actor", "actor", ["rounds/0003-actor.md"], { features: ["F-0003"] }),
    mkHandoff(3, "actor-match", "actor", ["rounds/0003-actor-match.md"], { sha: SHA_B }),
    mkHandoff(3, "critic", "critic", ["rounds/0003-critic.md"], { features: ["F-0003"], sha: SHA_B }),
    mkHandoff(10, "actor", "actor", ["rounds/0010-actor.md", "evidence/0010/recent.txt"]),
  ];
  const files = {
    "README.md": "# rec\n", "loop.json": JSON.stringify({ phase: "v1", ssot: { retainedDesigns: [] } }) + "\n",
    "purpose/P-0001.md": "# P-0001 Core\n\nstatus: active\n",
    "decisions/D-0001.md": "# D-0001 Retire\n\nby: owner\nRetire F-0002.\n",
    "blueprint/F-0002.md": "# F-0002 Retired\n\nid: F-0002\nphase: v1\nrequirements: P-0001\n",
    "blueprint/F-0003.md": "# F-0003 Open\n\nid: F-0003\nphase: v1\nrequirements: P-0001\n",
    "metrics/blueprint.jsonl": [
      { feature: "F-0002", status: "retired", time: "2026-11-20T00:00:00Z", by: "lead", note: "retired", evidence: { decision: "D-0001" } },
      { feature: "F-0003", status: "building", time: "2026-11-21T00:00:00Z", by: "lead", note: "wip", evidence: {} },
    ].map(x => JSON.stringify(x)).join("\n") + "\n",
    "metrics/handoffs.jsonl": handoffs.map(h => JSON.stringify(h)).join("\n") + "\n",
    "evidence/0010/recent.txt": "recent\n",
    ...Object.fromEntries(handoffs.map(h => [h.record, `# ${h.id}\n`])),
    ...Object.fromEntries(evPaths.map((p, i) => [p, `artifact-${i}\n`])),
  };
  const r = repo(files);
  syncIndex(r, "seed steady state");
  const res = pruneAndCompactRecords(r, { retainRounds: 2, apply: true });
  assert.ok(res.compactedHandoffs === 1 && res.handoffBytesSaved > 0);
  assertPresence(r, ["rounds/0002-reviewer-frame.md", "rounds/0003-actor.md", "rounds/0003-actor-match.md", "rounds/0003-critic.md", "rounds/0010-actor.md"],
    ["rounds/0001-reviewer-frame.md", "rounds/0001-actor.md", "rounds/0001-actor-ret.md", "rounds/0002-actor.md", "rounds/0002-critic.md", evPaths[0]]);
  const rows = readFileSync(join(r, "metrics/handoffs.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.equal(hasPhaseFrame(rows, "v1", p => existsSync(join(r, p))), true);
  const origR1 = ["rounds/0001-actor.md", ...evPaths], actorR1 = rows.find(h => h.id === "R-0001-actor");
  assert.deepEqual(actorR1.files, ["rounds/0001-actor.md"]);
  assert.deepEqual(actorR1.filesCompacted, { count: origR1.length, sha256: sha256(JSON.stringify([...origR1].sort())), tombstone: "PR-0001" });
  assert.equal("filesCompacted" in rows.at(-1), false);
  assert.deepEqual(check(r).failures, []);
  const second = pruneAndCompactRecords(r, { retainRounds: 2, apply: true });
  assert.deepEqual([second.compactedHandoffs, second.commit], [0, null]);

  for (const bad of [{ ...actorR1.filesCompacted, tombstone: "PR-9999" }, { ...actorR1.filesCompacted, sha256: "bad" }, { ...actorR1.filesCompacted, count: 0 }]) {
    put(r, "metrics/handoffs.jsonl", rows.map(x => (x === actorR1 ? { ...x, filesCompacted: bad } : x)).map(x => JSON.stringify(x)).join("\n") + "\n");
    assert.ok(check(r).failures.some(f => f.rule === "handoff"), JSON.stringify(bad));
  }
});

test("F-0023: activeWindowStart ignores prior-phase open windows while preserving current-phase window protection", () => {
  const mkWin = (id, phase, startRound) => JSON.stringify({ type: "open", id, phase, startRound, horizon: 6, goal: `w-${phase}`, invariants: ["green"], openedAt: "2026-11-20T00:00:00Z", openedBy: "lead" });
  const rounds = [58, 62, 64, 66], files = {
    "README.md": "# rec\n", "loop.json": JSON.stringify({ phase: "s4", retainLogRounds: 1 }) + "\n",
    "metrics/windows.jsonl": `${mkWin("W-0001", "a1-r56", 58)}\n`,
    "metrics/handoffs.jsonl": rounds.map(n => JSON.stringify(mkHandoff(n, "actor", "actor", [`rounds/${pad4(n)}-actor.md`, `evidence/${pad4(n)}/actor-1.log.gz`], { phase: "s4" }))).join("\n") + "\n",
    ...Object.fromEntries(rounds.flatMap(n => [[`rounds/${pad4(n)}-actor.md`, `# R-${pad4(n)}-actor\n`], [`evidence/${pad4(n)}/actor-1.log.gz`, `log-${n}\n`]])),
  };
  const r = repo(files);
  syncIndex(r, "seed cross-phase window");
  assert.deepEqual(pruneAndCompactRecords(r, { retainRounds: 2, apply: false }).prunedFiles.map(f => f.path).sort(), ["evidence/0058/actor-1.log.gz", "evidence/0062/actor-1.log.gz", "evidence/0064/actor-1.log.gz"]);
  assert.deepEqual(pruneAndCompactRecords(r, { retainRounds: 2, apply: false, config: { phase: "a1-r56" } }).prunedFiles, []);
  put(r, "metrics/windows.jsonl", `${mkWin("W-0001", "a1-r56", 58)}\n${mkWin("W-0002", "s4", 64)}\n`);
  syncIndex(r, "open current-phase window", { files: ["metrics/windows.jsonl"] });
  assert.deepEqual(pruneAndCompactRecords(r, { retainRounds: 1, apply: true }).prunedFiles.map(f => f.path).sort(), ["evidence/0058/actor-1.log.gz", "evidence/0062/actor-1.log.gz"]);
  assertPresence(r, ["evidence/0064/actor-1.log.gz", "evidence/0066/actor-1.log.gz"], ["evidence/0058/actor-1.log.gz", "evidence/0062/actor-1.log.gz"]);
  assert.deepEqual(check(r).failures, []);
  const noPhaseRepo = repo({ ...files, "loop.json": "{}\n" });
  syncIndex(noPhaseRepo, "seed phase-less repo");
  assert.deepEqual(pruneAndCompactRecords(noPhaseRepo, { retainRounds: 1, apply: false }).prunedFiles, []);
});
