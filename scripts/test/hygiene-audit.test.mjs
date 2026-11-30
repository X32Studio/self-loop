// F-0021, P-0025, L-0002, L-0003, L-0004, D-0016, D-0069
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  auditProductHygiene,
  auditRecordsHygiene,
  formatHygieneAudit,
  HYGIENE_BUDGET_DEFAULTS,
  runHygieneAudit,
} from "../lib/hygiene-audit.mjs";
import { git, repo, setup } from "./helpers.mjs";

const SELF_LOOP = fileURLToPath(new URL("../self-loop.mjs", import.meta.url));
const linesOf = (n, prefix = "export const v") =>
  Array.from({ length: n }, (_, i) => `${prefix}_${i} = ${i};`).join("\n") + "\n";

const runCli = (args, opts = {}) =>
  spawnSync(process.execPath, [SELF_LOOP, ...args], { encoding: "utf8", ...opts });

const putCommit = (dir, files, msg) => {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", msg);
  return git(dir, "rev-parse", "HEAD");
};

test("HYGIENE_BUDGET_DEFAULTS exposes expected thresholds", () => {
  assert.deepEqual(HYGIENE_BUDGET_DEFAULTS, {
    maxTestLines: 500,
    maxFixtureLines: 300,
    maxFixtureBytes: 64 * 1024,
    maxTestToProdRatio: 1.8,
    maxRecordsBytes: 5 * 1024 * 1024,
    maxPruneManifestBytes: 100 * 1024,
    maxIndexBytes: 16 * 1024,
  });
});

test("auditProductHygiene classifies prod, test, fixture, binary, oversized files, L-0003 minified byte bloat, and brittle asserts", () => {
  const brittleLine = ["assert.match(out, /Prose", "comments", "not", "counted:", "pending", "resolution/);"].join(" ");
  const okLine = "assert.match(out, /exit-code-2/);\n";
  const minifiedHuge = `{"blob":"${"x".repeat(70 * 1024)}"}\n`;
  const r = repo({
    "scripts/lib/core.mjs": linesOf(100),
    "cmd/tool.go": linesOf(20, "var g"),
    "scripts/test/core.test.mjs": `${brittleLine}\n${okLine}${linesOf(500)}`,
    "src/unit.spec.ts": linesOf(10),
    "acceptance/fixtures/giant.json": linesOf(310, '{"k": "v"} //'),
    "acceptance/fixtures/minified.json": minifiedHuge,
    "scripts/test/sample.fixture.mjs": linesOf(20),
    "acceptance/output.log": linesOf(15, "log"),
    "README.md": linesOf(12, "# heading"),
    "assets/logo.png": Buffer.from([137, 80, 78, 71, 0, 1, 2, 3]),
  });

  const m = auditProductHygiene(r, "HEAD");
  assert.equal(m.prodFiles, 2);
  assert.equal(m.prodLines, 120);
  assert.equal(m.testFiles, 2);
  assert.equal(m.testLines, 512);
  assert.equal(m.fixtureFiles, 4);
  assert.equal(m.fixtureLines, 346);
  assert.equal(m.totalTextLines, 120 + 512 + 346 + 12);
  assert.equal(m.testToProdRatio, 4.27);
  assert.deepEqual(m.oversizedTests, [{ path: "scripts/test/core.test.mjs", lines: 502 }]);
  assert.equal(m.oversizedFixtures.length, 2);
  assert.equal(m.oversizedFixtures[0].path, "acceptance/fixtures/giant.json");
  assert.equal(m.oversizedFixtures[0].lines, 310);
  assert.ok(m.oversizedFixtures[0].bytes > 0);
  assert.equal(m.oversizedFixtures[1].path, "acceptance/fixtures/minified.json");
  assert.equal(m.oversizedFixtures[1].lines, 1);
  assert.ok(m.oversizedFixtures[1].bytes >= 64 * 1024);
  assert.equal(Array.isArray(m.brittleProseAsserts), true);
  assert.equal(m.brittleProseCount, 1);
  assert.equal(m.brittleProseAsserts.length, 1);
  assert.equal(m.brittleProseAsserts[0].path, "scripts/test/core.test.mjs");
  assert.equal(m.brittleProseAsserts[0].line, 1);
  assert.ok(m.topBloatedFiles.length <= 10);
  assert.equal(m.topBloatedFiles[0].path, "scripts/test/core.test.mjs");
});

test("auditProductHygiene reads historical sha cleanly without working-tree drift", () => {
  const r = repo({
    "scripts/lib/app.mjs": linesOf(60),
    "scripts/test/app.test.mjs": linesOf(40),
  });
  const firstSha = git(r, "rev-parse", "HEAD");
  putCommit(r, { "scripts/test/app.test.mjs": linesOf(520) }, "bloat test");
  writeFileSync(join(r, "scripts/test/app.test.mjs"), linesOf(10));

  const past = auditProductHygiene(r, firstSha);
  assert.equal(past.sha, firstSha);
  assert.equal(past.oversizedTests.length, 0);
  assert.equal(past.testLines, 40);

  const head = auditProductHygiene(r, "HEAD");
  assert.equal(head.oversizedTests.length, 1);
  assert.equal(head.testLines, 520);
});

