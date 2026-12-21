# ADR 0079: Codex hooks resolve and read the rollout once; receipts keep a published-through mark

日付: 2026-12-22

## Context

The 0.24.2 performance audit (kitepon/Throughline bf58b21) measured two blocking costs.

- Codex `PostToolUse` and `UserPromptSubmit` run synchronously on every tool call. Each call walked every rollout under
  `CODEX_HOME/sessions`, parsed the whole rollout, deleted and re-inserted every `bodies` row, and read and parsed the same
  rollout a second time to build the monitor usage. At a 30 MB rollout with 4,500 other rollouts one call took 596 ms.
- The receipt store keeps the latest 256 receipts and deduplicated only inside that window, while every Stop publishes every
  turn. A session past 256 turns re-published the evicted turns on every Stop: `next_sequence` rose by the session length,
  the store was rewritten, and every waiting `observer-read --after-cursor` got `resync_required`.

## Decision

1. The hook passes the payload `transcript_path` as a hint. `findCodexThreadCandidate` uses it only when its real path is a
   regular file inside the real path of the host's own `CODEX_HOME/sessions` (`args.codexHome` or `CODEX_HOME`/`~/.codex`,
   never a home derived from the payload), its name is a rollout name of the requested thread, and its `session_meta` id,
   when present, is that thread.
   Any other hint is ignored and the sessions tree is walked as before (the walk parses only the `session_index.jsonl` rows of
   the requested thread). A hinted candidate does not read `session_index.jsonl` (thread names are not used by capture).
2. `parseCodexRolloutFile` folds token usage in the same pass (`codex-usage-tracker.mjs`, shared with
   `readLatestCodexUsage`) and returns `latestUsage`. `captureCodexRolloutToDb` exposes the parse (not enumerable) and
   `buildCodexMonitorUsage(path, parsed)` reuses it, so a hook reads the rollout once.
3. `bodies` are written like `details` (ADR 0042): the equal leading rows are kept, rows from the first difference are
   deleted, the rest is inserted, in the same `BEGIN IMMEDIATE`. A row without a rollout time keeps its first
   `created_at`. The result equals a full rewrite (tested for append, edit, rollback and empty).
4. The receipt lock database (`<store>.lock.sqlite`) holds table `published(origin_session_id, count, chain_sha256,
   next_sequence, last_sequence, last_pair, updated_at)`. `count` is the number of leading pairs of that origin's chain
   published so far and `chain_sha256` digests them; `last_sequence`/`last_pair` name the newest published pair. A later batch
   skips (returns `null` for) the leading `count` pairs that are no longer in the 256 window when the mark still describes
   the store: the digest of the batch's leading pairs equals `chain_sha256`, the store's `next_sequence` is not below the
   mark's, and the pair at `last_sequence` is still that pair (a replaced or cleared store invalidates the mark). Without a
   valid mark (upgrade, restore, rewritten chain, dropped mark) and when the store has evicted receipts, the pairs before
   the oldest retained pair of that origin are treated as already published and skipped, so republishing cannot cascade or
   put old turns after newer ones; with nothing retained for the origin every missing pair is published. The mark is
   written after the store file is replaced, in the same lock transaction (also when nothing changed), so a failure records
   nothing. At most 64 origins keep a mark per project; a dropped mark costs no republish when the store still holds the
   origin. The store JSON schema, the 256 limit and the observer cursor contract are unchanged.

## Consequences

- No new flag, prompt or output. The DB content after capture and the receipt contents are unchanged.
- The hook still parses the whole rollout each time (about 80 ms at 30 MB on the test seat). An incremental byte-offset
  cursor is not added; it needs its own audit and would add persisted state.
- `writeCompletedTurnReceipts` may return `null` for an input that was published earlier and has left the window.
- A downgrade keeps working: older versions ignore the `published` table.
- Unchanged: Claude, Grok, Cursor and Antigravity capture.
