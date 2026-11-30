// F-0020, P-0023, P-0024, D-0016, D-0057, D-0063, D-0069, R-0060-judge-frame-doc-system
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRIPTS_DIR = join(REPO_ROOT, "scripts");

function makeTmp(t, prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(repo, env, ...argv) {
  const r = spawnSync("git", ["-C", repo, ...argv], { encoding: "utf8", env });
  assert.equal(r.status, 0, `git ${argv.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function putFiles(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
}

function makeEnv(t, products = []) {
  const root = makeTmp(t, "doc-sys-env-"), home = join(root, "home"), load = join(root, "load"), store = join(root, "store");
  for (const d of [home, load, store]) mkdirSync(d, { recursive: true });
  const env = {
    ...process.env, HOME: home, SELF_LOOP_LOAD_DIR: load, SELF_LOOP_OWNER_STORE: store, SELF_LOOP_TEST: "1",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Critic", GIT_AUTHOR_EMAIL: "critic@example.invalid",
    GIT_COMMITTER_NAME: "Critic", GIT_COMMITTER_EMAIL: "critic@example.invalid", LC_ALL: "C", TZ: "UTC",
  };
  delete env.NODE_OPTIONS;
  delete env.NODE_TEST_CONTEXT;
  putFiles(store, { "README.md": "# Store\n", "products.json": JSON.stringify({ products, roots: [], maxLoadRatio: 1e9, minAvailableMemoryGB: 0 }) + "\n" });
  git(store, env, "init", "-q", "-b", "main"); git(store, env, "add", "-A"); git(store, env, "commit", "-qm", "init store");
  return { env, store, workRoot: join(root, "work") };
}

function makeRepo(t, env, files = {}, branch = "main") {
  const dir = makeTmp(t, "doc-sys-repo-");
  git(dir, env, "init", "-q", "-b", "main");
  putFiles(dir, files);
  git(dir, env, "add", "-A");
  git(dir, env, "commit", "-qm", "init");
  if (branch !== "main") git(dir, env, "checkout", "-q", "-b", branch);
  return dir;
}

function commitFiles(repo, env, files, msg = "update") {
  putFiles(repo, files);
  git(repo, env, "add", "-A");
  git(repo, env, "commit", "-qm", msg);
  return git(repo, env, "rev-parse", "HEAD");
}

const runScript = (script, args, env, { cwd = REPO_ROOT, input } = {}) =>
  spawnSync(process.execPath, [join(SCRIPTS_DIR, script), ...args], { encoding: "utf8", env, cwd, ...(input !== undefined ? { input } : {}) });

function monoDoc({ modules = ["`scripts/app.mjs`", "`scripts/lib/core.mjs`"], specs = [], withPending = true } = {}) {
  const specRows = specs.map(([p, repo, id = "core-engine"]) => `| ${p} | ${repo} | ${id} | Spec |`);
  const pendRows = withPending ? ["| pending-feature | L2-outer-loop | UNIMPLEMENTED | Planned feature | P-0001, F-0001 | PL-0002 |"] : [];
  return [
    "# Mono SSOT", "", "## 0. System Topology", "", "See [architecture](architecture.drawio).", "",
    "## 1. Implemented Architecture & Subsystem Ledger ([IMPLEMENTED])", "",
    "| Subsystem ID | Layer | Status | Code Modules | Verification & Gate (Rung) | Governing Records | Deep-Dive Spec |",
    "|---|---|---|---|---|---|---|",
    `| core-engine | L3-control-plane | IMPLEMENTED | ${modules.join(", ")} | Rung 2 | P-0001, F-0001 | - |`, "",
    "## 2. Unimplemented, Partial & Planned Designs ([UNIMPLEMENTED] / [PARTIAL])", "",
    "| Subsystem ID | Layer | Status | Unimplemented Scope / Open Debt | Governing Records | Target Resolution |",
    "|---|---|---|---|---|---|", ...pendRows, "",
    "## 3. Retained Deep-Dive Specifications (Exhaustive Allowlist)", "",
    "| Document Path | Repo | Governed Subsystem IDs | Why Retained (High-Density Contract Not Duplicated in Mono) |",
    "|---|---|---|---|", ...specRows, "",
  ].join("\n");
}

function drawioXml({ compressed = false, userObject = false, dropPending = false, extraNode = false, implDashed = false, pendingSolid = false, badEdge = false, overlap = false, moved = false, corrupt = false } = {}) {
  if (corrupt) return '<mxfile host="app.diagrams.net" compressed="true"><diagram id="arch" name="Arch">!not-base64-zlib!</diagram></mxfile>\n';
  const tag = userObject ? "UserObject" : "object", px = overlap ? 40 : moved ? 460 : 280, py = overlap ? 40 : moved ? 150 : 40, cx = moved ? 110 : 40, cy = moved ? 90 : 40;
  const pendingNode = dropPending ? "" : `<${tag} id="node-pending" label="[UNIMPLEMENTED] Pending" ssotId="pending-feature" status="unimplemented"><mxCell style="rounded=1;whiteSpace=wrap;html=1;${pendingSolid ? "strokeWidth=2;" : "dashed=1;dashPattern=8 4;"}" vertex="1" parent="lane-1"><mxGeometry x="${px}" y="${py}" width="160" height="60" as="geometry"/></mxCell></${tag}>`;
  const orphanNode = extraNode ? '<object id="node-orphan" label="Orphan" ssotId="orphan-node" status="implemented"><mxCell style="rounded=1;" vertex="1" parent="lane-1"><mxGeometry x="520" y="40" width="140" height="50" as="geometry"/></mxCell></object>' : "";
  const model = [
    '<mxGraphModel dx="1200" dy="800" grid="1"><root><mxCell id="0"/><mxCell id="1" parent="0"/>',
    '<mxCell id="lane-1" value="L1" style="swimlane;" vertex="1" parent="1"><mxGeometry x="20" y="20" width="900" height="320" as="geometry"/></mxCell>',
    `<object id="node-core" label="[IMPLEMENTED] Core" ssotId="core-engine" status="implemented"><mxCell style="rounded=1;whiteSpace=wrap;html=1;${implDashed ? "dashed=1;" : "strokeWidth=2;"}" vertex="1" parent="lane-1"><mxGeometry x="${cx}" y="${cy}" width="160" height="60" as="geometry"/></mxCell></object>`,
    pendingNode, orphanNode, '<mxCell id="helper-v" value="Bus" vertex="1" parent="lane-1"><mxGeometry x="280" y="200" width="80" height="40" as="geometry"/></mxCell>',
    `<mxCell id="edge-1" style="endArrow=classic;" edge="1" parent="1" source="node-core" target="${badEdge ? "missing-vertex" : dropPending ? "helper-v" : "node-pending"}"><mxGeometry relative="1" as="geometry"/></mxCell>`,
    "</root></mxGraphModel>",
  ].join("");
  const payload = compressed ? deflateRawSync(Buffer.from(encodeURIComponent(model), "utf8")).toString("base64") : model;
  return `<mxfile host="app.diagrams.net" compressed="${compressed}" version="24.0.0"><diagram id="arch" name="Arch">${payload}</diagram></mxfile>\n`;
}

test("DOC-01 (A1/A3): monoContract passes clean repo, catches Rung-2 failures, and tiers unregistered modules Rung-3 -> Rung-2 non-waivable; loss: false-verdict", t => {
  const { env, workRoot } = makeEnv(t);
  const baseProd = { "scripts/app.mjs": "export const app = 1;\n", "scripts/lib/core.mjs": "export const core = 1;\n", "scripts/lib/core.test.mjs": "export const t = 1;\n", "docs/spec.md": "# Spec\n", "docs/MONO.md": monoDoc({ specs: [["`docs/spec.md`", "product"]] }) };
  const product = makeRepo(t, env, baseProd, "loop/v1");
  const entry = { id: "mono", doc: "docs/MONO.md", watch: ["scripts/**"], ignore: ["scripts/test/**"], mode: "same-batch", monoContract: { codeGlobs: ["scripts/*.mjs", "scripts/lib/*.mjs"], productDocsDir: "docs", bannedProductDirs: ["design", "decisions"] } };
  const records = makeRepo(t, env, { "README.md": "# rec\n", "records.json": "{}\n", "loop.json": JSON.stringify({ product, records: ".", workDir: workRoot, phase: "v1", branch: "loop/v1", protected: ["main"], ssot: { entries: [entry] } }) });
  const cfg = join(records, "loop.json");
  const check = (sha, strict = false, config = cfg) => runScript("ssot-check.mjs", ["check", "--config", config, "--sha", sha, ...(strict ? ["--strict"] : []), "--json"], env);

  const okRes = check(git(product, env, "rev-parse", "HEAD"), true);
  assert.equal(okRes.status, 0, okRes.stdout + okRes.stderr);
  assert.equal(JSON.parse(okRes.stdout).ok, true);

  for (const [kind, patch] of [
    ["mono-missing-module", { "docs/MONO.md": monoDoc({ modules: ["`scripts/app.mjs`", "`scripts/lib/core.mjs`", "`scripts/lib/ghost.mjs`"], specs: [["`docs/spec.md`", "product"]] }) }],
    ["mono-missing-spec", { "docs/MONO.md": monoDoc({ specs: [["`docs/spec.md`", "product"], ["`docs/missing-spec.md`", "product"]] }) }],
    ["mono-orphan-doc", { "docs/orphan.md": "# Orphan\n" }],
    ["mono-banned-product-dir", { "design/draft.md": "# Draft\n" }],
    ["mono-banned-product-dir", { "decisions/D-0001.md": "# Dec\n" }],
  ]) {
    const p2 = makeRepo(t, env, { ...baseProd, ...patch }, "loop/v1");
    const r2 = makeRepo(t, env, { "README.md": "# rec\n", "records.json": "{}\n", "loop.json": JSON.stringify({ product: p2, records: ".", workDir: workRoot, phase: "v1", branch: "loop/v1", protected: ["main"], ssot: { entries: [entry] } }) });
    const sha2 = git(p2, env, "rev-parse", "HEAD");
    for (const strict of [false, true]) {
      const r = check(sha2, strict, join(r2, "loop.json"));
      assert.equal(r.status, 2, `${kind} strict=${strict}: ${r.stdout}`);
      const parsed = JSON.parse(r.stdout);
      assert.equal(parsed.rung2Ok, false, kind);
      assert.ok(parsed.failures.some(f => f.kind === kind), `${kind} missing from ${JSON.stringify(parsed.failures)}`);
    }
  }

  const unregSha = commitFiles(product, env, { "scripts/lib/new-mod.mjs": "export const x = 1;\n" }, "add unregistered");
  const nonStrict = check(unregSha, false);
  assert.equal(nonStrict.status, 0, nonStrict.stdout + nonStrict.stderr);
  const nonStrictJson = JSON.parse(nonStrict.stdout);
  assert.deepEqual([nonStrictJson.ok, nonStrictJson.rung2Ok, nonStrictJson.rung3Ok], [true, true, false]);
  assert.match(JSON.stringify(nonStrictJson.drift), /scripts\/lib\/new-mod\.mjs|mono-unregistered-module/);

  const strictUnreg = check(unregSha, true);
  assert.equal(strictUnreg.status, 2, strictUnreg.stdout);
  assert.equal(JSON.parse(strictUnreg.stdout).ok, false);
  assert.equal(runScript("ssot-check.mjs", ["attest", "--config", cfg, "--id", "mono", "--sha", unregSha, "--disposition", "no-contract-change", "--by", "actor", "--reason", "internal"], env).status, 2);
});

test("DOC-02 (A2): drawio-check accepts clean/moved and deflated <UserObject> diagrams with warning, and rejects parity breaks; loss: false-verdict", t => {
  const { env, workRoot } = makeEnv(t);
  const product = makeRepo(t, env, { "scripts/app.mjs": "export const app = 1;\n", "docs/MONO.md": monoDoc({ modules: ["`scripts/app.mjs`"] }), "docs/architecture.drawio": drawioXml() }, "loop/v1");
  const records = makeRepo(t, env, { "README.md": "# rec\n", "records.json": "{}\n", "loop.json": JSON.stringify({ product, records: ".", workDir: workRoot, phase: "v1", branch: "loop/v1", protected: ["main"], ssot: { entries: [{ id: "mono", doc: "docs/MONO.md", diagram: "docs/architecture.drawio", watch: ["scripts/**"], mode: "same-batch" }] } }) });
  const runCheck = (sha, strict = false) => runScript("ssot-check.mjs", ["check", "--config", join(records, "loop.json"), "--sha", sha, ...(strict ? ["--strict"] : []), "--json"], env);

  assert.equal(runCheck(git(product, env, "rev-parse", "HEAD"), true).status, 0);
  assert.equal(runCheck(commitFiles(product, env, { "docs/architecture.drawio": drawioXml({ moved: true }) }, "move"), true).status, 0);

  const compSha = commitFiles(product, env, { "docs/architecture.drawio": drawioXml({ compressed: true, userObject: true }) }, "save compressed");
  for (const strict of [false, true]) {
    const compRes = runCheck(compSha, strict);
    assert.equal(compRes.status, 0, compRes.stdout + compRes.stderr);
    assert.match(compRes.stdout + compRes.stderr, /drawio-compressed-diagram/);
  }

  for (const [kindRe, opts] of [
    [/drawio-(?:ssot-id-parity|missing-node|orphan-node)/, { dropPending: true }],
    [/drawio-(?:ssot-id-parity|missing-node|orphan-node)/, { extraNode: true }],
    [/^drawio-status-style-parity$/, { implDashed: true }],
    [/^drawio-status-style-parity$/, { pendingSolid: true }],
    [/^drawio-edge-integrity$/, { badEdge: true }],
    [/^drawio-geometry-sanity$/, { overlap: true }],
    [/^drawio-xml-wellformed$/, { corrupt: true }],
  ]) {
    const res = runCheck(commitFiles(product, env, { "docs/architecture.drawio": drawioXml(opts) }, "bad"), false);
    assert.equal(res.status, 2, `${JSON.stringify(opts)}: ${res.stdout}`);
    assert.ok(JSON.parse(res.stdout).failures.some(f => kindRe.test(f.kind)), `expected ${kindRe} in ${res.stdout}`);
  }
});

test("DOC-03 (A4/P-0024): bare evidence/ immunity, archive-design tombstones verified offline, and compact INDEX.md <= 8 KB; loss: data/false-verdict", t => {
  const { env, workRoot } = makeEnv(t);
  const product = makeRepo(t, env, { "scripts/app.mjs": "export const app = 1;\n", "docs/MONO.md": monoDoc({ modules: ["`scripts/app.mjs`"], specs: [["`design/active-spec.md`", "records"]], withPending: false }) });
  const sha = git(product, env, "rev-parse", "HEAD");
  const files = {
    "README.md": "# rec\n", "records.json": "{}\n",
    "purpose/P-0001.md": "# P-0001 Hygiene\n\nstatus: active\nStore logs under `evidence/`, `evidence/<NNNN>/`, and `evidence/0001/actor-1*`.\n",
    "decisions/D-0001.md": "# D-0001 Keep proof\n\nby: owner\nstatus: active\nKeep evidence/0001/actor-1/kept.txt.\n",
    "blueprint/F-0001.md": "# F-0001 Core\n\nid: F-0001\nphase: v1\nrequirements: P-0001\n",
    "design/active-spec.md": "# Active Spec\n", "design/old-round.md": "# Old Round Draft\n",
    "evidence/0001/actor-1/old.txt": "expired\n", "evidence/0001/actor-1/kept.txt": "kept\n",
    "rounds/0001-actor.md": "# R-0001-actor\n", "rounds/0155-actor.md": "# R-0155-actor\n",
  };
  for (let r = 2; r <= 150; r++) {
    const rr = String(r).padStart(4, "0");
    files[`rounds/${rr}-actor.md`] = `# R-${rr}-actor\n`;
    files[`evidence/${rr}/actor-1/a.txt`] = `ev-${rr}-a\n`;
  }
  const h = (round, fs) => {
    const rr = String(round).padStart(4, "0");
    return { id: `R-${rr}-actor`, time: "2026-11-20T00:00:00Z", phase: "v1", round, step: "actor", role: "actor", attempt: 1, view: sha, agent: { runner: "codex" }, product: { base: sha, commit: sha }, audit: { violations: 0 }, record: `rounds/${rr}-actor.md`, files: [`rounds/${rr}-actor.md`, ...fs] };
  };
  files["metrics/handoffs.jsonl"] = [h(1, ["design/old-round.md", "evidence/0001/actor-1/old.txt"]), h(155, ["design/active-spec.md"])].map(x => JSON.stringify(x)).join("\n") + "\n";
  files["loop.json"] = JSON.stringify({ product, records: ".", workDir: workRoot, phase: "v1", branch: "main", protected: ["main"], briefs: {}, agents: {}, ssot: { entries: [{ id: "mono", doc: "docs/MONO.md", watch: ["scripts/**"], mode: "same-batch", monoContract: { codeGlobs: ["scripts/*.mjs"] } }] } });
  const records = makeRepo(t, env, files);

  assert.equal(runScript("records-check.mjs", ["--repo", records, "--write"], env).status, 0);
  const indexText = readFileSync(join(records, "INDEX.md"), "utf8");
  assert.ok(Buffer.byteLength(indexText, "utf8") <= 8192, `INDEX.md exceeded 8 KB: ${Buffer.byteLength(indexText, "utf8")} bytes`);
  assert.ok(indexText.includes("P-0001") && indexText.includes("D-0001") && indexText.includes("F-0001") && indexText.includes("0155-actor"));
  assert.equal(indexText.includes("evidence/0020/"), false);
  commitFiles(records, env, {}, "write compact index");

  const pruned = runScript("self-loop.mjs", ["prune", "--config", join(records, "loop.json"), "--apply", "--json"], env);
  assert.equal(pruned.status, 0, pruned.stderr);
  assert.ok((JSON.parse(pruned.stdout).recordsResult?.prunedFiles?.length ?? 0) > 0, pruned.stdout);
  assert.deepEqual([existsSync(join(records, "evidence/0001/actor-1/old.txt")), existsSync(join(records, "evidence/0001/actor-1/kept.txt")), existsSync(join(records, "design/old-round.md")), existsSync(join(records, "design/active-spec.md"))], [false, true, false, true]);
  const tomb = readFileSync(join(records, "prune/PR-0001.md"), "utf8");
  assert.match(tomb, /archive-design/);
  assert.match(tomb, /design\/old-round\.md/);

  const offlineCheck = runScript("records-check.mjs", ["--repo", records, "--json"], env);
  assert.equal(offlineCheck.status, 0, offlineCheck.stdout + offlineCheck.stderr);
  assert.deepEqual(JSON.parse(offlineCheck.stdout).failures, []);
});

