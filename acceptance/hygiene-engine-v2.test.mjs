// F-0021, P-0025, L-0002, L-0003, L-0004, D-0016, D-0069
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { commentResolutions } from "../scripts/lib/comments.mjs";
import { hasPhaseFrame } from "../scripts/lib/handoff.mjs";
import { verifyProvenance } from "../scripts/lib/provenance.mjs";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRIPTS_DIR = join(REPO_ROOT, "scripts");
const SEED = Number(process.env.SELF_LOOP_ACCEPTANCE_SEED || 101);
const sha256 = data => createHash("sha256").update(data).digest("hex");
const MONO_DOC = [
  "# Mono SSOT\n\n## 1. Implemented Architecture & Subsystem Ledger ([IMPLEMENTED])\n",
  "| Subsystem ID | Layer | Status | Code Modules | Verification & Gate (Rung) | Governing Records | Deep-Dive Spec |\n|---|---|---|---|---|---|---|",
  "| app | L2-core | IMPLEMENTED | `scripts/app.mjs` | Rung 2 | P-0001, F-0001 | - |\n",
  "## 2. Unimplemented, Partial & Planned Designs ([UNIMPLEMENTED] / [PARTIAL])\n\n| Subsystem ID | Layer | Status | Unimplemented Scope / Open Debt | Governing Records | Target Resolution |\n|---|---|---|---|---|---|",
  "\n## 3. Retained Deep-Dive Specifications (Exhaustive Allowlist)\n\n| Document Path | Repo | Governed Subsystem IDs | Why Retained |\n|---|---|---|---|\n",
].join("\n");

