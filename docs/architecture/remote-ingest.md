# Remote Claude transcript intake

Owner: Throughline. Consumer: BellTeam execution C7 (PR 765). Completion source:
Aiterm `agent_done` / Claude Stop, remote-terminal contract at `b35eb48`.

## Public contract

`throughline remote-ingest --json` (main), `throughline remote-ingest --fork --json`
(read-only fork) or `throughline remote-ingest --clone --json` (seat clone, 0.30.0)
consumes one JSON object on stdin:

```ts
{
  botId: string,
  sessionName: string,
  launchId: string, // native 32 hex launch identity
  claudeSessionId: string,
  entries: string[],
  cursor: { claudeSessionId: string, offset: number },
  sessionKind?: 'fork' | 'clone', // required with the matching flag, forbidden without it
  parentSessionId?: string, // required with --fork: Aiterm fork_of.vendor_session_id (= THROUGHLINE_PARENT_SESSION_ID)
  forkId?: string           // optional with --fork: THROUGHLINE_FORK_ID; forbidden without it
  cloneId?: string          // required with --clone: the clone's ID; forbidden without it
}
```

The flag and the body fields must agree, else `E_REMOTE_INPUT`. Throughline 0.17.0
and older reject any argv other than `['--json']` before reading stdin, so a fork
sent to an old version stores nothing instead of being stored as main; execution
needs no version check (agreed with Kiro, C7).

`--fork` and `--clone` exclude each other. 0.29.3 and older refuse `--clone` the same
way, so a clone is never stored as main and the caller needs no version check.

Success is `{schema: 'throughline.remote_ingest.v1', status: 'ready', ackedCursor}`.
`throughline remote-handoff-context --bot <botId> --json` returns the existing
`throughline.handoff_context.v1` ready/empty JSON with recent sessions and silent
disclosure. Execution adapts these to `ingest(input) -> {ackedCursor}` and
`handoffContext({botId}) -> string`; it must not import private source or read DBs.

Every entry is one complete original JSONL line including LF/CRLF. Cursor offset
is the exclusive original UTF-8 byte offset, starting at zero. Range start is
`end - sum(byteLength(entries))`. Cursor and enclosing session IDs must agree.
The provider authenticates Bot/session/launch and supplies only the prefix bounded
by the latest native-confirmed Stop; execution waits for completion after a
mid-turn reconnect. No unfinished tail is forwarded. A line flushed after Stop
is included in a later completed read. A transport byte page can split a logical
turn: later bytes update its projection without duplicating the pair.

## Seat clones

`--clone` stores a clone seat's conversation in the member's own remote store: `botId`
is the member's Bot ID. The label follows the store contract of
[clone session isolation](clone-session-isolation.md), with the store's virtual
project as `project_path`. `remote-handoff-context` selects main sessions only, so
it never returns a clone.

`throughline detail --clone <cloneId> [time] --bot <botId>` reads the record on the
server. `--bot` and `--project` exclude each other. The read never creates or
migrates a store: a missing store, or one older than schema 15, holds no clone and
gives the empty notice with exit 0.

### Clone function and data flow

```mermaid
flowchart TD
  Exec[BellTeam execution] -->|argv, then one JSON object| Cli{remote-context: flag and body agree}
  Cli -->|no| Input[E_REMOTE_INPUT, store not opened]
  Cli -->|yes| Tx[ingestRemoteTranscript: BEGIN IMMEDIATE]
  Tx --> Mark{registerCloneSession, before the byte range is compared}
  Mark -->|refused| Conflict[E_CLONE_SESSION_CONFLICT, rolled back]
  Mark -->|marked| Range{byte range}
  Range -->|gap or conflict| Cursor[expectedCursor, rolled back]
  Range -->|already stored| Ack[ACK, nothing added]
  Range -->|new bytes| Store[(per-Bot store: clone row, source, bodies, cursor)]
  Store --> Done[ACK, then L3 and L1 as for main]
  Store -->|clone rows excluded| Handoff[remote-handoff-context]
  Store -->|read-only| Detail[detail --clone id --bot bot]
```

### Clone session state

```mermaid
stateDiagram-v2
  [*] --> clone: --clone
  [*] --> main: no flag
  [*] --> fork: --fork
  main --> clone: --clone, no bodies stored yet
  main --> main: --clone with bodies stored, refused
  fork --> fork: --clone, refused
  clone --> clone: same cloneId, or no flag - appended
  clone --> clone: another cloneId, refused
```

The label is checked on every `--clone` call, also when all bytes are already stored:
`ready` always means "stored as this clone".

## Function diagram

