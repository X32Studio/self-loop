# The loop's records

How a self-loop keeps its own documents so every agent knows where to look and whether what it reads is true: records are working material, managed by mechanism.

## What went wrong without it (target product S4, 2026-11-18..20)

- 3.8 GB (~76,000 files) of records, lead rulings, requirements, and `/tmp/example-app-*` logs sat unindexed in scratch space that a reboot clears.
- One design note reached 1,689 lines mixing current state with "Round N" history, edited in place without versions.
- Reports cited drifting `file:line` numbers; rulings sat in one file with no status; briefs listed paths by hand; memory notes copied facts held elsewhere.

## Layout

One versioned records repo per product loop outside scratch space, created before round 1. By default `self-loop.mjs init` creates a nested Git-ignored repo at `<product>/.self-loop/` (`.gitignore`, or `--local-exclude` in `.git/info/exclude`; tracked paths fail closed). Explicit external `--records <dir>` uses the same layout without touching parent ignores. Detached role worktrees exclude `.self-loop/` and `audit-access.mjs` forbids non-lead reads. Worktrees, deps, builds, and temp dirs never live in records.

| Kind | Path | Writer | Changes | Cited as |
|---|---|---|---|---|
| Purpose | `purpose/P-NNNN.md` | `records-check.mjs --publish-authority` from admitted claims | append-only; later entry may supersede | `P-NNNN` |
| Decisions | `decisions/D-NNNN.md` | `records-check.mjs --publish-authority` from an admitted projection or selected owner item | immutable; status changes via new decision with `supersedes` | `D-NNNN` |
| Design | `design/<area>.md` | `call.mjs`, from actor `out/design/<area>.md` | edited in place, current state only; history in Git | `design/<area>.md@<commit>` |
| Rounds | `rounds/<NNNN>-<role>.md` | `call.mjs`: task, report verbatim, view commit; judge uses `out/public.md` | immutable | `R-NNNN-<role>` |
| Sealed | `sealed/` | critic (held-out cases), `call.mjs` (judge full record, log, audit, outputs) | immutable; judge and lead only; public cases live in product | path at commit |
| Evidence | `evidence/<NNNN>/` | `call.mjs` per attempt (`<step>-<k>` log/audit/`out/`, plus `<step>-<k>-comments.json` on D-0016 refusal); `trajectory.mjs append` (`ci-<sha12>-<n>/receipt.json`) | immutable | path plus SHA-256 |
| Normal-entry inventory | `evidence/normal-entry/` | coordinator (lead) | edited in place, current snapshot only; history in Git | path at commit |
| Blueprint evidence | `evidence/blueprint/` | lead, baseline CI receipts from `ci-green.mjs --out` | immutable | records path |
| Hand-offs | `metrics/handoffs.jsonl` | `call.mjs`, one line per successful role call | append-only | line, by its record ID |
| Trajectory | `metrics/trajectory.jsonl` | lead (`trajectory.mjs append`), one row per ruling + CI reading + VERSION-only `tip` | append-only | line, by round |
| Alarms | `metrics/alarms.jsonl` | `self-loop.mjs tick`, one line per stall period + action taken | append-only | line, by its key |
| Windows | `metrics/windows.jsonl` | `window.mjs open\|close`, bounded horizon window events | append-only | line, by `W-NNNN` |
| SSOT sync | `metrics/ssot-sync.jsonl` | `ssot-check.mjs attest`, one line per authority doc sync/no-contract-change | append-only | line, by entry ID |
| Owner batches | `owner/B-NNNN.md` | `decisions.mjs send` from verified Reviewer or Judge artifact | immutable | `B-NNNN` |
| Owner answers | `owner/answers.jsonl` | `decisions.mjs answer --word` (confirmed capture) and `replace` (no words) | append-only | line, by batch |
| Interventions | `interventions/I-NNNN.md` | lead | append-only | `I-NNNN` |
| Lessons | `lessons/L-NNNN.md` | lead | append-only; `applies-to: skill / product / both` + change | `L-NNNN` |
| Engines | `engines/<engine>.md` | init, activation and certified engine sync | pinned by path and SHA-256 | at commit |
| Backtests | `backtests/<date>/` | builder, reviewers, grader (separate) | immutable | path |
| Research | `research/<topic>.md` | lead or research agent | edited in place, dated | `research/<topic>.md@<commit>` |
| Blueprint | `blueprint/F-NNNN.md` | `blueprint.mjs publish` from an admitted ruling | verified projection, no `status:` field | `F-NNNN` |
| Feature status | `metrics/blueprint.jsonl` | `blueprint.mjs set`, one event per status change + evidence | append-only | line, by feature |
| Plan | `plans/PL-NNNN.md` | `plan.mjs compile` from admitted packages or a verified scope revision | immutable; revised via new plan with `supersedes:` | `PL-NNNN` |
| Prune | `prune/PR-NNNN.md` | `lib/records-prune.mjs` (`clean`/`prune`/`records gc`/`compact`/`records-check --prune`) | immutable | `PR-NNNN` |
| Forecast observation | `forecasts/FO-<digest>.json` | lead, explicit-path records commit | immutable; digest is SHA-256 of exact UTF-8 JSON bytes | path at commit plus SHA-256; no `citedAs` |
| Repository | `README.md`, `records.json`, `loop.json`, `.gitignore`, `.githooks/pre-commit` | lead, `self-loop.mjs init`, `hooks install --records` | edited in place | — |
| Index | `INDEX.md` | generated by `records-check.mjs` | regenerated | — |
| Blueprint view | `BLUEPRINT.md` | generated from blueprint and status events | regenerated | — |
| Owner words | `owner/words.jsonl` | `owner-words.mjs capture` or `sync`, verbatim | append-only | line by its W-xxxxxxxxxx ID |
| Owner intake | `owner/intake.jsonl` | `owner-words.mjs intake` (private) | append-only | line by its W-xxxxxxxxxx ID |
| Owner word marks | `owner/word-marks.jsonl` | `owner-words.mjs mark` (`direction`/`answer`/`routine`/`not-owner`; latest valid holds) | append-only | line by its W-xxxxxxxxxx ID |
| Rules | `AGENTS.md` | lead | edited in place | at commit |

