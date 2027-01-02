# storage prune (`throughline.storage_prune.v1`)

Opt-in removal of finished sessions older than N days, then `VACUUM`. Contract and rationale: [ADR 0091](../adr/0091-storage-prune-retention-contract.md). A database that was never pruned behaves as before.

## Function diagram

Diagram: run `diagrams show storage_prune_flow`.

| Module / symbol | Role | Boundary |
| --- | --- | --- |
| `bin/throughline.mjs` | CLI dispatch & `--help` entry for `throughline storage prune` | Public CLI surface |
| `src/cli/storage.mjs` | Parse `locate` / `export` / `prune`; add `'vacuum-tmp'` to `DERIVED_DIRS`; emit stdout JSON and exit `0`/`1`/`2` | Public CLI contract (`throughline.storage_prune.v1`) |
| `src/storage-prune.mjs` | Target discovery, safety checks (Windows ACL strictly on `remote-transcripts/` + `*.sqlite`), per-open v4–v15 schema snapshot, protected-session planning (`state/*.json` + `claude-auto-handoff/*.json` read-only), remote 3-tier resolution, batched delete + watermark, dead-PID/>24h `vacuum-tmp` sweep, `statfsSync(dirname(dbPath))` guard, `VACUUM`, `SIGTERM` handling | Owns prune execution; never touches `app-state/`, `app-config/`, `logs/`, or writes `state/` / `claude-auto-handoff/` |
| `src/storage-prune-watermark.mjs` | Zero-dependency shared helper for `storage_prune_state` reads/upserts and per-turn `hasPreWatermarkTurn` | Shared by `storage-prune.mjs`, `turn-processor.mjs`, and all 5 writer groups |
| `src/remote-ingest.mjs` | Lazy-creates and maintains `remote_transcript_meta` in `ingestRemoteTranscript`; enforces watermark in both line & turns forms (incl. 0-group dead pages + L3 skip) | Preserves byte-offset cursor & `E_REMOTE_GAP` contract |
| `src/turn-backfill.mjs`, `src/turn-processor.mjs`, `src/detail-backfill.mjs`, `src/hosts/antigravity.mjs`, `src/codex-capture.mjs`, `src/turn-ingest.mjs` | Enforce monotonic per-turn watermark against resurrecting pruned turns while keeping protected sessions intact | No behavior change when `storage_prune_state` is absent |

## Data-flow diagram

Diagram: run `diagrams show storage_prune_flow`.

| From -> To | Data / owner | Commit / recovery |
| --- | --- | --- |
| BellTeam Settings -> `createThroughlineRunner` | `days` (`never` skips call) | BellTeam owns UI/config & daily schedule |
| `storage prune` -> target DBs | Expired session batches + `storage_prune_state` | Per-batch `BEGIN IMMEDIATE ... COMMIT`; rollback on failure; watermark stays monotonic |
| `storage prune` -> `vacuum-tmp/<pid>-<uuid>` | SQLite temp files (`SQLITE_TMPDIR`) | Removed in `finally`; dead-PID/>24h orphan dirs swept on next live run before `statfsSync`; excluded from `storage export` |
| `ingestRemoteTranscript` -> `remote_transcript_meta` | `(claude_session_id, session_id, updated_at)` | Same `BEGIN IMMEDIATE` transaction as `remote_transcripts` |
| `storage prune` -> BellTeam caller | `throughline.storage_prune.v1` JSON on stdout | Real counts in `pruned.*`, byte deltas, `vacuumed`, fixed error code |

## State diagram

### Run lifecycle

State machine: [storage-prune.machine.json](../../src/storage-prune.machine.json). After `SIGKILL` or power loss, committed batches and the watermark stay and SQLite rolls back the open batch; the next run compacts while `freelist_count > 0` and sweeps `vacuum-tmp/*` older than 24 hours.

### Watermark lifecycle

State machine: [storage-prune-watermark.machine.json](../../src/storage-prune-watermark.machine.json). The watermark is committed with the first delete batch and only moves forward, so a later run with a longer period does not bring pruned turns back.

## Guards

| Guard | Named Invariant Protected | Automatic Self-Exit Path |
| --- | --- | --- |
| `THROUGHLINE_INSUFFICIENT_SPACE` | Never fill Crucial/host disk during `VACUUM` of a 16 GiB DB | Returns exit `1` cleanly with `{ requiredBytes, availableBytes }`; once space clears (or prior remote DB `VACUUM`s free ~6 GiB), next run executes `VACUUM` automatically via `freelist_count > 0` |
| `storage_prune_state` watermark | Prevent live Stop/capture/ingest hooks from re-backfilling pruned turns | Allows all turns with `effectiveAt >= W`, timestamp-less turns, and protected sessions with existing pre-`W` turns (`MAX(created_at) < W`); no manual reset required |
| Active/live session protection (9 rules + batch re-check) | Never amputate active sessions, live `codex_capture_cursor`, `remote_transcripts` prefix, or in-flight handoffs | Sessions automatically expire once idle for `days` and unreferenced by `state/*.json`, `claude-auto-handoff/*.json`, `batons`, `pending_handoffs`, `codex_handoffs`, and `merged_into` chains |
| `THROUGHLINE_FUTURE_SCHEMA` | Never corrupt a DB written by a newer Throughline version | Exits `1` without mutation; succeeds once the matching Throughline release runs |
| `THROUGHLINE_STORE_UNSAFE` | Prevent symlink/foreign-owner/hardlink tampering on target DBs | Exits `1` without opening the unsafe target |
| `THROUGHLINE_INTERRUPTED` | Clean shutdown without corrupting transactions or leaking `vacuum-tmp` | Exits `1` between batches/before `VACUUM`; next run finishes remaining batches & `VACUUM` idempotently |
| `THROUGHLINE_DB_BUSY` | Prevent failing indefinitely or colliding with live hook writes | Retries up to `30_000` ms `busy_timeout`, then exits `1` cleanly; next scheduled run retries automatically |
