// F-0018, F-0019, P-0019, P-0020, P-0022, D-0016, D-0069
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { evaluateAntiRotRatchet } from "../lib/anti-rot-gate.mjs";

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const SCRIPTS_DIR = join(REPO_ROOT, "scripts");
const TB01_RE = /["']merge-base["']\s*,\s*["']--is-ancestor["']|merge-base\s+--is-ancestor/;
const LEAK_RE = new RegExp(["/Use" + "rs/", "/ho" + "me/", "\\bout" + "lit\\b", "\\bou" + "tis\\b", "\\bgpt-" + "6\\b", "\\bgemini-" + "4\\b"].join("|"), "i");

function productionScripts() {
  const out = [];
  for (const dir of [SCRIPTS_DIR, join(SCRIPTS_DIR, "lib")]) {
    const prefix = dir === SCRIPTS_DIR ? "scripts" : "scripts/lib";
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".mjs")) continue;
      out.push({ rel: `${prefix}/${entry.name}`, full: join(dir, entry.name) });
    }
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

test("TB-01: zero merge-base --is-ancestor calls in scripts/*.mjs and scripts/lib/*.mjs outside scripts/lib/dag.mjs", () => {
  const hits = [];
  for (const { rel, full } of productionScripts()) {
    if (rel === "scripts/lib/dag.mjs") continue;
    const text = readFileSync(full, "utf8");
    if (TB01_RE.test(text)) hits.push(rel);
  }
  assert.deepEqual(hits, [], `TB-01 violation(s) outside scripts/lib/dag.mjs: ${hits.join(", ")}`);
});

test("TB-05: acceptance/index.js barrel shim does not exist", () => {
  assert.equal(existsSync(join(REPO_ROOT, "acceptance", "index.js")), false);
});

test("TB-07 & TB-12: suite-relay.mjs avoids RUNNER_TEMP default and enforces per-file watchdog timeout with process-group cleanup", () => {
  const src = readFileSync(join(SCRIPTS_DIR, "lib", "suite-relay.mjs"), "utf8");
  assert.doesNotMatch(src, /\bRUNNER_TEMP\b/);
  assert.match(src, /\bfileTimeoutMs\b/);
  assert.match(src, /\bSELF_LOOP_RELAY_FILE_TIMEOUT_MS\b/);
  assert.match(src, /detached\s*:/);
  assert.match(src, /process\.kill\(\s*-/);
});

test("EXPERIENCE.md: exists, lists TB-01..TB-13, stays <= 140 lines, and has 0 D-0069 leaks", () => {
  const expPath = join(REPO_ROOT, "EXPERIENCE.md");
  assert.equal(existsSync(expPath), true);
  const body = readFileSync(expPath, "utf8");
  const lines = body.trimEnd().split("\n").length;
  assert.ok(lines <= 140, `EXPERIENCE.md has ${lines} lines (limit 140)`);
  for (let i = 1; i <= 13; i++) {
    const id = `TB-${String(i).padStart(2, "0")}`;
    assert.ok(body.includes(id), `EXPERIENCE.md missing ${id}`);
  }
  assert.doesNotMatch(body, LEAK_RE, "D-0069 private leak in EXPERIENCE.md");
});

test("P-0022/TB-13: whole-repo anti-rot ratchet passes at HEAD (0 commentBloat, 0 lib >= 500L, 0 hardcodedLiterals, 0 testRot)", () => {
  const result = evaluateAntiRotRatchet(REPO_ROOT, "HEAD", { cache: false });
  assert.equal(result.ok, true, `anti-rot ratchet violations: ${JSON.stringify(result.violations)}`);
  assert.deepEqual(result.counts, { commentBloat: 0, libSoftBreach: 0, hardcodedLiterals: 0, testRot: 0 });
  assert.deepEqual(result.violations, []);
});
