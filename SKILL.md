---
name: self-loop
description: Turn owner intent into executable claims, coordinate isolated builders and certify a shared candidate before release.
---

# Self-Loop

A claim binds one observable outcome to its owner decision, write fence and probes. Only clean-checkout kernel receipts establish green: Candidate Head holds admitted work; Verified Head advances after standing probes pass.

## Axioms

- **Four Pillars** — First Principles · Modularity · Single Source of Truth · Single Control Plane. Start from the behavior, assign one owner per surface and run every transition through the kernel.
- **Occam's Razor** — Do not multiply entities, flags, wrappers or branches beyond necessity. Prefer subtraction and unification (`k=1` is a batch of 1). No <500L file-size gates.
- **4Q** — Verification Throughput · Intent Bitrate · Contract Graph Width · Cleanliness (`self-loop status`). Reuse receipts on identical inputs, ask only outcome-changing questions, parallelize disjoint scopes and delete dead code.
- **Anti-Sham Deterrence** — Impartial cross-vendor audit (`pack --role reviewer` + `challenge --pillar sham-verification`) checks `NORTH_STAR` directives, probes, receipts and diff. Faking green (mocks, canned passphrases, vacuous probes, rigid shortcuts, unchecked directives) earns up to **2 reprimands, rectified in place** (worktree kept); failing twice escalates to the Host Agent with the dossier. Use `self-loop contest` (0 penalty) when live verification or a stale probe blocks you.
- **Object agnosticism** — `src` (incl. Lean 4 `.lean`) never hardcodes entity, actor, role or connector names, key prefixes or IDs; they live in config/seed data; capability checks read config. List them in `.warp/config.json` `agnosticPolicy` (`forbiddenLiterals`, `forbiddenKeyPrefixes`, `forbiddenRoleEnums`, `allowPaths`); unset, the gate is silent.
- Fail closed on missing or invalid evidence; preserve raw data, owner words and worktrees. Encode recurring lessons as probes or checks, not prose. Only the host records owner replies.

## Lead workflow

Keep product edits out of the coordinator checkout in parallel work.

1. **Intent.** Record owner directives (`self-loop intent add`), review `NORTH_STAR.md` (`intent show`), audit witnesses and integrity (`intent audit`) and declare `agnosticPolicy`. Lacking an isolated E2E driver, land a Wave-0 `test/harness/` first so `@FIXTURES` make real checks cheaper than mocks.
2. **Ownership.** Freeze shared surfaces (`self-loop contract freeze`) and register work via `self-loop wave` / `fix` (`--after`, `--write-scope`). Split by domain or package (`--allow-cross-domain` only by intent).
3. **Triage.** Run `self-loop matrix`; skip MOOT claims, take one representative per shared failure, fix `UNKNOWN` infra before blaming a builder.
4. **Dispatch.** Run `self-loop dispatch --ready --json` (or `--claims A,B`). Each worker gets an isolated worktree and a cached-hint pack; no probes run.
5. **Harvest.** Run `self-loop admit --ready --json`. The train checks each diff, runs shared probes once on the combined tip, isolates culprits (`admittedClaimIds` = survivors on partial exit `1`); repair rejected work in place, rebase deferred work.
6. **Certify.** Run `self-loop check --strict` (it, `selfcheck` and `admit` block new `object-coupling`), cross-vendor audit (`pack --claim <id> --role reviewer`) and `self-loop promote` (`--require-review` when mandated). Retired/quarantined admissions are evicted. Publish via `self-loop push --wait-ci`, then `self-loop gc` and `self-loop sweep`.

## Builder worktree rule

Follow `.warp/dispatch/<claim>.builder.md` inside the assigned worktree only. Respect write fences, frozen exports and independent oracles. Run `self-loop selfcheck --claim <claim>`, leave edits uncommitted for harvest; report results and residual risks.

## Convergence and release

Cap blind or cross-model review at **2 rounds**; never reset `CONTESTED` to start round 3+. Reproduce core defects, run deterministic gates, return trade-offs to the owner. Report kernel friction via `self-loop feedback report`.

Each kernel update on `main` ships as a release: sync version/docs, pass tests + `check --strict --docs --context`, `self-loop push --wait-ci` until remote CI is 100% green, tag (`Patch` fix, `Minor` increment, `Major` ≥20% architecture/feature change), verify tag CI, publish the GitHub Release, run `./install.sh --local`.

Run self-loop <command> --help for exact flags.
