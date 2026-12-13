# Harnesses

`self-loop` is **harness-independent by design**: every core gate (`call.mjs`, `suite-green.mjs`, `ci-green.mjs`, `gated-push.mjs`, `version-gate.mjs`, `records-check.mjs`, `self-loop.mjs`) is a plain Node.js process that runs under any agent harness, IDE, or terminal.

Harness adapters add earlier interception and lower friction: injecting `start` output at session start, capturing owner messages verbatim, preventing the Lead from directly editing product code or bypassing `gated-push.mjs`, and verifying cross-vendor independence from native session transcripts.

## Harness Support Matrix

| Capability | Claude Code | Codex | Antigravity (`F-0009`) |
|---|---|---|---|
| **Direct CLI runner** (`call.mjs`) | `runner: "claude"` (`--restricted --strict-mcp-config`) | `runner: "codex"` (`codex exec --json`) | Planned (Batch 2); use Paseo runner today |
| **Orca child runner** (`call.mjs --prepare` / `launch` / `record`, `F-0024`, `F-0025`) | `runner: "orca", provider: "claude"` (visible worker, every role) | `runner: "orca", provider: "codex"` (visible worker, Reviewer requires C11 opt-in) | `runner: "orca", provider: "antigravity"` (visible worker, every role) |
| **Paseo child runner** (`call.mjs --prepare` / `record`) | `runner: "paseo", provider: "claude"` (`sessionId`) | `runner: "paseo", provider: "codex"` (`session_meta.payload.id`) | `runner: "paseo", provider: "better-paseo-antigravity"` / `"antigravity"` (`conversationId`, requires untruncated `transcript_full.jsonl`) |
| **Frame Reviewer confinement** | **Supported** (`claude` CLI `--restricted` by construction; `paseo:claude` and `orca:claude` by real-time `lead-guard.mjs` `PreToolUse` confinement plus fail-closed confined audit) | `agents.reviewer.confinement: "shell-read-audit"` required for direct, Paseo and Orca Codex. Post-run audit and integrity checks | **Supported via `paseo:antigravity` / `paseo:better-paseo-antigravity` / `orca:antigravity`** (real-time `lead-guard.mjs` `PreToolUse` confinement plus fail-closed confined audit on untruncated `transcript_full.jsonl`) |
| **Lifecycle hooks** | `.claude/settings.local.json` (`UserPromptSubmit`, `PreToolUse`, `Stop`) | None required (landing gates + transcript sync) | `self-loop.mjs hooks install\|check\|uninstall --harness antigravity` (`SessionStart`, `PreInvocation`, `PreToolUse`, `Stop`) |
| **Owner-words transcript sync** | `owner-words.mjs capture` + `sync` | `owner-words.mjs sync` | `owner-words.mjs capture` + `sync` (fail-closed tail-anchored envelope unwrapping) |
| **Structured access audit** | `audit-access.mjs` (`tool_use` / `tool_result`) | `audit-access.mjs` (`command_execution` / `file_change`) | `audit-access.mjs` (`PLANNER_RESPONSE.tool_calls` + `GENERIC` pairing, universal path & `file://` screening, delegation tool blocking) |

---

## Antigravity Harness (`F-0009`)

Antigravity is supported end-to-end for Lead lifecycle hooks, verbatim owner-word capture/sync, Paseo child role execution, structured access auditing, and multi-vendor independence checks.

### Installing, Checking, and Uninstalling Hooks

`scripts/lib/hooks.mjs` manages Antigravity hooks through `self-loop.mjs hooks` using the template in [`assets/antigravity/hooks.json`](../assets/antigravity/hooks.json):

```bash
# Preview changes without writing
node scripts/self-loop.mjs hooks install --harness antigravity --dry-run

# Workspace install (default): writes <product>/.agents/hooks.json
# and adds /.agents/hooks.json to .git/info/exclude so Git status stays clean
node scripts/self-loop.mjs hooks install --harness antigravity

# Global install: writes ${GEMINI_HOME:-~/.gemini}/config/hooks.json
node scripts/self-loop.mjs hooks install --harness antigravity --scope global --config <loop.json>

# Verify hook health, script paths, git exclusion, version pin, and skill discovery
node scripts/self-loop.mjs hooks check --harness antigravity

# Remove the "self-loop" hook entry cleanly (preserves other user hooks and sibling worktrees)
node scripts/self-loop.mjs hooks uninstall --harness antigravity
```

