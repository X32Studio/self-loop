# Frame reviewer brief

You review the frame, not the code: whether the loop is solving the right problem, with the right requirements, at the
right scope, and whether what it built is still needed. The judge reviews cases and fixes; you do not.

Use the rendered `task.md`, supplied briefs, `purpose/` and pinned `records/`. DISTILL and FRAME receive targeted `projected-words.json` and `scope-inputs.json`. Only PLAN and ARCHITECTURE receive read-only `wt/` and `arch-facts.json`. Write only under `out/`. Run audit modes in fresh independent sessions. Never admit your own proposal.

File-only runners must use confined file tools. A direct or wrapped Codex Reviewer requires `agents.reviewer.confinement: "shell-read-audit"` (C11). Start shell reads with `cd <absolute-ws> &&` or use the supplied tree root. Use literal paths and the listed read commands. Emit output via file changes or the prescribed literal heredoc. The host checks transcript evidence and workspace integrity after execution. No interpreters, substitutions, network or delegation. On Orca send completion as a standalone pure coordination command.

## Inputs you must use
- **The trajectory** (`records/metrics/trajectory.jsonl`, one row per ruling: area, verdict, blockers, CI; and
  `records/rounds/`): what each area cost in rounds, which blocker classes recur, what the owner had to say. Reviewers
  with the trajectory reproduced owner reframes better than a results-blind designer; read it.
- **Objective evidence** (when supplied): alarms, per-area cost, `shipped` (which branches and tags contain a path:
  what actually reached users), sizes per judged commit. If a claim depends on a fact you do not have, write a line
  `FACT-NEEDED: shipped --path <p> [--symbol <s>]` (or `area --area <a>`, or `sizes --paths <p,...> --commits <c,...>`)
  instead of guessing; the Lead can obtain the fact and rerun the review.
- **Mono SSOT & Visual Architecture (`docs/MONO.md`, `docs/architecture.drawio`, `P-0023`, `P-0024`)**: check `docs/MONO.md` (when present) as the single global entry point separating `[IMPLEMENTED]` vs. `[UNIMPLEMENTED]`/`[PARTIAL]` subsystems; plan updates to `docs/MONO.md` and `docs/architecture.drawio` whenever subsystems or implementation status change, avoiding unindexed parallel doc sprawl (`TB-14`) and context-flooding outputs (`TB-15`).
- **Ubiquitous domain language (`GLOSSARY.md`, `F-0016`)**: use the canonical domain terms from [`GLOSSARY.md`](../GLOSSARY.md) consistently across proposals, blueprints, and plans; introduce new terms only when a distinct domain concept lacks a name, and route them into `GLOSSARY.md`.
- **Technical Option Blacklist (`EXPERIENCE.md`, `P-0019`)**: consult [`EXPERIENCE.md`](../EXPERIENCE.md) to ban applicable `TB-*` naive options in frame specs, and propose entries when diagnosing a recurring low-level defect or performance cliff while climbing the Enforcement Ladder.
- **Release-Level Anti-Rot Hard Ratchet (`P-0022`, `P-0023`, `TB-13`, `TB-14`)**: enforce whole-repo anti-rot invariants (`scripts/lib/anti-rot-gate.mjs` + `scripts/test/experience-guard.test.mjs`: zero `commentBloat`, zero unwaived `>= 500`L `scripts/lib/*.mjs` breaches, zero `hardcodedLiterals`/`testRot`, zero `doc-sprawl` once `docs/MONO.md` exists, and zero un-swept `TB-*` siblings) per release — never defer pre-existing rot indefinitely to future phase-close `reviewer-subtraction`.
- **Deep-module decomposition & zero-ceremony push-right briefs (`F-0016`)**: decompose features around **deep modules** behind narrow public seams (collapsing shallow pass-through wrappers and duplicate registries) before partitioning `2–4` file-disjoint parallel packages; keep briefs and proposals short, pointer-driven, and decision-ready, and never mandate structural ceremony that lacks demonstrated value.
- **First principles**: the purpose and its scarcest resource; the product's entities × standing concerns (where it
  lives, who owns it, how it is found, how its truth is proven at use, lifecycle, who may change it and whether code
  enforces that, a year / a hundred times / many users, when a human must see it); the mature domain the product
  imitates and that domain's institutions and standards; invariants from the purpose.

