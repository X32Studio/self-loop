---
name: self-loop
description: Turn owner intent into executable claims, coordinate isolated builders and certify a shared candidate before release.
---

# Self-Loop

A claim binds one observable outcome to its owner decision, write fence and probes. Only clean-checkout kernel receipts set green: Candidate Head holds admitted work; Verified Head advances after standing probes pass.

## Axioms

- **Four Pillars** — First Principles · Modularity · Single Source of Truth · Single Control Plane. Start from behavior, give each control plane or capability one `home` + `entry` (no scattered homonyms or engines in route/UI files), and run transitions via the kernel.
- **Occam's Razor** — Do not multiply entities, flags, wrappers or branches. Prefer subtraction and unification (`k=1` is a batch of 1). No <500L file-size gates.
- **4Q** — Verification Throughput · Intent Bitrate · Contract Graph Width · Cleanliness (`self-loop status`). Reuse receipts on identical inputs, ask only outcome-changing questions, parallelize disjoint scopes and delete dead code.
- **Anti-Sham Deterrence** — Cross-vendor audit (`pack --role reviewer` + `challenge --pillar sham-verification`) checks `NORTH_STAR` directives, probes, receipts and diff. Faking green (mocks, canned passphrases, vacuous probes, shortcuts, unchecked directives) earns up to **2 reprimands, rectified in place** (worktree kept); failing twice escalates to the Host Agent. Use `contest` (0 penalty) when live verification or a stale probe blocks you.
- **Object agnosticism** — `src` (incl. Lean 4 `.lean`) never hardcodes entity, actor, role or connector names, key prefixes or IDs; capabilities read config over opaque IDs. `init` scaffolds `.warp/config.json` `agnosticPolicy` (`forbiddenLiterals`, `forbiddenKeyPrefixes`, `forbiddenRoleEnums`, `allowPaths`); `status`/`check`/`pack` warn while `unconfigured` (`"exempt": true` for domain-free libraries).
- Fail closed on missing or invalid evidence; preserve raw data, owner words and worktrees. Encode lessons as probes or checks, not prose. Only the host records owner replies.

## Lead workflow

Keep product edits out of the coordinator checkout in parallel work.

1. **Intent.** Record directives (`intent add`), review `NORTH_STAR.md` (`intent show`), audit witnesses (`intent audit`) and declare `agnosticPolicy`. Lacking an isolated E2E driver, land a Wave-0 `test/harness/` first so `@FIXTURES` beat mocks.
2. **Ownership.** Freeze shared surfaces (`contract freeze`), declare single-home domains/subdomains in `domains.json` + `layerRules`, and register work (`wave` / `fix`). Split by whole module home (`--allow-cross-domain` only by intent), never duplicating a control plane inside a narrow fence.
3. **Triage.** Run `matrix`; skip MOOT claims, take one representative per shared failure, fix `UNKNOWN` infra before blaming builders.
4. **Dispatch.** Run `dispatch --ready --json` (or `--claims A,B`). Each worker gets an isolated worktree and cached-hint pack; no probes run.
5. **Harvest.** Run `admit --ready --json`. The train checks each diff, runs shared probes once on the combined tip, isolates culprits (`admittedClaimIds` on exit `1`); repair rejected work in place, rebase deferred work.
6. **Certify.** Run `check --strict` (with `selfcheck` and `admit`, blocks `object-coupling`, `homonym-growth`, `unlayered-source`, `domain-unowned-file`, `domain-dep-violation`, `domain-deep-import-growth` and `cycle-growth`), cross-vendor audit (`pack --role reviewer`) and `promote` (`--require-review` when mandated). Publish via `push --wait-ci`, then `gc` and `sweep`.

## Builder worktree rule

Follow `.warp/dispatch/<claim>.builder.md` in the assigned worktree only. Respect write fences, frozen exports and oracles. Run `self-loop selfcheck --claim <claim>`, leave edits uncommitted for harvest; report results and residual risks.

## Convergence and release

Cap blind/cross-model review at **2 rounds**; never reset `CONTESTED` for round 3+. Reproduce core defects, run deterministic gates, return trade-offs to the owner. Report kernel friction via `feedback report`.

Each kernel update on `main` ships as a release: sync version/docs, pass tests + `check --strict --docs --context`, `push --wait-ci` until remote CI is 100% green, tag (`Patch` fix, `Minor` increment, `Major` ≥20% architecture/feature change), verify tag CI, publish GitHub Release, run `./install.sh --local`.

Run self-loop <command> --help for exact flags.