Forecast observations (`plan-forecast/v1`, distinct from `plan-time/v2` in `plans/PL-NNNN.md`) register in `records.json` `extraKinds`:

```json
{"kind":"Forecast observation","path":"forecasts/FO-<digest>.json","changes":"immutable","settlesOwnerWords":false}
```

- No `citedAs`; filename digest is lowercase 64-hex SHA-256 of exact UTF-8 bytes (no self-hash). `scripts/lib/plan-time.mjs` reads committed blobs at one query commit (ignoring worktree edits); missing/invalid/conflicting forecasts remain visible uncertainty.
- Forecast updates never alter execution plans or delegation (plan changes need supersession); restarts preserve root start, deadline, minimum, promises, and checkpoints; never widens `PUBLIC_KINDS` or proves usable delivery (`DEBT.md`).

### Publication and use (F-0027 C9–C10)

`loop.json` carries `authorityCut: {schema:"self-loop-authority/v1",records,product}`. Pin the original activation parent and verified product tip, with null records only at genesis. Keep the existing provenance baseline. Historical status attaches to exact original bytes, ledger prefixes and product ancestry. Old IDs alone grant no authority. Restore missing history before retrying.

`briefs` maps shared, reviewer, actor, critic and judge to five distinct regular Markdown files under `engines/`. The reviewer template is `assets/brief-frame-reviewer.md`. Bind `engineDigests` by role. At the launched view verify paths and actual bytes against the activated or certified digests. Unrecognized local changes require independent migration. See [activation and replay](assets/reference-cli-and-gates.md#activation-and-replay).

The staged hook and private-index writers compare both sides of the full proposed tree with the committed parent, including modes, moves, append prefixes, tombstones and generated views. A staged grant cannot authorize its own change. Protect policy changes with prior authorization. Publish all admitted `authorityRecords` rows (`path,text,claimId`) from one ruling together or project one selected batch item by W. A pending purpose pointer cannot serve as a requirement. Publication requires an effective selected item for each `B-NNNN#N` open value reference. Use the source proposal’s `feature` metadata (id, title, depends) and the handoff phase for feature projection. Replay publication against its original parent and recheck current sources at use. Landing binds the audited attempt, role settings, brief and rendered task hashes, plan and package, exact product base, commit, tree and actual changed paths.

### Time-binding evidence contract

Normative freeze: `f81d0e8:evidence/0012/admitted-positive-final/` (`effective-contract.json`, `manifest.json`, `admission.json`, `current-regression.json`, `examples.json`, `packages.json`) + `f81d0e8:evidence/0012/clarification-grok/` (historical: `cc91f1d:evidence/0012/admitted-positive-evidence/`, A1–A5 in `cc91f1d:evidence/0012/positive-grok/ruling.json`).

- **Storage**: reuses **Evidence** at `evidence/<NNNN>/time-binding/TB-<lowercase-64-hex>.json` (regular Git blob; filename = exact-byte SHA-256; no `records.json`/`PUBLIC_KINDS` change). Corrections append with `supersedes`; conflicts yield `unknown`.
- **Envelope (`plan-time-binding/v1`)**: `schema`, `type` (`scope|release|event`), `rootRef`, `planRef`, `basedOn` (full records SHA), `sourceRef`, `authorizationRef`, `authorizationSelector`, `provenanceRefs`, `supersedes`, `claim`. `Ref` = `{repository,commit,path,sha256}`; root/plan/scope operands must exist at `basedOn`.
- **Claim digest**: reject duplicate keys and non-RFC8785 numbers. Digest = SHA-256 of RFC8785 UTF-8 `{type,rootRef,planRef,basedOn,claim}` (distinct from filename digest).

| Claim | Structured fields and required meaning |
|---|---|
| Scope | `criteria: [{ref,selector,purpose:minimum\|promise,promiseId,packages}]`, `releasePackages: string[]`, `deferred: [{package,authorityRef,selector,reason}]`, `gatePolicyRefs: Ref[]`. Assess every minimum/promise criterion, dependency closure, and release terminals; omitted packages must be explicitly optional in the unique pinned authority fragment (whole-token ID) and outside required closure. Missing enumeration = `unknown`. Negative/deferred-required/mismatched scopes never authorize release ETA. |
| Release | `scopeRef`, `candidate: {repository,sha,tree,destination:{host,repository}}`, nonempty `recipient`/`channel`, `gateRefs: [{kind,ref}]`, `criteriaResults: [{criterion:{ref,selector},evidenceRefs,availability:{artifactSha256,recipient,channel,usable},result:pass\|fail\|unknown}]`. One exact candidate passes all targeted criteria + gates together; recipient != implementer-only; availability SHA-256 binds artifact/tree, recipient/channel, `usable === true`; partial candidates never combine. |
| Event | `event: forecast-published\|release-available\|handoff-completed`, `subjectRef`, `at` (UTC ISO `Z`), nonempty `basisRefs: Ref[]`. Attests exact FO, Release binding, or public handoff, digest, root/plan, time, and recipient/channel. Publication = public records channel; release availability requires criterion-complete availability + green gates held; completed handoff != usable delivery. |

Resolve criteria/promises independently per branch; sources must carry the same structured claim or endorse its canonical digest (lead cannot self-endorse).

#### Public sources and recording trust

- **Allowed paths**: `plans/`, `forecasts/`, `decisions/`, `purpose/`, `blueprint/`, `rounds/`, `reviews/`, `design/`, `docs/`, `evidence/`, plus exact `metrics/handoffs.jsonl`, `metrics/trajectory.jsonl`, `metrics/blueprint.jsonl` (no sealed/private/auth/transcript/session or `.gz`/`.log`). Authorization refs: `decisions/D-NNNN.md`, `purpose/P-NNNN.md`, `delegations/T-NNNN.md`; gate-policy refs may add pinned `loop.json`.
- **Selectors (`authorizationSelector`, required)**: RFC6901 JSON pointer (`""` = whole JSON) or exact Markdown heading (`#` prefix through next equal/lower heading; multiple matches = `unknown`). Selected fragment must hold whole-token operation and (`handoff.id`, `handoff.role`, `handoff.task` natively; `author`, `role`, `requestId` externally).
- **Native**: provenance ref to `metrics/handoffs.jsonl` (`id,role,step,view,task,files,record`); `sourceRef.path` in `files` outside `sealed/` with matching hash; auth at `view`; `view < handoff <= Q`; only `reviewer`/`judge` qualify (`actor`/`critic` -> `source-unverified`).
- **External**: JSON source with `author`, `role` (`reviewer|judge|time-observer|independent-assessor`), `requestId`, and RFC8785-equal `claim` or `endorsesClaim`. Auth fragment has whole-token `author`, `role`, `requestId`, operation (`scope-assess|release-assess|event-attest`); auth != source/binding; same-repo ancestry `auth < source < binding <= Q` (cross-repo uses pinned cut; auth at `basedOn`). External `provenanceRefs` carry platform (`status`/`latestTerminalStatus === "completed"`, `hasPendingChildRuns === false`, `taskId === source.requestId`, `childThreadId === source.author`, `childRunId === latestTerminalRunId`) and `archive-hashes` (direct filenames -> lowercase SHA-256; no traversal).
- **Trust boundary**: proves correspondence/authorization under archive recording provenance, not recorder integrity, physical clock, or model attestation. Implementer/forecast author cannot self-endorse; unauthenticated -> `source-unverified`; synthetic archives label stipulated roots and never create production events; contradictions -> `evidence-conflict`.

#### Archived gates, clocks and projection

- **Gates**: derived from pinned policy (never Release `gateRefs`). CI uses pinned `loop.json` `gates.require` (missing = `unknown`, `[]` = none) via offline `rowReceiptProblem`/`problemWithReceipt` + host/repo/SHA/apps `success`/`missing: []`. Suite uses `receiptProblem` (canonical repo, SHA/tree, green, command, summary, log digest; VERSION-only tips need original-object proof). Unsupported gates = `unknown`.
- **Evaluator (`scripts/lib/plan-time-evidence.mjs`)**: `evaluateTimeEvidence({stateAtQ,plan,forecastHistory,historicalSnapshots,now,clockMode}) -> EvidenceProjection` (`--no-replace-objects`, keyed by `basedOn`, no live/worktree/HEAD/network fallback or trust flags), returning `scopeByObservation`, `eventsBySubject`, `releaseEvidence`, `releases` (`verification`, `currentAvailability`), `historicalDoneByObservation`, `checkpointResolutions`, `findings`.
- **Projection & clocks**: joins into `budget`, `promises`, `renderMeasures`; `progress.releases` separates historical delivery vs current regression; `forecast.releaseEta` needs verified Scope; `deliveredAt` requires verified `release-available` Event on verified Release (`delivered-on-time`/`delivered-late` vs deadline; unverified time -> `active`/`due-now`/`overdue`; no deadline -> `unspecified`). Git dates/`recordedAt`/`asOf`/`outlook.outcome.deliveredAt` are not event proof. Checkpoints require timely valid descendant FO on same PL/root; later proof never erases misses; missing optional evidence never blocks ready work.

### Ledgers, hand-offs, blockers, windows and batches

- **Hand-offs (`metrics/handoffs.jsonl`, `scripts/lib/handoff.mjs`)**: one line per violation-free call committed with its files: `id`, `time`, `phase`, `round`, `step`, `attempt`, `agent` (`runner` incl. `paseo:better-paseo-antigravity` per `D-0066`, configured model, `observedModel`, multi-turn `observedModels`, cost, seconds), `view`, `briefs`, task digest, `product: { base, commit }`, exit code, audit counts, `features`, public record, `files`, `nonce`.
  - For `reviewer-distill*`, `reviewer-frame*` and `judge-frame*`, `projectedWordsDigest` is the lowercase SHA-256 of the exact read-only `projected-words.json` bytes from `view`. Each projected entry contains `id`, `time`, `source`, `sha256`, `text` and `intake`. The private ledgers stay outside public views.
  - `artifacts[]` entries hold `{ path, sha256, schema }`. The digest binds the exact bytes of the committed path in `files`. A Reviewer’s `self-loop-proposal/v1` lives at `evidence/<NNNN>/<step>-<attempt>/out/proposal.json`. An independent `judge-frame*` call records `self-loop-ruling/v1` at `sealed/judge/<NNNN>/<step>-<attempt>/out/ruling.json`.
  - Proposals carry `sourceWords`, `sourceDecisions`, a `claims` array with distinct `claimId` values, optional `packages` and a required `noChangeReason` for empty claims. The ruling binds `proposalHandoff` and `proposalDigest`, gives `wordAssessments` and `claimRulings` with their basis, and lists `admittedClaimIds` drawn only from `SOUND` + `KEEP` claims. Proposal and ruling digests in provenance headers use SHA-256 of canonical JSON. The Judge must use a different session and vendor.
  - Owner-authorized micro-patches (D-0072 Policy ③B, D-0064 T5) record `LP-NNNN`, `role: "lead-patch"`, product base and commit, files, `criticFiles`, line counts, reason, verify and audit tree. Both modes cap additions plus deletions at 20 across 3 regular text files and 2 consecutive patches per phase. Successful Actor, Critic or Judge work resets the counter. Deferral does not. Require independent post-patch Critic coverage on the candidate even for code Judge arbitration, the exact suite and configured CI on both platforms. Independent no-dispute Critic (`audit.violations === 0`, `VERDICT: PASS|CONVERGED`, `ACCEPTANCE: pass`, `DISPUTES: -`, `OPENED: -`) certifies convergence directly (`D-0064` T10). Actor reports carry **Horizontal Sweep** (`D-0067`).
  - `reviewer-frame` establishes phase frame; `reviewer-architecture` commits zero product changes (`commit === base`), writes `evidence/<NNNN>/<step>-<k>-arch-facts.json` (`compareArchFacts` `T3` baseline, `D-0058`), and resets `T1`/`T3` cadence.
  - Post-`provenanceBaseline` `critic`/`actor`/code `judge` calls carry `dispatch: { plan, package, files }` (`D-0060`). `call.mjs` stages host `suite-receipt.json` (`D-0061`), purges stale cached receipts, reclaims workspace payloads keeping `<ws>/call.json` (`F-0015`), filters `<ws>/out/` via `collectCleanOutFiles` (dropping DB/cache/`tmp`/`node_modules`/`.git`/binary dumps, `> 2 MiB` files, and non-canonical attachments past `64` files / `10 MiB`, logging `excludedOutPaths`/`excludedOutCount`), caps `*-audit.json` at `<= 1 MiB` (`serializeBoundedAudit`, preserving Tier-0 flags and truncating `> 240`-char previews with `commandHash`/`commandBytes`), and checks `prune/PR-NNNN.md` against attempt reuse.
  - Pre-window closed hand-offs (excluding `lead-patch` and live `comment-resolutions.json` judge rows) may compact pruned `files[]` into `filesCompacted: { count, sha256, tombstone }` (retaining `record` and live paths), verified offline against `prune/PR-NNNN.md`.
- **Trajectory (`metrics/trajectory.jsonl`)**: one row per ruling (`role: "judge"|"critic"`, `D-0064` T10/`D-0067`): area, verdict (`CONTINUE|CONVERGED|PASS|REFRAME`), blockers `class:id`, suite counts, `commit`, optional VERSION-only `tip`, and append's CI reading (`ci`, `ciReceipt` at `evidence/<NNNN>/ci-<sha12>-<n>/receipt.json`). `CONVERGED`/`PASS` needs `ci === "success"`; missing `loop.json` yields `ci: "absent"`. Offline check verifies `ciReceipt` SHA and `success`.
- **Blockers (`scripts/lib/blockers.mjs`, D-0024, D-0026)**: disjoint `class:id` lists (`opened`, `closed`, `shelved`, `carried`; exit 64 on overlap). Last compatible structured ruling (first-addition commit, then path) supplies dispositions; whole tokens match; semantic retries don't multiply reviews. `trajectory.mjs append` refuses (exit 2) `opened` keys absent from round judge records (`OPENED:`). Recurrence counts distinct `opened` keys per class (`carried` excluded); partly-closed excludes `shelved`/`carried`. `next` transitions open set: `+opened +carried -closed -shelved`.
- **Judge blocker bar (D-0018)**: judge records whose `view:` includes `decisions/D-0018.md` (or `records.json` `blockerBar`) must contain, per trajectory `opened` key, a block naming the key with `flow:` and `loss:` (`data|wrong-result|false-verdict|disclosure|stuck`). Missing blocks fail `records-check`; recover via `--step judge-<word>`.
- **Alarms (`metrics/alarms.jsonl`)**: `tick` appends once per idle period `{ type: "stall", key: "stall:<phase>:<since>", time, phase, since, source, hours, threshold, unsettled, by: "tick", onStall, action }`. Live while matching phase and last activity; `start`/`next` read-only.
- **Windows (`metrics/windows.jsonl`)**: `window.mjs open|close` writes `open` (`W-NNNN`, `phase`, `startRound`, `horizon` `2..12`, `goal`, `invariants`, `openedAt`, `openedBy`; <= 1 open/phase) and `close` (`verdict: "verified"|"reframed"`, `commit`, `suiteReceipt?`, `ciReceipt?`). `verified` needs committed `CONVERGED` row covering `commit` (`[1-9]\d*/0`), independent judge across unjudged actors above `provenanceBaseline` under committed `loop.json` `judgeIndependence` history (`"vendor"` default; `"model"` opt-in requiring single-model `observedModels`/`observedModel`), green `suite-green`, and green CI if `gates.require` is set (`window-state.mjs` accepts no-dispute Critic verdicts/hand-offs per `D-0064` T10/`D-0067`). `reframed` needs post-open `reviewer-diagnosis` citing `window-horizon:<phase>:<id>`.
- **Owner batches & answers (`owner/B-NNNN.md`, `owner/answers.jsonl`)**: intent batches (`D-0031`) carry `kind: intent`, `requirement: P-NNNN`, `phase:`, `from:`, flattened `Why asked:`, optional `Depends on: question N`, `If question N is answered "<option>":` (<= 1 intent + 1 follow-up per requirement/phase). Historical batches close by verbatim answer `{ batch, time, words, outcome?: "as-recommended"|"amended"|"other" }` or replacement `{ batch: "B-NNNN", time, replacedBy: "B-MMMM", note? }` (`MMMM > NNNN`, `B-MMMM` answered & names `B-NNNN`; `decisions.mjs replace`). Later observations remain on record.
- **Interventions (`interventions/I-NNNN.md`)**: time, owner words, frame, reframe, general question, `raised-first:`, disposition (`rung:`, `carried-by:`), feeding engine question banks.

After activation each new batch binds a verified Reviewer or Judge handoff with an original `self-loop-decisions/v1` artifact. The generated B headers include `source-commit`, `source-digest` and `question-digest`. A captured answer binds the committed batch digest, W ID, original capture commit, verbatim text, hash and one-based items. Only a confirmed word after the batch and before answer publication qualifies. A free observation or `outcome` grants nothing. For mixed replies verify `answerItems` and admitted claim references through a captured assessment. A selection authorizes only its own option. Unresolved or withdrawn items remain open, rejection gives no grant and a conflicting revision names the superseded W. Check effective selections again at use. Completion and replacement require full coverage.

### The owner's words

Before activation the latest valid mark in `owner/word-marks.jsonl` classifies each word: `direction` (`intervention: "I-NNNN"`), `answer` (`batch: "B-NNNN"`), or `routine|not-owner` (`note`). A `direction` mark settles once `I-NNNN` exists. The other marks settle immediately. Without intake, unmarked words settle on citation by Purpose, Decisions, Blueprint, Interventions, Lessons or `extraKinds` with `settlesOwnerWords: true`.

`owner-words.mjs intake` acknowledges committed words by ID. Each event records `id`, `wordSha256` (verbatim UTF-8 text), `capturedAt` (word time), `recordedAt`, `sourceCommit` (records HEAD read by the writer), `facts`, `openQuestions` and `status` (`received` by default or `needs-facts`). Repeating the latest facts, questions and status for the same capture adds no event. Pending transcript captures remain pending.

Stop checks this session’s pending captures and unacknowledged words (no intake or prior settlement). Under pre-activation rules, acknowledged substantive words remain undecided until settled by a mark or assessed as `captured` in `wordAssessments` of a committed `self-loop-ruling/v1` blob verified against a `judge-frame*` hand-off’s `artifacts[]` SHA-256. Citations alone no longer settle those words. `open --json` lists the union in capture order. Add `--hints` for separate `unacknowledged` and `undecided` lists (`F-0027` C1).

Interventions (`interventions/I-NNNN.md`, append-only) carry `words:`, `raised-first: no | <IDs>`, and disposition (`F-0011` A1): `rung:` (`construction|hard gate|screening predicate|question bank|owner-only`) and `carried-by: <mechanism/feature | none: reason>` (missing/bare `none` screens; `screening predicate` matches `PREDICATES` IDs in `scripts/loop.mjs`).
- **Hard fail (`raised-first`)**: != `no` and names no ID, unknown ID, uncommitted record, or earliest adding commit in `HEAD` not strictly `<` every cited word's capture timestamp. Missing line/word/timestamp or shallow history screens; only fully compared passing claims count as raised-first.

`owner-words.mjs metrics` calls `phaseMetrics(records, phase)` (`scripts/lib/owner-metrics.mjs`) on one committed snapshot: per-class settled, open/`awaitingIntervention`, verified `raised-first` share, `wouldHaveFired` predicate replay (`F-0011` A2 on first-parent commits before capture; `stall` at span end; false alarms = firing episodes outside pre-word commits; coverage only), dispositions/`undisposed`, batch `ownerWaiting`, answer `outcome` precision (`as-recommended / answeredWithOutcome`), and unclassified citations (`null` -> `n/a`).

From 2026-11-21, purpose records carry `words: W-xxxxxxxxxx[, ...]` in headers.
Capture/sync deterministically ignore harness envelopes (`Delegated task node:delegated-task:`, `<CONTEXT_SUMMARY>`, `<SYSTEM_MESSAGE>`, leading `<chat-history-summary>`,
and whole-message `<paseo-system ...>` `agent-notification`/`agent-message` envelopes, preserving human text).
Antigravity `PreInvocation` deduplicates strictly against active pending user-step entries.
`owner-words.mjs mark` supports multi-ID batch marking (`--id a,b`, `--ids a,b`, repeated `--id`; exit 64 on bad args); `open` prints verbatim hints.
After activation preserve prior settlements under their original rules. A new citation, unsupported mark, scope ruling or bare captured label cannot resolve substantive debt. Replay the verified source and assessment, admitted claim or reason for no change, and required owner item decisions. Every substantive undecided W blocks phase convergence.

Policy ②A uses a separate scope-only proposal and ruling. Read-only `scope-inputs.json` supplies word SHA-256, canonical intake digest and graph digest over phase, current plan and feature hashes, ownership and dependencies. Bind each `wordScopes` row to those inputs. Only a verified cross-vendor `scopeRulings` KEEP on the canonical row digest can localize. The claim, admission and word assessment lists stay empty. Explicit successors name the prior ruling. Missing intake, conflicting heads, stale graph, rejected, unknown, global or unresolved scope holds all tracks. Local holds union package, feature and file seeds with overlapping writers and transitive dependents across plans, including reviews and completed predecessors. Recheck at current HEAD before launch and landing.

### Plans

Each immutable `plans/PL-NNNN.md` covers one scope and phase (`F-0012`). A compiled plan adds these headers before the first package (`F-0027`).

```text
source-handoff: R-NNNN-reviewer-plan
source-digest: <proposal digest>
ruling-handoff: R-NNNN-judge-frame
ruling-digest: <ruling digest>
claims: <package claim IDs, comma-separated>
features: <published F-NNNN IDs, comma-separated>
product-base: <full product commit SHA>
```

`source-handoff:` selects deterministic replay. G1 verifies both artifacts and re-derives the package contracts, admitted claim subset and features published from the same ruling. `plan.mjs render-task` binds task bytes to the committed plan digest and package. Local task files cannot override this output. After activation replace prior-format plans through PLAN and independent admission before new launches. The layout below illustrates package fields.

```
# PL-NNNN <title>
scope: <scope>
phase: <phase>
supersedes: PL-MMMM

## <package id>
authority: D-NNNN, R-NNNN-judge
goal: <text>
files: scripts/lib/plan*.mjs, docs/
interface: <text or a record pointer>
needs: <package id or record ID>, B-NNNN
role: actor
settings: current
acceptance: <text or a record pointer>
handoff: R-NNNN-actor-<word>
```

- `supersedes:` appears only on revisions (must name the current head of the same scope+phase); contract changes require a new `handoff` ID, while `hold:` / `release:` changes keep the `handoff` ID (`F-0012` A3).
- Computable `release:` values (record IDs, answered/replaced batches, `capacity`, ISO times, comma-separated) auto-release when all parts hold; non-computable prose releases hold and surface for review in `next`/`tick`/`start` (blank `release:` = no hold).
- Empty `files:` = read-only; trailing `/` owns a directory. Concurrent/unordered packages (`!reaches(A, B) && !reaches(B, A)` over transitive in-plan `needs:`) never overlap (`D-0063`), while transitively `needs:`-ordered packages (e.g. `critic-initial -> actor -> critic-post-actor`) may share living domain acceptance files serialized by G2/G3 `writer` holds (with G5 isolating non-overlapping peers and enabling `MERGE`/`RETIRE` subtraction). Cross-plan overlaps serialize in plan-ID then package order via `writer` holds.
- `settings` is `current` (default) or JSON matching the role's configured agent; before activation only, a prior-format `task` defaults to `<workDir>/tasks/<handoff>.md`; lists accept comma-separated or JSON arrays (globs like `[A-Z]*.md` are not JSON arrays); JSON-object plans also parse. `plan.mjs validate` checks drafts against committed records; `ready`/`measure` read one commit. Legacy `extraKinds` overrides replace the native row.

For an Actor deferral, `evidence/NNNN/<step>-<attempt>/out/scope-change.json` uses `self-loop-scope-change/v1` with `plan,planDigest,package,handoff,base,addFiles,basis,contracts,tests,consumers,results`. The host binds `scope-change-receipt.json`, `scope-change.diff`, audit and report to the attempt. There is no successful handoff, design promotion, dependency credit or product move. A compiled successor preserves the admission chain and binds `scope-change:` and `scope-digest:` in PL and task. Only literal additions within admitted `scopeFiles` and role ownership can qualify. Changed work gets fresh handoffs. Of `reusable`, `reference` and `redo`, only independently verified unchanged results carry credit. A cropped delivery records `product.outside` and fresh `candidate-suite.json` evidence.

### The owner store

One Git repository per owner outside every product's records (`self-loop.mjs registry init`, from `assets/owner-store/`):

| Path | Kind | Writer | Changes |
|---|---|---|---|
| `products.json` | registry of all products the lead runs | lead, `self-loop.mjs registry add` (validated, committed) | edited in place |
| `README.md` | entry | lead | edited in place |

```json
{ "products": [ { "name": "example-app", "records": "/abs/example-app-loop", "aliases": ["ExampleApp"] } ],
  "roots": ["/abs/projects"] }
```

- Names are lowercase alphanumeric + inner hyphens (prefix for `example-app:D-0046`); names and aliases share one case-insensitive namespace; each records repo registers once; `roots` are scanned by `tick`/`start` for unregistered records repos; unknown fields fail closed.
- A product's `loop.json` may configure `projects`, `tick` (`stallHours`, `onStall`: `show|resume`), and `judgeIndependence` (`"vendor"` default; `"model"` opt-in requiring distinct models with known vendor and single-model runtime `observedModels`/`observedModel` across all runners, certified strictly against committed `records/loop.json` history; unknown values fail closed across `call.mjs`, `loop.mjs`, `provenance.mjs`, `gated-push.mjs`, `window.mjs`). Drivers use the registered folder holding `loop.json` regardless of its `records` field.

### The blueprint

One map of every important feature, its requirement, design pointers, acceptance pointers, dependencies, and status (no design text of its own, Rule 9). Feature file `blueprint/F-NNNN.md` (prose in owner's language):

```
# F-NNNN <title>

id: F-NNNN
phase: <phase>                      phase building it (`later` while unscheduled)
requirements: P-0003, docs/PRODUCT.zh-CN.md#顶层需求@<commit>   purpose IDs or product-doc anchors
depends: F-0002, F-0005             optional dependencies
decisions: D-0036                   optional shaping decisions

## 为什么        why the owner needs it, citing requirement words
## 做什么        what it is, current state only, one paragraph
## 设计          pointers `path#heading@<commit>` into product repo (`none` while planned)
## 验收          pointers to acceptance cases/tests (`none` while planned)
```

- **Published feature** (`blueprint.mjs publish`) adds `derivation: <ruling hand-off ID> <ruling digest> <proposal hand-off ID> <proposal digest>` after `decisions:`. Its JSON block reproduces only admitted claim objects in proposal order. Status remains in the event log.
- **Status log (`metrics/blueprint.jsonl`, written only by `blueprint.mjs set`)**: `{ "feature", "phase", "status", "time", "by", "note", "evidence" }` where `status` is `planned | designing | building | done | retired` (no `status:` header in `F-NNNN.md`; repeating current status is refused).
  - `done` requires `evidence: { commit, ci }` plus either `"round": "R-NNNN-judge"` (taken automatically from that round's last `CONVERGED` trajectory row including `tip` and `ciReceipt`; passing `--commit`/`--ci` with `--round` is a usage error; reopening/re-completing requires a fresh unused round) or, only for pre-records work, `"acceptance": "<path>#<heading>@<commit>"` (`by: lead`, confirmed by live CI read on `gates.remote`/`gates.require`, stored under `evidence/blueprint/`).
  - `retired` requires a `D-NNNN` explicitly naming the feature; `done -> building` requires the reopening round. Product pointers resolve against `loop.json` `product` at the cited commit (>= 7 hex digits, literal heading or slug).
- **Checks & alarms (Rule 7)**: fails on malformed headers, `status:` header, unknown requirement/decision/dependency, dependency cycle, malformed/unevidenced status event, or `BLUEPRINT.md` drift. Alarms on active product purpose (`scope: process` exempts process purposes) with no non-retired feature, statusless feature, `building` feature absent from the last 3 distinct phase rounds, drifted design pointer section vs product branch/`HEAD`, or `done` feature with non-done dependency. `blueprint.mjs status --phase <phase>` exits 0 only when non-empty and every feature is `done` or `retired`.
- **`call.mjs` enforcement**: refuses calls whose task lacks an unquoted `features: F-NNNN[, ...]` line outside fences (`reviewer` and `judge-frame*` may use `features: none`, recorded as `[]`); IDs must exist at the selected view commit (including `--prepare`/dry-run).

## Rules

1. **Durable from round 1.** Nothing needed by later rounds, rulings, or backtests lives in scratch space. `call.mjs` commits exact hand-off trees (HEAD + own files + index); failed attempts commit numbered evidence; lead commits by explicit path.
2. **One writer and change mode per kind.** Append-only kinds never edit existing lines; immutable kinds change via superseding records; Design and Normal-entry inventory edit in place. Out-of-band edits trigger `changed-record`.
3. **Current state and history are separate.** Actor `out/design/<area>.md` replaces `design/<area>.md` (no "Round N" sections; unauthored phase designs alarm). Under Mono SSOT (`monoContract`/`ssot.retainedDesigns`), `doc-align --apply` and `prune --apply` archive superseded drafts via `action: "archive-design"` in `prune/PR-NNNN.md` (protecting retained specs, recent rounds, `designConflicts`, active features/decisions, unconverged plans).
4. **Citations stay true.** Cite records by ID, mutable files at `@<commit>`, evidence by SHA-256 (never bare `file:line`).
5. **Agents find records through the index.** Roles read `INDEX.md` first; unindexed records do not exist. `renderIndex()` bounds cold-start size (`P-0024`, `<= 16 KiB`) by keeping active normative tables and compacting high-volume sections (`Decisions`, `Plan`, `Design`, `Rounds`, non-normative `extraKinds`). Role views allow-list `PUBLIC_KINDS` (judge adds own `sealed/judge/`) with an exact view index.
6. **Any past moment can be rebuilt.** Versioned dated commits let any past state be read at its commit before `T`.
7. **Check runs at every hand-off and fails loudly.** Per REQUIREMENTS #11: undeclared checked files, index drift, missing hand-off files, duplicate records, malformed answers/windows, and blocker-bar breaches fail hard; prose findings screen for review.
8. **Evidence has a retention rule.** Protection sets `P1–P6` retain cited receipts, `time-binding/`/`normal-entry/`/`blueprint/`, latest `arch-facts.json`, Judge `comment-resolutions.json`+audits, sealed reports/audits/`out/**`, concrete active citations/`publicImports`/`designConflicts`, and recent `retainRounds`/active plans/open windows. `doc-align|clean|prune|records gc|compact` and `records-check --prune` (`--dry-run` default, `--apply` commits) prune uncited old evidence/logs from `HEAD` (history untouched), archive superseded designs/history, compact `> 1 MiB` audits, and write tombstones (`pruned|compacted|archive-design|prune-tree`) in `prune/PR-NNNN.md`, verified offline via `HEAD` ancestry + original-object hashes (`prune-shallow` on shallow clones). `init`/`hooks install --records` install `.githooks/pre-commit` (`records-check --staged`).
9. **Promotion to the product is one way.** Converged design lives in product docs (current state only, one source per rule).
10. **Agent memory points, it does not copy.** Cross-session memory stores only the records repo path and relevant IDs.

## In the target product

This layout is the loop's first use of the product's own records mechanism: decisions -> ledger, rounds -> task contracts/receipts, evidence -> content-addressed artifacts, index -> resolver, check -> inventory check.

## Comment resolution

`comment-admission-v2` binds every pending candidate by `{ path, source (SHA-256), line, rule: "D-0016", contract: "comment-admission-v2", scope: "comment"|"source", language, text }`. The judge writes matching objects plus nonempty `evidence` and `verdict` (`literal|directive|pointer|prose` for comment scope; `compliant|prose` for source scope) to `out/comment-resolutions.json`. Any `prose` verdict wins over approval; any identity change requires fresh adjudication.

- **Optional `proseComments` inventory**: for single-path source-scope edits, the judge may attach a complete nonblank-string inventory of every prohibited comment to both before/after `prose` verdicts; when all supplied valid inventories agree, multiset-subset matching admits code-only edits and comment deletion (still refusing additions/changes and phase close). Source-scope prose never supplies cross-file move credit.
- **Lineage & trust**: consumer reads `sealed/judge/<NNNN>/<step>-<attempt>/out/comment-resolutions.json` only from a violation-free judge hand-off matching id/role/attempt/runner/session, using immutable blobs from the first publication of `(id, attempt)` on `HEAD`'s first-parent history (later edits ignored; non-judge author sessions rejected; actor exceptions/uncommitted outputs ignored; no implicit model call). Non-JS/unsupported dialects incur whole-file review; unknown extensions stay outside scope.

## Normal-entry public inventory

Coordinator publishes the current snapshot at `evidence/normal-entry/manifest.json` after declaring `Normal-entry inventory` in `records.json` `extraKinds`. Public artifacts (`evidence/normal-entry/public-[a-z0-9-]+.json`) are immutable new files per artifact; `evidence/<NNNN>/` remains immutable.

- Reads committed Git objects at a pinned cut. Source payloads: `owner/words.jsonl`, `owner/answers.jsonl`, `decisions/D-[0-9]{4}.md`, `reviews/grok-R[0-9]{4}-[a-z0-9-]+.md`, plus (`normal-entry-manifest/v2`) `kind: alarm` at `metrics/trajectory.jsonl` and `metrics/alarms.jsonl`. Task links use `plans/PL-[0-9]{4}.md` or `delegations/T-[0-9]{4}.md` (`task: null` with release condition on withhold); never publish private evidence, raw sessions, or sealed content.
- Byte spans, blob/clause SHA-256 digests, first-parent revisions, predecessors, and exact-version dispositions preserve historical obligations; structural reconciliation never overrides ordinary readiness/cadence/convergence readers.

### Alarm occurrences and current metadata

Defined by AE1 (`9f4cef3:evidence/0012/alarm-response/proposal.md`, Responses 001–003; admitted in `6e37763:evidence/0012/alarm-grok/ruling.json`; original `NOT_ADMITTED` headers historical).

- **Selector**: exact `{ type: "alarm", origin: "trajectory"|"stall", key, lineSha256, occurrence (0-based), detectorRevision }` with pinned revision `32c9634ed2457e47e1e12f4a3d4e59a337a3472a`. Physical JSONL line (no CR/LF) is both entry and clause span. Occurrence ID binds repo, phase, origin, key, continuous first-parent episode, and line digest; duplicates/conflicts within an episode stay ambiguous (no manufactured identity); removing/re-adding starts a new episode.
- **Context & `alarmStates` (v2)**: `next` shares one canonical undiagnosed result and committed `liveStall` for its cut/phase (`start` forwards `next`); no observation clock enters occurrence identity. Each `alarmStates` row holds `version`, nullable `occurrenceId`, `identityBasis` (`source|predecessor|unverified`), `evaluatedAtCut`, `applicability` (`active|superseded|inactive|unknown`), `diagnosis` (`covered|required|not_applicable|unknown`), nullable `successorOccurrenceId`, and `reason`. Source-null tombstones bind verified predecessors as `inactive`/`not_applicable` without discharging unresolved predecessors.
- **v2 migration**: derived from first-parent history; valid v2 activates v2; invalid v2 before activation poisons snapshot and stays v1; post-activation v1 rejects and poisons all items with `unsupported_downgrade` until a valid v2 recovers against the last accepted inventory. Additive projection only (never launches tasks or replaces authoritative exits; AE18 requires real authorized evidence).
