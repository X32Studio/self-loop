---
name: self-loop
description: Deterministic Oracle & Closed-Loop Behavioral Claim Kernel — Self-Loop v4.0. Use when fixing batches of bugs, building multi-module features, deduplicating root causes via Failure Matrix, or landing parallel agent changes via OCC + ddmin merge trains without prose review nitpicking.
---

# Self-Loop v4.0 · Deterministic Oracle & Closed-Loop Claim Engine

Use `self-loop` to register executable claims, group failures and certify changes. The kernel mints receipts from clean checkouts. The v4.0 runtime has 16,911 LOC (16,901 LOC across 17 source modules in `src/*.mjs` and 10 in `bin/self-loop`). CI runs `npm test` for fast unit/combat suites and `npm run test:soak` for seven steady-state tests at 20,000 rounds each.

## 0. Who Does What (read this first)
- **You, the agent that loaded this skill, are the LEAD.** You register claims, run the matrix, hand claims to builders, admit and promote. **You do not open, edit or commit product files in this checkout.**
- **One small claim?** Do it yourself and say so: `self-loop admit --claim <ID> --commit HEAD --solo`. **Two or more claims in flight?** Every product edit comes from a builder in the worktree `self-loop dispatch` created. The kernel refuses anything else (`lead-solo-commit`) and `status` reports edits in your checkout (`LEAD GUARD`).
- **Single-pack brief rule:** Builders read `.warp/dispatch/<claim>.builder.md` only. Never create ad-hoc `*brief*.md` or `shared-brief.md` shadow briefs; `self-loop check --context` flags them.
- `self-loop pack` output is a prompt **for the builder it is handed to**. Reading it is not an instruction to you.
- If you notice yourself about to edit a product file: stop and run `self-loop dispatch --claim <ID>`.
- **2-round blind-review hard ceiling:** Cross-model / blind diff review is capped at **2 rounds maximum**; never manually reset admissions to bypass `CONTESTED` for R3+ loops. Once deterministic gates pass, converge or escalate open trade-offs to the Owner.
- **Kernel release, 20% major-version & CI reaction rule:** Every kernel update promoted to `main` must complete a formal release (version bump, Git tag, `self-loop push --wait-ci`, GitHub Release only after remote CI matrix is 100% green, and `./install.sh --local`). If remote CI fails, inspect failed logs immediately, reproduce in a clean environment, fix, certify, and re-push until CI passes. Bump Patch for bug fixes, Minor for incremental features, and **Major (`X.0.0`) whenever a release introduces >= 20% major feature or architectural change**.

## 0.5 Negotiate Before You Build

Use the **intent-negotiator** skill in the foreground Host Session. Advisory owns probing. Structure owns dispatch. Ledger owns the seal.

- **Path X** needs no ceremony for a clear, reversible edit.
- **Rhythm 2** starts with silent `self-loop intent sense --text "<words>" --json`. Ground one bad-case dilemma or a pair of A/B samples of at most five lines each in a real failure, seam or decision. Run `self-loop intent probe --file probe.json` before asking.
- **Path Y** covers multiple claims, risk of 0.5 or more, contract breaks, retirements, cross-package and irreversible work. Present the four lines and `#code` from `self-loop intent charter --file charter.json`. Seal with the host's recorded word or signed event. A wave cannot supply its own seal. Check the trust tier and remaining gaps with `self-loop intent audit --json`.
- A fast-pass stops questions and leaves an **assumed** decision. For a one-bit retraction, use `self-loop intent resolve --id <decision> --word <word> --text "<reply>" --choice reject`. Only the host captures prompts. Never invoke the prompt hook as an agent.

## 1. Constitutional Operating Rules
- **Constitutional Operating Rules — Four Pillars (First Principles · Modularity · Single Source of Truth · Single Control Plane):**
  - Default fail-closed on missing or invalid state while preserving raw data.
  - No unauthorized dual-track compatibility branches or hardcoded test samples.
  - If a standing probe locks obsolete behavior, escalate via `self-loop contest --claim <id> --probe <probeId> --reason "<why>"` (zero budget deduction; single conflict escalation channel).
