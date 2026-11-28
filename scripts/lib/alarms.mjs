// D-0001, I-0001
import { readFileSync } from "node:fs";
import { DEFAULT_LAYOUT, indexOfTree } from "../records-check.mjs";
import { appendJsonLines, commitRecords } from "./records-commit.mjs";

export const ALARMS = "metrics/alarms.jsonl";
export const stallKey = (phase, since) => `stall:${phase}:${since}`;

export function parseAlarms(text, source = ALARMS) {
  return text.split("\n").filter(Boolean).map((line, i) => {
    let row;
    try { row = JSON.parse(line); } catch (e) { throw new Error(`${source}:${i + 1}: not JSON (${e.message})`); }
    if (!row || typeof row.type !== "string" || typeof row.key !== "string" || typeof row.time !== "string")
      throw new Error(`${source}:${i + 1}: an alarm needs type, key and time`);
    return row;
  });
}

export const currentStall = (rows, phase, since) => rows.findLast(r => r.type === "stall" && r.key === stallKey(phase, since)) ?? null;

export function recordAlarm(records, alarm) {
  const layoutText = readFileSync(DEFAULT_LAYOUT, "utf8");
  const { commit, value } = commitRecords(records, ({ files, read, add, tree }) => {
    const old = read(ALARMS);
    if (parseAlarms(old).some(row => row.key === alarm.key)) return { value: false };
    add(ALARMS, appendJsonLines(old, [alarm]));
    if (files.has("INDEX.md")) {
      const index = indexOfTree(records, tree(), { layoutText });
      if (index !== read("INDEX.md")) add("INDEX.md", index);
    }
    return { message: `alarm: ${alarm.type} ${alarm.key}`, value: true };
  });
  return { recorded: value, commit };
}