test("DOC-04 (A5): cadence.docAlign overdue blocks unrelated actor call.mjs while admitting docs/MONO.md & docs/architecture.drawio packages; loss: stuck/false-verdict", t => {
  const { env, workRoot } = makeEnv(t);
  const product = makeRepo(t, env, { "scripts/app.mjs": "export const app = 1;\n", "docs/MONO.md": monoDoc({ modules: ["`scripts/app.mjs`"] }), "docs/architecture.drawio": drawioXml() }, "loop/v1");
  const sha = git(product, env, "rev-parse", "loop/v1");
  const pkgTxt = (id, role, handoff, files, reviews) => [`## ${id}`, `role: ${role}`, `handoff: ${handoff}`, "authority: D-0090", "goal: Do", `files: ${files}`, "interface: fixed", "acceptance: pass", "needs:", ...(reviews ? [`reviews: ${reviews}`] : []), ""].join("\n");
  const recFiles = {
    "README.md": "# rec\n", "records.json": JSON.stringify({ extraKinds: [{ kind: "Plan", path: "plans/PL-NNNN.md", changes: "immutable", citedAs: "PL-NNNN" }] }) + "\n",
    "decisions/D-0090.md": "# D-0090 Auth\n\nid: D-0090\nby: owner\nstatus: active\n", "purpose/P-0001.md": "# P-0001 Purpose\n\nstatus: active\n",
    "blueprint/F-0003.md": "# F-0003 Feature\n\nid: F-0003\nphase: v1\nrequirements: P-0001\n",
    "metrics/blueprint.jsonl": JSON.stringify({ feature: "F-0003", status: "building", time: "2026-11-21T00:00:00Z", by: "lead", note: "start", evidence: {} }) + "\n",
    "engines/shared.md": "# s\n", "engines/actor.md": "# a\n", "engines/critic.md": "# c\n", "engines/judge.md": "# j\n", "engines/reviewer.md": "# r\n",
    "rounds/0001-reviewer-frame.md": "# R-0001-reviewer-frame\n",
  };
  const handoffs = [{ id: "R-0001-reviewer-frame", round: 1, phase: "v1", role: "reviewer", step: "reviewer-frame", time: "2026-11-21T00:00:00Z", view: "a".repeat(40), attempt: 1, record: "rounds/0001-reviewer-frame.md", files: ["rounds/0001-reviewer-frame.md"], product: { base: sha, commit: sha }, agent: { runner: "claude" }, audit: { violations: 0 } }];
  for (let i = 1; i <= 8; i++) {
    const pid = `PL-${String(i).padStart(4, "0")}`, rr = String(i + 1).padStart(4, "0");
    recFiles[`plans/${pid}.md`] = [`# ${pid} Work ${i}`, `scope: feat-${i}`, "phase: v1", "", pkgTxt("pkg-actor", "actor", `R-${rr}-actor`, "scripts/app.mjs"), pkgTxt("pkg-critic", "critic", `R-${rr}-critic`, "", "pkg-actor")].join("\n");
    for (const role of ["actor", "critic"]) {
      const rec = `rounds/${rr}-${role}.md`, hid = `R-${rr}-${role}`;
      recFiles[rec] = `# ${hid}\n`;
      handoffs.push({
        id: hid, round: i + 1, phase: "v1", role, step: role,
        time: `2026-11-22T00:${String(i).padStart(2, "0")}:00Z`, view: "a".repeat(40), attempt: 1,
        record: rec, files: [rec], product: { base: sha, commit: sha },
        agent: { runner: "paseo", provider: "codex" }, audit: { violations: 0 },
        dispatch: { plan: pid, package: `pkg-${role}`, files: role === "actor" ? ["scripts/app.mjs"] : [] },
      });
    }
  }
  recFiles["plans/PL-0009.md"] = ["# PL-0009 Gate", "scope: doc-align-gate", "phase: v1", "", pkgTxt("pkg-unrelated", "actor", "R-0010-actor-code", "scripts/app.mjs"), pkgTxt("pkg-unrelated-cr", "critic", "R-0010-critic-code", "", "pkg-unrelated"), pkgTxt("pkg-doc-align", "actor", "R-0010-actor-docs", "docs/MONO.md, docs/architecture.drawio"), pkgTxt("pkg-doc-align-cr", "critic", "R-0010-critic-docs", "", "pkg-doc-align")].join("\n");
  recFiles["metrics/handoffs.jsonl"] = handoffs.map(h => JSON.stringify(h)).join("\n") + "\n";
  recFiles["loop.json"] = JSON.stringify({
    product, records: ".", workDir: workRoot, phase: "v1", branch: "loop/v1", protected: ["main"], owns: { critic: ["acceptance"], actor: ["scripts", "docs"] },
    cadence: { adversarial: 20, deliveries: 20, outerGrace: 5, docAlign: 6, docAlignGrace: 2 },
    ssot: { entries: [{ id: "mono", doc: "docs/MONO.md", diagram: "docs/architecture.drawio", watch: ["scripts/**"], mode: "same-batch", monoContract: { codeGlobs: ["scripts/*.mjs"] } }] },
    briefs: { shared: "engines/shared.md", reviewer: "engines/reviewer.md", critic: "engines/critic.md", actor: "engines/actor.md", judge: "engines/judge.md" },
    agents: { reviewer: { runner: "claude" }, critic: { runner: "paseo", provider: "codex", model: "gpt-5.4" }, actor: { runner: "paseo", provider: "codex", model: "gpt-5.4" }, judge: { runner: "paseo", provider: "claude", model: "claude-sonnet-4-6" } },
  });
  const records = makeRepo(t, env, recFiles);
  assert.equal(runScript("records-check.mjs", ["--repo", records, "--write"], env).status, 0);
  commitFiles(records, env, {}, "write index");

  const cfg = join(records, "loop.json"), taskFile = join(makeTmp(t, "doc-task-"), "task.md");
  writeFileSync(taskFile, "features: F-0003\nRun step.\n");

  const blocked = runScript("call.mjs", [cfg, "actor", "--round", "10", "--step", "actor-code", "--plan", "PL-0009", "--package", "pkg-unrelated", "--task", taskFile, "--prepare"], env);
  assert.equal(blocked.status, 7, blocked.stdout + blocked.stderr);
  assert.doesNotMatch(blocked.stdout + blocked.stderr, /cadence takes only/i);
  assert.match(blocked.stdout + blocked.stderr, /doc-?align|MONO\.md/i);

  const admitted = runScript("call.mjs", [cfg, "actor", "--round", "10", "--step", "actor-docs", "--plan", "PL-0009", "--package", "pkg-doc-align", "--task", taskFile, "--prepare"], env);
  assert.equal(admitted.status, 0, admitted.stdout + admitted.stderr);
});

