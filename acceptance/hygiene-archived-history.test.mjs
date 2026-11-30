// F-0021, F-0023, P-0025, P-0027, D-0015, D-0017, D-0060, D-0016, D-0069
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { undiagnosedAlarms } from "../scripts/lib/diagnosis.mjs";
import { verifyProvenance } from "../scripts/lib/provenance.mjs";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRIPTS_DIR = join(REPO_ROOT, "scripts");
const SEED = Number(process.env.SELF_LOOP_ACCEPTANCE_SEED || 101);
const flipSha = s => s.replace(/[0-9a-f]/g, c => c === "0" ? "1" : "0");
const MONO_DOC = [
  "# Mono SSOT\n\n## 1. Implemented Architecture & Subsystem Ledger ([IMPLEMENTED])\n",
  "| Subsystem ID | Layer | Status | Code Modules | Verification & Gate (Rung) | Governing Records | Deep-Dive Spec |\n|---|---|---|---|---|---|---|",
  "| app | L2-core | IMPLEMENTED | `scripts/app.mjs` | Rung 2 | P-0001, F-0001 | - |\n",
  "## 2. Unimplemented, Partial & Planned Designs ([UNIMPLEMENTED] / [PARTIAL])\n\n| Subsystem ID | Layer | Status | Unimplemented Scope / Open Debt | Governing Records | Target Resolution |\n|---|---|---|---|---|---|",
  "\n## 3. Retained Deep-Dive Specifications (Exhaustive Allowlist)\n\n| Document Path | Repo | Governed Subsystem IDs | Why Retained |\n|---|---|---|---|\n",
].join("\n");

