# Self-Loop v3 (Warp Kernel)

**Deterministic Oracle & Incremental Behavioral Claim Engine for Multi-Agent Software Engineering**

[![Release](https://img.shields.io/github/v/release/X32Studio/self-loop?color=34D399&label=Release)](https://github.com/X32Studio/self-loop/releases/latest)
[![Tests](https://img.shields.io/badge/Tests-114%2F114%20passing-34D399.svg)](./test)
[![License: MIT](https://img.shields.io/badge/License-MIT-E5B869.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.5-34D399.svg)](./package.json)
[![Dependencies](https://img.shields.io/badge/dependencies-0-E5B869.svg)](./package.json)
[![Kernel LOC](https://img.shields.io/badge/kernel-7%2C321%20LOC-0D1117.svg)](./src)

Most multi-agent coding frameworks automate **human bureaucracy** — stage gates, role handoffs, markdown plans, and prose review loops. Once code generation drops near zero cost, throughput and reliability are governed by **verification bandwidth**, **root-cause deduplication**, **semantic merge safety**, and **asymptotic `O(1)` steady-state hygiene across 20,000+ rounds**.

**Self-Loop v3.2 (Warp Kernel)** replaces ceremonial agent pipelines with a **7,321-line, zero-dependency deterministic kernel** (`node:sqlite` WAL + Git `read-tree` / `merge-tree` / `alternates` plumbing). Agents propose Git commits and executable probes; **only the Kernel mints `Receipt`s**.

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
npm test            # Runs all 114 kernel, 20k-round steady-state, liveness, arena & replay tests
npm run benchmark   # Replays the 25-ticket Failure Matrix + OCC + Merge Train suite (~3.6s)
./bin/self-loop check --repo . --docs
```

### 2. Install CLI & Agent Skills (`self-loop` / `warp`)

Installs to `~/.warp-loop`, symlinks `self-loop` (and alias `warp`) into `~/.local/bin`, and links `SKILL.md` into existing agent skill directories (`~/.claude/skills`, `~/.codex/skills`, `~/.gemini/config/skills`, `~/.agents/skills`).

**Trust guarantee:** By default, `install.sh` **never** modifies `~/.claude/settings.json` or `~/.gemini/config/hooks.json`.

```bash
curl -fsSL https://raw.githubusercontent.com/X32Studio/self-loop/v3.2.0/install.sh | bash
```

> **Upgrading from Self-Loop `v0.9.x`?** Pass `--migrate-v09` to back up (`.v09.bak`) and disarm legacy `v0.9` blocking hooks (`lead-guard.mjs` / `word-gate.mjs`):
> ```bash
> curl -fsSL https://raw.githubusercontent.com/X32Studio/self-loop/v3.2.0/install.sh | bash -s -- --migrate-v09
> ```
> Looking for legacy `v0.9.21`? It remains archived on branch [`v0.9`](https://github.com/X32Studio/self-loop/tree/v0.9).

<p align="center">
  <img src="./assets/benchmark-terminal.svg" alt="Self-Loop v3 25-Ticket Benchmark Terminal" width="100%" />
</p>

---

## Measured `v0.9.21` vs. `v3.2.0` Comparison (Zero Hype, 100% Reproducible)

Every figure below can be verified locally via `npm test`:

| Dimension | Legacy `v0.9.21` ([`v0.9` branch](https://github.com/X32Studio/self-loop/tree/v0.9)) | `Self-Loop v3.2.0` (Warp Kernel) | How to Verify Locally |
| :--- | :--- | :--- | :--- |
| **Production Codebase** | `32,807` LOC across `134` `.mjs` files | **`7,321` LOC** (`7,301` in `15` `src/*.mjs` + `20` in `bin/*`) — **`77.7%` smaller** | `cat bin/* src/*.mjs \| wc -l` |
| **Runtime Dependencies** | `0` npm deps + global JSONL hook chain | **`0` npm deps** (`node:sqlite` WAL + Git plumbing) | `cat package.json` |
| **Agent Calls (25-Ticket Batch)** | `~75+` serial stage calls (`Frame -> Actor -> Critic -> Judge`) | **`10` agent calls (`-86.7%`)** via `MOOT` skip + root-cause clustering | `npm run benchmark` |
| **20,000-Round Storage & WAL** | Linear `O(N)` JSONL & log explosion | **`O(1)` bounded history** (red-only witness ring, 2-segment gzip log rotation, watermark + promotion GC & WAL `TRUNCATE`) | `node --test test/v32-track-b-store-pack-scheduler.test.mjs` |
| **20,000-Round Context & Prefix** | Unbounded history starves code prompt | **Commit-pinned `O(B)` pack (`30%` paged prefix at `99.8%` stability + symbol outline + TF-IDF spans)** | `node --test test/v32-track-b-store-pack-scheduler.test.mjs` |
| **No-Progress Token Breaker** | Per-process memory resets on restart | **Persistent SQLite progress-epoch breaker (`19,996/20,000` oscillating retries suppressed at `0` tokens)** | `node --test test/v32-track-b-store-pack-scheduler.test.mjs` |
| **Architecture & Doc Sync** | Hardcoded self-check; manual docs drift | **20,000-node iterative Kosaraju SCC + rename-aware cycle ratchet + `docs --check` 0-byte drift gate** | `npm run check` |
| **Probe Isolation & 3-Valued Train** | Shared `.git` refs; timeouts burn budget | **Private `refs` + `objects/info/alternates` sandbox, 3-valued `PASS/FAIL/UNKNOWN`, oracle pinning & red-first bisect** | `node --test test/v32-track-a-oracle-train.test.mjs` |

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

# 4A. Subagent / Coordinator Mode: compile context pack, admit fix commit via OCC, and promote branch
self-loop pack --claim BUG-01 --role builder
# ... builder commits fix <fixSha> in an isolated git worktree ...
self-loop admit --claim BUG-01 --commit <fixSha> --json     # Auto-sweeps & closes sibling BUG-02!
self-loop promote --verify-cmd "npm test" --target main --json

# 4B. Or run the autonomous multi-worktree scheduler directly
self-loop run --concurrency 6 --target main
```

---

## Strict Forward-Only Architecture (`7,321` LOC · `WARP CHECK: CLEAN`)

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