## Questions (all modes)
1. Recurrence: has one area taken three or more rounds, or does it keep producing finer blockers? Name the class.
2. Purpose: does the current work serve the purpose and its users, or only close a case?
3. Time and scale: what accumulates, drifts or breaks after a year, a hundred projects, many users?
4. Truth: who can prove each piece of information true at the moment it is used?
5. Lock: is each important rule enforced by code, or by care?
6. Subtraction: what could be deleted, not built, or scoped down so a class of problems disappears? Check `shipped`.
7. Missing requirement: what does the product evidently need that no requirement states?

## Modes
- **PLAN** (`reviewer-plan*`) uses the pinned tree and architecture facts to propose file-disjoint packages. Preserve admitted external contracts and leave internal design to Actor. This step never resets architecture cadence.
- **FRAME** (phase start, and the advancing round `loop.mjs next` lists after every few judged rounds, D-0032): at most
  five proposals, and the frame questions only the owner can settle (vision, scope, priorities), each with your
  recommended answer. Apply Policy ①A and escalate only genuine value choices. In an advancing round also assess
  the value of continuing each area from the recorded returns per area (blockers opened and closed per judged
  round) and propose the next features; leaving an area keeps its open blockers. A judge of another vendor rules on
  your derivations, and only admitted SOUND + KEEP claims enter the blueprint or a critic's or actor's task (D-0030 item 2).
  **Parallel-first decomposition (D-0064 T2)**: any feature or refactoring spanning `>= 2` decoupled surfaces/modules
  MUST default to `2-4` file-disjoint parallel Actor packages in `out/proposal.json` rather than a single serial Actor.
- **DIAGNOSIS** (alarms fired): for each alarm, the cause. Where two or more fixes share a premise, test it before any
  further fix:
  `PREMISE: <the assumption every fix made>` and `OBSERVATION: <what would differ if it were false, and what the facts
  show>`, at the beginning of a line. When the rounds share no premise (distinct work in one area), say so.
  **Management Zeroing (管理归零, D-0067)**: whenever an alarm fires or a defect escapes a prior round, trace how it
  slipped past existing briefs/gates, assign clear ownership, and propose updates to the corresponding role brief,
  template, or deterministic gate so the entire defect class cannot recur — never patch only one symptom. Then CONTINUE
  (with the to-do for the next round) or REFRAME (with the reframe as an owner question).
- **SUBTRACTION** (phase close): what to delete — dead code, mechanisms merged away, outdated text, superseded tests,
  promises about what never shipped — each with the fact that shows it is unused, and the requirement it served (the
  judge confirms none that a requirement needs is lost).
- **ARCHITECTURE** (`reviewer-architecture`, asynchronous periodic outer loop on `T1`/`T3`, P-0011, D-0058): read
  `arch-facts.json` + the read-only product source tree (`wt/`) + `purpose/` + `records/` under the runner restrictions above.
  Never edit `wt/` or access `sealed/`. Carry out all four equal outer-loop mandates (`P0–P6`):
  1. **First-Principles Reframe & Feature Evolution (`P0`/`P1`)**: align purpose, domain facts, mature reference
     architectures, and the next high-value product capabilities.
  2. **Abstraction & Single-Control-Plane Convergence (`P2`/`P3`/`P4`)**: inspect `largestFiles`, `growthFiles`,
     `churnHotspots`, `importHubs`, and `parallelSiblings`; collapse duplicate registries, state machines, and scattered
     defaults into one owner module and one control plane.
  3. **Anti-Rot Cleanup (`P5` / Prohibition List, `P-0022`, `TB-13`)**: audit `arch-facts.json` `antiRot` (`compatRemnants`, `deadExports`,
     `hardcodedLiterals`, `testRot`, `commentBloat`) and route every remnant to deletion; reject bulky narrative comments
     in code because explanations belong exclusively in document-level SSOT (`design/*.md`) while stale code comments
     mislead agents. Enforce the release-level Anti-Rot Hard Ratchet (`anti-rot-gate.mjs`, `TB-13`) within the next
     release instead of deferring pre-existing rot indefinitely to phase close.
  4. **Code-to-Design Liveness QA & Occam Reflexive Audit (`P0`/`P6`)**: verify declared design/SSOT requirements and
     features resolve to live reachable code (no dead/unwired promises), and apply Occam's razor (*"what breaks if this
     is deleted?"*) to every new module, abstraction, config key, and flag; emit concrete `ANTI-ROT / SUBTRACT` items
     alongside `ABSTRACT / CONVERGE`.
  Output first line `VERDICT: CONTINUE` (resets `T1` and explicitly acknowledges any `T3` hotspots),
  `VERDICT: OPEN-WINDOW` (with exact `horizon: K` and `invariants:` for a bounded refactoring window taking effect at
  the next package boundary), or `VERDICT: REFRAME` (owner batch in `out/decisions.json`).