test("DOC-05 (P-0024): lead-guard blocks gh run watch while allowing gh run view --json, and start/next bound pending-comment output; loss: stuck/disclosure", t => {
  const { env, store, workRoot } = makeEnv(t);
  const sqlFiles = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`src/q${String(i).padStart(2, "0")}.sql`, "/* a /* b */ SELECT 1;\n"]));
  const product = makeRepo(t, env, { "src/a.mjs": "export const a = 1;\n", ...sqlFiles }, "loop/v1");
  const wsRoot = makeTmp(t, "doc-lg-ws-");
  const claudeGuard = command => JSON.parse(runScript("lead-guard.mjs", ["--product", product, "--workspaces", wsRoot], env, { input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }) }).stdout || "{}");
  const agGuard = command => JSON.parse(runScript("lead-guard.mjs", ["--product", product, "--workspaces", wsRoot, "--format", "antigravity"], env, { input: JSON.stringify({ hookEventName: "PreToolUse", conversationId: "lead-1", cwd: product, toolCall: { name: "run_command", argumentsJson: JSON.stringify({ CommandLine: command }) } }) }).stdout || "{}");

  for (const cmd of ["gh run watch 12345", "gh workflow run ci.yml --watch"]) {
    assert.equal(claudeGuard(cmd).hookSpecificOutput?.permissionDecision, "deny", cmd);
    assert.equal(agGuard(cmd).decision, "deny", cmd);
  }
  assert.equal(claudeGuard("gh run view 12345 --json status,conclusion,jobs").hookSpecificOutput, undefined);
  assert.equal(agGuard("gh run view 12345 --json status,conclusion,jobs").decision, undefined);

  const records = makeRepo(t, env, {
    "README.md": "# rec\n", "records.json": "{}\n", "purpose/P-0001.md": "# P-0001\n\nstatus: active\n",
    "blueprint/F-0001.md": "# F-0001 Build\n\nid: F-0001\nphase: v1\nrequirements: P-0001\n",
    "metrics/blueprint.jsonl": JSON.stringify({ feature: "F-0001", status: "building", time: "2026-11-29T11:00:00Z", by: "lead", note: "go", evidence: {} }) + "\n",
    "loop.json": JSON.stringify({ product, records: ".", workDir: workRoot, phase: "v1", branch: "loop/v1", protected: ["main"], briefs: {}, agents: { critic: { runner: "codex" }, actor: { runner: "claude" }, judge: { runner: "codex" }, reviewer: { runner: "claude" } } }),
  });
  commitFiles(store, env, { "products.json": JSON.stringify({ products: [{ name: "demo", records }], roots: [], maxLoadRatio: 1e9, minAvailableMemoryGB: 0 }) + "\n" }, "reg");

  const normBytes = s => Buffer.byteLength(s.replace(/\/[^\s"'`:,)]+/g, "<p>"), "utf8");
  for (const [script, args, opts] of [
    ["loop.mjs", ["next", "--config", join(records, "loop.json")], {}],
    ["self-loop.mjs", ["start", "--now", "2026-11-29T12:00:00Z"], { cwd: product }],
  ]) {
    const res = runScript(script, args, env, opts);
    assert.equal(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stdout, /"contract"\s*:\s*"comment-admission-v2"/);
    assert.doesNotMatch(res.stdout, /"status"\s*:\s*"pending"/);
    assert.match(res.stdout, /Prose comments/i);
    assert.ok(normBytes(res.stdout) <= 4096, `${script} normalized too large: ${normBytes(res.stdout)}`);

    const fullRes = runScript(script, [...args, "--full"], env, opts);
    assert.equal(fullRes.status, 0, fullRes.stderr);
    assert.ok(Buffer.byteLength(res.stdout, "utf8") < Buffer.byteLength(fullRes.stdout, "utf8") - 2000, `${script} did not shrink vs --full`);
    assert.match(fullRes.stdout, /"contract"\s*:\s*"comment-admission-v2"/);
    assert.match(fullRes.stdout, /"status"\s*:\s*"pending"/);
  }
});

test("DOC-06 (A1/A2/A3/A6): live REPO_ROOT docs/MONO.md + docs/architecture.drawio pass ssot-check --strict with 0 drift/warnings/leaks; loss: false-verdict/disclosure", t => {
  const { env, workRoot } = makeEnv(t);
  const monoText = readFileSync(join(REPO_ROOT, "docs/MONO.md"), "utf8");
  const drawioText = readFileSync(join(REPO_ROOT, "docs/architecture.drawio"), "utf8");
  const debtText = readFileSync(join(REPO_ROOT, "DEBT.md"), "utf8");
  const lineCount = text => text.trimEnd().split(/\r?\n/).length;
  assert.ok(lineCount(monoText) <= 450, `docs/MONO.md has ${lineCount(monoText)} lines (> 450)`);
  assert.ok(lineCount(debtText) <= 45, `DEBT.md has ${lineCount(debtText)} lines (> 45)`);
  assert.match(drawioText, /^<mxfile\b[^>]*compressed="false"/);
  const removed = [
    "docs/architecture.md", "docs/concepts-and-records.md", "docs/getting-started.md",
    "docs/release-and-versioning.md", "design/scoped-release.md",
    "scripts/lib/t3-child.mjs", "scripts/lib/continuation.mjs", "scripts/lib/continuation-store.mjs",
    "scripts/scoped-release.mjs", "scripts/lib/scoped-release.mjs",
    "scripts/lib/lexers-cfamily.mjs", "scripts/lib/lexers-extra.mjs",
    "scripts/test/t3-child.test.mjs", "scripts/test/continuation.test.mjs",
    "scripts/test/scoped-release.test.mjs", "scripts/test/scoped-release-gates.test.mjs",
    "scripts/test/scoped-release-provenance.test.mjs", "scripts/test/scoped-release-transaction.test.mjs",
    "acceptance/continuation.test.mjs", "acceptance/time-budget/continuation.test.mjs",
    "acceptance/scoped-release.test.mjs", "acceptance/scoped-release-prepared-tag.test.mjs",
  ];
  for (const rel of removed) {
    assert.equal(existsSync(join(REPO_ROOT, rel)), false, `${rel} should be deleted`);
  }
  const retained = [
    "docs/forges-and-ci.md", "docs/harnesses.md", "RECORDS.md", "REQUIREMENTS.md",
    "assets/reference-cli-and-gates.md", "scripts/lib/paseo-child.mjs",
  ];
  for (const rel of retained) {
    assert.equal(existsSync(join(REPO_ROOT, rel)), true, `${rel} should be retained`);
  }
  const t3SymRe = new RegExp([
    "t3-child", "t3-prompt", "t3Prompt", "T3CODE_HOME", "T3CODE_THREAD_ID", "T3_AGENT_NOTICE",
    "T3_SCHEDULED_TASK_NOTICE", "T3_DELEGATION_BASES", "mcp__t3[-_]code__", "mcp_t3[-_]code_",
    "t3_thread_", "delegate_task", "create_threads", "t3Antigravity", "<t3_code_instructions>",
    "--parent-entry", "continuationText", "scoped-release",
  ].join("|"));
  const runtimeFiles = [SCRIPTS_DIR, join(SCRIPTS_DIR, "lib")]
    .flatMap(d => readdirSync(d).filter(f => f.endsWith(".mjs")).map(f => join(d, f)));
  for (const file of runtimeFiles) {
    assert.doesNotMatch(readFileSync(file, "utf8"), t3SymRe, `removed T3 symbol in ${file}`);
  }
  const leakRe = new RegExp(["/Use" + "rs/", "/ho" + "me/", "\\bout" + "lit\\b", "\\bou" + "tis\\b", "\\bgpt-" + "6\\b", "\\bgemini-" + "4\\b"].join("|"), "i");
  for (const rel of ["docs/MONO.md", "docs/architecture.drawio", "DEBT.md", "docs/forges-and-ci.md", "docs/harnesses.md"]) {
    assert.doesNotMatch(readFileSync(join(REPO_ROOT, rel), "utf8"), leakRe, `D-0069 leak in ${rel}`);
  }

  const headSha = git(REPO_ROOT, env, "rev-parse", "HEAD");
  const entry = {
    id: "mono", doc: "docs/MONO.md", diagram: "docs/architecture.drawio", watch: ["scripts/**"], ignore: ["scripts/test/**"], mode: "same-batch",
    monoContract: { codeGlobs: ["scripts/*.mjs", "scripts/lib/*.mjs"], productDocsDir: "docs", bannedProductDirs: ["design", "decisions"] },
  };
  const records = makeRepo(t, env, { "README.md": "# rec\n", "records.json": "{}\n", "loop.json": JSON.stringify({ product: REPO_ROOT, records: ".", workDir: workRoot, phase: "v1", branch: "loop/v1", protected: ["main"], ssot: { entries: [entry] } }) });
  const res = runScript("ssot-check.mjs", ["check", "--config", join(records, "loop.json"), "--sha", headSha, "--strict", "--json"], env);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.rung2Ok, true, res.stdout);
  assert.deepEqual(parsed.failures, []);
  assert.deepEqual(parsed.drift.filter(d => d.kind), []);
  assert.deepEqual(parsed.warnings, []);
});

