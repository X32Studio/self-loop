# Self-Loop v3.5 (Warp Kernel)

**Verify the merge. Isolate conflicts. Ship the changes that still pass.**

[![Release](https://img.shields.io/github/v/release/X32Studio/self-loop?color=34D399&label=Release)](https://github.com/X32Studio/self-loop/releases/latest)
[![Fast tests](https://img.shields.io/badge/Fast_tests-231-34D399.svg)](./test)
[![20k soak tests](https://img.shields.io/badge/20k_soak_tests-6-34D399.svg)](./test/soak)
[![License: MIT](https://img.shields.io/badge/License-MIT-E5B869.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.5-34D399.svg)](./package.json)
[![Dependencies](https://img.shields.io/badge/dependencies-0-E5B869.svg)](./package.json)
[![Kernel LOC](https://img.shields.io/badge/kernel-10%2C743%20LOC-0D1117.svg)](./src)

**Two agents pass every unit test in separate worktrees.** Merge their commits and the cache writer sends a format the reader can’t read. Now imagine spending 20 minutes bisecting across a lockfile upgrade. Give 25 bug reports to 25 agent loops and they can chase the same three root causes in parallel. After 100 waves, duplicate helpers pile up, context bloats and fossilized tests block refactors.

Most multi-agent frameworks automate **human bureaucracy** with role prompts, stage gates, Markdown plans and review by argument. As the cost of generating code approaches zero, what limits how fast you can ship and how long you can keep shipping? We track **Four First-Principles Physical Quantities (4Q)** — **(1) Verification Throughput**, **(2) Intent Channel Bitrate**, **(3) Contract Graph Width** and **(4) Full-Lifecycle Cleanliness**.

**Self-Loop v3.5 (Warp Kernel)** is a **10,743-line, zero-dependency deterministic kernel** built on `node:sqlite` in WAL mode and Git’s `read-tree`, `merge-tree` and `alternates`. Agents propose commits and executable probes. **Only the kernel mints `Receipt`s in clean, isolated checkouts.** An agent’s “green” can’t advance a commit, and a prose objection can’t block it. Run `self-loop status` for the 4Q summary or `self-loop metrics` for the breakdown.

<p align="center">
  <img src="./assets/architecture-hero.svg" alt="Self-Loop v3.5 compares four costs of parallel development with clean verification, focused context, frozen contracts and probe retirement" width="100%" />
</p>

---

## Quick Start

### 1. Run from a checkout

Requires **Node.js >= 22.5** (uses built-in `node:sqlite` and `node:test`) and **Git**:

```bash
git clone https://github.com/X32Studio/self-loop.git
cd self-loop
npm test            # 231 fast tests across 23 files
npm run test:soak   # 6 steady-state tests at 20,000 rounds each
npm run benchmark   # Replay the 25-ticket batch
./bin/self-loop check --repo . --strict --docs
```

In the [scripted 25-ticket replay](./test/e2e-replay-benchmark.test.mjs), 15 reports share three root causes. The kernel skips 4 already-fixed tickets, promotes 19 and isolates 2 incompatible cache changes. The replay used **10 agent calls** (86.7% fewer than the estimated 75-call baseline). The 20-minute stall and 100-wave backlog illustrate the risks. The [lockfile tests](./test/v35-c1-throughput-isolation.test.mjs) and [cleanup tests](./test/v35-c3-lifecycle-cleanliness.test.mjs) exercise the safeguards.

### 2. Install the CLI and agent skills

```bash
curl -fsSL https://raw.githubusercontent.com/X32Studio/self-loop/main/install.sh | bash
```

The installer checks out `main` in `~/.warp-loop` and links `self-loop` and `warp` into `~/.local/bin`. It copies the skill into existing agent environments and marks the `warp` alias for explicit invocation so agents discover one skill. By default it leaves global hook settings unchanged.

<p align="center">
  <img src="./assets/benchmark-terminal.svg" alt="Self-Loop v3.5.0 test results, 25-ticket replay and four metrics for a fresh checkout" width="100%" />
</p>

---

## Self-Loop v3.5 (Warp Kernel) · Four First-Principles Quantities & Verified Capabilities

Run these commands from the repository root. The first four rows use test fixtures so you can reproduce the behavior even with an empty local store.

| Quantity or capability | What to check | Reproduce locally |
| :--- | :--- | :--- |
| **1. Verification Throughput** | `verificationThroughput` reports probes per second of probe time, median duration and the share of admissions needing no retest. Promotion reuses evidence for unchanged inputs. | `node --test test/v34-q1-*.test.mjs test/v35-c1-*.test.mjs` |
| **2. Intent Channel Bitrate** | `intentBitrate` counts live decisions backed by probes or write fences. Conflicting interpretations produce a ranked A/B question for the owner. | `node --test test/v34-q2-*.test.mjs test/v35-c2-*.test.mjs` |
| **3. Contract Graph Width** | `contractGraphWidth` shows peak parallel width, critical path depth and serial bottlenecks. Frozen exports let consumers build alongside providers. | `node --test test/v34-q3-*.test.mjs` |
| **4. Full-Lifecycle Cleanliness** | `cleanliness` tracks claims linked to decisions or contracts, probe tiers, duplicates, unused exports and obsolete command examples. | `node --test test/v35-c3-*.test.mjs test/v35-c4-*.test.mjs` |
| Context compilation | Inspect the definition, callers and obligations for a symbol. | `./bin/self-loop where compileContextPack --json` |
| Consolidation | Review cleanup proposals and check that `cleanliness.deadDocCommandCount` is zero. | `./bin/self-loop consolidate --json` |
| Runtime | **10,743 LOC** across 15 source modules (**10,723 LOC**) and two launchers (20 LOC). | `cat bin/* src/*.mjs \| wc -l` and `cat src/*.mjs \| wc -l` |
| Dependencies | Zero npm runtime dependencies. The kernel uses built-in `node:sqlite` and Git. | `cat package.json` |
| Fast suite | 231 tests across 23 files, including the 25-ticket replay and 400-round checks. | `npm test` |
| Soak suite | CI repeats the six steady-state checks at 20,000 rounds each to verify dispatch limits, retention, prefix stability and cache cost. | `npm run test:soak` |
| Architecture and generated docs | Check import layers and require zero bytes of drift in generated blocks. | `./bin/self-loop check --repo . --strict --docs` |

---

## Five Core Kernel Mechanisms

### 1. Kernel-Minted Clean-Index Receipts (`src/probe.mjs`)
Agents cannot self-report `"tests passed"`, and dirty untracked workspace files cannot spoof a passing check. When evaluating a commit, the kernel materializes the exact Git tree via a throwaway temporary index (`git read-tree` + `checkout-index`), executes the public-surface probe in its own process group, and caches the `Receipt` under a **content-addressed input-closure SHA-256** (`sub-millisecond` cache hit whenever a probe's read cone is unchanged). Probes that flip outcome on identical input closures are automatically quarantined as flaky.

### 2. Failure Matrix & Collateral Root-Cause Sweep (`src/cluster.mjs`)
Before spawning any coding agent, `self-loop matrix` runs registered reproduction probes against `HEAD`:
- **Already green on `HEAD` -> `MOOT` (`0` LLM tokens spent).**
- **Shared failure signature + overlapping dependency cone -> 1 Root-Cause Cluster.** Only one builder is dispatched for the cluster representative; when its patch is admitted (`self-loop admit`), the kernel sweeps sibling probes and closes collateral tickets automatically.

### 3. Zero-Prose-Veto, 70/30 Holdout Probes & Risk Pricing (`src/schema.mjs`, `src/pack.mjs`, `src/risk.mjs`)
- **Nitpicking is unrepresentable:** The `Challenge` schema contains no prose veto field. An adversarial reviewer (`self-loop challenge`) can `BLOCK` a candidate **only** by submitting an executable public-surface probe that fails on the candidate commit (confirmed on immediate re-run). Text-only style preferences are recorded as non-blocking `NOTE`s.
- **70/30 Holdout Blindness:** Probes marked `holdout: true` are mechanically stripped from `builder` context packs (`self-loop pack --role builder`) and evaluated only by the kernel, catching hardcoded special-casing (`overfitDetected`).
- **0-LLM Risk Router & Monotonic `budget = 1`:** `risk = cone × irreversibility × (1 − strength) × ambiguity` routes low-risk claims to **`T0_DIRECT`** (1-shot builder, 0 Critic calls), medium-risk to **`T1_BLIND_PROBE`**, and high-risk or failed claims to **`T2_ARENA`** (multi-candidate race including a subtraction/lubrication candidate). Every claim has `repairBudgetRemaining <= 1` — endless fix-critic-fix ping-pong cannot occur in the state machine.

### 4. Dual-Frontier Merge Train (`src/train.mjs`)
The kernel maintains two Git pointers (`refs/warp/candidate` and `refs/warp/verified`):
- **Optimistic Concurrency Control (`OCC`):** Each change records its `baseSha`, `reads[]`, `writes[]`, and `contractTouches[]`. If `Candidate Head` advanced since `baseSha` without intersecting `(reads ∪ writes ∪ contracts)`, the kernel performs an in-memory `git merge-tree --write-tree` and fast-lands the commit with **zero re-testing**.
- **Red-set promotion.** `self-loop promote --jobs 4` checks standing obligations in parallel and streams each `TIP FAIL` to stderr immediately. With `--json`, the final result contains the same witnesses in `tipFailures`. The train bisects the admission history for the failing claims (the red set) within the current lockfile epoch. If there is no trustworthy green baseline in that epoch, promotion pauses for environment drift. The kernel checks all applicable obligations on the surviving tip before advancing Verified Head.

### 5. Rigid Physics vs. Flexible Model Judgment (`src/intent.mjs`, `src/debt.mjs`)
- **Rigid where `100%` invariant:** Clean-checkout receipt minting, zero-prose-veto challenges, monotonic repair budgets, CAS frontier updates, and Owner provenance filtering (`isAuthenticOwnerInput`, rejecting subagent envelopes with `0%` false refusal on authentic user directives).
- **Flexible where context-dependent:** Zero `<500`-line file-size blocks or `0`-comment bans that induce brittle code-golfing. Guided instead by the **Ponytail 6-Rung Minimalism Ladder** (`YAGNI -> Reuse repo -> Runtime stdlib -> Native OS -> Existing deps -> Smallest safe diff`) and `< 15ms` whole-repo debt harvesting (`self-loop debt` scans `// shortcut:` and `// lubricate:` tags).

---

## Find affected code and consolidate tests

`self-loop where compileContextPack` locates a symbol and its callers, contracts, claims, probes and decisions. You can also look up a claim or probe ID. Use `--base HEAD` to inspect a commit. Both `self-loop pack` and `self-loop dispatch` compile the scoped imports and consumers into an `@SEAMS` map in the task section, keeping the shared prompt prefix stable.

Each probe has a `tier` (`active | demoted | soak`). Routine promotion checks active probes. Use `self-loop promote --full-sweep` to include demoted and soak probes. The `probe_rent` ledger tracks runs, duration, catches, unique mutant kills and consecutive green promotions.

- **Review a plan** with `self-loop consolidate --json`. It lists unanchored claims, unscoped decisions, probes eligible for demotion and code or documentation cleanup.
- **Demote eligible probes** with `self-loop consolidate --apply`. It only demotes active probes with no live decision binding, no catches and no unique kills after five consecutive green promotions by default. A later catch reactivates a demoted probe.
- **Merge tests** by registering a test-only claim with `self-loop fix --consolidate` or `self-loop claim add --consolidate`. The kill-set dominance gate at `self-loop admit` rejects edits under `src/` or the loss of any mutant kill from the standing probes. Matching the old kill count alone is insufficient.

---

## 60-Second CLI Workflow (`self-loop` or `warp`)

Works seamlessly either with **parallel subagents** (Claude Code, Codex, Gemini/Antigravity, Paseo, Cursor) or as a **standalone autonomous runner**:

```bash
# 1. Initialize per-repo SQLite WAL store (.warp/ is added to .git/info/exclude; git status stays clean)
self-loop init --repo .
self-loop intent add --id D-GOAL --word W-01 --kind goal --text "Stabilize preview retry and auth refresh"

# 2. Register behavioral claims with executable reproduction commands
self-loop fix --id BUG-01 --title "Login token crash" \
  --probe "npm test -- test/auth-login.test.mjs" \
  --holdout-probe "npm test -- test/auth-empty-token.test.mjs" \
  --scope "src/auth.mjs" --risk 0.2

self-loop fix --id BUG-02 --title "Refresh token crash" \
  --probe "npm test -- test/auth-refresh.test.mjs" \
  --scope "src/auth.mjs" --risk 0.2

# 3. Run Failure Matrix FIRST (moots already-fixed bugs; clusters shared root causes)
self-loop matrix --json

# 4A. Subagent / Coordinator Mode: dispatch isolated worktree + file-backed pack, zero-SHA admit, and promote
self-loop dispatch --claim BUG-01
# ... builder subagent edits in the dispatched worktree and runs `self-loop selfcheck --claim BUG-01` ...
self-loop admit --claim BUG-01 --json                       # Harvests worktree commit & auto-sweeps sibling BUG-02!
self-loop promote --verify-cmd "npm test" --target main --json

# 4B. Or run the autonomous multi-worktree scheduler directly
self-loop run --concurrency 6 --target main
```

---

## Strict Forward-Only Architecture

The kernel groups six import layers into four conceptual tiers. Run `./bin/self-loop check --repo . --strict --docs` to verify the graph and generated documentation.

| Layer | Modules | Responsibility |
| :--- | :--- | :--- |
| **`L0` Foundation** | `src/schema.mjs`, `src/store.mjs` | Canonical SHA-256 evidence keys, zero-veto types, `node:sqlite` WAL store, CAS frontiers, monotonic `budget = 1` FSM, crash-safe leases |
| **`L1` Graph & Intent** | `src/graph.mjs`, `src/intent.mjs`, `src/pack.mjs`, `src/risk.mjs`, `src/debt.mjs` | Multi-language import/export dependency cones, Owner-origin envelope filter, differential A/B reconciliation, 70/30 holdout context packs, 0-LLM risk router, shortcut harvester |
| **`L2` Oracle & Matrix** | `src/probe.mjs`, `src/twin.mjs`, `src/strength.mjs`, `src/cluster.mjs` | Clean-index Git probe observer, content-addressed receipt cache, boundary twin recorder/replayer, cone mutation kill-rate scorer, `Failure Matrix` root-cause clustering & collateral sweep |
| **`L3–L5` Train, Scheduler & CLI** | `src/train.mjs`, `src/runners.mjs`, `src/scheduler.mjs`, `src/cli.mjs` | Read/write-set `OCC` fast admission, red-set bisection and `ddmin` fault isolation, detached `git worktree` pool, K-way Arena selector, `self-loop` / `warp` CLI |

Full module signatures and seam contracts are documented in [`ARCHITECTURE.md`](./ARCHITECTURE.md) and agent skill instructions in [`SKILL.md`](./SKILL.md).

---

## License

Released under the [MIT License](./LICENSE).