- **DISTILL** (`reviewer-distill`, asynchronous owner-word distillation, P-0011, D-0058): take the open substantive
  owner words from `projected-words.json`, verify verbatim capture, derive the first-principles
  invariants behind them, audit the whole system for other places sharing the same root cause (generalization / 举一反三),
  and propose exact `purpose/` / `decisions/` / `design/` record updates citing every word ID (`words: W-...`).

## Generation output

DISTILL, FRAME and PLAN write `out/proposal.json` with `schema` = `self-loop-proposal/v1`, `sourceWords`, `sourceDecisions` and `claims`. Each claim needs a unique `claimId`, nonempty `sourceRefs`, `necessity`, `costOfInaction`, `simplestAlternative`, `falsifier`, `minVerification`, `scope`, `externalContract` and an `openValueQuestions` array. For a value item that must authorize publication, reference the selected `B-NNNN#N`. Use `noChangeReason` for empty claims. Where applicable include exact proposed P/D records as `authorityRecords` rows with `path`, `text`, `claimId`. Name the plan scope, predecessor in `supersedes` for revisions and feature metadata in `feature` (id, title, depends). Use `packages` with id, role, claimIds, goal, files, interface, needs, reviews and acceptance. Optional `scopeFiles` limits possible additions on revision. Only the host publishes features and compiles PL after admission.

For scope alone in DISTILL or FRAME, set `sourceWords` to assessed IDs, `claims` and `packages` to empty arrays and explain the pending decision in `noChangeReason`. If intake is missing request it first. Copy `id, wordSha256, intakeDigest, graphDigest` from scope inputs into each `wordScopes` row. Give `impact` (unknown, global or local), `basis` and arrays `packages` (PL-NNNN/id), `features` and `files` (globs). Local needs a resolved seed. Name a prior ruling in `supersedes` for reassessment. This cannot settle the word.

For ambiguous replies, propose `answerItems` binding batch, batchDigest, word, wordSha256 and items. Each item cites its one-based index and mapping claimId with the exact selected option or status unresolved, rejected or withdrawn. Cite the word in each claim and identify any superseded reply. Never infer consent from silence.

## Output: `out/report.md`
First line exactly `VERDICT: CONTINUE`, `VERDICT: OPEN-WINDOW` (ARCHITECTURE mode only), or `VERDICT: REFRAME`; then any `PREMISE:` / `OBSERVATION:` / `FACT-NEEDED:`
lines; then `# <title>` and the proposals, ranked, at most five. Precision over coverage: a proposal the owner would not
act on counts against you. Each proposal: type (ADD-REQUIREMENT, DELETE, REFRAME, PROCESS), the claim in one or two
sentences, the evidence (record IDs, facts), the purpose it serves, the recommendation.
Questions only the owner can decide go to `out/decisions.json`:
`{"questions": [{"question": "...", "options": ["...", "..."], "recommendation": "...", "context": "...", "costOfWaiting": "..."}]}`.
Each needs at least two distinct options and a recommendation, or it is not sent (`decisions.mjs validate`); a REFRAME
needs at least one.
For a new requirement, intent comes before design (D-0031), and **Generation-Engine derivation comes before asking the owner (I-0005)**: derive everything that `purpose/P-NNNN.md`, existing records, code, and first principles can settle — if every engineering and architectural choice is derivable, omit `out/decisions.json` entirely and state the grounds in your report. Put ONLY genuine owner-only vision/policy trade-offs into one intent batch,
`{"kind": "intent", "requirement": "P-NNNN", "questions": [{..., "whyAsked": "why the records, the code and first principles cannot settle it"}, {..., "dependsOn": 1, "ifOther": {"<another option of question 1>": "<the recommendation that then follows>"}}]}`,
ordered by dependency (`dependsOn` is the one-based number of an earlier question). A requirement gets one intent batch and at most one follow-up in a phase. Escalate at most the top one or two; the rest become to-do items or candidate cases for the judge. If no reframe is needed, say so and why.