**Supported flags:**

| Flag | Description |
|---|---|
| `--harness antigravity` | Required. Harness adapter name. |
| `--scope workspace\|global` | Default `workspace` (`<product>/.agents/hooks.json`). `global` targets `${GEMINI_HOME:-~/.gemini}/config/hooks.json`. |
| `--target <hooks.json>` | Explicit path override (bypasses `--scope` path resolution). |
| `--config <loop.json>` | Explicit loop configuration (otherwise resolved via `SELF_LOOP_CONFIG` or registered workspace). |
| `--owner-store <dir>` | Owner store directory override. |
| `--release <dir>` | Pin hook commands to a specific plain `vX.Y.Z` release worktree's `scripts/`. |
| `--dry-run` | Print planned JSON and `.git/info/exclude` changes without modifying files. |
| `--json` | Emit machine-readable JSON output. |

**Safety invariants of `hooks install|check|uninstall`:**
- Refuses (exit `2`) to overwrite a workspace `hooks.json` that is tracked by Git; merges only the `"self-loop"` top-level key and leaves other user hooks untouched.
- `hooks check` (exit `0` healthy, `2` unhealthy) validates all four event handlers, verifies each script exists on disk, checks `.git/info/exclude` coverage, warns if `ANTIGRAVITY_LS_VERSION` drifts from the verified runtime (`cli-1.5.14`), and checks workspace/global `self-loop/SKILL.md` discovery.
- `self-loop.mjs start` surfaces non-blocking hook health findings automatically when Antigravity hooks are unhealthy.

### Antigravity Hook Events & Protocols

All four handlers emit pure JSON on `stdout` (diagnostics only on `stderr`), resolve workspace directories strictly from stdin (`input.cwd ?? input.workspacePaths?.[0]` — never `process.cwd()`), and skip delegated child sessions (`parentConversationId` or child transcript first-prompt markers):

1. **`SessionStart`** → `self-loop.mjs start --hook antigravity`
   Injects the read-only `start` report via `{"injectSteps":[{"systemMessage":{"systemMessage":"..."}}]}` (or `{}` for child sessions / missing workspace).
2. **`PreInvocation`** → `owner-words.mjs capture --harness antigravity --records <records> --project <projects>`
   Uses an `invocationNum > 0` fast path (zero transcript or SQLite reads unless a pending capture exists), unwraps `<USER_REQUEST>` / `<user_request>` envelopes fail-closed via tail-anchored parsing, confirms against `transcript_full.jsonl` anchored by `step_index`, and queues an idempotent pending capture if the transcript has not flushed yet.
3. **`PreToolUse`** (`matcher: "*"`) → `lead-guard.mjs --harness antigravity --product <product> --workspaces <workspaces>`
   Denies Lead writes inside workspaces including `tasks/` and tracked product edits outside `--allow` (default `VERSION`). Use the host’s `--render-task` commands. It denies direct `git push` commands via `{"decision":"deny","reason":"lead-guard: ..."}`. On allowed calls, emits the verified least-privilege pass-through (empty stdout + exit `0`) — **never** blanket `{"decision":"allow"}` — so the user's own approval policy stays intact.
4. **`Stop`** → `word-gate.mjs --harness antigravity --records <records> --project <projects>`
   Emits `{"decision":"continue","reason":"..."}` when the session has unacknowledged words or pending captures, bounded per item by `--max-blocks` (default `3`, keyed on `conversationId`). Immediately short-circuits to `{}` when `continuationActive === true`, `fullyIdle === false`, or `terminationReason` is present and not `"NO_TOOL_CALL"`.

### Running Antigravity Roles as Paseo Child Agents

Configure `reviewer`, `critic`, `actor`, or `judge` in `loop.json` with:

```json
"actor": { "runner": "paseo", "provider": "better-paseo-antigravity", "model": "gemini-2.5-pro", "effort": "high" }
```

