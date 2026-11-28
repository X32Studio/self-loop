#!/usr/bin/env node
// D-0014, D-0015, D-0052
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { cli, need, parseArgs, UsageError } from "./lib/args.mjs";
import { ciGreen } from "./lib/ci.mjs";

cli(() => {
  const args = parseArgs(process.argv.slice(2));
  need(args, "repo", "sha", "require");
  if ("out" in args) need(args, "out");
  let fetchRuns;
  if (args["from-json"]) {
    const raw = JSON.parse(readFileSync(args["from-json"], "utf8"));
    fetchRuns = (_destination, _sha, _parsedRequired) => (Array.isArray(raw) ? raw : raw.check_runs);
  }
  let result;
  try { result = ciGreen({ repo: args.repo, remote: args.remote || "origin", sha: args.sha, require: args.require.split(","), ...(fetchRuns ? { fetchRuns } : {}) }); }
  catch (e) { throw new UsageError(e.message); }
  if (args["from-json"]) result = { ...result, source: "from-json" };
  const receipt = `${JSON.stringify(result, null, 2)}\n`;
  if (args.out) {
    const file = `${args.out}.json`;
    mkdirSync(dirname(file), { recursive: true });
    try { writeFileSync(file, receipt, { flag: "wx" }); }
    catch (e) {
      if (e.code === "EEXIST") throw new UsageError(`${file} exists; evidence is never overwritten`);
      throw e;
    }
  }
  process.stdout.write(receipt);
  return result.ok ? 0 : 2;
});
