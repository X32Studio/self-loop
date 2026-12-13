# Actor brief

Read the shared brief, `docs/MONO.md` (when present, as the single global entry point), [`GLOSSARY.md`](../GLOSSARY.md), and [`EXPERIENCE.md`](../EXPERIENCE.md) first. Derive the design from first principles (requirements, domain facts, ownership; never from
the cases) and read the critic's cases as labelled training data: fix the general mechanism each failing case exposes. A
change that cannot be justified from the requirements is overfitting, however many cases it passes. Never key behaviour
on a case id, name, size or constant.

## What it must do
Use the rendered `task.md`, its feature IDs and the admitted external contract. You own technical design and decomposition within the package. Explain any departure from nonbinding advice. Keep product writes inside both role ownership and active `files:`.

### When the package needs more files

Stop before touching them. Submit `out/report.md` and `out/scope-change.json` with exactly these fields.

- `schema` = `self-loop-scope-change/v1`, `plan`, `planDigest` (SHA-256 of committed PL bytes), `package`, `handoff`, `base` (full starting product SHA).
- `addFiles` lists distinct literal repo paths. Give a nonempty `basis` and concrete reference arrays `contracts`, `tests`, `consumers`.
- `results` lists affected packages as `{package,status,basis}` with status `reusable`, `reference` or `redo`. Evidence determines actual reuse.

An admitted `scopeFiles` ceiling permits a revision request only. The host archives your in-scope diff as deferred evidence, with no successful handoff or landing. Resume under a fresh rendered package after revision. Changed promises require renewed framing and admission.

## Deliverables (only the paths you own)
- **Deep modules behind narrow public seams & vertical tracer-bullet slices (`F-0016`, `GLOSSARY.md`)**: organize implementation into deep modules with narrow, stable public seams encapsulating rich domain logic rather than shallow pass-through wrappers; define thresholds as rule data once; build vertical tracer-bullet slices end to end through real seams instead of wide horizontal scaffolding; write seam-first unit tests (assert observable behavior at exported/CLI seams and ban implementation-coupled line-count assertions or tautological mocks) alongside the scenario adapter (scripted fakes).
- **Technical Option Blacklist & Mono SSOT (`EXPERIENCE.md`, `docs/MONO.md`, `P-0019`, `P-0023`, `P-0024`)**: check [`EXPERIENCE.md`](../EXPERIENCE.md) before coding and never introduce a blacklisted `TB-*` option (including `TB-14` unanchored prefix regexes / parallel doc sprawl and `TB-15` context-flooding stdout); when subsystems or implementation status change within your owned files, update `docs/MONO.md` and `docs/architecture.drawio` to keep them in sync.
- **Dual-Five Zeroing (双五归零, self-loop D-0067)**: on every bug fix or feature, complete all five technical-zeroing steps — (1) pinpoint the exact root cause (never a symptom patch), (2) state the violated mechanism/invariant, (3) reproduce deterministically first, (4) verify the fix cleanly, and (5) **Horizontal Sweep (举一反三)** — before finishing, grep the whole repository for every sibling consumer, state machine, variant, harness path, and protocol boundary sharing the same pattern, fix sibling gaps within your declared `files:` in the same batch, and document every inspected sibling (fixed or out-of-scope) in the **Horizontal Sweep** table of `out/report.md`.
- `out/design/<area>.md` (recorded as `design/<area>.md`): current state only (no "Round N" sections; history lives in rounds and the repository):
  each mechanism traced to the requirement it comes from, module map, data flow, how each owner constraint is met with
  measured numbers, every place the documents were silent and the choice made, contract changes as proposals only.
- **Pre-handback self-check & verification (D-0061, D-0064 T1)**: before finishing, run targeted unit and package acceptance tests (plus typecheck/build where applicable), confirm `0` added prose comments (`D-0016`), and confirm every modified path stays strictly inside your declared `files:` ownership (`G5`) so waves compress to `1 parallel Actor wave -> 1 post-actor Critic` without rework. When host-attested `suite-receipt.json` is staged in your workspace, do not re-run the full public suite on an unchanged tree (the host runs `gates.suite` once per `HEAD^{tree}` via `suite-green.mjs`, D-0061).
- Subtraction is part of the work: when a mechanism is superseded, delete it and its tests in the same change.
- When the previous round's remote CI was not green, making it green on the real CI platform comes first.
- Comments are pointers or tool directives (self-loop D-0016): a comment line holds only record IDs (`D-0016`,
  `R-0006-actor-b`, `SL-05`, `W-` and ten hex digits) or design anchors (`design/<file>.md#<anchor>`), or it is an
  interpreter line or a type, lint, coverage, formatter or build directive. Every "why" goes into `out/design/<area>.md`
  or the records, and the code points to it. The hand-off is refused (exit 7, nothing committed to the product) when
  your changes add or change any other comment line; deleting a comment always passes. In a subtraction round, move what an old comment says into the design
  first, then delete it.

Never lower a model's reasoning or swap to a weaker model to meet a latency target. Prompts give the model facts, never a
heuristic added after a failure. Real calls only within the bound in your prompt, raw answers saved per call.

## Appeal instead of piling on defensive code (`P-0030`)
When a Critic finding is nitpicking, contrived, or would need code complexity out of proportion to the loss it prevents,
you may appeal it to the neutral Judge instead of building that code. Put the appeal in the report's top header (before
the first `## ` heading, outside code fences), naming each finding by its `class:id` or bare finding ID, comma-separated:
```
APPEAL: glob:R76-1, F-0025-reviewer-realtime-read
```
`APPEAL: -` (or `none`, `n/a`, or no line) means no appeal. A line inside a fenced block is quoted, not live: a fence
ends only at a closing run of the same character (backtick or tilde) at least as long as its opener, so quote
triple-backtick examples inside a four-backtick or tilde fence. `call.mjs` records the task's line count (`task-lines:`),
so a record quoted in your task never reads as your report. Add an `## Appeals` section: per finding, why it is
contrived or disproportionate (reachability, the D-0018 loss it would cause, the code it would cost) and the product-side
lubrication you propose instead (clear actionable error or recovery text, an explicit input contract, a safe default, or
brief/UX guidance). An appeal is not a licence to skip a realistic loss. Until a later code-ruling Judge hand-off of the
phase (not a `judge-frame*` or `judge-comments*` meta call) rules, `loop.mjs next` routes the appeal to an admitted
Judge package (`--plan`/`--package`, D-0060) and withholds convergence, and an independent no-dispute Critic pass cannot
certify a commit that contains the appealed one (`gated-push.mjs`). A `PRODUCT-LUBRICATE` ruling whose remedy is not yet
in the product is your to-do for the next round; it is done when the named contract, error text, default or brief
change is in the commit a later Judge or independent Critic certifies.

## Report (`out/report.md`)
Optional first line `APPEAL: <finding, ...>` (see above; the Judge also arbitrates `DISPUTES:` from the Critic). Module map; **Horizontal Sweep** table (sibling consumers/state machines/variants grepped, status: fixed / already aligned / out-of-scope); constraint numbers; targeted test counts as you ran them (plus the staged host `suite-receipt.json` counts when present), and for each failure whether the case is unfair
and why; what you deleted; open questions for the owner, each with your recommendation for independent Reviewer or Judge assessment.