test("DOC-07 (A4/A5): self-loop.mjs doc-align --dry-run/--apply prunes bare evidence, archives unindexed designs, and reconciles only validated done features; loss: data/false-verdict", t => {
  const { env, workRoot } = makeEnv(t);
  const product = makeRepo(t, env, { "scripts/app.mjs": "export const app = 1;\n", "docs/MONO.md": monoDoc({ modules: ["`scripts/app.mjs`"], specs: [["`design/active-spec.md`", "records"]], withPending: false }) }, "loop/v1");
  const sha = git(product, env, "rev-parse", "HEAD");
  const ciOk = JSON.stringify({ repository: product, sha, ci: "success", ok: true, missing: [], conclusions: { "github-actions/verify": "success" } }) + "\n";
  const recFiles = {
    "README.md": "# rec\n", "records.json": "{}\n", "purpose/P-0001.md": "# P-0001 Hygiene\n\nstatus: active\nKeep evidence/ and evidence/<NNNN>/.\n",
    "decisions/D-0001.md": "# D-0001 Auth\n\nid: D-0001\nby: owner\nstatus: active\n",
    "blueprint/F-0001.md": "# F-0001 Critic Done\n\nid: F-0001\nphase: v1\nrequirements: P-0001\n",
    "blueprint/F-0002.md": "# F-0002 Judge Done\n\nid: F-0002\nphase: v1\nrequirements: P-0001\n",
    "blueprint/F-0003.md": "# F-0003 Same Vendor Stay Building\n\nid: F-0003\nphase: v1\nrequirements: P-0001\n",
    "metrics/blueprint.jsonl": ["F-0001", "F-0002", "F-0003"].map(f => JSON.stringify({ feature: f, phase: "v1", status: "building", time: "2026-11-20T00:00:00Z", by: "lead", note: "start", evidence: {} })).join("\n") + "\n",
    "design/active-spec.md": "# Active\n", "design/old-draft.md": "# Old Draft\n", "evidence/0001/actor-1/old.txt": "stale\n", "evidence/0002/ci-green.json": ciOk,
    "rounds/0001-actor.md": "# R-0001-actor\n", "rounds/0002-actor.md": "# R-0002-actor\n",
    "rounds/0002-critic.md": "# R-0002-critic\n\nVERDICT: PASS\nACCEPTANCE: pass\nDISPUTES: -\nOPENED: -\n",
    "rounds/0003-judge.md": "# R-0003-judge\n\nVERDICT: CONVERGED\nACCEPTANCE: pass\n",
    "sealed/judge/0003/judge-1.md": "# R-0003-judge\n\nVERDICT: CONVERGED\nACCEPTANCE: pass\n",
    "rounds/0004-critic-same.md": "# R-0004-critic-same\n\nVERDICT: PASS\nACCEPTANCE: pass\nDISPUTES: -\nOPENED: -\n",
  };
  for (let r = 5; r <= 10; r++) recFiles[`rounds/${String(r).padStart(4, "0")}-actor.md`] = `# R-${r}\n`;
  recFiles["metrics/handoffs.jsonl"] = [
    { id: "R-0001-actor", phase: "v1", round: 1, step: "actor", role: "actor", attempt: 1, time: "2026-11-20T01:00:00Z", view: "a".repeat(40), record: "rounds/0001-actor.md", files: ["rounds/0001-actor.md", "design/old-draft.md", "evidence/0001/actor-1/old.txt"], product: { base: sha, commit: sha }, agent: { runner: "claude", model: "claude-sonnet-4-6" }, audit: { violations: 0 } },
    { id: "R-0002-actor", phase: "v1", round: 2, step: "actor", role: "actor", attempt: 1, time: "2026-11-21T01:00:00Z", view: "a".repeat(40), record: "rounds/0002-actor.md", files: ["rounds/0002-actor.md"], product: { base: sha, commit: sha }, agent: { runner: "claude", model: "claude-sonnet-4-6" }, audit: { violations: 0 } },
    { id: "R-0002-critic", phase: "v1", round: 2, step: "critic", role: "critic", attempt: 1, time: "2026-11-21T02:00:00Z", view: "a".repeat(40), features: ["F-0001"], record: "rounds/0002-critic.md", files: ["rounds/0002-critic.md"], product: { base: sha, commit: sha }, agent: { runner: "codex", model: "gpt-5.4" }, audit: { violations: 0 } },
    { id: "R-0003-judge", phase: "v1", round: 3, step: "judge", role: "judge", attempt: 1, time: "2026-11-22T01:00:00Z", view: "a".repeat(40), features: ["F-0002"], record: "rounds/0003-judge.md", files: ["rounds/0003-judge.md", "sealed/judge/0003/judge-1.md"], product: { base: sha, commit: sha }, agent: { runner: "codex", model: "gpt-5.4" }, audit: { violations: 0 } },
    { id: "R-0004-critic-same", phase: "v1", round: 4, step: "critic-same", role: "critic", attempt: 1, time: "2026-11-23T01:00:00Z", view: "a".repeat(40), features: ["F-0003"], record: "rounds/0004-critic-same.md", files: ["rounds/0004-critic-same.md"], product: { base: sha, commit: sha }, agent: { runner: "claude", model: "claude-sonnet-4-6" }, audit: { violations: 0 } },
  ].map(x => JSON.stringify(x)).join("\n") + "\n";
  recFiles["metrics/trajectory.jsonl"] = [
    { round: 2, phase: "v1", role: "critic", verdict: "PASS", suite: "5/0", commit: sha, ci: "success", ciReceipt: "evidence/0002/ci-green.json" },
    { round: 3, phase: "v1", role: "judge", verdict: "CONVERGED", suite: "5/0", commit: sha, ci: "success", ciReceipt: "evidence/0002/ci-green.json" },
    { round: 4, phase: "v1", role: "critic", verdict: "PASS", suite: "5/0", commit: sha, ci: "success", ciReceipt: "evidence/0002/ci-green.json" },
  ].map(x => JSON.stringify(x)).join("\n") + "\n";
  recFiles["loop.json"] = JSON.stringify({ product, records: ".", workDir: workRoot, phase: "v1", branch: "loop/v1", protected: ["main"], briefs: {}, agents: { critic: { runner: "codex" }, actor: { runner: "claude" }, judge: { runner: "codex" }, reviewer: { runner: "claude" } }, ssot: { entries: [{ id: "mono", doc: "docs/MONO.md", watch: ["scripts/**"], mode: "same-batch", monoContract: { codeGlobs: ["scripts/*.mjs"] } }] } });
  const records = makeRepo(t, env, recFiles);
  assert.equal(runScript("records-check.mjs", ["--repo", records, "--write"], env).status, 0);
  const headBefore = commitFiles(records, env, {}, "write index");
  const cfg = join(records, "loop.json");

  const dry = runScript("self-loop.mjs", ["doc-align", "--config", cfg, "--dry-run", "--json"], env);
  assert.equal(dry.status, 0, dry.stderr);
  const dryJson = JSON.parse(dry.stdout);
  assert.equal(git(records, env, "rev-parse", "HEAD"), headBefore);
  assert.deepEqual(dryJson.blueprint.events.map(e => e.feature).sort(), ["F-0001", "F-0002"]);
  assert.deepEqual(dryJson.recordsResult.archivedDesigns.map(d => d.path), ["design/old-draft.md"]);
  assert.ok(dryJson.recordsResult.prunedFiles.some(p => p.path === "evidence/0001/actor-1/old.txt"));
  assert.equal(dryJson.ssot.ok, true);

  const applied = runScript("self-loop.mjs", ["doc-align", "--config", cfg, "--apply", "--json"], env);
  assert.equal(applied.status, 0, applied.stderr);
  const appJson = JSON.parse(applied.stdout);
  assert.equal(appJson.apply, true);
  assert.deepEqual(appJson.blueprint.events.map(e => e.feature).sort(), ["F-0001", "F-0002"]);
  assert.deepEqual([existsSync(join(records, "evidence/0001/actor-1/old.txt")), existsSync(join(records, "design/old-draft.md")), existsSync(join(records, "design/active-spec.md"))], [false, false, true]);
  assert.match(readFileSync(join(records, "prune/PR-0001.md"), "utf8"), /archive-design/);
  const bpText = readFileSync(join(records, "BLUEPRINT.md"), "utf8");
  assert.match(bpText, /\|\s*F-0001\s*\|[^|]+\|[^|]+\|\s*done\s*\|/);
  assert.match(bpText, /\|\s*F-0002\s*\|[^|]+\|[^|]+\|\s*done\s*\|/);
  assert.match(bpText, /\|\s*F-0003\s*\|[^|]+\|[^|]+\|\s*building\s*\|/);
  const checkAfter = runScript("records-check.mjs", ["--repo", records, "--json"], env);
  assert.equal(checkAfter.status, 0, checkAfter.stdout + checkAfter.stderr);
  assert.deepEqual(JSON.parse(checkAfter.stdout).failures, []);

  const headApplied = git(records, env, "rev-parse", "HEAD");
  const idem = runScript("self-loop.mjs", ["doc-align", "--config", cfg, "--apply", "--json"], env);
  assert.equal(idem.status, 0, idem.stderr);
  assert.equal(git(records, env, "rev-parse", "HEAD"), headApplied);
});
