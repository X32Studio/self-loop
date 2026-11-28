// D-0014, D-0015
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const scripts = dirname(dirname(fileURLToPath(import.meta.url)));

export const shell = value => {
  const text = String(value);
  return /^[\w@%+=:,./-]+$/.test(text) ? text : "'" + text.replaceAll("'", "'\"'\"'") + "'";
};
export const command = (...args) => args.map(shell).join(" ");
export const node = (script, ...args) => command("node", join(scripts, script), ...args);
export const env = (name, reason) => '"${' + name + ':?' + reason + '}"';

export function evidencePrefix(records, dir, gate, sha, taken = new Set()) {
  const prefix = join("evidence", typeof dir === "number" ? String(dir).padStart(4, "0") : dir, `${gate}-${sha.slice(0, 12)}`);
  const used = path => existsSync(join(records, path)) || taken.has(path);
  const usedFolder = path => existsSync(join(records, path)) || [...taken].some(p => p.startsWith(`${path}/`));
  let n = 1;
  while (used(`${prefix}-${n}.json`) || used(`${prefix}-${n}.log.gz`) || usedFolder(`${prefix}-${n}`)) n++;
  return join(records, `${prefix}-${n}`);
}

export const gatherCommand = ({ repo, remote, sha, require, out }) =>
  node("ci-green.mjs", "--repo", repo, "--remote", remote, "--sha", sha) + (out ? " --out " + shell(out) : "")
  + " --require " + (require?.length ? shell(require.join(",")) : env("REQUIRED_CHECKS", "set the required app/name list"));