Run `--prepare`, start the Paseo child via `create_agent` with `child-prompt.md` verbatim as `initialPrompt`, and record using the workspace (with optional `--session <conversationId>`):

```bash
node scripts/call.mjs <loop.json> actor --round N --step actor-<suffix> --plan PL-NNNN --package <id> --render-task --prepare
node scripts/call.mjs <loop.json> record --ws <prepared-ws> [--session <conversationId>]
```

**Fail-closed transcript and audit rules (`scripts/lib/antigravity.mjs`, `scripts/lib/paseo-child.mjs`, `scripts/audit-access.mjs`):**
- Always resolves sibling `transcript_full.jsonl` when given compact `transcript.jsonl`. `call.mjs record` **refuses (exit `7`)** if the resolved file is not `transcript_full.jsonl` or if any step carries a non-empty `truncated_fields` array.
- Audits every `PLANNER_RESPONSE.tool_calls` entry across all scalar path keys, `paths[]`, and embedded `file://` URLs.
- Blocks native delegation/spawn tools (`invoke_subagent`, `run_workflow`, `define_subagent`, `swarm`, `send_message`, `browser_subagent`) and Paseo child-creation/messaging MCP tools as access violations in role audits.
- Credits a denied tool call only when the step's `GENERIC` result count strictly equals `tool_calls.length` with a following turn step and `status === "ERROR"` (`CANCELED` and `RUNNING` count as executed).

---

## Orca Runner (`F-0024`)

Orca runs every role as a child that the owner can see in Orca's UI. It sits beside Paseo: both are *prepared runners* (`PREPARED_RUNNERS` in `scripts/lib/paseo.mjs`), so `--prepare`, `record --ws`, `cancel --ws`, `dispatch.mjs prepare|record` and `loop.mjs next` treat them the same way. The difference is that an Orca child is started by `call.mjs launch`, never by hand.

```json
"actor":    { "runner": "orca", "provider": "antigravity", "model": "<id from orca agent models>", "effort": "low" },
"reviewer": { "runner": "orca", "provider": "antigravity" }
```

`provider` is the Orca agent ID exactly as `orca agent installed --json` reports it. `model` and `effort` are passed only when configured. `adapter` overrides the transcript reader the same way it does for Paseo.

```bash
# One-time: validates every provider and every explicitly given model against the live Orca inventory; writes nothing on refusal
node scripts/self-loop.mjs init --harness orca --provider antigravity [--actor-model <id>] [--critic-model <id>] [--judge-model <id>] [--reviewer-model <id>]

node scripts/call.mjs <loop.json> actor --round N --step actor-<suffix> --render-task --plan PL-NNNN --package <id> --prepare   # prints { ..., launch: { runner, surface, cwd, worktree, argv } }
node scripts/call.mjs <loop.json> launch --ws <prepared-ws> [--worktree <Orca worktree selector>]          # run from your registered Orca workspace
node scripts/call.mjs <loop.json> record --ws <prepared-ws> [--session <native session ID>] [--transcript <file>]
```

