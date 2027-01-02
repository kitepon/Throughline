# storage prune (`throughline.storage_prune.v1`)

Opt-in removal of finished sessions older than N days, then `VACUUM`. Contract and rationale: [ADR 0091](../adr/0091-storage-prune-retention-contract.md). A database that was never pruned behaves as before.

## Function diagram

```mermaid
flowchart LR
  Caller["BellTeam Scheduler (UID 1000)\nor standalone user"] --> CLI["bin/throughline.mjs\nstorage prune"]
  CLI --> StorageCLI["src/cli/storage.mjs\nparseArgs / run"]
  StorageCLI --> Roots["src/storage-roots.mjs\ndataRoot / storageLocations"]
  StorageCLI --> Prune["src/storage-prune.mjs\npruneStorage"]
  Prune --> Watermark["src/storage-prune-watermark.mjs\nreadPruneWatermark / upsertPruneWatermark / hasPreWatermarkTurn"]
  Prune --> StateRO["read-only state/*.json &\nclaude-auto-handoff/*.json scan\n(never mutates)"]
  Prune --> DBs[("throughline.db &\nremote-transcripts/*.sqlite")]
  Prune --> VacTmp["dataRoot()/vacuum-tmp/<pid>-<uuid>\n(SQLITE_TMPDIR)"]
  W1["src/turn-backfill.mjs\nbackfillBodies / backfillRewritableTranscript"] --> Watermark
  W1b["src/turn-processor.mjs\nwaitForClaudeStopTranscriptFlush / processStop"] --> Watermark
  W2["src/detail-backfill.mjs\nbackfillDetails"] --> Watermark
  W3["src/hosts/antigravity.mjs\ncaptureAntigravityStop / recaptureAntigravity"] --> Watermark
  W4["src/codex-capture.mjs\ncaptureParsedRollout"] --> Watermark
  W5["src/remote-ingest.mjs\ningestRemoteTurns / ingestRemoteTranscript"] --> Watermark
  W6["src/turn-ingest.mjs\ningestTurns"] --> Watermark
  W5 --> Meta["remote_transcript_meta\n(same BEGIN IMMEDIATE)"]
```

| Module / symbol | Role | Boundary |
| --- | --- | --- |
| `bin/throughline.mjs` | CLI dispatch & `--help` entry for `throughline storage prune` | Public CLI surface |
| `src/cli/storage.mjs` | Parse `locate` / `export` / `prune`; add `'vacuum-tmp'` to `DERIVED_DIRS`; emit stdout JSON and exit `0`/`1`/`2` | Public CLI contract (`throughline.storage_prune.v1`) |
| `src/storage-prune.mjs` | Target discovery, safety checks (Windows ACL strictly on `remote-transcripts/` + `*.sqlite`), per-open v4–v15 schema snapshot, protected-session planning (`state/*.json` + `claude-auto-handoff/*.json` read-only), remote 3-tier resolution, batched delete + watermark, dead-PID/>24h `vacuum-tmp` sweep, `statfsSync(dirname(dbPath))` guard, `VACUUM`, `SIGTERM` handling | Owns prune execution; never touches `app-state/`, `app-config/`, `logs/`, or writes `state/` / `claude-auto-handoff/` |
| `src/storage-prune-watermark.mjs` | Zero-dependency shared helper for `storage_prune_state` reads/upserts and per-turn `hasPreWatermarkTurn` | Shared by `storage-prune.mjs`, `turn-processor.mjs`, and all 5 writer groups |
| `src/remote-ingest.mjs` | Lazy-creates and maintains `remote_transcript_meta` in `ingestRemoteTranscript`; enforces watermark in both line & turns forms (incl. 0-group dead pages + L3 skip) | Preserves byte-offset cursor & `E_REMOTE_GAP` contract |
| `src/turn-backfill.mjs`, `src/turn-processor.mjs`, `src/detail-backfill.mjs`, `src/hosts/antigravity.mjs`, `src/codex-capture.mjs`, `src/turn-ingest.mjs` | Enforce monotonic per-turn watermark against resurrecting pruned turns while keeping protected sessions intact | No behavior change when `storage_prune_state` is absent |

