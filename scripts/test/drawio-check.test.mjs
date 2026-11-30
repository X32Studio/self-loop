// F-0020, P-0023, D-0016, R-0060-judge-frame-doc-system
import assert from "node:assert/strict";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import { extractMonoSubsystems, parseDrawioXml, verifyDrawioParity } from "../lib/drawio-check.mjs";

const SAMPLE_MONO = [
  "# Mono SSOT",
  "",
  "## 1. Implemented Architecture ([IMPLEMENTED])",
  "",
  "| Subsystem ID | Layer | Status | Code Modules | Verification & Gate (Rung) | Governing Records | Deep-Dive Spec |",
  "|---|---|---|---|---|---|---|",
  "| `core-driver` | `L3` | IMPLEMENTED | `scripts/core.mjs`, `scripts/lib/*.mjs` | Rung 2 | F-0001 | - |",
  "| `ssot-drawio` | `L4` | IMPLEMENTED | `scripts/ssot-check.mjs` | Rung 2 | F-0020 | `docs/harnesses.md` |",
  "",
  "## 2. Unimplemented, Partial & Planned Designs ([UNIMPLEMENTED] / [PARTIAL])",
  "",
  "| Subsystem ID | Layer | Status | Unimplemented Scope / Open Debt | Governing Records | Target Resolution |",
  "|---|---|---|---|---|---|",
  "| `future-runner` | `L1` | UNIMPLEMENTED | Standalone runner | F-0009 | Next wave |",
  "| `partial-ci` | `L4` | PARTIAL | Batch builds | F-0013, F-0014 | Wave 2 |",
  "",
  "## 3. Retained Deep-Dive Specifications (Exhaustive Allowlist)",
  "",
  "| Document Path | Repo | Governed Subsystem IDs | Why Retained |",
  "|---|---|---|---|",
  "| `docs/harnesses.md` | `product` | `core-driver` | Protocol spec |",
  "| [RECORDS.md](RECORDS.md) | `product` | `ssot-drawio` | Ledger schema |",
  "",
  "```markdown",
  "## 1. Implemented ([IMPLEMENTED])",
  "| Subsystem ID | Layer | Status | Code Modules |",
  "|---|---|---|---|",
  "| `fenced-fake` | `L1` | IMPLEMENTED | `scripts/fake.mjs` |",
  "```",
].join("\n");

function makeModelXml({ extraCells = "", styleCore = "rounded=1;whiteSpace=wrap;html=1;", styleFuture = "rounded=1;dashed=1;dashPattern=8 4;", stylePartial = "rounded=1;dashed=1;", futureStatus = "unimplemented", includeEdge = true } = {}) {
  return `<mxGraphModel><root>
    <mxCell id="0"/>
    <mxCell id="1" parent="0"/>
    <mxCell id="lane-1" value="L3" style="swimlane;" vertex="1" parent="1"><mxGeometry x="0" y="0" width="600" height="200" as="geometry"/></mxCell>
    <mxCell id="lane-2" value="L4" style="swimlane;" vertex="1" parent="1"><mxGeometry x="0" y="220" width="600" height="200" as="geometry"/></mxCell>
    <object id="n-core" label="Core -&gt; Driver" ssotId="core-driver" status="implemented">
      <mxCell style="${styleCore}" vertex="1" parent="lane-1"><mxGeometry x="20" y="40" width="160" height="60" as="geometry"/></mxCell>
    </object>
    <UserObject id="n-ssot" label="SSOT &amp; Drawio" ssotId="ssot-drawio" status="implemented">
      <mxCell style="rounded=1;dashed=0;" vertex="1" parent="lane-2"><mxGeometry x="20" y="40" width="160" height="60" as="geometry"/></mxCell>
    </UserObject>
    <mxCell id="n-future" value="[UNIMPLEMENTED]" ssotId="future-runner" status="${futureStatus}" style="${styleFuture}" vertex="1" parent="lane-1">
      <mxGeometry x="220" y="40" width="160" height="60" as="geometry"/>
    </mxCell>
    <object id="n-partial" label="[PARTIAL]" ssotId="partial-ci" status="partial">
      <mxCell style="${stylePartial}" vertex="1" parent="lane-2"><mxGeometry x="220" y="40" width="160" height="60" as="geometry"/></mxCell>
    </object>
    ${includeEdge ? '<mxCell id="e-1" edge="1" parent="1" source="n-core" target="n-ssot"><mxGeometry relative="1" as="geometry"/></mxCell>' : ""}
    ${extraCells}
  </root></mxGraphModel>`;
}

