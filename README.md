# Self-Loop v3 (Warp Kernel)

**Deterministic Oracle & Incremental Behavioral Claim Engine for Multi-Agent Software Engineering**

[![Release](https://img.shields.io/github/v/release/X32Studio/self-loop?color=34D399&label=Release)](https://github.com/X32Studio/self-loop/releases/latest)
[![Tests](https://img.shields.io/badge/Tests-192%2F192%20passing-34D399.svg)](./test)
[![License: MIT](https://img.shields.io/badge/License-MIT-E5B869.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.5-34D399.svg)](./package.json)
[![Dependencies](https://img.shields.io/badge/dependencies-0-E5B869.svg)](./package.json)
[![Kernel LOC](https://img.shields.io/badge/kernel-9%2C510%20LOC-0D1117.svg)](./src)

Most multi-agent coding frameworks automate **human bureaucracy** — stage gates, role handoffs, markdown plans, and prose review loops. Once code generation drops near zero cost, throughput and reliability are governed by **verification bandwidth**, **root-cause deduplication**, **semantic merge safety**, and **asymptotic `O(1)` steady-state hygiene across 20,000+ rounds**.

**Self-Loop v3.4 (Warp Kernel)** replaces ceremonial agent pipelines with a **9,510-line, zero-dependency deterministic kernel** (`node:sqlite` WAL + Git `read-tree` / `merge-tree` / `alternates` plumbing). Agents propose Git commits and executable probes; **only the Kernel mints `Receipt`s**. `v3.4` measures and optimizes the three quantities that remain once writing code is free: **verification throughput**, **intent channel bitrate**, and **contract graph width** (`self-loop metrics`).

<p align="center">
  <img src="./assets/architecture-hero.svg" alt="Self-Loop v3 (Warp Kernel) vs Traditional Multi-Agent Swarm" width="100%" />
</p>

---

## Quick Start (Zero-Intrusion First)

### 1. Local Tryout & Reproducible Benchmark (Touches zero global config files)

Requires **Node.js >= 22.5** (uses built-in `node:sqlite` and `node:test`) and **Git**:

```bash
git clone https://github.com/X32Studio/self-loop.git
cd self-loop
npm test            # Runs all 192 kernel, monorepo isolation, 20k-round steady-state, fence, contract & replay tests
npm run benchmark   # Replays the 25-ticket Failure Matrix + OCC + Merge Train suite (~3.6s)
./bin/self-loop check --repo . --docs
```

### 2. Install CLI & Agent Skills (`self-loop` / `warp`)

Installs to `~/.warp-loop`, symlinks `self-loop` (and alias `warp`) into `~/.local/bin`, and installs `SKILL.md` as a sandbox-safe regular file across existing agent skill directories (`~/.claude/skills`, `~/.codex/skills`, `~/.gemini/config/skills`, `~/.agents/skills`).

**Trust guarantee:** By default, `install.sh` **never** modifies `~/.claude/settings.json` or `~/.gemini/config/hooks.json`.

```bash
curl -fsSL https://raw.githubusercontent.com/X32Studio/self-loop/v3.4.0/install.sh | bash
```

> **Upgrading from Self-Loop `v0.9.x`?** Pass `--migrate-v09` to back up (`.v09.bak`) and disarm legacy `v0.9` blocking hooks (`lead-guard.mjs` / `word-gate.mjs`):
> ```bash
> curl -fsSL https://raw.githubusercontent.com/X32Studio/self-loop/v3.4.0/install.sh | bash -s -- --migrate-v09
> ```
> Looking for legacy `v0.9.21`? It remains archived on branch [`v0.9`](https://github.com/X32Studio/self-loop/tree/v0.9).

<p align="center">
  <img src="./assets/benchmark-terminal.svg" alt="Self-Loop v3 25-Ticket Benchmark Terminal" width="100%" />
</p>

---

## Measured `v0.9.21` vs. `v3.4.0` Comparison (Zero Hype, 100% Reproducible)

Every figure below can be verified locally via `npm test`:

| Dimension | Legacy `v0.9.21` ([`v0.9` branch](https://github.com/X32Studio/self-loop/tree/v0.9)) | `Self-Loop v3.4.0` (Warp Kernel) | How to Verify Locally |
| :--- | :--- | :--- | :--- |
| **Production Codebase** | `32,807` LOC across `134` `.mjs` files | **`9,510` LOC** (`9,490` in `15` `src/*.mjs` + `20` in `bin/*`) — **`71.0%` smaller** | `cat bin/* src/*.mjs \| wc -l` |
| **Runtime Dependencies** | `0` npm deps + global JSONL hook chain | **`0` npm deps** (`node:sqlite` WAL + Git plumbing) | `cat package.json` |
| **Agent Calls (25-Ticket Batch)** | `~75+` serial stage calls (`Frame -> Actor -> Critic -> Judge`) | **`10` agent calls (`-86.7%`)** via `MOOT` skip + anchored root-cause clustering | `npm run benchmark` |
| **Monorepo Warm Setup & Deps** | Dirty working-tree leaks or per-probe cold `npm ci` | **Per-entry shadow `node_modules` (zero host `dist/` leak) + projected-`reads` bounded `setup` cache + cold `promote` rebuild** | `node --test test/v33-monorepo-fences-dispatch.test.mjs` |
| **20,000-Round Storage & WAL** | Linear `O(N)` JSONL & log explosion | **`O(1)` bounded history** (red-only witness ring, `K=4` fixed-head receipt cap, 2-segment gzip log rotation & WAL `TRUNCATE`) | `node --test test/v33-track1-oracle-store.test.mjs` |
| **20,000-Round Context & Lead Guard** | Unbounded history; Lead solo-edits `main` | **Commit-pinned `O(B)` file-backed `dispatch` pack (`0` builder tokens in Lead stdout) + zero-SHA `admit` + `denyWrites` fences** | `node --test test/v33-monorepo-fences-dispatch.test.mjs` |
| **No-Progress Token Breaker** | Per-process memory resets on restart | **Persistent SQLite progress-epoch breaker (`19,996/20,000` oscillating retries suppressed at `0` tokens)** | `node --test test/v32-track-b-store-pack-scheduler.test.mjs` |
| **Architecture, Liveness & Docs** | Hardcoded self-check; manual docs drift | **20,000-node iterative Kosaraju SCC + standing `Decision` ratchet + `watch --max-gap-ms` + `docs --check` 0-byte drift** | `npm run check` |
| **Three Physical Limits, Measured** | Not measured; every stage re-verifies from scratch | **`self-loop metrics`: lifetime receipt / OCC zero-retest counters, executable-intent ratio & contract antichain width; one certification session per `promote`; frozen `contract` surfaces enforced at `admit`** | `node --test test/v34-q4-cli-three-quantities.test.mjs` |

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

### 4. Dual-Frontier `OCC + ddmin` Merge Train (`src/train.mjs`)
The kernel maintains two Git pointers (`refs/warp/candidate` and `refs/warp/verified`):
- **Optimistic Concurrency Control (`OCC`):** Each change records its `baseSha`, `reads[]`, `writes[]`, and `contractTouches[]`. If `Candidate Head` advanced since `baseSha` without intersecting `(reads ∪ writes ∪ contracts)`, the kernel performs an in-memory `git merge-tree --write-tree` and fast-lands the commit with **zero re-testing**.
- **Delta-Debugging Promotion (`ddmin`):** When promoting a batch to `Verified Head`, if two file-disjoint commits break a global wire-format or integration invariant together (`A+B` semantic collision), Zeller's `ddmin` isolates the minimal conflicting subset to `QUARANTINE` and promotes all remaining healthy changes in a single verified tree.

### 5. Rigid Physics vs. Flexible Model Judgment (`src/intent.mjs`, `src/debt.mjs`)
- **Rigid where `100%` invariant:** Clean-checkout receipt minting, zero-prose-veto challenges, monotonic repair budgets, CAS frontier updates, and Owner provenance filtering (`isAuthenticOwnerInput`, rejecting subagent envelopes with `0%` false refusal on authentic user directives).
- **Flexible where context-dependent:** Zero `<500`-line file-size blocks or `0`-comment bans that induce brittle code-golfing. Guided instead by the **Ponytail 6-Rung Minimalism Ladder** (`YAGNI -> Reuse repo -> Runtime stdlib -> Native OS -> Existing deps -> Smallest safe diff`) and `< 15ms` whole-repo debt harvesting (`self-loop debt` scans `// shortcut:` and `// lubricate:` tags).

---

## The Three Quantities `v3.4` Measures (`self-loop metrics`)

When a builder's code costs nothing, three physical quantities bound how fast correct software lands. The kernel measures each from its own store and has one mechanism that moves it:

| Quantity | What bounds it | Mechanism | CLI |
| :--- | :--- | :--- | :--- |
| **1. Verification Throughput** | Probe-seconds per verdict; how often a merge must be re-observed | One **certification session** per `promote`: evidence observed cold once answers every later bisection trial whose probes read the same content (`certificationStats.sessionCacheHits`). Receipts (a SQLite trigger), admissions and `OCC` zero-retests are lifetime counters, so retention never erases them | `self-loop promote --json`, `self-loop metrics` |
| **2. Intent Channel Bitrate** | Owner attention: how much of what the owner decided is enforced by something that runs | `intent reconcile` turns disagreeing interpretations into **one ranked A/B question** while work continues on an `assumed` card; `intent resolve --choice A\|B\|reject` takes **one owner bit**, binds it to probes / `denyWrites` fences and retires the claims built only on the rejected reading | `self-loop intent reconcile`, `self-loop intent resolve` |
| **3. Contract Graph Width** | The widest antichain of the claim DAG: how many slices can build at once | `contract freeze` pins a commit's exported surface so consumers stop waiting for the provider (`after` edges become `contracts`). `admit` refuses an unauthorized change of a frozen surface as `contract-drift` (**before any probe runs** while the candidate head is the builder's base, else on the merged tree); the provider (`--allow-contract-update`) re-pins it and concurrent consumers are re-verified | `self-loop contract freeze\|verify\|list`, `self-loop wave` |

```bash
self-loop contract freeze --id C-WIRE --owns packages/contracts/src     # pin the exported surface of the candidate head
self-loop fix --id WORK-OPS  --probe "npm test -w @acme/ops"  --contracts C-WIRE   # builds in parallel with ...
self-loop fix --id WORK-VARA --probe "npm test -w @acme/vara" --contracts C-WIRE   # ... this one: width 2, not a chain
self-loop intent reconcile --word W-12 --text "<owner's words>" --file interpretations.json   # -> one A/B question
self-loop intent resolve --id D-<assumed> --word W-13 --text "<owner's answer>" --choice B --probes P-RETRY
self-loop metrics --json   # { verificationThroughput, intentBitrate, contractGraphWidth }
```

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

## Strict Forward-Only Architecture (`9,510` LOC · `WARP CHECK: CLEAN`)

Enforced in `< 50ms` via `./bin/self-loop check --repo . --docs` (6 execution groups `L0..L5` organized into 4 conceptual tiers, zero circular or upward imports, 0-byte generated contract drift):

| Layer | Modules | Responsibility |
| :--- | :--- | :--- |
| **`L0` Foundation** | `src/schema.mjs`, `src/store.mjs` | Canonical SHA-256 evidence keys, zero-veto types, `node:sqlite` WAL store, CAS frontiers, monotonic `budget = 1` FSM, crash-safe leases |
| **`L1` Graph & Intent** | `src/graph.mjs`, `src/intent.mjs`, `src/pack.mjs`, `src/risk.mjs`, `src/debt.mjs` | Multi-language import/export dependency cones, Owner-origin envelope filter, differential A/B reconciliation, 70/30 holdout context packs, 0-LLM risk router, shortcut harvester |
| **`L2` Oracle & Matrix** | `src/probe.mjs`, `src/twin.mjs`, `src/strength.mjs`, `src/cluster.mjs` | Clean-index Git probe observer, content-addressed receipt cache, boundary twin recorder/replayer, cone mutation kill-rate scorer, `Failure Matrix` root-cause clustering & collateral sweep |
| **`L3` Train & CLI** | `src/train.mjs`, `src/runners.mjs`, `src/scheduler.mjs`, `src/cli.mjs` | Read/write-set `OCC` fast admission, `ddmin` fault-isolating `Verified Head` train, detached `git worktree` pool, K-way Arena selector, `self-loop` / `warp` CLI |

Full module signatures and seam contracts are documented in [`ARCHITECTURE.md`](./ARCHITECTURE.md) and agent skill instructions in [`SKILL.md`](./SKILL.md).

---

## License

Released under the [MIT License](./LICENSE).
