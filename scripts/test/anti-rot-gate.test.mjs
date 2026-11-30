// F-0019, F-0020, P-0022, P-0023, D-0016, D-0069
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  DEFAULT_LIB_CEILING,
  DEFAULT_MAX_DEBT_LINES,
  evaluateAntiRotRatchet,
  formatAntiRotFindings,
  normalizeRatchetConfig,
} from "../lib/anti-rot-gate.mjs";
import { collectArchFacts } from "../lib/arch-facts.mjs";
import { initLoop } from "../lib/init.mjs";
import { nextLines, recordsOf } from "../loop.mjs";
import { git, isolatedEnv, repo, roomyStore, setup } from "./helpers.mjs";

const linesOf = (n, prefix = "export const line") =>
  Array.from({ length: n }, (_, i) => `${prefix}_${i} = ${i};`).join("\n") + "\n";

const bloatedFile = (proseCount = 16) => [
  ...Array.from({ length: proseCount }, (_, i) => `// Narrative explanation paragraph number ${i + 1} describing old behavior.`),
  "export const value = 1;",
].join("\n") + "\n";

const putCommit = (dir, files, msg) => {
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", msg);
  return git(dir, "rev-parse", "HEAD");
};

test("normalizeRatchetConfig handles booleans, nullish values, and object overrides", () => {
  assert.equal(DEFAULT_LIB_CEILING, 500);
  for (const raw of [false, null, undefined]) {
    assert.deepEqual(normalizeRatchetConfig(raw), {
      enabled: false,
      maxLibLines: 500,
      libPrefix: "scripts/lib/",
      waivedLibs: [],
    });
  }
  assert.deepEqual(normalizeRatchetConfig(true), {
    enabled: true,
    maxLibLines: 500,
    libPrefix: "scripts/lib/",
    waivedLibs: [],
  });
  assert.deepEqual(
    normalizeRatchetConfig({ maxLibLines: 420, libPrefix: "src/lib/", waivedLibs: ["./src/lib/waived-mod.mjs"] }),
    { enabled: true, maxLibLines: 420, libPrefix: "src/lib/", waivedLibs: ["src/lib/waived-mod.mjs"] },
  );
  assert.equal(normalizeRatchetConfig({ enabled: false, maxLibLines: 300 }).enabled, false);
});

test("evaluateAntiRotRatchet passes cleanly on a clean repository", () => {
  const r = repo({
    "scripts/lib/util.mjs": "// F-0019, P-0022\nexport const ok = true;\n",
    "scripts/main.mjs": 'import { ok } from "./lib/util.mjs";\nexport const run = () => ok;\n',
    "scripts/test/util.test.mjs": 'import test from "node:test";\ntest("ok", () => {});\n',
  });
  const sha = git(r, "rev-parse", "HEAD");
  const res = evaluateAntiRotRatchet(r, sha, { cache: false });
  assert.equal(res.ok, true);
  assert.equal(res.sha, sha);
  assert.deepEqual(res.violations, []);
  assert.deepEqual(res.counts, { commentBloat: 0, libSoftBreach: 0, hardcodedLiterals: 0, testRot: 0 });
  assert.equal(formatAntiRotFindings(res), "clean");
});