## Data-flow diagram

```mermaid
flowchart LR
  Settings["BellTeam Settings > 古いデータ\n(default 7d / never)"] --> Runner["createThroughlineRunner\nUID 1000, THROUGHLINE_HOME"]
  Runner -->|"storage prune --days N [--dry-run] --json"| Parse["parseArgs\n(1..36500)"]
  Parse --> Discover["Discover existing DBs:\nremote-transcripts/*.sqlite (size asc)\nthen throughline.db"]
  StateFiles[("dataRoot()/state/*.json\n(read-only)")] --> Protect["Protected-session set\n(9 rules + merged_into closure)"]
  Discover --> Protect
  Protect -->|"dryRun: true"| Count["Read-only counts"]
  Protect -->|"dryRun: false\nbatches of 50"| BatchTx["BEGIN IMMEDIATE:\nre-verify + DELETE +\nupsertPruneWatermark"]
  BatchTx --> DBStore[("SQLite DBs +\nstorage_prune_state")]
  BatchTx --> FreeCheck{"statfsSync(dir)\n>= 2.2*live + 64MiB?"}
  FreeCheck -->|no| ErrSpace["THROUGHLINE_INSUFFICIENT_SPACE\n(deletes & watermark kept)"]
  FreeCheck -->|yes| Vac["SQLITE_TMPDIR=vacuum-tmp/<run>\nVACUUM + wal_checkpoint(TRUNCATE)"]
  Vac --> DBStore
  Count --> Out["stdout JSON\nthroughline.storage_prune.v1"]
  Vac --> Out
  ErrSpace --> Out
```

| From -> To | Data / owner | Commit / recovery |
| --- | --- | --- |
| BellTeam Settings -> `createThroughlineRunner` | `days` (`never` skips call) | BellTeam owns UI/config & daily schedule |
| `storage prune` -> target DBs | Expired session batches + `storage_prune_state` | Per-batch `BEGIN IMMEDIATE ... COMMIT`; rollback on failure; watermark stays monotonic |
| `storage prune` -> `vacuum-tmp/<pid>-<uuid>` | SQLite temp files (`SQLITE_TMPDIR`) | Removed in `finally`; dead-PID/>24h orphan dirs swept on next live run before `statfsSync`; excluded from `storage export` |
| `ingestRemoteTranscript` -> `remote_transcript_meta` | `(claude_session_id, session_id, updated_at)` | Same `BEGIN IMMEDIATE` transaction as `remote_transcripts` |
| `storage prune` -> BellTeam caller | `throughline.storage_prune.v1` JSON on stdout | Real counts in `pruned.*`, byte deltas, `vacuumed`, fixed error code |

## State diagram

### Run lifecycle

