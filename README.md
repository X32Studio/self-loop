# Self-Loop v7.1

**Verify the merge. Isolate conflicts. Ship the changes that still pass.**

[![Release](https://img.shields.io/github/v/release/X32Studio/self-loop?color=34D399&label=Release)](https://github.com/X32Studio/self-loop/releases/latest)
[![Fast tests](https://img.shields.io/badge/Fast_tests-suite-34D399.svg)](./test)
[![20k soak tests](https://img.shields.io/badge/20k_soak_tests-4-34D399.svg)](./test/soak)
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.14.0-34D399.svg)](./package.json)
[![Dependencies](https://img.shields.io/badge/dependencies-0-E5B869.svg)](./package.json)

**Two agents pass every unit test in separate worktrees.** Merge their commits and the cache writer sends a format the reader can’t read. Now imagine spending 20 minutes bisecting across a lockfile upgrade. Give 25 bug reports to 25 agent loops and they can chase the same three root causes in parallel. After 100 waves, duplicate helpers pile up, context bloats and fossilized tests block refactors.

Most multi-agent frameworks automate **human bureaucracy** with role prompts, stage gates, Markdown plans and review by argument. As the cost of generating code approaches zero, what limits how fast you can ship and how long you can keep shipping? We track **Four First-Principles Physical Quantities (4Q)** — **(1) Verification Throughput**, **(2) Intent Channel Bitrate**, **(3) Contract Graph Width** and **(4) Full-Lifecycle Cleanliness**.

**Self-Loop v7.1** is a **zero-dependency deterministic kernel** built on `node:sqlite` in WAL mode and Git’s `read-tree`, `merge-tree` and `alternates`. Agents propose commits and executable probes. **Only the kernel mints `Receipt`s in clean, isolated checkouts.** An agent’s “green” can’t advance a commit, and a prose objection can’t block it. Run `self-loop status` for the live frontier, receipt counts, zero-retest ratio and outcome summary.

---

## Quick Start

### 1. Run from a checkout

Requires **Node.js >= 22.14.0** (uses built-in `node:sqlite` and `node:test`) and **Git**:

```bash
git clone https://github.com/X32Studio/self-loop.git
cd self-loop
npm test            # Fast unit & combat test suites
npm run test:soak   # 4 steady-state tests at 20,000 rounds each
./bin/self-loop check --repo . --strict --docs --context --diagnose
```

The [execution train tests](./test/execution-train.test.mjs), [lockfile tests](./test/seams-contracts.test.mjs) and [cleanup tests](./test/entropy-lifecycle.test.mjs) exercise collateral clustering, merge-train isolation and anti-rot safeguards.

### 2. Install the CLI and agent skills

```bash
curl -fsSL https://raw.githubusercontent.com/X32Studio/self-loop/main/install.sh | bash
```

The installer checks out `main` in `~/.self-loop` and links `self-loop` into `~/.local/bin`. It copies `SKILL.md` into existing agent environments (`.agents`, `.claude`, `.codex`, `.gemini/config`, `.pi/agent`) as regular files. By default it leaves global hook settings unchanged.

To install the committed `HEAD` of a local checkout offline, run `./install.sh --local` or set `SELF_LOOP_LOCAL_SRC` to the checkout path. Only the host owner should change hook settings. To migrate and enable the guard in existing Antigravity and Claude Code homes, run the following from the checkout.

```bash
./install.sh --local --migrate-v09 --enable-v3-hooks
```

Migration saves changed files as `hooks.json.v09.bak` and `settings.json.v09.bak`. Use `--disable-v3-hooks` to remove the native guard. The guard blocks direct Git pushes, changes to its host settings and file edits in the orchestrator checkout while a builder worktree is active.

### 3. Record and audit owner intent

Record owner directives, render `.warp/NORTH_STAR.md`, and check witness coverage and ledger integrity:

```bash
self-loop intent add --id D-GOAL --word W-1 --kind goal --probes P-GOAL --text "Keep releases deterministic"
self-loop intent show
self-loop intent audit --json
```

The installer flag `--enable-v3-hooks` enables the PreToolUse guard (`self-loop hook pre-tool`). It blocks direct `git push`, edits to host hook settings, and tracked edits in the coordinator checkout while a builder worktree is active.

### 4. Publish a verified branch

```bash
self-loop promote --target main
self-loop push --dry-run main
self-loop push --wait-ci main
```

The default remote is `origin`. Use `--remote <name|url>` to choose another. Pass `--wait-ci` (optional `--ci-timeout-ms <n>`) to poll GitHub Actions on Verified Head after pushing and fail closed with log excerpts + feedback capture if any CI run fails. With no refs, the CLI uses the current branch. From detached HEAD, specify a destination such as `HEAD:main`. Every source must point to Verified Head or an ancestor. Tracked edits and force pushes are refused. To publish a verified branch and a release tag together, use `self-loop push main v7.1.0` (add `--wait-ci` to gate release sign-off on green CI).

---

## Self-Loop v7.1 · Four First-Principles Quantities & Verified Capabilities

Run these commands from the repository root. The first four rows use test fixtures so you can reproduce the behavior even with an empty local store.

| Quantity or capability | What to check | Reproduce locally |
| :--- | :--- | :--- |
| **1. Verification Throughput** | `self-loop status --json` reports receipt counts, median duration, flaky probes and OCC zero-retest admissions. Promotion reuses evidence for unchanged inputs. | `node --test test/seams-contracts.test.mjs` |
| **2. Intent Integrity** | `self-loop intent audit --json` verifies decision ledger integrity and reports live decisions with no bound probes or write fences. | `node --test test/seams-contracts.test.mjs` |
| **3. Contract Graph Width** | Frozen contract exports let consumers build alongside providers; `self-loop wave` reports parallel width and serial bottlenecks. | `node --test test/seams-contracts.test.mjs` |
| **4. Subtraction & Hygiene** | Claims can enforce `--subtract` / `--retire`, and `check --strict --docs --context` blocks architecture, domain, doc and context drift. | `node --test test/entropy-lifecycle.test.mjs test/cli-lifecycle-court.test.mjs` |
| Object agnosticism | `check --strict` and admission block growth of entity/actor/connector names your repo declares in `.warp/config.json` `agnosticPolicy` (see below). Lean 4 (`.lean`) is scanned as code. | `node --test test/object-agnosticism.test.mjs` |
| Dependencies | Zero npm runtime dependencies. The kernel uses built-in `node:sqlite` and Git. | `cat package.json` |
| Fast suite | Fast unit and combat test suites covering train isolation, contracts, intent, CLI combat and anti-rot. | `npm test` |
| Soak suite | CI repeats the four steady-state checks at 20,000 rounds each to verify promotion history bounding, failed-attempt bounding, prefix stability and fixed-head evidence key retention. | `npm run test:soak` |
| Architecture, 12-axis `--diagnose` matrix, stateless `domains.json` cohesion & context | 12-axis diagnosis matrix (`check --diagnose` + forward `@DIAGNOSIS` pack guidance), strict stateless `domains.json` (`strict`, `strictEntries`, `noCycles`, `maxHomonyms`, `maxFanOut`, `maxFileLines`, `pure`, `zeroMock`, `tier`, fail-closed `allowDeps`, `unused-manifest-dep`, Cargo manifest cycles) and `layerRules` run in `check --strict`, `selfcheck`, `admit` and candidate-train merges. | `./bin/self-loop check --repo . --strict --docs --context --diagnose` |

### Object-agnostic gate (`agnosticPolicy`)

Declare the names generic code must never hardcode in the target repo's `.warp/config.json`; `self-loop init` scaffolds the empty slot. Self-Loop ships no names of its own. The policy is `configured` (any term), `exempt` (`"exempt": true`, for domain-free libraries) or `unconfigured`; while unconfigured, `status`, `check`, `dispatch` and reviewer packs print an advisory (exit codes unchanged) instead of staying silent.

```json
{ "agnosticPolicy": {
    "forbiddenLiterals": ["alice", "connector_a"],
    "forbiddenKeyPrefixes": ["svc.prefix"],
    "forbiddenRoleEnums": ["ops_bot"],
    "allowPaths": ["**/config/**", "**/seed/**"] } }
```

Identifiers and string literals in `src`-classified code (JS/TS, Rust, Go, Python, Lean 4, ...) are matched on case-folded camel/snake/kebab segments, so `ALICE`, `aliceId` and `"alice-bot"` all hit `alice`. Comments and test files never count. A literal matches anywhere in a token, a key prefix at its start, and a role enum only as the whole token. `allowPaths` replaces the default `config/`, `configs/`, `seed/`, `seeds/`, `fixtures/` directories. `check --strict` fails when a term's count grows past the `--base` commit (or Verified Head), so an existing repo adopts it without fixing every old hit first; `selfcheck`, `admit` and the train block any change that adds one. The reviewer pack adds a matching checklist (object agnosticism, config-bound capability predicates, opaque UUIDs) under the existing five pillars.

---

## Five Core Kernel Mechanisms

### 1. Kernel-Minted Clean-Index Receipts (`src/probe.mjs`)
Agents cannot self-report `"tests passed"`, and dirty untracked workspace files cannot spoof a passing check. When evaluating a commit, the kernel materializes the exact Git tree via a throwaway temporary index (`git read-tree` + `checkout-index`), executes the public-surface probe in its own process group, and caches the `Receipt` under a **content-addressed input-closure SHA-256** (`sub-millisecond` cache hit whenever a probe's read cone is unchanged). Probes that flip outcome on identical input closures are automatically quarantined as flaky.

Before starting and before finishing work, run `self-loop sweep --repo . --json` in the checkout. Linux work commands also check for detached processes on entry and exit, including failure. Only tagged descendants of an expired task or the command finishing now receive SIGTERM. Inspect `survivors` and `reportOnly` separately. Unknown services stay running. Use `self-loop sweep --dry-run --json` to preview or recheck. Without readable Linux procfs, inspect task records manually.

### 2. Failure Matrix & Collateral Root-Cause Sweep (`src/cluster.mjs`)
Before spawning any coding agent, `self-loop matrix` runs registered reproduction probes against the candidate head by default.
- **Already green** behavioral claims can become `MOOT`. A cleanup claim stays open until the train verifies the change.
- **Shared failure signature + overlapping dependency cone -> 1 Root-Cause Cluster.** Only one builder is dispatched for the cluster representative; when its patch is admitted (`self-loop admit`), the kernel sweeps sibling probes and closes collateral tickets automatically.

### 3. Zero-Prose-Veto, Four-Pillars Blind Review, Unified 2-Strike Deterrence & 70/30 Holdout Probes (`src/schema.mjs`, `src/pack.mjs`, `src/probe.mjs`)
- **Four Pillars (First Principles · Modularity · Single Source of Truth · Single Control Plane):** Fail closed on missing or invalid state while preserving raw data; avoid unauthorized compatibility shims or hardcoded test samples; escalate stale standing probes exclusively via `self-loop contest`.
- **Nitpicking is unrepresentable & unified 2-strike deterrence:** The `Challenge` schema contains no prose veto field. An adversarial reviewer (`self-loop challenge`) can `BLOCK` a candidate **only** by submitting an executable public-surface probe that fails on the candidate commit (confirmed on immediate re-run) or a cross-vendor Four-Pillars diff/integrity violation (`case-overfit | boundary-coupling | dual-truth | dual-control-plane | sham-verification`). Every convicted pillar across all 5 categories triggers the unified 2-Strike Severe Reprimand & Host-Agent Escalation engine (`k=1`): Strikes 1 and 2 preserve the worktree in place, block `promote` unconditionally (even without `--require-review`), and require independent cross-vendor re-audit on the rectification commit; a 3rd convicted commit escalates to `CONTESTED` (`escalatedToHost: true`) for Host-Agent takeover. Text-only style preferences are recorded as non-blocking `NOTE`s. Use `self-loop pack --claim <id> --role reviewer` for a context-blind diff review pack and `self-loop promote --require-review` to enforce cross-vendor coverage across all claims.
- **70/30 Holdout Blindness:** Probes marked `holdout: true` are mechanically stripped from `builder` context packs (`self-loop pack --role builder`) and evaluated only by the kernel, catching hardcoded special-casing (`overfitDetected`).

### 4. Dual-Frontier Merge Train (`src/train.mjs`)
The kernel maintains two Git pointers (`refs/warp/candidate` and `refs/warp/verified`):
- **Optimistic Concurrency Control (`OCC`):** Each change records its `baseSha`, `reads[]`, `writes[]`, and `contractTouches[]`. If `Candidate Head` advanced since `baseSha` without intersecting `(reads ∪ writes ∪ contracts)`, the kernel performs an in-memory `git merge-tree --write-tree` and fast-lands the commit with **zero re-testing**.
- **Red-set promotion.** `self-loop promote --jobs 4` checks standing obligations in parallel and streams each `TIP FAIL` to stderr immediately. With `--json`, the final result contains the same witnesses in `tipFailures`. The train bisects the admission history for the failing claims (the red set) within the current lockfile epoch. If there is no trustworthy green baseline in that epoch, promotion pauses for environment drift. The kernel checks all applicable obligations on the surviving tip before advancing Verified Head.

### 5. Rigid Physics vs. Flexible Model Judgment (`src/intent.mjs`, `src/debt.mjs`)
- **Rigid where `100%` invariant:** Clean-checkout receipt minting, zero-prose-veto challenges, monotonic repair budgets, CAS frontier updates, and Owner provenance filtering (`isAuthenticOwnerInput`, rejecting subagent envelopes with `0%` false refusal on authentic user directives).
- **Flexible where context-dependent:** Zero `<500`-line file-size blocks or `0`-comment bans that induce brittle code-golfing. Guided instead by **Occam's Razor** (prefer subtraction and unified pipelines over parallel wrappers) and the `--subtract` / `--retire` entropy gate during `selfcheck` and `admit`.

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

Check `@FIXTURES` in the pack before writing a new test harness. `self-loop selfcheck` previews the same structural gate as admission. CSS and migration snapshots can raise alarms without blocking a change.

### Inspect a wave

- `self-loop status --json` reports the live frontier, claim counts, receipt counts, OCC zero-retest ratio, entropy breaker status and `outcomes`.
- `self-loop intent audit --json` checks decision ledger integrity and lists any decision without bound probes or write fences. [The CLI court](./test/cli-lifecycle-court.test.mjs) exercises the complete workflow.

## Seams, contested probes and resource cleanup

Both `self-loop pack` and `self-loop dispatch` compile the scoped imports and consumers into an `@SEAMS` map in the task section, keeping the shared prompt prefix stable.

Each probe has a `tier` (`active | demoted | soak`). Routine promotion checks active probes (superseded probes are permanently retired even under `--full-sweep`), reuses content-addressed stored `PASS` receipts for unchanged evidence keys, and short-circuits on `UNKNOWN` across all phases or on `FAIL` during `failFast` prefix trials (tip trials collect the full `FAIL` set). Use `self-loop promote --full-sweep` to include demoted and soak probes and ignore stored or session-imported `PASS` receipts.

- **Contested probes & safe worktrees:** `self-loop contest` works from inside a dispatched worktree against the authoritative main store (no shadow `.warp/warp.sqlite`), blocks `promote` until resolved, and preserves dirty/contested worktrees across `dispatch` and `gc`.
- **Reconcile runtime resources** with `self-loop gc --json`. It compacts SQLite, prunes stale managed worktree registrations, reclaims provably dead-owner `/tmp/self-loop-runtime-*` scratch directories, and surfaces unmanaged worktrees and shadow state directories without deleting unmanaged worktrees.
- **Close the upstream loop** with `self-loop feedback report|list|promote-claim|resolve`. Kernel friction (`promote` `UNKNOWN`, `contest`, unmanaged worktrees, shadow state dirs, reclaimed crash scratch) is deduplicated into a durable ACID SQLite inbox (`SELF_LOOP_FEEDBACK_DIR` or `config.json` `feedback.dir` for a shared cross-repo upstream inbox, defaulting to `<stateDir>/feedback/feedback.sqlite`) and surfaced in `status --json` under `outcomes`.

---

## 60-Second CLI Workflow (`self-loop`)

Works seamlessly with **parallel subagents** across any host (Claude Code, Codex, Gemini/Antigravity, Paseo, Cursor):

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

# 4. Dispatch isolated worktree + file-backed pack, zero-SHA admit, and promote
self-loop dispatch --claim BUG-01
# ... builder subagent edits in the dispatched worktree and runs `self-loop selfcheck --claim BUG-01` ...
self-loop admit --claim BUG-01 --json                       # Harvests worktree commit & auto-sweeps sibling BUG-02!
self-loop promote --verify-cmd "npm test" --target main --json
```

For independent work, use `self-loop dispatch --ready --json` and give each worker its pack and directory. Dispatch consults receipts without running probes. After builders finish, `self-loop admit --ready --json` verifies shared obligations on the combined tip. Both commands accept `--claims A,B` or `--claim A,B`. A partial admission exits 1. Check `admittedClaimIds` and repair only the rejected or deferred tickets.

---

<details>
<summary>CLI reference generated from the command registry</summary>

<!-- warp:cli-commands -->
- `self-loop init [--repo <dir>] [--timeout-ms <n>] [--git-refs <glob,..>]` — Initialize .warp store & workspace config
- `self-loop fix --id <id> --title "<t>" --probe "<cmd>" [--scope <f,..>] [--decisions <D,..>] [--timeout-ms <n>] [--pin-oracle] [--tier <t>] [--subtract] [--retire <path[#sym],..>] [--bad <sha>] [--min-tokens <n>]` — Register bug/feature claim + probe in one step
- `self-loop claim add --id <id> --probes <P,..> [--scope <f,..>] [--decisions <D,..>] [--allow-amend] [--subtract] [--retire <path[#sym],..>] [--bad <sha>] [--min-tokens <n>]` — Register or amend a behavioral claim
- `self-loop probe add --id <id> --cmd "<cmd>" [--reads <f,..>] [--timeout-ms <n>] [--git-refs <glob,..>] [--shareable] [--exclusive] [--holdout] [--tier <t>]` — Register an executable probe
- `self-loop retire --id <R> [--claims <id|prefix*,..>] [--probes <id|prefix*,..>] [--files <glob,..>] [--word <W>] [--text "<t>"]` — Retire claims/probes and owe deletion of tracked files
- `self-loop intent [add|show|audit] [--id <D>] [--word <W>] [--text "<t>"] [--kind <k>] [--scope <f,..>] [--probes <P,..>] [--deny-writes <glob,..>] [--supersedes <D>]` — Record Owner directives, render NORTH_STAR.md & audit decision witnesses
- `self-loop matrix [--base <sha>] [--json]` — Run Failure Matrix: moot fixed bugs & cluster root causes
- `self-loop contract [freeze|verify|list] [--id <C>] [--owns <f,..>] [--depends <C,..>] [--commit <sha>] [--signatures|--no-signatures] [--unfrozen] [--json]` — Freeze, verify & list commit-pinned exported surfaces
- `self-loop wave --file <plan.json>` — Register decisions, contracts, claims & probe profile as one wave
- `self-loop dispatch (--claim <id> | --claims <ids> | --ready) [--role builder|prober] [--reset]` — Create isolated builder worktree + pack file and print hand-off
- `self-loop pack --claim <id> [--role builder|prober|reviewer] [--commit <sha>] [--base <sha>] [--page <n>] [--json]` — Compile commit-pinned context pack with @SEAMS or blind reviewer diff pack
- `self-loop selfcheck --claim <id> [--manifest <path>]` — Run visible probes on current worktree via private Git index
- `self-loop challenge --claim <id> --commit <sha> [--cmd "<cmd>"] [--pillar <p> --evidence "<file>:<line> <why>"]` — Zero-veto adversarial challenge and four-pillars diff adjudication
- `self-loop contest --claim <id> --probe <probeId> --reason "<why>" [--json]` — Escalate stale standing probe conflict to CONTESTED without spending budget
- `self-loop feedback report|list|promote-claim|resolve [--kind <k>] [--title "<t>"] [--summary "<s>"] [--id <fb-id>] [--json]` — Record, inspect, promote or resolve durable upstream kernel feedback issues
- `self-loop admit (--claim <id> | --claims <ids> | --ready) [--commit <sha>] [--base <sha>] [--tokens <n>] [--json]` — Atomic candidate admission via merge-first OCC + collateral sweep
- `self-loop promote [--verify-cmd "<cmd>"] [--verify-timeout-ms <n>] [--target <branch>] [--jobs <n>] [--full-sweep] [--budget-decision <id>] [--json]` — Certify standing obligations in parallel, isolate red set & advance Verified Head
- `self-loop push [--remote <name|url>] [--dry-run] [--wait-ci] [--ci-timeout-ms <n>] [--json] [<ref>...]` — Publish only Verified Head certified refs to a Git remote
- `self-loop hook pre-tool [--harness auto|antigravity|claude]` — Guard direct pushes, host hook settings & active builder checkouts
- `self-loop check [--base <sha>] [--commit <sha>] [--strict] [--docs] [--sync-docs] [--context] [--diagnose] [--json]` — Architecture layer DAG, domain boundaries, SCC cycle ratchet, doc sync & context hygiene gate
- `self-loop gc [--json]` — Trigger bounded frontier & byte-ring .warp compaction
- `self-loop sweep [--dry-run] [--json]` — Stop abandoned Linux task descendants and report ambiguous services
- `self-loop status [--json]` — Display live kernel frontier, claim states, receipts & outcome summary
<!-- /warp:cli-commands -->

</details>

## Strict Forward-Only Architecture

The kernel groups six import layers into four domains declared in [`domains.json`](./domains.json) plus the `src/cli.mjs` adapter. Run `./bin/self-loop check --repo . --strict --docs --context` to verify layers, domain boundaries, generated docs and context hygiene.

| Layer | Modules | Responsibility |
| :--- | :--- | :--- |
| **`L0` Foundation** | `src/schema.mjs`, `src/store.mjs` | Single multi-language lexer, canonical SHA-256 evidence keys, zero-veto types, `node:sqlite` WAL store, CAS frontiers, monotonic FSM |
| **`L1` Graph & Intent** | `src/graph.mjs`, `src/intent.mjs`, `src/pack.mjs`, `src/debt.mjs` | Multi-language import/export dependency cones, Owner-origin envelope filter, decision witness ledger, 70/30 holdout context packs, subtraction/clone gate & context hygiene |
| **`L2` Oracle & Matrix** | `src/probe.mjs`, `src/cluster.mjs` | Clean-index Git probe observer, content-addressed receipt cache, `Failure Matrix` root-cause clustering & collateral sweep |
| **`L3–L5` Train, Scheduler & CLI** | `src/train.mjs`, `src/runners.mjs`, `src/scheduler.mjs`, `src/cli.mjs` | Read/write-set `OCC` fast admission, ordered-prefix bisection and batch `ddmin` fault isolation, detached `git worktree` pool, batch dispatch/admit coordinator, `self-loop` CLI |

The generated module export map is in [`ARCHITECTURE.md`](./ARCHITECTURE.md) and the governing workflow is in [`SKILL.md`](./SKILL.md).

---

## License

Released under the [MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE).