test("evaluateAntiRotRatchet fails closed on pre-existing comment-bloat, hardcoded-literal, and test-rot", () => {
  const r = repo({
    "scripts/lib/bloat.mjs": bloatedFile(16),
    "scripts/lib/net.mjs": 'export const endpoint = "http://localhost:8080/api";\n',
    "scripts/test/sample.test.mjs": 'import test from "node:test";\ntest.skip("disabled", () => {});\n',
  });
  const sha = git(r, "rev-parse", "HEAD");
  const res = evaluateAntiRotRatchet(r, "HEAD", { cache: false });
  assert.equal(res.ok, false);
  assert.equal(res.sha, sha);
  assert.deepEqual(res.counts, { commentBloat: 1, libSoftBreach: 0, hardcodedLiterals: 1, testRot: 1 });
  assert.equal(res.violations[0].kind, "comment-bloat");
  assert.equal(res.violations[0].path, "scripts/lib/bloat.mjs");
  assert.match(res.violations[0].detail, /16 prose lines \(\d+%\)/);
  assert.equal(res.violations.some(v => v.kind === "hardcoded-literal" && v.path === "scripts/lib/net.mjs"), true);
  assert.equal(res.violations.some(v => v.kind === "test-rot" && v.path === "scripts/test/sample.test.mjs"), true);

  const summary = formatAntiRotFindings(res, 2);
  assert.match(summary, /comment-bloat scripts\/lib\/bloat\.mjs/);
  assert.match(summary, /\+1 more$/);

  const facts = collectArchFacts(r, sha, { cache: false });
  const fromFacts = evaluateAntiRotRatchet(r, sha, { facts });
  assert.deepEqual(fromFacts, res);
});

test("evaluateAntiRotRatchet flags scripts/lib/*.mjs >= 500L and honors waivedLibs", () => {
  const r = repo({
    "scripts/lib/edge.mjs": linesOf(499),
    "scripts/lib/huge.mjs": linesOf(505),
    "scripts/cli.mjs": linesOf(520),
  });
  const sha = git(r, "rev-parse", "HEAD");
  const blocked = evaluateAntiRotRatchet(r, sha, { cache: false });
  assert.equal(blocked.ok, false);
  assert.deepEqual(blocked.counts, { commentBloat: 0, libSoftBreach: 1, hardcodedLiterals: 0, testRot: 0 });
  assert.deepEqual(blocked.violations, [
    { kind: "lib-soft-breach", path: "scripts/lib/huge.mjs", detail: "505L >= 500L ceiling" },
  ]);

  const waived = evaluateAntiRotRatchet(r, sha, { cache: false, waivedLibs: ["scripts/lib/huge.mjs"] });
  assert.equal(waived.ok, true);
  assert.deepEqual(waived.violations, []);
});

test("loop.mjs nextLines screens when disabled, blocks convergence when antiRotRatchet: true, and clears once cleaned", async () => {
  const s = await setup();
  const dirtySha = putCommit(s.product, { "src/bloated.mjs": bloatedFile(16) }, "add pre-existing comment bloat");
  git(s.product, "branch", "-f", "loop/s5", dirtySha);
  const config = join(s.dir, "loop.json");
  const store = roomyStore();

  const screenOut = nextLines(s.cfg, config, recordsOf(s.cfg), { store });
  assert.match(screenOut, /Anti-rot ratchet \(screening;.*antiRotRatchet.*loop\.json.*\):.*comment-bloat src\/bloated\.mjs/);
  assert.doesNotMatch(screenOut, /anti-rot ratchet \(\d+\):/);

  const strictCfg = { ...s.cfg, antiRotRatchet: true };
  const blockedOut = nextLines(strictCfg, config, recordsOf(strictCfg), { store });
  assert.match(blockedOut, /Anti-rot ratchet \(blocking; 1 violation\(s\)\):.*comment-bloat src\/bloated\.mjs/);
  assert.match(blockedOut, /anti-rot ratchet \(1\): comment-bloat src\/bloated\.mjs/);

  const cleanSha = putCommit(s.product, { "src/bloated.mjs": "// F-0019, P-0022\nexport const value = 1;\n" }, "clean comment bloat");
  git(s.product, "branch", "-f", "loop/s5", cleanSha);
  const cleanOut = nextLines(strictCfg, config, recordsOf(strictCfg), { store });
  assert.doesNotMatch(cleanOut, /Anti-rot ratchet/);
  assert.equal(cleanOut.includes("anti-rot ratchet ("), false);
});

