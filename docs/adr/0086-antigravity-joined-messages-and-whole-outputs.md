# ADR 0086: Antigravity joined messages and whole tool outputs

Status: accepted (2026-12-29). Amends ADR 0082. Design audits by Eternity: conditional pass, findings folded.

## Context

Antigravity writes a message sent to a working conversation as its own `USER_INPUT` row, so the interrupted
group had no answer and was never stored. A turn woken again by a background task kept its first answer.
Large, truncated and background tool outputs are whole only in `.system_generated/steps/<n>/output.txt`.

## Decision

- A turn is closed by a group with an answer; earlier unanswered groups join it. Every complete answer of
  the turn is kept in order.
- A stored text is replaced only by a text that contains it, so memory is never replaced by less.
- Tool rows are checked for every turn at every Stop and by `antigravity-capture`, and include the step file.
- `detail` shortens a single Antigravity output above 50,000 characters and prints the `--full` command.
  Storage is complete.
- Conversations that never run again are recovered with `antigravity-capture`, one at a time. No automatic or
  batch recovery, and unanswered open groups are not stored as turns.

Turn states and ports are in [antigravity-capture](../architecture/antigravity-capture.md).
