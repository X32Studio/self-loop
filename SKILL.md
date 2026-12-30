---
name: self-loop
description: Turn owner intent into executable claims, coordinate isolated builders and certify a shared candidate before release.
---

# Self-Loop

A claim binds one observable outcome to its owner decision, write fence and probes. Clean-checkout kernel receipts define green: Candidate Head holds admitted work; Verified Head advances after standing probes pass.

## Axioms

- **Four Pillars** — First Principles · Modularity · Single Source of Truth · Single Control Plane. Give each capability or control plane one `home` + `entry`, and run state transitions via the kernel.
- **Wrong-Design & 2-Strike Deterrence** — Audit (`pack --role reviewer` + `challenge --pillar <pillar>`) and strict gates block wrong designs: `dual-control-plane` (`k>1` routers/gates/pipelines or domain/crypto/orchestration in route/UI), `boundary-coupling` (non-entry deep imports, lower->upper tiers, splitting one capability across dirs/crates, prefix/suffix-renaming to dodge homonyms, alias/UFCS evasion), `dual-truth` (duplicate schemas/tables), `case-overfit` (hardcoded samples/tables), and `sham-verification` (mocks, canned passphrases, vacuous probes, shortcuts, betrayed `NORTH_STAR` directives). Any Four-Pillars or sham conviction records a **Strike** (**2 reprimands, rectified in place** with worktree kept -> Host-Agent escalation). Use `contest` (0 penalty) on stale probes or live blockers.
- **Occam's Razor & 4Q** — Do not multiply entities, flags, wrappers or branches (`k=1` is a batch of 1). No <500L file-size gates. Optimize Throughput, Intent Bitrate, Graph Width and Cleanliness (`status`): reuse receipts, ask only outcome-changing questions, parallelize disjoint scopes and delete dead code.
- **Object agnosticism** — `src` (incl. Lean 4 `.lean`) never hardcodes entity, actor, role or connector names, key prefixes or IDs; capabilities read config over opaque IDs. `init` scaffolds `.warp/config.json` `agnosticPolicy` (`forbiddenLiterals`, `forbiddenKeyPrefixes`, `forbiddenRoleEnums`, `allowPaths`); `status`/`check`/`pack` warn while `unconfigured` (`"exempt": true` for domain-free libraries).
- Fail closed on missing evidence; preserve raw data, owner words and worktrees. Encode lessons as probes or checks. Only the host records owner replies.

## Lead workflow

Keep product edits out of the coordinator checkout in parallel work.

1. **Intent.** Record directives (`intent add`), check `NORTH_STAR.md` (`intent show`), audit witnesses (`intent audit`) and set `agnosticPolicy`. Land a Wave-0 `test/harness/` first so `@FIXTURES` beat mocks.
2. **Ownership.** Freeze shared surfaces (`contract freeze`), declare strict domains/subdomains in `domains.json` (`strict`, `strictEntries`, `noCycles`, `maxHomonyms`, `maxFanOut`, `tier`, fail-closed `allowDeps`), and register work (`wave` / `fix`) by whole module home (`--allow-cross-domain` only by intent).
3. **Triage.** Run `matrix`; skip MOOT claims, take one representative per shared failure, fix `UNKNOWN` infra first.
4. **Dispatch.** Run `dispatch --ready --json` (or `--claims A,B`) for isolated worktrees and cached-hint packs.
5. **Harvest.** Run `admit --ready --json`. The train checks each diff, runs shared probes once on the tip, isolates culprits (`admittedClaimIds` on exit `1`); repair in place, rebase deferred work.
6. **Certify.** Run `check --strict` (with `selfcheck` and `admit`, blocks `object-coupling`, `homonym-growth`, `unlayered-source`, `domain-unowned-file`, `domain-dep-violation`, `domain-deep-import`, `domain-deep-import-growth`, `domain-fanout-exceeded`, `module-cycle` and `cycle-growth`), cross-vendor audit and `promote` (`--require-review` when mandated). Publish via `push --wait-ci`, then `gc` and `sweep`.

## Builder worktree rule

Follow `.warp/dispatch/<claim>.builder.md` in the assigned worktree only. Respect write fences, frozen exports and oracles. Run `self-loop selfcheck --claim <claim>`, leave edits uncommitted for harvest; report results and residual risks.

## Convergence and release

Cap blind review at **2 rounds**; never reset `CONTESTED` for round 3+. Reproduce core defects, run gates, return trade-offs to the owner. Report friction via `feedback report`. Ship every `main` kernel update as a release: sync version/docs, pass tests + `check --strict --docs --context`, `push --wait-ci` until remote CI is green, tag (`Patch`/`Minor`/`Major` ≥20% change), publish GitHub Release, run `./install.sh --local`.
