// D-0015, design/version-tip.md#the-one-reading-and-the-receipt-that-keeps-it
import "./unbind-git.mjs";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { ciGreen } from "./ci.mjs";
import { evidencePrefix, gatherCommand } from "./commands.mjs";

export function gatesOf(cfg) {
  const { remote = "origin", require } = cfg?.gates ?? {};
  const listed = Array.isArray(require) ? require : typeof require === "string" ? require.split(",") : [];
  const checks = listed.map(spec => String(spec).trim()).filter(Boolean);
  return { remote, require: checks.length ? checks : null };
}

export function recordsLoop(records) {
  const config = join(records, "loop.json");
  if (!existsSync(config)) return null;
  let cfg;
  try { cfg = JSON.parse(readFileSync(config, "utf8")); } catch (e) { throw new Error(`${config}: ${e.message}`); }
  if (cfg === null || typeof cfg !== "object" || typeof cfg.product !== "string" || !cfg.product.trim())
    throw new Error(`${config} names no product, so no push destination to read CI in`);
  return {
    config,
    product: resolve(records, cfg.product),
    phase: cfg.phase,
    branch: typeof cfg.branch === "string" && cfg.branch.trim() ? cfg.branch.trim() : null,
    ...(Object.hasOwn(cfg, "ssot") ? { ssot: cfg.ssot } : {}),
    ...gatesOf(cfg),
  };
}

const real = realpathSync.native;

function realFile(file) {
  try { return real(file); } catch {}
  if (lstatSync(file, { throwIfNoEntry: false })) throw new Error(`${file} is a link to nothing`);
  return join(real(dirname(resolve(file))), basename(file));
}

export function ledgerRecords(file, ledger) {
  const path = realFile(file);
  let top = null;
  try {
    top = real(execFileSync("git", ["-C", dirname(path), "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
  } catch {}
  return { path, records: top && path === join(top, ...ledger.split("/")) ? top : null };
}

export function readCi(loop, sha) {
  try { return ciGreen({ repo: loop.product, remote: loop.remote, sha, require: loop.require }); }
  catch (e) { return { forge: null, host: null, repository: null, sha, ci: "unknown", ok: false, error: e.message }; }
}

export const readingCause = reading => reading.error ?? reading.missing?.join("; ") ?? reading.ci;

const readCommand = (loop, sha) => gatherCommand({ repo: loop.product, remote: loop.remote, sha, require: loop.require });

// design/version-tip.md#the-one-reading-and-the-receipt-that-keeps-it
export const notGreen = (what, loop, sha, reading) => `${what} needs CI success on ${sha}; it is ${reading.ci}` + (reading.ci === "unknown"
  ? `: the CI could not be read (${readingCause(reading)}); read it with: ${readCommand(loop, sha)}`
  : ` (${readingCause(reading)})`);

export function saveReceipt(records, round, reading) {
  for (;;) {
    const folder = evidencePrefix(records, round, "ci", reading.sha);
    mkdirSync(dirname(folder), { recursive: true });
    try { mkdirSync(folder); } catch (e) { if (e.code === "EEXIST") continue; throw e; }
    const path = join(folder, "receipt.json");
    writeFileSync(path, `${JSON.stringify(reading, null, 2)}\n`, { flag: "wx" });
    return relative(records, path).split(sep).join("/");
  }
}

export function rowReceiptProblem(row, read) {
  const sha = row.tip ?? row.commit;
  const text = read(row.ciReceipt);
  if (text === null) return `round ${row.round} names ${row.ciReceipt}, which the records do not hold`;
  let receipt;
  try { receipt = JSON.parse(text); } catch { return `round ${row.round}: ${row.ciReceipt} is not a readable CI receipt`; }
  if (receipt?.sha !== sha || receipt.ci !== "success" || receipt.ok !== true)
    return `round ${row.round} is CONVERGED on ${sha}, but ${row.ciReceipt} is not a green reading of it (${receipt?.ci} for ${receipt?.sha})`;
  return null;
}