const wrapMxfile = inner => `<?xml version="1.0" encoding="UTF-8"?>\n<!-- comment <fake> -->\n<mxfile host="app.diagrams.net" compressed="false" version="24.0.0"><diagram id="arch" name="Global">${inner}</diagram></mxfile>`;

test("1. extractMonoSubsystems parses sections 1-3 and ignores fenced code blocks", () => {
  const mono = extractMonoSubsystems(SAMPLE_MONO);
  assert.deepEqual(mono.implemented.map(r => r.id), ["core-driver", "ssot-drawio"]);
  assert.deepEqual(mono.implemented[0].codeModules, ["scripts/core.mjs", "scripts/lib/*.mjs"]);
  assert.deepEqual(mono.unimplemented.map(r => [r.id, r.status, r.featureIds]), [
    ["future-runner", "unimplemented", ["F-0009"]],
    ["partial-ci", "partial", ["F-0013", "F-0014"]],
  ]);
  assert.deepEqual(mono.specs.map(s => [s.path, s.repo]), [
    ["docs/harnesses.md", "product"],
    ["RECORDS.md", "product"],
  ]);
});

test("2. parseDrawioXml & verifyDrawioParity pass on uncompressed XML with <object>, <UserObject>, <mxCell>, and cross-lane shared coords", () => {
  const xml = wrapMxfile(makeModelXml({
    extraCells: '<mxCell id="e-float" edge="1" parent="1"><mxGeometry relative="1" as="geometry"/></mxCell>',
  }));
  const parsed = parseDrawioXml(xml);
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  assert.deepEqual(parsed.warnings, []);
  assert.equal(parsed.vertices.filter(v => v.ssotId).length, 4);
  const res = verifyDrawioParity({ monoText: SAMPLE_MONO, drawioText: xml });
  assert.equal(res.ok, true, JSON.stringify(res.failures));
  assert.deepEqual(res.warnings, []);
});

test("3. A2 compressed draw.io Desktop/Web payload decodes via inflateRawSync, emits Rung-3 warning, and still enforces parity", () => {
  const model = makeModelXml();
  const urlEncodedCompressed = deflateRawSync(Buffer.from(encodeURIComponent(model), "utf8")).toString("base64");
  const plainCompressed = deflateRawSync(Buffer.from(model, "utf8")).toString("base64");

  for (const payload of [urlEncodedCompressed, plainCompressed]) {
    const xml = `<mxfile host="app.diagrams.net"><diagram id="d1" name="Main">${payload}</diagram></mxfile>`;
    const res = verifyDrawioParity({ monoText: SAMPLE_MONO, drawioText: xml });
    assert.equal(res.ok, true, JSON.stringify(res.failures));
    assert.equal(res.warnings.length, 1);
    assert.equal(res.warnings[0].code, "drawio-compressed-diagram");
  }

  const brokenModel = makeModelXml({ styleFuture: "rounded=1;" });
  const brokenPayload = deflateRawSync(Buffer.from(encodeURIComponent(brokenModel), "utf8")).toString("base64");
  const brokenRes = verifyDrawioParity({ monoText: SAMPLE_MONO, drawioText: `<mxfile><diagram id="d1">${brokenPayload}</diagram></mxfile>` });
  assert.equal(brokenRes.ok, false);
  assert.equal(brokenRes.warnings[0].code, "drawio-compressed-diagram");
  assert.ok(brokenRes.failures.some(f => f.kind === "drawio-status-style-parity" && f.ssotId === "future-runner"));
});

