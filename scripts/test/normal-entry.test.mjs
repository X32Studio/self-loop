// F-0011, F-0021
import assert from "node:assert/strict";
import test from "node:test";
import { normalOpportunities } from "../lib/normal-entry.mjs";

const sha = n => n.toString(16).padStart(64, "0");
const rev = n => n.toString(16).padStart(40, "0");
const repo = `git-root:${rev(1)}`;
const key = n => JSON.stringify([repo, "answer_clause", "owner/answers.jsonl", `answer-${n}`, "clause"]);
const pointer = () => ({ repo, revision: rev(2), path: "decisions/D-0001.md", selector: { type: "document" }, entryRange: [0, 30], clauseRange: [1, 10], blobSha256: sha(1), clauseSha256: sha(2) });
const prov = (n = 0, r = 3) => ({ revision: rev(r), path: "evidence/normal-entry/manifest.json", selector: `/inventory/${n}` });
const event = (n = 1, extra = {}) => ({
  logicalKey: key(n), version: sha(n), current: true, publication: rev(3), publicationIndex: 3, operation: "upsert",
  predecessor: null, source: pointer(), validation: "valid", reason: "ok", provenance: [prov(n)], ...extra,
});
const disposition = (e, extra = {}) => ({
  value: { id: "d1", version: e.version, source: e.source, outcome: "CHANGE", rationale: pointer(), ruling: pointer(), consumer: pointer(), decision: "withhold", task: null, reason: "Wait until separately authorized.", ...extra },
  validation: "valid", reason: "ok", version: e.version, provenance: [],
});
const input = (extra = {}) => ({
  schema: "normal-entry-facts/v1", repo, previousCut: rev(2), currentCut: rev(5), cutStatus: "valid", phase: "v1",
  events: [], dispositions: [], cadence: { due: false, stateIdentity: sha(44) }, blockers: { open: ["kept"], shelved: ["kept-too"] },
  coverage: [{ family: "answer_clause", availability: "available", completeness: "unknown", reason: "unenumerated_sources" }],
  diagnostics: [],
  accountingInput: { inputOccurrences: extra.events?.length ?? 0, invalidOccurrences: extra.events?.filter(e => e?.validation === "invalid").length ?? 0 },
  ...extra,
});
const project = (e, ds = [], extra = {}) => normalOpportunities(input({ events: [e], dispositions: ds, ...extra }));

test("bounded empty and unenumerated coverage do not mask pending; blockers retain identity", () => {
  const x = input({ events: [event()] }), before = structuredClone(x), result = normalOpportunities(x);
  assert.deepEqual([result.state, result.items[0].reason], ["pending", "absent"]);
  assert.strictEqual(result.blockers, x.blockers);
  assert.deepEqual(x, before);
  assert.deepEqual([normalOpportunities(input()).state, normalOpportunities(input()).coverage[0].completeness], ["accounted", "unknown"]);
});

test("A12/A18 exact disposition precedence, valid controls, and distinct invalid conflicts", () => {
  const e = event(), d = disposition(e);
  for (const [ds, why, status] of [
    [[], "absent", "pending"], [[{ ...d, validation: "invalid", reason: "bad_digest" }], "invalid_disposition", "pending"],
    [[{ ...d, validation: "unavailable", reason: "source_unavailable" }], "unavailable_disposition", "pending"],
    [[disposition(e, { outcome: "UNKNOWN" })], "unknown_outcome", "pending"], [[d], "exact_link", "reconciled"],
    [[disposition(e, { outcome: "NO_CHANGE" })], "exact_link", "reconciled"], [[d, disposition(e, { id: "d2" })], "exact_link", "reconciled"],
    [[d, disposition(e, { reason: "Another claim." })], "conflicting_disposition", "pending"],
  ]) {
    const item = project(e, ds).items[0];
    assert.deepEqual([item.reason, item.status], [why, status]);
    assert.equal(project({ ...e, validation: "unknown", reason: "source_unavailable" }, ds).items[0].status, "unknown");
  }
  assert.deepEqual(project(e, [d, disposition(e, { id: "d2" })]).items[0].dispositionIds, ["d1", "d2"]);
  const bad = { ...disposition(e, { reason: "Conflicting claim." }), validation: "invalid", reason: "bad_span" };
  const out = project(e, [d, bad]);
  assert.equal(out.items[0].reason, "conflicting_disposition");
  assert.ok(out.diagnostics.some(x => x.code === "bad_span"));
});

