---
name: self-loop
description: Deterministic Oracle & Incremental Behavioral Claim Kernel — Self-Loop v3 (Warp Kernel). Use when fixing batches of bugs, building multi-module features, deduplicating root causes via Failure Matrix, or landing parallel agent changes via OCC + ddmin merge trains without prose review nitpicking.
---

# Self-Loop v3 (Warp Kernel) · Deterministic Oracle & Incremental Claim Engine

**Self-Loop v3 (Warp Kernel)** (`self-loop` / `warp`) replaces multi-stage prose handoffs and review courtrooms with **kernel-minted clean-checkout receipts (`Claim` + `Probe` -> `Receipt`)**, **`Failure Matrix` root-cause deduplication**, **Dual-Frontier `OCC + ddmin` Merge Train**, and **Ponytail 6-Rung Minimalism**.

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

### Step 2 · Register Executable Behavioral Claims (`Prove It Works`)
Register every bug or feature slice with a real entrypoint reproduction/acceptance command (`RED` on bug, `GREEN` when fixed):
```bash
self-loop fix --id BUG-01 --title "Preview retry 503" \
  --probe "npm test -- tests/preview-retry.test.ts" \
  --scope "src/preview/retry.ts" --risk 0.2
```
*(Add `--holdout-probe "<cmd>"` on high-risk items so builders cannot overfit hidden edge cases.)*

### Step 3 · Run `Failure Matrix` First (Eliminate Work Before Spawning Builders!)
```bash
self-loop matrix --json
```
- Claims already green on `HEAD` auto-transition to **`MOOT` (`0` LLM tokens spent)**.
- Remaining claims sharing the same failure signature + dependency cone collapse into **Root-Cause Clusters**. **Dispatch only 1 builder per cluster (`representativeClaimId`)!**

### Step 4A · Mode 1 — Coordinator + Parallel Subagents (Paseo / Claude Code / Codex / Antigravity)
For each cluster representative (in isolated `git worktree`s off `HEAD`):
1. Generate the prompt-cacheable context pack (automatically hides holdout probes and optionally writes `.warp-selfcheck.json` manifest):
   ```bash
   self-loop pack --claim BUG-01 --role builder --manifest
   ```
2. Have the builder subagent fix the root cause in its isolated detached worktree, run dirty-tree verification (`self-loop selfcheck --claim BUG-01` — snapshots edits via a private Git index without mutating `.git/index` or exposing holdouts), and commit (`<fixSha>`).
3. Admit into the **Candidate Train** (merge-first `baseCommit..headCommit` multi-commit integration, clean-checkout verification, transactional `admissions` journal, and cluster collateral sweep — textual rebase conflicts never deduct semantic `repairBudgetRemaining`):
   ```bash
   self-loop admit --claim BUG-01 --base <baseSha> --commit <fixSha> --json
   ```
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
- `self-loop selfcheck --claim <ID>` — Run visible probes against uncommitted worktree edits via a private Git index.
- `self-loop strength --claim <ID> [--max-mutants 12]` — Measure changed-cone JS/TS mutation kill rate and zero-rent probes.
- `self-loop twin <record|replay|drift> --cassette <path> ...` — Record, replay, and drift-check process/HTTP boundary twins.
- `self-loop status` — Live scoreboard (`Verified (LANDED)` vs `Candidate (PROVEN)`, honest `Tokens/Claim` (`n/a` when unmeasured), `Collateral Tasks Saved`, `Contested/Quarantined`).
- `self-loop check [--strict] [--docs]` — `< 50ms` forward-layer architectural DAG, 20,000-node iterative Kosaraju SCC rename-aware cycle ratchet, and generated documentation drift check.
- `self-loop docs [--check|--sync]` — Synchronize or verify deterministic module/CLI blocks in `ARCHITECTURE.md`.
- `self-loop gc` — Trigger frontier & byte-ring `.warp` compaction (also runs automatically on promotion and every 256 writes).
- `self-loop debt` — `< 15ms` whole-repo harvester for `shortcut:` and `lubricate:` tags.
