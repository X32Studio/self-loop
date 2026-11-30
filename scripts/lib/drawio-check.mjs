// F-0020, P-0023, D-0016, R-0060-judge-frame-doc-system
import { inflateRawSync } from "node:zlib";

const XML_NAME_RE = /^[A-Za-z_][\w:.-]*$/, BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/, DASHED_RE = /\bdashed=1\b/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/, SEP_ROW_RE = /^\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?$/;
const MIN_WIDTH = 40, MIN_HEIGHT = 24, XML_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

const unescapeXml = str => str.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/g, (_, h, d, n) =>
  h ? String.fromCodePoint(parseInt(h, 16)) : d ? String.fromCodePoint(parseInt(d, 10)) : XML_ENTITIES[n]);

function parseXml(input) {
  if (typeof input !== "string" || !input.trim()) return { ok: false, error: "empty or non-string XML" };
  const s = input.replace(/^\uFEFF/, ""), len = s.length, stack = [], fail = error => ({ ok: false, error });
  const skipWs = p => { while (p < len && /\s/.test(s[p])) p++; return p; };
  let i = 0, root = null;
  while (i < len) {
    const lt = s.indexOf("<", i), textChunk = lt < 0 ? s.slice(i) : s.slice(i, lt);
    if (textChunk && stack.length) stack[stack.length - 1].text += textChunk;
    else if (textChunk.trim()) return fail("unexpected text outside root element");
    if (lt < 0) break;
    if (s[lt + 1] === "!" || s[lt + 1] === "?") {
      const [oLen, cSeq, cdata] = s.startsWith("<!--", lt) ? [4, "-->", false]
        : s.startsWith("<![CDATA[", lt) ? [9, "]]>", true] : s.startsWith("<?", lt) ? [2, "?>", false] : [2, ">", false];
      const end = s.indexOf(cSeq, lt + oLen);
      if (end < 0) return fail(`unclosed XML construct at ${lt}`);
      if (cdata && stack.length) stack[stack.length - 1].text += s.slice(lt + oLen, end);
      i = end + cSeq.length; continue;
    }
    if (s[lt + 1] === "/") {
      const gt = s.indexOf(">", lt + 2);
      if (gt < 0) return fail("unclosed closing tag");
      const name = s.slice(lt + 2, gt).trim(), top = stack.pop();
      if (!top || top.tag !== name) return fail(`mismatched closing tag </${name}>`);
      i = gt + 1; continue;
    }
    let j = lt + 1;
    while (j < len && !/[\s/>]/.test(s[j])) j++;
    const tag = s.slice(lt + 1, j), attrs = {};
    if (!XML_NAME_RE.test(tag)) return fail(`invalid tag name "${tag}"`);
    let selfClose = false, closed = false;
    for (j = skipWs(j); j < len; j = skipWs(j)) {
      if (s[j] === ">") { closed = true; j++; break; }
      if (s[j] === "/" && s[j + 1] === ">") { selfClose = closed = true; j += 2; break; }
      const k0 = j;
      while (j < len && !/[\s=/>]/.test(s[j])) j++;
      const key = s.slice(k0, j);
      if (!XML_NAME_RE.test(key) || Object.hasOwn(attrs, key)) return fail(`invalid or duplicate attribute "${key}" on <${tag}>`);
      j = skipWs(j);
      if (s[j] !== "=") return fail(`expected "=" after "${key}" on <${tag}>`);
      j = skipWs(j + 1);
      const q = s[j], vEnd = (q === '"' || q === "'") ? s.indexOf(q, j + 1) : -1;
      if (vEnd < 0) return fail(`invalid or unclosed attribute "${key}" on <${tag}>`);
      attrs[key] = unescapeXml(s.slice(j + 1, vEnd));
      j = vEnd + 1;
    }
    if (!closed) return fail(`unclosed tag <${tag}>`);
    const node = { tag, attrs, children: [], text: "" };
    if (stack.length) stack[stack.length - 1].children.push(node);
    else if (root) return fail("multiple XML root elements");
    else root = node;
    if (!selfClose) stack.push(node);
    i = j;
  }
  return stack.length ? fail(`unclosed tag <${stack[stack.length - 1].tag}>`) : root ? { ok: true, root } : fail("missing XML root element");
}