- **Launch surface (`F-0025`).** All four roles (Actor, Critic, Judge and Reviewer) start as visible workers: `orca orchestration worker-start --environment local --spec-file <ws>/child-prompt.md --worktree <selector> --agent <provider> [--model] [--effort] --keep-open --json`. Orca keeps the worker visible until the owner closes it, and the child's `worker_done` mail wakes the coordinator natively: nothing polls and no timer advances a step. A `surface: "chat"` receipt written by v0.9.16 (`orca agent launch --surface chat`) is still read and recorded; no new launch produces one.
- **File-only Orca Reviewer.** The Reviewer keeps file tools inside `<ws>` (plus the read-only `<ws>/wt` for PLAN and ARCHITECTURE), writes only under `<ws>/out`, and may run exactly one kind of shell command: a single Orca coordination command from its worker preamble (`orca orchestration send --type worker_done|escalation`, `ask`, `reply`, `task-update`, `check`). `isPureOrcaCompleteCommand` (`scripts/lib/git-push-command.mjs`) admits it only as one segment with no chaining, background `&`, redirection, heredoc or substitution, no assignment, `env`, `command` or `exec` prefix, and an `orca` that is bare, under `/bin`, `/usr/bin`, `/usr/local/bin`, `/opt/homebrew/bin`, or exactly `$ORCA_CLI_COMMAND` (a single `sh|bash|zsh|dash|ksh -c|-lc` wrapper from the same places is unwrapped, to depth 3). `audit-access.mjs` (`allowOrcaCompleteOnly`, set by `call.mjs record` for an Orca Reviewer) exempts only those calls from `(tool not allowed)` on Claude `Bash`, Antigravity `run_command`/`shell_exec` and Codex `command_execution`; `lead-guard.mjs` allows only them for a confirmed Orca Reviewer child. File-only Paseo and direct-CLI Reviewers stay zero-shell. While a Reviewer call is live, `lead-guard.mjs` also confines a confirmed Reviewer in real time: `Read`/`Glob`/`Grep` and the Antigravity read tools (`view_file`, `list_dir`, `find_by_name`, `grep_search`, ...) pass only when every target (or the hook `cwd` when the path is omitted, with `~/` expanded against `HOME`) lies inside `<ws>` or the PLAN or ARCHITECTURE Reviewer's `<ws>/wt`, and every other tool (web, MCP, delegation) is denied. The Lead is never confined by this check.
- **Where launch runs.** `call.mjs launch` runs Orca with its own working directory, which must be a registered Orca workspace (`--worktree current` resolves against it). It never changes into `<ws>` or `<ws>/wt`; the child works there by absolute path. On `selector_not_found`, run it from the registered workspace or pass `--worktree <selector>`.
- **Attested receipt.** A successful launch writes a host receipt next to the preparation snapshot (`<workDir>/.prepared/<ws>.json.launch.json`), bound to the snapshot bytes, and mirrors the normalized receipt into `call.json.launch`. Workers record `{ dispatchId, taskId, runId, mode, terminal, workspace }`; chats record `{ sessionId, handle, tabId, worktreeId, operationId, messageId }`. A `call.json.launch` that differs from the host receipt (forged, edited, or copied from another call) makes every later `launch`/`record` refuse.
- **Exactly one start.** A launch claim (`…launch.lock`) serializes concurrent launches and `cancel`. A confirmed refusal by Orca releases it, so the launch can be retried. A timeout, a signal, or a reply without a valid receipt keeps it: confirm the child in Orca, or cancel and prepare again. A repeated `launch` reports the existing receipt and starts nothing.
- **Record gate (shared by `call.mjs record` and `dispatch.mjs record`).** The gate runs three checks in order. (1) The attested launch must exist; otherwise the gate refuses with exit `2` and prints the `launch` command. (2) Orca visibility must be confirmed: `orca orchestration worker-show --dispatch <id>` (plus a unique `agent list` row for a chat-mode worker) for a worker, or `orca agent show orca_session_id:<id>` for a legacy chat receipt. The gate runs these queries from the launch's own working directory. (3) Exactly one native transcript must be linked to that launch. For a worker, the transcript's first prompt must be Orca's worker preamble naming the receipt's `Task ID`, followed by the exact prepared prompt. For a legacy Antigravity chat receipt, it must be the exact prompt with nothing in front of it, and the transcript must live in an Orca `agy-sessions/<d>`. Zero or several linked transcripts, or visibility that is still pending, keep the workspace for a retry (exit `1`). Visibility that Orca denies or contradicts refuses with exit `7`. The hand-off records `runner: "orca:<provider>"`, and its audit file keeps the receipt, its digest and the visibility evidence after the workspace is reclaimed.
- **Transcript discovery.** Owner-word sync reads the existing Antigravity/Gemini roots first, then every Orca `agy-sessions/<d>` that contains `brain/` under `$ORCA_USER_DATA`, `$ORCA_USER_DATA_PATH`, `$XDG_CONFIG_HOME/orca`, `~/.config/orca` and, on macOS, `~/Library/Application Support/orca`. Duplicates are removed by canonical path. Child record searches only session directories modified at or after `preparedAt - 60 s`. It opens a transcript only when that transcript's conversation directory is that recent, so the bodies of stale sessions are never read.
- **Reviewer linkage.** A Reviewer is a worker, so its transcript links through the preamble's `Your task ID is: <taskId>` line on Antigravity and Claude alike, with no `--session`/`--transcript` flags. A Codex Reviewer also needs the C11 checks below. Send pure Orca completion alone.
- **Hooks coexist.** `hooks install|check|uninstall --harness antigravity` touches only the `"self-loop"` key of `.agents/hooks.json` and preserves Orca's own entries (for example `"orca-status"`). Claude and Codex status hooks live in their own settings files and are not modified.
- **Paseo is unchanged.** Paseo prepare JSON, messages and recording work exactly as before, and a Paseo call never invokes Orca.

