// F-0019, P-0022, D-0016, D-0069
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  DEFAULT_LIB_CEILING,
  evaluateAntiRotRatchet,
  formatAntiRotFindings,
  normalizeRatchetConfig,
} from "../lib/anti-rot-gate.mjs";
import { collectArchFacts } from "../lib/arch-facts.mjs";
import { nextLines, recordsOf } from "../loop.mjs";
import { git, repo, roomyStore, setup } from "./helpers.mjs";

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
  assert.match(screenOut, /Anti-rot ratchet \(screening; enable antiRotRatchet in loop\.json to block\):.*comment-bloat src\/bloated\.mjs/);
  assert.doesNotMatch(screenOut, /anti-rot ratchet \(\d+\):/);

  const strictCfg = { ...s.cfg, antiRotRatchet: true };
  const blockedOut = nextLines(strictCfg, config, recordsOf(strictCfg), { store });
  assert.match(blockedOut, /Anti-rot ratchet \(blocking; 1 violation\(s\)\):.*comment-bloat src\/bloated\.mjs/);
  assert.match(blockedOut, /anti-rot ratchet \(1\): comment-bloat src\/bloated\.mjs/);

  const cleanSha = putCommit(s.product, { "src/bloated.mjs": "// F-0019, P-0022\nexport const value = 1;\n" }, "clean comment bloat");
  git(s.product, "branch", "-f", "loop/s5", cleanSha);
  const cleanOut = nextLines(strictCfg, config, recordsOf(strictCfg), { store });
  assert.doesNotMatch(cleanOut, /Anti-rot ratchet/);
  assert.doesNotMatch(cleanOut, /anti-rot ratchet \(\d+\):/);
});
