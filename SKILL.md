---
name: self-loop
description: Turn owner intent into executable claims, coordinate isolated builders and certify a shared candidate before release.
---

# Self-Loop

This is the single governing meta-document. A claim connects one observable outcome to its owner decision, write boundary and probes. Kernel receipts from clean checkouts establish what passed. Candidate Head holds admitted work. Verified Head advances after standing obligations pass.

## Axioms

- **Four Pillars** — First Principles · Modularity · Single Source of Truth · Single Control Plane. Start with the behavior, assign ownership and use the kernel for every transition.
- **Occam's Razor** — do not multiply entities, flags, wrappers or branches beyond necessity. Prefer subtraction & unification. k=1 is a batch of 1. No <500L file-size gates.
- **4Q** — Verification Throughput · Intent Bitrate · Contract Graph Width · Cleanliness. Reuse evidence for identical inputs, ask only for decisions that change the outcome, parallelize independent ownership and keep product code lean. Use `self-loop metrics` to check the result.
- **Anti-Sham Deterrence** — Impartial cross-vendor audit (`self-loop pack --role reviewer` + `self-loop challenge --pillar sham-verification`) inspects `NORTH_STAR` directives, probe commands, observed receipts and diff. Faking green with mocks/stubs, canned passphrases, vacuous probes, rigid shortcuts or unchecked directives preserves your worktree and issues up to **2 severe reprimand & mandatory rectification orders**; failing twice strips subagent authority and escalates the worktree + dossier to the Host Agent. If live verification or a stale probe blocks you, run `self-loop contest` (0 penalty).
- Fail closed on missing or invalid evidence. Preserve raw data, owner words and unresolved work. Only the host records owner replies.

## Lead workflow

The Lead orchestrates. Keep the coordinator checkout clear of product edits during parallel work.

1. **Intent.** Run `self-loop intent sense`. Use the intent-negotiator routing card for ambiguity or high impact. Bind decisions to probes or write fences. Check missing evidence with `self-loop intent audit`.
2. **Ownership.** Use `self-loop contract freeze` for shared surfaces. Register a graph with `self-loop wave` or one behavior with `self-loop fix`. Declare prerequisites with `--after` and fence writes with `--write-scope`. Split by domain or workspace package. Cleanup and named contract updates can span owners. Use `--allow-cross-domain` or `allowCrossDomain` in a wave for an intentional exception.
3. **Triage.** Run `self-loop matrix`. Skip MOOT work and choose a representative per common failure. Resolve UNKNOWN infrastructure before blaming a builder.
4. **Dispatch.** Run `self-loop dispatch --ready --json`. Give each worker its own directory and pack. Dispatch uses stored receipts for hints and runs no probes. Use `--claims A,B` or `--claim A,B` for an explicit set. A single `--claim A` keeps the legacy response.
5. **Harvest.** After builders selfcheck, run `self-loop admit --ready --json`. The train checks each diff, then verifies shared obligations on the combined tip. A partial admission exits 1. Read `admittedClaimIds` before retrying. Repair rejected work in place and rebase deferred work on the current candidate. Preserve outstanding edits before any reset.
6. **Certify.** Run independent cross-vendor audit (`self-loop pack --claim <id> --role reviewer`) and `self-loop promote` (`--require-review` when cross-vendor audit is required) to verify standing obligations. Retired/quarantined admissions are evicted cleanly. For authorized publication use `self-loop push --wait-ci`. Finish with `self-loop gc` and `self-loop sweep`.

## Builder worktree rule

Read the assigned `.warp/dispatch/<claim>.builder.md` and follow that pack over Lead-only instructions. Edit only inside the dispatched worktree. Respect fences, frozen exports and independent oracles. Run `self-loop selfcheck --claim <claim>` there. Return the result and remaining risks. Leave edits for the Lead to harvest.

## Convergence and release

Cap blind, cross-model and adversarial review at **2 rounds**. Never reset CONTESTED to start another round. Reproduce substantive defects, run deterministic gates and return unresolved trade-offs to the owner. Use `self-loop contest` for obsolete probes and `self-loop feedback report` for kernel friction.

Every kernel update promoted to main requires a formal release. Synchronize version and docs, run tests and strict checks, tag, then push with `--wait-ci`. Use Patch for fixes, Minor for increments and Major (X.0.0) for ≥20% major feature or architectural change. On failure inspect failed logs, reproduce cleanly, fix and recertify. Wait for the full remote CI matrix to pass before creating the GitHub Release and running `./install.sh --local`.

Run self-loop <command> --help for exact flags.