const makeRng = seed => { let s = (seed >>> 0) || 1; return () => ((s = (Math.imul(1664525, s) + 1013904223) >>> 0) / 0x100000000); };
const makeTmp = (t, prefix) => { const d = realpathSync(mkdtempSync(join(tmpdir(), prefix))); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
function putFiles(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
}
function git(repo, env, ...argv) {
  const r = spawnSync("git", ["-C", repo, "-c", "gc.auto=0", "-c", "maintenance.auto=false", ...argv], { encoding: "utf8", env });
  assert.equal(r.status, 0, `git ${argv.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
function initGitRepo(dir, env, files = {}, branch = "main") {
  git(dir, env, "init", "-q", "-b", "main");
  putFiles(dir, files);
  git(dir, env, "add", "-A");
  git(dir, env, "commit", "-qm", "init");
  if (branch !== "main") git(dir, env, "checkout", "-q", "-b", branch);
  return dir;
}
function makeEnv(t) {
  const root = makeTmp(t, "hyg-v2-env-"), home = join(root, "home"), load = join(root, "load"), store = join(root, "store");
  for (const d of [home, load, store]) mkdirSync(d, { recursive: true });
  const env = {
    ...process.env, HOME: home, SELF_LOOP_LOAD_DIR: load, SELF_LOOP_OWNER_STORE: store, SELF_LOOP_TEST: "1",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Critic", GIT_AUTHOR_EMAIL: "critic@example.invalid",
    GIT_COMMITTER_NAME: "Critic", GIT_COMMITTER_EMAIL: "critic@example.invalid", LC_ALL: "C", TZ: "UTC",
  };
  delete env.NODE_OPTIONS;
  delete env.NODE_TEST_CONTEXT;
  initGitRepo(store, env, { "README.md": "# Store\n", "products.json": JSON.stringify({ products: [], roots: [], maxLoadRatio: 1e9, minAvailableMemoryGB: 0 }) + "\n" });
  return { env, workRoot: join(root, "work") };
}
const makeRepo = (t, env, files = {}, branch = "main") => initGitRepo(makeTmp(t, "hyg-v2-repo-"), env, files, branch);
function commitFiles(repo, env, files, msg = "update", extra = []) {
  putFiles(repo, files);
  git(repo, env, "add", "-A");
  git(repo, env, "commit", "-qm", msg, ...extra);
  return git(repo, env, "rev-parse", "HEAD");
}
const runCli = (script, args, env, cwd = REPO_ROOT) =>
  spawnSync(process.execPath, [join(SCRIPTS_DIR, script), ...args], { encoding: "utf8", env, cwd });
const headFiles = (repo, env) => new Set(git(repo, env, "--no-replace-objects", "ls-tree", "-r", "--name-only", "HEAD").split("\n").filter(Boolean));
const linesOf = (n, fn) => Array.from({ length: n }, (_, i) => fn(i)).join("\n") + "\n";
const handoffRow = (round, step, role, sha, files) => ({
  id: `R-${String(round).padStart(4, "0")}-${step}`, time: `2026-11-${String(Math.min(28, 19 + round)).padStart(2, "0")}T00:00:00Z`,
  phase: "v1", round, step, role, attempt: 1, view: sha, agent: { runner: role === "judge" ? "claude" : "codex" },
  product: { base: sha, commit: sha }, audit: { violations: 0 }, record: `rounds/${String(round).padStart(4, "0")}-${step}.md`, files,
});
const writeIndex = (rec, env) => {
  assert.equal(runCli("records-check.mjs", ["--repo", rec, "--write"], env).status, 0);
  return commitFiles(rec, env, {}, "write index");
};
const assertClean = (rec, env) => {
  const r = runCli("records-check.mjs", ["--repo", rec, "--json"], env);
  assert.deepEqual([r.status, JSON.parse(r.stdout).failures], [0, []], r.stdout + r.stderr);
};
const failCheck = (rec, env) => {
  const r = runCli("records-check.mjs", ["--repo", rec, "--json"], env);
  assert.notEqual(r.status, 0);
  return JSON.parse(r.stdout).failures;
};
const runPrune = (rec, env, flag = "--records", target = rec) => {
  const r = runCli("self-loop.mjs", ["prune", flag, target, "--apply", "--json"], env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return JSON.parse(r.stdout);
};
const ciReceipt = (prod, sha) => JSON.stringify({
  repository: prod, sha, ci: "success", ok: true, missing: [], conclusions: { "github-actions/verify": "success" },
}) + "\n";
const monoFiles = (prod, workRoot, extraLoop = {}, extra = {}) => ({
  "README.md": "# rec\n", "records.json": "{}\n",
  "loop.json": JSON.stringify({
    product: prod, records: ".", workDir: workRoot, phase: "v1", branch: "loop/v1", protected: ["main"], archiveHistory: true, briefs: {}, agents: {},
    ssot: { entries: [{ id: "mono", doc: "docs/MONO.md", watch: ["scripts/**"], mode: "same-batch", monoContract: { codeGlobs: ["scripts/*.mjs"] } }] },
    ...extraLoop,
  }) + "\n",
  "purpose/P-0001.md": "# P-0001 Purpose\n\nstatus: active\n",
  "decisions/D-0001.md": "# D-0001 Decision\n\nby: owner\nstatus: active\n",
  "blueprint/F-0001.md": "# F-0001 Feature\n\nid: F-0001\nphase: v1\nrequirements: P-0001\ndecisions: D-0001\n",
  "metrics/blueprint.jsonl": JSON.stringify({ feature: "F-0001", phase: "v1", status: "building", time: "2026-11-20T00:00:00Z", by: "lead", note: "open", evidence: {} }) + "\n",
  ...extra,
});
const pruneMd = (title, body) => [
  `# ${title}\n\n| Path | Action | SHA-256 | Bytes | Origin commit | New SHA-256 | New bytes | Reason |\n|---|---|---|---:|---|---|---:|---|`,
  body, "",
].join("\n");
const seedBigPrune = (rec, env, title, body, msg) => {
  const big = pruneMd(title, body);
  assert.ok(Buffer.byteLength(big, "utf8") > 100 * 1024);
  commitFiles(rec, env, { "prune/PR-0001.md": big }, msg);
  writeIndex(rec, env);
};
const readHandoffs = rec => readFileSync(join(rec, "metrics/handoffs.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
const runAudit = (prod, rec, env, expectedExit = 0) => {
  const r = runCli("self-loop.mjs", ["hygiene", "audit", "--repo", prod, "--records", rec, "--json", "--strict"], env);
  assert.equal(r.status, expectedExit, r.stdout + r.stderr);
  return JSON.parse(r.stdout);
};
const planText = (id, pkgs, sup = null) => [
  `# ${id} Plan`, `scope: ${id.toLowerCase()}`, "phase: v1", ...(sup ? [`supersedes: ${sup}`] : []), "",
  ...pkgs.flatMap(([p, role, ho, files, needs]) => [
    `## ${p}`, `role: ${role}`, `handoff: ${ho}`, "authority: D-0001", "goal: work",
    `files: ${files}`, "interface: D-0001", "acceptance: pass", `needs: ${needs}`, "",
  ]),
].join("\n");
function addRound(prod, files, handoffs, traj, { r, sha, base = sha, view = sha, actAg, criAg = null, jdgAg, ev = [], plan = null }) {
  const rr = String(r).padStart(4, "0"), rAct = `rounds/${rr}-actor.md`, rJdg = `rounds/${rr}-judge.md`;
  const sJdg = `sealed/judge/${rr}/judge-1.md`, sTap = `sealed/judge/${rr}/judge-1/out/r.tap`, ciP = `evidence/${rr}/ci-receipt.json`;
  Object.assign(files, {
    [rAct]: `# R-${rr}-actor\n\nfeatures: F-0001\n`, [rJdg]: `# R-${rr}-judge\n\nVERDICT: CONVERGED\nACCEPTANCE: pass\n`,
    [sJdg]: `# R-${rr}-judge\n\n## Task (verbatim)\n\n\`\`\`text\nJ\n\`\`\`\n\n## Report (verbatim)\n\nVERDICT: CONVERGED\nACCEPTANCE: pass\n`,
    [sTap]: `1..1\nok 1 - ${rr}\n`, [ciP]: ciReceipt(prod, sha),
  });
  for (const [p, body] of ev) files[p] = body;
  const row = (step, role, agent, product, fs, pkg, pFiles = []) => handoffs.push({
    ...handoffRow(r, step, role, sha, fs), view, ...(agent ? { agent } : {}), product, features: ["F-0001"],
    ...(plan ? { dispatch: { plan, package: pkg, files: pFiles } } : {}),
  });
  row("actor", "actor", actAg, { base, commit: sha }, [rAct, ...ev.map(([p]) => p)], "pkg-a", ["scripts/app.mjs"]);
  if (criAg) {
    const rCri = `rounds/${rr}-critic.md`, sCri = `sealed/critic/${rr}/critic-1.md`;
    files[rCri] = `# R-${rr}-critic\n\nfeatures: F-0001\n`;
    files[sCri] = `# R-${rr}-critic\n\n## Task (verbatim)\n\n\`\`\`text\nC\n\`\`\`\n\n## Report (verbatim)\n\nVERDICT: PASS\nACCEPTANCE: pass\nDISPUTES: -\nOPENED: -\n`;
    row("critic", "critic", criAg, { base: sha, commit: sha }, [rCri, sCri], "pkg-c");
  }
  row("judge", "judge", jdgAg, { base: sha, commit: sha }, [rJdg, sJdg, sTap], criAg ? "pkg-j" : "pkg-b");
  traj.push({ round: r, phase: "v1", role: "judge", area: `core-${r}`, verdict: "CONVERGED", commit: sha, suite: "5/0", ci: "success", ciReceipt: ciP });
}

test("HYG-01 (flow: prune 200+ evidence files into prune-tree tombstones and mutate treeSha; loss: data/false-verdict)", t => {
  const rng = makeRng(SEED), { env } = makeEnv(t), sha = "a".repeat(40), perRound = 52 + Math.floor(rng() * 8);
  const files = { "README.md": "# rec\n", "records.json": "{}\n", "rounds/0010-actor.md": "# R-0010-actor\n", "evidence/0010/actor-1/out/recent.txt": "recent\n" };
  const handoffs = [];
  for (let r = 1; r <= 4; r++) {
    const rr = String(r).padStart(4, "0"), evList = [];
    files[`rounds/${rr}-actor.md`] = `# R-${rr}-actor\n`;
    for (let i = 0; i < perRound; i++) {
      const p = `evidence/${rr}/actor-1/out/item-${String(i).padStart(3, "0")}.txt`;
      files[p] = `round-${rr}-item-${i}-${Math.floor(rng() * 10000)}\n`;
      evList.push(p);
    }
    handoffs.push(handoffRow(r, "actor", "actor", sha, [`rounds/${rr}-actor.md`, ...evList]));
  }
  handoffs.push(handoffRow(10, "actor", "actor", sha, ["rounds/0010-actor.md", "evidence/0010/actor-1/out/recent.txt"]));
  files["metrics/handoffs.jsonl"] = handoffs.map(h => JSON.stringify(h)).join("\n") + "\n";
  const rec = makeRepo(t, env, files), headBefore = writeIndex(rec, env);
  const candidateTrees = ["evidence/0001", "evidence/0001/actor-1", "evidence/0001/actor-1/out"]
    .map(d => git(rec, env, "--no-replace-objects", "rev-parse", `${headBefore}:${d}`));
  runPrune(rec, env);
  const tree = headFiles(rec, env);
  for (let r = 1; r <= 4; r++) assert.equal([...tree].some(p => p.startsWith(`evidence/000${r}/`)), false, `evidence/000${r}/ remains`);
  assert.equal(tree.has("evidence/0010/actor-1/out/recent.txt"), true);
  const tomb = readFileSync(join(rec, "prune/PR-0001.md"), "utf8");
  assert.match(tomb, /prune-tree/);
  assert.ok(Buffer.byteLength(tomb, "utf8") < 5120, `PR-0001.md size ${Buffer.byteLength(tomb, "utf8")} >= 5 KB`);
  const usedTreeSha = candidateTrees.find(s => tomb.includes(s));
  assert.ok(usedTreeSha, "PR-0001.md missing exact Git treeSha for evidence/0001");
  assertClean(rec, env);
  const forgedSha = usedTreeSha.replace(/[0-9a-f]/g, c => c === "0" ? "1" : "0");
  commitFiles(rec, env, { "prune/PR-0001.md": tomb.replaceAll(usedTreeSha, forgedSha) }, "tamper treeSha", ["--no-verify"]);
  assert.ok(failCheck(rec, env).some(f => f.rule === "prune" || f.rule === "handoff" || /treeSha/i.test(f.detail)));
});

test("HYG-02 (flow: prune sealed/*/out/* large blobs while keeping judge rulings and recent round 0010; loss: data/false-verdict)", t => {
  const rng = makeRng(SEED + 1), { env } = makeEnv(t), sha = "b".repeat(40);
  const largeTap = Buffer.alloc(1048576 + 4096 + Math.floor(rng() * 512), 0x78);
  const handoffs = [
    handoffRow(1, "judge", "judge", sha, ["rounds/0001-judge.md", "sealed/judge/0001/judge-1.md", "sealed/judge/0001/judge-1/out/full.tap"]),
    handoffRow(10, "judge", "judge", sha, ["rounds/0010-judge.md", "sealed/judge/0010/judge-1.md", "sealed/judge/0010/judge-1/out/recent.tap"]),
  ];
  const rec = makeRepo(t, env, {
    "README.md": "# rec\n", "records.json": "{}\n",
    "rounds/0001-judge.md": "# R-0001-judge\n\nVERDICT: CONVERGED\n", "sealed/judge/0001/judge-1.md": "# Sealed Ruling 1\n",
    "sealed/judge/0001/judge-1/out/full.tap": largeTap, "rounds/0010-judge.md": "# R-0010-judge\n\nVERDICT: CONVERGED\n",
    "sealed/judge/0010/judge-1.md": "# Sealed Ruling 10\n", "sealed/judge/0010/judge-1/out/recent.tap": "TAP version 13\nok 1\n",
    "metrics/handoffs.jsonl": handoffs.map(h => JSON.stringify(h)).join("\n") + "\n",
  });
  writeIndex(rec, env);
  runPrune(rec, env);
  const tree = headFiles(rec, env);
  assert.equal(tree.has("sealed/judge/0001/judge-1/out/full.tap"), false);
  assert.equal(tree.has("sealed/judge/0001/judge-1.md"), true);
  assert.equal(readFileSync(join(rec, "sealed/judge/0001/judge-1.md"), "utf8"), "# Sealed Ruling 1\n");
  assert.equal(tree.has("sealed/judge/0010/judge-1/out/recent.tap"), true);
  assert.match(readFileSync(join(rec, "prune/PR-0001.md"), "utf8"), /sealed\/judge\/0001\/judge-1\/out/);
  assertClean(rec, env);
});

test("HYG-03 (flow: archiveHistory archives closed rounds, reviews, delegations, superseded plans, and decision-cited evidence while keeping normative/active/recent records; loss: data/false-verdict)", t => {
  const { env, workRoot } = makeEnv(t);
  const prod = makeRepo(t, env, { "scripts/app.mjs": "export const app = 1;\n", "docs/MONO.md": MONO_DOC }, "loop/v1");
  const sha = git(prod, env, "rev-parse", "HEAD");
  const handoffs = [
    handoffRow(1, "actor", "actor", sha, ["rounds/0001-actor.md", "evidence/0001/actor-1/out/proof.txt"]),
    handoffRow(1, "judge", "judge", sha, ["rounds/0001-judge.md"]),
    handoffRow(10, "actor", "actor", sha, ["rounds/0010-actor.md", "evidence/0010/actor-1/out/recent.txt"]),
  ];
  const rec = makeRepo(t, env, monoFiles(prod, workRoot, {}, {
    "records.json": JSON.stringify({ extraKinds: [
      { kind: "Delegations", path: "delegations/T-NNNN.md", changes: "immutable", citedAs: "T-NNNN" },
      { kind: "Reviews", path: "reviews/<slug>.md", changes: "immutable" },
    ] }) + "\n",
    "decisions/D-0001.md": `# D-0001 Decision\n\nby: owner\nstatus: active\nProof: evidence/0001/actor-1/out/proof.txt\n`,
    "lessons/L-0001.md": "# L-0001 Lesson\n\napplies-to: skill\n",
    "rounds/0001-actor.md": "# R-0001-actor\n", "rounds/0001-judge.md": "# R-0001-judge\n\nVERDICT: CONVERGED\nACCEPTANCE: pass\n",
    "reviews/0001-review.md": "# Review 1\n", "delegations/T-0001.md": "# T-0001 Delegation 1\n",
    "plans/PL-0001.md": planText("PL-0001", [["pkg-a", "actor", "R-0001-actor", "scripts/app.mjs", ""]]),
    "evidence/0001/actor-1/out/proof.txt": `closed round decision-cited proof ${SEED}\n`,
    "evidence/0001/ci-receipt.json": ciReceipt(prod, sha),
    "metrics/trajectory.jsonl": JSON.stringify({ round: 1, phase: "v1", role: "judge", area: "core", verdict: "CONVERGED", commit: sha, suite: "5/0", ci: "success", ciReceipt: "evidence/0001/ci-receipt.json" }) + "\n",
    "metrics/handoffs.jsonl": handoffs.map(h => JSON.stringify(h)).join("\n") + "\n",
  }));
  commitFiles(rec, env, {
    "plans/PL-0002.md": planText("PL-0002", [["pkg-a", "actor", "R-0010-actor", "scripts/app.mjs", ""]], "PL-0001"),
    "rounds/0010-actor.md": "# R-0010-actor\n", "evidence/0010/actor-1/out/recent.txt": "recent\n",
  }, "add recent");
  writeIndex(rec, env);
  runPrune(rec, env, "--config", join(rec, "loop.json"));
  const tree = headFiles(rec, env);
  for (const archived of ["rounds/0001-actor.md", "rounds/0001-judge.md", "reviews/0001-review.md", "delegations/T-0001.md", "plans/PL-0001.md", "evidence/0001/actor-1/out/proof.txt"]) {
    assert.equal(tree.has(archived), false, `${archived} should be archived from HEAD`);
  }
  for (const kept of ["purpose/P-0001.md", "decisions/D-0001.md", "blueprint/F-0001.md", "lessons/L-0001.md", "plans/PL-0002.md", "rounds/0010-actor.md", "evidence/0010/actor-1/out/recent.txt"]) {
    assert.equal(tree.has(kept), true, `${kept} must stay in HEAD`);
  }
  assert.match(readFileSync(join(rec, "prune/PR-0001.md"), "utf8"), /archive-history|prune-tree/);
  assertClean(rec, env);
});

test("HYG-04 (flow: self-loop.mjs hygiene audit --json --strict flags all 5 bloat classes then clears after cleanup; loss: false-verdict)", t => {
  const rng = makeRng(SEED + 2), { env, workRoot } = makeEnv(t);
  const prodLines = 100 + Math.floor(rng() * 5), testLines = 550 + Math.floor(rng() * 11), fixEntries = 348 + Math.floor(rng() * 7);
  const brittleLine = ["assert", ".match(out, /This is a brittle prose message/);"].join("");
  const bloatedTest = [
    'import assert from "node:assert/strict";', 'import test from "node:test";',
    'test("bloated", () => {', '  const out = "ok";', `  ${brittleLine}`,
    ...Array.from({ length: testLines - 6 }, (_, i) => `  assert.equal(${i}, ${i});`), "});",
  ].join("\n") + "\n";
  const bloatedFix = JSON.stringify(Object.fromEntries(Array.from({ length: fixEntries }, (_, i) => [`k${i}`, i])), null, 2) + "\n";
  const prod = makeRepo(t, env, {
    "scripts/lib/app.mjs": linesOf(prodLines, i => `export const v${i} = ${i};`),
    "scripts/test/bloated.test.mjs": bloatedTest, "scripts/test/fixtures/bloat.json": bloatedFix,
  });
  const rec = makeRepo(t, env, {
    "README.md": "# rec\n", "records.json": "{}\n",
    "loop.json": JSON.stringify({ product: prod, records: ".", workDir: workRoot, phase: "v1", branch: "main", protected: [], briefs: {}, agents: {} }) + "\n",
    "evidence/0001/actor-1/a.txt": "x\n",
  });
  const origin = git(rec, env, "rev-parse", "HEAD");
  const treeSha = git(rec, env, "--no-replace-objects", "rev-parse", `${origin}:evidence/0001`);
  git(rec, env, "rm", "-rq", "evidence/0001");
  seedBigPrune(rec, env, "PR-0001 Oversized", Array.from({ length: 1000 }, (_, i) =>
    `| \`evidence/0001/actor-1/file-${String(i).padStart(4, "0")}.txt\` | pruned | \`${sha256("x\n")}\` | \`2\` | \`${origin}\` | — | — | stale |`,
  ).join("\n"), "seed oversized prune");
  const report = runAudit(prod, rec, env, 2);
  assert.equal(report.healthy, false);
  const metric = report.product ?? report;
  assert.ok(metric.prodLines >= prodLines && metric.testLines >= testLines && metric.testToProdRatio > 5);
  assert.ok(Array.isArray(metric.oversizedTests) && metric.oversizedTests.length >= 1);
  assert.ok(Array.isArray(metric.oversizedFixtures) && metric.oversizedFixtures.length >= 1);
  assert.ok(Array.isArray(metric.brittleProseAsserts) && metric.brittleProseAsserts.length >= 1);
  const codes = new Set((report.findings ?? report.violations ?? report.issues ?? []).map(f => f.kind ?? f.code ?? f.type).filter(Boolean));
  for (const expected of ["oversized-test", "oversized-fixture", "test-ratio-breach", "brittle-prose-assert", "prune-manifest-bloat"]) {
    assert.equal(codes.has(expected), true, `missing ${expected} in ${JSON.stringify([...codes])}`);
  }
  commitFiles(prod, env, {
    "scripts/test/bloated.test.mjs": 'import assert from "node:assert/strict";\nimport test from "node:test";\ntest("slim", () => assert.equal(1, 1));\n',
    "scripts/test/fixtures/bloat.json": '{"ok":true}\n',
  }, "slim tests and fixtures");
  commitFiles(rec, env, { "prune/PR-0001.md": pruneMd("PR-0001 Compact", `| \`evidence/0001\` | prune-tree | \`${treeSha}\` | \`2\` | \`${origin}\` | — | — | tree |`) }, "compact manifest");
  const cleanJson = runAudit(prod, rec, env, 0);
  assert.equal(cleanJson.healthy, true);
  assert.deepEqual(cleanJson.findings ?? cleanJson.violations ?? cleanJson.issues ?? [], []);
});

test("HYG-05 (flow: retainLogRounds=1 prunes N-2 .log.gz while keeping N-2 receipts, partial-dir prune-tree compacts PR-0001.md, and hygiene audit accepts non-git export; loss: data/false-verdict/stuck)", t => {
  const { env, workRoot } = makeEnv(t);
  const prod = makeRepo(t, env, { "scripts/lib/app.mjs": linesOf(10, i => `export const v${i} = ${i};`) }, "loop/v1");
  const sha = git(prod, env, "rev-parse", "HEAD"), tbPath = `evidence/0001/time-binding/TB-${"a".repeat(64)}.json`;
  const logGz = gzipSync("call log line\n"), logSha = sha256(logGz), callPaths = Array.from({ length: 680 }, (_, i) => `evidence/0001/call-${String(i).padStart(4, "0")}.log.gz`);
  const trajRows = [8, 10].map(round => JSON.stringify({ round, phase: "v1", role: "judge", area: "core", verdict: "CONVERGED", commit: sha, suite: "1/0", ci: "success", ciReceipt: "evidence/0001/ci-receipt.json" }));
  const handoffs = [
    handoffRow(1, "actor", "actor", sha, ["rounds/0001-actor.md", callPaths[0], callPaths[679]]),
    handoffRow(8, "actor", "actor", sha, ["rounds/0008-actor.md", "evidence/0008/suite-1.json", "evidence/0008/actor-1.log.gz"]),
    handoffRow(8, "judge", "judge", sha, ["rounds/0008-judge.md", "sealed/judge/0008/judge-1.log.gz"]),
    handoffRow(10, "actor", "actor", sha, ["rounds/0010-actor.md", "evidence/0010/actor-1.log.gz"]),
    handoffRow(10, "judge", "judge", sha, ["rounds/0010-judge.md", "sealed/judge/0010/judge-1.log.gz"]),
  ];
  const rec = makeRepo(t, env, {
    "README.md": "# rec\n", "records.json": "{}\n",
    "loop.json": JSON.stringify({ product: prod, records: ".", workDir: workRoot, phase: "v1", branch: "loop/v1", protected: ["main"], briefs: {}, agents: {} }) + "\n",
    "evidence/0001/ci-receipt.json": ciReceipt(prod, sha), [tbPath]: "{}\n", "rounds/0001-actor.md": "# R-0001-actor\n",
    "rounds/0008-actor.md": "# R-0008-actor\n", "rounds/0008-judge.md": "# R-0008-judge\n\nVERDICT: CONVERGED\n",
    "evidence/0008/suite-1.json": '{"green":true}\n', "evidence/0008/actor-1.log.gz": logGz, "sealed/judge/0008/judge-1.log.gz": logGz,
    "rounds/0010-actor.md": "# R-0010-actor\n", "rounds/0010-judge.md": "# R-0010-judge\n\nVERDICT: CONVERGED\n",
    "evidence/0010/actor-1.log.gz": logGz, "sealed/judge/0010/judge-1.log.gz": logGz,
    "metrics/trajectory.jsonl": trajRows.join("\n") + "\n", "metrics/handoffs.jsonl": handoffs.map(h => JSON.stringify(h)).join("\n") + "\n",
    ...Object.fromEntries(callPaths.map(p => [p, logGz])),
  });
  const origin = git(rec, env, "rev-parse", "HEAD");
  git(rec, env, "rm", "-q", ...callPaths);
  seedBigPrune(rec, env, "PR-0001 Mixed", callPaths.map(p => `| \`${p}\` | pruned | \`${logSha}\` | \`${logGz.length}\` | \`${origin}\` | — | — | stale |`).join("\n"), "seed oversized mixed prune");
  runPrune(rec, env);
  const tree = headFiles(rec, env);
  for (const gone of ["evidence/0008/actor-1.log.gz", "sealed/judge/0008/judge-1.log.gz", callPaths[0]]) assert.equal(tree.has(gone), false, `${gone} should be pruned`);
  for (const live of ["rounds/0008-actor.md", "evidence/0008/suite-1.json", "evidence/0010/actor-1.log.gz", "sealed/judge/0010/judge-1.log.gz", "evidence/0001/ci-receipt.json", tbPath]) {
    assert.equal(tree.has(live), true, `${live} must stay live`);
  }
  const pr1 = readFileSync(join(rec, "prune/PR-0001.md"), "utf8");
  assert.ok(Buffer.byteLength(pr1, "utf8") <= 100 * 1024 && /prune-tree/.test(pr1), "PR-0001.md must compact via prune-tree");
  assertClean(rec, env);
  const exported = join(workRoot, "exported-records");
  cpSync(rec, exported, { recursive: true, filter: p => basename(p) !== ".git" });
  const expJson = runAudit(prod, exported, env, 0);
  assert.ok(expJson.healthy === true && expJson.records?.liveFiles > 0 && expJson.records?.indexBytes > 0);
});

test("HYG-06 (flow: open building F-0001 still archives 15 closed historical rounds, compacts handoff files[] into verified filesCompacted tombstones, and init emits antiRotRatchet.volume; loss: data/false-verdict)", t => {
  const { env, workRoot } = makeEnv(t);
  const prod = makeRepo(t, env, { "scripts/app.mjs": "export const app = 1;\n", "docs/MONO.md": MONO_DOC }, "loop/v1");
  const files = monoFiles(prod, workRoot), handoffs = [], trajectory = [];
  for (let r = 1; r <= 15; r++) {
    const rr = String(r).padStart(4, "0"), rSha = sha256(`r-${r}`).slice(0, 40);
    addRound(prod, files, handoffs, trajectory, { r, sha: rSha, ev: [[`evidence/${rr}/actor-1/out/a.txt`, `a-${rr}\n`], [`evidence/${rr}/actor-1/out/b.txt`, `b-${rr}\n`]] });
  }
  files["metrics/handoffs.jsonl"] = handoffs.map(h => JSON.stringify(h)).join("\n") + "\n";
  files["metrics/trajectory.jsonl"] = trajectory.map(row => JSON.stringify(row)).join("\n") + "\n";
  const rec = makeRepo(t, env, files);
  writeIndex(rec, env);
  assertClean(rec, env);
  runPrune(rec, env);
  const tree = headFiles(rec, env);
  for (const r of [1, 6, 10]) {
    const rr = String(r).padStart(4, "0");
    assert.equal(tree.has(`rounds/${rr}-actor.md`), false, `round ${rr} actor should be archived`);
    assert.equal(tree.has(`rounds/${rr}-judge.md`), false, `round ${rr} judge should be archived`);
  }
  for (const kept of ["rounds/0015-actor.md", "rounds/0015-judge.md", "blueprint/F-0001.md"]) assert.equal(tree.has(kept), true, `${kept} must stay live`);
  const postRows = readHandoffs(rec), compacted = postRows.filter(h => h.round <= 10);
  assert.equal(compacted.length, 20);
  for (const row of compacted) {
    const fc = row.filesCompacted;
    assert.ok(fc && Number.isInteger(fc.count) && fc.count >= 2 && /^[0-9a-f]{64}$/.test(fc.sha256) && /^PR-\d{4}$/.test(fc.tombstone), row.id);
    assert.ok(!row.files || row.files.length < 3, row.id);
  }
  assertClean(rec, env);
  const tampered = postRows.map((h, i) => (i === 0 ? { ...h, filesCompacted: { ...h.filesCompacted, tombstone: "PR-9999" } } : h));
  commitFiles(rec, env, { "metrics/handoffs.jsonl": tampered.map(h => JSON.stringify(h)).join("\n") + "\n" }, "tamper tombstone", ["--no-verify"]);
  assert.ok(failCheck(rec, env).length > 0);
  const freshProd = makeRepo(t, env, { "scripts/app.mjs": "export const x = 1;\n" });
  const initRes = runCli("self-loop.mjs", ["init", "--product", freshProd, "--json"], env, freshProd);
  assert.equal(initRes.status, 0, initRes.stdout + initRes.stderr);
  const initCfg = JSON.parse(readFileSync(JSON.parse(initRes.stdout).config, "utf8"));
  assert.ok(initCfg.antiRotRatchet?.volume && typeof initCfg.antiRotRatchet.volume === "object" && Object.keys(initCfg.antiRotRatchet.volume).length > 0);
});

function seedWaveHistory(t, env, workRoot, { rounds, withComments = false, withProvenance = false }) {
  const dirCode = "// @custom-dir enabled\nexport const d = 1;\n";
  const prod = makeRepo(t, env, {
    VERSION: "0.0.1\n", "docs/MONO.md": MONO_DOC, "scripts/app.mjs": "export const app = 0;\n",
    "scripts/dir.mjs": dirCode, "scripts/test/smoke.test.mjs": 'import test from "node:test";\ntest("ok", () => {});\n',
  });
  const baseline = git(prod, env, "rev-parse", "HEAD");
  git(prod, env, "checkout", "-q", "-b", "loop/v1");
  const ag = (runner, model, session) => ({ runner, model, observedModel: model, observedModels: [model], session });
  const rec = makeRepo(t, env, monoFiles(prod, workRoot, {
    briefs: { shared: "engines/shared.md", critic: "engines/critic.md" },
    agents: { reviewer: { runner: "claude", model: "claude-opus-4-6" }, actor: ag("paseo:claude", "claude-opus-4-6", "cfg-a"),
      critic: { runner: "codex", model: "gpt-5.4" }, judge: ag("paseo:codex", "gpt-5.4", "cfg-j") },
    gates: { remote: "origin", require: [] }, ...(withProvenance ? { provenanceBaseline: baseline } : {}),
  }, { "engines/shared.md": "# Shared\n", "engines/critic.md": "# Critic\n", "rounds/0001-reviewer-frame.md": "# R-0001-reviewer-frame\n\nphase: v1\nrole: reviewer\n" }));
  const initView = git(rec, env, "rev-parse", "HEAD");
  const handoffs = [{ ...handoffRow(1, "reviewer-frame", "reviewer", initView, ["rounds/0001-reviewer-frame.md"]),
    agent: ag("paseo:claude", "claude-opus-4-6", "sess-rev-1"), product: null, features: [] }];
  const traj = [], nextFiles = {};
  let prevSha = baseline, tipSha = baseline;
  for (let r = 1; r <= rounds; r++) {
    const rr = String(r).padStart(4, "0"), pl = `PL-${rr}`, cA = r % 2 === 1;
    const sha = tipSha = commitFiles(prod, env, { "scripts/app.mjs": `export const app = ${r};\n` }, `wave ${r}`);
    const mk = (useCodex, tag) => useCodex ? ag("paseo:codex", "gpt-5.4", `${tag}-${r}`) : ag("paseo:claude", "claude-opus-4-6", `${tag}-${r}`);
    nextFiles[`plans/${pl}.md`] = planText(pl, [["pkg-a", "actor", `R-${rr}-actor`, "scripts/app.mjs", ""],
      ["pkg-c", "critic", `R-${rr}-critic`, "", "pkg-a"], ["pkg-j", "judge", `R-${rr}-judge`, "", "pkg-c"]]);
    addRound(prod, nextFiles, handoffs, traj, {
      r, sha, base: prevSha, view: initView, actAg: mk(cA, "sa"), criAg: mk(!cA, "sc"), jdgAg: mk(!cA, "sj"),
      ev: [[`evidence/${rr}/actor-1/out/a.txt`, `artifact-${rr}\n`]], plan: pl,
    });
    if (withComments && r === 2) {
      const jcAg = ag("paseo:codex", "gpt-5.4", "sess-jc-2"), pfx = "sealed/judge/0002/judge-comments-1";
      const jcFiles = ["rounds/0002-judge-comments.md", `${pfx}/out/comment-resolutions.json`, `${pfx}-audit.json`, `${pfx}.log.gz`];
      Object.assign(nextFiles, {
        [jcFiles[0]]: "# R-0002-judge-comments\n", [jcFiles[3]]: gzipSync("judge comments log\n"),
        [jcFiles[2]]: JSON.stringify({ id: "R-0002-judge-comments", role: "judge", attempt: 1, exit: 0, agent: jcAg, violations: [] }) + "\n",
        [jcFiles[1]]: JSON.stringify([{ path: "scripts/dir.mjs", source: sha256(dirCode), line: 1, rule: "D-0016",
          contract: "comment-admission-v2", scope: "comment", language: "js", text: "@custom-dir enabled", verdict: "directive", evidence: "consumer-syntax" }]) + "\n",
      });
      handoffs.push({ ...handoffRow(2, "judge-comments", "judge", initView, jcFiles),
        agent: jcAg, product: null, features: ["F-0001"], audit: { violations: 0, file: jcFiles[2] } });
    }
    prevSha = sha;
  }
  if (withComments) nextFiles["plans/PL-0011.md"] = planText("PL-0011", [["pkg-a", "critic", "R-0011-critic", "", ""]]);
  nextFiles["metrics/handoffs.jsonl"] = handoffs.map(h => JSON.stringify(h)).join("\n") + "\n";
  nextFiles["metrics/trajectory.jsonl"] = traj.map(row => JSON.stringify(row)).join("\n") + "\n";
  commitFiles(rec, env, nextFiles, "seed waves");
  writeIndex(rec, env);
  return { prod, rec, tipSha };
}

test("HYG-07 (flow: prune preserves active reviewer-frame, judge comment-resolutions handoffs, and D-0060 provenance across archived waves while rejecting tampered treeSha; loss: stuck/false-verdict/data)", t => {
  const { env, workRoot } = makeEnv(t), gaps = [];
  const a = seedWaveHistory(t, env, join(workRoot, "a"), { rounds: 10, withComments: true });
  assertClean(a.rec, env);
  assert.ok(commentResolutions(a.rec).length >= 1, "pre-prune commentResolutions");
  runPrune(a.rec, env);
  const treeA = headFiles(a.rec, env), postHA = readHandoffs(a.rec);
  assert.equal(treeA.has("rounds/0002-actor.md"), false, "closed round 0002 actor should archive");
  if (!treeA.has("rounds/0001-reviewer-frame.md")) gaps.push("R63-1:frame-archived");
  if (!hasPhaseFrame(postHA, "v1", p => treeA.has(p))) gaps.push("R63-1:hasPhaseFrame-false");
  const nxtA = runCli("loop.mjs", ["next", "--config", join(a.rec, "loop.json")], env);
  if (nxtA.status !== 0 || !/frame recorded/.test(nxtA.stdout) || /frame missing/.test(nxtA.stdout)) gaps.push("R63-1:next-frame-missing");
  const taskFile = join(workRoot, "r11-task.md");
  putFiles(workRoot, { "r11-task.md": "# R-0011-critic\n\nfeatures: F-0001\n" });
  const callRes = runCli("call.mjs", [join(a.rec, "loop.json"), "critic", "--round", "11", "--plan", "PL-0011", "--package", "pkg-a", "--task", taskFile, "--dry-run"], env);
  if (callRes.status !== 0) gaps.push(`R63-1:call-exit-${callRes.status}`);
  const jcRow = postHA.find(h => h.id === "R-0002-judge-comments");
  if (!jcRow || jcRow.filesCompacted || jcRow.files?.length !== 4) gaps.push("R63-2:judge-comments-compacted");
  if (treeA.has("sealed/judge/0002/judge-comments-1.log.gz")) gaps.push("R63-2:log-not-pruned");
  if (commentResolutions(a.rec).length < 1) gaps.push("R63-2:commentResolutions-lost");

  const b = seedWaveHistory(t, env, join(workRoot, "b"), { rounds: 7, withProvenance: true });
  assertClean(b.rec, env);
  assert.equal(verifyProvenance({ repo: b.prod, records: b.rec, sha: b.tipSha, branch: "loop/v1" }).ok, true);
  assert.equal(verifyProvenance({ repo: b.prod, records: b.rec, sha: b.tipSha, branch: "main" }).ok, true);
  runPrune(b.rec, env);
  const treeB = headFiles(b.rec, env);
  for (const arch of ["rounds/0001-actor.md", "rounds/0002-judge.md", "plans/PL-0001.md", "plans/PL-0002.md"]) assert.equal(treeB.has(arch), false, `${arch} should archive`);
  assert.equal(treeB.has("prune/PR-0001.md"), true);
  assertClean(b.rec, env);
  const postLoop = verifyProvenance({ repo: b.prod, records: b.rec, sha: b.tipSha, branch: "loop/v1" });
  const postMain = verifyProvenance({ repo: b.prod, records: b.rec, sha: b.tipSha, branch: "main" });
  if (!postLoop.ok || postLoop.unattested.length) gaps.push("R63-3:verifyProvenance-loop-failed");
  if (!postMain.ok || postMain.unattested.length) gaps.push("R63-3:verifyProvenance-main-failed");
  const prText = readFileSync(join(b.rec, "prune/PR-0001.md"), "utf8"), flipSha = s => s.replace(/[0-9a-f]/g, c => c === "0" ? "1" : "0");
  for (const dir of ["plans", "rounds"]) {
    const re = new RegExp(`(\\|\\s*\`${dir}\`\\s*\\|\\s*prune-tree\\s*\\|\\s*\`)([0-9a-f]{40})(\`)`);
    assert.match(prText, re, `PR-0001.md missing prune-tree for ${dir}`);
    commitFiles(b.rec, env, { "prune/PR-0001.md": prText.replace(re, (_, pre, s, post) => `${pre}${flipSha(s)}${post}`) }, `tamper ${dir}`, ["--no-verify"]);
    if (verifyProvenance({ repo: b.prod, records: b.rec, sha: b.tipSha, branch: "loop/v1" }).ok !== false) gaps.push(`R63-3:tamper-${dir}-accepted`);
  }
  assert.deepEqual(gaps, []);
});