test("A05/A06 revisions, delete, and re-add retain historical obligations and tombstones", () => {
  const old = event(1, { current: false }), revised = event(1, { version: sha(2), predecessor: old.version, publication: rev(4), publicationIndex: 4 }), ind = event(3);
  const x = input({ events: [old, revised, ind], dispositions: [disposition(old), disposition(ind)] });
  let out = normalOpportunities(x);
  assert.deepEqual([out.items.find(i => i.version === revised.version).reason, out.items.find(i => i.version === ind.version).status], ["stale", "reconciled"]);
  x.dispositions.push(disposition(revised));
  out = normalOpportunities(x);
  assert.deepEqual([out.items.every(i => i.status === "reconciled"), out.accounting.revisedVersions, out.state], [true, [revised.version], "accounted"]);

  const del = event(1, { version: sha(2), predecessor: old.version, publication: rev(4), publicationIndex: 4, operation: "delete", source: null, current: false });
  const added = event(1, { version: sha(3), predecessor: del.version, publication: rev(5), publicationIndex: 5 });
  const delOut = normalOpportunities(input({ events: [old, del, added] }));
  assert.deepEqual([delOut.items.map(i => i.reason), delOut.accounting.tombstones, delOut.items.length], [["absent", "deletion_review", "absent"], [del.version], 3]);
});

test("A09/A10/A11 cut overrides, duplicate provenance, permutations, and malformed local isolation", () => {
  const e = event();
  for (const [cutStatus, why] of [["invalid", "bad_cut"], ["unavailable", "missing_cut"]]) {
    const out = project(e, [disposition(e)], { cutStatus });
    assert.deepEqual([out.state, out.items[0].reason], ["unknown", why]);
  }
  const ds = [disposition(e), disposition(e, { id: "d2" })];
  const a = input({ events: [e, { ...e, provenance: [prov(9)] }, event(2)], dispositions: ds });
  const b = { ...a, events: [...a.events].reverse(), dispositions: [...ds].reverse() };
  assert.deepEqual(normalOpportunities(a), normalOpportunities(b));
  assert.equal(JSON.stringify(normalOpportunities(a)), JSON.stringify(normalOpportunities(a)));
  const out = normalOpportunities(a);
  assert.deepEqual([out.accounting.duplicateOccurrences, out.accounting.uniqueVersions, out.items[0].provenance.length], [1, 2, 2]);
  assert.ok(normalOpportunities(input({ events: [e, event(1, { version: sha(3) })] })).items.every(i => i.reason === "duplicate_identity"));

  const malformed = event(2); delete malformed.current;
  const mOut = normalOpportunities(input({ events: [e, malformed, null], dispositions: {} }));
  assert.deepEqual([mOut.items.find(i => i.version === e.version).status, mOut.items.find(i => i.version === malformed.version).status, mOut.accounting.invalidOccurrences, mOut.state], ["pending", "unknown", 2, "unknown"]);
  for (const code of ["bad_span", "bad_digest", "unknown_kind"]) {
    assert.ok(normalOpportunities(input({ events: [e, event(2, { validation: "invalid", reason: code, source: null })] })).diagnostics.some(d => d.code === code));
  }
});

