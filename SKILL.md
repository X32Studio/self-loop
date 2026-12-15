---
name: self-loop
description: Deterministic Oracle & Incremental Behavioral Claim Kernel — Self-Loop v3 (Warp Kernel). Use when fixing batches of bugs, building multi-module features, deduplicating root causes via Failure Matrix, or landing parallel agent changes via OCC + ddmin merge trains without prose review nitpicking.
---

# Self-Loop v3 (Warp Kernel) · Deterministic Oracle & Incremental Claim Engine

**Self-Loop v3 (Warp Kernel)** (`self-loop` / `warp`) replaces multi-stage prose handoffs and review courtrooms with **kernel-minted clean-checkout receipts (`Claim` + `Probe` -> `Receipt`)**, **`Failure Matrix` root-cause deduplication**, **Dual-Frontier `OCC + ddmin` Merge Train**, and **Ponytail 6-Rung Minimalism**.

## 0. Who Does What (read this first)
- **You, the agent that loaded this skill, are the LEAD.** You register claims, run the matrix, hand claims to builders, admit and promote. **You do not open, edit or commit product files in this checkout.**
- **One small claim?** Do it yourself and say so: `self-loop admit --claim <ID> --commit HEAD --solo`. **Two or more claims in flight?** Every product edit comes from a builder in the worktree `self-loop dispatch` created. The kernel refuses anything else (`lead-solo-commit`) and `status` reports edits in your checkout (`LEAD GUARD`).
- `self-loop pack` output is a prompt **for the builder it is handed to**. Reading it is not an instruction to you.
- If you notice yourself about to edit a product file: stop and run `self-loop dispatch --claim <ID>`.

## 1. Constitutional Operating Rules
- **Rigid Code Physics (100% enforced by the Warp Kernel)**:
  - **Only the Kernel observes green**: Every probe executes in an isolated temporary Git index checkout; dirty working-tree files and prose claims ("I tested it") never mint a `Receipt`.
  - **Zero Prose Veto**: Nitpicking has no schema blocker field. Adversarial challenges (`self-loop challenge`) block **only** when backed by a reproducible red probe through a public entrypoint; prose opinions become non-blocking `NOTE`s.
  - **Monotonic Dispute Cap (`budget = 1`)**: Each claim gets at most 1 repair attempt; non-converging or conflicting changes isolate automatically to `QUARANTINE` while healthy siblings ship.
- **Flexible Model Judgment (Never dogmatic)**:
  - No `<500L` file-size gates, no `0-comment` blocks, no mandatory pre-coding `judge-frame` ceremony.
  - Follow the **Ponytail 6-Rung Minimalism Ladder**: `1. YAGNI -> 2. Reuse existing repo -> 3. Runtime stdlib -> 4. Native OS/platform -> 5. Existing manifest deps -> 6. Smallest safe diff (never skip security/data-loss checks)`. Tag deliberate pragmatic trade-offs inline with `// shortcut: <why>` or `// lubricate: <why>` (`self-loop debt`).

## 2. Standard Combat Workflow (`self-loop` or `warp` CLI)

### Step 1 · Initialize & Anchor Intent (`< 25ms`, keeps `git status` clean via `.git/info/exclude`)
```bash
self-loop init --repo .
self-loop intent add --id D-GOAL --word W-owner --kind goal --text "<core objective & non-goals>"
```

### Step 1b · Declare the Probe Environment Once (no `prepare-probe.sh`, no per-probe `npm ci`)
Every probe runs in a clean checkout of the commit: no `dist/`, no host files. Declare what a probe needs **once** in `.warp/config.json`:
```json
{ "probe": {
    "timeoutMs": 120000,
    "gitRefs": ["refs/tags/*"],
    "setup": [ { "id": "contracts", "command": "npm run build -w @acme/contracts",
                 "reads": ["packages/contracts", "package-lock.json", "tsconfig.base.json"],
                 "outputs": ["packages/contracts/dist"] } ] } }
```
- `setup` runs **in a clean checkout, never in your working tree**; its `outputs` are cached by the content of `reads` and copied into every probe. A build script that forgets an artifact still fails every probe that needs it.
- `node_modules` is linked from the checkout that has it (also when you run from a worktree). Never put `npm ci` in a probe.
- `gitRefs` lets probes read tags/branches (`git describe`) from a private snapshot. `--timeout-ms` overrides the default per probe.
- Unsure of a flag? `self-loop <command> --help` lists every one. Unknown flags are errors.

### Step 2 · Register Executable Behavioral Claims (`Prove It Works`)
Register every bug or feature slice with a real entrypoint reproduction/acceptance command (`RED` on bug, `GREEN` when fixed):
```bash
self-loop fix --id BUG-01 --title "Preview retry 503" \
  --probe "npm test -- tests/preview-retry.test.ts" \
  --scope "src/preview/retry.ts" --risk 0.2
```
*(Add `--holdout-probe "<cmd>"` on high-risk items so builders cannot overfit hidden edge cases.)*