| Caller | Function / source | Result |
| --- | --- | --- |
| Remote native Stop/reconnect | Terminals/Aiterm transcript read, execution binding validation | Original completed-prefix lines + byte cursor |
| Execution ingest | `bin/throughline.mjs` -> `cli/remote-context.mjs` -> `ingestRemoteTranscript` in `remote-ingest.mjs` | Validate range; compare overlap; atomically store source + L2 + cursor; ACK |
| Execution launch preparation | `remote-handoff-context` -> `readRemoteHandoffContext` -> existing `readRecentProjectHandoffContext` | Existing 9,500-character short-term memory text, isolated to this Bot |
| Private remote DB connection | `db.openDb(path)` | Existing schema 14/migrations/locking, caller closes connection; shared `getDb()` keeps its singleton contract |
| Conversation projection | Existing parser/grouping logic exposed as `parseTranscript` / `groupTranscriptTurns` | User/last non-junk assistant pairs; existing file readers delegate to the same logic; append updates preserve one stable group identity |

The overall architecture links here; existing Stop and local handoff connections
stay in [entrypoints](current-entrypoints.md) and [projections](current-projections.md).

## Data-flow diagram

| From -> to | Data / owner | Commit / recovery |
| --- | --- | --- |
| Native transcript -> public stdin | Byte-exact original lines, bound Bot + Claude session | Native source remains; execution stores only ACK cursor |
| Validated input -> per-Bot private SQLite | `~/.throughline/remote-transcripts/<sha256(botId)>.sqlite`; `remote_transcripts` owns raw BLOB, offset and seat/launch provenance | Source/L2/cursor share one SQLite transaction; only committed state is ACKed |
| Stored raw + new suffix -> existing in-memory parser | Product-owned raw JSONL; parser assigns stable user line number to each group | No temporary plaintext snapshot; raw JSONL retained only in SQLite |
| Parsed pairs -> same per-Bot SQLite | Existing sessions/bodies schema; origin = hash(Bot, Claude session), project = Bot-isolated virtual project | Upsert user + assistant under the user line number; late final text updates prior partial page; missing source timestamps preserve the first capture time; no second pair |
| Read-only SQLite -> existing recent renderer | Only this Bot's sessions | No cursor advance, no local-seat DB write, no model/backend invocation |
| Commit -> execution | Latest durable cursor for this Claude session | Lost ACK replays identical bytes; older replay returns current ACK without changing ordering |

Stable source identity is `(botId, claudeSessionId)`, across sessionName/launchId
changes. Different Claude sessions for one Bot coexist. Different Bots have
different DBs even if their native Claude session IDs collide. New remote stores
reuse core schema 14 plus a private intake table; the shared local DB is untouched.
Remote handoff selects main sessions only ([fork isolation](fork-session-isolation.md));
a fork is labelled only from `--fork` plus the authenticated `sessionKind: 'fork'` input,
which execution sets from its own Aiterm fork launch.

## Errors, exits and scope

| Error | Protected state | Automatic recovery |
| --- | --- | --- |
| `E_REMOTE_INPUT` | Source identity/byte accounting | Correct bound request; original cursor unchanged |
| `E_REMOTE_GAP`, with `expectedCursor` | Missing source prefix | Execution reads again from returned durable offset (or zero after restart) |
| `E_REMOTE_CONFLICT`, with `expectedCursor` | Previously stored source bytes | Execution re-reads original bytes; a genuinely new native transcript uses a new Claude session ID |
| `E_CLONE_SESSION_CONFLICT` | A session already stored as main, as a fork or under another clone ID | None for that session: nothing is written and no cursor is returned; a new Claude session is stored normally |
| `E_REMOTE_STORE` | Committed conversation/cursor | Transaction rolls back, connection closes, execution retries the unacknowledged range |

Errors expose fixed codes and recovery cursors, never transcript text or native
paths. SQLite releases its write lock on close/process exit. Private file and
directory modes/ACLs protect transcript contents; no secret is requested.

This intake covers raw transcript durability, L2 short-term handoff and L3. After the commit it
backfills `details` from the accumulated lines ([ADR 0084](../adr/0084-harness-parity-l1-l3.md)); an L3
failure is logged (`REMOTE_INGEST_L3_FAILED`) and keeps L2 and the ACK. Past the 20-turn window it starts
the detached `l1-worker` (`claude`, see [turn intake](turn-ingest.md#scope) for its states). It adds no
completed Observer feed. The existing renderer's `recall`/`detail` hints require access to this server-side
store; a terminal-side pull transport is outside this short-term memory API.
Focused verification covers replay/overlap/conflict/gap, Unicode/CRLF offsets,
restart and failed transaction recovery, late/page-split final text, empty reads,
Bot/session isolation, budget/silent recent rendering and unchanged local handoff.