test("evaluateAntiRotRatchet doc-sprawl is a no-op without docs/MONO.md and enforces design/, decisions/, and DEBT.md <= 45L once docs/MONO.md exists", () => {
  assert.equal(DEFAULT_MAX_DEBT_LINES, 45);
  assert.equal(normalizeRatchetConfig({ maxDebtLines: 30 }).maxDebtLines, 30);
  const debt60 = Array.from({ length: 60 }, (_, i) => `- Debt line ${i + 1}`).join("\n") + "\n";
  const r = repo({
    "scripts/lib/util.mjs": "// F-0020, P-0023\nexport const ok = true;\n",
    "design/legacy.md": "# Legacy\n",
    "decisions/D-0001.md": "# Old decision\n",
    "DEBT.md": debt60,
  });
  const noMonoSha = git(r, "rev-parse", "HEAD");
  const noMono = evaluateAntiRotRatchet(r, noMonoSha, { cache: false });
  assert.equal(noMono.ok, true);
  assert.deepEqual(noMono.violations, []);
  assert.deepEqual(noMono.counts, { commentBloat: 0, libSoftBreach: 0, hardcodedLiterals: 0, testRot: 0 });

  const monoSha = putCommit(r, { "docs/MONO.md": "# Mono SSOT\n" }, "land docs/MONO.md");
  const flagged = evaluateAntiRotRatchet(r, monoSha, { cache: false });
  assert.equal(flagged.ok, false);
  assert.deepEqual(flagged.counts, { commentBloat: 0, libSoftBreach: 0, hardcodedLiterals: 0, testRot: 0, docSprawl: 3 });
  assert.equal(flagged.violations.some(v => v.kind === "doc-sprawl:banned-dir" && v.path === "decisions/D-0001.md"), true);
  assert.equal(flagged.violations.some(v => v.kind === "doc-sprawl:banned-dir" && v.path === "design/legacy.md"), true);
  assert.equal(flagged.violations.some(v => v.kind === "doc-sprawl:debt-bloat" && v.path === "DEBT.md" && v.detail === "60L > 45L ceiling"), true);
  assert.match(formatAntiRotFindings(flagged), /doc-sprawl:banned-dir decisions\/D-0001\.md/);
  assert.match(formatAntiRotFindings(flagged), /doc-sprawl:debt-bloat DEBT\.md/);

  rmSync(join(r, "design"), { recursive: true, force: true });
  rmSync(join(r, "decisions"), { recursive: true, force: true });
  const debt45 = Array.from({ length: 45 }, (_, i) => `- Debt line ${i + 1}`).join("\n") + "\n";
  const cleanSha = putCommit(r, { "DEBT.md": debt45 }, "clean banned dirs and trim DEBT.md to 45L");
  const cleaned = evaluateAntiRotRatchet(r, cleanSha, { cache: false });
  assert.equal(cleaned.ok, true);
  assert.deepEqual(cleaned.violations, []);
  assert.deepEqual(cleaned.counts, { commentBloat: 0, libSoftBreach: 0, hardcodedLiterals: 0, testRot: 0 });

  const tighter = evaluateAntiRotRatchet(r, cleanSha, { cache: false, maxDebtLines: 40 });
  assert.equal(tighter.ok, false);
  assert.deepEqual(tighter.counts, { commentBloat: 0, libSoftBreach: 0, hardcodedLiterals: 0, testRot: 0, docSprawl: 1 });
  assert.deepEqual(tighter.violations, [{ kind: "doc-sprawl:debt-bloat", path: "DEBT.md", detail: "45L > 40L ceiling" }]);
});