- **Rigid Code Physics (100% enforced by the Self-Loop Kernel)**:
  - **Only the Kernel observes green**: Every probe executes in an isolated temporary Git index checkout; dirty working-tree files and prose claims ("I tested it") never mint a `Receipt`.
  - **Zero Prose Veto**: Nitpicking has no schema blocker field. Adversarial challenges (`self-loop challenge`) block **only** when backed by a reproducible red probe through a public entrypoint or a cross-vendor Four-Pillars diff violation (`case-overfit | boundary-coupling | dual-truth | dual-control-plane`) anchored to a real added/modified `<file>:<line>` (capped at 1 repair round before escalating to `CONTESTED`); prose opinions become non-blocking `NOTE`s.
  - **Context-Blind Review**: Run `self-loop pack --claim <id> --role reviewer` to compile a diff-only review pack with no failure narrative, and gate merges with `self-loop promote --require-review`.
  - **Monotonic Dispute Cap (`budget = 1`)**: Each claim gets at most 1 repair attempt; non-converging or conflicting changes isolate automatically to `QUARANTINE` while healthy siblings ship.
- **Flexible Model Judgment (Never dogmatic)**:
  - No `<500L` file-size gates (judge structure by token mass, domain cohesion in `domains.json`, and behavioral completeness), no `0-comment` blocks, no mandatory pre-coding `judge-frame` ceremony.
  - Follow the **Ponytail 6-Rung Minimalism Ladder**: `1. YAGNI -> 2. Reuse existing repo -> 3. Runtime stdlib -> 4. Native OS/platform -> 5. Existing manifest deps -> 6. Smallest safe diff (never skip security/data-loss checks)`. Tag deliberate pragmatic trade-offs inline with `// shortcut: <why>` or `// lubricate: <why>` (`self-loop debt`).

## 2. Standard Combat Workflow (`self-loop` CLI)

### Before starting and before finishing every task

Do both passes in the task checkout, including on failure or cancellation. Repeat in a builder worktree before removing it.

1. Run `self-loop sweep --repo . --json`. Linux work commands also sweep automatically. Add `--dry-run` to preview. If `supported` is false, inspect your own task records manually.
2. Review `reportOnly` and unmarked background jobs you launched. The list can include active detached sessions and user systemd services. Stop services only after confirming identity, exclusive ownership and task completion. Preserve and report active, shared or unclear services. Age, missing parents and deleted directories alone never justify stopping a process.
3. In the host, match your own Builder sessions by parent and task ID. Harvest the results, confirm completion, then archive only those finished sessions. Preserve running, unrelated and unharvested sessions.
4. Recheck with `self-loop sweep --repo . --dry-run --json` and the host session list. Report what stopped, what was archived and any survivors or uncertain ownership. A signal alone does not prove exit.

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
- By default, probes use a shadow of the host install. Use `self-loop init --auto-setup` to configure the install inferred from a supported lockfile when probes need dependencies built per commit.
- `gitRefs` lets probes read tags/branches (`git describe`) from a private snapshot. `--timeout-ms` overrides the default per probe.
- Unsure of a flag? `self-loop <command> --help` lists every one. Unknown flags are errors.