test("auditRecordsHygiene measures live, evidence, sealed, design, prune manifests, INDEX.md, and rounds", () => {
  const rec = repo({
    "INDEX.md": "x".repeat(2048),
    "evidence/0001/run.json": "a".repeat(1000),
    "sealed/judge/0001/step/out/log.tap": "b".repeat(1500),
    "design/arch.md": "c".repeat(500),
    "prune/PR-0001.md": "d".repeat(400),
    "prune/PR-0002.md": "e".repeat(900),
    "rounds/0001-actor.md": "f".repeat(300),
  });

  const m = auditRecordsHygiene(rec);
  assert.equal(m.liveFiles, 7);
  assert.equal(m.liveBytes, 2048 + 1000 + 1500 + 500 + 400 + 900 + 300);
  assert.equal(m.evidenceFiles, 1);
  assert.equal(m.evidenceBytes, 1000);
  assert.equal(m.sealedFiles, 1);
  assert.equal(m.sealedBytes, 1500);
  assert.equal(m.designFiles, 1);
  assert.equal(m.designBytes, 500);
  assert.equal(m.pruneManifestBytes, 1300);
  assert.equal(m.maxPruneManifestBytes, 900);
  assert.equal(m.indexBytes, 2048);
  assert.equal(m.roundsFiles, 1);

  const unborn = mkdtempSync(join(tmpdir(), "sl-unborn-"));
  git(unborn, "init", "-q");
  assert.equal(auditRecordsHygiene(unborn).liveFiles, 0);
});

test("runHygieneAudit emits all 7 finding kinds when breached and formatHygieneAudit stays <= 35 lines", () => {
  const brittle = ["assert.match(res.stdout, /the", "entire", "human", "sentence", "here/);"].join(" ");
  const files = { "scripts/lib/app.mjs": linesOf(50) };
  for (let i = 0; i < 15; i++) {
    files[`scripts/test/huge-${i}.test.mjs`] = `${i === 0 ? `${brittle}\n` : ""}${linesOf(505)}`;
  }
  files["acceptance/fixtures/big.txt"] = linesOf(305, "row");
  const prod = repo(files);
  const rec = repo({
    "INDEX.md": "i".repeat(20 * 1024),
    "prune/PR-0001.md": "p".repeat(110 * 1024),
    "evidence/0001/big.log": "e".repeat(6 * 1024 * 1024),
  });

  const report = runHygieneAudit({ productRepo: prod, recordsRepo: rec });
  assert.equal(report.healthy, false);
  const kinds = new Set(report.findings.map(f => f.kind));
  for (const expected of [
    "oversized-test",
    "oversized-fixture",
    "test-ratio-breach",
    "brittle-prose-assert",
    "records-live-bytes",
    "prune-manifest-bloat",
    "index-bloat",
  ]) {
    assert.equal(kinds.has(expected), true, `missing finding kind ${expected}`);
  }

  const formatted = formatHygieneAudit(report);
  const lineCount = formatted.split("\n").length;
  assert.ok(lineCount <= 35, `formatHygieneAudit produced ${lineCount} lines (limit 35)`);
});

