# Enforcement Debt (Pointer Stub)

> Authoritative open-debt and unimplemented-scope ledger now lives in [`docs/MONO.md#2-unimplemented-partial--planned-designs`](docs/MONO.md#2-unimplemented-partial--planned-designs) (`P-0023`, `F-0020`, `D-0057`, `D-0069`). This root file is kept as a `<= 45`-line pointer stub enforced by `scripts/lib/anti-rot-gate.mjs` (`doc-sprawl:debt-bloat`).

## Active Debt Pointers

| Area | Governing Pointer | Summary of Open Limit |
|---|---|---|
| **Mono SSOT Open Debt** | [`docs/MONO.md` §2](docs/MONO.md#2-unimplemented-partial--planned-designs) | Exhaustive registry of `[UNIMPLEMENTED]` and `[PARTIAL]` subsystems (`public-readme-reposition`, `codecommit-push-account-visibility`, `codepipeline-and-batch-builds`, `standalone-agy-runner`, `time-budget-production-cutover`, `feature-loop-sibling`). |
| **AWS CodeCommit HTTPS/SSH Visibility** | `D-0053 Option (a)`, `F-0013` | HTTPS/SSH CodeCommit remote URLs omit the AWS account ID (only GRC binds push and CI-read accounts by construction); `R-0007-actor-a` also proposes refusing `gates.require: []` while `protected` is non-empty. |
| **Prepared Workspace Liveness & Host Bound** | `D-0025`, `F-0012`, `F-0015` | `Load N` lists unrecorded `prepared workspace` entries with a `live` worktree alongside active leases, while a launch-acknowledgement event and OS start-time token remain open enhancements (`docs/MONO.md` §2 `standalone-agy-runner`). |
| **Time-Budget Production Cutover** | `D-0040` | Offline positive-evidence (`plan-time-binding/v1`) verifier awaits live production cutover (`docs/MONO.md` §2 `time-budget-production-cutover`). |
| **Judgment-Only Rules (Rung 4)** | `REQUIREMENTS.md`, `SKILL.md`, `EXPERIENCE.md` | Semantic intent alignment, realistic critic framing, and general-vs-hack judgment stay on Rung 4 by design (`L-0002`: v0.2 outer deciding orchestrator was deleted; scripts enforce construction boundaries and factual gates only). |

## Rules for Updating

1. Never append prose tables or round history here; add or retire open gaps in [`docs/MONO.md` §2](docs/MONO.md#2-unimplemented-partial--planned-designs) and mirror status (`dashed=1`) in [`docs/architecture.drawio`](docs/architecture.drawio).
2. Keep this file `<= 45` lines and `0` `D-0069` private leaks.