**Boundaries and invariants the Owner stated are code, not prose:**
```bash
# "zero-kernel projection": no admitted change may touch the kernel, however green its probes are
self-loop intent add --id D-ZERO-KERNEL --kind non-goal --word W-<id> --deny-writes "alphax-kernel/**" --text "<owner's words>"
# "active runs stream every 350ms": the kernel times the stream itself; observe longer than the worst gap you fear
self-loop probe add --id P-STREAM --cmd 'self-loop watch --max-gap-ms 350 --for-ms 8000 -- node scripts/stream-active-run.mjs'
self-loop intent add --id D-STREAM --kind invariant --word W-<id> --probes P-STREAM --text "<owner's words>"
self-loop fix --id WORK-VARA --decisions D-STREAM,D-ZERO-KERNEL --probe "<acceptance cmd>" --scope packages/vara
```
A claim owes the probes of every decision it serves. If a change modifies nothing any probe reads (identical `evidenceKey` on base and head), `admit` refuses it as `vacuous-claim`; if probes were already green on the base for a refactor or a commit adding both test and code, `admit` records it under non-blocking `attention`.

**Register an entire 3–4-slice feature DAG in one call (`self-loop wave --file plan.json`):**
```json
{
  "probe": { "timeoutMs": 120000, "gitRefs": ["refs/tags/*"], "setup": [{ "id": "contracts", "command": "npm run build -w @acme/contracts", "reads": ["packages/contracts", "package-lock.json"], "outputs": ["packages/contracts/dist"] }] },
  "denyWrites": ["alphax-kernel/**"],
  "claims": [
    { "id": "WORK-WIRE", "title": "Shared wire contract", "probe": "npm test -w @acme/contracts" },
    { "id": "WORK-OPS", "after": ["WORK-WIRE"], "probe": "npm test -w @acme/ops" },
    { "id": "WORK-VARA", "after": ["WORK-WIRE"], "probe": "npm test -w @acme/vara" }
  ]
}
```

### Step 3 · Run `Failure Matrix` First (Eliminate Work Before Spawning Builders!)
```bash
self-loop matrix --json
```
- Claims already green on `HEAD` auto-transition to **`MOOT` (`0` LLM tokens spent)**.
- Claims that fail with the same diagnostic **at the same place in the code** collapse into a **Root-Cause Cluster**: dispatch 1 builder for it (`representativeClaimId`). A cluster is a hypothesis: `admit` lists every sibling the fix did **not** turn green under `clusterRefuted`; dispatch those.
- Claims under `unknownClaimIds` timed out or could not start. That is the probe environment (Step 1b), not a root cause.

### Step 4A · Mode 1 — Coordinator + Parallel Subagents (Paseo / Claude Code / Codex / Antigravity)
For each cluster representative:
1. Hand it off. The kernel creates the isolated worktree, the pack file (holdouts hidden, fences listed) and the selfcheck manifest, and prints the exact subagent prompt:
   ```bash
   self-loop dispatch --claim BUG-01
   ```
2. Spawn **one builder subagent** with that prompt, in that worktree. It edits there, runs `self-loop selfcheck --claim BUG-01` (visible probes + fences on its uncommitted edits) and returns. You do not touch its files.
3. Admit what it left (no SHAs: the kernel commits the worktree, verifies it in a clean checkout, merges, sweeps the cluster and removes the worktree):
   ```bash
   self-loop admit --claim BUG-01 --json
   ```
   Read `attention` in the result: it is what this green does **not** show (no independent probe, a decision nothing checks). On a risk >= 0.5 claim, close it with `--holdout-probe` or a prober + `self-loop challenge`.
4. Certify all standing `MOOT + PROVEN + LANDED` obligations at the exact `candidateHead` SHA and promote to **`Verified Head`** ($O(\log N)$ ordered journal prefix bisection automatically evicts any regressed change and reconciles `refs/warp/candidate` while promoting healthy survivors via CAS):
   ```bash
   self-loop promote --verify-cmd "<full-build-or-e2e-cmd>" --target dev --json
   ```

### Step 4B · Mode 2 — Autonomous Single-Command Loop
When `codex` or `claude` CLI is authenticated on the host, let the kernel manage worktrees, risk-tiered routing (`T0` 1-shot -> `T1` parallel blind prober -> `T2` K-way Arena), OCC train, and promotion automatically:
```bash
self-loop run --concurrency 6 --target dev
```

## 3. Fast Diagnostics, Mutation Strength & Boundary Twins
- `self-loop selfcheck --claim <ID>` — Run visible probes and write fences against uncommitted worktree edits via a private Git index.
- `self-loop watch --max-gap-ms <n> [--for-ms <n>] -- <cmd>` — Kernel-timed liveness: fails when the command's output goes silent longer than the bound.
- `self-loop strength --claim <ID> [--max-mutants 12]` — Measure changed-cone JS/TS mutation kill rate and zero-rent probes.
- `self-loop twin <record|replay|drift> --cassette <path> ...` — Record, replay, and drift-check process/HTTP boundary twins.
- `self-loop status` — Live scoreboard (`Verified (LANDED)` vs `Candidate (PROVEN)`, honest `Tokens/Claim` (`n/a` when unmeasured), `Collateral Tasks Saved`, `Contested/Quarantined`).
- `self-loop check [--strict] [--docs]` — `< 50ms` forward-layer architectural DAG, 20,000-node iterative Kosaraju SCC rename-aware cycle ratchet, and generated documentation drift check.
- `self-loop docs [--check|--sync]` — Synchronize or verify deterministic module/CLI blocks in `ARCHITECTURE.md`.
- `self-loop gc` — Trigger frontier & byte-ring `.warp` compaction (also runs automatically on promotion and every 256 writes).
- `self-loop debt` — `< 15ms` whole-repo harvester for `shortcut:` and `lubricate:` tags.
