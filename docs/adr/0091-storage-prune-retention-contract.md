# ADR 0091: storage prune — opt-in retention

Status: accepted (2027-01-02 JST). Design audit by Eternity: conditional pass; H1, H2, M1–M4, L1–L3 folded.

## Context

Nothing removed old conversations. One shared `THROUGHLINE_HOME` had grown to about 25 GiB, mostly L3 tool I/O of
sessions unused for more than a week, and raw transcript copies of remote seats.

## Decision

`throughline storage prune --days <1..36500> [--dry-run] --json` deletes whole finished sessions and compacts the
stores. It runs only when called; a store that was never pruned has no new table and behaves as before. The schema
version stays 15, and older stores are pruned without migrating them.

### Output

One JSON line on stdout, schema `throughline.storage_prune.v1`.

| Exit | Fields |
| --- | --- |
| 0 | `status: "complete"`, `source`, `dryRun`, `days`, `cutoffIso`, `pruned` (`sessions`, `bodies`, `details`, `skeletons`, `remoteSources`), `bytesBefore`, `bytesAfter`, `reclaimedBytes`, `vacuumed` |
| 1 | `status: "failed"`, `code`, `message`; `requiredBytes` and `availableBytes` for lack of space |
| 2 | `status: "failed"`, `code: "THROUGHLINE_INVALID_ARGS"` |

| Code | Meaning | After |
| --- | --- | --- |
| `THROUGHLINE_INSUFFICIENT_SPACE` | Less free space than 2.2 × live bytes + 64 MiB | Deletes stay; the next run compacts |
| `THROUGHLINE_DB_BUSY` | Locked for more than 30 s | Committed batches stay |
| `THROUGHLINE_FUTURE_SCHEMA` | A store written by a newer Throughline | Nothing is changed |
| `THROUGHLINE_STORE_UNSAFE` | Symlink, wrong kind, owner or link count, or a remote store without an owner-only ACL | Nothing is changed |
| `THROUGHLINE_INTERRUPTED` | `SIGTERM` / `SIGINT` between steps | Committed batches stay; run again |
| `THROUGHLINE_STORAGE_PRUNE_FAILED` | Any other error | The open transaction is rolled back |

### What is kept

The unit is the session; a kept session keeps all its rows. It is kept when it, or anything linked to it by
`merged_into`, has a row newer than the cutoff, or is named by a session state file of the last 24 hours, a
`/tl` baton, a pending handoff, a Codex handoff chain still open or recent, or a Claude auto-handoff record still
open or recent. This is checked again under the write lock of every batch of 50 sessions. Audit tables
(`codex_handoffs`, `codex_handoff_summaries`, `room_turns`) are not touched.

### No re-insertion

Hooks re-read whole transcripts, so a pruned store records a watermark (`storage_prune_state`) that only moves
forward. Writers skip absent turns older than it. A session that already stores a whole turn older than it keeps
storing every turn. Turns without a time are never dropped.

Remote stores also keep `remote_transcript_meta` (which session a stored source belongs to). For rows written before
it, the session is derived from the bot name that hashes to the file name, without reading the source BLOB.

## Consequences

- Pruned conversations cannot be recalled.
- A session that was pruned and then resumed can get its old turns back if it stays in use long enough for a later
  run to move the watermark past its new turns; they are removed again when the session expires.
- Emptied remote store files are compacted, never unlinked, so a concurrent ingest cannot write to a removed file.
- `SQLITE_TMPDIR` points into `vacuum-tmp/` beside the store during `VACUUM`; `storage export` skips it.

Diagrams: [storage prune](../architecture/storage-prune.md).