test("A13/A19 packet coalescing, withdrawn dispositions, unbound malformed veto, and total fallback", () => {
  const e = event();
  for (const [events, dispositions, due, tags] of [
    [[e], [], false, ["event"]], [[], [], true, ["cadence"]],
    [[e], [], true, ["event", "cadence"]], [[e], [disposition(e)], true, ["cadence"]],
  ]) {
    const x = input({ events, dispositions, cadence: { due, stateIdentity: sha(44) } });
    assert.deepEqual([normalOpportunities(x).packet.tags, x.cadence.due], [tags, due]);
  }
  assert.notEqual(project(e).packet.id, project(e, [], { currentCut: rev(6) }).packet.id);
  assert.equal(project(e).items[0].version, project(e, [], { currentCut: rev(6) }).items[0].version);
  assert.ok(project(e, [], { cadence: null }).diagnostics.some(d => d.code === "cadence_unknown"));
  assert.deepEqual([project(e, [disposition(e)]).items[0].status, project(e).items[0].reason], ["reconciled", "absent"]);

  const out = project(e, [disposition(e), null]);
  assert.deepEqual([out.items[0].status, out.state], ["reconciled", "unknown"]);
  assert.equal(project(e, [disposition(e, { source: { ...pointer(), clauseSha256: sha(99) } })]).items[0].reason, "invalid_disposition");
  const bad = disposition(e); delete bad.value.task;
  assert.equal(project(e, [bad]).items[0].reason, "invalid_disposition");

  for (const v of [null, undefined, 1, [], {}, { schema: "wrong", blockers: {} }]) assert.equal(normalOpportunities(v).state, "unknown");
  const cyclic = input(); cyclic.events.push(cyclic); assert.equal(normalOpportunities(cyclic).state, "unknown");
  assert.equal(project(e, [], { accountingInput: { inputOccurrences: 0, invalidOccurrences: 0 } }).state, "unknown");
  assert.equal(project({ ...e, unexpected: true }).items[0].status, "unknown");
  assert.equal(project({ ...e, predecessor: sha(99) }).items[0].reason, "broken_chain");
  const missingD = input({ events: [e] }); delete missingD.dispositions;
  assert.deepEqual([normalOpportunities(missingD).items[0].status, normalOpportunities(missingD).state], ["pending", "unknown"]);
});

test("canonical key order, coalesced provenance, skipped predecessor, opaque blockers, and malformed logical tuple", () => {
  const e = event();
  const revKeys = x => (Array.isArray(x) ? x.map(revKeys) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).reverse().map(([k, v]) => [k, revKeys(v)])) : x);
  const a = input({ events: [e], dispositions: [disposition(e)] }), b = revKeys(a); b.blockers = a.blockers;
  assert.equal(JSON.stringify(normalOpportunities(a)), JSON.stringify(normalOpportunities(b)));

  const coal = project(event(1, { provenance: [prov(0, 3), prov(1, 3), prov(0, 4)] }), [], { accountingInput: { inputOccurrences: 3, invalidOccurrences: 0 } });
  assert.deepEqual([coal.accounting.duplicateOccurrences, coal.accounting.unchangedVersions, coal.items.length], [1, [e.version], 1]);

  const e1 = event(1, { current: false }), e2 = event(1, { version: sha(2), current: false, predecessor: e1.version, publicationIndex: 4, publication: rev(4) });
  const e3 = event(1, { version: sha(3), predecessor: e1.version, publicationIndex: 5, publication: rev(5) });
  assert.equal(normalOpportunities(input({ events: [e1, e2, e3] })).items.find(i => i.version === e3.version).reason, "broken_chain");
  assert.equal(project(event(), [], { coverage: [{ family: "answer_clause", availability: "unavailable", completeness: "unknown", reason: "source_unavailable" }] }).state, "unknown");

  const blockers = {}; blockers.self = blockers;
  const blkOut = project(event(), [], { blockers });
  assert.strictEqual(blkOut.blockers, blockers); assert.equal(blkOut.items.length, 1);
  assert.equal(project(event(), [], { accountingInput: { inputOccurrences: 99, invalidOccurrences: 0 } }).state, "unknown");
  const badTuple = project(event(1, { logicalKey: "not-a-canonical-tuple" }), [disposition(event(1, { logicalKey: "not-a-canonical-tuple" }))]);
  assert.deepEqual([badTuple.items[0].status, badTuple.items[0].reason], ["unknown", "bad_type"]);
});