test("self-loop.mjs hygiene audit CLI handles --repo, --records, --config, --sha, --strict, --json, and usage errors", async () => {
  const cleanProd = repo({
    "scripts/lib/ok.mjs": linesOf(80),
    "scripts/test/ok.test.mjs": linesOf(40),
  });
  const cleanRec = repo({
    "INDEX.md": "# Index\n",
    "rounds/0001-actor.md": "# R1\n",
  });

  const okStrict = runCli(["hygiene", "audit", "--repo", cleanProd, "--records", cleanRec, "--strict", "--json"]);
  assert.equal(okStrict.status, 0);
  const okData = JSON.parse(okStrict.stdout);
  assert.equal(okData.healthy, true);
  assert.equal(okData.product.prodLines, 80);
  assert.equal(okData.records.liveFiles, 2);

  const firstSha = git(cleanProd, "rev-parse", "HEAD");
  const dirtySha = putCommit(cleanProd, { "scripts/test/big.test.mjs": linesOf(510) }, "add oversized test");
  const nonStrict = runCli(["hygiene", "audit", "--repo", cleanProd, "--json"]);
  assert.equal(nonStrict.status, 0);
  const nonStrictData = JSON.parse(nonStrict.stdout);
  assert.equal(nonStrictData.healthy, false);
  assert.equal(nonStrictData.sha, dirtySha);

  const histStrict = runCli(["hygiene", "audit", "--repo", cleanProd, "--sha", firstSha, "--strict", "--json"]);
  assert.equal(histStrict.status, 0);
  assert.equal(JSON.parse(histStrict.stdout).healthy, true);

  const strictFail = runCli(["hygiene", "audit", "--repo", cleanProd, "--strict"]);
  assert.equal(strictFail.status, 2);
  assert.ok(strictFail.stdout.trim().split("\n").length <= 35);

  const recordsOnly = runCli(["hygiene", "audit", "--records", cleanRec, "--strict", "--json"], { cwd: cleanProd });
  assert.equal(recordsOnly.status, 0);
  const recordsOnlyData = JSON.parse(recordsOnly.stdout);
  assert.equal(recordsOnlyData.product, null);
  assert.equal(recordsOnlyData.records.liveFiles, 2);
  assert.equal(recordsOnlyData.healthy, true);

  const s = await setup();
  const cfgPath = join(s.dir, "loop.json");
  writeFileSync(cfgPath, JSON.stringify(s.cfg, null, 2));
  const byConfig = runCli(["hygiene", "audit", "--config", cfgPath, "--json"]);
  assert.equal(byConfig.status, 0);
  const byConfigData = JSON.parse(byConfig.stdout);
  assert.ok(byConfigData.product !== null);
  assert.ok(byConfigData.records !== null);

  const badSub = runCli(["hygiene", "unknown"]);
  assert.equal(badSub.status, 64);

  const conflict = runCli(["hygiene", "audit", "--config", cfgPath, "--repo", cleanProd]);
  assert.equal(conflict.status, 64);

  const plainRec = mkdtempSync(join(tmpdir(), "sl-plain-rec-"));
  mkdirSync(join(plainRec, "rounds"), { recursive: true });
  mkdirSync(join(plainRec, "design"), { recursive: true });
  mkdirSync(join(plainRec, "node_modules/pkg"), { recursive: true });
  writeFileSync(join(plainRec, "INDEX.md"), "# Index\n");
  writeFileSync(join(plainRec, "rounds/0001-actor.md"), "# R1\n");
  writeFileSync(join(plainRec, "design/core.md"), "# Core\n");
  writeFileSync(join(plainRec, "node_modules/pkg/ignored.js"), "x".repeat(20_000));
  const plainMetrics = auditRecordsHygiene(plainRec);
  assert.equal(plainMetrics.liveFiles, 3);
  assert.equal(plainMetrics.roundsFiles, 1);
  assert.equal(plainMetrics.designFiles, 1);
  assert.equal(plainMetrics.indexBytes, 8);
  const plainCli = runCli(["hygiene", "audit", "--repo", cleanProd, "--records", plainRec, "--sha", firstSha, "--strict", "--json"]);
  assert.equal(plainCli.status, 0, plainCli.stderr);
  const plainData = JSON.parse(plainCli.stdout);
  assert.equal(plainData.healthy, true);
  assert.equal(plainData.records.liveFiles, 3);

  const missingRec = runCli(["hygiene", "audit", "--records", join(plainRec, "nope")]);
  assert.equal(missingRec.status, 64);
});

test("F-0021: expanded scanBrittleProseAsserts catches doesNotMatch/new RegExp/assert.ok(.includes) without false positives and tracks duplicatedHarnessFiles telemetry", () => {
  const mk = parts => parts.join(" ");
  const fnTok = ["func", "tion"].join("");
  const badTest = [
    'import assert from "node:assert/strict";',
    `${fnTok} makeRepo() { return {}; }`,
    mk(["assert.doesNotMatch(out, /no", "judge", "ruling", "on", "head/);"]),
    mk(["assert.match(out, new", 'RegExp("ruling', "not", "in", "the", 'trajectory"));']),
    mk(['assert.ok(out.includes("pair', "three", "has", "two", 'runs"));']),
    'assert.ok(out.includes("scripts/lib/records-prune.mjs"));',
    'assert.ok(cmd.includes("git rev-parse --verify HEAD"));',
    "assert.doesNotMatch(out, /exit-code-2/);",
  ].join("\n") + "\n";
  const cleanTest = [
    'import assert from "node:assert/strict";',
    'import { repo } from "./helpers.mjs";',
    'assert.equal(typeof repo, "function");',
  ].join("\n") + "\n";
  const helperFile = `export ${fnTok} makeRepo() { return {}; }\nexport ${fnTok} git() { return ''; }\n`;
  const r = repo({
    "scripts/lib/core.mjs": linesOf(60),
    "scripts/test/helpers.mjs": helperFile,
    "scripts/test/bad.test.mjs": badTest,
    "scripts/test/clean.test.mjs": cleanTest,
  });

  const m = auditProductHygiene(r, "HEAD");
  assert.equal(m.brittleProseCount, 3);
  assert.equal(m.brittleProseAsserts.length, 3);
  assert.deepEqual(m.brittleProseAsserts.map(x => x.line), [3, 4, 5]);
  assert.equal(m.duplicatedHarnessFiles, 1);

  const dupOnly = repo({
    "scripts/lib/core.mjs": linesOf(60),
    "scripts/test/helpers.mjs": helperFile,
    "scripts/test/dup.test.mjs": `${fnTok} cleanEnv() { return {}; }\nexport const ok = cleanEnv();\n`,
  });
  const rep = runHygieneAudit({ productRepo: dupOnly });
  assert.equal(rep.healthy, true);
  assert.equal(rep.product.duplicatedHarnessFiles, 1);
  assert.match(formatHygieneAudit(rep), /dupHarness 1/);
});
