// Layer 2 · Recorded process & HTTP boundary twins.
// A cassette is an append-only JSONL file; every line is one canonical, request-hash-keyed
// interaction. Replaying it lets probes exercise a boundary deterministically and offline.
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson, sha256 } from './schema.mjs';

export class TwinMissError extends Error {
  constructor(boundary, request) {
    super(`Twin miss: no recorded interaction for boundary "${boundary}" and request ${canonicalJson(request ?? null)}`);
    this.name = 'TwinMissError';
    this.code = 'TWIN_MISS';
    this.boundary = boundary;
    this.request = request;
  }
}

export class TwinTimeoutError extends Error {
  constructor(boundary, request) {
    super(`Twin fault injection: simulated timeout on boundary "${boundary}"`);
    this.name = 'TwinTimeoutError';
    this.code = 'ETIMEDOUT';
    this.boundary = boundary;
    this.request = request;
  }
}

export function twinRequestKey(boundary, request) {
  if (typeof boundary !== 'string' || boundary.trim() === '') throw new TypeError('Twin boundary must be a non-empty string');
  return sha256(canonicalJson({ boundary: boundary.trim(), request: request ?? null }));
}

function clone(value) {
  return value === undefined ? null : JSON.parse(canonicalJson(value));
}

export function recordTwinInteraction(cassettePath, { boundary, request, response, metadata } = {}) {
  const entry = {
    v: 1,
    key: twinRequestKey(boundary, request),
    boundary: boundary.trim(),
    request: clone(request),
    response: clone(response),
    metadata: metadata === undefined ? undefined : clone(metadata),
  };
  fs.mkdirSync(path.dirname(path.resolve(cassettePath)), { recursive: true });
  fs.appendFileSync(cassettePath, `${canonicalJson(entry)}\n`, 'utf8');
  return entry;
}

export function loadCassette(cassettePath) {
  if (!fs.existsSync(cassettePath)) return [];
  const entries = [];
  const lines = fs.readFileSync(cassettePath, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === '') continue;
    let entry;
    try {
      entry = JSON.parse(lines[i]);
    } catch (err) {
      throw new SyntaxError(`Corrupt twin cassette ${cassettePath} at line ${i + 1}: ${err.message}`);
    }
    // The key is recomputed, never trusted: a hand-edited request cannot answer for another one.
    entries.push({ ...entry, key: twinRequestKey(entry.boundary, entry.request) });
  }
  return entries;
}

function faultApplies(spec, boundary) {
  if (!spec) return false;
  return spec === true || !spec.boundary || spec.boundary === boundary;
}

/**
 * faultInjection:
 *   timeout: true | { boundary?, calls?: number[], every?: number }  (1-based ordinals of matching calls)
 *   reorder: true | { boundary? }   (repeated identical requests answer in adjacent-swapped order)
 * A timed-out call does not consume its recorded response, so a retry receives it.
 */
export function createTwinReplayer(cassettePath, { faultInjection, strict = false } = {}) {
  const entries = loadCassette(cassettePath);
  const queues = new Map();
  for (const entry of entries) {
    if (!queues.has(entry.key)) queues.set(entry.key, { items: [], cursor: 0 });
    queues.get(entry.key).items.push(entry);
  }
  if (faultInjection?.reorder) {
    for (const queue of queues.values()) {
      if (!faultApplies(faultInjection.reorder, queue.items[0].boundary)) continue;
      for (let i = 0; i + 1 < queue.items.length; i += 2) {
        [queue.items[i], queue.items[i + 1]] = [queue.items[i + 1], queue.items[i]];
      }
    }
  }

  const counters = { calls: 0, hits: 0, misses: 0, timeouts: 0, repeats: 0 };
  let timeoutCandidates = 0;

  function shouldTimeout(boundary) {
    const spec = faultInjection?.timeout;
    if (!faultApplies(spec, boundary)) return false;
    timeoutCandidates++;
    if (spec === true) return true;
    if (Array.isArray(spec.calls)) return spec.calls.includes(timeoutCandidates);
    if (Number.isInteger(spec.every) && spec.every > 0) return timeoutCandidates % spec.every === 0;
    return true;
  }

  function replay(boundary, request) {
    counters.calls++;
    const queue = queues.get(twinRequestKey(boundary, request));
    if (!queue) {
      counters.misses++;
      throw new TwinMissError(boundary, request);
    }
    if (shouldTimeout(boundary)) {
      counters.timeouts++;
      throw new TwinTimeoutError(boundary, request);
    }
    if (queue.cursor >= queue.items.length) {
      if (strict) {
        counters.misses++;
        throw new TwinMissError(boundary, request);
      }
      counters.repeats++;
      counters.hits++;
      return clone(queue.items.at(-1).response);
    }
    counters.hits++;
    return clone(queue.items[queue.cursor++].response);
  }

  function stats() {
    let unused = 0;
    for (const queue of queues.values()) unused += queue.items.length - queue.cursor;
    return { ...counters, recorded: entries.length, unused };
  }

  return { replay, stats };
}

/**
 * Re-issues every recorded request against the live boundary and reports where reality has moved.
 * `normalize(response, entry)` may scrub volatile fields (timestamps, request ids) on both sides.
 */
export async function detectTwinDrift({ cassettePath, liveRunner, normalize = (response) => response }) {
  if (typeof liveRunner !== 'function') throw new TypeError('detectTwinDrift requires a liveRunner function');
  const entries = loadCassette(cassettePath);
  const mismatches = [];
  for (const entry of entries) {
    let actual;
    try {
      actual = clone(await liveRunner(entry.boundary, clone(entry.request), entry));
    } catch (err) {
      actual = { liveRunnerError: String(err?.message ?? err) };
    }
    const expected = clone(entry.response);
    if (canonicalJson(clone(normalize(expected, entry))) !== canonicalJson(clone(normalize(actual, entry)))) {
      mismatches.push({ boundary: entry.boundary, request: entry.request, expected, actual });
    }
  }
  return { drifted: mismatches.length > 0, total: entries.length, mismatches };
}