const alarmEvent = extra => event(21, { logicalKey: JSON.stringify([repo, "alarm", "metrics/trajectory.jsonl", `alarm-${sha(91)}`, "alarm"]), ...extra });
const alarmState = (e, extra = {}) => ({ version: e.version, occurrenceId: `alarm-${sha(91)}`, identityBasis: "source", evaluatedAtCut: rev(5), applicability: "active", diagnosis: "required", successorOccurrenceId: null, reason: "alarm_active", ...extra });
const alarmInput = (events, alarmStates, dispositions = []) => input({ schema: "normal-entry-facts/v2", events, alarmStates, dispositions });

test("AE v2 alarm states: unknown context, nullable invalid identities, deletion, active/superseded, and empty activation", () => {
  for (const current of [true, false]) {
    const e = alarmEvent({ current }), s = alarmState(e, { applicability: "unknown", diagnosis: "unknown", reason: "alarm_context_unknown" });
    const p = normalOpportunities(alarmInput([e], [s], [disposition(e)]));
    assert.deepEqual([p.schema, p.items[0].status, p.state, p.alarmStates], ["normal-entry-projection/v2", current ? "unknown" : "reconciled", "unknown", [s]]);
  }
  const invE = alarmEvent({ validation: "invalid", reason: "bad_pointer", source: null });
  const invS = alarmState(invE, { occurrenceId: null, identityBasis: "unverified", applicability: "unknown", diagnosis: "unknown", reason: "bad_pointer" });
  const invP = normalOpportunities(alarmInput([invE, invE], [invS]));
  assert.deepEqual([invP.alarmStates, invP.items.length, invP.items[0].reason], [[invS], 1, "bad_pointer"]);

  const oldE = alarmEvent({ current: false });
  const delE = { ...oldE, version: sha(22), publication: rev(4), publicationIndex: 4, current: true, operation: "delete", source: null, predecessor: oldE.version };
  const delP = normalOpportunities(alarmInput(
    [oldE, delE],
    [alarmState(oldE, { applicability: "unknown", diagnosis: "unknown", reason: "alarm_context_unknown" }), alarmState(delE, { identityBasis: "predecessor", applicability: "inactive", diagnosis: "not_applicable", reason: "alarm_inactive" })],
    [disposition(delE)],
  ));
  assert.deepEqual([delP.items.find(i => i.version === delE.version).status, delP.items.find(i => i.version === oldE.version).status, delP.state], ["reconciled", "pending", "unknown"]);

  const actE = alarmEvent({});
  for (const s of [alarmState(actE), alarmState(actE, { diagnosis: "covered" }), alarmState(actE, { applicability: "superseded", diagnosis: "not_applicable", successorOccurrenceId: `alarm-${sha(92)}`, reason: "alarm_superseded" })]) {
    const p = normalOpportunities(alarmInput([actE], [s]));
    assert.deepEqual([p.items[0].status, p.items[0].reason], ["pending", "absent"]);
    assert.deepEqual(p, normalOpportunities(alarmInput([actE], [s])));
  }
  const emptyP = normalOpportunities(alarmInput([actE], []));
  assert.deepEqual([emptyP.items[0].status, emptyP.alarmStates.length, emptyP.alarmStates[0].occurrenceId], ["unknown", 1, null]);
  assert.deepEqual(normalOpportunities(alarmInput([], [])).alarmStates, []);
  assert.equal(Object.hasOwn(normalOpportunities(input()), "alarmStates"), false);
});