---

## Claude Code Harness

### Role Execution

- **Direct CLI (`runner: "claude"`)**: Runs `claude -p --restricted --strict-mcp-config --permission-mode acceptEdits --output-format stream-json --verbose`.
  - For `reviewer`, passes `--tools Read,Write,Edit,Glob,Grep` (no `Bash`) with `cwd` pinned to the role workspace — confined by construction.
  - For `critic`, `actor`, and `judge`, adds `Bash` and `--add-dir` for the workspace (plus `sealed` roots for `judge`).
- **Paseo child (`runner: "paseo", provider: "claude"`)**: Valid for `reviewer` (confined mode, file tools only inside `[ws]`, read-only tree in PLAN and ARCHITECTURE, fail-closed audit), `critic`, `actor`, and `judge`. Bind `--session` (or auto-discover by nonce) to `sessionId` from the child's first user entry under `${CLAUDE_CONFIG_DIR:-~/.claude}/projects/`.

### Lead Hooks (`.claude/settings.local.json`)

Add `UserPromptSubmit`, `PreToolUse`, and optionally `Stop` under `hooks` using absolute paths:

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node '/abs/self-loop/scripts/owner-words.mjs' capture --records '/abs/records' --project '/abs/product'"
          }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "node '/abs/self-loop/scripts/lead-guard.mjs' --product '/abs/product' --workspaces '/abs/workspaces'"
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node '/abs/self-loop/scripts/word-gate.mjs' --records '/abs/records' --project '/abs/product'"
          }
        ]
      }
    ]
  }
}
```

Pass comma-separated paths to `--project` if the lead works across multiple checkouts of the same product.

---

## Codex Harness

### Role Execution

- **Direct CLI (`runner: "codex"`)**: Runs `codex exec --json --skip-git-repo-check -C <cwd> -c sandbox_mode="<mode>"`.
  - `sandbox` defaults to `"workspace-write"`. Set `"sandbox": "danger-full-access"` in `loop.json` when a role must run real product tests that open listening sockets or access host resources.
  - A Reviewer uses `-C <ws>` and `workspace-write` with the explicit C11 opt-in below.
- **Paseo child (`runner: "paseo", provider: "codex"`)**: Valid for `critic`, `actor`, and `judge` (Reviewer needs C11 opt-in). Bind `--session` (or auto-discover by nonce) to `session_meta.payload.id` from `${CODEX_HOME:-~/.codex}/sessions/YYYY/MM/DD/rollout-*.jsonl` (or `archived_sessions/`).

### Codex Reviewer opt-in (F-0027 C11, D-0071)

Set `agents.reviewer.confinement` to `"shell-read-audit"` in the effective `loop.json`. Direct `codex`, `paseo:codex` and `orca:codex` all refuse without it (exit 64). The example uses public model IDs. Select available models and keep the derivation Judge independent in both vendor and session.

```json
{"agents":{"reviewer":{"runner":"orca","provider":"codex","model":"gpt-5.4","effort":"high","confinement":"shell-read-audit"}}}
```

- Only `reviewer-plan*` and `reviewer-architecture*` get read-only `wt/` and `arch-facts.json`. Only architecture updates the outer baseline. Start reads with `cd <absolute-ws> &&` or the supplied tree root. Use literal paths, allowed file viewers, searches and read-only Git commands. Write under `out/` through audited file changes or the specified literal report heredoc. No delegation, interpreters, expansion, substitution or network. Send Orca `worker_done` separately as one pure coordination command.
- Recording matches each nested `exec_command` and `apply_patch` in an exec envelope to distinct transcript evidence. Only inert metadata such as empty-action `additional_tools` is acceptable. Missing, reused or ambiguous evidence, out-of-root paths or unknown actions fail closed.
- Recording compares the preparation manifest outside `out/`, checks report integrity and verifies a clean worktree at the original base when present. Exit 6 discards violating output. Prepare a new call or choose a supported file-only runner. This is a post-run audit. It cannot prevent information from reaching a running session.

### Transcript Sync

Codex requires no lifecycle hooks. Run `owner-words.mjs sync` to ingest owner prompts from Codex rollouts into `owner/words.jsonl`:

```bash
node scripts/owner-words.mjs sync --records <records> --project <product>[,<other-checkout>]
```

---

## Owner-Words Capture, Sync, and Settlement

Every owner message in a tracked project session is recorded verbatim in `owner/words.jsonl` with a deterministic `W-<10-hex>` ID (guaranteed identical between live hook capture and offline `sync`).

```bash
# Ingest all unrecorded owner words from Claude Code, Codex, and Antigravity transcripts
node scripts/owner-words.mjs sync --records <records> --project <dir>[,<dir>...]

