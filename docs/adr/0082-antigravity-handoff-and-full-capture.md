# ADR 0082: Antigravity CLI handoff and full capture

Status: accepted (2026-12-22). Design audit by Eternity: findings 1-5 folded.

## Context

Antigravity CLI had only Stop-time L2 capture and read-only `handoff-context`. The other hosts also
hand memory to a new conversation, accept `/tl`, keep tool I/O (L3) and summarize old turns (L1).
`agy` 1.6.1 hooks were measured on Linux with a workspace `hooks.json`:

- `SessionStart` fires once for a new conversation, not on `--conversation` resume. Its
  `injectSteps[].systemMessage` reaches the model and is stored as a `SYSTEM_MESSAGE` row, not as
  user input.
- A skill named `tl` answers `/tl`; the hook payload `lastUserInput` is the raw `/tl`.
- The transcript holds `PLANNER_RESPONSE.tool_calls` followed by one `MODEL`/`GENERIC` result row per
  call, in order (48,842 of 48,865 groups in 300 local conversations; the rest end in a running tool).

## Decision

1. The `throughline` hook group becomes `SessionStart` (`antigravity-hook session-start`) and
   `Stop` (`antigravity-hook stop`, timeout 300 s). No per-model-call hook.
2. `session-start` runs the same baton handoff as Cursor (register pending, consume, merge, render)
   and returns the text as one `systemMessage`. It answers `{}` for a subagent
   (`rootConversationId` present and different), a fork (environment mark), a conversation that
   already has a session row (a replayed event never injects twice) or when there is no baton.
   The claim is atomic: `consumeBaton` reads and deletes in one `BEGIN IMMEDIATE`, so of two
   concurrent starts one gets the baton. A baton written after the new session was created stays for
   the next one; a baton older than one hour is discarded (the existing baton contract). The merge
   target follows `merged_into` transitively with cycle and depth checks.
3. `stop` writes the baton when `lastUserInput` is `/tl`, before it looks at `terminationReason`.
4. `stop` follows `merged_into`, stores L2 as before, adds L3 from the current turn (thinking, tool
   input, tool output) and runs the shared lazy L1 step.
5. The hook group is exactly `{"throughline": {"SessionStart": [command], "Stop": [command]}}`.
   `uninstall` removes only that group. `install` (global) adds a `tl` skill at
   `~/.gemini/config/skills/tl/SKILL.md`; the file carries the line
   `<!-- throughline-managed-skill -->`. If the file lacks the marker, or the file or its `tl`
   directory is a symlink, install and uninstall leave it untouched, print a warning and still
   succeed.
6. Not provided, because the host has no port for it: automatic handoff at context compaction (no
   compaction event) and automatic handoff at `/clear` (`SessionStart` carries no source).

## State

State machines: [baton.machine.json](../../src/baton.machine.json) and [session-kind.machine.json](../../src/session-kind.machine.json).

A second `/tl` from the same conversation replaces the baton timestamp. A resumed conversation gets no event and changes nothing. If the injection output is lost or the hook is killed after the baton is consumed, the memory stays merged under the new conversation, `recall` reads it and nothing is injected again. If the merged predecessor continues, its turns are stored under the successor. A cancelled or failed `/tl` turn still writes the baton; that turn adds no pair and earlier turns are handed over. When Stop cannot resolve `merged_into` or write L2, the L2 transaction rolls back and no L3 or L1 follows; when L3 or L1 fails, L2 is kept and a diagnostic is recorded. A hook failure leaves the conversation running and records a fixed diagnostic code without conversation text.

Restart of the CLI or machine keeps the baton in the DB; there is no in-memory state.