function decodeCompressedDiagram(payload) {
  const compact = payload.replace(/\s+/g, "");
  if (!compact || !BASE64_RE.test(compact)) return { ok: false, error: "diagram payload is not valid base64" };
  let text;
  try {
    text = inflateRawSync(Buffer.from(compact, "base64")).toString("utf8").trim();
    if (!text.startsWith("<")) text = decodeURIComponent(text).trim();
  } catch (e) { return { ok: false, error: `failed to decode compressed diagram payload: ${e.message}` }; }
  const parsed = parseXml(text);
  if (!parsed.ok) return { ok: false, error: `compressed diagram XML invalid: ${parsed.error}` };
  return parsed.root.tag === "mxGraphModel" ? { ok: true, model: parsed.root } : { ok: false, error: `compressed diagram root must be <mxGraphModel>, got <${parsed.root.tag}>` };
}

function extractGeometry(cell) {
  const g = cell.children.find(c => c.tag === "mxGeometry");
  if (!g) return { hasGeometry: false, x: NaN, y: NaN, width: NaN, height: NaN };
  return { hasGeometry: true, x: g.attrs.x !== undefined ? Number(g.attrs.x) : 0, y: g.attrs.y !== undefined ? Number(g.attrs.y) : 0,
    width: g.attrs.width !== undefined ? Number(g.attrs.width) : NaN, height: g.attrs.height !== undefined ? Number(g.attrs.height) : NaN };
}

export function parseDrawioXml(xmlText) {
  const errors = [], warnings = [], vertices = [], edges = [], cellIds = [];
  const doc = parseXml(xmlText);
  if (!doc.ok) return { ok: false, errors: [doc.error], warnings, vertices, edges, cellIds };
  if (doc.root.tag !== "mxfile") return { ok: false, errors: [`root element must be <mxfile>, got <${doc.root.tag}>`], warnings, vertices, edges, cellIds };
  const diagrams = doc.root.children.filter(c => c.tag === "diagram");
  if (!diagrams.length) return { ok: false, errors: ["<mxfile> must contain at least one <diagram> element"], warnings, vertices, edges, cellIds };
  for (const diag of diagrams) {
    let model = diag.children.find(c => c.tag === "mxGraphModel") ?? null;
    if (!model) {
      const payload = diag.text.trim();
      const decoded = payload ? decodeCompressedDiagram(payload) : { ok: false, error: `<diagram id="${diag.attrs.id ?? ""}"> is missing <mxGraphModel>` };
      if (!decoded.ok) { errors.push(decoded.error); continue; }
      model = decoded.model;
      warnings.push({ code: "drawio-compressed-diagram", kind: "drawio-compressed-diagram", diagramId: diag.attrs.id ?? null,
        detail: `diagram "${diag.attrs.name ?? diag.attrs.id ?? "unnamed"}" is compressed; save with compressed="false" for readable diffs` });
    }
    const root = model.children.find(c => c.tag === "root");
    if (!root) { errors.push("<mxGraphModel> is missing <root>"); continue; }
    const seen = new Set();
    const recordId = (id, label) => {
      if (typeof id !== "string" || !id.trim()) errors.push(`empty or missing cell id on ${label}`);
      else if (seen.has(id)) errors.push(`duplicate cell id "${id}"`);
      else { seen.add(id); cellIds.push(id); }
    };
    for (const child of root.children) {
      const isWrap = child.tag === "object" || child.tag === "UserObject";
      if (!isWrap && child.tag !== "mxCell") continue;
      const wrapper = isWrap ? child : null, cell = isWrap ? (child.children.find(c => c.tag === "mxCell") ?? null) : child;
      recordId(child.attrs.id, `<${child.tag}>`);
      if (isWrap && cell && cell.attrs.id !== undefined) recordId(cell.attrs.id, `<mxCell> inside <${child.tag}>`);
      if (!cell) continue;
      const id = wrapper ? (wrapper.attrs.id ?? cell.attrs.id ?? "") : (cell.attrs.id ?? "");
      if (cell.attrs.vertex === "1") {
        const rawSsot = wrapper?.attrs.ssotId ?? cell.attrs.ssotId, rawStatus = wrapper?.attrs.status ?? cell.attrs.status;
        vertices.push({ id, ssotId: typeof rawSsot === "string" && rawSsot.trim() ? rawSsot.trim() : null,
          status: typeof rawStatus === "string" && rawStatus.trim() ? rawStatus.trim().toLowerCase() : null,
          label: wrapper?.attrs.label ?? cell.attrs.value ?? "", style: cell.attrs.style ?? "", parent: cell.attrs.parent ?? null, ...extractGeometry(cell) });
      } else if (cell.attrs.edge === "1") edges.push({ id, source: cell.attrs.source ?? "", target: cell.attrs.target ?? "", parent: cell.attrs.parent ?? null });
    }
  }
  return { ok: errors.length === 0, errors, warnings, vertices, edges, cellIds };
}