| State | Event | Next State | Saved / External Effect |
| --- | --- | --- | --- |
| `idle` | Invalid CLI args | `failed(THROUGHLINE_INVALID_ARGS)` | Exit `2`, nothing opened or created |
| `idle` | Valid args, no DBs exist | `complete` | Exit `0`, zeros, `vacuumed: false`, nothing created |
| `idle` | Valid args, `--dry-run` | `inspecting` | Read-only open, exact counts, no `vacuum-tmp` |
| `inspecting` | All DBs counted | `complete` | Exit `0`, `reclaimedBytes: 0`, `vacuumed: false` |
| `idle` | Valid args, live run | `validating` | Install `SIGTERM`/`SIGINT` listeners; check safety & `user_version` |
| `validating` | Unsafe path / wrong uid / symlink / ACL fail | `failed(THROUGHLINE_STORE_UNSAFE)` | Exit `1`, listeners removed, DB untouched |
| `validating` | `user_version > CURRENT_VERSION` | `failed(THROUGHLINE_FUTURE_SCHEMA)` | Exit `1`, listeners removed, DB untouched |
| `validating` | All checks pass | `pruning_db` | Process remote DBs (size asc), then `throughline.db` |
| `pruning_db` | Batch committed (<=50 sessions) | `pruning_db` | Rows + watermark durable; `wal_checkpoint(PASSIVE)` |
| `pruning_db` | Lock timeout >30s | `failed(THROUGHLINE_DB_BUSY)` | Current batch rolled back; prior batches durable |
| `pruning_db` | `SIGTERM`/`SIGINT` between batches | `failed(THROUGHLINE_INTERRUPTED)` | Prior batches durable; close DB, remove `vacuum-tmp` & listeners |
| `pruning_db` | All batches & orphan pass done, `deleted == 0 && freelist == 0` | `next_db_or_complete` | Skip `VACUUM` for this DB |
| `pruning_db` | All batches done, `deleted > 0 \|\| freelist > 0` | `checking_vacuum` | `wal_checkpoint(TRUNCATE)` (best-effort), compute `liveBytes` |
| `checking_vacuum` | `SIGTERM`/`SIGINT` received | `failed(THROUGHLINE_INTERRUPTED)` | Deletes & watermark durable; `freelist > 0` triggers `VACUUM` next run |
| `checking_vacuum` | `availableBytes < requiredBytes` | `failed(THROUGHLINE_INSUFFICIENT_SPACE)` | Exit `1` with `requiredBytes`/`availableBytes`; deletes & watermark durable |
| `checking_vacuum` | Sufficient free space | `vacuuming` | Set `SQLITE_TMPDIR` to `vacuum-tmp/<runId>`, run `VACUUM` |
| `vacuuming` | `VACUUM` ok | `next_db_or_complete` | `wal_checkpoint(TRUNCATE)` (5× 50ms retry), restore env, remove `vacuum-tmp/<runId>`, `ensurePrivateFile` (+ Windows `verifyWindowsAcl` on remote DBs only) |
| `vacuuming` | Error | `failed(THROUGHLINE_STORAGE_PRUNE_FAILED)` | Restore env, remove `vacuum-tmp/<runId>`, prior deletes durable |
| `next_db_or_complete` | More DBs remain | `pruning_db` | Move to next DB (smallest remaining remote, then main) |
| `next_db_or_complete` | No DBs remain | `complete` | Remove listeners & `vacuum-tmp/<runId>`, emit JSON, exit `0` |
| `any_running` | `SIGKILL` / power loss | `idle` *(next invocation)* | Committed batches + watermark remain intact; uncommitted batch rolled back by SQLite; `freelist > 0` self-heals `VACUUM` and stale `vacuum-tmp/*` >24h swept next run |

### Watermark lifecycle

| State | Event | Next State | Effect on Incoming Turn |
| --- | --- | --- | --- |
| `absent` | Standalone user never runs `storage prune` | `absent` | All turns stored identically to `0.31.0` |
| `absent` | Live `storage prune --days N` deletes >=1 row | `active(W = cutoffMs)` | Committed atomically with first delete batch |
| `active(W)` | Live `storage prune` with newer `cutoffMs' > W` | `active(W = cutoffMs')` | High-watermark advances monotonically |
| `active(W)` | Live `storage prune` with older `cutoffMs' <= W` (e.g. `7d -> 30d`) or `never` | `active(W)` | Watermark stays at `W`; already-pruned turns never resurrect |
| `active(W)` | Absent turn with `effectiveAt < W`, session has no pre-`W` turn (`MAX(created_at) < W`) | `active(W)` | Skipped (not inserted); no empty `sessions` row created; ACK preserved on ingest CLIs |
| `active(W)` | Turn with `effectiveAt >= W`, or no timestamp | `active(W)` | Stored normally |
| `active(W)` | Protected session already has a pre-`W` turn (`MAX(created_at) < W`) | `active(W)` | Stored normally (active session consistency preserved) |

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