### Step 1c · Ambiguous Owner Words Cost One Bit, Not an Interview
When interpreters (you, another vendor) read the owner's words differently, do not stop the work and do not guess silently:
```bash
# interpretations.json: [{ "vendor": "claude", "cards": [{ "kind": "goal", "key": "retry-policy", "text": "Retry three times", "polarity": "+", "option": "three", "blastRadius": 4 }] },
#                        { "vendor": "codex",  "cards": [{ "kind": "goal", "key": "retry-policy", "text": "Retry forever with backoff", "polarity": "+", "option": "forever" }] }]
self-loop intent reconcile --word W-<id> --text "<owner's words>" --file interpretations.json --json
```
- A card two vendors agree on becomes a live `derived_policy`. A disputed one is stored as an **`assumed`** hypothesis (work continues on it: `--decisions D-<assumed>`) and raises **one A/B question**, ranked by `impactScore`. Ask the owner exactly that question.
- Record the owner's answer in the owner's own words (an agent envelope is rejected). One bit settles it:
```bash
self-loop intent resolve --id D-<assumed> --word W-<id> --text "<owner's answer>" --choice A            # the assumed reading stands, now owner policy
self-loop intent resolve --id D-<assumed> --word W-<id> --text "<owner's answer>" --choice B \
  --option-text "<the other reading>" --probes P-RETRY                                                  # replaces it; claims built only on it are RETIRED
self-loop intent resolve --id D-<assumed> --word W-<id> --text "<owner's answer>" --choice reject       # not wanted at all: becomes a non-goal
```
  `retiredClaimIds` in the result is the work the answer ended. Bind the answer with `--probes` / `--deny-writes` so it is executable, not prose.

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
A claim owes the probes of every decision it serves. For ordinary claims, if a change modifies nothing any probe reads (identical `evidenceKey` on base and head), `admit` refuses it as `vacuous-claim`; if probes were already green on the base for a refactor or a commit adding both test and code, `admit` records it under non-blocking `attention`.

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
**Widen the wave with a frozen contract.** `after` makes consumers wait for the provider (`wave` prints `WIDEN:` for such a serial bottleneck). If the shared surface already exists at the candidate head (write the types/stubs first if it does not), freeze it and cite it instead of waiting:
```json
{
  "contracts": [{ "id": "C-WIRE", "owns": ["packages/contracts/src"] }],
  "claims": [
    { "id": "WORK-WIRE", "probe": "npm test -w @acme/contracts", "contracts": ["C-WIRE"] },
    { "id": "WORK-OPS",  "probe": "npm test -w @acme/ops",       "contracts": ["C-WIRE"] },
    { "id": "WORK-VARA", "probe": "npm test -w @acme/vara",      "contracts": ["C-WIRE"] }
  ]
}
```
- All three are now one level (`maxParallelWidth: 3`): dispatch them together. Each pack pins `CONTRACT [C-WIRE]` with its exports.
- A change that adds or removes an exported symbol of a frozen surface is refused at `admit` as **`contract-drift`** (the result names the contract and the `removedExports` / `addedExports`), however green its probes are. With `mergeOnly: true` only the merge onto a moved head drifts: the claim is re-armed at no cost, re-dispatch it with `--reset`.
- Only the provider may change the surface: register that claim with `--allow-contract-update` (`"allowContractUpdate": true` in a wave). Its admission re-pins the contract, and consumers admitted after it are re-verified on the merged tree.
- Outside a wave: `self-loop contract freeze --id C-WIRE --owns <f,..>`, `self-loop contract verify` (exit 1 on drift), `self-loop contract list`.

**Probe lifecycle, numeric ratchets & append-only oracles.**
- Set the probe `tier` (`active | demoted | soak`) via `--tier` on `self-loop fix` or `self-loop probe add`. Routine promotion checks active standing probes, reuses content-addressed stored `PASS` receipts for unchanged evidence keys (setup producers cold-check once per session), and short-circuits on `UNKNOWN` across all phases or on `FAIL` during `failFast` prefix trials (tip trials collect the full `FAIL` set); `--full-sweep` includes demoted/soak probes and ignores stored or session-imported `PASS` receipts. `probe_rent` credits only executed consumer runs (0 fake runs/ms/streaks for cache hits).
- Use `--ratchet` (optional `--ratchet-target <n>`, `--ratchet-up`) for numeric probes whose last stdout line must not regress past the parent at `admit` or the promoted watermark at `promote`.
- Bound probes (`PROVEN`/`LANDED`/`MOOT`) are append-only (`probe-immutable`): replace an oracle only with `self-loop probe add --id <NEW> --supersedes <OLD> --cmd "<cmd>" [--word <W>]`, which rewrites unsettled claims and permanently retires `<OLD>` (never resurrected by `--full-sweep`).
- **Worktree-safe `contest`, `gc`, & upstream `feedback` duty:** Run `self-loop contest --claim <id> --probe <probeId> --reason "<why>"` from inside a dispatched worktree (automatically routes to the main store, preserves unharvested edits, and blocks `promote` until ruled). Run `self-loop gc` to reclaim dead-owner `<tmp>/self-loop-runtime-*` scratch dirs and surface unmanaged worktrees or shadow state dirs. Never silently work around a kernel bug, rigidity, or missing primitive: file it via `self-loop feedback report --kind <bug|rigidity|missing-primitive|oracle-conflict> --title "<t>"` (stored in `SELF_LOOP_FEEDBACK_DIR` or `config.json` `feedback.dir`, defaulting to `<stateDir>/feedback/feedback.sqlite`; promote to upstream claims via `feedback promote-claim`, close via `feedback resolve`).
- **Retire obsolete surfaces first:** `self-loop retire --id <R> --claims <prefix*> --probes <P,..> --files <glob,..> [--word <W>]` marks claims/probes retired and records owed file deletions; new unrelated claims are refused (`unexecuted-retirement`) until a `--subtract`/`--retire` claim deletes those files. Claim titles must describe behavior, never process labels (`procedural-title`).