# List unsettled owner words (exit 0 when empty, exit 2 while open words remain)
node scripts/owner-words.mjs open --records <records> --hints --json
node scripts/owner-words.mjs intake --records <records> --id W-xxxxxxxxxx

# Classify a word in owner/word-marks.jsonl
node scripts/owner-words.mjs mark --records <records> --id W-xxxxxxxxxx --as direction --intervention I-0001 [--note "<why>"]
node scripts/owner-words.mjs mark --records <records> --id W-xxxxxxxxxx --as answer --batch B-0001 [--note "<why>"]
node scripts/owner-words.mjs mark --records <records> --id W-xxxxxxxxxx --as routine --note "<why>"
node scripts/owner-words.mjs mark --records <records> --id W-xxxxxxxxxx --as not-owner --note "<why>"

# Archive an unresolved pending hook capture
node scripts/owner-words.mjs pending --records <records> --discard <key> --note "<why>"

# Compute phase owner-attention metrics (directions, raised-first share, precision, waiting time)
node scripts/owner-words.mjs metrics --records <records> [--phase <phase>] [--json]
```

**Settlement rules:**
- Stop checks unacknowledged words and pending captures. Phase convergence checks substantive decision debt. Verify settlement at the committed view. After activation a mark or citation alone cannot decide substantive input.
- Route a captured reply through `decisions.mjs answer --records R --batch B-NNNN --word W-xxxxxxxxxx`. Unknown impact holds all tracks. Independently verified local scope leaves unrelated work eligible (Policy ②A). See `RECORDS.md`.
- If `sync` encounters an unreadable Antigravity summary DB or skipped Antigravity session, it reports `{ antigravity: { skipped, reason } }` and exits `1` so skips are never silent.

---

## Cross-Vendor & Model Independence Rules

Code convergence checks the covering Judge or independent Critic against the Actors under committed `judgeIndependence` (vendor by default, model or session by explicit configuration). Derivation always requires a distinct session and vendor from the proposing Reviewer. The host resolves known model families in `scripts/lib/vendor.mjs`.

| Model Prefix (case-insensitive) | Resolved Vendor |
|---|---|
| `claude*` | `anthropic` |
| `gpt-*`, `o<digit>*`, `codex*` | `openai` |
| `gemini*` | `google` |
| Any other / empty | `null` (unknown) |

- **Single-vendor runners (`claude`, `codex`)**: Prefer observed transcript models (`observedModels` / `observedModel`), falling back to configured `model` and finally runner vendor (`claude` → `anthropic`, `codex` → `openai`).
- **Multi-vendor runners (`antigravity` or any hand-off carrying `observedModels[]`)**: Resolve **strictly** from `observedModels` in the authoritative transcript.
  - Empty `observedModels` → `null` (fails closed).
  - Any unknown model prefix → `null` (fails closed).
  - Mid-conversation switch across two vendors (e.g., `gemini-*` and `claude-*` in one session) → `null` (fails closed).
  - `independenceModel()` likewise requires exactly one observed model for Antigravity hand-offs.

When the required identity is missing or the configured independence check fails, `self-loop.mjs next` withholds convergence and names the failure.
