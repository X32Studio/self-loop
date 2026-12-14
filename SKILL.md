---
name: self-loop
description: Run rigorous, parallel-first software development to completion with minimal owner attention and first-principles mechanical gates — configurable models/harnesses via loop.json (paseo, better-paseo-antigravity, claude, codex, generic adapters; vendor/model/session independence), file-disjoint multi-track Actor fan-out, Dual-Five Zeroing (root-cause + whole-repo horizontal sweep + management zeroing), and independent no-dispute Critic convergence alongside neutral Judge dispute arbitration. Use when the user says "self-loop", "自循环设计开发", "take this project to completion", "run the loop on this phase", "reduce my attention", "harden and build", "design and build this with critic / actor / judge", or adversarial-design triggers ("attack our design", "find cases that break it", "critic / actor / judge", "red team the algorithm", "对抗设计", "攻击方 实现方 裁判"), or when acceptance cases and mechanical verification gates must prove a design holds.
---

# Self-loop

Ship real, verified software end to end while spending the owner's attention only on what only the owner can decide. This file is the Lead's operating procedure. Full CLI flags, JSON envelopes, and gate mechanics live in `assets/reference-cli-and-gates.md`; why each rule exists in `REQUIREMENTS.md`; record schemas in `RECORDS.md`; prose debt in `DEBT.md`.

## Why this exists · Intention & Motivation

Self-loop turns engineering discipline into mechanical code (construction > hard gate > screening > model judgment > prose) so agents stay aligned with the owner, maximize parallel throughput across disjoint work, and verify every claim on exact commits—without weaponized ceremony or unnecessary human interruption (P-0001, P-0006, D-0064, D-0067, D-0068).

### What failure looks like

- **Serial idle-waiting**: leaving authorized, file-disjoint Tracks 2 & 3 sitting idle while waiting on Track 1's Critic, Judge, or CI until the owner has to ask *"why are you waiting?"*.
- **Weaponized ceremony**: running a redundant Judge when an independent Critic already passed with `0` defects and `0` disputes; spawning `judge-comments` LLM audits on 0-comment or pointer-only files; spinning up a full Actor worktree for a 2-line hygiene fix.
- **Symptom patching without Dual-Five Zeroing**: fixing one file while leaving four sibling state machines, consumers, or harness paths broken by the same root cause.
- **Hardcoded model/harness lock-ins**: forcing unavailable or rate-limited providers (e.g. hardcoded Claude/Codex) instead of letting `loop.json` configure any working harness, provider, adapter, and model.
- **Unverified claims & self-certification**: claiming convergence without exact-commit gate output, skipping remote CI, or certifying your own edits.

## Operating Flow & Required Outcomes

**Lead receives requests, gathers objective facts, runs authorized actions and retries, records evidence and delivers through gates.** Generation proposes direction and packages. An independent Judge admits specific claims. The host publishes records, compiles plans and renders tasks. Leave technical design to Actor and independent acceptance to Critic. Never author PLs, handwrite task instructions, prescribe implementations or supply expected verdicts (F-0027, D-0070).

### Step 0 — Start & Reconcile

Start every session and parent recovery turn by reconciling committed state, host load, hook health, and pending work:

```bash
node scripts/self-loop.mjs start [--owner-store <dir>]
node scripts/loop.mjs next --config <loop.json> [--full]
node scripts/loop.mjs stall --hours N [--config <loop.json>]
node scripts/self-loop.mjs doc-align|clean|prune|records gc|records compact [--config <loop.json> | --records <dir> | --all] [--dry-run | --apply]
node scripts/self-loop.mjs hooks install --records <dir>
```