test("evaluateAntiRotRatchet volume bounds are opt-in and enforce test-ratio, oversized-tests, and oversized-fixtures when configured", () => {
  assert.equal("volume" in normalizeRatchetConfig(true), false);
  assert.equal("volume" in normalizeRatchetConfig({ maxLibLines: 400 }), false);
  assert.deepEqual(
    normalizeRatchetConfig({ volume: { maxTestToProdRatio: 1.5, maxOversizedTests: 0, maxOversizedFixtures: 0 } }).volume,
    { maxTestToProdRatio: 1.5, maxOversizedTests: 0, maxOversizedFixtures: 0 },
  );

  const r = repo({
    "scripts/lib/app.mjs": linesOf(100),
    "scripts/test/huge.test.mjs": linesOf(510),
    "acceptance/fixtures/huge.json": linesOf(310, '{"k":"v"} //'),
  });
  const sha = git(r, "rev-parse", "HEAD");

  const withoutVolume = evaluateAntiRotRatchet(r, sha, { cache: false });
  assert.equal(withoutVolume.ok, true);
  assert.deepEqual(withoutVolume.violations, []);
  assert.deepEqual(withoutVolume.counts, { commentBloat: 0, libSoftBreach: 0, hardcodedLiterals: 0, testRot: 0 });

  const withVolume = evaluateAntiRotRatchet(r, sha, {
    cache: false,
    volume: { maxTestToProdRatio: 1.8, maxOversizedTests: 0, maxOversizedFixtures: 0 },
  });
  assert.equal(withVolume.ok, false);
  assert.equal(withVolume.counts.volume, 3);
  const kinds = withVolume.violations.map(v => v.kind);
  assert.deepEqual(kinds, ["volume:test-ratio", "volume:oversized-tests", "volume:oversized-fixtures"]);

  const slimSha = putCommit(
    r,
    {
      "scripts/test/huge.test.mjs": linesOf(80),
      "acceptance/fixtures/huge.json": linesOf(40, '{"k":"v"} //'),
    },
    "slim test and fixture",
  );
  const cleaned = evaluateAntiRotRatchet(r, slimSha, {
    cache: false,
    volume: { maxTestToProdRatio: 1.8, maxOversizedTests: 0, maxOversizedFixtures: 0 },
  });
  assert.equal(cleaned.ok, true);
  assert.deepEqual(cleaned.violations, []);
  assert.equal("volume" in cleaned.counts, false);
});

test("F-0021: initLoop emits default antiRotRatchet.volume and evaluateAntiRotRatchet enforces optional volume.maxCliLines", async () => {
  const { readFileSync } = await import("node:fs");
  const prod = repo({ "src/a.mjs": "export const a = 1;\n" });
  const res = initLoop({ cwd: prod, env: isolatedEnv() });
  const raw = JSON.parse(readFileSync(res.config, "utf8"));
  assert.deepEqual(raw.antiRotRatchet, {
    enabled: true,
    volume: { maxTestToProdRatio: 1.8, maxOversizedTests: 0, maxOversizedFixtures: 0 },
  });
  const norm = normalizeRatchetConfig(raw.antiRotRatchet);
  assert.equal(norm.enabled, true);
  assert.deepEqual(norm.volume, { maxTestToProdRatio: 1.8, maxOversizedTests: 0, maxOversizedFixtures: 0 });

  assert.deepEqual(normalizeRatchetConfig({ volume: { maxCliLines: 500 } }).volume, { maxCliLines: 500 });
  const r = repo({
    "scripts/lib/ok.mjs": linesOf(490),
    "scripts/cli.mjs": linesOf(520),
    "scripts/small.mjs": linesOf(500),
  });
  const sha = git(r, "rev-parse", "HEAD");
  assert.equal(evaluateAntiRotRatchet(r, sha, { cache: false }).ok, true);

  const blocked = evaluateAntiRotRatchet(r, sha, { cache: false, volume: { maxCliLines: 500 } });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.counts.volume, 1);
  assert.deepEqual(blocked.violations, [
    { kind: "volume:cli-lines", path: "scripts/cli.mjs", detail: "520L > 500L ceiling" },
  ]);

  const waived = evaluateAntiRotRatchet(r, sha, { cache: false, waivedLibs: ["scripts/cli.mjs"], volume: { maxCliLines: 500 } });
  assert.equal(waived.ok, true);

  const slimSha = putCommit(r, { "scripts/cli.mjs": linesOf(500) }, "trim cli script");
  assert.equal(evaluateAntiRotRatchet(r, slimSha, { cache: false, volume: { maxCliLines: 500 } }).ok, true);
});
