// F-0018, F-0019, F-0020, P-0019, P-0020, P-0022, P-0023, P-0024, D-0016, D-0069
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { refusal } from "../lead-guard.mjs";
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

test("EXPERIENCE.md: exists, lists TB-01..TB-15, stays <= 140 lines, and has 0 D-0069 leaks", () => {
  const expPath = join(REPO_ROOT, "EXPERIENCE.md");
  assert.equal(existsSync(expPath), true);
  const body = readFileSync(expPath, "utf8");
  const lines = body.trimEnd().split("\n").length;
  assert.ok(lines <= 140, `EXPERIENCE.md has ${lines} lines (limit 140)`);
  for (let i = 1; i <= 15; i++) {
    const id = `TB-${String(i).padStart(2, "0")}`;
    assert.ok(body.includes(id), `EXPERIENCE.md missing ${id}`);
  }
  assert.doesNotMatch(body, LEAK_RE, "D-0069 private leak in EXPERIENCE.md");
});

test("F-0020/A6: line ceilings and Wave-1 anti-rot-gate isolation hold with 0 D-0069 leaks", () => {
  const antiRotSrc = readFileSync(join(SCRIPTS_DIR, "lib", "anti-rot-gate.mjs"), "utf8");
  const antiRotLines = antiRotSrc.trimEnd().split("\n").length;
  assert.ok(antiRotLines < 175, `anti-rot-gate.mjs has ${antiRotLines} lines (limit < 175)`);
  assert.doesNotMatch(antiRotSrc, /drawio-check\.mjs|mono-contract\.mjs/);

  const glossary = readFileSync(join(REPO_ROOT, "GLOSSARY.md"), "utf8");
  const glossaryLines = glossary.trimEnd().split("\n").length;
  assert.ok(glossaryLines <= 120, `GLOSSARY.md has ${glossaryLines} lines (limit 120)`);
  assert.doesNotMatch(glossary, LEAK_RE, "D-0069 private leak in GLOSSARY.md");

  const skill = readFileSync(join(REPO_ROOT, "SKILL.md"), "utf8");
  const skillLines = skill.trimEnd().split("\n").length;
  assert.ok(skillLines < 175, `SKILL.md has ${skillLines} lines (limit < 175)`);
  assert.doesNotMatch(skill, LEAK_RE, "D-0069 private leak in SKILL.md");
});

test("P-0024/TB-15: lead-guard blocks gh run watch and gh workflow run --watch in Lead sessions while allowing gh run view --json", () => {
  const watchDenied = refusal({ tool_name: "Bash", tool_input: { command: "gh run watch 12345" } }, { env: {} });
  assert.match(watchDenied, /ci-green\.mjs/);
  assert.match(watchDenied, /gh run view <id> --json status,conclusion,jobs/);
  assert.ok(refusal({ tool_name: "Bash", tool_input: { command: "gh workflow run ci.yml --watch" } }, { env: {} }));
  assert.equal(refusal({ tool_name: "Bash", tool_input: { command: "gh run view 12345 --json status,conclusion,jobs" } }, { env: {} }), null);
});

test("P-0022/TB-13: whole-repo anti-rot ratchet passes at HEAD (0 commentBloat, 0 lib >= 500L, 0 hardcodedLiterals, 0 testRot)", () => {
  const result = evaluateAntiRotRatchet(REPO_ROOT, "HEAD", { cache: false });
  assert.equal(result.ok, true, `anti-rot ratchet violations: ${JSON.stringify(result.violations)}`);
  assert.deepEqual(result.counts, { commentBloat: 0, libSoftBreach: 0, hardcodedLiterals: 0, testRot: 0 });
  assert.deepEqual(result.violations, []);
});
