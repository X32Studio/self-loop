// D-0014, D-0015, D-0052
export const CI_WORDS = ["success", "failure", "pending", "unknown", "absent"];

export function parseRequired(spec) {
  const i = typeof spec === "string" ? spec.indexOf("/") : -1;
  if (i <= 0 || i === spec.length - 1) throw new Error(`required check "${spec}" must be app/name (e.g. github-actions/verify or codebuild/my-project)`);
  return { app: spec.slice(0, i), name: spec.slice(i + 1) };
}

const NOT_STARTED = "￿";
function later(a, b) {
  if (Number.isInteger(a.id) && Number.isInteger(b.id)) return a.id > b.id;
  return (a.started_at ?? NOT_STARTED) > (b.started_at ?? NOT_STARTED);
}

function latestRun(runs, app, name) {
  let best = null;
  for (const run of runs) {
    if (run.app !== app || run.name !== name) continue;
    if (!best || later(run, best)) best = run;
    else if (!later(best, run) && best.conclusion === "success" && run.conclusion !== "success") best = run;
  }
  return best;
}

export function requiredChecks(runs, required, sha = "") {
  const missing = [];
  const conclusions = {};
  const decided = runs === null ? null : {};
  for (const spec of required) {
    const { app, name } = parseRequired(spec);
    if (runs === null) { missing.push(`${spec}: check runs could not be read`); conclusions[spec] = "unknown"; continue; }
    const run = latestRun(runs, app, name);
    if (!run) { missing.push(`${spec}: never ran${sha ? ` on ${sha.slice(0, 7)}` : ""}`); conclusions[spec] = "absent"; continue; }
    decided[spec] = run;
    conclusions[spec] = run.status === "completed" ? run.conclusion ?? "none" : run.status ?? "unknown";
    if (run.status !== "completed" || run.conclusion !== "success") missing.push(`${spec}: ${run.status}/${run.conclusion ?? "-"}`);
  }
  return { ok: required.length > 0 && missing.length === 0, missing, conclusions, runs: decided };
}

export function ciWord(verdict) {
  if (verdict.ok) return "success";
  const values = Object.values(verdict.conclusions);
  if (values.some(v => ["failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale", "neutral", "skipped", "none"].includes(v))) return "failure";
  if (values.some(v => ["queued", "in_progress", "pending", "waiting", "requested"].includes(v))) return "pending";
  if (values.some(v => v === "unknown")) return "unknown";
  return "absent";
}