const splitRow = line => line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map(c => c.replaceAll("\\|", "|").trim());
const stripTicks = s => s.trim().replace(/^`([^`]+)`$/, "$1").trim();
const stripStatus = s => stripTicks(s).replace(/^\[([^\]]+)\]$/, "$1").trim().toLowerCase();
const backticked = s => [...s.matchAll(/`([^`]+)`/g)].map(m => m[1].trim()).filter(Boolean);
const extractDocPath = s => {
  const tick = /`([^`]+)`/.exec(s);
  if (tick) return tick[1].trim();
  const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(s.trim());
  return link ? (/[/.]/.test(link[1]) ? link[1].trim() : link[2].trim()) : s.trim();
};

export function extractMonoSubsystems(monoMarkdown) {
  const lines = String(monoMarkdown ?? "").replace(/^\uFEFF/, "").split(/\r?\n/);
  const implemented = [], unimplemented = [], specs = [];
  let section = 0, fence = null, header = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i], fm = FENCE_RE.exec(line);
    if (fence) { if (fm && fm[1][0] === fence[0] && fm[1].length >= fence.length && !fm[2].trim()) fence = null; continue; }
    if (fm) { fence = fm[1]; continue; }
    const hm = /^##\s+(.+)$/.exec(line);
    if (hm) {
      header = null;
      const h = hm[1];
      section = /^1\b/.test(h) || (/\[IMPLEMENTED\]/i.test(h) && !/\[UNIMPLEMENTED\]/i.test(h)) ? 1
        : /^2\b/.test(h) || /\[UNIMPLEMENTED\]|\[PARTIAL\]/i.test(h) ? 2 : /^3\b/.test(h) || /retained\s+deep-dive/i.test(h) ? 3 : 0;
      continue;
    }
    if (!section || !line.includes("|")) { header = null; continue; }
    if (!header) { if (i + 1 < lines.length && SEP_ROW_RE.test(lines[i + 1].trim())) { header = splitRow(line).map(c => c.toLowerCase()); i++; } continue; }
    const cols = splitRow(line), col = name => cols[header.findIndex(h => h.includes(name))] ?? "";
    if (section === 1 || section === 2) {
      const id = stripTicks(col("subsystem"));
      if (!id) continue;
      const gov = col("governing"), featureIds = [...new Set(gov.match(/F-\d{4}/g) ?? [])];
      if (section === 1) implemented.push({ id, layer: stripTicks(col("layer")), status: stripStatus(col("status")) || "implemented",
        codeModules: backticked(col("code modules") || col("modules")), governingRecords: gov, featureIds, deepDiveSpec: stripTicks(col("deep-dive")), line: i + 1 });
      else unimplemented.push({ id, layer: stripTicks(col("layer")), status: stripStatus(col("status")) || "unimplemented",
        scope: col("scope") || col("unimplemented"), governingRecords: gov, featureIds, targetResolution: col("target"), line: i + 1 });
    } else if (section === 3) {
      const path = extractDocPath(col("document") || col("path"));
      if (path) specs.push({ path, repo: stripTicks(col("repo")) || "product", subsystemIds: backticked(col("subsystem")), reason: col("why") || col("reason"), line: i + 1 });
    }
  }
  return { implemented, unimplemented, all: [...implemented, ...unimplemented], specs };
}

export function verifyDrawioParity({ monoText, drawioText, monoPath = "docs/MONO.md", drawioPath = "docs/architecture.drawio" }) {
  const parsed = parseDrawioXml(drawioText), failures = [], warnings = parsed.warnings.map(w => ({ ...w, doc: drawioPath }));
  const fail = (kind, detail, extra = {}) => failures.push({ kind, code: kind, doc: drawioPath, ...extra, detail });
  if (!parsed.ok) { parsed.errors.forEach(e => fail("drawio-xml-wellformed", `${drawioPath}: ${e}`)); return { ok: false, failures, warnings }; }
  const monoById = new Map(extractMonoSubsystems(monoText).all.map(r => [r.id, r])), drawioById = new Map();
  for (const v of parsed.vertices) {
    if (!v.ssotId) continue;
    if (drawioById.has(v.ssotId)) fail("drawio-ssot-id-parity", `${drawioPath} has duplicate ssotId "${v.ssotId}"`, { ssotId: v.ssotId });
    else drawioById.set(v.ssotId, v);
  }
  for (const [id, row] of monoById) {
    const v = drawioById.get(id);
    if (!v) { fail("drawio-missing-node", `${drawioPath} is missing node for ssotId "${id}" declared in ${monoPath}`, { check: "drawio-ssot-id-parity", ssotId: id }); continue; }
    const dashed = DASHED_RE.test(v.style);
    if (v.status !== row.status) fail("drawio-status-style-parity", `${drawioPath} node "${id}" has status "${v.status ?? "missing"}" but ${monoPath} declares "${row.status}"`, { ssotId: id });
    if (row.status === "implemented" && dashed) fail("drawio-status-style-parity", `${drawioPath} implemented node "${id}" must not have dashed=1 in style`, { ssotId: id });
    if (row.status !== "implemented" && !dashed) fail("drawio-status-style-parity", `${drawioPath} ${row.status} node "${id}" must have dashed=1 in style`, { ssotId: id });
  }
  for (const id of drawioById.keys()) if (!monoById.has(id)) fail("drawio-orphan-node", `${drawioPath} has orphan node ssotId "${id}" not listed in ${monoPath}`, { check: "drawio-ssot-id-parity", ssotId: id });
  const vertexIds = new Set(parsed.vertices.map(v => v.id)), subVertexIds = new Set(parsed.vertices.filter(v => v.ssotId).map(v => v.id));
  let subEdges = 0;
  for (const e of parsed.edges) {
    if (e.source && !vertexIds.has(e.source)) fail("drawio-edge-integrity", `${drawioPath} edge "${e.id}" references missing source vertex "${e.source}"`, { edgeId: e.id });
    if (e.target && !vertexIds.has(e.target)) fail("drawio-edge-integrity", `${drawioPath} edge "${e.id}" references missing target vertex "${e.target}"`, { edgeId: e.id });
    if (e.source && e.target && e.source === e.target) fail("drawio-edge-integrity", `${drawioPath} edge "${e.id}" has self-loop source === target "${e.source}"`, { edgeId: e.id });
    if (subVertexIds.has(e.source) && subVertexIds.has(e.target) && e.source !== e.target) subEdges++;
  }
  if (subEdges < 1) fail("drawio-edge-integrity", `${drawioPath} must contain at least 1 edge connecting two subsystem vertices`);
  const coords = new Map();
  for (const v of parsed.vertices) {
    if (!v.ssotId) continue;
    if (!v.hasGeometry || !Number.isFinite(v.width) || !Number.isFinite(v.height) || !Number.isFinite(v.x) || !Number.isFinite(v.y) || v.width < MIN_WIDTH || v.height < MIN_HEIGHT)
      { fail("drawio-geometry-sanity", `${drawioPath} node "${v.ssotId}" has invalid geometry (require numeric width >= ${MIN_WIDTH}, height >= ${MIN_HEIGHT})`, { ssotId: v.ssotId }); continue; }
    const key = `${v.parent ?? ""}:${v.x},${v.y}`;
    if (coords.has(key)) fail("drawio-geometry-sanity", `${drawioPath} nodes "${coords.get(key)}" and "${v.ssotId}" share identical (${v.x}, ${v.y}) inside parent "${v.parent ?? ""}"`, { ssotId: v.ssotId });
    else coords.set(key, v.ssotId);
  }
  return { ok: failures.length === 0, failures, warnings };
}
