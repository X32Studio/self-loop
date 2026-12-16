import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../../src/store.mjs';

/** A scratch directory with a store in it; everything is closed and removed after the test. */
export function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-store-'));
  const stores = [];
  t.after(() => {
    for (const store of stores) {
      try { store.close(); } catch { /* already closed by the test */ }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const open = (dir = path.join(root, 'state'), options) => {
    const store = openStore(dir, options);
    stores.push(store);
    return store;
  };
  return { root, open, stateDir: path.join(root, 'state') };
}

export const events = (store) => (fs.existsSync(store.eventsPath) ? fs.readFileSync(store.eventsPath, 'utf8') : '')
  .split('\n').filter(Boolean).map((line) => JSON.parse(line));
export const eventsOf = (store, type) => events(store).filter((event) => event.type === type).map((event) => event.payload);

/** Reads the database behind the store's back, through a connection of its own. */
export function sql(store, query) {
  const db = new DatabaseSync(store.dbPath);
  try {
    return db.prepare(query).all();
  } finally {
    db.close();
  }
}
export const count = (store, table) => Number(sql(store, `SELECT COUNT(*) AS n FROM ${table}`)[0].n);
export const bytes = (file) => fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
export const gunzipEvents = (file) => zlib.gunzipSync(fs.readFileSync(file)).toString('utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
export const consecutive = (list) => list.every((event, i) => i === 0 || event.seq === list[i - 1].seq + 1);