**Write-collision & concurrency guards.** `self-loop wave` refuses same-level claims with overlapping write cones (`wave-write-collision`, including direct callers of retired/subtracted modules) until serialized with `after` (or `--allow-overlap`). `self-loop dispatch` refuses overlapping active builder cones (`write-collision`) and caps parallel builders via `--max-concurrency` (`concurrency-cap`).

**Domain architecture (`domains.json`).** Declare `domains` (`home`, `owns`, `entry`) and `adapters` in `domains.json` at repo root. Context packs inject `@DOMAINS`, the entropy gate flags `misplaced-file` / `split-tax` and `zombie-declaration`, and `self-loop check --strict` tracks domain deep imports.

### Step 3 · Run `Failure Matrix` First (Eliminate Work Before Spawning Builders!)
```bash
self-loop matrix --json
```
- The matrix can mark green behavioral claims `MOOT`. Cleanup claims remain actionable even with a green baseline.
- Claims that fail with the same diagnostic **at the same place in the code** collapse into a **Root-Cause Cluster**: dispatch 1 builder for it (`representativeClaimId`). A cluster is a hypothesis: `admit` lists every sibling the fix did **not** turn green under `clusterRefuted`; dispatch those.
- Claims under `unknownClaimIds` timed out or could not start. That is the probe environment (Step 1b), not a root cause.

### Step 4A · Mode 1 — Coordinator + Parallel Subagents (Paseo / Claude Code / Codex / Antigravity)
Use `self-loop where BUG-01` to inspect the claim or supply a symbol or probe ID. Add `--base HEAD` to pin the lookup. In the compiled context, `@SEAMS` shows which definitions and callers cross the claim boundary. The map lives in the task section so the shared prompt prefix stays stable.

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
4. Certify the candidate tip and publish the verified result.
   ```bash
   self-loop promote --jobs 4 --verify-cmd "npm test" --target dev
   ```
   Watch stderr for immediate `TIP FAIL` witnesses. For automation, add `--json` and read `tipFailures` and `certificationStats` from the final result. Promotion bisects the red set of failing claims within the current lockfile epoch and checks the surviving tip in full. If `lockfileEpochBlocked` is true, check the dependency setup before assigning a repair.

When authorized to publish remotely, preview with `self-loop push --dry-run dev` and publish with `self-loop push --wait-ci dev` so remote GitHub Actions CI is verified green (and any CI failure fails closed with log excerpts + feedback capture). Use `--remote` to override `origin`. If the CLI reports `unpromoted-commit`, check the ref against Verified Head and finish admission and promotion before retrying. Only the human owner may enable, migrate or disable the native Antigravity and Claude Code hooks.

When the owner authorizes a version release, follow it through without separate prompts for each step. Update version metadata, certify the release commit, and push the verified branches and a new tag at that commit. Check CI through completion, resolve failures, then publish the GitHub Release. Install from the remote tag in a clean environment and verify the installed version and CLI before reporting completion.

### Step 4B · Mode 2 — Autonomous Single-Command Loop
When `codex` or `claude` CLI is authenticated on the host, let the kernel manage worktrees, risk-tiered routing (`T0` 1-shot -> `T1` parallel blind prober -> `T2` K-way Arena), OCC train, and promotion automatically:
```bash
self-loop run --concurrency 6 --target dev
```

