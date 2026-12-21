# ADR 0080: Codex capture resumes from a persisted quiescent-boundary cursor

日付: 2026-12-22

## Context

After ADR 0079 a Codex `PostToolUse` still parsed the whole rollout and compared every stored `bodies`/`details` row on each call
(Jiz recheck of 01126dc: 403 ms at 30 MB, 1,091 ms at 98 MB, 4,500 other rollouts). Rollouts are append-only, so the cost should
follow the appended bytes.

## Decision

1. Table `codex_capture_cursor` (Throughline DB, created lazily by capture, schema version unchanged; one row per Codex session id)
   stores rollout path, inode, byte offset B, 64 KiB head and tail SHA-256 anchors, the parser state at B (`task_started`,
   usage state), the counts of turns/rows before B, and the last stored `bodies`/`details` ids before B.
2. B is a quiescent boundary: just after a terminated `task_complete` row with no open turn, no pending messages or details, no
   post-rollback turn and not after a rollback. Rows before B depend only on bytes [0, B), and a parse from a fresh state at B equals the
   full parse continued. Compaction and diagnostic maps do not feed DB rows.
3. Capture also creates `bodies(session_id, id)` and `details(session_id, id)` indexes (`IF NOT EXISTS`): the tail reads and the validity counts seek by them.
   The inode is read as BigInt and not compared when it is 0 (some Windows filesystems); the anchors then vouch for the file.
   A cursor is valid only if the path, inode, size >= B, both anchors and the DB counts/max ids at or below the stored ids all match.
   Otherwise capture runs the full path (as in ADR 0079) and writes a new cursor. The cursor is a hint, never the source of truth.
4. With a valid cursor capture parses only [B, EOF) (`resume`), numbers tail turns from the stored turn count, and syncs bodies, details and
   skeleton pruning only against rows after the stored ids (ADR 0042 tail sync). A `thread_rolled_back` row, a `compacted` row or a tool output of an earlier call
   in the tail throws `CodexTailFallback` and the full path runs.
5. The new cursor (newest boundary of this parse, else the old one) is written in the same `BEGIN IMMEDIATE` as the rows. The transaction
   re-reads the cursor row; if another capture changed it, this one rolls back, re-reads the rollout and runs once without the cursor.
   Every capture that writes rows bumps `write_seq` on the cursor, even when the boundary does not move, so a hook holding an older read of an
   in-flight turn cannot delete the rows a later hook already stored.
6. `capturedTurns`, `capturedRows`, `capturedDetails`, `keptDetails` keep their whole-session meaning; `stats` count the parsed bytes only.
   The usage state is stored with the cursor; when a tail has no usage and the state has none, usage is read from the whole file.

## Consequences

- Boundary offsets are 0x0A byte positions in the Buffer a capture reads, decoded per line, so U+FFFD or any other text never disables the cursor (tested with a U+FFFD line).
- Equivalence with a fresh full capture is tested over appends, a partial trailing line, a no-op capture, rollback, shrink and head replacement.
- Not detected: an in-place edit between the anchors of an older rollout (Codex rewrites by replacement, which changes the inode or the anchors).
- A downgrade ignores the table; an upgrade from 0.24.1/0.24.2-before-this-ADR has no cursor and takes the full path once.
