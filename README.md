# Self-Loop v5.2

**Verify the merge. Isolate conflicts. Ship the changes that still pass.**

[![Release](https://img.shields.io/github/v/release/X32Studio/self-loop?color=34D399&label=Release)](https://github.com/X32Studio/self-loop/releases/latest)
[![Fast tests](https://img.shields.io/badge/Fast_tests-suite-34D399.svg)](./test)
[![20k soak tests](https://img.shields.io/badge/20k_soak_tests-7-34D399.svg)](./test/soak)
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.14.0-34D399.svg)](./package.json)
[![Dependencies](https://img.shields.io/badge/dependencies-0-E5B869.svg)](./package.json)

**Two agents pass every unit test in separate worktrees.** Merge their commits and the cache writer sends a format the reader can’t read. Now imagine spending 20 minutes bisecting across a lockfile upgrade. Give 25 bug reports to 25 agent loops and they can chase the same three root causes in parallel. After 100 waves, duplicate helpers pile up, context bloats and fossilized tests block refactors.

Most multi-agent frameworks automate **human bureaucracy** with role prompts, stage gates, Markdown plans and review by argument. As the cost of generating code approaches zero, what limits how fast you can ship and how long you can keep shipping? We track **Four First-Principles Physical Quantities (4Q)** — **(1) Verification Throughput**, **(2) Intent Channel Bitrate**, **(3) Contract Graph Width** and **(4) Full-Lifecycle Cleanliness**.

**Self-Loop v5.2** is a **zero-dependency deterministic kernel** built on `node:sqlite` in WAL mode and Git’s `read-tree`, `merge-tree` and `alternates`. Agents propose commits and executable probes. **Only the kernel mints `Receipt`s in clean, isolated checkouts.** An agent’s “green” can’t advance a commit, and a prose objection can’t block it. Run `self-loop status` for the 4Q summary or `self-loop metrics` for the breakdown.

---

## Quick Start

### 1. Run from a checkout

Requires **Node.js >= 22.14.0** (uses built-in `node:sqlite` and `node:test`) and **Git**:

```bash
git clone https://github.com/X32Studio/self-loop.git
cd self-loop
npm test            # Fast unit & combat test suites
npm run test:soak   # 7 steady-state tests at 20,000 rounds each
node --no-warnings --test test/e2e-replay-benchmark.test.mjs   # Replay the 25-ticket batch
./bin/self-loop check --repo . --strict --docs --context
```

In the [scripted 25-ticket replay](./test/e2e-replay-benchmark.test.mjs), 15 reports share three root causes. The kernel skips 4 already-fixed tickets, promotes 19 and isolates 2 incompatible cache changes. The replay used **10 agent calls** (86.7% fewer than the estimated 75-call baseline). The 20-minute stall and 100-wave backlog illustrate the risks. The [lockfile tests](./test/seams-contracts.test.mjs) and [cleanup tests](./test/entropy-lifecycle.test.mjs) exercise the safeguards.

### 2. Install the CLI and agent skills

```bash
curl -fsSL https://raw.githubusercontent.com/X32Studio/self-loop/main/install.sh | bash
```

The installer checks out `main` in `~/.self-loop` and links `self-loop` into `~/.local/bin`. It copies `self-loop` and [`intent-negotiator`](./skills/intent-negotiator/SKILL.md) into existing agent environments (`.agents`, `.claude`, `.codex`, `.gemini/config`, `.pi/agent`) as regular files. By default it leaves global hook settings unchanged.

To install the committed `HEAD` of a local checkout offline, run `./install.sh --local` or set `SELF_LOOP_LOCAL_SRC` to the checkout path. Only the host owner should change hook settings. To migrate and enable the guard in existing Antigravity and Claude Code homes, run the following from the checkout.

```bash
./install.sh --local --migrate-v09 --enable-v3-hooks
```

Migration saves changed files as `hooks.json.v09.bak` and `settings.json.v09.bak`. Use `--disable-v3-hooks` to remove the native guard. The guard blocks direct Git pushes, changes to its host settings and file edits in the orchestrator checkout while a builder worktree is active.

### 3. Negotiate high-impact changes

A foreground host can inspect an utterance before initializing a repository.

```bash
self-loop intent sense --text 'Retry delivery in src/queue.mjs' --route X --claims 2 --json
```

Two claims put this plan on **Path Y** even with advisory X. For a small reversible edit, **Path X** needs no extra step. When the desired outcome is unclear, **Rhythm 2** uses repository evidence to ask one concrete question. Validate a dilemma or a pair of short samples with `self-loop intent probe --file probe.json`.

For Path Y, present the four lines and `#code` from `self-loop intent charter --file charter.json` before registering the wave. Name the intended claim IDs and scope in the charter. Seal the reply using `self-loop intent seal --charter C-JOBS --word OW-7` for a captured Owner word or `--file event.json` for a host signature. A fast-pass appears as **ASSUMED** in `.warp/NORTH_STAR.md`. The Owner can retract it with `self-loop intent resolve --id <decision> --word <word> --text "<reply>" --choice reject`. Use `self-loop intent audit --json` to find unsupported decisions, vacuous probes and fences that match no tracked file.

The installer flag `--enable-v3-hooks` enables the PreToolUse guard. Prompt capture is separate. Only a trusted host should connect UserPromptSubmit to `self-loop hook user-prompt`. It records authentic prompts in a local MAC-protected ledger. The pre-tool guard protects the key, ledger and pinned public key, prevents direct prompt-hook invocation and locks tracked files covered by a pending charter in an enforced repository. These hooks inspect tool requests and cannot sandbox a process running as the same user.

**Portable exports.** Import `createNegotiator` from `self-loop/intent/core` (package export `./intent/core`) for an in-memory host with no Node or Git imports. `self-loop/intent` (`./intent`) also exposes the Node ledger and the three trust tiers. A pinned Ed25519 key selects `host-signed`. A recorded prompt in this repository selects `hmac-same-uid`. An `unenrolled` repository reports unsealed work and allows headless runs. Set `intent.gate` to `enforce` in `.warp/config.json` to require evidence before enrollment.

### 4. Publish a verified branch

```bash
self-loop promote --target main
self-loop push --dry-run main
self-loop push --wait-ci main
```

The default remote is `origin`. Use `--remote <name|url>` to choose another. Pass `--wait-ci` (optional `--ci-timeout-ms <n>`) to poll GitHub Actions on Verified Head after pushing and fail closed with log excerpts + feedback capture if any CI run fails. With no refs, the CLI uses the current branch. From detached HEAD, specify a destination such as `HEAD:main`. Every source must point to Verified Head or an ancestor. Tracked edits and force pushes are refused. To publish multiple existing branches and a tag together, use `self-loop push main v5 v5.2.2` (add `--wait-ci` to gate release sign-off on green CI).

---

## Self-Loop v5.2 · Four First-Principles Quantities & Verified Capabilities

Run these commands from the repository root. The first four rows use test fixtures so you can reproduce the behavior even with an empty local store.

| Quantity or capability | What to check | Reproduce locally |
| :--- | :--- | :--- |
| **1. Verification Throughput** | `verificationThroughput` reports probes per second of probe time, median duration and the share of admissions needing no retest. Promotion reuses evidence for unchanged inputs. | `node --test test/seams-contracts.test.mjs` |
| **2. Intent Channel Bitrate** | `intentBitrate` counts live decisions backed by probes or write fences. Conflicting interpretations produce a ranked A/B question for the owner. | `node --test test/seams-contracts.test.mjs` |
| **3. Contract Graph Width** | `contractGraphWidth` shows peak parallel width, critical path depth and serial bottlenecks. Frozen exports let consumers build alongside providers. | `node --test test/seams-contracts.test.mjs` |
| **4. Full-Lifecycle Cleanliness** | `cleanliness` tracks claims linked to decisions or contracts, probe tiers, duplicates, unused exports and obsolete command examples. | `node --test test/entropy-lifecycle.test.mjs test/cli-lifecycle-court.test.mjs` |
| Context compilation | Inspect the definition, callers and obligations for a symbol. | `./bin/self-loop where compileContextPack --json` |
| Consolidation | Review cleanup proposals and check that `cleanliness.deadDocCommandCount` is zero. | `./bin/self-loop consolidate --json` |
| Dependencies | Zero npm runtime dependencies. The kernel uses built-in `node:sqlite` and Git. | `cat package.json` |
| Fast suite | Fast unit and combat test suites, including the 25-ticket replay and 400-round checks. | `npm test` |
| Soak suite | CI repeats the seven steady-state checks at 20,000 rounds each to verify dispatch limits, receipt and charter retention, replay rejection, prefix stability and cache cost. | `npm run test:soak` |
| Architecture, domains & context | Check import layers, `domains.json` boundaries, generated docs and context hygiene. | `./bin/self-loop check --repo . --strict --docs --context` |

---

## Five Core Kernel Mechanisms

### 1. Kernel-Minted Clean-Index Receipts (`src/probe.mjs`)
Agents cannot self-report `"tests passed"`, and dirty untracked workspace files cannot spoof a passing check. When evaluating a commit, the kernel materializes the exact Git tree via a throwaway temporary index (`git read-tree` + `checkout-index`), executes the public-surface probe in its own process group, and caches the `Receipt` under a **content-addressed input-closure SHA-256** (`sub-millisecond` cache hit whenever a probe's read cone is unchanged). Probes that flip outcome on identical input closures are automatically quarantined as flaky.

Before starting and before finishing work, run `self-loop sweep --repo . --json` in the checkout. Linux work commands also check for detached processes on entry and exit, including failure. Only tagged descendants of an expired task or the command finishing now receive SIGTERM. Inspect `survivors` and `reportOnly` separately. Unknown services stay running. Use `self-loop sweep --dry-run --json` to preview or recheck. Without readable Linux procfs, inspect task records manually.

### 2. Failure Matrix & Collateral Root-Cause Sweep (`src/cluster.mjs`)
Before spawning any coding agent, `self-loop matrix` runs registered reproduction probes against the candidate head by default.
- **Already green** behavioral claims can become `MOOT`. A cleanup claim stays open until the train verifies the change.
- **Shared failure signature + overlapping dependency cone -> 1 Root-Cause Cluster.** Only one builder is dispatched for the cluster representative; when its patch is admitted (`self-loop admit`), the kernel sweeps sibling probes and closes collateral tickets automatically.

### 3. Zero-Prose-Veto, Four-Pillars Blind Review, 70/30 Holdout Probes & Risk Pricing (`src/schema.mjs`, `src/pack.mjs`, `src/risk.mjs`)
- **Four Pillars (First Principles · Modularity · Single Source of Truth · Single Control Plane):** Fail closed on missing or invalid state while preserving raw data; avoid unauthorized compatibility shims or hardcoded test samples; escalate stale standing probes exclusively via `self-loop contest`.
- **Nitpicking is unrepresentable:** The `Challenge` schema contains no prose veto field. An adversarial reviewer (`self-loop challenge`) can `BLOCK` a candidate **only** by submitting an executable public-surface probe that fails on the candidate commit (confirmed on immediate re-run) or a cross-vendor Four-Pillars diff violation (`case-overfit | boundary-coupling | dual-truth | dual-control-plane`) anchored to a real added/modified `<file>:<line>` (capped at 1 repair round before escalating to `CONTESTED`). Text-only style preferences are recorded as non-blocking `NOTE`s. Use `self-loop pack --claim <id> --role reviewer` for a context-blind diff review pack and `self-loop promote --require-review` to enforce cross-vendor coverage.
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

## Verify a cleanup

A subtraction can remove an obsolete implementation and add a larger regression test in the same change. The kernel measures the net token reduction in source, data, documentation and generated files together. A test-only subtraction must reduce total tokens. Formatting changes earn no credit.

```bash
self-loop fix --id OCCAM-B --probe "node --test test/cache.test.mjs" \
  --scope src/cache.mjs,test/cache.test.mjs --subtract --retire 'src/cache.mjs#legacy'
self-loop dispatch --claim OCCAM-B
# After the builder edits the dispatched worktree
self-loop admit --claim OCCAM-B
self-loop promote --json
```

`--retire` accepts comma-separated paths or `path#symbol` targets and implies `--subtract`. Use `--min-tokens` to set a larger reduction or `--bad` to replay a historical failure. Every `OCCAM-` or `OCCAM_` claim and every member of a `"mode": "occam"` wave needs a subtraction, retirement or test consolidation contract.

Check `@FIXTURES` in the pack before writing a new test harness. `self-loop selfcheck` previews the same structural gate as admission. Large new code copies can block both. CSS and migration snapshots can raise alarms without blocking a change. Reserve `--allow-clone` for an intentional fork.

### Inspect a wave

- `self-loop entropy --json` measures the working tree. Add `--commit HEAD` for a pinned census or `--base HEAD~1 --commit HEAD` for a delta.
- When promotion or status reports a due audit, `self-loop audit --json` returns read-only package briefs pinned to Verified Head. Use `--since` to choose the start of the churn interval. Check duplicate blobs, repeated additive changes and opportunities to reuse fixtures.
- `self-loop audit --file findings.json` registers `CUT-*` claims for the pinned head. Use existing visible probe IDs. The kernel rejects stale heads, unknown probes, holdouts and command fields. [The CLI court](./test/cli-lifecycle-court.test.mjs) exercises the complete workflow.

## Find affected code and consolidate tests

`self-loop where compileContextPack` locates a symbol and its callers, contracts, claims, probes and decisions. You can also look up a claim or probe ID. Use `--base HEAD` to inspect a commit. Both `self-loop pack` and `self-loop dispatch` compile the scoped imports and consumers into an `@SEAMS` map in the task section, keeping the shared prompt prefix stable.

Each probe has a `tier` (`active | demoted | soak`). Routine promotion checks active probes (superseded probes are permanently retired even under `--full-sweep`), reuses content-addressed stored `PASS` receipts for unchanged evidence keys (producer-backed setup probes still cold-check once per session), and short-circuits on `UNKNOWN` across all phases or on `FAIL` during `failFast` prefix trials (tip trials collect the full `FAIL` set). Use `self-loop promote --full-sweep` to include demoted and soak probes and ignore stored or session-imported `PASS` receipts. The `probe_rent` ledger tracks only actually executed consumer observations (runs, duration, catches, unique mutant kills and consecutive green promotions).

- **Contested probes & safe worktrees:** `self-loop contest` works from inside a dispatched worktree against the authoritative main store (no shadow `.warp/warp.sqlite`), blocks `promote` until resolved, and preserves dirty/contested worktrees across `dispatch` and `gc`.
- **Reconcile runtime resources** with `self-loop gc --json`. It compacts SQLite, prunes stale managed worktree registrations, reclaims provably dead-owner `/tmp/self-loop-runtime-*` scratch directories, and surfaces unmanaged worktrees and shadow state directories without deleting unmanaged worktrees.
- **Close the upstream loop** with `self-loop feedback report|list|promote-claim|resolve`. Kernel friction (`promote` `UNKNOWN`, `contest`, unmanaged worktrees, shadow state dirs, reclaimed crash scratch) is deduplicated into a durable ACID SQLite inbox (`SELF_LOOP_FEEDBACK_DIR` or `config.json` `feedback.dir` for a shared cross-repo upstream inbox, defaulting to `<stateDir>/feedback/feedback.sqlite`) and surfaced in `status --json` / `metrics --json` under `outcomes`.

- **Review a plan** with `self-loop consolidate --json`. It lists unanchored claims, unscoped decisions, probes eligible for demotion and code or documentation cleanup.
- **Demote eligible probes** with `self-loop consolidate --apply`. It only demotes active probes with no live decision binding, no catches and no unique kills after five consecutive green promotions by default. A later catch reactivates a demoted probe.
- **Merge tests** by registering a test-only claim with `self-loop fix --consolidate` or `self-loop claim add --consolidate`. The kill-set dominance gate at `self-loop admit` rejects edits outside recognized test paths or the loss of any mutant kill from the standing probes. Matching the old kill count alone is insufficient.

---

## 60-Second CLI Workflow (`self-loop`)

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

For independent work, use `self-loop dispatch --ready --json` and give each worker its pack and directory. Dispatch consults receipts without running probes. After builders finish, `self-loop admit --ready --json` verifies shared obligations on the combined tip. Both commands accept `--claims A,B` or `--claim A,B`. A partial admission exits 1. Check `admittedClaimIds` and repair only the rejected or deferred tickets.

---

<details>
<summary>CLI reference generated from the command registry</summary>

<!-- warp:cli-commands -->
- `self-loop init [--repo <dir>] [--timeout-ms <n>] [--git-refs <glob,..>] [--auto-setup]` — Initialize .warp store & auto-detect agent CLIs
- `self-loop fix --id <id> --title "<t>" --probe "<cmd>" [--scope <f,..>] [--decisions <D,..>] [--timeout-ms <n>] [--pin-oracle] [--tier <t>] [--subtract] [--retire <path[#sym],..>] [--bad <sha>] [--min-tokens <n>] [--consolidate] [--mutate <f,..>] [--allow-clone]` — Register bug/feature claim + probe in one step
- `self-loop claim add --id <id> --probes <P,..> [--scope <f,..>] [--decisions <D,..>] [--allow-amend] [--subtract] [--retire <path[#sym],..>] [--bad <sha>] [--min-tokens <n>] [--consolidate] [--mutate <f,..>] [--allow-clone]` — Register or amend a behavioral claim
- `self-loop probe add --id <id> --cmd "<cmd>" [--reads <f,..>] [--timeout-ms <n>] [--git-refs <glob,..>] [--shareable] [--exclusive] [--holdout] [--tier <t>]` — Register an executable probe
- `self-loop retire --id <R> [--claims <id|prefix*,..>] [--probes <id,..>] [--files <glob,..>] [--word <W>] [--text "<t>"]` — Retire claims and probes, and owe the deletion of files: no new claim registers until a claim executes it
- `self-loop intent [sense|probe|charter|seal|audit|add|show|reconcile|resolve] [--route X|R2|Y|FAST] [--charter <C>] [--id <D>] [--word <W>] [--text "<t>"] [--probes <P,..>] [--deny-writes <glob,..>] [--supersedes <D>] [--file <input.json>] [--choice A|B|reject]` — Route requests, lint probes, present and seal charters, audit witnesses and resolve Owner decisions in NORTH_STAR.md
- `self-loop matrix [--base <sha>] [--json]` — Run Failure Matrix: moot fixed bugs & cluster root causes
- `self-loop contract [freeze|verify|list] [--id <C>] [--owns <f,..>] [--depends <C,..>] [--commit <sha>] [--signatures|--no-signatures] [--unfrozen] [--json]` — Freeze, verify & list commit-pinned exported surfaces that let slices build in parallel
- `self-loop wave --file <plan.json>` — Register a whole feature at once: decisions (intent add flags), contracts (contract freeze flags), claims (fix flags + after), probe profile
- `self-loop dispatch (--claim <id> | --claims <ids> | --ready) [--role builder|prober] [--reset]` — Create an isolated builder worktree + pack file and print the hand-off (the lead never edits product files)
- `self-loop pack --claim <id> [--role builder|prober|reviewer] [--commit <sha>] [--base <sha>] [--page <n>] [--json]` — Compile commit-pinned O(B) context pack with its @SEAMS map or context-blind reviewer diff pack (hides holdouts)
- `self-loop where <query> [--base <sha>] [--role builder|prober|reviewer|lead] [--json]` — Locate a symbol, claim or probe in under 150 tokens: definition, callers, contracts, claims/probes & decisions
- `self-loop selfcheck --claim <id> [--manifest <path>]` — Run visible probes on the current worktree via private Git index
- `self-loop strength --claim <id> [--commit <sha>] [--base <sha>] [--max-mutants <n>]` — Measure diff-targeted JS/TS mutation strength
- `self-loop twin record|replay|drift --cassette <path> ...` — Record, replay, and drift-check boundary twins
- `self-loop watch --max-gap-ms <n> [--for-ms <n>] [--min-events <n>] [--require-full-window] -- <cmd>` — Kernel-timed liveness probe: fail when an output stream goes silent longer than the bound
- `self-loop verify --claim <id> [--commit <sha>] [--json]` — Clean-checkout Kernel observation + holdout check
- `self-loop challenge --claim <id> --commit <sha> [--cmd "<cmd>"] [--pillar <p> --evidence "<file>:<line> <why>"]` — Zero-veto adversarial challenge and cross-vendor four-pillars diff adjudication
- `self-loop contest --claim <id> --probe <probeId> --reason "<why>" [--json]` — Escalate a claim conflicting with a standing probe to CONTESTED without spending repair budget
- `self-loop feedback report|list|promote-claim|resolve [--kind <k>] [--title "<t>"] [--summary "<s>"] [--id <fb-id>] [--json]` — Record, inspect, promote or resolve durable upstream kernel feedback issues
- `self-loop admit (--claim <id> | --claims <ids> | --ready) [--commit <sha>] [--base <sha>] [--tokens <n>] [--json]` — Atomic candidate admission via merge-first OCC + collateral sweep
- `self-loop promote [--verify-cmd "<cmd>"] [--verify-timeout-ms <n>] [--target <branch>] [--jobs <n>] [--full-sweep] [--budget-decision <id>] [--json]` — Certify standing obligations in parallel, stream tip failures, isolate the red set & advance Verified Head
- `self-loop push [--remote <name|url>] [--dry-run] [--wait-ci] [--ci-timeout-ms <n>] [--json] [<ref>...]` — Publish only Verified Head certified refs to a Git remote (blocks unpromoted commits, dirty trees & force-pushes)
- `self-loop hook pre-tool|user-prompt [--harness auto|antigravity|claude]` — Record Owner prompts or guard trust files, pending scope, push, hook settings and active dispatches
- `self-loop run [--max-ticks <n>] [--concurrency <k>] [--target <br>]` — Autonomous incremental execution loop
- `self-loop check [--base <sha>] [--commit <sha>] [--strict] [--docs] [--context] [--json]` — Architecture layer DAG, domain boundaries, iterative SCC cycle ratchet, doc sync & context hygiene gate
- `self-loop docs [--check|--sync] [--json]` — Verify or synchronize deterministic generated documentation blocks
- `self-loop gc [--json]` — Trigger bounded frontier & byte-ring .warp compaction
- `self-loop sweep [--dry-run] [--json]` — Stop abandoned Linux task descendants and report ambiguous services in this checkout
- `self-loop entropy [--base <sha>] [--commit <sha>] [--json]` — Measure token mass, clones and structural debt, or changes since a base
- `self-loop audit [--since <ref>] [--commit <sha>] [--max-packs <n>] [--file <findings.json>] [--json]` — Compile read-only audit packs or register data-only cleanup findings
- `self-loop debt [--json]` — Harvest deliberate shortcut: and lubricate: tags
- `self-loop consolidate [--apply] [--min-promotes <n>] [--json]` — Plan anti-rot consolidation: unanchored claims, zero-rent probes, duplicate blocks, dead exports & stale docs
- `self-loop metrics [--json]` — Measure the four first-principles quantities: verification throughput, intent bitrate, contract graph width & cleanliness
- `self-loop status [--json]` — Display live kernel frontier, claim states & honest token ledger
<!-- /warp:cli-commands -->

</details>

## Strict Forward-Only Architecture

The kernel groups six import layers into four domains declared in [`domains.json`](./domains.json) plus the `src/cli.mjs` adapter. Run `./bin/self-loop check --repo . --strict --docs --context` to verify layers, domain boundaries, generated docs and context hygiene.

| Layer | Modules | Responsibility |
| :--- | :--- | :--- |
| **`L0` Foundation** | `src/schema.mjs`, `src/store.mjs`, `src/negotiator.mjs` | Portable intent routing, charter validation, canonical SHA-256 evidence keys, zero-veto types, `node:sqlite` WAL store, CAS frontiers, monotonic `budget = 1` FSM, crash-safe leases |
| **`L1` Graph & Intent** | `src/graph.mjs`, `src/intent.mjs`, `src/pack.mjs`, `src/risk.mjs`, `src/debt.mjs` | Multi-language import/export dependency cones, Owner-origin envelope filter, differential A/B reconciliation, 70/30 holdout context packs, 0-LLM risk router, shortcut harvester |
| **`L2` Oracle & Matrix** | `src/probe.mjs`, `src/twin.mjs`, `src/strength.mjs`, `src/cluster.mjs`, `src/audit.mjs` | Commit-pinned audits, clean-index Git probe observer, content-addressed receipt cache, boundary twin recorder/replayer, cone mutation kill-rate scorer, `Failure Matrix` root-cause clustering & collateral sweep |
| **`L3–L5` Train, Scheduler & CLI** | `src/train.mjs`, `src/runners.mjs`, `src/scheduler.mjs`, `src/cli.mjs` | Read/write-set `OCC` fast admission, red-set bisection and `ddmin` fault isolation, detached `git worktree` pool, K-way Arena selector, `self-loop` CLI |

The generated module export map is in [`ARCHITECTURE.md`](./ARCHITECTURE.md) and the governing workflow is in [`SKILL.md`](./SKILL.md).

---

## License

Released under the [MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE).