const makeTmp = (t, prefix) => { const d = realpathSync(mkdtempSync(join(tmpdir(), prefix))); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const putFiles = (root, files) => { for (const [rel, body] of Object.entries(files)) { const abs = join(root, rel); mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, body); } };
const gitCmd = (repo, env, ...argv) => {
  const r = spawnSync("git", ["-C", repo, "-c", "gc.auto=0", "-c", "maintenance.auto=false", ...argv], { encoding: "utf8", env });
  assert.equal(r.status, 0, `git ${argv.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const initRepoDir = (dir, env, files = {}, branch = "main") => {
  gitCmd(dir, env, "init", "-q", "-b", "main"); putFiles(dir, files); gitCmd(dir, env, "add", "-A"); gitCmd(dir, env, "commit", "-qm", "init");
  if (branch !== "main") gitCmd(dir, env, "checkout", "-q", "-b", branch);
  return dir;
};
const createRepo = (t, env, files = {}, branch = "main") => initRepoDir(makeTmp(t, "hyg-arch-repo-"), env, files, branch);
const commitFiles = (repo, env, files, msg = "update", extra = []) => {
  putFiles(repo, files); gitCmd(repo, env, "add", "-A"); gitCmd(repo, env, "commit", "-qm", msg, ...extra); return gitCmd(repo, env, "rev-parse", "HEAD");
};
const runCli = (script, args, env, cwd = REPO_ROOT) => spawnSync(process.execPath, [join(SCRIPTS_DIR, script), ...args], { encoding: "utf8", env, cwd });
const headFiles = (repo, env) => new Set(gitCmd(repo, env, "--no-replace-objects", "ls-tree", "-r", "--name-only", "HEAD").split("\n").filter(Boolean));
const makeEnv = t => {
  const root = makeTmp(t, "hyg-arch-env-"), home = join(root, "home"), load = join(root, "load"), store = join(root, "store");
  for (const d of [home, load, store]) mkdirSync(d, { recursive: true });
  const env = {
    ...process.env, HOME: home, SELF_LOOP_LOAD_DIR: load, SELF_LOOP_OWNER_STORE: store, SELF_LOOP_TEST: "1",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Critic", GIT_AUTHOR_EMAIL: "critic@example.invalid", GIT_COMMITTER_NAME: "Critic", GIT_COMMITTER_EMAIL: "critic@example.invalid", LC_ALL: "C", TZ: "UTC",
  };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  initRepoDir(store, env, { "README.md": "# Store\n", "products.json": JSON.stringify({ products: [], roots: [], maxLoadRatio: 1e9, minAvailableMemoryGB: 0 }) + "\n" });
  return { env, workRoot: join(root, "work") };
};
const assertClean = (rec, env) => { const r = runCli("records-check.mjs", ["--repo", rec, "--json"], env); assert.deepEqual([r.status, JSON.parse(r.stdout).failures], [0, []], r.stdout + r.stderr); };
const runPrune = (rec, env) => { const r = runCli("self-loop.mjs", ["prune", "--records", rec, "--apply", "--json"], env); assert.equal(r.status, 0, r.stdout + r.stderr); return JSON.parse(r.stdout); };
const ag = (runner, model, session) => ({ runner, model, observedModel: model, observedModels: [model], session });
const CLAUDE = tag => ag("t3:claude", "claude-opus-4-6", tag);
const CODEX = tag => ag("t3:codex", "gpt-5.4", tag);
const altWave = (r, codexFirst = r % 2 === 1) => ({ actAg: (codexFirst ? CODEX : CLAUDE)(`a-${r}`), criAg: (codexFirst ? CLAUDE : CODEX)(`c-${r}`), jdgAg: (codexFirst ? CLAUDE : CODEX)(`j-${r}`) });
const ciReceipt = (prod, sha) => JSON.stringify({ repository: prod, sha, ci: "success", ok: true, missing: [], conclusions: { "github-actions/verify": "success" } }) + "\n";
const waveTime = r => new Date(Date.UTC(2026, 10, 19) + r * 86_400_000).toISOString().slice(0, 19) + "Z";
const planText = (id, scope, pkgs, sup = null, phase = "v1") => [
  `# ${id} Plan`, `scope: ${scope}`, `phase: ${phase}`, ...(sup ? [`supersedes: ${sup}`] : []), "",
  ...pkgs.flatMap(([p, role, ho, files, needs, auth = "D-0001"]) => [
    `## ${p}`, `role: ${role}`, `handoff: ${ho}`, `authority: ${auth}`, "goal: work", `files: ${files}`,
    `interface: ${auth.split(",")[0].trim()}`, "acceptance: pass", `needs: ${needs}`, "",
  ]),
].join("\n");
const addDiagnosis = (files, handoffs, initView, time, taskBody) => {
  const recPath = "rounds/0002-reviewer-diagnosis.md";
  files[recPath] = `# R-0002-reviewer-diagnosis\n\nphase: v1\nrole: reviewer\n\n## Task (verbatim)\n\n\`\`\`text\n${taskBody}\n\`\`\`\n\n## Report (verbatim)\n\ndiagnosed\n`;
  handoffs.push({
    id: "R-0002-reviewer-diagnosis", time, phase: "v1", round: 2, step: "reviewer-diagnosis", role: "reviewer",
    attempt: 1, view: initView, agent: CLAUDE("diag-2"), product: null, features: [], audit: { violations: 0 }, record: recPath, files: [recPath],
  });
};
const tamperTree = (rec, env, prText, dir) => {
  const re = new RegExp(`(\\|\\s*\`${dir}\`\\s*\\|\\s*prune-tree\\s*\\|\\s*\`)([0-9a-f]{40})(\`)`);
  assert.match(prText, re);
  return commitFiles(rec, env, { "prune/PR-0001.md": prText.replace(re, (_, a, sha, b) => `${a}${flipSha(sha)}${b}`) }, `tamper ${dir}`, ["--no-verify"]);
};

function seedWaveLoop(t, env, workRoot, { rounds, startRound = 1, phase = "v1", withProvenance = false, extraFiles = {}, waveFn }) {
  const branch = `loop/${phase}`, fPad = String(startRound).padStart(4, "0"), framePath = `rounds/${fPad}-reviewer-frame.md`;
  const prod = createRepo(t, env, {
    VERSION: "0.0.1\n", "docs/MONO.md": MONO_DOC, "scripts/app.mjs": "export const app = 0;\n",
    "scripts/test/smoke.test.mjs": 'import test from "node:test";\ntest("ok", () => {});\n',
  });
  const baseline = gitCmd(prod, env, "rev-parse", "HEAD");
  gitCmd(prod, env, "checkout", "-q", "-b", branch);
  const rec = createRepo(t, env, {
    "README.md": "# rec\n", "records.json": "{}\n",
    "loop.json": JSON.stringify({
      product: prod, records: ".", workDir: workRoot, phase, branch, protected: ["main"], archiveHistory: true,
      briefs: { shared: "engines/shared.md", critic: "engines/critic.md" },
      agents: { reviewer: { runner: "claude", model: "claude-opus-4-6" }, actor: CLAUDE("cfg-a"), critic: { runner: "codex", model: "gpt-5.4" }, judge: CODEX("cfg-j") },
      gates: { remote: "origin", require: [] }, ...(withProvenance ? { provenanceBaseline: baseline } : {}),
      ssot: { entries: [{ id: "mono", doc: "docs/MONO.md", watch: ["scripts/**"], mode: "same-batch", monoContract: { codeGlobs: ["scripts/*.mjs"] } }] },
    }) + "\n",
    "purpose/P-0001.md": "# P-0001 Purpose\n\nstatus: active\n", "decisions/D-0001.md": "# D-0001 Decision\n\nby: owner\nstatus: active\n",
    "blueprint/F-0001.md": `# F-0001 Feature\n\nid: F-0001\nphase: ${phase}\nrequirements: P-0001\ndecisions: D-0001\n`,
    "engines/shared.md": "# Shared\n", "engines/critic.md": "# Critic\n", [framePath]: `# R-${fPad}-reviewer-frame\n\nphase: ${phase}\nrole: reviewer\n`,
    ...extraFiles,
  });
  const initView = gitCmd(rec, env, "rev-parse", "HEAD");
  const handoffs = [{
    id: `R-${fPad}-reviewer-frame`, time: "2026-11-19T00:00:00Z", phase, round: startRound, step: "reviewer-frame", role: "reviewer", attempt: 1,
    view: initView, agent: CLAUDE("sess-rev-1"), product: null, features: [], audit: { violations: 0 }, record: framePath, files: [framePath],
  }];
  const traj = [], files = {};
  let prev = baseline, tipSha = baseline;
  const addBatch = (from, to, fn, tFiles, tHandoffs, tTraj) => {
    const view = gitCmd(rec, env, "rev-parse", "HEAD");
    for (let r = from; r <= to; r++) {
      const rr = String(r).padStart(4, "0"), pl = `PL-${rr}`, sha = commitFiles(prod, env, { "scripts/app.mjs": `export const app = ${r};\n` }, `wave ${r}`);
      const w = fn(r), time = w.time ?? waveTime(r), evArt = `evidence/${rr}/actor-1/out/a.txt`, ciP = `evidence/${rr}/ci-receipt.json`;
      const rAct = `rounds/${rr}-actor.md`, rCri = `rounds/${rr}-critic.md`, rJdg = `rounds/${rr}-judge.md`;
      const sCri = `sealed/critic/${rr}/critic-1.md`, sJdg = `sealed/judge/${rr}/judge-1.md`, sTap = `sealed/judge/${rr}/judge-1/out/r.tap`;
      Object.assign(tFiles, {
        [`plans/${pl}.md`]: planText(pl, w.scope ?? `s-${rr}`, [["pkg-a", "actor", `R-${rr}-actor`, "scripts/app.mjs", ""],
          ["pkg-c", "critic", `R-${rr}-critic`, "", "pkg-a"], ["pkg-j", "judge", `R-${rr}-judge`, "", "pkg-c"]], null, phase),
        [rAct]: `# R-${rr}-actor\n\nfeatures: ${(w.actFeatures ?? ["F-0001"]).join(", ")}\n`,
        [rCri]: `# R-${rr}-critic\n\nfeatures: ${(w.jdgFeatures ?? ["F-0001"]).join(", ")}\n`,
        [rJdg]: `# R-${rr}-judge\n\nVERDICT: ${w.verdict ?? "CONVERGED"}\nACCEPTANCE: pass\n`,
        [sCri]: `# R-${rr}-critic\n\n## Task (verbatim)\n\n\`\`\`text\nC\n\`\`\`\n\n## Report (verbatim)\n\nVERDICT: PASS\nACCEPTANCE: pass\nDISPUTES: -\nOPENED: -\n`,
        [sJdg]: `# R-${rr}-judge\n\n## Task (verbatim)\n\n\`\`\`text\nJ\n\`\`\`\n\n## Report (verbatim)\n\nVERDICT: ${w.verdict ?? "CONVERGED"}\nACCEPTANCE: pass\n`,
        [sTap]: `1..1\nok 1 - ${rr}\n`, [evArt]: `artifact-${rr}-${SEED}\n`, [ciP]: ciReceipt(prod, sha),
      });
      const row = (step, role, agent, product, fs, pkg, pFiles, feats) => tHandoffs.push({
        id: `R-${rr}-${step}`, time, phase, round: r, step, role, attempt: 1, view, agent, product,
        features: feats, audit: { violations: 0 }, record: `rounds/${rr}-${step}.md`, files: fs, dispatch: { plan: pl, package: pkg, files: pFiles },
      });
      row("actor", "actor", w.actAg, { base: prev, commit: sha }, [rAct, evArt, ...(w.actFiles ?? [])], "pkg-a", ["scripts/app.mjs"], w.actFeatures ?? ["F-0001"]);
      row("critic", "critic", w.criAg, { base: sha, commit: sha }, [rCri, sCri], "pkg-c", [], w.jdgFeatures ?? ["F-0001"]);
      row("judge", "judge", w.jdgAg, { base: sha, commit: sha }, [rJdg, sJdg, sTap], "pkg-j", [], w.jdgFeatures ?? ["F-0001"]);
      tTraj.push({ round: r, phase, role: "judge", area: w.area ?? `core-${r}`, verdict: w.verdict ?? "CONVERGED",
        opened: w.opened ?? "-", closed: w.closed ?? "-", commit: sha, suite: "5/0", ci: "success", ciReceipt: ciP });
      if (w.extra) w.extra({ files: tFiles, handoffs: tHandoffs, initView: view, time });
      tipSha = prev = sha;
    }
    return tipSha;
  };
  addBatch(startRound, rounds, waveFn, files, handoffs, traj);
  const advance = (from, to, fn) => {
    const f = {}, h = [], tr = [];
    addBatch(from, to, fn, f, h, tr);
    f["metrics/handoffs.jsonl"] = readFileSync(join(rec, "metrics/handoffs.jsonl"), "utf8") + h.map(x => JSON.stringify(x)).join("\n") + "\n";
    f["metrics/trajectory.jsonl"] = readFileSync(join(rec, "metrics/trajectory.jsonl"), "utf8") + tr.map(x => JSON.stringify(x)).join("\n") + "\n";
    putFiles(rec, f);
    gitCmd(rec, env, "add", "-A");
    assert.equal(runCli("records-check.mjs", ["--repo", rec, "--write"], env).status, 0);
    commitFiles(rec, env, {}, `advance ${from}..${to}`);
    assertClean(rec, env);
  };
  return { prod, rec, initView, files, handoffs, traj, tipSha, advance };
}

const finalizeRec = (rec, env, files, handoffs, traj, bpEvents) => {
  files["metrics/handoffs.jsonl"] = handoffs.map(h => JSON.stringify(h)).join("\n") + "\n";
  files["metrics/trajectory.jsonl"] = traj.map(r => JSON.stringify(r)).join("\n") + "\n";
  files["metrics/blueprint.jsonl"] = bpEvents.map(e => JSON.stringify(e)).join("\n") + "\n";
  commitFiles(rec, env, files, "seed waves");
  assert.equal(runCli("records-check.mjs", ["--repo", rec, "--write"], env).status, 0);
  const head = commitFiles(rec, env, {}, "write index");
  assertClean(rec, env);
  return head;
};

test("HYG-08 (diagnosis:R64-1, flow: archived reviewer-diagnosis preserves alarm clearance and call.mjs --dry-run; loss: stuck/false-verdict)", t => {
  const { env, workRoot } = makeEnv(t), gaps = [], area = `core${SEED % 97}`, blocker = `bug:s${SEED}`;
  const s = seedWaveLoop(t, env, workRoot, {
    rounds: 10,
    waveFn: r => r === 1 ? { ...altWave(r), area, verdict: "CONTINUE", opened: blocker }
      : r === 2 ? { ...altWave(r), area, verdict: "CONTINUE",
          extra: ({ files, handoffs, initView }) => addDiagnosis(files, handoffs, initView, "2026-11-21T12:00:00Z", `features: none\nalarms: partly-closed:v1:${area}:2`) }
      : { ...altWave(r), area: `${area}-${r}`, ...(r === 3 ? { closed: blocker } : {}) },
  });
  s.files["plans/PL-0011.md"] = planText("PL-0011", "pl-0011", [["pkg-a", "critic", "R-0011-critic", "", ""]]);
  const headBefore = finalizeRec(s.rec, env, s.files, s.handoffs, s.traj, [
    { feature: "F-0001", phase: "v1", status: "building", time: "2026-11-20T00:00:00Z", by: "lead", note: "open", evidence: {} },
  ]);
  assert.deepEqual(undiagnosedAlarms(s.rec, headBefore, "v1", { repo: s.prod }), []);
  runPrune(s.rec, env);
  const tree = headFiles(s.rec, env), prText = readFileSync(join(s.rec, "prune/PR-0001.md"), "utf8");
  assert.equal(tree.has("rounds/0002-reviewer-diagnosis.md"), false);
  assert.match(prText, /prune-tree|archive-history/);
  assertClean(s.rec, env);

  const headAfter = gitCmd(s.rec, env, "rev-parse", "HEAD");
  if (undiagnosedAlarms(s.rec, headAfter, "v1", { repo: s.prod }).length !== 0) gaps.push("R64-1:undiagnosed-after-prune");
  const taskFile = join(workRoot, "r11-task.md");
  putFiles(workRoot, { "r11-task.md": "# R-0011-critic\n\nfeatures: F-0001\n" });
  const callArgs = [join(s.rec, "loop.json"), "critic", "--round", "11", "--plan", "PL-0011", "--package", "pkg-a", "--task", taskFile, "--dry-run"];
  const callPost = runCli("call.mjs", callArgs, env);
  if (callPost.status !== 0) gaps.push(`R64-1:call-exit-${callPost.status}`);
  const headTampered = tamperTree(s.rec, env, prText, "rounds");
  if (undiagnosedAlarms(s.rec, headTampered, "v1", { repo: s.prod }).length === 0) gaps.push("R64-1:tamper-rounds-accepted");
  if (runCli("call.mjs", callArgs, env).status === 0) gaps.push("R64-1:tamper-call-accepted");
  assert.deepEqual(gaps, []);
});

test("HYG-09 (plan-validation:R64-2, flow: plan.mjs validate honors active decisions citing archived handoffs, archived authorities, and archived supersedes; loss: stuck/false-verdict)", t => {
  const { env, workRoot } = makeEnv(t), gaps = [];
  const s = seedWaveLoop(t, env, workRoot, {
    rounds: 10,
    extraFiles: { "decisions/D-0002.md": "# D-0002 Decision\n\nid: D-0002\nby: lead (R-0002-reviewer-diagnosis, proposal 1)\nstatus: active\n" },
    waveFn: r => ({
      ...altWave(r), scope: r === 2 ? "alpha" : `beta-${r}`,
      ...(r === 2 ? { extra: ({ files, handoffs, initView, time }) => addDiagnosis(files, handoffs, initView, time, "features: none\nproposal 1") } : {}),
    }),
  });
  finalizeRec(s.rec, env, s.files, s.handoffs, s.traj, [
    { feature: "F-0001", phase: "v1", status: "building", time: "2026-11-20T00:00:00Z", by: "lead", note: "open", evidence: {} },
    { feature: "F-0001", phase: "v1", status: "done", time: "2026-11-29T00:00:00Z", by: "lead", note: "done",
      evidence: { round: "R-0010-judge", commit: s.tipSha, ci: "evidence/0010/ci-receipt.json" } },
  ]);
  const candFile = join(workRoot, "PL-0011.md");
  putFiles(workRoot, { "PL-0011.md": planText("PL-0011", "alpha", [["pkg-a", "critic", "R-0011-critic", "", "", "D-0002, R-0002-judge"]], "PL-0002") });
  assert.equal(runCli("plan.mjs", ["validate", candFile, "--records", s.rec], env).status, 0);
  runPrune(s.rec, env);
  const tree = headFiles(s.rec, env), prText = readFileSync(join(s.rec, "prune/PR-0001.md"), "utf8");
  for (const archived of ["rounds/0002-reviewer-diagnosis.md", "rounds/0002-judge.md", "plans/PL-0002.md"]) assert.equal(tree.has(archived), false, archived);
  assert.equal(tree.has("decisions/D-0002.md"), true);
  assertClean(s.rec, env);

  const postVal = runCli("plan.mjs", ["validate", candFile, "--records", s.rec], env);
  if (postVal.status !== 0) gaps.push(`R64-2:plan-validate-exit-${postVal.status}`);
  for (const dir of ["plans", "rounds"]) {
    tamperTree(s.rec, env, prText, dir);
    if (runCli("plan.mjs", ["validate", candFile, "--records", s.rec], env).status === 0) gaps.push(`R64-2:tamper-${dir}-accepted`);
  }
  assert.deepEqual(gaps, []);
});

test("HYG-10 (wave-coverage:R64-3, flow: loop.mjs next agrees with verifyProvenance after archiving an intervening closed-feature judge; loss: false-verdict/stuck)", t => {
  const { env, workRoot } = makeEnv(t), gaps = [];
  const s = seedWaveLoop(t, env, workRoot, {
    rounds: 9, withProvenance: true,
    extraFiles: { "blueprint/F-0002.md": "# F-0002 Open Feature\n\nid: F-0002\nphase: v1\nrequirements: P-0001\ndecisions: D-0001\n" },
    waveFn: r => r === 2 ? { ...altWave(r, false), actFeatures: ["F-0002"], jdgFeatures: ["F-0001"] } : { ...altWave(r, true), actFeatures: ["F-0001"], jdgFeatures: ["F-0001"] },
  });
  finalizeRec(s.rec, env, s.files, s.handoffs, s.traj, [
    { feature: "F-0001", phase: "v1", status: "building", time: "2026-11-20T00:00:00Z", by: "lead", note: "open", evidence: {} },
    { feature: "F-0002", phase: "v1", status: "building", time: "2026-11-20T00:01:00Z", by: "lead", note: "open", evidence: {} },
    { feature: "F-0001", phase: "v1", status: "done", time: "2026-11-28T00:00:00Z", by: "lead", note: "done",
      evidence: { round: "R-0009-judge", commit: s.tipSha, ci: "evidence/0009/ci-receipt.json" } },
  ]);
  assert.equal(verifyProvenance({ repo: s.prod, records: s.rec, sha: s.tipSha, branch: "loop/v1" }).ok, true);
  const preNext = runCli("loop.mjs", ["next", "--config", join(s.rec, "loop.json")], env);
  assert.equal(preNext.status, 0, preNext.stderr);
  assert.equal(/independence/i.test(preNext.stdout), false, preNext.stdout);

  runPrune(s.rec, env);
  const tree = headFiles(s.rec, env), prText = readFileSync(join(s.rec, "prune/PR-0001.md"), "utf8");
  assert.equal(tree.has("rounds/0002-judge.md"), false);
  assert.equal(tree.has("rounds/0002-actor.md"), true);
  assertClean(s.rec, env);

  const postProv = verifyProvenance({ repo: s.prod, records: s.rec, sha: s.tipSha, branch: "loop/v1" });
  if (!postProv.ok || postProv.unattested.length) gaps.push("R64-3:verifyProvenance-failed");
  const postNext = runCli("loop.mjs", ["next", "--config", join(s.rec, "loop.json")], env);
  if (postNext.status !== 0) gaps.push(`R64-3:next-exit-${postNext.status}`);
  if (/independence/i.test(postNext.stdout)) gaps.push("R64-3:next-independence-warning");

  tamperTree(s.rec, env, prText, "rounds");
  if (verifyProvenance({ repo: s.prod, records: s.rec, sha: s.tipSha, branch: "loop/v1" }).ok !== false) gaps.push("R64-3:tamper-rounds-accepted");
  assert.deepEqual(gaps, []);
});

test("HYG-11 (F-0023, flow: prior-phase open window W-0001 does not pin current-phase logs and retires cleanly while same-phase retire refuses and current window keeps protecting >= startRound; loss: data/stuck/false-verdict)", t => {
  const { env, workRoot } = makeEnv(t), gaps = [], logAt = r => `evidence/${String(r).padStart(4, "0")}/actor-1.log.gz`;
  const winOpen = (id, phase, startRound, horizon, goal, openedAt) =>
    JSON.stringify({ type: "open", id, phase, startRound, horizon, goal, invariants: ["tests green"], openedAt, openedBy: "lead" }) + "\n";
  const wave = r => {
    const rr = String(r).padStart(4, "0"), lp = logAt(r);
    return {
      ...altWave(r), scope: `s4-${rr}`, actFiles: [lp],
      extra: ({ files }) => { files[lp] = gzipSync(`log-${rr}-${SEED}\n` + "z".repeat(4096)); },
    };
  };
  const s = seedWaveLoop(t, env, workRoot, {
    phase: "s4", startRound: 58, rounds: 66,
    extraFiles: { "metrics/windows.jsonl": winOpen("W-0001", "a1-r56", 58, 6, "prior phase work", "2026-11-10T00:00:00Z") },
    waveFn: wave,
  });
  finalizeRec(s.rec, env, s.files, s.handoffs, s.traj, [
    { feature: "F-0001", phase: "s4", status: "building", time: "2027-01-16T00:00:00Z", by: "lead", note: "open", evidence: {} },
  ]);

  const dryCheck = runCli("records-check.mjs", ["--repo", s.rec, "--prune", "--json"], env);
  assert.equal(dryCheck.status, 0, dryCheck.stderr);
  if (!JSON.parse(dryCheck.stdout).prunedFiles?.some(f => f.path === logAt(58))) gaps.push("F-0023:records-check-prune-pinned");

  runPrune(s.rec, env);
  const tree1 = headFiles(s.rec, env);
  for (let r = 58; r <= 64; r++) if (tree1.has(logAt(r))) gaps.push(`F-0023:prior-window-pinned-${r}`);
  assert.equal(tree1.has(logAt(66)), true);
  assertClean(s.rec, env);

  const openW2 = runCli("window.mjs", ["open", "--records", s.rec, "--phase", "s4", "--start-round", "64", "--horizon", "8", "--goal", "active s4 window", "--invariant", "tests green", "--json"], env);
  assert.equal(openW2.status, 0, openW2.stderr);
  assert.equal(JSON.parse(openW2.stdout).event.id, "W-0002");

  const readWin = () => readFileSync(join(s.rec, "metrics/windows.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  const winStatus = phase => JSON.parse(runCli("window.mjs", ["status", "--records", s.rec, "--phase", phase, "--json"], env).stdout);

  const bypass = runCli("window.mjs", ["retire", "--records", s.rec, "--id", "W-0002", "--note", "try bypass"], env);
  if (bypass.status !== 2) gaps.push(`F-0023:same-phase-retire-exit-${bypass.status}`);
  const bypassCfg = runCli("window.mjs", ["retire", "--config", join(s.rec, "loop.json"), "--id", "W-0002", "--note", "try config bypass"], env);
  if (bypassCfg.status !== 2) gaps.push(`F-0023:same-phase-config-retire-exit-${bypassCfg.status}`);
  const spoof = runCli("window.mjs", ["retire", "--records", s.rec, "--id", "W-0002", "--phase", "a1-r56", "--note", "spoof phase"], env);
  if (spoof.status === 0) gaps.push("F-0023:spoof-phase-retire-accepted");
  if (readWin().some(e => e.type === "close" && e.id === "W-0002") || winStatus("s4").active?.id !== "W-0002") gaps.push("F-0023:same-phase-w2-closed");

  const retW1 = runCli("window.mjs", ["retire", "--records", s.rec, "--id", "W-0001", "--note", "retire prior phase a1-r56 window"], env);
  if (retW1.status !== 0) gaps.push(`F-0023:prior-retire-exit-${retW1.status}`);
  const closedW1 = readWin().find(e => e.type === "close" && e.id === "W-0001");
  if (closedW1?.verdict !== "retired" || closedW1?.phase !== "a1-r56" || closedW1?.note !== "retire prior phase a1-r56 window") gaps.push("F-0023:w1-not-retired");
  if (winStatus("a1-r56").active !== null || winStatus("s4").active?.id !== "W-0002") gaps.push("F-0023:post-retire-window-state");
  assertClean(s.rec, env);
  if (retW1.status === 0 && runCli("window.mjs", ["retire", "--records", s.rec, "--id", "W-0001", "--note", "retire twice"], env).status !== 2) gaps.push("F-0023:double-retire-not-exit-2");

  s.advance(67, 70, wave);
  runPrune(s.rec, env);
  const tree2 = headFiles(s.rec, env);
  for (const gone of ["rounds/0062-actor.md", "rounds/0063-actor.md", "evidence/0062/actor-1/out/a.txt", "evidence/0063/actor-1/out/a.txt"]) {
    if (tree2.has(gone)) gaps.push(`F-0023:pre-window-not-pruned-${gone}`);
  }
  for (const kept of ["rounds/0064-actor.md", "rounds/0065-actor.md", "evidence/0064/actor-1/out/a.txt", "evidence/0065/actor-1/out/a.txt", logAt(66), logAt(67), logAt(68), logAt(69), logAt(70)]) {
    if (!tree2.has(kept)) gaps.push(`F-0023:active-window-unprotected-${kept}`);
  }
  assertClean(s.rec, env);
  assert.deepEqual(gaps, []);
});