- **Reconcile authority**. After certification, preview `records-check.mjs --repo <dir> --activate-authority` for existing records or `--sync-engines` for an activated loop. Compare the pinned records/product pair and five configured brief paths and hashes. Resolve outstanding attempts first. Preserve custom content through independent admission or request an admitted migration. Apply the reviewed projection with `--write`. New loops use `init`. Treat prior `out/blueprint/F-NNNN.md` drafts as historical evidence only. Regenerate any new publication from admitted claims. See [activation and replay](assets/reference-cli-and-gates.md#activation-and-replay).
- **Generation-Engine-First (`I-0005`, `D-0030`)**. Capture or sync verbatim words, then run `owner-words.mjs intake --records <dir> --id W-xxxxxxxxxx` and inspect `open --hints --json`. Run the rendered `reviewer-frame` at phase start and the indicated `reviewer-distill` or advancing review. Use `call.mjs <config> reviewer --round N --step reviewer-frame --render-task` and add `--prepare` on prepared runners. Record the proposal, then run the independent cross-vendor `call.mjs <config> judge --round N --step judge-frame --proposal <reviewer handoff> --render-task`.
- **Policy ①A**. Within confirmed purpose, budget and commitments, execute only independently admitted reprioritization or stopping. Route new purpose, changed budget or commitments, removed promises and genuine value conflicts through a verified Reviewer or Judge batch. Send the exact committed decisions artifact. Record a captured reply with `decisions.mjs answer --records <dir> --batch B-NNNN --word W-xxxxxxxxxx`. Resolve ambiguous selections through an admitted mapping before relying on them.
- **Policy ②A**. Stop checks intake and pending captures. Substantive decision debt still prevents convergence. Unknown or global impact freezes all tracks. Only verified local scope permits unrelated ready work while affected packages, overlaps and dependents wait. Reassess stale scope. An unplanned LP must wait for all undecided words.
- **Record, diagnose & Outer-Loop Hygiene Engine (`P-0023`, `F-0020`)**: record finished child workspaces (`call.mjs <config> record --ws <ws>` — auto-reclaims heavy payloads while keeping `call.json`, filters junk in `out/`, bounds `*-audit.json <= 1 MiB`), diagnose fired alarms (`trajectory.mjs alarms` -> `reviewer-diagnosis`), and run `self-loop.mjs doc-align --apply` (`cadence.docAlign = 6`, keeping `docs/MONO.md` + `docs/architecture.drawio` aligned) / `clean --apply` / `hooks install --records` when read-only `start`/`next` hygiene screening fires.
- **Lead context hygiene (`P-0024`, `TB-15`)**: never run `gh run watch` / `gh workflow run --watch` (hard-blocked by `lead-guard.mjs`; use `ci-green.mjs` or `gh run view <id> --json status,conclusion,jobs`); use `-q`/`--no-stat` or line-capped pipes for bulk git output; keep `start`/`next` on compact default summaries (`--full` opt-in); avoid `> 10 KB` whole-file dumps and delegate deep forensics to read-only subagents.

### Step 1 — Parallel-First Multi-Track Planning (`PL-NNNN` & `admitAcrossPlans`)

- **Publish admitted inputs**. Use `records-check.mjs --repo <dir> --publish-authority --ruling <judge-frame ID>` for P/D projections, `blueprint.mjs publish` for the feature and `plan.mjs compile --records <dir> --from <reviewer ID> --ruling <judge-frame ID>` for the plan. Preview and verify each before `--write`. Commit generated drafts before use. Missing packages require `reviewer-plan` and fresh admission. Inspect `plan.mjs render-task` and use the emitted `--render-task` commands. Lead writes to `tasks/` are denied. Default product allowance is `VERSION` alone.
- **Default to parallel fan-out (D-0064 T2)**: Generation proposes splitting work spanning `>= 2` decoupled surfaces into `2–4` file-disjoint parallel Actor packages in `plans/PL-NNNN.md` (`plan.mjs validate`, `dispatch.mjs analyze`, `dispatch.mjs waves`).
- **Publish all authorized orthogonal tracks upfront**: `plan.mjs ready` and `loop.mjs next` reconcile all current plans together (`admitAcrossPlans` — one writer per file across plans) and emit every ready command.
- **Cross-wave pipelining (D-0064 T3)**: once Wave N is local-green, launch decoupled Wave N+1 immediately while Wave N's remote CI and review run asynchronously.

> **Pre-Idle Anti-Serial Check (MANDATORY before ending any turn to wait):**
> Ask: *"Are there any other authorized features or tracks with disjoint `files:` and no causal `needs:` on running work?"*
> If **yes**, publish admitted artifacts and launch ready packages **NOW** up to `hostLoad` capacity (`Host within the bound`) — **NEVER** sit idle waiting on Track 1!

### Step 2 — Execution & Bounded Micro-Patch (T5)

- **Substantive work -> isolated parallel Actors**: prepare with `call.mjs <config> actor --round N --step actor-<suffix> --plan PL-NNNN --package <id> --render-task [--prepare]` or `dispatch.mjs prepare --config <config> --plan PL-NNNN`. On completion, run `call.mjs <config> record --ws <ws>` (auto-prunes finished `wt/`, skips `out/tmp/` & `.git/`, discovers nonce) and fold conflict-free heads with `dispatch.mjs integrate --apply`.
- **Scope changes**. A deferred Actor `out/scope-change.json` gives no extra write access. Run `plan.mjs compile --records <dir> --scope-change <committed attempt path> --dry-run`. Publish a valid revision and prepare fresh work. Return conflicts or missing scope ceilings to PLAN and changed promises to FRAME. The host rechecks reservations, live holds and landing authority. A cropped candidate needs fresh verification.
- **Owner-authorized Lead micro-patch (Policy ③B, D-0072, D-0064 T5)**. For trivial fixes on the configured unprotected branch, use stdin or a scratch diff outside `workDir`. The alternative `--files` selects existing changes. Both modes require a reason, successful verification, regular text, zero added prose comments, at most 20 additions plus deletions across 3 files and at most 2 consecutive LPs.
  ```bash
  node scripts/self-loop.mjs patch --records <dir> --diff - --reason "<why>" --verify "<cmd>"
  ```
  Check the audited `LP-NNNN` handoff. A later independent Critic must see each patch in its base, including Critic-owned files, even when a code Judge arbitrates. Recheck coverage after another patch. Local verification proves only that command. Require the exact suite and configured CI on both platforms before release.
- **Owner `/force` escape hatch (`P-0021`)**: real human prompts starting with `/force` (default single-turn auto-revoked on `Stop`, optional `/force <1..60>m`, `/force off`) mint a hook-protected Lead edit lease (`lib/force-lease.mjs`) while keeping `git push` gates, secret hygiene (`D-0069`), and child isolation enforced.
- **Multi-round refactors**: open a Bounded Horizon Window (`window.mjs open --horizon <2..12>`) when intermediate Critic/CI checks are unproductive; `reviewer-architecture` runs asynchronously on `T1`/`T3` and only blocks packages intersecting breaching hotspots.

### Step 3 — Dual-Five Zeroing (双五归零, `D-0067`)

- **Technical Zeroing (every Actor fix & Critic check)**:
  1. **Pinpoint root cause** — locate the true failure source; never patch symptoms.
  2. **Clarify mechanism** — state the exact violated invariant and trigger boundary.
  3. **Reproduce deterministically** — prove the failure with a test or probe before fixing.
  4. **Verify cleanly** — fix with T1 pre-handback self-check (targeted tests, `0` added prose comments, `G5` scope).
  5. **Mandatory Horizontal Sweep (举一反三)** — grep the entire repository for every sibling consumer, state machine, variant, harness path, and protocol boundary sharing the same pattern; fix all in-scope siblings in the same batch and report the sweep table in `out/report.md`.
- **Management Zeroing (every alarm or escaped defect)**: trace how the defect slipped past existing briefs or gates and route hardening of the responsible brief, template or gate through admission and verified sync so the entire defect class cannot recur.

### Step 4 — Independent Verification & No-Dispute Convergence (`D-0064` T10)

- **Living domain acceptance suites & Dual-Axis Critic review (D-0063, F-0016, P-0019)**: independent Critic writes seam-first black-box cases in domain-organized suites (`< 500`L, `0` prose; bans implementation-coupled/tautological/round-numbered/`-attack` files) and reviews across **Axis 1 (Spec/Behavior)** and **Axis 2 (Standards/Subtraction/Zeroing, rejecting blacklisted `EXPERIENCE.md` `TB-*` patterns)**; Actors check `EXPERIENCE.md` before coding. Post-actor Critic runs once per substantive wave; small (`<= 20–30`L) RED-to-GREEN fixes skip recursive Critics (T7). Every LP still needs post-patch Critic coverage.
- **Release-Level Anti-Rot Ratchet (`P-0022`, `P-0023`, `TB-13`, `TB-14`)**: whole-repo `commentBloat`, `>= 500`L lib breaches (`scripts/lib/*.mjs`), `hardcodedLiterals`, `testRot`, `doc-sprawl` (when `docs/MONO.md` exists), and `TB-*` siblings are enforced per release via `scripts/lib/anti-rot-gate.mjs` (`loop.json` `antiRotRatchet`) and `experience-guard.test.mjs`, never deferred indefinitely to phase close.
- **Deterministic zero-comment admission**: `lib/lexers.mjs` and `lib/directives.mjs` verify JS/TS/JSX, Python, Swift, Shell, YAML, CSS, HTML, SQL, Go, Rust, C/C++, Java, Kotlin, and TOML in `< 1ms`. Comment-free, pointer-only, and tool-directive files pass immediately with zero `judge-comments` LLM audits; added prose fails deterministically with line diagnostics.
- **No-Dispute No-Judge Convergence**: when an independent Critic passes with these exact headers and `audit.violations === 0` covering all unjudged wave Actors and applicable LPs, with no pending appeals -> **converged directly without a redundant Judge** (honored uniformly by `ci.mjs`, `provenance.mjs`, `window-state.mjs`, `trajectory.mjs`, `facts.mjs`, and `loop.mjs`):
  ```text
  VERDICT: PASS | CONVERGED
  ACCEPTANCE: pass
  DISPUTES: -
  OPENED: -
  ```
- **Invoke Judge ONLY when needed**: real Actor/Critic disputes (`DISPUTES:` non-empty), an unsettled Actor `APPEAL:` or repeated Critic tail (`P-0030`), unresolved/open defects, non-independent Critic, held-out `sealed/` verification, `judge-frame` derivation review, or explicit owner request.
- **Anti-nitpicking appeal & product-side lubrication (`P-0030`, `F-0026`)**: Critics attack without self-censoring; an Actor may appeal a contrived or disproportionate finding with a top-of-report `APPEAL: <class:id or ID, ...>` line plus an `## Appeals` section proposing product-side lubrication. `loop.mjs next` routes each unsettled appeal to an admitted Judge package (`--plan`/`--package`, D-0060; or routes missing coverage back for PLAN and admission) and withholds convergence until a later code-ruling Judge hand-off (not a `judge-frame*` or `judge-comments*` meta call); header lines inside a matched fence (same character, at least the opener's length) and the recorded task (`task-lines:`) are never read as the report; `gated-push.mjs` refuses no-dispute Critic convergence on a commit containing an unsettled appealed commit. When `>= 2` consecutive Critic `CONTINUE` passes keep the same finding or class open with no code-ruling Judge, `next` recommends Judge arbitration. The Judge rules `KEEP` / `PRODUCT-LUBRICATE` / `SHELVED` / `REJECT`; `PRODUCT-LUBRICATE` and `REJECT` keep findings off `OPENED:`; a `PRODUCT-LUBRICATE` round converges only once its named remedy is in the ruled commit, otherwise it rules `CONTINUE` with the remedy as the Actor's to-do.
- **Once-per-tree suite, checkpoint relay & `codeTree` reuse (D-0061, T6, F-0016, W-ee79c72dc0)**: `suite-green.mjs --relay` caches per-file green checkpoints under `.relay/<codeTree>/<runtimeKey>/` (or `SELF_LOOP_RELAY_DIR`) so retries execute only failed/unrun files and synthesize a full-tree green receipt; `VERSION`-only release tips reuse `codeTree`-equivalent suite and CI receipts; `pre-commit` fast-passes on `VERSION`/docs-only commits.
- **Phase close & Owner interface**: run `reviewer-subtraction` (zero prose comments + every requirement retains mechanism & test), promote protected branches solely via `gated-push.mjs`, record lessons (`lessons/L-NNNN.md`), and quote `next`'s `Measures` header verbatim in the owner report. Batch owner-only decisions via `decisions.mjs validate|send|answer|replace` (intent batches `D-0031`: `1` initial + at most `1` follow-up per requirement per phase) and log unbatched owner reframes in `interventions/I-NNNN.md`.

### Step 5 — Configurable Models & Harnesses (`D-0068`, `D-0066`)

- `loop.json` is the single configurable source for every role — zero hardcoded model or harness lock-ins.
- Configure any `runner` (`paseo`, `orca`, `claude`, `codex`), any non-empty `provider` (`better-paseo-antigravity`, `antigravity`, `claude`, `codex`, `pi`, `cursor`, `opencode`, or custom Paseo plugins), optional `adapter` (`antigravity | claude | codex | generic`), router-prefixed `model` IDs, custom `modelVendors`, and `judgeIndependence: "vendor" | "model" | "session"`.
- See [the four-role example](assets/self-loop.example.json) for independent vendors and the Codex Reviewer opt-in. A derivation ruling always needs a different vendor and session from the proposer.
- `runner: "paseo"` — Use `call.mjs --prepare` or `dispatch.mjs prepare` and start each child with `create_agent` in the current Paseo workspace. On the same host omit `workspaceId` so it inherits the parent workspace. Do not call `create_workspace` for role isolation. Each `ws` is an isolated directory with its own `child-prompt.md` and optional `wt/`. Pass the prompt verbatim as `initialPrompt`, use the configured provider and model, then `record --ws` with that directory after the child finishes.
- `runner: "orca"` (`F-0024`, `F-0025`): `--prepare`, then `call.mjs <config> launch --ws <ws>` from your registered Orca workspace (every role, Reviewer included, a visible `worker-start --keep-open` worker whose `worker_done` mail wakes you: never poll), then `record --ws`; record refuses unlaunched, invisible or unlinked children. File-only Orca Reviewers may run only pure Orca coordination commands. Direct and wrapped Codex Reviewers require explicit `agents.reviewer.confinement: "shell-read-audit"` (C11), with a post-run transcript and workspace check. Send Orca completion alone. See [`docs/harnesses.md`](docs/harnesses.md#orca-runner-f-0024).
- Bootstrap cleanly with CLI flags:
  ```bash
  node scripts/self-loop.mjs init --harness paseo|orca --runner <...> --provider <...> [--adapter <...>] [--actor-model <id>] [--critic-model <id>] [--judge-model <id>] [--independence vendor|model|session]
  node scripts/self-loop.mjs hooks install|check|uninstall --harness antigravity [--scope workspace|global] [--owner-store <dir>]
  ```

### Roles

| Role | Owns | Core duty |
|---|---|---|
| Lead (you) | intake, objective facts, routing, recording, delivery | Execute admitted actions, run gates and check for disjoint ready work before waiting |
| Generation / Reviewer | `out/proposal.json`, report, `out/decisions.json` | DISTILL, FRAME, PLAN. Use fresh independent sessions for DIAGNOSIS, SUBTRACTION and ARCHITECTURE |
| Critic | `acceptance/` living domain suites, structured verdict header | White-box defect-class attacks + horizontal sweep (`< 500`L, `0` prose); emit `VERDICT`/`ACCEPTANCE`/`DISPUTES`/`OPENED`; delete redundant tests |
| Actor | implementation, unit tests, `out/design/<area>.md` | Derive from requirements; Dual-Five Zeroing + horizontal grep sweep; T1 self-check (targeted tests, `0` prose, `G5` scope); subtract superseded code |
| Judge | `out/report.md` (sealed), `out/public.md`, `out/decisions.json` | Separate derivation admission in `out/ruling.json` from code arbitration, rule KEEP/PRODUCT-LUBRICATE/REJECT/GAP (Actor `APPEAL:` and repeated Critic tails, `P-0030`), BLOCKER/SHELVED, MERGE/RETIRE, GENERAL/HACK; drive `judge-frame` |
| Owner | purpose, vision, batched decisions | Never asked what an agent can determine or execute |

### Enforcement Ladder

| Rung | Mechanism | Enforced by |
|---|---|---|
| 1 Construction | Isolated worktrees/views, allow-listed public records, nonce-bound delegation, `codeTree` suite cache, `lead-guard` & confined reviewer | `call.mjs`, `decisions.mjs`, `gated-push.mjs`, `suite-green.mjs`, `version-gate.mjs`, `.githooks/` |
| 2 Hard gates | Exact-SHA green suite & CI receipts, `G1–G7` plan/package/lineage gates, deterministic comment lexing, `judgeIndependence`, alarm & open-word gates, anti-rot ratchet | `call.mjs`, `gated-push.mjs`, `trajectory.mjs`, `plan.mjs`, `dispatch.mjs`, `records-check.mjs`, `ssot-check.mjs`, `lead-guard.mjs`, `lib/comments.mjs`, `lib/anti-rot-gate.mjs` |
| 3 Screening | Trajectory alarms, idle-package & unchecked-release screening, host load bounds, advancing cadence, `arch-facts` anti-rot, stall alarms, owner metrics | `loop.mjs`, `self-loop.mjs`, `trajectory.mjs`, `plan.mjs`, `owner-words.mjs`, `audit-access.mjs`, `records-check.mjs` |
| 4 Model judgment | Claim derivation, package design, dispute arbitration, reviewer diagnoses & reframes | `SKILL.md`, `assets/brief-*.md` |
| 5 Prose | Unmechanized rules tracked explicitly and shrunk each phase | `DEBT.md` |

### Before-You-Claim Gate Table

A claim without its gate output on the exact commit you name is not made (detailed semantics in `assets/reference-cli-and-gates.md`):

| Before you claim | Run | It holds only when |
|---|---|---|
| a role's output may be used | `call.mjs` (or `call.mjs record --ws <ws>`) | exit 0: one hand-off line, audit without violations, deterministic comment gate clean |
| round N is closed | `trajectory.mjs append --file <records>/metrics/trajectory.jsonl --commit <SHA>` (plus `--tip <SHA>`, `--role critic` or `--role judge`) | exit 0: live CI receipt saved (`success` required for `CONVERGED`/`PASS`), `ssot-check.mjs --strict` green when configured |
| the phase converged | `self-loop.mjs next`, `records-check.mjs`, `blueprint.mjs status --records <records> --phase <phase>`, `decisions.mjs status --records <records> --phase <phase>`, `trajectory.mjs alarms`, `owner-words.mjs open --records <records>` (plus `ssot-check.mjs --strict` if `ssot` configured) | single integration SHA; independent Critic (`VERDICT: PASS` or `CONVERGED`, `ACCEPTANCE: pass`, `DISPUTES: -`, `OPENED: -`, `0` violations) or Judge `CONVERGED` satisfying `judgeIndependence`; `0` open blockers; green CI; records check and blueprint status exit 0; owner words carry no substantive decision debt (open exit 0, or confirm intake-only debt with `--hints --json`). All LPs have independent post-patch Critic coverage, `0` open batches; all alarms diagnosed; no advancing round due |
| the phase is closed | same gates after `reviewer-subtraction` | convergence holds plus zero established prose comment lines at integration SHA |
| a commit may be pushed | `suite-green.mjs` -> `gated-push.mjs` | exact `codeTree` green suite receipt, verified provenance, `G1–G7` & SSOT clean; protected branches additionally require independent convergence and green remote CI |
| the candidate meets latency bar | `bench-gate.mjs --base <rev> --candidate <sha> --max-ratio X` | exit 0: paired clean-worktree runs meet `--require` and distribution-free upper bound <= X |
| the owner decided | `decisions.mjs status` | verified captured word and effective item selection, with whole-batch completion where required |
| the records are in order | `records-check.mjs --repo <records>` | exit 0 (index, blueprint, handoffs, trajectory, word marks, `ssot-sync.jsonl` valid) |

## Not for / Must Not

- **Not for**: trivial one-off Q&A, throwaway prototypes, or single-line exploratory edits that need no durable records, parallel orchestration, or adversarial verification.
- **Must Not**:
  - Never wait serially on Track 1 when orthogonal, file-disjoint authorized tracks can launch in parallel (run the Pre-Idle Anti-Serial Check first).
  - Never run a redundant Judge on a clean independent Critic pass (`VERDICT: PASS` or `CONVERGED`, `ACCEPTANCE: pass`, `DISPUTES: -`, `OPENED: -`, `0` violations) unless an Actor `APPEAL:` on or below that commit is unsettled.
  - Never spawn `judge-comments` micro-audits on comment-free or deterministically lexed files.
  - Never ship a symptom fix without Dual-Five Technical Zeroing's whole-repo horizontal grep sweep (举一反三).
  - Never hardcode unavailable models or harnesses; always configure via `loop.json`.
  - Never edit product code directly outside a planned Actor, bounded `self-loop.mjs patch`, or an active hook-minted owner `/force` lease (`P-0021`), and never pass `--no-verify` to bypass hooks.
  - Never claim convergence, closure, or green CI without exact-commit gate output, and never record owner words or answers the owner did not give.
  - Never flood Lead context with `gh run watch`, un-quieted bulk git output, or `> 10 KB` whole-file dumps (`P-0024`, `TB-15`).
  - Never ask the owner what an agent can investigate, derive via the Generation Engine (`P-NNNN` + `reviewer-frame`/`reviewer-distill` + `judge-frame`, `I-0005`), or execute.

## Reference

- [`docs/MONO.md`](docs/MONO.md) & [`docs/architecture.drawio`](docs/architecture.drawio) — Single global architecture SSOT (`[IMPLEMENTED]` vs. `[UNIMPLEMENTED]`/`[PARTIAL]` + visual architecture, `P-0023`, `F-0020`).
- [`assets/reference-cli-and-gates.md`](assets/reference-cli-and-gates.md) — Complete CLI flag reference, JSON envelopes (`plan-time/v2`, `plan-forecast/v1`), dispatch gates `G1–G7`, Paseo/Antigravity/`better-paseo-antigravity` protocols, comment admission v2, SSOT checks, owner-word metrics, supervision/cadence/window mechanics, `suite-green`/`gated-push`/`bench-gate`, and full Enforcement Ladder details.
- [`GLOSSARY.md`](GLOSSARY.md) — Ubiquitous domain vocabulary (engines, Outer-Loop Hygiene Engine, Mono SSOT, Visual Architecture, `cadence.docAlign`, tree/relay checkpoints, deep modules, seam-first testing, Dual-Axis Review).
- [`EXPERIENCE.md`](EXPERIENCE.md) — Living Technical Option Blacklist (`TB-01`…`TB-15`) and engineering lessons checked by Actors, Critics, and Frame Reviewers (`P-0019`, `P-0022`, `P-0023`, `P-0024`).
- [`RECORDS.md`](RECORDS.md) — Records repository layout, schemas, and commit discipline.
- [`REQUIREMENTS.md`](REQUIREMENTS.md) — First-principles requirements and rationale behind every rule.
- [`DEBT.md`](DEBT.md) — Rules still left to judgment or prose.
- `assets/brief-*.md` — Role briefs (`brief-shared.md`, `brief-frame-reviewer.md`, `brief-critic.md`, `brief-actor.md`, `brief-judge.md`).