test("4. drawio-xml-wellformed catches malformed XML, bad deflate, missing root/model, duplicate and empty cell ids", () => {
  const badCases = [
    "",
    "<notmxfile><diagram/></notmxfile>",
    "<mxfile></mxfile>",
    "<mxfile><diagram id=\"d1\"></diagram></mxfile>",
    "<mxfile><diagram id=\"d1\">!!!not-base64!!!</diagram></mxfile>",
    "<mxfile><diagram id=\"d1\">AAAA</diagram></mxfile>",
    "<mxfile><diagram id=\"d1\"><mxGraphModel></mxGraphModel></diagram></mxfile>",
    "<mxfile><diagram id=\"d1\"><mxGraphModel><root><mxCell id=\"0\"/></root></mxGraphModel></mxfile>",
    wrapMxfile(makeModelXml({ extraCells: '<mxCell id="n-core" vertex="1" parent="lane-1"/>' })),
    wrapMxfile(makeModelXml({ extraCells: '<mxCell id="" vertex="1" parent="lane-1"/>' })),
    wrapMxfile('<mxGraphModel><root><mxCell id="0" id="1"/></root></mxGraphModel>'),
  ];
  for (const xml of badCases) {
    const res = verifyDrawioParity({ monoText: SAMPLE_MONO, drawioText: xml });
    assert.equal(res.ok, false, `expected failure for: ${xml.slice(0, 60)}`);
    assert.equal(res.failures[0].kind, "drawio-xml-wellformed");
  }
});

test("5. drawio parity catches missing/orphan/duplicate ssotId, status/dashed mismatches, broken/missing edges, and geometry collisions", () => {
  const orphanXml = wrapMxfile(makeModelXml({
    extraCells: '<object id="n-extra" ssotId="ghost-node" status="implemented"><mxCell style="rounded=1;" vertex="1" parent="lane-1"><mxGeometry x="420" y="40" width="100" height="40" as="geometry"/></mxCell></object>',
  }));
  const orphanRes = verifyDrawioParity({ monoText: SAMPLE_MONO, drawioText: orphanXml });
  assert.ok(orphanRes.failures.some(f => f.kind === "drawio-orphan-node" && f.ssotId === "ghost-node"));

  const missingNodeMono = `${SAMPLE_MONO}\n`;
  const missingXml = wrapMxfile(makeModelXml().replace(/<object id="n-partial"[\s\S]*?<\/object>/, ""));
  const missingRes = verifyDrawioParity({ monoText: missingNodeMono, drawioText: missingXml });
  assert.ok(missingRes.failures.some(f => f.kind === "drawio-missing-node" && f.ssotId === "partial-ci"));

  const styleBadXml = wrapMxfile(makeModelXml({ styleCore: "rounded=1;dashed=1;", stylePartial: "rounded=1;", futureStatus: "implemented" }));
  const styleBadRes = verifyDrawioParity({ monoText: SAMPLE_MONO, drawioText: styleBadXml });
  assert.ok(styleBadRes.failures.some(f => f.kind === "drawio-status-style-parity" && f.ssotId === "core-driver"));
  assert.ok(styleBadRes.failures.some(f => f.kind === "drawio-status-style-parity" && f.ssotId === "partial-ci"));
  assert.ok(styleBadRes.failures.some(f => f.kind === "drawio-status-style-parity" && f.ssotId === "future-runner"));

  const edgeBadXml = wrapMxfile(makeModelXml({
    includeEdge: false,
    extraCells: [
      '<mxCell id="e-miss" edge="1" parent="1" source="n-core" target="does-not-exist"/>',
      '<mxCell id="e-self" edge="1" parent="1" source="n-core" target="n-core"/>',
    ].join(""),
  }));
  const edgeBadRes = verifyDrawioParity({ monoText: SAMPLE_MONO, drawioText: edgeBadXml });
  assert.equal(edgeBadRes.failures.filter(f => f.kind === "drawio-edge-integrity").length, 3);

  const geoBadXml = wrapMxfile(makeModelXml({
    extraCells: "",
  }).replace('x="220" y="40" width="160" height="60"', 'x="20" y="40" width="30" height="20"'));
  const geoBadRes = verifyDrawioParity({ monoText: SAMPLE_MONO, drawioText: geoBadXml });
  assert.ok(geoBadRes.failures.some(f => f.kind === "drawio-geometry-sanity" && f.ssotId === "future-runner"));

  const stackXml = wrapMxfile(makeModelXml().replace('x="220" y="40" width="160" height="60"', 'x="20" y="40" width="160" height="60"'));
  const stackRes = verifyDrawioParity({ monoText: SAMPLE_MONO, drawioText: stackXml });
  assert.ok(stackRes.failures.some(f => f.kind === "drawio-geometry-sanity" && /share identical \(20, 40\)/.test(f.detail)));
});