## 3. Fast Diagnostics, Mutation Strength & Boundary Twins
- `self-loop selfcheck --claim <ID>` — Preview write fences, structural violations and visible probes on a private Git snapshot. The train still checks historical witnesses and pending retirements.
- `self-loop watch --max-gap-ms <n> [--for-ms <n>] -- <cmd>` — Kernel-timed liveness: fails when the command's output goes silent longer than the bound.
- `self-loop strength --claim <ID> [--max-mutants 12]` — Measure changed-cone JS/TS mutation kill rate and zero-rent probes.
- `self-loop twin <record|replay|drift> --cassette <path> ...` — Record, replay, and drift-check process/HTTP boundary twins.
- `self-loop check --strict --docs --context` checks the import layers, `domains.json` boundaries, cycle ratchet, generated documentation and prompt/context hygiene (dead paths, legacy scripts, dangling links/imports, shadow `*brief*.md` files and conflicting rules).
- `self-loop promote --require-review` enforces cross-vendor challenge coverage on pending changes and prints `TEST:SRC RATIO`.
- `self-loop docs --sync` refreshes the generated blocks in `ARCHITECTURE.md`, `README.md` and `SKILL.md`. Verify with `self-loop docs --check`.

## 4. Four First-Principles Quantities (4Q)

Read `Physics (4Q)` in `self-loop status` for a summary. Inspect `self-loop metrics --json` to decide what to do next.

1. **Verification Throughput** (`verificationThroughput`). Check median probe duration and the OCC zero-retest rate. Declare accurate probe reads so unchanged inputs can reuse evidence.
2. **Intent Channel Bitrate** (`intentBitrate`). Review unchecked decisions and resolve assumptions with the owner. Bind decisions to probes or write fences.
3. **Contract Graph Width** (`contractGraphWidth`). Check `serialBottlenecks` for ordering edges a frozen contract could replace.
4. **Cleanliness / Full-Lifecycle Anti-Entropy** (`cleanliness`). Review unanchored claims, zero-rent probes, duplicate blocks, dead exports and obsolete commands.

### Register and verify cleanup work

Use `--subtract` on `fix` or `claim add` with a real behavioral probe. List removed paths and declarations with `--retire 'src/cache.ts#legacy,src/old.ts'` (`--retires` is an alias). `--min-tokens` defaults to one. Supply `--bad <sha>` for an ancestor where the behavior failed. A regression test may grow as product tokens fall. Use `--consolidate --mutate <files>` to check test-only edits against explicit mutation targets across packages.

For an OCCAM wave, set `"mode": "occam"` and give each claim `subtract: true`, a nonempty `retire` list or `consolidate: true`. The same rule covers `OCCAM-` and `OCCAM_` IDs. Wave entries accept `bad`, `minTokens`, `mutate` and `allowClone`. Reuse the shared test support listed under `@FIXTURES`. A `clone-added` refusal names the copy and its source. Only choose `--allow-clone` when the copies must diverge.

Inspect `self-loop entropy --base HEAD --json` before committing. If `status` or `promote` reports a due audit, run `self-loop audit --json`. Inspect each read-only brief and use its exact `head` in a findings file. Replace the sample values below with the pinned SHA, target and existing visible probe ID.

```json
{
  "head": "<full commit SHA>",
  "findings": [
    { "scope": ["src/cache.ts"], "writeScope": ["src/cache.ts"],
      "probeIds": ["P-CACHE"], "retire": ["src/cache.ts#legacy"] }
  ]
}
```

Register with `self-loop audit --file findings.json --json` and dispatch the returned `CUT-*` IDs. Never include shell commands or holdouts. Refresh a stale audit. A live owner directive explicitly authorizing a growth budget can be cited with `self-loop promote --budget-decision <id>`.

### Review cleanup before applying it

Run `self-loop consolidate --json` to review proposals. The `probe_rent` ledger records runs, duration, catches, unique kills and green streaks. `self-loop consolidate --apply` only demotes active probes with no live decision binding, catches or unique kills after five consecutive green promotions by default. Run `self-loop promote --full-sweep` to check all tiers. A demoted probe that catches a failure becomes active again.

For a test-only consolidation, add `--consolidate` to `self-loop fix` or `self-loop claim add`. The kill-set dominance gate at admission rejects edits outside recognized test paths and any lost mutant kill. Restore the missing assertion if `lostKills` is nonempty. Check `attention` for cases where no mutant could be generated.

## 5. CLI reference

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
- `self-loop dispatch --claim <id> [--role builder|prober] [--reset]` — Create an isolated builder worktree + pack file and print the hand-off (the lead never edits product files)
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
- `self-loop admit --claim <id> [--commit <sha>] [--base <sha>] [--tokens <n>] [--json]` — Atomic candidate admission via merge-first OCC + collateral sweep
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
