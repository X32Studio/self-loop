---
name: self-loop
description: Turn owner intent into executable claims, coordinate isolated builders and certify a shared candidate before release.
---

# Self-Loop

Single governing meta-document. A claim binds one observable outcome to its owner decision, write fence and probes. Only clean-checkout kernel receipts establish green: Candidate Head holds admitted work; Verified Head advances after standing probes pass.

## Axioms

- **Four Pillars** — First Principles · Modularity · Single Source of Truth · Single Control Plane. Start from the behavior, assign one owner per surface and run every transition through the kernel.
- **Occam's Razor** — Do not multiply entities, flags, wrappers or branches beyond necessity. Prefer subtraction and unification (`k=1` is a batch of 1). No <500L file-size gates.
- **4Q** — Verification Throughput · Intent Bitrate · Contract Graph Width · Cleanliness (`self-loop status`). Reuse receipts on identical inputs, ask only outcome-changing questions, parallelize disjoint scopes and delete dead code.
- **Anti-Sham Deterrence** — Impartial cross-vendor audit (`self-loop pack --role reviewer` + `self-loop challenge --pillar sham-verification`) checks `NORTH_STAR` directives, probe commands, receipts and diff. Faking green with mocks/stubs, canned passphrases, vacuous probes, rigid shortcuts or unchecked directives preserves the worktree and issues up to **2 severe reprimands & in-place rectifications**; failing twice escalates the worktree + dossier to the Host Agent. Use `self-loop contest` (0 penalty) when live verification or a stale probe blocks you.
- Fail closed on missing or invalid evidence while preserving raw data, owner words and worktrees. Encode recurring lessons as probes or checks and delete the prose. Only the host records owner replies.

## Lead workflow

Keep the coordinator checkout clear of product edits during parallel work.

1. **Intent.** Record owner directives with `self-loop intent add`, inspect `.warp/NORTH_STAR.md` via `self-loop intent show`, and audit decision witnesses and integrity with `self-loop intent audit`. If live E2E checks lack an isolated driver, land a Wave-0 harness under `test/harness/` first so `@FIXTURES` makes real-surface checks cheaper than mocks.
2. **Ownership.** Freeze shared surfaces (`self-loop contract freeze`) and register work via `self-loop wave` or `self-loop fix` (`--after`, `--write-scope`). Split by domain or package (`--allow-cross-domain` only for intentional exceptions).
3. **Triage.** Run `self-loop matrix`; skip MOOT claims, pick one representative per shared failure and resolve `UNKNOWN` infra before blaming a builder.
4. **Dispatch.** Run `self-loop dispatch --ready --json` (`--claims A,B` for an explicit set). Each worker gets an isolated worktree and cached-hint pack with zero probe execution.
5. **Harvest.** Run `self-loop admit --ready --json`. The train checks each diff, verifies shared probes once on the combined tip and isolates culprits (`admittedClaimIds` lists survivors on partial exit `1`). Repair rejected work in place; rebase deferred work.
6. **Certify.** Run cross-vendor audit (`self-loop pack --claim <id> --role reviewer`) and `self-loop promote` (`--require-review` when mandated). Retired/quarantined admissions are evicted cleanly. Publish via `self-loop push --wait-ci`, then run `self-loop gc` and `self-loop sweep`.

## Builder worktree rule

Follow `.warp/dispatch/<claim>.builder.md` inside the assigned worktree only. Respect write fences, frozen exports and independent oracles. Run `self-loop selfcheck --claim <claim>`, leave edits uncommitted for harvest and report results plus residual risks.

## Convergence and release

Cap blind or cross-model review at **2 rounds**; never reset `CONTESTED` to start round 3+. Reproduce core defects, run deterministic gates and return remaining trade-offs to the owner. Report kernel friction via `self-loop feedback report`.

Every kernel update promoted to `main` requires a formal release: sync version/docs, pass tests + `check --strict --docs --context`, push branches with `self-loop push --wait-ci` until remote CI is 100% green, tag (`Patch` fix, `Minor` increment, `Major` for ≥20% architectural/feature change), verify tag CI, publish GitHub Release and run `./install.sh --local`.

Run self-loop <command> --help for exact flags.
