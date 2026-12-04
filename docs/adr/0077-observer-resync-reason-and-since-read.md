# ADR 0077: observer-read tells why a cursor is stale (reason) and can read turns after a time across all conversations (since)

- Status: accepted (2026-12-05)
- Related: [ADR 0035](0035-observer-cursor-prefix-only.md), BugHub case 9d0288c9 (OBSERVER_RESYNC_REQUIRED, 78 reports 2026-11-18..28)

## Context

Claude completed-turn receipts live in one window of 256 entries per project (`COMPLETED_TURN_RECEIPT_LIMIT`), shared by every conversation of the project. A cursor binds one
conversation and a digest of its first `length` entries ([ADR 0035](0035-observer-cursor-prefix-only.md)). When the window drops the cursor's conversation (another
conversation filled it) or its head (one conversation passed 256 turns), `observer-read` answers `resync_required`. That is the designed answer, reproduced in an isolated
home (work/throughline-resync-trace-20261205/repro.mjs).

The consumer (BellTeam self-turns, owner N102) then re-reads without a cursor and receives only the latest 100 turns of the conversation that last finished. Turns of other
conversations, or a gap over 100, are not delivered, and the Body kept no per-resync record, so the 78 reports cannot be classified and a loss cannot be ruled out. The
consumer cannot tell why the cursor went stale, and has no read that covers all conversations.

## Decision

Both changes are additive, wire v2 of `observer-read` only. `observer-check` results (exact keys) and wire v1 are unchanged.

1. **reason.** A `resync_required` answer on wire v2 carries `reason`, one of: `cursor_invalid` (undecodable or wrong schema), `project_changed` (cursor of another project),
   `thread_gone` (the cursor's conversation is not among the candidates any more), `head_evicted` (conversation present, shorter than the cursor or its head dropped from the
   window: candidate floor above the cursor's `history_floor`), `prefix_mismatch` (same floor, different entries: rewrite/rollback), `source_gone` (no current conversation at all).
2. **since.** `observer-read --wire v2 --since-completed-at <epoch ms>` (exclusive of cursor options) returns `status: "since"`: the project's completed turns with
   `completed_at > T` from ALL candidates (Claude receipts and Codex rollouts), oldest first, v2 turn shape (each turn carries its own `host` and `thread_sha256`).
   - At most `limit` turns, plus every further turn with the same `completed_at` as the last one (a boundary never splits a timestamp). More remain -> `page.complete=false`;
     the caller asks again with T = last turn's `completed_at`. No page token.
   - `throughCursor` is the current cursor (latest conversation) only when `page.complete`; otherwise `null`.
   - `historyTruncated=true` when a receipt window at its limit has dropped entries that may be newer than T (T below the oldest retained receipt of a full window). This is
     the detectable loss: the caller logs it as a possible gap. Codex rollouts are not windowed.
   - Bodies: a turn whose body is not in the DB yet (completed within the last 10 minutes) gives `projection_pending` as in the other reads, nothing partial. Older turns whose
     bodies are gone for good (pruned) are not delivered: the newest run of each conversation that projects is returned and `historyTruncated=true` reports the rest as a possible gap,
     so one dead body never blocks a consumer forever (found on live receipts: a 30-day read ended in `projection_pending` for 3 of 4 busy projects before this rule).

## Data flow

```mermaid
flowchart LR
  C[consumer cursor] --> P[readObserverTurnPage]
  P -->|valid| D[delta turns]
  P -->|invalid: reason| X[resync_required + reason]
  X --> S[consumer: --since-completed-at lastCompletedAt]
  S --> P2[readObserverTurnPage sinceCompletedAt]
  P2 --> A[claudeCandidates + codexCandidates]
  A --> M[merge entries completed_at > T, oldest first]
  M --> Q[per-conversation readCompletedPairProjection]
  Q --> O[turns + historyTruncated + throughCursor if complete]
```

## Consequences

- A consumer can name the cause of every resync and, after one, receive turns of every conversation in the window instead of one.
- Unknown extra keys must be tolerated by v2 readers; BellTeam (N102) confirms its wrapper accepts `reason` and `status: "since"`.
- Window loss stays possible when the consumer is away for more than 256 project turns; it is no longer silent (`historyTruncated`).
- The cursor itself, ADR 0035's prefix check and the 256 limit are unchanged.
